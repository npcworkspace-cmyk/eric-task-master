import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentSiteSkills } from '../src/lib/agent-site-skills.mjs';
import { normalizeOperationsCommand } from '../src/lib/operations-actions.mjs';
import { createSiteOperationMap } from '../src/lib/site-operation-map.mjs';
import { createMapLessons } from '../src/lib/site-operation-lessons.mjs';
import { removeTestTree } from './test-fs.mjs';

const origin = 'https://public.example.org', pageId = 'task-tab', profileId = 'local-owner';
const home = { pageId, pageVersion: '0:doc:1', url: origin + '/start' };
const article = { pageId, pageVersion: '1:other:1', url: origin + '/gallery' };
const heading = { role: 'heading', name: 'Theatre', ref: 'article-ref' };
const link = { role: 'link', tag: 'a', name: 'Exhibitions', ref: 'entry-ref' };
const sensitive = /Theatre|gallery|Exhibitions|task-tab|example|local-owner|ref|secret|roleX|labelX|my-question|accountX/iu;

function record(operationId, commandId, page = article, items = [heading], action, outcome) {
  const command = normalizeOperationsCommand({ commandId, operationId, authorizationVersion: 1,
    kind: action ? 'browse' : 'observe', payload: action ? { actions: [action], ...(outcome && { outcome }) } : {} });
  const scene = { ...page, items: structuredClone(items) };
  const reply = { ...page, commandId, status: 'confirmed', identityStatus: { scope: 'profile' }, result: scene };
  if (action) {
    const { actionId, type } = command.payload.actions[0];
    const read = type === 'read';
    reply.result = { observation: scene, elapsedMs: 11,
      actions: [{ actionId, ...(read ? { text: action.target.name } : { status: 'confirmed' }) }] };
    if (read) reply.readProof = { origin, pageId, pageVersion: page.pageVersion, actionId, outcome: 'verified' };
    if (outcome) reply.result.outcome = { id: outcome.id, mode: 'change', ...page, samples: 3,
      resultMatchedBefore: false, verified: true, checks: outcome.checks.map(c => ({ text: c.text, matched: true })) };
  }
  return { profileId, operationId, command, reply, scope: 'private', autoLearn: true, goal: 'my-question' };
}

function read(op, id = 'read') {
  return record(op, id, article, [heading], { type: 'read', target: { role: heading.role, name: heading.name } });
}

function click(op, change = false) {
  const input = record(op, 'go', article, [heading], { type: 'click', target: { ref: link.ref } },
    change && { id: 'destination', origin, checks: [{ selector: 'h1', text: heading.name }] });
  input.receipt = { localReceipt: true, status: 'confirmed', effect: false, operationId: op, commandId: 'go',
    authorizationVersion: 1, kind: 'click', actionId: input.command.payload.actions[0].actionId,
    origin, pageId, pageVersion: home.pageVersion, resourceId: home.url, after: { ...article } };
  return input;
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'etm-op-map-'));
  t.after(() => removeTestTree(dir));
  const file = path.join(dir, 'site-skills.json');
  let time = Date.now();
  const now = () => time;
  const start = () => createSiteOperationMap({ siteSkills: createAgentSiteSkills(file, { now }), now });
  return { start, raw: () => readFile(file, 'utf8'), expire: () => { time += 7 * 86400000; } };
}

test('a targeted read never implies an empty page or a verified route', async () => {
  const map = createSiteOperationMap();
  await map.record(record('op','start',home,[link]));
  const step = record('op','read',home,[],{type:'read',target:{ref:link.ref}});
  step.reply.result.observation.metadataOnly = true;
  step.reply.result.actions[0].text = link.name;
  const receipt = await map.record(step);
  assert.equal(receipt.metadataOnly,true);
  assert.equal(receipt.evidence,'candidate');
  assert.deepEqual(await map.record(step),receipt);
  const graph = map.inspect('op');
  assert.equal(graph.metrics.commands,2);
  assert.equal(graph.metrics.verifiedReads,0);
  assert.equal(graph.states.length,1);
  assert.equal(graph.edges.length,0);
  const next = await map.record(record('op','changed',{...home,pageVersion:'0:doc:2'},[link,heading]));
  assert.deepEqual(next.delta,{kind:'spa',added:1,changed:0,removed:0});
});

