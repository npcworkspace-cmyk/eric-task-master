import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeOperationsCommand } from '../src/lib/operations-actions.mjs';
import { fingerprint } from '../src/lib/operations-contracts.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';
import { createSiteOperationMap } from '../src/lib/site-operation-map.mjs';
import { createOperationsService } from '../src/runtime/operations-service.mjs';
import { startMapFixture } from './fixtures/map-cli.mjs';
import { removeTestTree } from './test-fs.mjs';

const page = { pageId: 'tab-one', pageVersion: '0:document:1', url: 'https://public.example.org/gallery' };
const heading = { ref: 'r1', role: 'heading', name: 'Exhibitions' };
const proofFor = (actionId, state = page) => ({ actionId, outcome: 'verified',
  pageId: state.pageId, pageVersion: state.pageVersion, urlHash: fingerprint(state.url), origin: new URL(state.url).origin });

test('direct Worker binds each read to its action; no replay on partial failure', { timeout: 90000 }, async t => {
  const { url, call, records } = await startMapFixture(t,
    '<h1>Exhibitions</h1><h2>Open daily</h2><button onclick="fetch(\'/record/check\')">Check</button>');
  const opened = await call(['open', url]);
  const { id, items } = opened;
  const pick = name => items.find(i => i.name === name).ref;
  const a = pick('Exhibitions'), b = pick('Open daily'), button = pick('Check');
  const full = async reply => (await call(['ops', 'get', id, '--command', reply.commandId, '--detail', 'full'])).command.reply;
  const group = await call(['do', id], [['read', a], ['click', button], ['read', b]]);
  assert.equal(group.status, 'confirmed', JSON.stringify(group));
  const reply = await full(group);
  assert.equal(reply.readProof, undefined);
  assert.equal(reply.result.verification.businessResultVerified, false);
  const [first, click, last] = reply.result.actions;
  assert.equal(first.text, 'Exhibitions');
  assert.equal(last.text, 'Open daily');
  assert.equal(click.readProof, undefined);
  assert.deepEqual(first.readProof, proofFor(first.actionId, opened));
  assert.deepEqual(last.readProof, proofFor(last.actionId, reply));
  assert.notEqual(first.readProof.pageVersion, last.readProof.pageVersion);
  const single = await full(await call(['do', id, 'read', a]));
  assert.deepEqual(single.readProof, proofFor(single.result.actions[0].actionId, single));
  assert.equal(single.result.actions[0].readProof, undefined);
  // Feed the exact Worker result shapes to a detached, in-memory map. No
  // localhost learning; use a synthetic public URL only in the positive fixture.
  const map = createSiteOperationMap();
  const scene = event(reply.commandId), read = event(single.commandId, true);
  read.previousStep = reply.commandId;
  scene.reply = reply;
  read.reply = single;
  read.command.payload.actions[0].actionId = single.readProof.actionId;
  read.command.payload.actions[0].target.ref = a;
  await map.record(scene);
  assert.equal((await map.record(read)).evidence, 'candidate');
  map.forget('op');
  for (const e of [scene, read]) e.reply.result.observation.url = e.reply.url = page.url;
  single.readProof = proofFor(single.readProof.actionId, single);
  await map.record(scene);
  assert.equal((await map.record(read)).evidence, 'verified-read', JSON.stringify([reply, single]));
  const many = await call(['do', id], Array.from({ length: 16 }, (_, i) => ['read', i % 2 ? a : b]));
  assert.equal(many.result.completed, 16);
  assert.equal(many.result.actions.length, 16);
  assert.ok(many.result.actions.every(r => r.readProof?.outcome === 'verified'));
  const failed = await full(await call(['do', id], [['read', a], ['read', 'r999999'], ['click', button]]));
  assert.notEqual(failed.status, 'confirmed');
  assert.equal(failed.result.completed, 1);
  assert.equal(failed.result.total, 3);
  assert.equal(failed.result.doNotReplay, true);
  assert.equal(failed.result.actions, undefined);
  assert.equal(failed.readProof, undefined);
  assert.deepEqual(records, ['check']);
});

test('compact direct receipts preserve revisions and public control semantics; text previews lose their proof', () => {
  const actions = Array.from({ length: 16 }, (_, i) => ({ actionId: 'step' + i, text: 'Open daily', readProof: proofFor('step' + i) }));
  actions[0].readProof.pageVersion = '0:document:0';
  const items = [
    { ref: 'r1', role: 'button', control: { kind: 'submit', group: 'g1' } },
    { ref: 'r2', role: 'combobox', control: { kind: 'select', multiple: true, readonly: true, disabled: true } },
    { ref: 'r3', private: true, control: { kind: 'text' } },
    { ref: 'r4', value: '[REDACTED]', control: { kind: 'tel' } }
  ];
  const reply = { ...page, operationId: 'op', commandId: 'cmd', status: 'confirmed', result: { actions, observation: { ...page, items } } };
  const direct = () => compactOperationsReply(reply, { direct: true });
  const compact = direct().result;
  assert.equal(compact.actions[0].readProof.pageVersion, '0:document:0');
  assert.deepEqual(compact.actions[1].readProof, { outcome: 'verified' });
  assert.deepEqual(actions[1].readProof, proofFor('step1'));
  assert.deepEqual(compact.observation.items[0], { ref: 'r1', role: 'button', kind: 'submit' });
  assert.deepEqual(compact.observation.items[1], { ref: 'r2', role: 'combobox', kind: 'select', multiple: true, readonly: true, disabled: true });
  assert.equal(compact.observation.items[2].kind, undefined);
  assert.equal(compact.observation.items[3].kind, undefined);
  actions.splice(2);
  assert.equal(compactOperationsReply(reply).result.observation.items[0].kind, undefined);
  actions[0].text = 'x'.repeat(8192);
  const preview = direct();
  assert.equal(preview.fullReceiptRequired, true);
  assert.equal(preview.result.actions[0].readProof, undefined);
  assert.equal(preview.result.actions[1].readProof.outcome, 'verified');
});

