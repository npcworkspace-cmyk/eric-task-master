import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { directCommand, directReceipt } from '../src/lib/direct-command.mjs';
import { OperationsStore } from '../src/lib/operations-store.mjs';
import { operationsSchema } from '../src/lib/operations-schema.mjs';
import { validateFastCommand } from '../src/runtime/fast-session.mjs';
import { publicTask } from '../src/contracts.mjs';
import { removeTestTree } from './test-fs.mjs';
import { bodySha256, SINGLE_SEND_MAX_BYTES, validateTransport } from '../src/runtime/single-send-transport.mjs';

function jsonTransport(url, body, maxBodyBytes = SINGLE_SEND_MAX_BYTES) {
  const bytes = Buffer.from(JSON.stringify(body));
  return validateTransport({ url, method: 'POST', bodySha256: bodySha256(bytes), maxBodyBytes });
}

async function setup(t, options = {}) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-ops-service-'));
  const tasks = new Map(); const deliveries = []; const controls = []; let sequence = 0; let clock = Date.now();
  const taskService = {
    createOperation: async (body) => {
      const task = { id: `task${++sequence}`, state: 'running', commandSlot: 1, input: body.input };
      tasks.set(task.id, task);
      return task;
    },
    get: async (id, { internal = false } = {}) => {
      if (!tasks.has(id)) return;
      const { commandSlot, ...task } = tasks.get(id);
      if (internal && task.state === 'running' && commandSlot) task.commandSlot = commandSlot;
      return task;
    },
    sendOperation: async (id, value, slot) => {
      const task = tasks.get(id);
      assert.equal(task.state, 'running');
      assert.ok(slot && slot === task.commandSlot);
      task.commandSlot = null;
      deliveries.push({ id, value, slot });
    },
    stop: async (id) => { tasks.get(id).state = 'stopped'; }, operationControl: async (id, control) => { controls.push({ id, control }); return control.action === 'cursor' ? { applied: true, cursorEnabled: control.visible } : true; },
    setOperationSignalHandler: handler => { taskService.signal = handler; },
    setOperationDurableHandler: () => {} };
  const profileStore = { get: async (id) => ({ id, modePolicy: 'auto' }), getDefault: async () => ({ id: 'saved-default', modePolicy: 'auto' }) };
  const service = await createOperationsService({ stateDir, taskService, profileStore, now: () => clock, tickMs: 60000, ...options });
  t.after(async () => { await service.close(); await removeTestTree(stateDir); });
  const input = { goal: 'Local test', mode: 'operations', browserSelection: { kind: 'profile', profileId: 'explicit-test' },
    authorization: { accountId: 'account', resourceIds: ['resource'], origins: ['http://localhost:5555'], allowedActions: ['click', 'ads.adjust'], expiresAt: new Date(clock + 3600000).toISOString() } };
  return { service, stateDir, taskService, profileStore, tasks, deliveries, controls, input, advance: (milliseconds) => { clock += milliseconds; } };
}

test('a dead direct session cannot recreate its Worker and reuse stale refs', async t => {
  const {service,tasks,deliveries} = await setup(t);
  const op = await service.start({direct:true, mode:'operations'});
  tasks.get(op.taskId).state = 'error';
  await assert.rejects(service.command(op.id, {kind:'browse',payload:{direct:true,actions:[
    { type:'click',target:{ref:'r7'} }
  ]}}), {code:'LIVE_SESSION_CHANGED'});
  await assert.rejects(service.action(op.id, {action:'resume'}), {code:'LIVE_SESSION_CHANGED'});
  assert.equal(tasks.size, 1);
  assert.equal(deliveries.length, 0);
});

test('explicit malformed Profile selection never falls back, even through advanced ops', async t => {
  const { service, tasks, profileStore } = await setup(t);
  let defaults = 0;
  profileStore.getDefault = async () => { defaults++; return {id:'saved-default'}; };
  for (const input of [
    {profileId:''}, {profile:'  '}, {profile:null}, {profileId:42},
    {browserSelection:null}, {browserSelection:{kind:'profile'}},
    {browserSelection:{kind:'profile',profileId:''}}, {profile:'exact',profileId:null}
  ]) await assert.rejects(service.start(input,{detail:'compact'}),{code:'INVALID_BROWSER_SELECTION'});
  assert.equal(tasks.size,0);
  assert.equal(defaults,0);
  const fixed=await service.start({browserSelection:{kind:'profile',profileId:'exact'}});
  assert.equal(fixed.browserSelection.profileId,'exact');
  assert.equal(defaults,0);
  assert.equal((await service.start()).browserSelection.profileId,'saved-default');
  assert.equal(defaults,1);
});

test('a batch that cannot hold its action receipts is never reserved or sent to a Worker', async t => {
  const {service,deliveries}=await setup(t,{storeOptions:{maxRecords:2}});
  const op=await service.start({direct:true,mode:'operations'});
  await assert.rejects(service.command(op.id,{
    commandId:'too-many-action-receipts',kind:'browse',
    payload:{direct:true,actions:[1,2,3].map(i=>({type:'click',target:{ref:'r'+i}}))}
  }),{code:'COMMAND_CAPACITY_REQUIRED'});
  assert.equal(deliveries.length,0);
  const current=await service.get(op.id);
  assert.equal(current.pending,null);
  assert.deepEqual(current.commands,[]);
  assert.equal(current.status,'running');
});

test('a budget pause remains until admissible resume and clears from fresh direct receipts', async t => {
  const {service,tasks,deliveries}=await setup(t);
  const op=await service.start({direct:true,mode:'operations',budgets:{maxRuns:1}});
  const task=tasks.get(op.taskId);
  async function observe(commandId) {
    await service.command(op.id,{commandId,kind:'observe'});
    await service.durable(task.id,'command-result',{commandId,status:'confirmed'});
  }
  await observe('budget-prefix');
  await service.tick();
  assert.equal((await service.get(op.id)).pauseReason.code,'OPERATION_BUDGET_EXCEEDED');
  task.commandSlot=2;
  await assert.rejects(service.action(op.id,{action:'resume'}),{code:'OPERATION_BUDGET_EXCEEDED'});
  assert.equal((await service.get(op.id)).status,'paused');
  assert.equal(deliveries.length,1);
  await service.action(op.id,{action:'update',budgets:{maxRuns:10}});
  await service.action(op.id,{action:'resume'});
  const resumed=(await service.get(op.id)).pending;
  await service.durable(task.id,'command-result',{commandId:resumed,status:'confirmed'});
  task.commandSlot=3;
  await observe('fresh-observe');
  const read=await service.waitCommand(op.id,'fresh-observe',0);
  assert.equal(directReceipt(read,'compact',op.id).state,'ready');
  assert.equal((await service.handoff(op.id)).sessions[0].next,'observe');
  assert.equal((await service.get(op.id,{commandId:'budget-prefix'})).command.status,'confirmed');
  assert.deepEqual(deliveries.map(d=>d.value.commandId),['budget-prefix',resumed,'fresh-observe']);
});

test('takeover and compact close keep an older unknown receipt visible after later commands', async t => {
  const {service,tasks,deliveries}=await setup(t);
  const op=await service.start({direct:true,mode:'operations'});
  await service.command(op.id,{commandId:'interrupted-observe',kind:'observe'});
  await service.action(op.id,{action:'takeover'});
  const [held]=(await service.handoff(op.id)).sessions;
  assert.equal(held.manualLock,true);
  assert.deepEqual(held.checkpoint,{commandId:'interrupted-observe',next:'inspect-receipt'});
  tasks.get(op.taskId).commandSlot=2;
  await service.action(op.id,{action:'resume'});
  const resumed=(await service.get(op.id)).pending;
  await service.durable(op.taskId,'command-result',{commandId:resumed,status:'confirmed'});
  const [inspected]=(await service.handoff(op.id)).sessions;
  assert.equal(inspected.lastConfirmedCommandId,resumed);
  assert.deepEqual(inspected.checkpoint,{commandId:'interrupted-observe',next:'inspect-receipt'});
  const stopped=await service.action(op.id,{action:'stop'},{detail:'compact'});
  const receipt=directReceipt(stopped,'compact',op.id,true);
  assert.equal(receipt.state,'uncertain');
  assert.equal(receipt.commandId,'interrupted-observe');
  assert.equal(receipt.doNotReplay,true);
  assert.deepEqual(deliveries.map(d=>d.value.commandId),['interrupted-observe',resumed]);
});