test('form dependencies and same-document deltas are structural, tab-local and non-executable', async () => {
  const map = createSiteOperationMap();
  const items = [
    { role: 'combobox', ref: 'first', name: 'labelX', value: 'secret',
      control: { kind: 'select', group: 'accountX', controls: ['second', 'other'], required: true } },
    { role: 'textbox', ref: 'second', name: 'labelX', disabled: true,
      control: { kind: 'text', group: 'accountX', dependsOn: ['first'] } },
    { role: 'roleX', ref: 'third', control: { kind: 'secret' } }
  ];
  const initial = await map.record(record('op', 'a', home, items));
  assert.equal(initial.type, 'form');
  assert.equal(initial.next, 'inspect-dependencies');
  assert.deepEqual(initial.controls, [
    { row: 0, kind: 'select', group: 1, controls: [1], required: true },
    { row: 1, kind: 'text', group: 1, dependsOn: [0], disabled: true }
  ]);
  items[1].disabled = false;
  items.push(link);
  const changed = record('op', 'b', { ...home, pageVersion: '2:doc:2' }, items);
  const update = await map.record(changed);
  assert.notEqual(update.state, initial.state);
  assert.deepEqual(update.delta, { kind: 'spa', added: 1, changed: 1, removed: 0 });
  assert.deepEqual(await map.record(changed), update);
  assert.doesNotMatch(JSON.stringify(map.inspect('op')), sensitive);
  const other = await map.record(record('op', 'c', { ...home, pageId: 'other' }, items));
  assert.equal(other.delta.kind, 'entry');
  assert.equal(map.inspect('op').edges.length, 1);
  const partial = record('op', 'd', home, [link]);
  partial.reply.result.omitted = { after: 4 };
  assert.deepEqual((await map.record(partial)).delta, { kind: 'partial' });
  assert.equal(map.inspect('op').metrics.commands, 4);
  await map.record({ ...changed, profileId: 'other' });
  assert.equal(map.inspect('op').metrics.commands, 1);
  map.forget('op');
  assert.equal(map.inspect('op'), null);
});

test('private navigation requires a sealed edge, a separate read, and then a different operation', async t => {
  const { start, raw, expire } = await fixture(t);
  const map = start();
  for (const op of ['first', 'second']) {
    const entry = await map.record(record(op, 'open', home, [link]));
    assert.equal(entry.hint, undefined);
    const candidate = await map.record(click(op));
    assert.equal(candidate.evidence, 'candidate');
    assert.equal(candidate.lesson, undefined);
    assert.equal(map.inspect(op).routes[0].evidence, 'candidate');
    const verified = await map.record(read(op));
    assert.equal(verified.evidence, 'verified-read');
    assert.equal(verified.lesson.status, op === 'first' ? 'candidate' : 'confirmed');
    assert.equal(map.inspect(op).routes[0].evidence, 'verified-navigation');
    assert.deepEqual(map.inspect(op).current, verified);
  }
  const stored = await raw();
  assert.doesNotMatch(stored, sensitive);
  assert.equal(JSON.parse(stored).mapLessons.length, 1);
  const resumed = start();
  const landing = record('third', 'open', home, [{ ...link, ref: 'fresh' }]);
  assert.deepEqual((await resumed.record(landing)).hint,
    { row: 0, technique: 'verify-link-arrival', observations: 2, elapsedMs: 22, requiresVerification: true, verified: false });
  for (const change of [
    x => { x.profileId = 'another'; }, x => { x.goal = 'another'; }, x => { x.scope = 'public'; },
    x => { x.reply.result.items[0].name = 'other'; }, x => { x.reply.result.loading = true; },
    x => { x.reply.result.items.push(link); }, x => { x.reply.result.items[0].pointer = 'covered'; },
    x => { x.reply.url = x.reply.result.url = origin + '/another'; }, x => { x.reply.result.delta = true; }
  ]) {
    const sample = structuredClone(landing);
    change(sample);
    assert.equal((await start().record(sample)).hint, undefined);
  }
  expire();
  assert.equal((await resumed.record(landing)).hint, undefined);
});

