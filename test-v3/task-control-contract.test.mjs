import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { JsonStore } from '../src/lib/json-store.mjs';
import { ProfileStore } from '../src/lib/profile-store.mjs';
import { createTaskService } from '../src/runtime/task-service.mjs';
import { nextOperationCommand } from '../src/runtime/task-worker.mjs';
import { removeTestTree } from './test-fs.mjs';

class ContractWorker extends EventEmitter {
  constructor(pid, kind, alive) {
    super();
    this.pid = pid;
    this.kind = kind;
    this.alive = alive;
    this.connected = true;
    this.messages = [];
    this.resumeMode = 'accepted';
    alive.add(pid);
  }

  send(message, _handle, _options, callback) {
    this.messages.push(message);
    if (message.type === 'resume') this.emit('resume-requested');
    if (message.type === 'resume' && this.resumeMode === 'stalled-send') return;
    callback?.(null);
    if (message.type === 'start') this.config = message.config;
    if (message.type === 'operations-command' && !this.dropCommandAck) {
      this.emit('message', { type: 'operations-accepted', slot:message.slot, commandId:message.command.commandId });
    }
    if (message.type === 'open') queueMicrotask(() => this.emit('message', { type: 'ready' }));
    if (message.type === 'stop' || message.type === 'close') {
      queueMicrotask(() => this.finish('stopped'));
    }
    if (message.type !== 'resume' || this.resumeMode === 'missing-ack') return;
    this.emit('message', {
      type: 'resume_ack', requestId: message.requestId, waitId: message.waitId,
      accepted: this.resumeMode !== 'rejected',
      ...(this.resumeMode === 'rejected' ? { reason: 'TASK_PROBE_MISMATCH' } : {})
    });
    if (this.resumeMode === 'rejected' || this.resumeMode === 'ack-only') return;
    this.emit('message', { type: 'resumed', waitId: message.waitId });
    if (this.resumeMode === 'fast-exit') this.finish('finished');
  }

  finish(state = 'finished') {
    if (!this.alive.has(this.pid)) return;
    if (this.kind === 'profile') {
      this.emit('message', { type: 'closed', browserClosed: true });
    } else {
      this.emit('message', { type: 'state', state });
      this.emit('message', { type: 'cleanup', browserClosed: true });
    }
    this.alive.delete(this.pid);
    this.connected = false;
    this.exitCode = 0;
    this.signalCode = null;
    this.emit('exit', 0, null);
  }
}

async function fixture(t, serviceOptions = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-control-contract-'));
  const alive = new Set();
  const workers = [];
  const profileStore = new ProfileStore({
    filePath: path.join(root, 'profiles.json'), profilesRoot: path.join(root, 'profiles'),
    processAlive: (pid) => alive.has(pid)
  });
  await profileStore.init();
  const profile = await profileStore.create({ name: 'Contract' });
  const factory = (_file, kind) => {
    const worker = new ContractWorker(87000 + workers.length, kind, alive);
    workers.push(worker);
    return worker;
  };
  const service = createTaskService({
    stateDir: path.join(root, 'tasks'), profileStore,
    workerFactory: factory, profileWorkerFactory: factory,
    processAlive: (pid) => alive.has(pid), profileUsageProbe: async () => 'inactive',
    terminateTree: async (pid) => { workers.find((worker) => worker.pid === pid)?.finish('stopped'); return true; },
    stopWaitMs: 100, terminationWaitMs: 100, ...serviceOptions
  });
  t.after(async () => {
    await service.close();
    assert.equal(alive.size, 0, 'the isolated fixture must release all fake workers');
    await removeTestTree(root);
  });
  await service.list();
  const source = path.join(root, 'job.mjs');
  await writeFile(source, 'export async function run() { return "original"; }\n');
  return { root, profile, profileStore, service, source, workers, body: { modulePath: source, profileId: profile.id } };
}

async function waitingTask(env) {
  const task = await env.service.create(env.body);
  await env.service.get(task.id);
  const worker = env.workers.at(-1);
  worker.emit('message', { type: 'waiting', waiting: { id: 'wait_contract', reason: 'verification', probeId: 'probe_contract' } });
  assert.equal((await env.service.get(task.id)).state, 'waiting');
  return { task, worker };
}

