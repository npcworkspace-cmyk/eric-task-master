import assert from 'node:assert/strict';
import test from 'node:test';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

const ids = { operationId: 'op_123', taskId: 'task_123', commandId: 'step:4', pageId: 'page', pageVersion: 'page:doc:2' };
const message = 'locator.click: Timeout 6000ms exceeded.\nCall log: token=hidden-value\n' +
  '  - waiting for element to be visible, enabled and stable\n'.repeat(250);

test('oversized click diagnostics preserve the actual stop, recovery, and a fresh scene without replay', () => {
  const details = { actionId: 'click-1', actionType: 'click', cause: 'ACTION_FAILED', phase: 'native-action',
    message, dispatched: true, next: 'inspect-current-scene' };
  const reply = { ...ids, status: 'stopped', operationStatus: 'running', reason: 'ACTION_FAILED', needsDecision: true,
    result: { code: 'ACTION_FAILED', message, details, progress: { attempts: 2, next: 'change-target' } },
    observation: { pageId: ids.pageId, pageVersion: ids.pageVersion, items: [{ ref: 'r1', role: 'button', name: 'Retry' }], total: 1 } };
  const compact = compactOperationsReply(reply);
  for (const [key, value] of Object.entries(ids)) assert.equal(compact[key], value);
  assert.equal(compact.status, 'stopped');
  assert.equal(compact.needsDecision, true);
  assert.equal(compact.reason, 'ACTION_FAILED');
  assert.equal(compact.result.code, 'ACTION_FAILED');
  assert.match(compact.result.message, /Timeout 6000ms/);
  assert.equal(compact.result.messageTruncated, true);
  const { message: originalMessage, ...metadata } = details;
  assert.deepEqual(compact.result.details, { ...metadata, messageTruncated: true });
  assert.deepEqual(compact.result.progress, reply.result.progress);
  assert.equal(compact.observation.items[0].ref, 'r1');
  assert.equal(compact.fullReceiptRequired, true);
  assert.equal(compact.fullReceipt.command, 'ops get op_123 --command step:4 --detail full');
  assert.equal(compact.fullReceipt.path, '/v1/operations/op_123?commandId=step%3A4&detail=full');
  assert.doesNotMatch(JSON.stringify(compact), /hidden-value/);
  assert.ok(JSON.stringify(compact).length <= 4000);
  assert.equal(originalMessage, message);
});

test('an unknown effect stays locked and all warnings and identities survive a nested command read', () => {
  const unresolvedActions = [{ commandId: ids.commandId, actionId: 'write', status: 'unknown', accountId: 'A', resourceId: 'B' }];
  const reply = { commandId: ids.commandId, status: 'unknown', reason: 'WRITE_RESULT_UNKNOWN', needsDecision: true,
    result: { code: 'WRITE_RESULT_UNKNOWN', message: 'Inspect before another effect',
      details: { message, cause: 'ACTION_FAILED', pendingActionIds: ['write'], next: 'inspect' } } };
  const wrapper = { id: ids.operationId, status: 'paused', pending: ids.commandId, manualLock: true, pauseReason: 'human',
    warnings: ['check session'], unresolvedActions, command: { commandId: ids.commandId, status: 'unknown', reply } };
  const compact = compactOperationsReply(wrapper);
  const { message: prefix, messageTruncated } = compact.command.reply.result.details;
  assert.match(prefix, /Timeout/);
  assert.equal(messageTruncated, true);
  const { fullReceipt, fullReceiptRequired, ...body } = compact;
  const expected = structuredClone(wrapper);
  Object.assign(expected.command.reply.result.details, { message: prefix, messageTruncated: true });
  assert.deepEqual(body, expected);
  assert.equal(fullReceiptRequired, true);
  assert.equal(fullReceipt.method, 'GET');
});

test('a long read is only a redacted preview, distinct from both learned evidence and independent outcome checks', () => {
  const text = 'password=hidden-value ' + '入口\t\n'.repeat(6000);
  const outcome = { id: 'panel', verified: true, checks: [{ text: 'Opened', matched: true }] };
  const reply = { ...ids, status: 'confirmed', operationStatus: 'running', needsDecision: false,
    readProof: { actionId: 'read', pageId: ids.pageId, pageVersion: ids.pageVersion, outcome: 'verified' },
    result: { actions: [{ actionId: 'read', text }, { actionId: 'short', text: 'exact' }], outcome,
      verification: { matched: true, businessResultVerified: false } } };
  const compact = compactOperationsReply(reply);
  assert.equal(compact.status, 'confirmed');
  assert.equal(compact.readProof, undefined);
  assert.deepEqual(compact.result.outcome, outcome);
  assert.deepEqual(compact.result.verification, reply.result.verification);
  const [read, short] = compact.result.actions;
  assert.equal(read.text, undefined);
  assert.equal(read.textTruncated, true);
  assert.match(read.textPreview, /^password=\[REDACTED\] 入口/);
  assert.equal(read.textLength, text.replace('hidden-value', '[REDACTED]').length);
  assert.deepEqual(short, reply.result.actions[1]);
  assert.equal(compact.fullReceiptRequired, true);
  assert.ok(JSON.stringify(compact).length <= 4000);
  assert.equal(reply.result.actions[0].text, text);
  assert.equal(reply.readProof.outcome, 'verified');
});

test('encoded budgets are hard; a normal read and the insufficient safety fallback are unchanged', () => {
  const reply = { ...ids, status: 'confirmed', result: { actions: [{ actionId: 'read', text: 'A'.repeat(520) }] } };
  assert.deepEqual(compactOperationsReply(reply), reply);
  const large = { ...reply, result: { actions: [{ actionId: 'read', text: '\u0001'.repeat(8000) }] } };
  const compact = compactOperationsReply(large, { maxChars: 1024 });
  assert.ok(JSON.stringify(compact).length <= 1024);
  assert.ok(compact.result.actions[0].textTruncated);
  for (const unsafe of [{ warnings: ['keep'.repeat(1000)] }, { operationId: undefined }]) {
    assert.throws(() => compactOperationsReply({ ...large, ...unsafe }, { maxChars: 512 }), error =>
      error.code === 'CONTEXT_INSUFFICIENT' && error.compactReceipt.commandId === ids.commandId &&
      error.compactReceipt.reason === 'OUTPUT_CONTEXT_INSUFFICIENT' && error.compactReceipt.fullReceiptRequired);
  }
});

test('a read that just fits alone cannot crowd out the first control and the independent outcome', () => {
  const action = { actionId: 'read', text: 'x'.repeat(3550) };
  const outcome = { id: 'visible', verified: true };
  const reply = { ...ids, status: 'confirmed', result: { actions: [action], outcome } };
  assert.equal(compactOperationsReply(reply).result.actions[0].text, action.text);
  reply.result.observation = { pageId: ids.pageId, pageVersion: ids.pageVersion,
    items: [{ ref: 'r1', role: 'button', name: 'Open'.repeat(120) }], total: 1 };
  const compact = compactOperationsReply(reply);
  assert.ok(compact.result.actions[0].textTruncated);
  assert.equal(compact.result.observation.items[0].ref, 'r1');
  assert.deepEqual(compact.result.outcome, outcome);
  assert.ok(JSON.stringify(compact).length <= 4000);
});
