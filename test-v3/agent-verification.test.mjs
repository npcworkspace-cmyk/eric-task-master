import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentVerification } from '../src/runtime/agent-verification.mjs';

const page = { pageId: 'tab-a', pageVersion: '0:original-document:1', url: 'https://fixture.test/account?code=not-for-logs' };
const afterDomUpdate = { ...page, pageVersion: '0:original-document:8' };
const predicate = {
  challenge: { role: 'dialog', name: 'Synthetic verification prompt' },
  expected: { role: 'heading', name: 'Synthetic verified view' }
};
const ready = { challengeGone: true, expectedPresent: true };
const challenge = { challengeGone: false, expectedPresent: true };
const handback = (gate, requestId, sample = ready, observed = afterDomUpdate) => gate.handback({
  requestId, snapshot: async () => observed, check: async () => sample
});

test('explicit verified handback wakes waiters with a fresh page receipt but no query or labels', async (t) => {
  const gate = createAgentVerification();
  t.after(() => gate.close());
  const request = gate.request(page, { predicate });
  assert.equal(request.state, 'waiting');
  assert.equal(request.locked, true);
  assert.equal(request.ready, false);
  assert.equal(request.predicateArmed, true);
  assert.equal(gate.request(afterDomUpdate, { predicate }).requestId, request.requestId);
  const waiting = gate.wait({ after: request.revision, timeoutMs: 2000 });
  const complete = await handback(gate, request.requestId);
  assert.equal(complete.state, 'ready');
  assert.equal(complete.locked, false);
  assert.deepEqual(await waiting, complete);
  assert.equal(complete.receipt.requestId, request.requestId);
  assert.equal(complete.receipt.origin, 'https://fixture.test');
  assert.equal(complete.receipt.pageVersion, afterDomUpdate.pageVersion);
  assert.equal(complete.receipt.requiresObservation, true);
  assert.equal(complete.receipt.method, 'verified-handback');
  assert.doesNotMatch(JSON.stringify(complete), /Synthetic|code=|not-for-logs/u);
  complete.receipt.pageId = 'tampered';
  assert.equal(gate.status().receipt.pageId, page.pageId);
});

test('a different tab, document generation, or origin cannot take over a verification request', async (t) => {
  const gate = createAgentVerification();
  t.after(() => gate.close());
  const request = gate.request(page, { predicate });
  let inspected = 0;
  for (const changed of [
    { ...page, pageId: 'tab-b' },
    { ...page, pageVersion: '0:other-document:1' },
    { ...page, url: 'https://other.test/account' },
    { ...page, url: 'http://fixture.test/account' },
    { ...page, url: 'https://fixture.test:8443/account' }
  ]) {
    await assert.rejects(gate.handback({
      requestId: request.requestId, snapshot: async () => changed,
      check: async () => { inspected += 1; return ready; }
    }), { code: 'VERIFICATION_CONTEXT_CHANGED' });
    assert.equal(gate.status().locked, true);
  }
  assert.equal(inspected, 0);
  let snapshots = 0;
  await assert.rejects(gate.handback({
    requestId: request.requestId,
    snapshot: async () => ++snapshots === 1 ? page : { ...page, pageVersion: '1:redirect:0' },
    check: async () => ready
  }), { code: 'VERIFICATION_CONTEXT_CHANGED' });
  assert.equal(gate.status().receipt, null);
  assert.throws(() => gate.request({ ...page, pageId: 'tab-b' }, { predicate }), { code: 'VERIFICATION_ALREADY_PENDING' });
});

test('challenge visible, missing expected control, or an inconclusive/error result never hand back', async (t) => {
  const gate = createAgentVerification();
  t.after(() => gate.close());
  const request = gate.request(page, { predicate });
  await assert.rejects(handback(gate, request.requestId, challenge), { code: 'VERIFICATION_NOT_CLEARED' });
  await assert.rejects(handback(gate, request.requestId, { challengeGone: true, expectedPresent: false }), { code: 'VERIFICATION_NOT_CLEARED' });
  await assert.rejects(handback(gate, request.requestId, { challengeGone: true }), { code: 'VERIFICATION_CHECK_UNAVAILABLE' });
  await assert.rejects(gate.handback({
    requestId: request.requestId, snapshot: async () => page,
    check: async () => { throw new Error('fixture read unavailable'); }
  }), { code: 'VERIFICATION_CHECK_UNAVAILABLE' });
  assert.equal(gate.status().state, 'waiting');
  assert.equal(gate.status().locked, true);
  assert.equal(gate.status().receipt, null);
});

test('observation is opt-in, must witness the challenge, then needs two consecutive positive samples', async (t) => {
  let now = 500;
  const gate = createAgentVerification({ now: () => now });
  t.after(() => gate.close());
  const request = gate.request(page, { predicate });
  const probe = (sample) => gate.probe({ requestId: request.requestId, snapshot: async () => page, check: async () => sample });
  assert.equal((await probe(ready)).locked, true);
  assert.equal((await probe(ready)).locked, true, 'a selector which never observed the challenge cannot auto-handback');
  assert.equal((await probe(challenge)).locked, true);
  assert.equal((await probe(ready)).locked, true);
  assert.equal((await probe({ challengeGone: true, expectedPresent: false })).locked, true);
  assert.equal((await probe(ready)).locked, true);
  now += 1000;
  assert.equal((await probe(ready)).locked, true, 'rapid duplicate probes do not prove stability');
  now += 500;
  const complete = await probe(ready);
  assert.equal(complete.locked, false);
  assert.equal(complete.receipt.method, 'verified-observation');
});

