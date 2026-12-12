import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ProfileStore } from '../src/lib/profile-store.mjs';
import { createTaskService } from '../src/runtime/task-service.mjs';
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
  wait(id, reason = 'operations-command') { this.emit('message', { type: 'waiting', waiting: { id, reason } }); }
  async commitReady() {
    const requestId = `ready-${this.pid}`;
    this.emit('message', { type: 'operations-durable', requestId, recordType: 'event', payload: { type: 'session.ready' } });
    const ack = await until(() => this.messages.find(message => message.type === 'operations-durable-ack' && message.requestId === requestId));
    assert.equal(ack.ok, true);
  }
}

async function fixture(t) {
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
    getBitBrowserConnection: () => ({ endpoint: 'http://127.0.0.1:54345' }) });
  service.setOperationDurableHandler(async (_task, _type, value) => value);
  f = { service, profiles, bit, chrome, modulePath, workers, worker: id => until(() => workers.find(worker => worker.taskId === id)) };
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
  a.wait('premature');
  await until(async () => (await f.service.get(first.id)).waiting?.id === 'premature');
  assert.equal((await f.service.get(second.id)).state, 'queued', 'an unverified wait is not startup proof');
  await a.commitReady();
  a.wait('non-command', 'verification');
  await until(async () => (await f.service.get(first.id)).waiting?.id === 'non-command');
  assert.equal((await f.service.get(second.id)).state, 'queued', 'the right durable event and the right persisted wait are both required');
  a.wait('first-operations');
  const b = await f.worker(second.id);
  assert.equal(a.connected, true);
  a.wait('old-owner-repeated');
  await until(async () => (await f.service.get(first.id)).waiting?.id === 'old-owner-repeated');
  assert.equal((await f.service.get(third.id)).state, 'queued', 'a previously ready worker cannot release the new slot');
  await b.commitReady();
  b.wait('second-operations');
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
