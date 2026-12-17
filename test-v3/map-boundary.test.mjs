import test from 'node:test';
import assert from 'node:assert/strict';
import { candidatesFor } from '../src/lib/map-plan.mjs';
import { runMapPlan } from '../src/lib/map-runner.mjs';
import { completeSearch, verifiedRead } from '../src/lib/map-evidence.mjs';
import { fingerprint } from '../src/lib/operations-contracts.mjs';
import { createMapService } from '../src/runtime/map-service.mjs';
import { isolatedStructure } from '../src/runtime/map-observer.mjs';

const step = { type: 'read', target: 'Stock' };
const row = { ref: 'r1', label: 'Stock', role: 'heading', match: 'exact' };
const group = { candidates: [row], recommended: row.ref, count: 1 };
const origin = 'https://example.org';
const initial = { operationId: 'op', taskId: 'task', commandId: 'entry', url: origin + '/catalog',
  pageId: 'p', pageVersion: '1:doc:1', identityStatus: { scope: 'profile' }, status: 'confirmed', result: {} };
const authorization = { scope: 'profile', origins: [origin], version: 1, expiresAt: null };

test('recommendations cannot suppress missing candidates, unsafe peers or privacy flags', () => {
  assert.equal(candidatesFor(step, group).row, row);
  assert.equal(candidatesFor(step, { ...group, count: 2 }).reason, 'INCOMPLETE_PROBE');
  const peer = { ...row, ref: 'r2', disabled: true };
  assert.equal(candidatesFor(step, { ...group, count: 2, candidates: [row, peer] }).reason, 'TARGET_UNCERTAIN');
  for (const flags of [{ dataPrivate: true }, { 'data-private': '' }, { control: { kind: 'hidden' } }]) {
    assert.equal(candidatesFor(step, { ...group, candidates: [{ ...row, ...flags }] }).reason, 'CONTROL_BLOCKED');
  }
  const scene = { matches: [group], blockers: [], partialSearch: false, search: { from: 0, total: -1, to: -1 } };
  assert.equal(completeSearch(scene), false);
});

test('reading another same-origin path cannot verify a plan or teach a route', async () => {
  const readProof = { actionId: 'a', outcome: 'verified', pageId: 'p', pageVersion: initial.pageVersion, origin };
  assert.ok(verifiedRead({ ...initial, readProof }, 'a'));
  readProof.urlHash = fingerprint(origin + '/other');
  assert.equal(verifiedRead({ ...initial, readProof }, 'a'), false);
  const { pageId, pageVersion, url } = initial;
  const observation = { pageId, pageVersion, url, matches: [{ ...group, queryIndex: 0 }], items: [row],
    search: { from: 0, total: 1, to: 1 }, blockers: [], partialSearch: false, stability: { state: 'stable' } };
  const result = await runMapPlan({ plan: { steps: [step] },
    initial: { ...initial, commandId: 'open-page', result: { observation } },
    send: async () => ({ ...initial, commandId: 'read', readProof,
      result: { observation, actions: [{ actionId: 'a', text: 'Stock' }] } }) });
  assert.equal(result.reason, 'READ_UNVERIFIED');
  assert.equal(result.steps.length, 0);
});

function harness(overrideAuth = {}, reply = initial) {
  const operation = { id: 'op', currentStep: 'entry', taskId: 'task', status: 'running', mapManaged: true,
    authorization: { ...authorization, ...overrideAuth } };
  const service = { store: { project: fn => fn({ operations: [operation], commands: [initial] }) },
    waitCommand: () => reply };
  const map = createMapService({ current: () => initial }, () => 1000);
  const execute = () => map.execute(service, 'op', { action: 'execute', after: 'entry', plan: { steps: [step] } });
  return { service, execute };
}

test('map cannot start from a foreign receipt or an inactive authorization', async () => {
  for (const auth of [{ scope: 'identity' }, { expiresAt: new Date(900).toISOString() }, { expiresAt: 'invalid' },
    { revokedAt: 'revoked' }, { origins: [origin, 'https://example.net'] }]) {
    await assert.rejects(harness(auth).execute(), { code: 'MAP_HEAD_CHANGED' });
  }
  for (const key of ['operationId', 'taskId', 'commandId']) {
    await assert.rejects(harness({}, { ...initial, [key]: 'foreign' }).execute(), { code: 'MAP_HEAD_CHANGED' });
  }
});

test('a mismatched dispatch must not advance the plan or wait for someone else’s receipt', async () => {
  const { service, execute } = harness();
  let waits = 0;
  service.mapCommand = () => ({ commandId: 'foreign' });
  service.commandReply = () => waits++;
  const result = await execute();
  assert.equal(result.reason, 'MAP_HEAD_CHANGED');
  assert.equal(result.after, 'entry');
  assert.equal(waits, 0);
});

test('a malformed scope cannot widen isolated diagnostics to the entire document', async () => {
  let attached = 0;
  const page = { context: () => { attached++; } };
  for (const scope of [false, 0, '', '  ']) {
    assert.equal((await isolatedStructure(page, scope, () => true)).status, 'unavailable');
  }
  assert.equal(attached, 0);
});