test('aging and bounded wait do not unlock; a late automatic sample cannot replace verified handback', async (t) => {
  let now = 100;
  const gate = createAgentVerification({ now: () => now, timeoutMs: 50 });
  t.after(() => gate.close());
  const request = gate.request(page, { predicate });
  assert.equal((await gate.wait({ after: request.revision, timeoutMs: 3 })).state, 'waiting');
  const probe = (sample) => gate.probe({ requestId: request.requestId, snapshot: async () => page, check: async () => sample });
  await probe(challenge);
  await probe(ready);
  const waiting = gate.wait({ after: request.revision, timeoutMs: 1000 });
  const late = await gate.probe({
    requestId: request.requestId, snapshot: async () => page,
    check: async () => { now = 151; return ready; }
  });
  assert.equal(late.state, 'timed-out');
  assert.equal(late.locked, true);
  assert.equal((await waiting).revision, request.revision + 1);
  assert.equal(gate.request(page, { predicate }).deadlineAt, request.deadlineAt);
  assert.equal((await probe(ready)).receipt, null);
  const complete = await handback(gate, request.requestId);
  assert.equal(complete.receipt.timedOut, true);
  assert.equal(complete.locked, false);
});

test('without a predicate only a trusted human confirmation works; a hanging read stays locked', async (t) => {
  const gate = createAgentVerification({ checkTimeoutMs: 15 });
  t.after(() => gate.close());
  const request = gate.request(page);
  const attempted = { requestId: request.requestId, snapshot: async () => page };
  assert.equal((await gate.probe(attempted)).state, 'waiting');
  await assert.rejects(gate.handback(attempted), { code: 'VERIFICATION_HUMAN_CONFIRMATION_REQUIRED' });
  await assert.rejects(gate.handback({
    ...attempted, snapshot: () => new Promise(() => {}), manualConfirmed: true
  }), { code: 'VERIFICATION_CHECK_TIMEOUT' });
  assert.equal(gate.status().locked, true);
  assert.equal((await gate.handback({ ...attempted, manualConfirmed: true })).receipt.method, 'human-confirmed');
  assert.throws(() => gate.request(page, { predicate: { ...predicate, code: 'synthetic' } }), { code: 'INVALID_VERIFICATION_PREDICATE' });
  assert.throws(() => gate.request({ ...page, url: 'data:text/html,blank' }), { code: 'VERIFICATION_DOCUMENT_REQUIRED' });
});

test('closing verification cancels even a non-cooperative pending read', { timeout:2000 },async()=>{
  const gate=createAgentVerification();
  const {requestId}=gate.request(page,{predicate});
  const started=Promise.withResolvers();
  const current=gate.probe({requestId,snapshot:async()=>page,check:async()=>{
    started.resolve();
    return new Promise(()=>{});
  }});
  await started.promise;
  gate.close();
  await assert.rejects(current,{code:'VERIFICATION_CLOSED'});
  assert.equal(gate.status().ready,false);
});

test('wait cancellation or closing the session cannot produce a handback', async () => {
  const gate = createAgentVerification();
  const request = gate.request(page, { predicate });
  const controller = new AbortController();
  const cancelled = gate.wait({ after: request.revision, signal: controller.signal, timeoutMs: 2000 });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const closed = gate.wait({ after: request.revision, timeoutMs: 2000 });
  gate.close();
  assert.equal((await closed).state, 'closed');
  assert.equal(gate.status().receipt, null);
  await assert.rejects(handback(gate, request.requestId), { code: 'VERIFICATION_CLOSED' });
});

test('window handback needs the human, positive proof, stable same-tab origin and confirmed hiding', async (t) => {
  const gate = createAgentVerification({ windowHandoff: true });
  t.after(() => gate.close());
  const { requestId } = gate.request(page);
  let current = { ...page, pageVersion: '0:replacement-document:1' };
  const request = { requestId, snapshot: async () => current, expectedControl: predicate.expected,
    check: async () => ready, beforeRelease: async () => {} };
  assert.equal((await gate.probe(request)).locked, true);
  await assert.rejects(gate.handback(request), { code: 'VERIFICATION_HUMAN_CONFIRMATION_REQUIRED' });
  request.manualConfirmed = true;
  await assert.rejects(gate.handback({ ...request, expectedControl: undefined }), { code: 'INVALID_VERIFICATION_PREDICATE' });
  await assert.rejects(gate.handback({ ...request, check: async () => challenge }), { code: 'VERIFICATION_NOT_CLEARED' });
  for (const changed of [{ pageId: 'foreign' }, { url: 'https://other.test/' }]) {
    await assert.rejects(gate.handback({ ...request, snapshot: async () => ({ ...current, ...changed }) }),
      { code: 'VERIFICATION_CONTEXT_CHANGED' });
  }
  await assert.rejects(gate.handback({ ...request, beforeRelease: async () => {
    throw Object.assign(new Error('fixture'), { code: 'VERIFICATION_WINDOW_NOT_HIDDEN' });
  } }), { code: 'VERIFICATION_WINDOW_NOT_HIDDEN' });
  await assert.rejects(gate.handback({ ...request, beforeRelease: async () => {
    current = { ...current, pageVersion: '0:another-document:1' };
  } }), { code: 'VERIFICATION_CONTEXT_CHANGED' });
  assert.equal(gate.status().locked, true);
  const receipt = await gate.handback(request);
  assert.equal(receipt.ready, true);
  assert.equal(receipt.receipt.pageVersion, current.pageVersion);
});