test('handoff reports a durable prefix and does not authorize replay after losing a Worker', async t => {
  const {service,tasks,deliveries} = await setup(t);
  const op = await service.start({direct:true,mode:'operations'});
  const task = tasks.get(op.taskId);
  await service.command(op.id,{commandId:'confirmed-prefix',kind:'observe'});
  await service.durable(op.taskId,'command-result',{commandId:'confirmed-prefix',status:'confirmed'});
  task.commandSlot=2;
  await service.command(op.id,{commandId:'uncertain-tail',kind:'observe'});
  task.state='error';
  task.cleanup={status:'unconfirmed'};
  const [pending] = (await service.handoff(op.id)).sessions;
  assert.equal(pending.lastConfirmedCommandId,'confirmed-prefix');
  assert.deepEqual(pending.checkpoint,{commandId:'uncertain-tail',next:'inspect-receipt'});
  await service.store.recover();
  const [lost] = (await service.handoff(op.id)).sessions;
  assert.deepEqual(lost.checkpoint,{commandId:'uncertain-tail',next:'reconcile'});
  assert.equal(deliveries.length,2,'handoff and recovery must never dispatch');
  // A later read-only diagnosis can commit while an earlier effect remains
  // unknown. The handoff must point back to that effect, not the newer read.
  await service.store.update(data => {
    data.actions.push({operationId:op.id,commandId:'uncertain-tail',actionId:'unresolved-effect',effect:true,status:'unknown'});
    data.operations.find(item=>item.id===op.id).status='reconcile-required';
  });
  task.state='running';
  task.commandSlot=3;
  await service.command(op.id,{commandId:'diagnosis',kind:'observe'});
  await service.durable(op.taskId,'command-result',{commandId:'diagnosis',status:'confirmed'});
  const [diagnosed] = (await service.handoff(op.id)).sessions;
  assert.equal(diagnosed.lastConfirmedCommandId,'diagnosis');
  assert.deepEqual(diagnosed.checkpoint,{commandId:'uncertain-tail',next:'reconcile'});
});

test('long natural language goals stay intact; only the task label is shortened', async t => {
  const {service,input,taskService} = await setup(t);
  const create = taskService.createOperation;
  let label;
  taskService.createOperation = body => { label=body.label; return create(body); };
  const goal = 'X'.repeat(159)+'😀\n'+'Z'.repeat(100);
  const op = await service.start({...input,goal});
  assert.equal(label,'X'.repeat(159));
  assert.equal(op.goal,goal);
});

test('exploration checks the resolved local Profile even for a saved default', async t => {
  const {service,profileStore,tasks}=await setup(t);
  profileStore.getDefault=async()=>({id:'managed',bitProfileId:'external'});
  await assert.rejects(service.start({localExploration:true}),{code:'LOCAL_EXPLORATION_REQUIRED'});
  assert.equal(tasks.size,0);
});

test('browse refuses an identity-bound session before reserving or waking a Worker', async t => {
  const { service, input, deliveries } = await setup(t);
  const operation = await service.start(input);
  await assert.rejects(service.command(operation.id, { kind: 'browse', payload: {
    actions: [{ type: 'click', target: { selector: '#item' } }]
  } }), { code: 'BROWSE_SCOPE_REQUIRED' });
  assert.deepEqual(deliveries, []);
  assert.equal((await service.get(operation.id)).pending, null);
});

test('single-send admission and durable forward bind original action, identity, page and current authority', async (t) => {
  const { service, input } = await setup(t);
  const guard = jsonTransport('http://localhost:5555/api/config', { value: 'approved' });
  const raw = { commandId: 'transport-batch', kind: 'batch', pageId: 'page1', pageVersion: '1:doc1:1', payload: { actions: [{ actionId: 'save', type: 'click', kind: 'click', transport: guard }] } };
  const legacy = await service.start(input);
  await assert.rejects(service.command(legacy.id, raw), { code: 'TRANSPORT_NOT_ENABLED' });
  const operation = await service.start({ ...input, singleSendTransport: true });
  assert.equal(operation.task.input.singleSendTransport, true); assert.equal(operation.task.input.browserSelection.kind, 'profile');
  await assert.rejects(service.command(operation.id, { ...raw, payload: { actions: [{ actionId: 'missing', type: 'click' }] } }), { code: 'INVALID_TRANSPORT_GUARD' });
  await service.command(operation.id, raw);
  const action = { commandId: raw.commandId, actionId: 'save', kind: 'click', accountId: 'account', resourceId: 'resource', authorizationVersion: 1, origin: 'http://localhost:5555', pageId: 'page1', pageVersion: '1:doc1:1' };
  const forward = { ...action, ...guard, bodyBytes: 20 };
  await service.durable(operation.taskId, 'action', { ...action, status: 'prepared' });
  await assert.rejects(service.durable(operation.taskId, 'transport-forward', forward), { code: 'TRANSPORT_FORWARD_ALREADY_CONSUMED' });
  await service.durable(operation.taskId, 'action', { ...action, status: 'initiated' });
  for (const changed of [{ resourceId: 'other' }, { accountId: 'other' }, { pageId: 'other' }, { pageVersion: 'other:1' }, { url: `${guard.url}?wrong=1` }, { bodySha256: 'a'.repeat(64) }]) await assert.rejects(service.durable(operation.taskId, 'transport-forward', { ...forward, ...changed }));
  assert.equal((await service.durable(operation.taskId, 'transport-forward', forward)).acknowledged, true);
  await assert.rejects(service.durable(operation.taskId, 'transport-forward', forward), { code: 'TRANSPORT_FORWARD_ALREADY_CONSUMED' });
  assert.equal((await service.get(operation.id)).actions[0].transportForward.bodySha256, guard.bodySha256);
  await assert.rejects(service.action(operation.id, { action: 'update', singleSendTransport: false }), { code: 'TRANSPORT_POLICY_IMMUTABLE' });
});

test('single-send fresh authorization rejects takeover/revoke and restart retains policy without unknown replay', async (t) => {
  const { service, input, tasks } = await setup(t);
  const guard = jsonTransport('http://localhost:5555/api/config', { value: 'approved' });
  for (const lock of ['takeover', 'revoke']) {
    const op = await service.start({ ...input, singleSendTransport: true });
    await service.command(op.id, { commandId: `guard-${lock}`, kind: 'batch', payload: { actions: [{ actionId: `save-${lock}`, type: 'click', transport: guard }] } });
    const action = { commandId: `guard-${lock}`, actionId: `save-${lock}`, kind: 'click', accountId: 'account', resourceId: 'resource', authorizationVersion: 1, origin: 'http://localhost:5555', pageId: 'p', pageVersion: 'doc:1' };
    await service.durable(op.taskId, 'action', { ...action, status: 'prepared' }); await service.durable(op.taskId, 'action', { ...action, status: 'initiated' });
    await service.action(op.id, { action: lock });
    await assert.rejects(service.durable(op.taskId, 'transport-forward', { ...action, ...guard, bodyBytes: 20 }));
  }
  const op = await service.start({ ...input, singleSendTransport: true }); tasks.get(op.taskId).state = 'stopped';
  await service.action(op.id, { action: 'resume' }); const recreated = await service.get(op.id);
  assert.notEqual(recreated.taskId, op.taskId); assert.equal(recreated.task.input.singleSendTransport, true); assert.deepEqual(recreated.task.input.browserSelection, op.browserSelection);
});

test('operation reuses its own saved default Profile, persists commands and dispatches the same worker once', async (t) => {
  const { service, input, deliveries } = await setup(t);
  const defaultOperation = await service.start({ ...input, browserSelection: undefined });
  assert.equal(defaultOperation.browserSelection.profileId, 'saved-default');
  await assert.rejects(service.start({ ...input, browserSelection: { kind: 'local-browser' } }), { code: 'INVALID_BROWSER_SELECTION' });
  const operation = await service.start(input);
  const command = { commandId: 'observe1', kind: 'observe', payload: {} };
  const first = await service.command(operation.id, command); assert.equal(first.status, 'pending'); assert.equal(deliveries[0].id, operation.taskId);
  await service.command(operation.id, command); await service.tick(); assert.equal(deliveries.length, 1);
  await assert.rejects(service.command(operation.id, { ...command, payload: { changed: true } }), { code: 'COMMAND_ID_CONFLICT' });
  await service.durable(operation.taskId, 'command-result', { commandId: 'observe1', status: 'confirmed', result: { text: 'summary' } });
  assert.equal((await service.get(operation.id)).pending, null);
});

for (const outcome of ['applied', 'not-applied']) {
  test(`general browser action without a preset expected result can be reconciled as ${outcome} using explained actual evidence`, async (t) => {
    const { service, tasks } = await setup(t);
    const op = await service.start({ goal: 'General authorized browser work', mode: 'operations' });
    const identity = { accountId: op.authorization.accountId, resourceId: 'http://localhost:5555/page' };
    await service.command(op.id, { commandId: 'browser-action', kind: 'batch', payload: { actions: [{ actionId: 'click', type: 'click', target: { selector: '#submit' } }] } });
    for (const status of ['prepared', 'initiated', 'unknown']) await service.durable(op.taskId, 'action', { commandId: 'browser-action', actionId: 'click', kind: 'click', ...identity, status });
    await service.durable(op.taskId, 'command-result', { commandId: 'browser-action', status: 'unknown' }); tasks.get(op.taskId).commandSlot = 2;
    const verification = [{ target: { selector: '#application-status' }, text: outcome === 'applied' ? 'Accepted with reference 123' : 'Rejected before sending' }];
    const reason = 'Agent reviewed the actual application status and audit evidence for this action';
    await service.command(op.id, { commandId: 'readback', kind: 'reconcile', payload: { actionIds: ['click'], verify: verification, outcome, reason } });
    const resultIdentity = { ...identity, resourceId: 'http://localhost:5555/application-audit' };
    const result = { matched: true, outcome, verification, identity: resultIdentity, url: resultIdentity.resourceId };
    await assert.rejects(service.durable(op.taskId, 'reconciliation', { commandId: 'readback', actionIds: ['click'], result }), { code: 'RECONCILIATION_DECISION_MISMATCH' });
    await service.durable(op.taskId, 'reconciliation', { commandId: 'readback', actionIds: ['click'], result: { ...result, reason } });
    assert.equal((await service.get(op.id)).actions[0].status, outcome === 'applied' ? 'confirmed' : 'failed');
  });
}