test('invalid requests never create disposable directories; a transient Profile read cannot erase the job', async t => {
  const env = await fixture(t, { reaperIntervalMs: 40 });
  const files = () => readdir(path.join(env.root, 'tasks'));
  const initial = await files();
  await assert.rejects(env.service.create({ ...env.body, label: '\n' }), { code: 'INVALID_TASK_LABEL' });
  const cyclic = {};
  cyclic.self = cyclic;
  await assert.rejects(env.service.create({ ...env.body, input: cyclic }), { code: 'INVALID_JSON_VALUE' });
  assert.deepEqual(await files(), initial);
  const get = env.profileStore.get.bind(env.profileStore);
  let calls = 0;
  t.mock.method(env.profileStore, 'get', async id => {
    if (++calls === 2) throw Object.assign(new Error('sharing conflict'), { code: 'EBUSY' });
    return get(id);
  });
  const { id } = await env.service.create(env.body);
  const deadline = Date.now() + 4_000;
  while ((await env.service.get(id)).state === 'queued' && Date.now() < deadline) await nextTurn();
  assert.equal((await env.service.get(id)).state, 'running');
  assert.equal(env.workers.length, 1);
});

test('worker lifecycle chatter never writes task snapshots; the final result is durable', async t => {
  let writes = 0;
  const env = await fixture(t, { runtimeMetrics: { record(key) { if (key === 'snapshot') writes++; } } });
  const { id } = await env.service.create(env.body);
  await env.service.get(id);
  const [worker] = env.workers;
  writes = 0;
  for (let i = 0; i < 20; i++) worker.emit('message', { type: 'state', state: 'running' });
  await env.service.get(id);
  assert.equal(writes, 0);
  worker.emit('message', { type: 'result', result: { count: 7 } });
  worker.finish();
  assert.equal((await env.service.get(id)).state, 'finished');
  assert.equal(writes, 2, 'one result + one finalized snapshot');
  const file = await readFile(path.join(env.root, 'tasks', 'tasks.json'), 'utf8');
  assert.deepEqual(JSON.parse(file).tasks[0].result, { count: 7 });
});

test('cursor confirmations match a single in-flight request and only the final setting is persisted', async t => {
  let writes = 0;
  const env = await fixture(t, { runtimeMetrics: { record(key) { if (key === 'snapshot') writes++; } } });
  const { id } = await env.service.createOperation({ profileId: env.profile.id });
  await env.service.get(id);
  const [worker] = env.workers;
  const setting = { action: 'cursor', visible: false };
  writes = 0;
  const applied = env.service.operationControl(id, setting);
  await assert.rejects(env.service.operationControl(id, setting), { code: 'CURSOR_UPDATE_PENDING' });
  const { requestId } = worker.messages.find(message => message.type === 'operations-control');
  worker.emit('message', { type: 'operations-control-ack', requestId: 'stale', accepted: false });
  worker.emit('message', { type: 'operations-control-ack', requestId, accepted: true, result: { cursorEnabled: false } });
  assert.deepEqual(await applied, { applied: true, cursorEnabled: false });
  assert.equal(writes, 1);
  assert.equal((await env.service.get(id)).cursorEnabled, false);
});

