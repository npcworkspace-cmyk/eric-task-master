import assert from 'node:assert/strict';
import test from 'node:test';
import { createMapLessons } from '../src/lib/site-operation-lessons.mjs';
import { createSiteOperationMap } from '../src/lib/site-operation-map.mjs';
import { normalizeOperationsCommand } from '../src/lib/operations-actions.mjs';

const digest = i => i.toString(16).padStart(64, '0');
const sample = { source: digest(1), target: digest(2), outcome: digest(3),
  technique: 'read-exact-name', session: digest(4), elapsedMs: 12 };

test('a stalled Site Skill write never stalls or rewinds a published command head', { timeout: 3000 }, async () => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const state = { schemaVersion: 1, rules: [] };
  const mapLessons = createMapLessons({
    read: async () => state,
    async update(change) { started.resolve(); await gate.promise; change(state); }
  }, Date.now);
  await mapLessons.load();
  const graph = createSiteOperationMap({ siteSkills: { mapLessons } });
  function receipt(operationId, commandId, read) {
    const origin = 'https://public.example.org';
    const page = { pageId: 'tab', pageVersion: '0:doc:1', url: origin + '/exhibit' };
    const target = { role: 'heading', name: 'Exhibit' };
    const scene = { ...page, items: [{ ...target, ref: 'r1' }] };
    const command = normalizeOperationsCommand({ commandId, operationId, authorizationVersion: 1,
      kind: read ? 'browse' : 'observe', payload: read ? { actions: [{ type: 'read', target }] } : {} });
    const reply = { ...page, commandId, status: 'confirmed', identityStatus: { scope: 'profile' }, result: scene };
    if (read) {
      const { actionId } = command.payload.actions[0];
      reply.readProof = { ...page, origin, actionId, outcome: 'verified' };
      reply.result = { observation: scene, actions: [{ actionId, text: target.name }] };
    }
    return { profileId: 'private', operationId, command, reply, scope: 'private', autoLearn: true, goal: 'read' };
  }
  try {
    const verified = await graph.record(receipt('A', 'first', true));
    assert.equal(verified.evidence, 'verified-read');
    assert.equal(verified.lesson.status, 'queued');
    await started.promise;
    await graph.record(receipt('B', 'second', true));
    graph.forget('B');
    const next = await graph.record(receipt('A', 'next', false));
    assert.equal(next.hint, undefined);
    gate.resolve();
    await mapLessons.flush();
    assert.deepEqual(graph.current('A'), next);
    assert.equal(graph.current('B'), undefined);
    const fresh = await graph.record(receipt('C', 'third', false));
    assert.equal(fresh.hint.observations, 2);
    assert.equal(fresh.hint.verified, false);
    assert.equal(fresh.hint.requiresVerification, true);
    assert.doesNotMatch(JSON.stringify(state), /Exhibit|example\.org|private/iu);
  } finally { gate.resolve(); }
});

test('one pending snapshot coalesces bursts, preserves order and never replaces unrelated Site Skills', { timeout: 3000 }, async () => {
  let at = Date.now(), reads = 0, writes = 0;
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const state = { schemaVersion: 1, rules: [] };
  const lessons = createMapLessons({
    read: async () => { reads++; return state; },
    async update(change) { writes++; started.resolve(); await gate.promise; change(state); }
  }, () => at);
  await lessons.load();
  await lessons.remember(sample);
  await started.promise;
  for (let i = 0; i < 128; i++) await lessons.remember({ ...sample, source: digest(i) });
  const newest = { ...sample, outcome: digest(8), session: digest(9) };
  await lessons.remember(newest);
  await lessons.remember({ ...newest, session: digest(10) });
  assert.equal(writes, 1);
  assert.equal(await lessons.recall(sample.source), undefined);
  state.rules.push('another writer');
  gate.resolve();
  await lessons.flush();
  assert.equal(writes, 2);
  assert.deepEqual(state.rules, ['another writer']);
  assert.equal(state.mapLessons.length, 64);
  assert.equal(state.mapLessons.at(-1).outcome, newest.outcome);
  assert.deepEqual(state.mapLessons.at(-1).sessions, [digest(9), digest(10)]);
  assert.equal((await lessons.recall(sample.source)).observations, 2);
  await lessons.remember(newest);
  await lessons.flush();
  assert.equal(writes, 2);
  at += 7 * 86400000;
  assert.equal(await lessons.recall(sample.source), undefined);
  assert.equal(reads, 1);
});

test('conflicts disable stale recall, never retry the write, and do not break Manager shutdown', async () => {
  let writes = 0;
  const lessons = createMapLessons({
    read: async () => ({ schemaVersion: 1, rules: [],
      mapLessons: [{ ...sample, sessions: [digest(7), digest(8)], at: Date.now() }] }),
    async update() { writes++; throw Error('externally modified'); }
  }, Date.now);
  await lessons.load();
  assert.equal((await lessons.recall(sample.source)).observations, 2);
  await lessons.remember({ ...sample, outcome: digest(11) });
  assert.equal(await lessons.recall(sample.source), undefined);
  await lessons.flush();
  assert.equal(await lessons.recall(sample.source), undefined);
  await lessons.remember(sample);
  await lessons.flush();
  assert.equal(writes, 1);
});
