import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { removeTestTree } from './test-fs.mjs';

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function bounded(promise) { let timer; try { return await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('dispatch race did not settle')), 1000); })]); } finally { clearTimeout(timer); } }
async function fixture(t) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'etm-dispatch-races-'));
  const tasks = new Map(), sends = [], controls = [], releases = [], pending = new Set();
  let ready, created = 0, send;
  send = async (id, envelope, slot) => { sends.push({ id, commandId: envelope.commandId, slot }); tasks.get(id).commandSlot = null; };
  const taskService = {
    createOperation: async () => { const task = { id: `task-${++created}`, state:'running', commandSlot:1 }; tasks.set(task.id, task); return structuredClone(task); },
    get: async id => structuredClone(tasks.get(id)),
    sendOperation: (...args) => send(...args),
    stop: async id => { tasks.get(id).state = 'stopped'; },
    operationControl: async (id, control) => { controls.push({ id, control }); return true; },
    setOperationSignalHandler: handler => { ready = handler; }, setOperationDurableHandler() {}
  };
  const service = await createOperationsService({ stateDir, taskService, profileStore: { getDefault: async () => ({ id: 'profile-test', modePolicy: 'auto' }) }, tickMs: 60000 });
  t.after(async () => { for (const release of releases) release(); await Promise.allSettled([...pending]); await service.close(); await removeTestTree(stateDir); });
  return { service, tasks, sends, controls, created: () => created, ready: id => ready?.(id, 'ready'), setSend: value => { send = value; },
    releaseOnCleanup: release => releases.push(release), track: promise => { pending.add(promise); promise.finally(() => pending.delete(promise)).catch(() => {}); return promise; } };
}

test('a committed command ID is a read, even if the original worker is gone', async t => {
  const f = await fixture(t);
  const op = await f.service.start({goal:'receipt only', mode:'operations'});
  const body = {commandId:'snapshot', kind:'observe'};
  await f.service.command(op.id, body);
  await f.service.durable(op.taskId, 'command-result', {commandId:'snapshot', status:'confirmed'});
  const sent = f.sends.length;
  t.mock.method(f.service.store, 'update', () => assert.fail('receipt lookup opened a transaction'));
  t.mock.method(f.tasks, 'get', () => assert.fail('receipt lookup called worker'));
  const receipt = await f.service.command(op.id, body);
  assert.equal(receipt.status, 'confirmed');
  await assert.rejects(f.service.command(op.id, {...body, kind:'tabs'}), {code:'COMMAND_ID_CONFLICT'});
  assert.equal(f.sends.length, sent);
});