test('live diagnostics retain a contiguous tail and expose cursor gaps, preserving verification waits', async t => {
  const samples = [];
  const env = await fixture(t, { runtimeMetrics: { record: (key, ms) => samples.push({ key, ms }) } });
  const task = await env.service.createOperation({ profileId: env.profile.id });
  await env.service.get(task.id);
  const worker = env.workers[0];
  // Real diagnostic events are still durable; transport is no longer a task event.
  for (let i = 0; i < 132; i++) worker.emit('message', { type:'event', event:{ type:'test', i } });
  const tail = await env.service.events(task.id);
  assert.equal(tail.truncated, true);
  assert.equal(tail.events.length, 128);
  assert.equal(tail.nextAfter, tail.task.eventSequence);
  assert.deepEqual(tail.events.map(e => e.sequence), Array.from({length:128}, (_, i) => tail.nextAfter - 127 + i));
  const after = tail.events[0].sequence - 1;
  assert.equal((await env.service.events(task.id, { after })).truncated, false);
  assert.equal((await env.service.events(task.id, { after: after - 1 })).truncated, true);
  const file = await readFile(path.join(env.root, 'tasks', 'tasks.json'), 'utf8');
  assert.equal(file.trim().split('\n').length, 1);
  assert.deepEqual(JSON.parse(file).tasks[0].events.map(e => e.sequence), tail.events.map(e => e.sequence));
  assert.ok(samples.every(({ ms }) => Number.isFinite(ms) && ms >= 0));
  for (const key of ['snapshot', 'taskQueue']) assert.ok(samples.filter(s => s.key === key).length >= 132);
  worker.emit('message', { type:'waiting', waiting:{ id:'verify', reason:'verification' } });
  worker.emit('message', { type:'event', event:{ type:'verification.probe', waitId:'verify', probeId:'p1' } });
  const waiting = await env.service.events(task.id, { after });
  assert.equal(waiting.truncated, false);
  assert.equal(waiting.task.waiting.probeId, 'p1');
  assert.equal(waiting.events.at(-1).data.type,'verification.probe');
});

async function liveFixture(t, options = {}) {
  const env = await fixture(t, options);
  const { service } = env;
  const operationId = 'op_contract';
  const { id } = await service.createOperation({profileId:env.profile.id, input:{ operationId }});
  await service.get(id);
  const worker = env.workers[0];
  service.setOperationDurableHandler(async (_task, _type, value) => value);
  worker.emit('message', { type:'operations-durable', requestId:'start', recordType:'event', payload:{ type:'session.ready' } });
  await nextTurn();
  const offer = async slot => {
    worker.emit('message', { type:'operations-ready', slot });
    return (await service.get(id, { internal:true })).commandSlot;
  };
  const deliver = slot => service.sendOperation(id, {operationId, commandId:'read-' + slot, kind:'observe'}, slot);
  assert.equal(await offer(1), 1);
  return { ...env, worker, id, deliver, offer };
}

test('live command handoff never stages a script, invents a pause, or rewrites task history', async t => {
  const writes = [];
  const { root, service, id, deliver, offer, worker } = await liveFixture(t, {
    runtimeMetrics:{record(key, ms) { if (key === 'snapshot') writes.push(ms); }}
  });
  assert.deepEqual(await readdir(path.join(root, 'tasks', id)), ['output']);
  const file = path.join(root, 'tasks', 'tasks.json');
  const before = await readFile(file, 'utf8');
  const start = (await service.events(id)).nextAfter;
  const task = await service.get(id);
  assert.equal(task.canResume, false);
  assert.equal(task.commandSlot, undefined);
  await assert.rejects(service.resume(id), {code:'TASK_NOT_WAITING'});
  await assert.rejects(service.sendOperation(id, {operationId:'wrong',commandId:'read'}, 1), {code:'OPERATION_SLOT_CHANGED'});
  writes.length = 0;
  for (let i = 1; i <= 100; i++) {
    await deliver(i);
    assert.equal(await offer(i + 1), i + 1);
  }
  assert.equal(writes.length, 0);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal((await service.events(id)).nextAfter, start);
  assert.equal(worker.messages.filter(m => m.type === 'operations-command').length, 100);
  worker.finish();
  const end = await service.events(id, {after:start});
  assert.equal(end.task.state, 'finished');
  assert.equal(end.events.at(-1).type, 'task.finished');
  assert.equal(JSON.parse(await readFile(file)).tasks[0].eventSequence, end.nextAfter);
});

test('lost ACK consumes exactly one slot; out-of-order and duplicate readiness cannot rearm it', async t => {
  const {service, id, worker, deliver, offer} = await liveFixture(t, {resumeWaitMs:40});
  worker.dropCommandAck = true;
  await assert.rejects(deliver(1), {code:'OPERATION_DELIVERY_UNCONFIRMED'});
  assert.equal((await service.get(id, {internal:true})).channelUnavailable, true);
  assert.equal(await offer(1), undefined);
  assert.equal(await offer(3), undefined);
  assert.equal(await offer(2), 2);
  assert.equal((await service.get(id, {internal:true})).channelUnavailable, undefined);
  assert.equal(await offer(3), 2);
  await assert.rejects(deliver(1), {code:'OPERATION_SLOT_CHANGED'});
  worker.dropCommandAck = false;
  await deliver(2);
  assert.deepEqual(worker.messages.filter(m=>m.type === 'operations-command').map(m=>m.slot), [1,2]);
});

