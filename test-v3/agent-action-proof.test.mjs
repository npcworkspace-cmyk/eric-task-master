import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentActionProof } from '../src/runtime/agent-action-proof.mjs';

const target = { selector: '#row-a button' };
const action = { type: 'click', target, expected: { selector: '#result', text: 'record a' } };
const guards = [{ selector: '#row-a', attribute: 'data-record', equals: 'a' }];
const context = { pageId: 'main', pageVersion: '0:doc:0', url: 'https://example.org/tasks',
  accountId: 'account', resourceId: 'record-a', authorizationVersion: 1 };
const pinned = { ref: 'r13' };
const create = (proofs, input = {}) => proofs.prepare({
  action, guards, context, pin: async () => pinned, verify: async () => true, refresh: async () => context, ...input
});
const commit = (proofs, preflightId, input = {}) => proofs.consume({
  action: { ...action, actionId: 'actual', preflightId, effect: true }, context, verify: async () => true, ...input
});

test('rehearsal pins the exact reviewed element across ordinary DOM changes and can be consumed only once', async () => {
  const proofs = createAgentActionProof();
  const rehearsal = await create(proofs);
  assert.equal(rehearsal.dispatched, false);
  const entry = await commit(proofs, rehearsal.preflightId, { context: { ...context, pageVersion: '2:doc:900' } });
  assert.equal(entry.target, pinned);
  assert.deepEqual(entry.guards, guards);
  await assert.rejects(commit(proofs, rehearsal.preflightId), { code: 'PREFLIGHT_EXPIRED' });
});

test('changed record, action, guard, or expiration rejects without falling back to an unpinned target', async () => {
  let now = 100;
  const proofs = createAgentActionProof({ now: () => now });
  const first = await create(proofs);
  await assert.rejects(commit(proofs, first.preflightId, { context: { ...context, resourceId: 'record-b' } }), { code: 'PREFLIGHT_STALE' });
  const second = await create(proofs);
  await assert.rejects(commit(proofs, second.preflightId, { action: { ...action, preflightId: second.preflightId,
    expected: { ...action.expected, text: 'record b' } } }), { code: 'PREFLIGHT_ACTION_CHANGED' });
  const third = await create(proofs);
  await assert.rejects(commit(proofs, third.preflightId, { verify: async () => false }), { code: 'PREFLIGHT_GUARD_CHANGED' });
  const fourth = await create(proofs);
  now += 31_000;
  await assert.rejects(commit(proofs, fourth.preflightId), { code: 'PREFLIGHT_EXPIRED' });
});

test('a preflight cannot expire inside an asynchronous guard or before final dispatch',async()=>{
  let time=0;
  const proofs=createAgentActionProof({now:()=>time});
  const first=await create(proofs);
  await assert.rejects(commit(proofs,first.preflightId,{verify:async()=>{time=30000;return true;}}),{code:'PREFLIGHT_EXPIRED'});
  const next=await create(proofs);
  const entry=await commit(proofs,next.preflightId);
  time+=30000;
  assert.throws(()=>entry.recheck(context),{code:'PREFLIGHT_EXPIRED'});
});

test('a verified existing result never arms a repeat effect', async () => {
  const proofs = createAgentActionProof();
  const result = await create(proofs, { checkExpected: async () => true, pin: () => assert.fail('already satisfied') });
  assert.equal(result.outcome, 'already-satisfied');
  assert.equal(result.preflightId, null);
  assert.equal(result.dispatched, false);
});