test('durable initiated state precedes write, unknown blocks mutations and takeover retains mode', async (t) => {
  const { service, input, controls } = await setup(t); const operation = await service.start(input);
  await service.command(operation.id, { commandId: 'batch1', kind: 'batch', payload: { actions: [{ actionId: 'click1' }] } });
  const envelope = { commandId: 'batch1', actionId: 'click1', accountId: 'account', resourceId: 'resource', kind: 'click', authorizationVersion: 1, origin: 'http://localhost:5555' };
  assert.equal((await service.durable(operation.taskId, 'authorize', envelope)).authorization.version, 1);
  await service.durable(operation.taskId, 'action', { ...envelope, status: 'prepared' });
  await service.durable(operation.taskId, 'action', { ...envelope, status: 'initiated' });
  assert.equal((await service.store.read()).actions[0].status, 'initiated');
  await service.durable(operation.taskId, 'action', { ...envelope, status: 'unknown' });
  await service.durable(operation.taskId, 'command-result', { commandId: 'batch1', status: 'unknown' });
  await assert.rejects(service.command(operation.id, { commandId: 'batch2', kind: 'batch', payload: { actions: [{}] } }), { code: 'RECONCILIATION_REQUIRED' });
  await service.action(operation.id, { action: 'takeover' });
  const after = await service.get(operation.id); assert.equal(after.manualLock, true); assert.equal(after.mode, 'operations'); assert.equal(after.status, 'paused');
  await assert.rejects(service.action(operation.id, { action: 'resume' }), { code: 'RECONCILIATION_REQUIRED' }); assert.equal(controls[0].control.action, 'takeover');
});

test('event chain separates delivery receipt from handled decision; expired/revoked auth blocks', async (t) => {
  const { service, input, advance } = await setup(t); const operation = await service.start(input);
  const event = await service.durable(operation.taskId, 'event', { type: 'decision', dedupeKey: 'one', summary: 'Review now' });
  assert.equal((await service.durable(operation.taskId, 'event', { type: 'decision', dedupeKey: 'one' })).id, event.id);
  await assert.rejects(service.action(operation.id, { action: 'decide', eventId: event.id, summary: 'Decision', authorizationVersion: 1 }), { code: 'EVENT_NOT_RECEIVED' });
  await service.action(operation.id, { action: 'ack', eventId: event.id });
  assert.equal((await service.events(operation.id)).events[0].state, 'received');
  await service.action(operation.id, { action: 'decide', eventId: event.id, summary: 'Keep waiting', authorizationVersion: 1 });
  assert.equal((await service.events(operation.id)).events[0].state, 'handled');
  advance(3600001); await assert.rejects(service.command(operation.id, { commandId: 'expired', kind: 'observe' }), { code: 'AUTHORIZATION_INACTIVE' });
});

test('session-only policy applies before Profile allocation and before changing a live operation', async t => {
  const { service, input, tasks, stateDir } = await setup(t);
  const retired = [
    { schedule: { timezone: 'UTC', nextAt: new Date(Date.now() + 60000).toISOString(), intervalMs: 1000, maxRunsPerWindow: 1, misfire: 'once' } },
    { hostAdapter: { executable: path.join(stateDir, 'unused'), args: [] } }
  ];
  for (const option of retired) {
    await assert.rejects(service.start({ ...input, ...option }), { code: 'AGENT_SESSION_ONLY' });
    await assert.rejects(service.start({ profilePool: ['one'], ...option }), { code: 'AGENT_SESSION_ONLY' });
  }
  assert.equal(tasks.size, 0);
  assert.deepEqual(await service.list(), []);
  const operation = await service.start(input);
  for (const option of retired) {
    await assert.rejects(service.action(operation.id, { action: 'update', budgets: { maxRuns: 0 }, ...option }),
      { code: 'AGENT_SESSION_ONLY' });
  }
  assert.deepEqual(await service.get(operation.id), operation);
  for (const key of ['hostAdapter', 'hostCapability', 'schedule', 'nextTrigger']) assert.equal(Object.hasOwn(operation, key), false);
  assert.equal(Object.hasOwn(operation.counters, 'hostCalls'), false);
});

test('live events remain pending until acknowledged and an explicit decision may issue one command', async t => {
  const { service, input, deliveries, advance } = await setup(t);
  const operation = await service.start(input);
  const event = await service.durable(operation.taskId, 'event', { type: 'decision', summary: 'Review the current page' });
  advance(60000);
  await service.tick();
  assert.equal((await service.events(operation.id)).events[0].state, 'pending');
  assert.equal(deliveries.length, 0);
  await service.action(operation.id, { action: 'ack', eventId: event.id });
  await service.action(operation.id, { action: 'decide', eventId: event.id, authorizationVersion: 1, summary: 'Inspect unchanged page', command: { commandId: 'explicit-observe', kind: 'observe' } });
  assert.equal((await service.events(operation.id)).events[0].state, 'handled');
  assert.deepEqual(deliveries.map(({ value }) => value.commandId), ['explicit-observe']);
});

async function waitForWake(condition) {
  const limit = Date.now() + 5000;
  while (!condition() && Date.now() < limit) await delay(15);
  assert.ok(condition(), 'expected Manager deadline wake did not happen');
}

test('a worker ending before handoff releases only its undelivered command and wakes the waiter', async t => {
  const { service, deliveries, tasks } = await setup(t);
  const op = await service.start({ goal: 'Queued worker exits' });
  const task = tasks.get(op.taskId);
  task.state = 'queued';
  const command = { commandId: 'before-ready', kind: 'tabs' };
  await service.command(op.id, command);
  const receipt = service.waitCommand(op.id, command.commandId, 2500);
  Object.assign(task, { state: 'error', error: { code: 'TASK_START_FAILED', message: 'private startup detail' } });
  await service.tick();
  const reply = await receipt;
  assert.equal(reply.status, 'stopped');
  assert.equal(reply.reason, 'WORKER_ENDED_BEFORE_DISPATCH');
  assert.deepEqual(reply.result.details, { dispatched: false, taskState: 'error', cause: 'TASK_START_FAILED' });
  assert.equal(reply.pending, null);
  assert.equal((await service.command(op.id, command)).reply.reason, reply.reason);
  assert.equal(tasks.size, 1);
  assert.equal(deliveries.length, 0);
});

test('closing a session with a delivered but unacknowledged click preserves the unknown command', async t => {
  const { service, deliveries } = await setup(t);
  const op = await service.start({direct:true, mode:'operations'});
  const body = { ...directCommand(['click','r2']), commandId:'sent-once' };
  await assert.rejects(service.command(op.id,{...body,operationId:'op_different'}),{code:'OPERATION_MISMATCH'});
  assert.equal(deliveries.length,0);
  await service.command(op.id,body);
  const stopped = await service.action(op.id,{action:'stop'},{detail:'compact'});
  const receipt = directReceipt(stopped,'compact',op.id,true);
  assert.equal(receipt.status,'stopped');
  assert.equal(receipt.state,'uncertain');
  assert.equal(receipt.commandId,'sent-once');
  assert.equal(receipt.doNotReplay,true);
  assert.equal(receipt.commands[0].status,'unknown');
  assert.equal(deliveries.length,1);
});

test('a delivered command is never turned into a pre-dispatch failure or sent twice', async t => {
  const { service, taskService, tasks, deliveries } = await setup(t);
  const op = await service.start({ goal: 'Lost acknowledgement' });
  const body = { commandId: 'already-sent', kind: 'observe' };
  await service.command(op.id, body);
  tasks.get(op.taskId).state = 'error';
  await service.tick();
  assert.equal((await service.command(op.id, body)).delivered, true);
  assert.equal(deliveries.length, 1);
  assert.equal((await service.get(op.id)).pending, body.commandId);
  // A stale task snapshot is not proof of exit. A signal from its actual
  // Worker closes the pending wait without creating a false non-delivery.
  const waiting = service.waitCommand(op.id, body.commandId, 2500);
  await taskService.signal('other-task', 'ended');
  await taskService.signal(op.taskId, 'ended');
  const receipt = await waiting;
  assert.equal(receipt.status, 'unknown');
  assert.equal(receipt.operationStatus, 'reconcile-required');
  assert.equal(receipt.pending, null);
  await service.durable(op.taskId, 'command-result', {commandId:body.commandId, status:'confirmed'});
  await taskService.signal(op.taskId, 'ended');
  assert.equal((await service.command(op.id, body)).reply.status, 'confirmed');
  assert.equal(deliveries.length, 1);
});

test('an unavailable channel refuses new work, not a receipt lookup; state failures never trigger recreation', async t => {
  const { service, taskService, tasks, deliveries } = await setup(t);
  const op = await service.start({goal:'Channel check'});
  const body = {commandId:'original', kind:'observe'};
  await service.command(op.id, body);
  await service.durable(op.taskId, 'command-result', {...body, status:'confirmed'});
  tasks.get(op.taskId).channelUnavailable = true;
  assert.equal((await service.command(op.id, body)).reply.status, 'confirmed');
  await assert.rejects(service.command(op.id, {kind:'observe'}), {code:'OPERATION_CHANNEL_UNAVAILABLE'});
  taskService.get = async () => { throw Object.assign(Error('fenced'), {code:'MANAGER_STATE_CHANGED'}); };
  await assert.rejects(service.command(op.id, {kind:'observe'}), {code:'MANAGER_STATE_CHANGED'});
  await assert.rejects(service.action(op.id, {action:'resume'}), {code:'MANAGER_STATE_CHANGED'});
  assert.equal(tasks.size, 1);
  assert.equal(deliveries.length, 1);
  assert.equal((await service.store.read()).commands.length, 1);
});

