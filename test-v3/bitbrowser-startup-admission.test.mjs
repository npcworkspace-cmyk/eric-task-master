import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ProfileStore } from '../src/lib/profile-store.mjs';
import { createTaskService } from '../src/runtime/task-service.mjs';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { bitWindowInactive } from '../src/runtime/bitbrowser-agent.mjs';
import { removeTestTree } from './test-fs.mjs';

async function until(predicate) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Timed out waiting for task lifecycle');
}

class Worker extends EventEmitter {
  constructor(pid) { super(); this.pid = pid; this.connected = true; this.messages = []; }
  send(message, _handle, _options, callback) {
    this.messages.push(message);
    callback?.(null);
    if (message.type === 'start') this.taskId = message.config.taskId;
    if (message.type === 'stop' && !this.ignoreStop) setImmediate(() => {
      this.emit('message', { type: 'cleanup', browserClosed: true });
      this.exit();
    });
  }
  exit() {
    if (!this.connected) return;
    this.connected = false;
    this.exitCode = 0;
    this.emit('exit', 0, null);
  }
  offer(slot = 1) { this.emit('message', { type: 'operations-ready', slot }); }
  async commitReady() {
    const requestId = `ready-${this.pid}`;
    this.emit('message', { type: 'operations-durable', requestId, recordType: 'event', payload: { type: 'session.ready' } });
    const ack = await until(() => this.messages.find(message => message.type === 'operations-durable-ack' && message.requestId === requestId));
    assert.equal(ack.ok, true);
  }
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'etm-bit-startup-admission-'));
  let f;
  t.after(async () => { try { await f?.service.close({ abandonState: f.fenced === true }); } finally { await removeTestTree(root); } });
  const workers = [];
  const processAlive = pid => workers.some(worker => worker.pid === pid && worker.connected);
  const profiles = new ProfileStore({ filePath: path.join(root, 'profiles.json'), profilesRoot: path.join(root, 'profiles'), processAlive });
  await profiles.init();
  const bit = await Promise.all(['a', 'b', 'c'].map(name => profiles.create({ name: `Bit ${name}`, bitProfileId: `startup-${name}` })));
  const chrome = await profiles.create({ name: 'Chrome' });
  const modulePath = path.join(root, 'job.mjs');
  await writeFile(modulePath, 'export async function run() {}\n');
  const service = createTaskService({ stateDir: path.join(root, 'tasks'), profileStore: profiles, processAlive,
    workerFactory: () => { const worker = new Worker(51000 + workers.length); workers.push(worker); return worker; },
    terminateTree: async pid => { workers.find(worker => worker.pid === pid)?.exit(); return true; },
    profileUsageProbe: async () => 'inactive', heartbeatTimeoutMs: 3000, stopWaitMs: 100, terminationWaitMs: 50,
    getBitBrowserConnection: () => ({ endpoint: 'http://127.0.0.1:54345' }), ...options });
  service.setOperationDurableHandler(async (_task, _type, value) => value);
  f = { root, service, profiles, bit, chrome, modulePath, workers, worker: id => until(() => workers.find(worker => worker.taskId === id)) };
  return f;
}

test('one Bit startup at a time before fork or lease, while native and ready Bit tasks stay concurrent', async t => {
  const f = await fixture(t);
  const first = await f.service.createOperation({ profileId: f.bit[0].id });
  const second = await f.service.createOperation({ profileId: f.bit[1].id });
  const third = await f.service.createOperation({ profileId: f.bit[2].id });
  const native = await f.service.create({ modulePath: f.modulePath, profileId: f.chrome.id });
  const a = await f.worker(first.id);
  await f.worker(native.id);
  assert.equal(f.workers.length, 2, 'only one of the three external workers was forked');
  assert.equal((await f.service.get(second.id)).state, 'queued');
  assert.equal((await f.profiles.get(f.bit[1].id)).lease, null);
  assert.equal((await f.profiles.get(f.bit[2].id)).lease, null);
  a.offer();
  assert.equal((await f.service.get(first.id, { internal:true })).commandSlot, undefined);
  assert.equal((await f.service.get(second.id)).state, 'queued', 'a premature slot is not startup proof');
  await a.commitReady();
  a.offer(2);
  assert.equal((await f.service.get(second.id)).state, 'queued', 'the first command slot cannot be skipped');
  a.offer();
  const b = await f.worker(second.id);
  const saved = JSON.parse(await readFile(path.join(f.root, 'tasks', 'tasks.json'), 'utf8'));
  assert.ok(saved.tasks.find(task => task.id === first.id).bitReadyProof);
  assert.equal(a.connected, true);
  a.offer();
  assert.equal((await f.service.get(first.id, { internal:true })).commandSlot, 1);
  assert.equal((await f.service.get(third.id)).state, 'queued', 'a previously ready worker cannot release the new slot');
  await b.commitReady();
  b.offer();
  await f.worker(third.id);
  assert.equal(a.connected && b.connected, true);
});

