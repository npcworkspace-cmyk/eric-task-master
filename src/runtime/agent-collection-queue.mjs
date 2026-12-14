import path from 'node:path';
import { JsonStore } from '../lib/json-store.mjs';
import { fingerprint, opsError } from '../lib/operations-contracts.mjs';

const ID = /^[A-Za-z0-9_-]{1,64}$/u;
const PROFILE = /^(?:bit:)?[A-Za-z0-9_-]{1,100}$/u;
const DAY = 86400000;
const CAPACITY = 24;
const ACTIVE = new Set(['queued', 'running']);
const retryableAdmission = new Set(['BIT_PROFILE_BUSY', 'PROFILE_LEASED', 'PROFILE_BUSY', 'MANAGER_STOPPING', 'COLLECTION_INTERRUPTED']);
const iso = (time) => new Date(time).toISOString();

function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw opsError('INVALID_COLLECTION_PLAN', 'Collection plans only accept documented read-only fields');
  }
}

function normalize(input, now) {
  fields(input, ['queueId', 'runAt', 'repeat', 'concurrency', 'jobs']);
  if (typeof input.queueId !== 'string' || !ID.test(input.queueId)) throw opsError('QUEUE_ID_REQUIRED', 'Use a stable queueId of letters, numbers, underscores or hyphens');
  const runAt = input.runAt === undefined ? null : Date.parse(input.runAt);
  if (runAt !== null && (typeof input.runAt !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/iu.test(input.runAt) || !Number.isFinite(runAt) || runAt > now + 7 * DAY)) {
    throw opsError('INVALID_COLLECTION_SCHEDULE', 'runAt needs an explicit timezone and can be at most seven days ahead');
  }
  const concurrency = input.concurrency ?? 2;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4 || !Array.isArray(input.jobs) || !input.jobs.length || input.jobs.length > 8) {
    throw opsError('INVALID_COLLECTION_PLAN', 'Use 1–8 jobs with concurrency 1–4');
  }
  let repeat = null;
  if (input.repeat !== undefined) {
    fields(input.repeat, ['count', 'intervalMs']);
    const { count, intervalMs } = input.repeat;
    if (!Number.isInteger(count) || count < 2 || count > 5 || !Number.isInteger(intervalMs) || intervalMs < 60000 ||
        (runAt ?? now) + (count - 1) * intervalMs > now + 7 * DAY) throw opsError('INVALID_COLLECTION_SCHEDULE', 'Repeat needs 2–5 runs at least one minute apart, ending within seven days');
    repeat = { count, intervalMs };
  }
  const ids = new Set();
  const jobs = input.jobs.map((job) => {
    fields(job, ['id', 'profileId', 'pages']);
    if (typeof job.id !== 'string' || !ID.test(job.id) || ids.has(job.id) || typeof job.profileId !== 'string' || !PROFILE.test(job.profileId) ||
        !Array.isArray(job.pages) || !job.pages.length || job.pages.length > 10) throw opsError('INVALID_COLLECTION_JOB', 'Each job needs a unique id, exact Profile ID and 1–10 pages');
    ids.add(job.id);
    const seen = new Set();
    const pages = job.pages.map((page) => {
      fields(page, ['url', 'selector']);
      let url;
      try { if (typeof page.url === 'string' && page.url.length <= 1024) url = new URL(page.url); } catch { /* reject below */ }
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search ||
          typeof page.selector !== 'string' || !page.selector.trim() || page.selector.length > 200 || seen.has(url.href)) {
        throw opsError('INVALID_COLLECTION_PAGE', 'Each page needs a unique exact HTTP(S) URL without query/credentials, and a bounded selector');
      }
      seen.add(url.href);
      return { url: url.href, selector: page.selector.trim() };
    });
    return { id: job.id, profileId: job.profileId, pages };
  });
  if (jobs.reduce((total, job) => total + job.pages.length, 0) * (repeat?.count ?? 1) > 80) {
    throw opsError('INVALID_COLLECTION_PLAN', 'A plan may read up to 80 pages across all runs');
  }
  return { queueId: input.queueId, runAt, concurrency, repeat, jobs };
}