test('control commands cannot bypass the Manager session lifecycle', async t => {
  const { service, deliveries } = await setup(t);
  const op = await service.start({goal:'Lifecycle'});
  for (const action of ['stop','resume','pause','takeover','cursor','outside']) {
    await assert.rejects(service.command(op.id,{kind:'control',payload:{action}}), {code:'INVALID_OPERATION_ACTION'});
  }
  assert.equal(deliveries.length, 0);
  assert.equal((await service.get(op.id)).pending, null);
});

test('automatic wake skips dormant sessions and delivered receipts, but retries an undelivered reservation', async (t) => {
  const { service, tasks, deliveries } = await setup(t, { now: Date.now, tickMs: 20 });
  const operation = await service.start({ goal: 'No timer until needed' });
  let projections = 0;
  const project = service.store.project.bind(service.store);
  service.store.project = (selector) => { projections += 1; return project(selector); };
  await delay(80);
  assert.equal(projections, 0);
  tasks.get(operation.taskId).commandSlot = null;
  await service.command(operation.id, { commandId: 'await-worker', kind: 'observe' });
  assert.equal(deliveries.length, 0);
  tasks.get(operation.taskId).commandSlot = 2; // Deliberately do not emit the worker-ready signal.
  await waitForWake(() => deliveries.length === 1);
  const afterDelivery = projections;
  await delay(80);
  assert.equal(projections, afterDelivery);
  assert.equal((await service.get(operation.id)).pending, 'await-worker');
  assert.equal(deliveries.length, 1);
});

test('authorization expiry and an updated duration budget wake automatically without using the IPC retry interval', async (t) => {
  const { service, input, controls } = await setup(t, { now: Date.now, tickMs: 60000 });
  const budget = await service.start({ goal: 'Updated duration' });
  const lease = await service.start({ ...input, authorization: { ...input.authorization, expiresAt: new Date(Date.now() + 700).toISOString() } });
  await service.action(budget.id, { action: 'update', budgets: { maxDurationMs: 160 } });
  await waitForWake(() => controls.some((entry) => entry.id === budget.taskId && entry.control.action === 'pause'));
  assert.equal((await service.get(budget.id)).pauseReason.code, 'OPERATION_BUDGET_EXCEEDED');
  await waitForWake(() => controls.some((entry) => entry.id === lease.taskId && entry.control.action === 'pause'));
  assert.equal((await service.get(lease.id)).pauseReason.code, 'AUTHORIZATION_INACTIVE');
});

test('restart preserves old schedules and pending receipts as history without triggering or dispatching them', async t => {
  const { service, input, stateDir, profileStore, taskService, tasks, deliveries, controls } = await setup(t);
  const scheduled = await service.start(input);
  const hostOnly = await service.start(input);
  const event = await service.durable(hostOnly.taskId, 'event', { type: 'decision', summary: 'Existing delivery' });
  const time = Date.now();
  const schedule = { timezone: 'UTC', nextAt: new Date(time).toISOString(), intervalMs: 30000, maxRunsPerWindow: 1, misfire: 'once' };
  const hostAdapter = { executable: path.join(stateDir, 'unused'), args: [] };
  await service.store.update(data => {
    data.operations.find(op => op.id === scheduled.id).schedule = schedule;
    const oldHost = data.operations.find(op => op.id === hostOnly.id);
    oldHost.hostAdapter = hostAdapter;
    oldHost.counters.hostCalls = 1;
    Object.assign(data.events.find(item => item.id === event.id), { attempts: 1, nextAttemptAt: time });
  });
  const original = await service.events(hostOnly.id);
  await service.close();
  tasks.clear();
  const recovered = await createOperationsService({ stateDir, taskService, profileStore, now: () => time + 60000 });
  try {
    await recovered.tick();
    assert.deepEqual((await recovered.get(scheduled.id)).schedule, schedule);
    assert.deepEqual((await recovered.events(scheduled.id)).events, []);
    const history = await recovered.get(hostOnly.id);
    assert.deepEqual(history.hostAdapter, hostAdapter);
    assert.equal(history.counters.hostCalls, 1);
    assert.deepEqual(await recovered.events(hostOnly.id), original);
    assert.equal(tasks.size, 0);
    assert.deepEqual(deliveries, []);
    assert.deepEqual(controls, []);
  } finally { await recovered.close(); }
});

test('BitBrowser stop and revoke preserve terminal authority while reporting unconfirmed closure', async (t) => {
  const profileStore = { get: async (id) => ({ id, bitProfileId: id, modePolicy: 'auto' }) };
  const { service, input, taskService, tasks } = await setup(t, { profileStore });
  const revoked = await service.start(input);
  const stopped = await service.start(input);
  const failed = await service.start(input);
  taskService.stop = async (id) => {
    const task = tasks.get(id);
    if (id === revoked.taskId || id === failed.taskId) {
      task.state = 'error'; task.error = { code: 'TASK_CLEANUP_UNCONFIRMED' };
      task.cleanup = { status: 'unconfirmed', code: 'TASK_CLEANUP_UNCONFIRMED' };
    } else { task.state = 'stopped'; task.cleanup = { status: 'confirmed' }; }
    return task;
  };
  const result = await service.action(revoked.id, { action: 'revoke' }, { detail: 'compact' });
  assert.equal(result.status, 'revoked');
  assert.equal(result.cleanup.status, 'unconfirmed');
  assert.ok((await service.get(revoked.id)).authorization.revokedAt);
  assert.equal((await service.get(revoked.id, { detail: 'compact' })).task.cleanup.status, 'unconfirmed');
  assert.deepEqual(await service.stopAll(), { scope: 'operations-only', stopped: 1, failed: 1 });
  assert.equal((await service.get(stopped.id)).status, 'stopped');
  assert.equal((await service.get(failed.id)).status, 'stopped');
});

test('handoff never resumes a late Chrome startup, and listeners exit on takeover', { timeout: 5000 }, async t => {
  const { service, input, taskService, tasks } = await setup(t);
  const create = taskService.createOperation;
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  taskService.createOperation = async body => { entered.resolve(); await gate.promise; return create(body); };
  const starting = service.start(input);
  try {
    await entered.promise;
    const { sessions: [row] } = await service.handoff();
    assert.equal(row.next, 'inspect');
    assert.equal(row.taskId, null);
    await service.action(row.id, { action: 'stop' });
  } finally { gate.resolve(); }
  const stopped = await starting;
  assert.equal(stopped.status, 'stopped');
  assert.equal(tasks.get(stopped.taskId).state, 'stopped');
  const active = await service.start(input);
  await service.action(active.id, { action: 'takeover' });
  const result = await service.events(active.id, { waitMs: 30000 });
  assert.equal(result.operationStatus, 'paused');
});

test('stopping an operation before its BitBrowser Worker binds never leaves the late Worker running', async (t) => {
  const profileStore = { get: async (id) => ({ id, bitProfileId: id, modePolicy: 'auto' }) };
  const { service, input, taskService, tasks } = await setup(t, { profileStore });
  const create = taskService.createOperation;
  let entered, release;
  const enteredCreate = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  taskService.createOperation = async (body) => { entered(); await gate; return create(body); };
  const starting = service.start(input);
  try {
    await enteredCreate;
    assert.deepEqual(await service.stopAll(), { scope: 'operations-only', stopped: 0, failed: 1 });
  } finally { release(); }
  const result = await starting;
  assert.equal(result.status, 'stopped');
  assert.equal(tasks.get(result.taskId).state, 'stopped');
});

test('restart of an idle session permits explicit resume while uncertain effects require readback', async (t) => {
  const { service, stateDir, taskService, profileStore, input, tasks } = await setup(t);
  const safetyConditions = { loginExpired: { target: { selector: '#login-expired' }, state: 'visible' } };
  const businessContext = { currency: { selector: '#currency', expected: 'USD' } };
  const idle = await service.start({ ...input, safetyConditions, businessContext, commandLimit: 2, showCursor: false, showWindow: true }); tasks.get(idle.taskId).state = 'stopped';
  assert.deepEqual(idle.task.input.safetyConditions, safetyConditions);
  await service.close();
  const recovered = await createOperationsService({ stateDir, taskService, profileStore, tickMs: 60000 });
  t.after(() => recovered.close());
  assert.equal((await recovered.get(idle.id)).status, 'running');
  await recovered.action(idle.id, { action: 'resume' });
  const resumed = await recovered.get(idle.id);
  assert.notEqual(resumed.taskId, idle.taskId); assert.equal(resumed.task.input.reconcileRequired, false);
  assert.deepEqual(resumed.task.input.safetyConditions, safetyConditions); assert.deepEqual(resumed.task.input.businessContext, businessContext); assert.equal(resumed.task.input.commandLimit, 2);
  assert.equal(resumed.task.input.showCursor, false); assert.equal(resumed.cursorEnabled, false);
  assert.equal(resumed.task.input.showWindow, true);
  assert.equal(resumed.mode, 'operations'); assert.equal(resumed.status, 'running');
  await recovered.durable(resumed.taskId, 'command-result', { commandId: resumed.pending, status: 'confirmed' });
  tasks.get(resumed.taskId).commandSlot = 2;
  const expected = { target: { selector: '#value' }, text: 'Actual value' };
  await recovered.command(idle.id, { commandId: 'uncertain-command', kind: 'batch', payload: { actions: [{ actionId: 'uncertain', expected }] } });
  const record = { commandId: 'uncertain-command', actionId: 'uncertain', authorizationVersion: 1, accountId: 'account', resourceId: 'resource', kind: 'click' };
  await recovered.durable(resumed.taskId, 'action', { ...record, status: 'prepared' });
  await recovered.durable(resumed.taskId, 'action', { ...record, status: 'initiated' });
  tasks.get(resumed.taskId).state = 'stopped'; await recovered.close();
  const uncertain = await createOperationsService({ stateDir, taskService, profileStore, tickMs: 60000 }); t.after(() => uncertain.close());
  await assert.rejects(uncertain.action(idle.id, { action: 'resume' }), { code: 'RECONCILIATION_REQUIRED' });
  await uncertain.command(idle.id, { commandId: 'readback', kind: 'reconcile', payload: { actionIds: ['uncertain'], verify: [expected] } });
  const readback = await uncertain.get(idle.id); assert.equal(readback.task.input.reconcileRequired, true);
  await uncertain.durable(readback.taskId, 'reconciliation', { commandId: 'readback', actionIds: ['uncertain'], result: { matched: true, verification: [expected], identity: { accountId: 'account', resourceId: 'resource' }, url: 'http://localhost:5555/resource' } });
  assert.equal((await uncertain.get(idle.id)).status, 'running');
  assert.equal((await uncertain.get(idle.id)).actions[0].status, 'confirmed');
});