function event(commandId, read) {
  const grant = { operationId: 'op', authorizationVersion: 1 };
  const command = normalizeOperationsCommand({ ...grant, commandId, kind: read ? 'browse' : 'observe',
    payload: read ? { direct: true, actions: [{ type: 'read', target: { ref: heading.ref } }] } : {} });
  const reply = { ...page, commandId, identityStatus: { scope: 'profile' }, status: 'confirmed',
    result: { ...page, items: [{ ...heading }] } };
  if (read) {
    const { actionId } = command.payload.actions[0];
    reply.readProof = proofFor(actionId);
    reply.result = { actions: [{ actionId, text: heading.name }], completed: 1, total: 1,
      observation: { ...page, items: [], metadataOnly: true } };
  }
  return { operationId: grant.operationId, profileId: 'user', goal: 'schedule', autoLearn: true, scope: 'private',
    direct: true, previousStep: read ? 'see' : null, command, reply };
}

test('private direct ref learns only the immediately observed read, not an empty scene or navigation', async () => {
  const saved = [];
  const map = createSiteOperationMap({ siteSkills: { mapLessons: {
    remember: lesson => saved.push(lesson), recall: () => null
  } } });
  await map.record(event('see'));
  const first = await map.record(event('read', true));
  assert.equal(first.evidence, 'verified-read');
  assert.deepEqual(await map.record(event('read', true)), first);
  assert.equal((await map.record(event('again', true))).evidence, 'candidate');
  const graph = map.inspect('op');
  assert.equal(graph.metrics.verifiedReads, 1);
  assert.equal(graph.states.length, 1);
  assert.equal(graph.edges.length, 0);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].technique, 'read-exact-name');
  assert.doesNotMatch(JSON.stringify([saved, graph]), /Exhibitions|public\.example|tab-one|schedule|r1/u);
});

test('Manager links only consecutive committed receipts in an opted-in direct operation', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'etm-direct-proof-'));
  const task = { id: 'worker', state: 'waiting', waiting: { id: 'wait', reason: 'operations-command' } };
  const operationMap = createSiteOperationMap();
  const ops = await createOperationsService({ stateDir, operationMap, profileStore: { getDefault: async () => ({ id: 'test' }) },
    taskService: { createOperation: async () => task, get: async () => task, resume: async () => {}, setOperationDurableHandler() {} } });
  t.after(async () => { await ops.close(); await removeTestTree(stateDir); });
  const { id } = await ops.start({ direct: true, goal: 'schedule', autoLearn: true });
  for (const { command, reply } of [event('see'), event('read', true)]) {
    const { kind, payload, commandId } = command;
    await ops.command(id, { kind, payload, commandId });
    await ops.durable(task.id, 'command-result', reply);
  }
  assert.equal(operationMap.current(id).evidence, 'verified-read');
});

test('private direct ref rejects stale, incomplete, ambiguous or unauthorized observations and receipts', async () => {
  for (const invalidate of [
    (s, r) => { s.autoLearn = r.autoLearn = false; },
    (s, r) => { s.scope = r.scope = 'shared'; },
    (s, r) => { s.direct = r.direct = false; },
    (s, r) => { r.previousStep = 'other'; },
    (s, r) => { r.command.authorizationVersion++; },
    (s, r) => { r.profileId = 'other'; },
    s => { s.reply.result.omitted = { after: 1 }; },
    s => { s.reply.result.items[0].sensitive = true; },
    s => { s.reply.result.items[0].pointer = 'covered'; },
    s => { s.reply.result.items.push({ ...heading, ref: 'r2' }); },
    (s, r) => { r.reply.readProof.actionId = 'other'; },
    (s, r) => { r.reply.readProof.urlHash = 'other'; },
    (s, r) => { r.reply.result.actions[0].text = 'Changed'; },
    (s, r) => { r.reply.result.actions[0].textTruncated = true; },
    (s, r) => { r.reply.result.completed = 0; },
    (s, r) => { r.reply.result.doNotReplay = true; },
    (s, r) => { r.reply.result.observation.pageVersion += '1'; },
    (s, r) => { delete r.command.payload.direct; },
    ...['url', 'pageId', 'pageVersion'].map(key => (s, r) => {
      r.reply[key] += '1';
      r.reply.result.observation[key] = r.reply[key];
      r.reply.readProof = proofFor(r.reply.readProof.actionId, r.reply);
    })
  ]) {
    const map = createSiteOperationMap();
    const see = event('see'), read = event('read', true);
    invalidate(see, read);
    await map.record(see);
    assert.notEqual((await map.record(read)).evidence, 'verified-read', String(invalidate));
  }
});