test('a failed startup quarantines only its own Profile and admits the next', async t => {
  const f = await fixture(t);
  const first = await f.service.createOperation({ profileId: f.bit[0].id });
  const second = await f.service.createOperation({ profileId: f.bit[1].id });
  const a = await f.worker(first.id);
  a.exit();
  await f.worker(second.id);
  const failed = await f.service.get(first.id);
  const held = await f.profiles.get(f.bit[0].id);
  assert.equal(failed.cleanup.status, 'unconfirmed');
  assert.equal(held.state, 'error');
  assert.equal(held.lease.taskId, first.id);
});

test('a slow Bit detail lookup can finish without relaxing local PID checks', async () => {
  const profileId = 'slow-detail';
  const fetchImpl = async (url, { signal }) => {
    if (url.pathname === '/browser/detail') await delay(1250, null, {signal});
    const data = { '/browser/detail': { id:profileId }, '/browser/opened/ids': [], '/browser/pids': {} }[url.pathname];
    return { ok:true, json:async () => ({ success:true, data }) };
  };
  assert.equal(await bitWindowInactive({ endpoint:'http://127.0.0.1:54445', profileId, fetchImpl }), true);
});

test('a read-only Bit recheck needs the exact external binding and independent absence signals', async () => {
  const endpoint = 'http://127.0.0.1:54445';
  const profileId = 'startup-a';
  for (const [detail, opened, pids, inactive] of [
    [{ id: profileId }, ['other'], {}, true],
    [{ id: 'other' }, [], {}, false],
    [{ id: profileId }, [profileId], {}, false],
    [{ id: profileId }, [null], {}, false],
    [{ id: profileId }, [], { [profileId]: 88 }, false],
    [{ id: profileId }, [], { other: 88 }, false],
    [{ id: profileId }, [], { [profileId]: null }, false],
    [{ id: profileId }, [], null, false]
  ]) {
    const calls = [];
    const fetchImpl = async (url, req) => {
      calls.push([url.pathname, JSON.parse(req.body)]);
      const data = { '/browser/detail': detail, '/browser/opened/ids': opened, '/browser/pids': pids }[url.pathname];
      return { ok: true, json: async () => ({ success: true, data }) };
    };
    assert.equal(await bitWindowInactive({ endpoint, profileId, fetchImpl }), inactive);
    assert.deepEqual(calls, [['/browser/detail', { id: profileId }], ['/browser/opened/ids', {}],
      ['/browser/pids', { ids: [profileId] }]].slice(0, calls.length));
  }
  assert.equal(await bitWindowInactive({ endpoint, profileId, fetchImpl: async () => { throw Error('offline'); } }), false);
});

test('dead, ready Bit Worker releases only after expiry and exact checks; job stays failed without replay', async t => {
  let endpoint = 'http://127.0.0.1:54445';
  const original = endpoint;
  const f = await fixture(t, { leaseTtlMs: 2000, reaperIntervalMs: 50, getBitBrowserConnection: () => ({ endpoint }) });
  const ops = await createOperationsService({ stateDir: f.root, taskService: f.service, profileStore: f.profiles });
  t.after(() => ops.close());
  let calls = 0;
  let open = true;
  t.mock.method(globalThis, 'fetch', async url => {
    calls++;
    const data = { '/browser/detail': { id: 'startup-a' }, '/browser/opened/ids': open ? ['startup-a'] : [], '/browser/pids': {} }[url.pathname];
    return { ok: true, json: async () => ({ success: true, data }) };
  });
  const op = await ops.start({ profileId: f.bit[0].id });
  const worker = await f.worker(op.taskId);
  await worker.commitReady();
  worker.offer();
  await until(async () => (await f.service.get(op.taskId, { internal:true })).commandSlot === 1);
  worker.exit();
  const profile = () => f.profiles.get(f.bit[0].id);
  await until(async () => (await profile()).state === 'error');
  assert.equal(calls, 0);
  endpoint = 'http://127.0.0.1:54444';
  await delay(Math.max(0, Date.parse((await profile()).lease.expiresAt) - Date.now()) + 150);
  assert.equal(calls, 0);
  endpoint = original;
  await until(() => calls >= 2);
  assert.equal((await profile()).state, 'error');
  await ops.store.update(d => d.actions.push({ operationId: op.id, actionId: 'external', effect: true, status: 'unknown' }));
  open = false;
  await delay(150);
  assert.equal((await profile()).state, 'error');
  await ops.store.update(d => { d.actions[0].status = 'failed'; d.operations[0].pending = 'in-flight'; });
  await delay(150);
  assert.equal((await profile()).state, 'error');
  await ops.store.update(d => { d.operations[0].pending = null; });
  await until(async () => !(await profile()).lease);
  assert.equal((await profile()).state, 'idle');
  const task = await f.service.get(op.taskId);
  assert.equal(task.state, 'error');
  assert.equal(task.error.code, 'TASK_WORKER_EXITED');
  assert.equal(task.cleanup.status, 'confirmed');
  assert.equal((await ops.get(op.id)).status, 'failed');
  assert.equal(f.workers.length, 1);
});