test('operation IPC uncertainty releases reservation for read-only diagnosis without resending', async (t) => {
  const { service, input, taskService, tasks, deliveries } = await setup(t);
  const operation = await service.start(input); const send = taskService.sendOperation; let attempts = 0;
  taskService.sendOperation = async () => { attempts += 1; throw new Error('IPC acknowledgement lost'); };
  await service.command(operation.id, { commandId: 'uncertain-delivery', kind: 'observe' });
  const unknown = await service.get(operation.id); assert.equal(unknown.pending, null); assert.equal(unknown.commands[0].status, 'unknown');
  taskService.sendOperation = send; tasks.get(operation.taskId).commandSlot = 2;
  await service.command(operation.id, { commandId: 'read-only-diagnosis', kind: 'observe' });
  assert.equal(attempts, 1); assert.equal(deliveries.length, 1); assert.equal(deliveries[0].value.commandId, 'read-only-diagnosis');
});

test('admission budget pauses durably; hard duration pauses an in-flight effect and watchers', async (t) => {
  const { service, input, controls, advance } = await setup(t);
  const zero = await service.start({ ...input, budgets: { maxRuns: 0 } });
  // Admission may see the exhausted budget directly or an already-durable
  // automatic pause. Neither ordering may admit a new effect.
  await assert.rejects(service.command(zero.id, { commandId: 'over-budget', kind: 'batch', payload: { actions: [{ type: 'click' }] } }),
    (error) => ['OPERATION_BUDGET_EXCEEDED', 'OPERATION_NOT_RUNNING'].includes(error.code));
  await service.tick();
  assert.equal((await service.get(zero.id)).status, 'paused'); assert.equal((await service.get(zero.id)).pauseReason.code, 'OPERATION_BUDGET_EXCEEDED'); assert.equal(controls.at(-1).control.action, 'pause');
  const operation = await service.start({ ...input, budgets: { maxRuns: 1, maxDurationMs: 1000 } });
  await service.command(operation.id, { commandId: 'last-run', kind: 'batch', payload: { actions: [{ actionId: 'last-action', type: 'click' }] } });
  const request = { commandId: 'last-run', actionId: 'last-action', kind: 'click', accountId: 'account', resourceId: 'resource', origin: 'http://localhost:5555' };
  assert.equal((await service.durable(operation.taskId, 'authorize', request)).authorization.version, 1, 'last admitted run may still authorize its effects');
  await service.durable(operation.taskId, 'action', { ...request, status: 'prepared' });
  advance(1001);
  await assert.rejects(service.durable(operation.taskId, 'action', { ...request, status: 'initiated' }), { code: 'OPERATION_BUDGET_EXCEEDED' });
  const paused = await service.get(operation.id); assert.equal(paused.status, 'paused'); assert.equal(paused.actions[0].status, 'prepared');
  assert.equal(controls.at(-1).control.action, 'pause');
  await service.store.recover(); assert.equal((await service.get(operation.id)).status, 'paused', 'restart recovery must not clear a durable budget pause');
});

test('unfinished decisions deduplicate; capacity exhaustion visibly pauses without deleting safety evidence', async (t) => {
  const { service, input, controls } = await setup(t, { storeOptions: { maxRecords: 2 } });
  const operation = await service.start(input);
  for (let count = 0; count < 10; count += 1) {
    await service.durable(operation.taskId, 'event', { type: 'decision', dedupeKey: 'inspect' });
  }
  let events = await service.events(operation.id); assert.equal(events.events.length, 1);
  await service.durable(operation.taskId, 'event', { type: 'safety', dedupeKey: 'safety', priority: 'safety' });
  await assert.rejects(service.durable(operation.taskId, 'event', { type: 'third', dedupeKey: 'capacity' }), { code: 'OPERATIONS_STORAGE_LIMIT' });
  const paused = await service.get(operation.id); assert.equal(paused.status, 'paused'); assert.equal(paused.storageFailure.code, 'OPERATIONS_STORAGE_LIMIT');
  events = await service.events(operation.id); assert.equal(events.events.length, 2); assert.ok(events.events.some((item) => item.type === 'safety')); assert.equal(controls.at(-1).control.reason, 'OPERATIONS_STORAGE_LIMIT');
});

test('reconciliation rejects foreign scope and unrelated conditions', async (t) => {
  const { service, input, tasks } = await setup(t); const operation = await service.start(input);
  const expected = { target: { selector: '#saved-value' }, text: 'new value' };
  await service.command(operation.id, { commandId: 'effect', kind: 'batch', payload: { actions: [{ actionId: 'write', expected }] } });
  const action = { commandId: 'effect', actionId: 'write', accountId: 'account', resourceId: 'resource', kind: 'click' };
  for (const status of ['prepared', 'initiated', 'unknown']) await service.durable(operation.taskId, 'action', { ...action, status });
  await service.durable(operation.taskId, 'command-result', { commandId: 'effect', status: 'unknown' }); tasks.get(operation.taskId).commandSlot = 2;
  await service.command(operation.id, { commandId: 'readback-bound', kind: 'reconcile', payload: { actionIds: ['write'], verify: [expected] } });
  const result = { matched: true, verification: [expected], identity: { accountId: 'account', resourceId: 'resource' }, url: 'http://localhost:5555/resource' };
  await assert.rejects(service.durable(operation.taskId, 'reconciliation', { commandId: 'readback-bound', actionIds: ['write'], result: { ...result, identity: { accountId: 'foreign', resourceId: 'resource' } } }), { code: 'ACCOUNT_MISMATCH' });
  await assert.rejects(service.durable(operation.taskId, 'reconciliation', { commandId: 'readback-bound', actionIds: ['write'], result: { ...result, verification: [{ target: { selector: '#domain' }, text: 'unchanged page label' }] } }), { code: 'RECONCILIATION_EXPECTATION_MISMATCH' });
  assert.equal((await service.get(operation.id)).actions[0].status, 'unknown');
  await service.durable(operation.taskId, 'reconciliation', { commandId: 'readback-bound', actionIds: ['write'], result });
  assert.equal((await service.get(operation.id)).actions[0].status, 'confirmed');
});

async function reservedEffects(t, kinds, limits) {
  const { service, input, advance } = await setup(t);
  const expiresAt = new Date(Date.now() + 2 * 86400000).toISOString();
  const op = await service.start({ ...input, authorization: { ...input.authorization, expiresAt, allowedActions: [...new Set(kinds)], limits } });
  const actions = kinds.map((kind, i) => ({ type: 'click', kind, actionId: 'step-' + i }));
  await service.command(op.id, { commandId: 'effects', kind: 'batch', payload: { actions } });
  const request = (i, values) => ({ commandId: 'effects', actionId: actions[i].actionId, kind: kinds[i], effect: true,
    accountId: 'account', resourceId: 'resource', origin: 'http://localhost:5555', ...values });
  const authorize = (i, values) => service.durable(op.taskId, 'authorize', request(i, values));
  const confirm = async (i, values) => {
    await authorize(i, values);
    for (const status of ['prepared', 'initiated', 'confirmed']) await service.durable(op.taskId, 'action', { ...request(i, values), status });
  };
  return { authorize, confirm, advance };
}

test('ads.adjust enforces bounds and cumulative absolute changes even without a per-change limit', async t => {
  const { authorize, confirm } = await reservedEffects(t, ['ads.adjust', 'ads.adjust'], { min: 10, max: 100, maxCumulativeChange: 15 });
  await confirm(0, { before: 90, proposed: 100 });
  await authorize(1, { before: 100, proposed: 95 });
  await assert.rejects(authorize(1, { before: 100, proposed: 94 }), { code: 'CUMULATIVE_LIMIT' });
  for (const values of [{ before: 100, proposed: 101 }, { before: 10, proposed: 9 },
    { before: 'invalid', proposed: 95 }, { before: 100, proposed: 'invalid' }]) {
    await assert.rejects(authorize(1, values), { code: 'ADJUSTMENT_LIMIT' });
  }
  const single = await reservedEffects(t, ['ads.adjust'], { maxChange: 5 });
  await single.authorize(0, { before: 30, proposed: 25 });
  await assert.rejects(single.authorize(0, { before: 30, proposed: 24 }), { code: 'ADJUSTMENT_LIMIT' });
});

