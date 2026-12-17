import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { directReceipt } from '../src/lib/direct-command.mjs';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { removeTestTree } from './test-fs.mjs';

test('live archival preserves receipts, exact Worker binding and no-replay after an unknown action', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-archive-service-'));
  const tasks = new Map(), deliveries = [];
  const taskService = {
    async createOperation({ input }) {
      const task = { id: 'task-' + tasks.size, state: 'running', input, commandSlot: 1 };
      tasks.set(task.id, task);
      return task;
    },
    async get(id, { internal } = {}) {
      const { commandSlot, ...task } = tasks.get(id);
      return internal ? { ...task, commandSlot } : task;
    },
    async sendOperation(id, command, slot) {
      const task = tasks.get(id);
      assert.equal(slot, task.commandSlot);
      task.commandSlot = null;
      deliveries.push({ id, command });
    },
    setOperationSignalHandler() {},
    setOperationDurableHandler() {}
  };
  const profileStore = { get: async id => ({ id, modePolicy: 'auto' }) };
  const service = await createOperationsService({ stateDir, taskService, profileStore, tickMs: 60_000,
    storeOptions: { maxRecords: 16 } });
  t.after(async () => { await service.close(); await removeTestTree(stateDir); });
  const origin = 'http://127.0.0.1:5555';
  const open = profileId => service.start({ profileId, direct: true, mode: 'operations', initialUrl: origin,
    authorization: { origins: [origin], allowedActions: ['click'] } });
  const op = await open('chrome-exact');
  const spare = await open('other-exact');
  const browse = (i, actionId = 'click-' + i) => ({ commandId: 'step-' + i, kind: 'browse',
    payload: { actions: [{ actionId, type: 'click', target: { selector: '#apply' } }] } });
  async function confirm(command, operation = op) {
    assert.equal((await service.command(operation.id, command)).status, 'pending');
    const sent = deliveries.at(-1);
    assert.equal(sent.id, operation.taskId);
    const local = { commandId: command.commandId, operationId: operation.id, kind: 'click',
      actionId: sent.command.payload.actions[0].actionId, effect: false, status: 'confirmed',
      authorizationVersion: 1, accountId: operation.authorization.accountId, origin,
      pageId: 'page-' + operation.taskId, pageVersion: 'doc:1:1' };
    await service.durable(operation.taskId, 'command-result', { commandId: command.commandId,
      status: 'confirmed', result: { text: command.commandId }, localActions: [local] });
    tasks.get(operation.taskId).commandSlot = deliveries.length + 1;
  }

  const first = browse(0);
  await confirm(first);
  const original = (await service.get(op.id, { commandId: first.commandId })).command.reply;
  for (let i = 1; i < 13; i++) await confirm(browse(i));
  const hot = await service.store.read();
  assert.ok(hot.archive?.length > 0, 'must actually cross the archival threshold');
  assert.ok(!hot.commands.some(c => c.operationId === op.id && c.commandId === first.commandId));
  assert.ok(!hot.actions.some(a => a.operationId === op.id && a.actionId === 'click-0'));
  assert.deepEqual((await service.get(op.id, { commandId: first.commandId })).command.reply, original);
  assert.deepEqual((await service.waitCommand(op.id, first.commandId, 0)).result, original.result);
  const before = deliveries.length;
  assert.deepEqual((await service.command(op.id, first)).reply, original);
  const changed = browse(0);
  changed.payload.actions[0].target.selector = '#other';
  await assert.rejects(service.command(op.id, changed), { code: 'COMMAND_ID_CONFLICT' });
  await assert.rejects(service.command(op.id, browse('fresh-id', 'click-0')), { code: 'ACTION_ALREADY_INITIATED' });
  assert.equal(deliveries.length, before, 'inspecting, resending or changing archived evidence must never dispatch');
  await confirm(first, spare);
  assert.equal((await service.get(spare.id)).browserSelection.profileId, 'other-exact');

  const lost = browse('lost');
  await service.command(op.id, lost);
  await service.durable(op.taskId, 'command-result', { commandId: lost.commandId, status: 'unknown' });
  tasks.get(op.taskId).commandSlot = deliveries.length + 1;
  for (let i = 13; i < 25; i++) await confirm(browse(i));
  const [handoff] = (await service.handoff(op.id)).sessions;
  assert.equal(handoff.profileId, 'chrome-exact');
  assert.equal(handoff.lastConfirmedCommandId, 'step-24');
  assert.equal(handoff.checkpoint.commandId, lost.commandId);
  const after = deliveries.length;
  assert.equal((await service.command(op.id, lost)).status, 'unknown');
  const receipt = directReceipt(await service.waitCommand(op.id, lost.commandId, 0), 'compact', op.id);
  assert.equal(receipt.state, 'uncertain');
  assert.equal(receipt.doNotReplay, true);
  assert.equal(deliveries.length, after);

  const effect = { commandId: 'effect-uncertain', kind: 'batch', payload: { actions: [
    { actionId: 'effect-click', type: 'click', target: { selector: '#submit' } }
  ] } };
  await service.command(op.id, effect);
  const identity = { operationId: op.id, commandId: effect.commandId, actionId: 'effect-click', kind: 'click',
    accountId: op.authorization.accountId, resourceId: origin + '/', origin, authorizationVersion: 1 };
  for (const status of ['prepared', 'initiated', 'unknown'])
    await service.durable(op.taskId, 'action', { ...identity, status });
  await service.durable(op.taskId, 'command-result', { commandId: effect.commandId, status: 'unknown' });
  tasks.get(op.taskId).commandSlot = deliveries.length + 1;
  const archiveBefore = (await service.store.read()).archive.length;
  for (let i = 1; i < 12; i++) await confirm(browse(i), spare);
  const post = await service.store.read();
  assert.ok(post.archive.length > archiveBefore, 'another Profile must keep archiving while an effect is unresolved');
  assert.ok(post.actions.some(a => a.operationId === op.id && a.actionId === 'effect-click' && a.status === 'unknown'));
  const [blocked] = (await service.handoff(op.id)).sessions;
  assert.equal(blocked.lastConfirmedCommandId, 'step-24');
  assert.deepEqual(blocked.checkpoint, { commandId: effect.commandId, next: 'reconcile' });
  const sealed = deliveries.length;
  assert.equal((await service.command(op.id, effect)).status, 'unknown');
  await assert.rejects(service.command(op.id, { ...effect, commandId: 'effect-replay' }),
    { code: 'RECONCILIATION_REQUIRED' });
  assert.equal(deliveries.length, sealed);
});