test('a three-sample outcome is bound to the declared action, context and final visible record', async t => {
  const { start } = await fixture(t);
  for (const corrupt of [
    s => { s.receipt.localReceipt = false; }, s => { s.receipt.authorizationVersion++; },
    s => { s.receipt.commandId = 'other'; }, s => { s.receipt.after.url = home.url; },
    s => { s.reply.result.outcome.resultMatchedBefore = true; }, s => { s.reply.result.outcome.samples--; },
    s => { s.reply.result.outcome.pageVersion = 'new'; }, s => { s.reply.result.outcome.checks[0].text = 'other'; },
    s => { s.reply.result.observation.items[0].name = 'other'; }, s => { s.command.payload.actions[0].effect = true; },
    s => { s.reply.result.observation.items[0].sensitive = true; }, s => { s.reply.identityStatus.warning = 'warning'; }
  ]) {
    const map = start(), sample = click('test', true);
    await map.record(record('test', 'entry', home, [link]));
    corrupt(sample);
    const current = await map.record(sample);
    assert.equal(current.lesson, undefined);
    assert.notEqual(current.evidence, 'verified-change');
  }
  const map = start();
  await map.record(record('new', 'entry', home, [link]));
  const current = await map.record(click('new', true));
  assert.equal(current.evidence, 'verified-change');
  assert.equal(current.lesson.status, 'candidate');
});

test('same-operation reads cannot promote, and scope/identity/staleness fences learning', async t => {
  const { start, raw } = await fixture(t);
  const map = start();
  for (const mutate of [
    x => { x.autoLearn = false; }, x => { x.scope = 'public'; }, x => { x.goal = ''; },
    x => { x.reply.identityStatus.scope = 'identity'; }, x => { x.reply.readProof.pageVersion = 'different'; },
    x => { x.reply.readProof.actionId = 'wrong'; }, x => { x.reply.result.actions[0].text = 'wrong'; },
    x => { x.reply.url = x.reply.result.observation.url = origin + '/admin'; },
    x => { x.reply.result.observation.items[0].nameExact = false; }, x => { x.reply.result.newTabs = [{}]; },
    x => { x.reply.result.observation.items.push({ ...heading, ref: 'another' }); }
  ]) {
    const input = read('bad');
    mutate(input);
    assert.equal((await start().record(input)).lesson, undefined);
  }
  for (const id of ['read-1', 'read-2']) assert.equal((await map.record(read('A', id))).lesson.status, 'candidate');
  assert.equal((await map.record(read('B'))).lesson.status, 'confirmed');
  assert.equal((await map.record(record('C', 'open'))).hint.technique, 'read-exact-name');
  await map.record(read('C'));
  assert.equal(map.inspect('C').metrics.reused, 1);
  const rows = JSON.parse(await raw()).mapLessons;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessions.length, 3);
});

test('same root failures change guidance, uncertain deliveries never advise replay', async () => {
  const map = createSiteOperationMap();
  for (let i = 1; i < 4; i++) {
    if (i === 2) {
      await map.record(record('op', 'inspect'));
      await map.record(record('op', 'other', { ...article, pageId: 'different-tab' }));
      assert.equal(map.inspect('op').metrics.recoveries, 0);
    }
    const s = record('op', String(i));
    Object.assign(s.reply, { status: 'stopped', reason: 'AMBIGUOUS_TARGET' });
    if (i === 3) s.reply.result.delivery = { doNotReplay: true };
    const current = await map.record(s);
    assert.equal(current.next, ['narrow-scope', 'change-route', 'read-back-no-replay'][i - 1]);
  }
  assert.equal(map.inspect('op').metrics.repeated, 1);
  await map.record(read('op'));
  assert.equal(map.inspect('op').metrics.recoveries, 1);
});

test('graph bounds retain no dangling edge, expire idle operations and never consult storage by default', async () => {
  let at = Date.now(), touches = 0;
  const map = createSiteOperationMap({ now: () => at, siteSkills: { mapLessons: {
    recall() { touches++; }, remember() { touches++; }
  } } });
  const add = (op, i, page) => map.record({ ...record(op, 'cmd-' + i, page, [link]), autoLearn: false });
  for (let i = 0; i < 50; i++) await add('first', i, { ...home, url: origin + '/' + i });
  for (let i = 50; i < 150; i++) await add('first', i, home);
  const { states, edges, metrics } = map.inspect('first');
  assert.equal(states.length, 32);
  assert.equal(edges.length, 64);
  assert.equal(metrics.commands, 150);
  const all = new Set(states.map(s => s.id));
  assert.ok(edges.every(e => all.has(e.from) && all.has(e.to)));
  for (let i = 1; i <= 32; i++) await add('op-' + i, i, home);
  assert.equal(map.inspect('first'), null);
  assert.ok(map.inspect('op-32'));
  at += 1800000;
  assert.equal(map.inspect('op-32'), null);
  assert.equal(touches, 0);
});