test('frequency, cooldown and daily limits use the same authorization and expire at their boundaries', async t => {
  const { authorize, confirm, advance } = await reservedEffects(t, ['click', 'click', 'click'], { maxPerMinute: 1, cooldownMs: 90000, dailyMax: 2 });
  await confirm(0);
  await assert.rejects(authorize(1), { code: 'FREQUENCY_LIMIT' });
  advance(60000);
  await assert.rejects(authorize(1), { code: 'ACTION_COOLDOWN' });
  advance(30000);
  await confirm(1);
  advance(90000);
  await assert.rejects(authorize(2), { code: 'DAILY_LIMIT' });
  advance(86400000 - 180000);
  await authorize(2);
});

test('allowlisting a configuration action does not grant destructive permission', async t => {
  const { authorize } = await reservedEffects(t, ['click', 'delete', 'ownership', 'dns', 'mail-routing']);
  await authorize(0);
  for (const i of [1, 2, 3, 4]) await assert.rejects(authorize(i), { code: 'DESTRUCTIVE_NOT_AUTHORIZED' });
});

test('stable social target/content prevents duplicate replies across decision IDs but permits a new evidenced inbound object', async (t) => {
  const { service, input, tasks } = await setup(t); input.authorization.allowedActions.push('social.reply');
  const operation = await service.start(input);
  const interaction = { platform: 'local', communityId: 'community', postId: 'resource', conversationId: 'thread', replyToId: 'resource' };
  const expected = { target: { selector: '#reply' }, text: 'Approved exact reply' };
  const make = (id, target = interaction) => ({ commandId: id, kind: 'batch', payload: { actions: [{ actionId: id, kind: 'social.reply', interaction: target, expected }] } });
  const request = (id, object = 'resource') => ({ commandId: id, actionId: id, kind: 'social.reply', accountId: 'account', resourceId: 'resource', origin: 'http://localhost:5555', observedReplyToId: object });
  await service.command(operation.id, make('decision-one')); await service.durable(operation.taskId, 'authorize', request('decision-one'));
  for (const status of ['prepared', 'initiated', 'confirmed']) await service.durable(operation.taskId, 'action', { ...request('decision-one'), status });
  await service.durable(operation.taskId, 'command-result', { commandId: 'decision-one', status: 'confirmed' }); tasks.get(operation.taskId).commandSlot = 2;
  await service.command(operation.id, make('decision-two', { ...interaction, conversationId: 'changed-unverified-label' }));
  await assert.rejects(service.durable(operation.taskId, 'authorize', request('decision-two')), { code: 'SOCIAL_INTERACTION_DUPLICATE' });
  await service.durable(operation.taskId, 'command-result', { commandId: 'decision-two', status: 'stopped' }); tasks.get(operation.taskId).commandSlot = 2;
  await service.command(operation.id, make('new-inbound', { ...interaction, replyToId: 'comment-2', replyToEvidence: { target: { selector: '#incoming-id' }, text: 'comment-2' } }));
  await assert.rejects(service.durable(operation.taskId, 'authorize', request('new-inbound', 'resource')), { code: 'SOCIAL_OBJECT_MISMATCH' });
  assert.equal((await service.durable(operation.taskId, 'authorize', request('new-inbound', 'comment-2'))).authorization.version, 1);
});

test('compact command get excludes history size while retaining all unknown safety state; offline examples match runtime schema', async (t) => {
  const { service, input } = await setup(t); const operation = await service.start(input);
  await service.command(operation.id, { commandId: 'current', kind: 'observe' });
  await service.durable(operation.taskId, 'command-result', { commandId: 'current', status: 'confirmed', result: { text: 'current summary' } });
  await service.store.update((data) => {
    for (let index = 0; index < 100; index += 1) data.commands.push({ operationId: operation.id, commandId: `history-${index}`, status: 'confirmed', reply: { text: 'historical context'.repeat(100) }, createdAt: new Date().toISOString() });
    data.actions.push({ operationId: operation.id, actionId: 'unknown-safety', commandId: 'old-write', status: 'unknown', resourceId: 'resource', expected: { text: 'unresolved value' } });
    const current = data.operations.find((item) => item.id === operation.id); current.status = 'paused'; current.pauseReason = { code: 'SAFETY_REVIEW' };
  });
  const full = await service.get(operation.id); const compact = await service.get(operation.id, { commandId: 'current' });
  const fullBytes = Buffer.byteLength(JSON.stringify(full)); const compactBytes = Buffer.byteLength(JSON.stringify(compact));
  assert.ok(compactBytes < fullBytes / 20);
  t.diagnostic(JSON.stringify({ fullBytes, compactBytes, reductionPercent: 100 * (1 - compactBytes / fullBytes), unresolvedSafetyActionsRetained: compact.unresolvedActions.length }));
  assert.equal(compact.command.reply.result.text, 'current summary'); assert.equal(compact.status, 'paused'); assert.equal(compact.pauseReason.code, 'SAFETY_REVIEW'); assert.equal(compact.unresolvedActions[0].actionId, 'unknown-safety'); assert.equal(compact.omitted.otherCommandCount, 100);
  const schema = operationsSchema(); assert.deepEqual(schema.executionModes, ['batch', 'operations']); assert.equal(schema.selectionPolicy, 'auto');
  assert.equal(Object.hasOwn(schema.examples, 'hostInput'), false);
  assert.equal(Object.hasOwn(schema.examples, 'hostReceipt'), false);
  assert.equal(Object.hasOwn(schema.examples.strictIdentityStart.budgets, 'maxHostCalls'), false);
  assert.equal(schema.examples.bootstrap.pageVersion, 'COPY_FRESH_PAGE_VERSION'); assert.equal(schema.examples.batch.pageVersion, 'COPY_FRESH_PAGE_VERSION');
  for (const name of ['observe', 'bootstrap', 'batch', 'reconcile']) validateFastCommand({ schemaVersion: 1, ...schema.examples[name] });
});

test('background read authorization stays read-only and is invalid after pause', async (t) => {
  const { service, input } = await setup(t); const operation = await service.start(input);
  await service.command(operation.id, { commandId: 'watch-origin', kind: 'observe' });
  await service.durable(operation.taskId, 'command-result', { commandId: 'watch-origin', status: 'confirmed' });
  const background = { commandId: 'watch-origin', kind: 'observe', effect: false, backgroundRead: true, accountId: 'account', resourceId: 'resource', origin: 'http://localhost:5555' };
  assert.equal((await service.durable(operation.taskId, 'authorize', background)).authorization.version, 1);
  await assert.rejects(service.durable(operation.taskId, 'authorize', { ...background, actionId: 'unreserved-mutation' }), { code: 'COMMAND_NOT_RESERVED' });
  await service.action(operation.id, { action: 'pause' });
  await assert.rejects(service.durable(operation.taskId, 'authorize', background), { code: 'OPERATION_NOT_RUNNING' });
});

test('partial reconciliation cannot clear a second uncertain external effect', async (t) => {
  const { service, input, tasks } = await setup(t); const operation = await service.start(input);
  const expected = { target: { selector: '#result' }, text: 'actual approved value' };
  await service.command(operation.id, { commandId: 'two-effects', kind: 'batch', payload: { actions: [{ actionId: 'one', expected }, { actionId: 'two', expected }] } });
  for (const actionId of ['one', 'two']) for (const status of ['prepared', 'initiated', 'unknown']) await service.durable(operation.taskId, 'action', { commandId: 'two-effects', actionId, kind: 'click', accountId: 'account', resourceId: 'resource', status });
  await service.durable(operation.taskId, 'command-result', { commandId: 'two-effects', status: 'unknown' }); tasks.get(operation.taskId).commandSlot = 2;
  await service.command(operation.id, { commandId: 'partial-readback', kind: 'reconcile', payload: { actionIds: ['one'], verify: [expected] } });
  await assert.rejects(service.durable(operation.taskId, 'reconciliation', { commandId: 'partial-readback', actionIds: ['one'], result: { matched: true, identity: { accountId: 'account', resourceId: 'resource' }, url: 'http://localhost:5555/resource', verification: [expected] } }), { code: 'RECONCILIATION_INCOMPLETE' });
  assert.ok((await service.get(operation.id)).actions.every((action) => action.status === 'unknown'));
});