test('a committed receipt wakes only waiters in its own operation and closure wakes all', async t => {
  const f=await fixture(t);
  const a=await f.service.start({goal:'lane A',mode:'operations'});
  const b=await f.service.start({goal:'lane B',mode:'operations'});
  for (const op of [a,b]) await f.service.command(op.id,{commandId:'same',kind:'observe'});
  const {store}=f.service;
  const find=store.findCommand.bind(store);
  let reads=0;
  store.findCommand=(data,id,key)=>{
    if(id===b.id && Object.isFrozen(data.commands)) reads++;
    return find(data,id,key);
  };
  const waitA=f.track(f.service.waitCommand(a.id,'same',2500));
  const waitB=f.track(f.service.waitCommand(b.id,'same',2500));
  // Subscribe before the snapshot: no registration reread, no foreign wakeups.
  for(let i=0;i<40 && reads<1;i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(reads,1);
  await f.service.durable(a.taskId,'command-result',{commandId:'same',status:'confirmed'});
  assert.equal((await bounded(waitA)).status,'confirmed');
  assert.equal(reads,1);
  assert.equal((await f.service.performanceSnapshot()).waiting,1);
  await f.service.close();
  assert.equal((await bounded(waitB)).status,'pending');
  assert.equal((await f.service.performanceSnapshot()).waiting,0);
});

test('A result clearing pending does not let B overlap the still-held A delivery acknowledgement', async t => {
  const f = await fixture(t), op = await f.service.start({ goal: 'Serialized delivery acknowledgements', mode: 'operations' });
  const enteredA = deferred(), releaseA = deferred(), enteredB = deferred();
  f.releaseOnCleanup(releaseA.resolve);
  let sending = false;
  f.setSend(async (taskId, envelope, slot) => {
    assert.equal(sending, false, 'a second send must not race delivery ACK cleanup');
    sending = true;
    try {
      assert.equal(slot, f.tasks.get(taskId).commandSlot);
      f.sends.push({ commandId: envelope.commandId, slot });
      f.tasks.get(taskId).commandSlot = null;
      await f.service.durable(taskId, 'command-result', { commandId: envelope.commandId, status: 'confirmed' });
      if (envelope.commandId === 'A') {
        Object.assign(f.tasks.get(taskId), { state:'running', commandSlot:2 });
        enteredA.resolve(); await releaseA.promise;
      } else enteredB.resolve();
    } finally { sending = false; }
  });
  const first = f.track(f.service.command(op.id, { commandId: 'A', kind: 'observe' }));
  await bounded(enteredA.promise);
  const second = await f.service.command(op.id, { commandId: 'B', kind: 'observe' });
  assert.equal(second.delivered, false, 'B must use the ordinary queued handoff while A owns the dispatch gate');
  await f.ready(op.taskId);
  assert.deepEqual(f.sends.map(item => item.commandId), ['A']);
  releaseA.resolve(); await first; await bounded(enteredB.promise);
  assert.deepEqual(f.sends.map(item => item.commandId), ['A', 'B']);
  assert.equal((await f.service.get(op.id, { commandId: 'B' })).command.status, 'confirmed');
  assert.equal(f.controls.length, 0, 'dispatch queue cleanup must not manufacture an unknown result or pause');
});

test('fallback handoff preserves a committed result when its delivery acknowledgement is lost', async t => {
  const f = await fixture(t), op = await f.service.start({ goal: 'Fallback terminal truth', mode: 'operations' });
  f.tasks.get(op.taskId).commandSlot = null;
  const reserved = await f.service.command(op.id, { commandId: 'fallback', kind: 'observe' });
  assert.equal(reserved.delivered, false);
  f.setSend(async (taskId, envelope) => {
    f.sends.push({ commandId: envelope.commandId });
    await f.service.durable(taskId, 'command-result', { commandId: envelope.commandId, status: 'confirmed', text: 'actual committed result' });
    throw Object.assign(new Error('ACK lost after durable result'), { code: 'ACK_LOST' });
  });
  Object.assign(f.tasks.get(op.taskId), { state:'running', commandSlot:1 });
  await f.ready(op.taskId);
  const current = await f.service.get(op.id, { commandId: 'fallback' });
  assert.equal(current.command.status, 'confirmed');
  assert.equal(current.command.reply.text, 'actual committed result');
  assert.equal(current.status, 'running');
  assert.equal(f.controls.length, 0);
  await f.ready(op.taskId);
  assert.equal(f.sends.length, 1);
});

for (const action of ['stop', 'revoke']) test(`a duplicate old receipt after ${action} cannot recreate a Worker or reopen its Profile`, async t => {
  const f = await fixture(t), op = await f.service.start({ goal: 'Receipt idempotence after stop', mode: 'operations' });
  const body = { commandId: 'receipt-only', kind: 'observe' };
  await f.service.command(op.id, body);
  await f.service.durable(op.taskId, 'command-result', { commandId: body.commandId, status: 'confirmed' });
  await f.service.action(op.id, { action });
  const before = f.created(), sends = f.sends.length;
  const duplicate = await f.service.command(op.id, body);
  assert.equal(duplicate.status, 'confirmed');
  assert.equal(f.created(), before);
  assert.equal(f.sends.length, sends);
  assert.equal((await f.service.get(op.id)).status, action === 'stop' ? 'stopped' : 'revoked');
});