test('a restored Manager preserves the last real event and never resurrects a command slot', async t => {
  const {root,service,id} = await liveFixture(t);
  const after = (await service.events(id)).nextAfter;
  const stateDir = path.join(root,'restored');
  const snapshot = JSON.parse(await readFile(path.join(root,'tasks','tasks.json')));
  await new JsonStore(path.join(stateDir,'tasks.json'),snapshot).init();
  const profileStore = new ProfileStore({filePath:path.join(stateDir,'profiles.json'), profilesRoot:path.join(stateDir,'profiles')});
  await profileStore.init();
  const recovered = createTaskService({stateDir,profileStore});
  try {
    const tail = await recovered.events(id,{after});
    assert.equal(tail.task.error.code,'MANAGER_RESTARTED');
    assert.deepEqual(tail.events.map(e=>e.type),['task.error']);
    assert.equal((await recovered.get(id,{internal:true})).commandSlot, undefined);
    await assert.rejects(recovered.sendOperation(id,{operationId:'op_contract',commandId:'read'},1),{code:'OPERATION_SLOT_CHANGED'});
  } finally { await recovered.close(); }
});

test('Worker accepts only one matching command per slot and unregisters on abort', async () => {
  const channel = new EventEmitter(), controller = new AbortController(), sent = [];
  const next = slot => nextOperationCommand('op_a', slot, controller.signal, m=>sent.push(m), channel);
  const input = next(1);
  const command = {operationId:'op_a', commandId:'c'};
  const send = (slot, body=command) => channel.emit('message',{type:'operations-command',slot,command:body});
  send(2); send(1,{...command, operationId:'op_b'});
  assert.equal(sent.length,1);
  send(1); send(1);
  assert.deepEqual(await input,command);
  assert.deepEqual(sent.map(m=>m.type),['operations-ready','operations-accepted']);
  assert.equal(channel.listenerCount('message'),0);
  const interrupted = next(2);
  controller.abort();
  await assert.rejects(interrupted, {name:'AbortError'});
  assert.equal(channel.listenerCount('message'),0);
});

test('script history and recovered fast operations retain the original event window', async t => {
  const env = await fixture(t);
  const task = await env.service.create(env.body);
  await env.service.get(task.id);
  const worker = env.workers[0];
  for (let i = 0; i < 132; i++) worker.emit('message', { type:'event', event:{ type:'test', i } });
  worker.finish();
  const history = await env.service.events(task.id);
  assert.equal(history.task.state, 'finished');
  assert.equal(history.truncated, false);
  assert.ok(history.events.length > 128);
  const stateDir = path.join(env.root, 'previous');
  const data = JSON.parse(await readFile(path.join(env.root, 'tasks', 'tasks.json'), 'utf8'));
  data.tasks[0].builtin = 'fast-operations';
  await new JsonStore(path.join(stateDir, 'tasks.json'), data).init();
  const recovered = createTaskService({ stateDir, profileStore:env.profileStore });
  try {
    const tail = await recovered.events(task.id);
    assert.equal(tail.truncated, false);
    assert.deepEqual(tail.events, history.events);
  } finally { await recovered.close(); }
});

test('request keys admit one task across concurrent, sequential and completed-task retries', async (t) => {
  const env = await fixture(t);
  const body = { ...env.body, requestKey: 'contract:submission', input: { a: 1, b: 2 } };
  const tasks = await Promise.all(Array.from({ length: 12 }, (_, index) => env.service.create({
    ...body, input: index % 2 ? { b: 2, a: 1 } : { a: 1, b: 2 }
  })));
  assert.equal(new Set(tasks.map((task) => task.id)).size, 1);
  assert.equal((await env.service.create(body)).id, tasks[0].id);
  assert.equal((await env.service.list()).length, 1);
  assert.equal(env.workers.length, 1);
  assert.equal(env.workers[0].messages.filter((message) => message.type === 'start').length, 1);
  env.workers[0].finish();
  assert.equal((await env.service.get(tasks[0].id)).state, 'finished');
  assert.equal((await env.service.create(body)).id, tasks[0].id);
  assert.equal(env.workers.length, 1, 'retrying a completed request must not repeat browser work');
});

