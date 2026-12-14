import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ProfileStore } from '../src/lib/profile-store.mjs';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { createTaskService } from '../src/runtime/task-service.mjs';
import { openLivePage } from '../src/lib/live-workflow.mjs';
import { runAgentCli } from '../src/lib/agent-cli.mjs';
import { removeTestTree } from './test-fs.mjs';

async function until(predicate) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Profile scheduling did not settle');
}

async function fixture(t, maxConcurrentTasks = 8) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'etm-profile-pool-'));
  const workers = [];
  let tasks, ops;
  t.after(async () => {
    try { await ops?.close(); await tasks?.close(); } finally { await removeTestTree(root); }
  });
  const processAlive = pid => workers.some(w => w.pid === pid && w.connected);
  const profiles = new ProfileStore({ filePath: path.join(root, 'profiles.json'), profilesRoot: path.join(root, 'profiles'), processAlive });
  await profiles.init();
  const [a, b, c] = await Promise.all(['Alpha', 'Bravo', 'Charlie'].map(name => profiles.create({ name })));
  const bit = await profiles.create({ name: 'Bit', bitProfileId: 'external' });
  const workerFactory = () => {
    const worker = Object.assign(new EventEmitter(), { pid: 78000 + workers.length, connected: true,
      send(message, handle, options, done) {
        if (message.type === 'start') this.config = message.config;
        done?.(null);
        if (message.type === 'stop') setImmediate(() => {
          this.emit('message', { type: 'cleanup', browserClosed: true });
          this.connected = false;
          this.emit('exit', 0, null);
        });
      }
    });
    workers.push(worker);
    return worker;
  };
  tasks = createTaskService({ stateDir: path.join(root, 'tasks'), profileStore: profiles, processAlive,
    workerFactory, maxConcurrentTasks, profileUsageProbe: async () => 'inactive',
    terminateTree: async () => true, stopWaitMs: 500, terminationWaitMs: 200 });
  ops = await createOperationsService({ stateDir: root, taskService: tasks, profileStore: profiles });
  const start = (profilePool, options = {}) => ops.start({ profilePool, profileWaitMs: 5000, ...options }, { detail: 'compact' });
  const stop = op => ops.action(op.id, { action: 'stop' });
  const waitCount = n => until(async () => ((await tasks.status()).tasks.profilePoolWaiting || 0) === n);
  const running = op => until(() => workers.find(w => w.config?.taskId === op.taskId));
  return { a, b, c, bit, ops, tasks, profiles, start, stop, running, waitCount, workers };
}

test('parallel pool requests bind distinct idle Chrome profiles and immutable profile authorization', async t => {
  const { a, b, c, ops, start, stop, running, profiles } = await fixture(t);
  const fixed = await ops.start({ profileId: a.id });
  const [one, two] = await Promise.all([start(['Alpha', b.id, 'Charlie']), start(['ALPHA', 'Bravo', c.id])]);
  assert.deepEqual(new Set([one.browserSelection.profileId, two.browserSelection.profileId]), new Set([b.id, c.id]));
  for (const op of [one, two]) {
    assert.equal(op.profileDispatch.reason, 'idle');
    assert.equal(op.profileDispatch.poolSize, 3);
    const worker = await running(op);
    const id = op.browserSelection.profileId;
    assert.equal(worker.config.profile.id, id);
    assert.equal(worker.config.input.browserSelection.profileId, id);
    assert.equal(worker.config.input.authorization.accountId, 'profile:' + id);
    assert.equal((await profiles.get(id)).lease.taskId, op.taskId);
    assert.deepEqual((await ops.handoff(op.id)).sessions[0].profileDispatch, op.profileDispatch);
    await assert.rejects(ops.command(op.id, { kind: 'batch', payload: { actions: [{ type: 'click', target: { ref: 'r1' } }] } }),
      { code: 'PROFILE_POOL_REQUIRES_BROWSE' });
    assert.equal((await ops.get(op.id)).commands.length, 0);
  }
  assert.equal(fixed.profileDispatch, undefined);
  await stop(fixed);
  assert.equal((await profiles.get(a.id)).state, 'idle');
  assert.notEqual((await ops.get(one.id)).browserSelection.profileId, a.id);
  await Promise.all([stop(one), stop(two)]);
});