test('twenty successful quiet authorizations rewrite nothing, while budget rejection commits its pause', async (t) => {
  const { service, input, advance, controls } = await setup(t); const operation = await service.start({ ...input, budgets: { maxDurationMs: 10000 } });
  await service.command(operation.id, { commandId: 'quiet-observer', kind: 'observe' });
  await service.durable(operation.taskId, 'command-result', { commandId: 'quiet-observer', status: 'confirmed' });
  const ledgerPath = service.store.store.filePath;
  const before = await stat(ledgerPath, { bigint: true }); const sourceBefore = await readFile(ledgerPath, 'utf8');
  const journalPath = service.store.store.journalPath;
  const journalBefore = await stat(journalPath, { bigint: true }); const journalSourceBefore = await readFile(journalPath, 'utf8');
  const originalUpdate = service.store.store.update.bind(service.store.store); let writes = 0;
  service.store.store.update = async (...args) => { writes += 1; return originalUpdate(...args); };
  const request = { commandId: 'quiet-observer', kind: 'observe', effect: false, backgroundRead: true, accountId: 'account', resourceId: 'resource', origin: 'http://localhost:5555' };
  for (let count = 0; count < 20; count += 1) assert.equal((await service.durable(operation.taskId, 'authorize', request)).authorization.version, 1);
  const after = await stat(ledgerPath, { bigint: true });
  assert.equal(writes, 0); assert.equal(before.mtimeNs, after.mtimeNs); assert.equal(await readFile(ledgerPath, 'utf8'), sourceBefore);
  assert.equal(journalBefore.mtimeNs, (await stat(journalPath, { bigint: true })).mtimeNs); assert.equal(await readFile(journalPath, 'utf8'), journalSourceBefore);
  advance(10001);
  await assert.rejects(service.durable(operation.taskId, 'authorize', request), { code: 'OPERATION_BUDGET_EXCEEDED' });
  const reopened = await new OperationsStore({ stateDir: path.dirname(ledgerPath) }).init();
  assert.equal(writes, 1); assert.equal((await reopened.read()).operations[0].status, 'paused'); assert.equal(controls.at(-1).control.action, 'pause');
  t.diagnostic(JSON.stringify({ quietAuthorizations: 20, quietLedgerWrites: 0, budgetPauseLedgerWrites: writes, pausePersisted: true }));
});

test('budget snapshot recheck cannot overwrite a concurrent terminal stop or revoke', async (t) => {
  for (const terminal of ['stopped', 'revoked']) {
    const { service, input, advance } = await setup(t);
    const operation = await service.start({ ...input, budgets: { maxDurationMs: 1000 } });
    await service.command(operation.id, { commandId: 'terminal-race', kind: 'observe' });
    advance(1001);
    const originalRead = service.store.readAuthorizationContext.bind(service.store); let inject = true;
    service.store.readAuthorizationContext = async (...args) => {
      const snapshot = await originalRead(...args);
      if (inject) {
        inject = false;
        await service.store.update((data) => {
          const current = data.operations.find((item) => item.id === operation.id);
          current.status = terminal; current.budgets.maxDurationMs = 100000;
          if (terminal === 'revoked') current.authorization.revokedAt = new Date().toISOString();
        });
      }
      return snapshot;
    };
    await assert.rejects(service.durable(operation.taskId, 'authorize', { commandId: 'terminal-race', kind: 'observe', effect: false }), { code: 'OPERATION_NOT_RUNNING' });
    assert.equal((await service.get(operation.id)).status, terminal);
    if (terminal === 'revoked') assert.ok((await service.get(operation.id)).authorization.revokedAt);
  }
});

test('operation cursor defaults follow modes; explicit toggles persist without changing takeover or authority', async (t) => {
  const { service, input, controls, tasks } = await setup(t);
  const operations = await service.start(input); assert.equal(operations.cursorEnabled, true); assert.equal(operations.task.input.showCursor, true);
  assert.notEqual(operations.task.input.showWindow, true);
  await assert.rejects(service.start({ ...input, showWindow: 'true' }), { code: 'INVALID_WINDOW_PREFERENCE' });
  await assert.rejects(service.action(operations.id, { action: 'update', showWindow: true }), { code: 'WINDOW_POLICY_IMMUTABLE' });
  const batch = await service.start({ ...input, mode: 'batch' }); assert.equal(batch.cursorEnabled, false); assert.equal(batch.task.input.showCursor, false);
  tasks.get(batch.taskId).commandSlot = 2;
  await service.action(batch.id, { action: 'resume', mode: 'operations' }); assert.equal((await service.get(batch.id)).cursorEnabled, true, 'Mode default changes only when there is no explicit cursor preference');
  const overridden = await service.start({ ...input, mode: 'batch', showCursor: true }); assert.equal(overridden.cursorEnabled, true);
  await assert.rejects(service.start({ ...input, showCursor: 'yes' }), { code: 'INVALID_CURSOR_PREFERENCE' });
  await service.action(operations.id, { action: 'takeover' });
  const before = await service.get(operations.id);
  await service.action(operations.id, { action: 'update', showCursor: false });
  let current = await service.get(operations.id); assert.equal(current.cursorEnabled, false); assert.equal(current.runtimeOptions.showCursor, false);
  assert.equal(current.manualLock, true); assert.equal(current.status, 'paused'); assert.deepEqual(current.authorization, before.authorization); assert.deepEqual(current.counters, before.counters);
  assert.deepEqual(controls.at(-1).control, { action: 'cursor', visible: false });
  tasks.get(operations.taskId).commandSlot = 2;
  await service.action(operations.id, { action: 'resume', mode: 'batch' });
  assert.equal(controls.filter(item => item.control.action === 'resume').length, 0);
  current = await service.get(operations.id); assert.equal(current.cursorEnabled, false); assert.equal(current.mode, 'batch');
  const ordinary = publicTask({ id: 'free', mode: 'batch', state: 'queued', operationId: 'untrusted', cursorEnabled: true });
  assert.equal(ordinary.operationId, undefined); assert.equal(ordinary.cursorEnabled, undefined);
  const controlled = publicTask({ id: 'builtin', builtin: 'fast-operations', operationId: 'op', mode: 'operations', cursorEnabled: false, state: 'running' });
  assert.equal(controlled.operationId, 'op'); assert.equal(controlled.cursorEnabled, false);
});

test('dialog acknowledgement abandons only effect-free preparation, keeps takeover, and rejects stale or unknown-submit cases', async (t) => {
  const { service, input, tasks } = await setup(t);
  const operation = await service.start(input);
  await service.command(operation.id, { commandId: 'interrupted-preparation', kind: 'batch', pageId: 'page-current', pageVersion: '1:current-document:0', payload: { actions: [{ actionId: 'prepare', type: 'fill', effect: false, expected: { text: 'prepared' } }] } });
  for (const status of ['prepared', 'initiated', 'unknown']) await service.durable(operation.taskId, 'action', { commandId: 'interrupted-preparation', actionId: 'prepare', kind: 'click', accountId: 'account', resourceId: 'resource', status });
  await service.durable(operation.taskId, 'command-result', { commandId: 'interrupted-preparation', status: 'unknown' });
  await service.action(operation.id, { action: 'takeover' }); tasks.get(operation.taskId).commandSlot = 2;
  const acknowledgement = { commandId: 'ack-dialog', kind: 'control', pageId: 'page-current', pageVersion: '2:current-document:3', payload: { action: 'acknowledge-dialog', reason: 'Root inspected a benign dismissed alert and abandons interrupted preparation' } };
  await service.command(operation.id, acknowledgement);
  const evidence = { commandId: acknowledgement.commandId, pageId: acknowledgement.pageId, pageVersion: acknowledgement.pageVersion, reason: acknowledgement.payload.reason, accountId: 'account', resourceId: 'resource', origin: 'http://localhost:5555' };
  await assert.rejects(service.durable(operation.taskId, 'dialog-acknowledgement', { ...evidence, pageVersion: 'stale' }), { code: 'INVALID_DIALOG_ACKNOWLEDGEMENT' });
  assert.equal((await service.durable(operation.taskId, 'dialog-acknowledgement', evidence)).acknowledged, true);
  let result = await service.get(operation.id); assert.equal(result.manualLock, true); assert.equal(result.status, 'paused'); assert.equal(result.actions[0].status, 'failed'); assert.equal(result.actions[0].verification.state, 'abandoned');
  assert.ok(result.records.some((record) => record.kind === 'dialog-acknowledgement'));
  const external = await service.start(input);
  await service.command(external.id, { commandId: 'unknown-submit', kind: 'batch', payload: { actions: [{ actionId: 'submit', type: 'click', expected: { text: 'saved' } }] } });
  for (const status of ['prepared', 'initiated', 'unknown']) await service.durable(external.taskId, 'action', { commandId: 'unknown-submit', actionId: 'submit', kind: 'click', accountId: 'account', resourceId: 'resource', status });
  await service.durable(external.taskId, 'command-result', { commandId: 'unknown-submit', status: 'unknown' }); tasks.get(external.taskId).commandSlot = 2;
  await service.command(external.id, acknowledgement);
  await assert.rejects(service.durable(external.taskId, 'dialog-acknowledgement', evidence), { code: 'RECONCILIATION_REQUIRED' });
  result = await service.get(external.id); assert.equal(result.actions[0].status, 'unknown');
});

test('cursor IPC failure keeps the last confirmed preference and exposes unapplied state without unlocking', async (t) => {
  const { service, input, taskService } = await setup(t); const operation = await service.start(input);
  await service.action(operation.id, { action: 'takeover' });
  taskService.operationControl = async () => false;
  await assert.rejects(service.action(operation.id, { action: 'update', showCursor: false }), { code: 'CURSOR_APPLY_UNCONFIRMED' });
  const current = await service.get(operation.id); assert.equal(current.cursorEnabled, true); assert.equal(current.runtimeOptions.showCursor, undefined);
  assert.equal(current.cursorApplyState, 'unconfirmed'); assert.equal(current.cursorRequested, false); assert.equal(current.manualLock, true); assert.equal(current.status, 'paused');
});