function find(state, id) {
  const queue = state.queues.find((item) => item.id === id);
  if (!queue) throw opsError('COLLECTION_QUEUE_NOT_FOUND', 'Collection queue was not found', 404);
  return queue;
}

function view({ digest, jobs, ...queue }, full = false) {
  const counts = Object.fromEntries(['queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled', 'expired'].map((status) => [status, jobs.filter((job) => job.status === status).length]));
  const status = queue.cancelledAt ? (counts.running ? 'cancelling' : counts.interrupted ? 'interrupted' : 'cancelled') : counts.running ? 'running' : counts.queued ? 'queued' :
    counts.completed === jobs.length ? 'completed' : counts.completed ? 'partial' : counts.interrupted ? 'interrupted' : counts.expired === jobs.length ? 'expired' : 'failed';
  return { ...queue, status, counts, ...(full ? { jobs } : {}) };
}

export const collectionQueueFile = (stateDir) => path.join(stateDir, 'agent-collection-queue.json');

export async function createAgentCollectionQueue({ stateDir, operations, profileStore, assertCurrentState, now = Date.now, tickMs = 750, onError, runtimeMetrics }) {
  const store = new JsonStore(collectionQueueFile(stateDir), { version: 1, queues: [] });
  const live = new Map();
  let closed = false, abandoned = false, tickPromise = null;
  let timer = null, scheduledAt = Infinity, requestedAt = Infinity;
  const read = async () => {
    const state = await store.read();
    if (state.version !== 1 || !Array.isArray(state.queues)) throw opsError('INVALID_COLLECTION_STORE', 'Unexpected collection queue format', 409);
    return state;
  };
  const initial = await read();
  const restart = initial.queues.flatMap((queue) => queue.jobs.filter((job) => job.status === 'running').map((job) => ({ queueId: queue.id, job })));
  // An interrupted job is not replayed. Completed page receipts and future jobs survive independently.
  for (const { queueId, job } of restart) {
    const stopped = job.operationId ? await stopOperation(job.operationId) : false;
    await changeJob(queueId, job.key, (item) => {
      item.status = 'interrupted'; item.finishedAt = iso(now());
      item.error = stopped ? 'MANAGER_RESTARTED' : 'INSPECT_INTERRUPTED_OPERATION';
    });
  }

  async function exactProfile(identifier) {
    const profile = await profileStore.get(identifier);
    if (!profile) throw opsError('PROFILE_NOT_FOUND', 'The explicitly bound Profile no longer exists', 404);
    if (identifier !== profile.id && (!profile.bitProfileId || identifier !== `bit:${profile.bitProfileId}`)) {
      throw opsError('EXACT_PROFILE_REQUIRED', 'Use an exact Profile ID or a previously bound bit:ID, not a name or default');
    }
    return profile;
  }

  async function stopOperation(id) {
    try {
      const stopped = await operations.action(id, { action: 'stop' }, { detail: 'compact' });
      return stopped.status === 'stopped' && stopped.task?.state === 'stopped';
    } catch { return false; }
  }

  async function changeJob(queueId, key, update) {
    await store.update((state) => { const queue = find(state, queueId); update(queue.jobs.find((job) => job.key === key), queue); });
  }

  async function ensureActive(queueId, key) {
    if (closed) throw opsError('COLLECTION_INTERRUPTED', 'The local Manager is stopping', 409);
    await assertCurrentState?.();
    const queue = find(await read(), queueId);
    if (closed) throw opsError('COLLECTION_INTERRUPTED', 'The local Manager is stopping', 409);
    if (queue.cancelledAt || queue.jobs.find((job) => job.key === key).status !== 'running') throw opsError('COLLECTION_CANCELLED', 'The queue was cancelled', 409);
  }

  async function execute(queue, job) {
    let operationId = null, status = 'completed', errorCode;
    const send = async (commandId, actions, preconditions = []) => {
      await ensureActive(queue.id, job.key);
      const started = performance.now();
      await operations.command(operationId, { commandId, kind: 'batch', payload: { actions, preconditions } });
      const deadline = Date.now() + 30000;
      do {
        const reply = await operations.waitCommand(operationId, commandId, 750, { detail: 'full' });
        // The scheduler may notice the exact run cap after the last read
        // commits but before we receive it. Accept that final receipt only,
        // never run another command or resume the paused operation.
        const finalReceipt = commandId === `page-${job.pages.length}-read` && reply.operationStatus === 'paused' &&
          reply.pauseReason?.code === 'OPERATION_BUDGET_EXCEEDED';
        if (reply.status === 'confirmed' && (reply.operationStatus === 'running' || finalReceipt) &&
            !reply.needsDecision && !reply.identityStatus?.warning && !reply.manualLock && !reply.storageFailure && !reply.unresolvedActionCount) {
          runtimeMetrics?.record('collectionStep',performance.now()-started);
          return reply;
        }
        if (reply.status !== 'pending' || reply.operationStatus !== 'running') throw opsError(reply.reason || 'COLLECTION_READ_FAILED', 'Inspect the original operation receipt', 409);
        await ensureActive(queue.id, job.key);
      } while (Date.now() < deadline);
      throw opsError('COLLECTION_COMMAND_TIMEOUT', 'Inspect the original operation receipt', 409);
    };
    try {
      await ensureActive(queue.id, job.key);
      const profile = await exactProfile(job.profileId);
      if (profile.id !== job.boundProfileId) throw opsError('EXACT_PROFILE_REQUIRED', 'The Profile binding changed since queue creation', 409);
      const operation = await operations.start({ profileId: profile.id, mode: 'operations', showCursor: false,
        goal: `Scheduled read: ${queue.id}/${job.key}`, budgets: { maxRuns: job.pages.length * 2, maxDurationMs: 15 * 60000 },
        authorization: { origins: [...new Set(job.pages.map(({ url }) => new URL(url).origin))], allowedActions: ['navigate', 'read'], expiresAt: iso(job.expireAt) } }, { detail: 'compact' });
      operationId = operation.id;
      await changeJob(queue.id, job.key, (item) => { item.operationId = operationId; item.taskId = operation.taskId; });
      for (const [index, page] of job.pages.entries()) {
        const navigateId = `page-${index + 1}-navigate`, commandId = `page-${index + 1}-read`;
        await send(navigateId, [{ type: 'navigate', value: page.url, effect: false, expected: { url: page.url } }]);
        const reply = await send(commandId, [{ type: 'read', target: { selector: page.selector } }], [{ url: page.url }]);
        const result = reply.result?.actions?.[0];
        if (typeof result?.text !== 'string' || !result.text.trim()) throw opsError('COLLECTION_READ_UNVERIFIED', 'No verified text; inspect the original receipt', 409);
        const text = result.text;
        await changeJob(queue.id, job.key, (item) => {
          item.receipts.push({ url: page.url, navigateId, commandId, textPreview: text.slice(0, 512), truncated: text.length > 512 || Boolean(result.textContinuation), completedAt: iso(now()) });
        });
      }
    } catch (error) {
      errorCode = error.code || 'COLLECTION_RUN_FAILED';
      status = errorCode === 'COLLECTION_CANCELLED' ? 'cancelled' : !operationId && retryableAdmission.has(errorCode) ? 'queued' :
        errorCode === 'COLLECTION_INTERRUPTED' ? 'interrupted' : 'failed';
    } finally {
      if (!abandoned && operationId && !(await stopOperation(operationId))) { status = 'interrupted'; errorCode = 'COLLECTION_RELEASE_UNCONFIRMED'; }
      if (!abandoned) await changeJob(queue.id, job.key, (item, current) => {
        item.status = current.cancelledAt && status !== 'interrupted' ? 'cancelled' : status;
        if (item.status === 'queued') { item.retryAt = now() + 5000; delete item.startedAt; }
        else item.finishedAt = iso(now());
        if (item.status === 'completed') delete item.error;
        else if (errorCode) item.error = errorCode;
        if (operationId && ['failed', 'interrupted'].includes(item.status) && !current.cancelledAt) {
          item.recovery = { next: 'inspect-live', nextIndex: item.receipts.length, operationId };
          // Stop scheduled copies of this job, never other jobs or Profiles.
          for (const later of current.jobs) {
            if (later.id !== item.id || later.run <= item.run || later.status !== 'queued') continue;
            later.status = 'cancelled'; later.finishedAt = iso(now());
            later.error = 'COLLECTION_LIVE_REVIEW_REQUIRED'; later.blockedBy = item.key;
          }
        }
      });
    }
  }

  async function dispatch() {
    if (closed) return Infinity;
    await assertCurrentState?.();
    const state = await read();
    const profiles = new Set([...live.values()].map((item) => item.profileId));
    let nextAt = Infinity;
    for (const queue of state.queues) {
      if (queue.cancelledAt) continue;
      let running = [...live.values()].filter((item) => item.queueId === queue.id).length;
      for (const job of queue.jobs) {
        if (closed || job.status !== 'queued') continue;
        const time = now();
        if (job.expireAt <= time) {
          await changeJob(queue.id, job.key, (item) => { if (item.status === 'queued') { item.status = 'expired'; item.finishedAt = iso(now()); } });
          continue;
        }
        const eligibleAt = Math.max(job.runAt, job.retryAt ?? 0);
        if (eligibleAt > time) { nextAt = Math.min(nextAt, eligibleAt, job.expireAt); continue; }
        // Completion of our own jobs wakes the queue; only the expiry needs a timer.
        if (live.size >= 4 || running >= queue.concurrency || profiles.has(job.boundProfileId)) {
          nextAt = Math.min(nextAt, job.expireAt); continue;
        }
        if (runtimeMetrics && live.size >= runtimeMetrics.pressure().width) {
          nextAt = Math.min(nextAt, job.expireAt, now() + tickMs);
          continue;
        }
        let profile;
        try { profile = await exactProfile(job.profileId); } catch (error) {
          if (error.code !== 'PROFILE_NOT_FOUND' && error.code !== 'EXACT_PROFILE_REQUIRED') throw error;
          await changeJob(queue.id, job.key, (item) => { if (item.status === 'queued') { item.status = 'failed'; item.error = error.code; item.finishedAt = iso(now()); } });
          continue;
        }
        const leaseExpiry = Date.parse(profile.lease?.expiresAt);
        if (leaseExpiry > now()) {
          // Another owner can release this Profile before its lease expires.
          nextAt = Math.min(nextAt, job.expireAt, leaseExpiry, now() + tickMs); continue;
        }
        let reserved = false;
        await changeJob(queue.id, job.key, (item, current) => {
          if (closed || current.cancelledAt || item.status !== 'queued') return;
          item.status = 'running'; item.startedAt = iso(now()); delete item.error; reserved = true;
        });
        if (!reserved) continue;
        const key = `${queue.id}:${job.key}`;
        profiles.add(job.boundProfileId); running++;
        const promise = execute(queue, job).catch((error) => onError?.(error)).finally(() => { live.delete(key); wake(now()); });
        live.set(key, { queueId: queue.id, profileId: job.boundProfileId, promise });
      }
    }
    return nextAt;
  }

  function clearWake() { clearTimeout(timer); timer = null; scheduledAt = Infinity; }

  function wake(at) {
    if (closed || !Number.isFinite(at)) return;
    if (tickPromise) { requestedAt = Math.min(requestedAt, at); return; }
    if (scheduledAt <= at) return;
    const waitMs = Math.ceil(at - now());
    if (waitMs <= 0) { void tick(); return; }
    clearWake(); scheduledAt = at;
    timer = setTimeout(() => { clearWake(); void tick(); }, waitMs);
    timer.unref();
  }

  function tick() {
    if (closed) return Promise.resolve();
    if (tickPromise) return tickPromise;
    clearWake();
    let nextAt = Infinity;
    return tickPromise = dispatch().then((at) => { nextAt = at; }).catch((error) => {
      if (['MANAGER_STATE_CHANGED', 'STATE_STORE_EXTERNALLY_MODIFIED'].includes(error.code)) fence({ abandonState: true });
      else nextAt = now() + tickMs;
      onError?.(error);
    }).finally(() => {
      tickPromise = null;
      const at = Math.min(nextAt, requestedAt);
      requestedAt = Infinity;
      wake(at);
    });
  }
  function fence({ abandonState = false } = {}) { closed = true; abandoned ||= abandonState; clearWake(); }
  if (initial.queues.some((queue) => !queue.cancelledAt && queue.jobs.some((job) => job.status === 'queued'))) wake(now());

  async function create(input) {
    if (closed) throw opsError('COLLECTION_QUEUE_CLOSED', 'The local Manager is stopping', 503);
    const plan = normalize(input, now()), digest = fingerprint(plan);
    const previous = (await read()).queues.find((queue) => queue.id === plan.queueId);
    const assertDigest = (queue) => {
      if (queue.digest !== digest) throw opsError('COLLECTION_QUEUE_ID_CONFLICT', 'This queueId belongs to a different plan', 409);
      return view(queue, true);
    };
    if (previous) return assertDigest(previous);
    const jobsById = await Promise.all(plan.jobs.map(async (job) => ({ ...job, boundProfileId: (await exactProfile(job.profileId)).id })));
    const base = plan.runAt ?? now();
    const jobs = Array.from({ length: plan.repeat?.count ?? 1 }, (_, index) => {
      const runAt = base + index * (plan.repeat?.intervalMs ?? 0);
      return jobsById.map((job) => ({ ...job, key: `run-${index + 1}-${job.id}`, run: index + 1, runAt, expireAt: runAt + DAY, status: 'queued', receipts: [] }));
    }).flat();
    let result;
    await store.update((state) => {
      const existing = state.queues.find((queue) => queue.id === plan.queueId);
      if (existing) { result = assertDigest(existing); return; }
      if (closed) throw opsError('COLLECTION_QUEUE_CLOSED', 'The local Manager is stopping', 503);
      if (state.queues.length >= CAPACITY) throw opsError('COLLECTION_QUEUE_CAPACITY', `Queue history is capped at ${CAPACITY} plans in this Manager`, 409);
      const queue = { id: plan.queueId, digest, createdAt: iso(now()), concurrency: plan.concurrency, jobs };
      state.queues.push(queue); result = view(queue, true);
    });
    wake(now());
    return result;
  }

  async function cancel(id) {
    const state = await store.update((draft) => {
      const queue = find(draft, id);
      if (!queue.jobs.some(({ status }) => ACTIVE.has(status))) return;
      queue.cancelledAt ||= iso(now());
      for (const job of queue.jobs) if (job.status === 'queued') { job.status = 'cancelled'; job.finishedAt = queue.cancelledAt; }
    });
    wake(now());
    return view(find(state, id), true);
  }

  return { create, cancel, tick, fence,
    list: async () => (await read()).queues.map((queue) => view(queue)),
    get: async (id) => view(find(await read(), id), true),
    close: async (options) => { fence(options); await tickPromise; await Promise.allSettled([...live.values()].map(({ promise }) => promise)); } };
}