test('waiters are FIFO, a busy pool does not block a disjoint one, and any released member can be chosen', async t => {
  const { a, b, c, ops, start, stop, running, waitCount } = await fixture(t);
  const first = await start([a.id]);
  const second = await start([b.id]);
  await Promise.all([running(first), running(second)]);
  const pending = start([a.id, b.id]);
  await waitCount(1);
  const later = start([a.id, b.id]);
  await waitCount(2);
  const independent = await start([c.id], { profileWaitMs: 0 });
  assert.equal(independent.browserSelection.profileId, c.id);
  assert.equal((await ops.list()).length, 3);
  await stop(second);
  const next = await pending;
  assert.equal(next.browserSelection.profileId, b.id);
  assert.equal(next.profileDispatch.reason, 'profile-busy');
  assert.ok(next.profileDispatch.waitedMs > 0);
  await waitCount(1);
  await stop(first);
  const last = await later;
  assert.equal(last.browserSelection.profileId, a.id);
  await waitCount(0);
});

test('timeouts and cancellation create no operation, task or stray lease; worker capacity is distinct from pool occupancy', async t => {
  const { a, b, ops, tasks, profiles, start, stop, waitCount, running, workers } = await fixture(t, 1);
  const only = await start([a.id]);
  await running(only);
  for (const [id, profileWaitMs, reason] of [[b.id, 0, 'worker-capacity'], [a.id, 400, 'profile-busy']]) {
    await assert.rejects(start([id], { profileWaitMs }), error => {
      assert.equal(error.code, 'PROFILE_POOL_BUSY');
      const { waitedMs, ...details } = error.details;
      assert.ok(waitedMs >= profileWaitMs - 2);
      assert.deepEqual(details, { reason, created: false, poolSize: 1, waiting: 0 });
      return true;
    });
  }
  const controller = new AbortController();
  const pending = ops.start({ profilePool: [a.id] }, { signal: controller.signal });
  await waitCount(1);
  controller.abort();
  await assert.rejects(pending, { code: 'PROFILE_POOL_CANCELLED' });
  await waitCount(0);
  await stop(only);
  assert.equal((await ops.list()).length, 1);
  assert.equal((await tasks.list()).length, 1);
  assert.equal(workers.length, 1);
  assert.equal((await profiles.get(a.id)).lease, null);
  assert.equal((await profiles.get(b.id)).lease, null);
});

test('rejects unsafe, ambiguous or identity-bound pools without falling back to the default', async t => {
  const { a, bit, ops, profiles, workers, tasks } = await fixture(t);
  for (const profilePool of [null, [], [' '], [a.id, a.name], ['Alpha', 'Missing'], ['bit:external'], [bit.id], ['Bit'], Array(17).fill('Alpha')]) {
    await assert.rejects(ops.start({ profilePool }), { code: 'INVALID_PROFILE_POOL' });
  }
  for (const extra of [{ profile: a.name }, { profileId: a.id }, { browserSelection: { kind: 'profile', profileId: a.id } }]) {
    await assert.rejects(ops.start({ profilePool: [a.id], ...extra }), { code: 'PROFILE_SELECTION_CONFLICT' });
  }
  for (const extra of [{ identity: {} }, { authorization: { scope: 'identity' } }, { authorization: { accountId: 'acct' } },
    { siteSkillScope: 'public' }, { businessKind: 'social' }, { businessContext: {} }, { effectPolicy: 'prepared' }, { singleSendTransport: true }]) {
    await assert.rejects(ops.start({ profilePool: [a.id], ...extra }), { code: 'PROFILE_POOL_SCOPE' });
  }
  for (const profileWaitMs of [-1, '1', null, 10001]) {
    await assert.rejects(ops.start({ profilePool: [a.id], profileWaitMs }), { code: 'INVALID_PROFILE_POOL' });
  }
  await assert.rejects(ops.start({ profileWaitMs: 100 }), { code: 'INVALID_PROFILE_POOL' });
  await assert.rejects(ops.start({ profilePool: [a.id], authorization: { origins: [] } }), { code: 'INVALID_AUTHORIZATION' });
  assert.equal((await tasks.list()).length, 0);
  assert.equal((await ops.list()).length, 0);
  assert.equal(workers.length, 0);
  assert.equal((await profiles.get(bit.id)).lease, null);
  // An error after acquiring a reservation must not leave it occupied.
  assert.equal((await ops.start({ profilePool: [a.id], profileWaitMs: 0 })).browserSelection.profileId, a.id);
});