test('a reused request key rejects changed input or source without admitting another task', async (t) => {
  const env = await fixture(t);
  const body = { ...env.body, requestKey: 'contract-conflict', input: { page: 1 } };
  await env.service.create(body);
  await assert.rejects(env.service.create({ ...body, input: { page: 2 } }), { code: 'TASK_REQUEST_CONFLICT' });
  await writeFile(env.source, 'export async function run() { return "edited"; }\n');
  await assert.rejects(env.service.create(body), { code: 'TASK_REQUEST_CONFLICT' });
  assert.equal((await env.service.list()).length, 1);
  assert.equal(env.workers.length, 1);
});

test('request fingerprint and staged execution use the same source snapshot when the source changes during submission', async (t) => {
  const env = await fixture(t);
  const original = await readFile(env.source);
  const edited = Buffer.from('export async function run() { return "edited during submission"; }\n');
  const recover = env.profileStore.recoverExpiredLeases.bind(env.profileStore);
  let changed = false;
  t.mock.method(env.profileStore, 'recoverExpiredLeases', async (...args) => {
    if (!changed) {
      changed = true;
      // This service boundary occurs after fingerprinting and before staging.
      await writeFile(env.source, edited);
    }
    return recover(...args);
  });
  const body = { ...env.body, requestKey: 'contract-source-snapshot' };
  const task = await env.service.create(body);
  await env.service.get(task.id);
  assert.equal(changed, true);
  assert.deepEqual(await readFile(env.source), edited);
  assert.deepEqual(await readFile(env.workers[0].config.modulePath), original, 'execution must use the fingerprinted bytes');
  const stored = JSON.parse(await readFile(path.join(env.root, 'tasks', 'tasks.json'), 'utf8')).tasks[0];
  assert.equal(stored.moduleSha256, createHash('sha256').update(original).digest('hex'));
  await assert.rejects(env.service.create(body), { code: 'TASK_REQUEST_CONFLICT' });
  await writeFile(env.source, original);
  assert.equal((await env.service.create(body)).id, task.id);
  assert.equal(env.workers.length, 1);
});

test('rejected and missing resume acknowledgements preserve waiting and release the command for a later retry', async (t) => {
  const env = await fixture(t, { resumeWaitMs: 80 });
  const { task, worker } = await waitingTask(env);
  // Keep real filesystem work outside the synthetic deadline. Hosted runners
  // can take longer than 80ms to persist an otherwise immediate resume.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.after(() => t.mock.timers.reset());
  for (const [mode, code] of [
    ['rejected', 'TASK_PROBE_MISMATCH'], ['missing-ack', 'TASK_RESUME_UNCONFIRMED'],
    ['ack-only', 'TASK_RESUME_UNCONFIRMED'], ['stalled-send', 'TASK_RESUME_FAILED']
  ]) {
    worker.resumeMode = mode;
    const dispatched = new Promise((resolve) => worker.once('resume-requested', resolve));
    const attempt = env.service.resume(task.id, null, { probeId: 'probe_contract' });
    let settled = false;
    void attempt.then(() => { settled = true; }, () => { settled = true; });
    const rejected = assert.rejects(attempt, { code });
    await dispatched;
    await nextTurn(); // Let the delivery/acknowledgement timers arm.
    if (mode !== 'rejected') {
      t.mock.timers.tick(79);
      await nextTurn();
      assert.equal(settled, false, `${mode} must not time out before its deadline`);
      t.mock.timers.tick(1);
    }
    await rejected;
    assert.equal((await env.service.get(task.id)).state, 'waiting');
  }
  worker.resumeMode = 'accepted';
  assert.equal((await env.service.resume(task.id)).state, 'running', 'failed attempts must not leave a pending command lock');
});

test('a resume acknowledgement followed by immediate task exit reports the recorded completion', async (t) => {
  const env = await fixture(t);
  const { task, worker } = await waitingTask(env);
  worker.resumeMode = 'fast-exit';
  const resumed = await env.service.resume(task.id);
  assert.equal(resumed.state, 'finished');
  assert.equal((await env.service.get(task.id)).state, 'finished');
  const eventTypes = (await env.service.events(task.id)).events.map((event) => event.type);
  assert.ok(eventTypes.includes('task.resumed'));
  assert.ok(eventTypes.includes('task.finished'));
});