test('recreated Worker resumes with startup cursor preference without premature cursor IPC; later explicit updates still require ACK', async (t) => {
  for (const explicit of [undefined, false]) {
    const { service, input, taskService, tasks, controls } = await setup(t);
    const operation = await service.start({ ...input, ...(explicit === undefined ? {} : { showCursor: explicit }) });
    await service.store.update((data) => { data.operations.find((item) => item.id === operation.id).cursorApplyState = 'applied'; });
    tasks.get(operation.taskId).state = 'stopped';
    const originalCreate = taskService.createOperation;
    taskService.createOperation = async (body) => { const task = await originalCreate(body); task.state = 'queued'; return task; };
    const originalControl = taskService.operationControl;
    taskService.operationControl = async (id, control) => {
      if (control.action === 'cursor' && tasks.get(id)?.state === 'queued') throw Object.assign(new Error('Worker listener not registered during browser startup'), { code: 'CURSOR_HANDLER_UNAVAILABLE' });
      return originalControl(id, control);
    };
    const resumed = await service.action(operation.id, { action: 'resume' });
    assert.notEqual(resumed.taskId, operation.taskId); assert.equal(resumed.task.state, 'queued');
    assert.equal(resumed.cursorApplyState, 'initial', 'Queued startup preference must not inherit the previous Worker applied ACK');
    assert.equal(resumed.task.input.showCursor, explicit ?? true); assert.equal(resumed.cursorEnabled, explicit ?? true);
    assert.equal(controls.filter((item) => item.id === resumed.taskId && item.control.action === 'cursor').length, 0);
    assert.equal(resumed.commands.at(-1).delivered, false);
    Object.assign(tasks.get(resumed.taskId), { state: 'running', commandSlot: 2 }); await service.tick();
    assert.equal((await service.get(operation.id)).commands.at(-1).delivered, true);
    await service.durable(resumed.taskId, 'command-result', { commandId: resumed.pending, status: 'confirmed' });
    const updated = await service.action(operation.id, { action: 'update', showCursor: !(explicit ?? true) });
    assert.equal(updated.cursorApplyState, 'applied'); assert.equal(updated.cursorEnabled, !(explicit ?? true));
    assert.equal(controls.at(-1).control.action, 'cursor');
    taskService.operationControl = async () => false;
    await assert.rejects(service.action(operation.id, { action: 'update', showCursor: explicit ?? true }), { code: 'CURSOR_APPLY_UNCONFIRMED' });
  }
});

test('dialog acknowledgement does not abandon other pages, resources or document generations', async (t) => {
  const { service, input } = await setup(t); const operation = await service.start(input);
  await service.store.update((data) => {
    const definitions = [
      { id: 'this-context', pageId: 'page-current', version: '1:current-document:0', resourceId: 'resource' },
      { id: 'other-page', pageId: 'page-other', version: '1:current-document:0', resourceId: 'resource' },
      { id: 'other-resource', pageId: 'page-current', version: '1:current-document:0', resourceId: 'different-resource' },
      { id: 'old-document', pageId: 'page-current', version: '1:old-document:0', resourceId: 'resource' }
    ];
    for (const item of definitions) {
      data.commands.push({ operationId: operation.id, commandId: item.id, status: 'unknown', createdAt: new Date().toISOString(), envelope: { pageId: item.pageId, pageVersion: item.version, payload: { actions: [{ actionId: item.id, effect: false }] } } });
      data.actions.push({ operationId: operation.id, commandId: item.id, actionId: item.id, effect: false, status: 'unknown', accountId: 'account', resourceId: item.resourceId });
    }
  });
  const body = { commandId: 'scoped-ack', kind: 'control', pageId: 'page-current', pageVersion: '3:current-document:2', payload: { action: 'acknowledge-dialog', reason: 'Only this document and resource were inspected' } };
  await service.command(operation.id, body);
  const ack = await service.durable(operation.taskId, 'dialog-acknowledgement', { commandId: body.commandId, pageId: body.pageId, pageVersion: body.pageVersion, reason: body.payload.reason, accountId: 'account', resourceId: 'resource', origin: 'http://localhost:5555' });
  assert.deepEqual(ack.abandonedActionIds, ['this-context']); assert.equal(ack.localUncertaintyCleared, false); assert.equal(ack.requiresReconciliation, true);
  assert.deepEqual(ack.remainingUnresolvedActionIds.sort(), ['old-document', 'other-page', 'other-resource']);
  const current = await service.get(operation.id); assert.equal(current.actions.find((action) => action.actionId === 'this-context').status, 'failed');
  assert.ok(current.actions.filter((action) => action.actionId !== 'this-context').every((action) => action.status === 'unknown'));
});

async function navigationReadbackFixture(t, original, { recordKind = original.kind || original.type, requestedEffect = original.effect } = {}) {
  const setupResult = await setup(t); const { service, input, tasks } = setupResult;
  input.authorization.resourceIds = ['source-resource', 'destination-resource']; input.authorization.allowedActions.push('navigate', 'fill', 'site.prepare');
  const operation = await service.start(input);
  const definition = { actionId: 'cross-resource-navigation', ...original };
  await service.command(operation.id, { commandId: 'navigation-command', kind: 'batch', pageId: 'same-page', pageVersion: '1:source-document:0', payload: { actions: [definition] } });
  for (const status of ['prepared', 'initiated', 'unknown']) await service.durable(operation.taskId, 'action', {
    commandId: 'navigation-command', actionId: definition.actionId, accountId: 'account', resourceId: 'source-resource',
    expectedIdentity: { accountId: 'account', resourceId: 'source-resource' }, kind: recordKind, effect: requestedEffect, before: 'source-view', proposed: original.value, status
  });
  await service.durable(operation.taskId, 'command-result', { commandId: 'navigation-command', status: 'unknown' }); tasks.get(operation.taskId).commandSlot = 2;
  await service.command(operation.id, { commandId: 'destination-readback', kind: 'reconcile', payload: { actionIds: [definition.actionId], verify: [original.expected] } });
  const result = { matched: true, identity: { accountId: 'account', resourceId: 'destination-resource' }, url: 'http://localhost:5555/site', verification: [original.expected] };
  const reconcile = (override = {}) => service.durable(operation.taskId, 'reconciliation', { commandId: 'destination-readback', actionIds: [definition.actionId], result: { ...result, ...override } });
  return { ...setupResult, operation, reconcile };
}

test('original effect-free HTTP navigation reconciles its exact authorized destination while preserving source identity', async (t) => {
  const target = 'http://localhost:5555/site';
  const { service, operation, reconcile } = await navigationReadbackFixture(t, { type: 'navigate', effect: false, value: target, expected: { url: target } });
  await assert.rejects(reconcile({ url: 'http://localhost:5555/wrong-page' }), { code: 'RECONCILIATION_DESTINATION_MISMATCH' });
  await assert.rejects(reconcile({ identity: { accountId: 'foreign-account', resourceId: 'destination-resource' } }), { code: 'ACCOUNT_MISMATCH' });
  await assert.rejects(reconcile({ identity: { accountId: 'account', resourceId: 'unauthorized-destination' } }), { code: 'RESOURCE_NOT_AUTHORIZED' });
  await assert.rejects(reconcile({ verification: [{ target: { selector: '#unrelated' }, text: 'anything' }] }), { code: 'RECONCILIATION_EXPECTATION_MISMATCH' });
  assert.equal((await service.get(operation.id)).actions[0].status, 'unknown');
  await reconcile();
  const action = (await service.get(operation.id)).actions[0];
  assert.equal(action.status, 'confirmed'); assert.equal(action.accountId, 'account'); assert.equal(action.resourceId, 'source-resource'); assert.equal(action.before, 'source-view'); assert.equal(action.proposed, target);
  assert.deepEqual(action.expectedIdentity, { accountId: 'account', resourceId: 'source-resource' });
  assert.equal(action.destinationReadback.accountId, 'account'); assert.equal(action.destinationReadback.resourceId, 'destination-resource'); assert.equal(action.destinationReadback.url, target); assert.ok(action.destinationReadback.verifiedAt);
});

test('navigation destination exception cannot be borrowed by effects, non-navigation preparation, malformed or mismatched persisted declarations', async (t) => {
  const target = 'http://localhost:5555/site';
  const variants = [
    { original: { type: 'fill', kind: 'site.prepare', effect: false, value: target, expected: { url: target } } },
    { original: { type: 'click', kind: 'navigate', effect: false, value: target, expected: { url: target } } },
    { original: { type: 'navigate', kind: 'site.prepare', effect: false, value: target, expected: { url: target } }, recordKind: 'navigate' },
    { original: { type: 'navigate', effect: true, value: target, expected: { url: target } }, requestedEffect: false },
    { original: { type: 'navigate', effect: false, value: target, expected: { url: 'http://localhost:5555/different' } } },
    { original: { type: 'navigate', effect: false, value: 'file:///unapproved', expected: { url: 'file:///unapproved' } } },
    { original: { type: 'navigate', effect: false, value: target, expected: { url: target } }, recordKind: 'site.prepare' }
  ];
  for (const { original, ...options } of variants) {
    const { service, operation, reconcile } = await navigationReadbackFixture(t, original, options);
    await assert.rejects(reconcile(), { code: 'RECONCILIATION_RESOURCE_MISMATCH' });
    const action = (await service.get(operation.id)).actions[0]; assert.equal(action.status, 'unknown'); assert.equal(action.resourceId, 'source-resource'); assert.equal(action.destinationReadback, undefined);
  }
});