test('rename while waiting and another Profile named after the bound ID cannot redirect a lease', async t => {
  const { a, b, profiles, tasks, start, stop, waitCount, running } = await fixture(t);
  const [first, second] = (await profiles.list()).filter(p => !p.bitProfileId && [a.id, b.id].includes(p.id));
  const current = await start([second.name]);
  await running(current);
  const waiting = start([second.name]);
  await waitCount(1);
  await tasks.updateProfile(second.id, { name: 'Renamed' });
  await tasks.updateProfile(first.id, { name: second.name });
  await stop(current);
  const bound = await waiting;
  assert.equal(bound.browserSelection.profileId, second.id);
  assert.equal((await running(bound)).config.profile.id, second.id);
  await stop(bound);
  await tasks.updateProfile(first.id, { name: second.id });
  await assert.rejects(start([second.id]), { code: 'INVALID_PROFILE_POOL' });
  const unique = await start(['Renamed']);
  assert.equal((await running(unique)).config.profile.id, second.id);
  assert.equal((await profiles.get(first.id)).lease, null);
});

test('shutdown and stop-all cancel waiters before release of a busy Profile', async t => {
  const { a, ops, start, waitCount, running, workers } = await fixture(t);
  await running(await start([a.id]));
  const pending = assert.rejects(start([a.id]), { code: 'PROFILE_POOL_CANCELLED' });
  await waitCount(1);
  assert.deepEqual(await ops.stopAll(), { scope: 'operations-only', stopped: 1, failed: 0 });
  await pending;
  await waitCount(0);
  assert.equal(workers.length, 1);
  await running(await start([a.id]));
  const next = assert.rejects(start([a.id]), { code: 'PROFILE_POOL_CANCELLED' });
  await waitCount(1);
  await ops.close();
  await next;
  await waitCount(0);
  assert.equal(workers.length, 2);
});

test('a claimed slot is not stolen by an explicit start racing with admission', async t => {
  const { a, tasks, ops, stop, running, workers } = await fixture(t, 1);
  const reservation = await tasks.reserveProfilePool([a.id], 0);
  try {
    await assert.rejects(tasks.openProfile(a.id), { code: 'PROFILE_OPERATION_ACTIVE' });
    await assert.rejects(tasks.updateProfile(a.id, { modePolicy: 'batch' }), { code: 'PROFILE_OPERATION_ACTIVE' });
    const racing = await ops.start({ profileId: a.id });
    const owner = await ops.start({ profileId: a.id });
    assert.equal(workers.length, 0);
    reservation.release(owner.taskId);
    await running(owner);
    assert.equal(workers.length, 1);
    await stop(owner);
    await running(racing);
  } finally { reservation.release(); }
});

test('CLI fails closed instead of binding the default on an older Manager', async () => {
  for (const action of ['open', 'start']) {
    await assert.rejects(runAgentCli('ops', action, ['http://public.test'], {}, {
      assertAllowedOptions() {}, parseJsonInput: async () => ({ profilePool: ['A'] }),
      apiContext: async () => ({ manager: { capabilities: ['operations.durable', 'agent.live-workflow'] } }),
      cliError: code => Object.assign(new Error(code), { code }),
      requestJson() { assert.fail('A request reached an incompatible Manager'); }
    }), { code: 'PROFILE_POOL_RUNTIME_REQUIRED' });
  }
});

test('ops open returns the pool binding and wait metrics with its first command', async () => {
  const profileDispatch = { poolSize: 2, reason: 'idle', waitedMs: 12 };
  const reply = await openLivePage({ url: 'http://public.test', body: {},
    start: async () => ({ operation: { id: 'op', taskId: 'task', profileName: 'Alpha', profileDispatch } }),
    request: async () => ({ command: { status: 'confirmed' } }) });
  assert.deepEqual(reply.profileDispatch, profileDispatch);
  assert.equal(reply.profileName, 'Alpha');
});