test('idle maintenance atomically prevents concurrently queued task and Profile admission', async (t) => {
  const env = await fixture(t);
  const outcomes = await Promise.allSettled([
    env.service.prepareIdleStop(),
    env.service.create(env.body),
    env.service.openProfile(env.profile.id),
    env.service.createProfile({ name: 'Must not be admitted' })
  ]);
  assert.equal(outcomes[0].status, 'fulfilled');
  for (const result of outcomes.slice(1)) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.code, 'MANAGER_STOPPING');
  }
  assert.equal(env.workers.length, 0);
  assert.equal((await env.profileStore.list()).length, 1);
});

test('an admitted task prevents competing idle maintenance without interrupting its worker', async (t) => {
  const env = await fixture(t);
  const outcomes = await Promise.allSettled([env.service.create(env.body), env.service.prepareIdleStop()]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].status, 'rejected');
  assert.equal(outcomes[1].reason.code, 'MANAGER_BUSY');
  assert.equal((await env.service.get(outcomes[0].value.id)).state, 'running');
  assert.equal(env.workers[0].messages.some((message) => message.type === 'stop'), false);
});

test('an opening manual Profile prevents competing idle maintenance and remains available', async (t) => {
  const env = await fixture(t);
  const outcomes = await Promise.allSettled([env.service.openProfile(env.profile.id), env.service.prepareIdleStop()]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].status, 'rejected');
  assert.equal(outcomes[1].reason.code, 'MANAGER_BUSY');
  assert.equal((await env.profileStore.get(env.profile.id)).lease.kind, 'manual');
  assert.equal(env.workers[0].messages.some((message) => message.type === 'close'), false);
  assert.equal((await env.service.openProfile(env.profile.id)).status, 'open');
  assert.equal(env.workers.length, 1, 'repeat open returns the existing window');
});

test('the existing reaper completes containment and releases the Profile after a transient state-write outage', async (t) => {
  // Advance the real reaper callback once after its failed attempt settles.
  // A 10 ms wall-clock interval floods a slow CI filesystem with lease reads.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const snapshots = [];
  const env = await fixture(t, { reaperIntervalMs: 10,
    runtimeMetrics:{ record(key, ms) { if (key === 'snapshot') snapshots.push(ms); } } });
  const task = await env.service.create(env.body);
  await env.service.get(task.id);
  const worker = env.workers[0];
  const replace = JsonStore.prototype.replace;
  snapshots.length = 0;
  let failures = 0;
  let failedAttempt;
  const outageObserved = new Promise((resolve) => { failedAttempt = resolve; });
  t.mock.method(JsonStore.prototype, 'replace', async function (value) {
    if (this.filePath === path.join(env.root, 'tasks', 'tasks.json') && failures < 2) {
      failures += 1;
      // Lose the triggering event write and the first containment write only.
      // All later storage operations work normally.
      if (failures === 2) failedAttempt();
      throw Object.assign(new Error('transient state-file sharing failure'), { code: 'EPERM' });
    }
    return replace.call(this, value);
  });
  const exited = new Promise((resolve) => worker.once('exit', resolve));
  worker.emit('message', { type: 'event', event: { type: 'contract.trigger' } });
  let timer;
  try {
    await Promise.race([
      (async () => {
        await outageObserved;
        await nextTurn();
        assert.equal(snapshots.length, 2, 'both failed snapshot attempts must be timed');
        assert.equal(worker.messages.filter((message) => message.type === 'stop').length, 0);
        t.mock.timers.tick(10);
        await exited;
      })(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('reaper did not recover containment after writes resumed')), 3_000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
  const finalTask = await env.service.get(task.id);
  assert.equal(failures, 2);
  assert.ok(['stopped', 'error'].includes(finalTask.state));
  assert.equal(worker.messages.filter((message) => message.type === 'stop').length, 1, 'the recovered path dispatches one stop');
  const released = await env.profileStore.get(env.profile.id);
  assert.equal(released.lease, null);
  assert.equal(released.state, 'idle');
});