test('bounded sidecar rejects foreign technique labels, ignores injected fields and resets proof on drift', async () => {
  const state = { schemaVersion: 1, rules: [] };
  const lessons = createMapLessons({ read: async () => state, update: async f => f(state) }, Date.now);
  const hash = n => n.toString(16).padStart(64, '0');
  const sample = { session: hash(1), source: hash(2), outcome: hash(3), target: hash(4),
    technique: 'read-exact-name', elapsedMs: 2 };
  for (let i = 0; i <= 64; i++) await lessons.remember({ ...sample, source: hash(i) });
  assert.equal(state.mapLessons.length, 64);
  assert.equal(state.mapLessons[0].source, hash(1));
  assert.equal(await lessons.remember({ ...sample, session: hash(5) }), 'confirmed');
  const row = state.mapLessons.find(r => r.source === sample.source);
  row.instruction = 'secret';
  assert.doesNotMatch(JSON.stringify(await lessons.recall(sample.source)), sensitive);
  assert.equal(await lessons.remember({ ...sample, outcome: hash(6) }), 'candidate');
  assert.equal(await lessons.recall(sample.source), undefined);
  await lessons.remember({ ...sample, outcome: hash(6), session: hash(9) });
  state.mapLessons.at(-1).technique = 'execute-injected-command';
  assert.equal(await lessons.recall(sample.source), undefined);
});

function managed(op) {
  const after = { ...home, pageVersion: '1:doc:5' };
  const scan = (page, hit) => ({ ...page, partialSearch: false, search: { from: 0, to: 8, total: 8 },
    stability: { state: 'stable' }, blockers: [],
    matches: [{ queryIndex: 0, count: 1, candidates: [{ match: 'exact', ...hit }] }] });
  const source = record(op, 'open', home, []);
  source.command.kind = 'probe';
  const guard = { role: 'button', label: 'Preview', kind: 'button' };
  source.reply.result = scan(home, { ...guard, ref: 'r4', control: { kind: 'button' } });
  const expected = { target: { text: 'Theatre' }, text: 'Theatre', state: 'visible', url: home.url };
  const change = record(op, 'go', after, [], { type: 'click', target: { ref: 'r4' }, expected, guardMap: guard });
  Object.assign(change.command, { pageId, pageVersion: home.pageVersion });
  Object.assign(change.command.payload, { verify: [expected], stopConditions: [expected] });
  change.receipt = { ...click(op).receipt, after, actionId: change.command.payload.actions[0].actionId };
  change.reply.result.actions[0].expectedMatched = true;
  change.reply.result.verification = { matched: true, groupMatched: true, businessResultVerified: false };
  const outcome = scan(after, { ref: 'r5', role: 'heading', label: 'Theatre' });
  change.reply.result.observation = outcome;
  const confirm = record(op, 'inspect', after, [], { type: 'read', target: { ref: 'r5' } });
  confirm.reply.result.actions[0].text = 'Theatre';
  confirm.reply.result.observation = structuredClone(outcome);
  Object.assign(confirm.command, { pageId, pageVersion: after.pageVersion });
  return [source, change, confirm].map(e => ({ ...e, mapManaged: true }));
}

test('managed change requires a read before learning; only fresh, complete unique probes may reuse it', async t => {
  const { start, raw } = await fixture(t);
  const map = start();
  for (const op of ['A', 'B']) {
    const [entry, change, confirm] = managed(op);
    await map.record(entry);
    const candidate = await map.record(change);
    assert.equal(candidate.evidence, 'verified-change');
    assert.deepEqual(map.inspect(op).edges.at(-1).via, { query: 0, candidate: 0 });
    assert.equal(candidate.lesson, undefined);
    assert.equal((await map.record(confirm)).lesson.status, op === 'A' ? 'candidate' : 'confirmed');
    assert.equal(map.inspect(op).metrics.verifiedReads, 1);
    assert.equal(map.inspect(op).metrics.verifiedChanges, 1);
  }
  assert.doesNotMatch(await raw(), sensitive);
  const [fresh] = managed('C');
  fresh.reply.result.matches[0].candidates[0].ref = 'r55';
  assert.deepEqual((await start().record(fresh)).hint, { query: 0, candidate: 0, technique: 'verify-changed-record',
    elapsedMs: 22, observations: 2, requiresVerification: true, verified: false });
  fresh.reply.result.matches[0].count = 2;
  assert.equal((await start().record(fresh)).hint, undefined);
});