test('a renewed or replaced Bit lease invalidates an in-flight inactivity check', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'etm-bit-renew-'));
  t.after(() => removeTestTree(root));
  let clock = Date.now();
  const profiles = new ProfileStore({ filePath: path.join(root, 'profiles.json'), profilesRoot: path.join(root, 'profiles'),
    processAlive: () => false, now: () => clock });
  await profiles.init();
  const p = await profiles.create({ name: 'race', bitProfileId: 'test-race' });
  const taskId = 'task_' + '5'.repeat(32);
  const { lease } = await profiles.acquireLease(p.id, { ownerId: 'task:' + taskId, kind: 'task', taskId, pid: 54321,
    nonce: 'nonce-test', ttlMs: 2000 });
  await profiles.markLeaseError(p.id, lease);
  clock += 3000;
  const snapshot = await profiles.get(p.id);
  await profiles.renewLease(p.id, { ...lease, ttlMs: 2000 });
  clock += 3000;
  assert.equal(await profiles.releaseInactiveBitLease(snapshot), false);
  assert.ok((await profiles.get(p.id)).lease);
  assert.equal(await profiles.releaseInactiveBitLease(await profiles.get(p.id)), true);
  const next = await profiles.acquireLease(p.id, { ...lease, nonce: 'next-lease', ttlMs: 2000 });
  await profiles.markLeaseError(p.id, next.lease);
  clock += 3000;
  assert.equal(await profiles.releaseInactiveBitLease(snapshot), false);
  assert.equal((await profiles.get(p.id)).lease.generation, next.lease.generation);
});

test('a queued startup stops without a Worker and fencing cannot launch later queued Bit jobs', async t => {
  const f = await fixture(t);
  const first = await f.service.createOperation({ profileId: f.bit[0].id });
  const queued = await f.service.createOperation({ profileId: f.bit[1].id });
  const later = await f.service.createOperation({ profileId: f.bit[2].id });
  const a = await f.worker(first.id);
  assert.equal((await f.service.stop(queued.id)).cleanup.status, 'not-required');
  assert.equal((await f.profiles.get(f.bit[1].id)).lease, null);
  f.fenced = true;
  assert.deepEqual(await f.service.containForStateRecovery(), { tasks: 1, profiles: 0 });
  assert.equal(a.connected, false);
  assert.equal(f.workers.some(worker => worker.taskId === later.id), false);
  assert.equal(f.workers.length, 1);
});

test('startup timeout is bounded even when a Bit Worker still sends heartbeats', async t => {
  const f = await fixture(t);
  const now = Date.now;
  let clockOffset = 0;
  t.mock.method(Date, 'now', () => now() + clockOffset);
  const first = await f.service.createOperation({ profileId: f.bit[0].id });
  const second = await f.service.createOperation({ profileId: f.bit[1].id });
  const a = await f.worker(first.id);
  await f.service.get(first.id); // Start dispatch has returned and the watchdog is armed.
  a.ignoreStop = true;
  clockOffset = 121000;
  a.emit('message', { type: 'heartbeat' });
  await f.worker(second.id);
  const { events, task } = await f.service.events(first.id);
  assert.ok(events.some(event => event.type === 'task.stopping' && event.data.code === 'BITBROWSER_STARTUP_TIMEOUT'));
  assert.equal(task.cleanup.status, 'unconfirmed');
});
