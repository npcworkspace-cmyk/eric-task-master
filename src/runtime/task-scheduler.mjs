import { TaskServiceError } from '../contracts.mjs';

// Neither completed task history nor the number of its events affects dispatch.
export function createTaskScheduler({
  children, profileStore, maxConcurrentTasks, serialize, ready, closing, bitStarting,
  launch, fail, background
}) {
  const queue = new Map();
  const claims = new Map();
  const waiters = new Set();
  const hasCapacity = () => {
    let slots = maxConcurrentTasks - children.size;
    for (const reason of claims.values()) if (reason === 'pool') slots--;
    return slots > 0;
  };

  function request() {
    if (!closing() && (queue.size || waiters.size)) background(dispatch());
  }

  function claim(id, reason) {
    if (claims.get(id) === 'delete') throw new TaskServiceError('PROFILE_DELETING', 'Profile is being deleted', 409);
    if (claims.has(id)) throw new TaskServiceError('PROFILE_OPERATION_ACTIVE', 'Another Profile operation is active', 409);
    claims.set(id, reason);
  }

  function occupied(id) {
    for (const entry of children.values()) if (entry.profileId === id) return true;
    for (const task of queue.values()) if (task.profileId === id) return true;
    return false;
  }

  function reserveProfilePool(selectors, waitMs = 3000, signal) {
    if (!Array.isArray(selectors) || !selectors.length || selectors.length > 16 ||
        selectors.some(s => typeof s !== 'string' || !s.trim() || s.length > 80 || /^bit:/iu.test(s.trim())) ||
        !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 10000) {
      throw new TaskServiceError('INVALID_PROFILE_POOL', 'Use 1–16 unique local Chrome Profiles and profileWaitMs from 0 to 10000');
    }
    if (waiters.size >= 64) throw new TaskServiceError('PROFILE_POOL_QUEUE_FULL', 'Too many pending Profile requests', 429);
    const start = performance.now();
    return new Promise((resolve, reject) => {
      const details = () => ({ poolSize: selectors.length, waitedMs: Math.round(performance.now() - start), reason: waiter.reason });
      const cancel = () => waiter.finish(new TaskServiceError('PROFILE_POOL_CANCELLED', 'Profile selection cancelled', 409));
      const waiter = {
        selectors: selectors.map(s => s.trim()), reason: 'idle', waitMs, deadline: start + waitMs,
        finish(error, profile) {
          if (!waiters.delete(waiter)) return;
          clearTimeout(waiter.timer);
          signal?.removeEventListener('abort', cancel);
          if (error) return reject(error);
          if (!profile) {
            if (waiter.reason === 'idle') waiter.reason = 'scheduler-busy';
            return reject(new TaskServiceError('PROFILE_POOL_BUSY', 'No authorized local Profile available; no operation was created',
              409, { ...details(), waiting: waiters.size, created: false }));
          }
          claim(profile.id, 'pool');
          let released = false;
          resolve({ profile, profileDispatch: details(), release(taskId) {
            if (released) return;
            released = true;
            // Transfer both the Profile and the capacity slot on the scheduler
            // lock. A later fixed task must not steal either during startup.
            background(dispatch({ profileId: profile.id, taskId }));
          } });
        }
      };
      waiters.add(waiter);
      if (signal?.aborted) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
      if (waitMs) waiter.timer = setTimeout(() => waiter.finish(), waitMs);
      if (closing()) return waiter.finish(new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503));
      dispatch().catch(error => waiter.finish(error));
    });
  }

  function assignPool(profiles, busy) {
    const byId = new Map(profiles.map(profile => [profile.id, profile]));
    const byName = new Map();
    for (const profile of profiles) {
      const key = profile.name.toLowerCase();
      byName.set(key, byName.has(key) ? null : profile);
    }
    // Consider older waiters first. A busy subset must not stall a disjoint one.
    for (const waiter of [...waiters]) {
      if (closing()) return;
      if (!waiters.has(waiter)) continue;
      if (waiter.waitMs && performance.now() >= waiter.deadline) { waiter.finish(); continue; }
      if (!waiter.ids) {
        const ids = waiter.selectors.map(key => {
          const id = byId.get(key);
          const name = byName.get(key.toLowerCase());
          if (name === null || id && name && id !== name) return null;
          const match = id || name;
          return match && !match.bitProfileId && !match.temporary ? match.id : null;
        });
        if (ids.includes(null) || new Set(ids).size !== ids.length) {
          waiter.finish(new TaskServiceError('INVALID_PROFILE_POOL', 'Every pool member must resolve uniquely to a different local Chrome Profile'));
          continue;
        }
        waiter.ids = ids; // Never re-resolve a name after rename or deletion.
      }
      let selected;
      for (const id of waiter.ids) {
        const profile = byId.get(id);
        if (!profile || profile.bitProfileId || profile.temporary || profile.state !== 'idle' || profile.lease ||
            busy.has(id) || claims.has(id)) continue;
        if (!selected || (profile.lastUsedAt || '') < (selected.lastUsedAt || '')) selected = profile;
      }
      if (selected && hasCapacity()) waiter.finish(null, selected);
      else {
        waiter.reason = selected ? 'worker-capacity' : 'profile-busy';
        if (!waiter.waitMs) waiter.finish();
      }
    }
  }

  async function dispatch(reservation) {
    await ready;
    return serialize(async () => {
      if (closing()) return;
      if (reservation) claims.delete(reservation.profileId);
      if (!queue.size && !waiters.size) return;
      await profileStore.recoverExpiredLeases();
      const busy = new Set(Array.from(children.values(), entry => entry.profileId));
      const selected = reservation && queue.get(reservation.taskId);
      const priority = selected?.profileId === reservation?.profileId ? selected : null;
      if (priority && hasCapacity()) await admit(priority, busy);
      for (const task of queue.values()) {
        if (closing() || !hasCapacity()) break;
        if (task !== priority) await admit(task, busy);
      }
      if (waiters.size && !closing()) {
        for (const task of queue.values()) busy.add(task.profileId);
        assignPool(await profileStore.list(), busy);
      }
    });
  }

  async function admit(task, busy) {
    if (claims.has(task.profileId) || busy.has(task.profileId)) return;
    // Check at most one queued head per Profile per turn, including blocked
    // Profiles. A later job on the same Profile must never pass its head.
    busy.add(task.profileId);
    const profile = await profileStore.get(task.profileId).catch(error => {
      if (error.code !== 'PROFILE_NOT_FOUND') throw error;
      return null;
    });
    if (closing()) return;
    if (!profile || profile.id !== task.profileId) {
      queue.delete(task.id);
      return fail(task, {
        code: 'PROFILE_NOT_FOUND',
        message: 'The task Profile no longer exists; the disposable module was removed.'
      });
    }
    if (profile.lease) return;
    if (profile.state === 'error') {
      queue.delete(task.id);
      return fail(task, {
        code: 'PROFILE_CLEANUP_UNCONFIRMED',
        message: 'Profile cleanup is not confirmed; task was not started.'
      });
    }
    if (profile.state !== 'idle' || (profile.bitProfileId && bitStarting())) return;
    queue.delete(task.id);
    await launch(task, profile);
  }

  return {
    claim, occupied, reserveProfilePool, request,
    transfer: (profileId, taskId) => dispatch({ profileId, taskId }),
    release(id) { claims.delete(id); request(); },
    reason: id => claims.get(id),
    get queued() { return queue.size; },
    get waiting() { return waiters.size; },
    get active() { return claims.size || queue.size || waiters.size; },
    cancel(error) { for (const waiter of waiters) waiter.finish(error); },
    submit(task) {
      queue.set(task.id, task);
      if (claims.get(task.profileId) !== 'pool') request();
    },
    remove(id) { queue.delete(id); }
  };
}
