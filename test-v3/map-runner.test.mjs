import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFastCommand } from '../src/runtime/fast-session.mjs';
import { mapQueries, runMapPlan, validateMapPlan } from '../src/lib/map-runner.mjs';

test('public event session headings are not session credentials', () => {
  for (const target of ['Session summary','Session times','Session schedule'])
    assert.deepEqual(mapQueries({steps:[{type:'read',target}]}),[target]);
  for (const target of ['Session ID','Session token','Session summary: secret','Session abcXYZ','Session summary 4321'])
    assert.throws(()=>validateMapPlan({steps:[{type:'read',target}]}),/Step 1 target/u);
});

const source = {
  operationId: 'op', taskId: 'task', operationStatus: 'running', status: 'confirmed',
  identityStatus: { scope: 'profile', websiteAccountVerified: false },
  pageId: 'p1', pageVersion: '1:doc:1', url: 'http://127.0.0.1:8090/catalog'
};
const row = (ref, label, kind, role, more) => ({
  ref, label, role, match: 'exact', region: 'main', ...(kind && { control: { kind } }), ...more
});
const search = row('r1', 'Search', 'search', 'searchbox');
const first = row('r2', 'Details', 'button', 'button', { context: 'Alpha' });
const second = row('r3', 'Details', 'button', 'button', { context: 'Beta' });
const stock = row('r4', 'Stock', null, 'heading');
const native = row('r5', 'Size', 'select', 'combobox');
const fill = { type: 'fill', target: 'Search', value: 'blue' };
const click = { type: 'click', target: 'Details', expect: 'More information' };
const read = { type: 'read', target: 'Stock', expect: 'Stock' };
const local = (...steps) => ({ publicLocal: true, steps });

function scan(queries, rows, pageVersion, entry) {
  const matches = queries.map((query, queryIndex) => {
    const candidates = rows.filter(r => r.label === query);
    return { queryIndex, candidates, count: candidates.length,
      ...(candidates.length > 1 ? { ambiguous: true } : candidates[0]?.control && { recommended: candidates[0].ref }) };
  });
  return { pageId: source.pageId, url: source.url, pageVersion, matches,
    search: { from: 0, to: rows.length, total: rows.length }, blockers: [], loading: false, partialSearch: false,
    ...(entry && { items: rows, stability: { state: 'stable' } }) };
}

// Simulated full Manager replies. Validate every emitted command against the
// actual Worker contract, without starting a Manager, a Profile or a browser.
function harness(plan, rows, amend = () => {}) {
  const initial = { ...source, commandId: 'open-page',
    result: { observation: scan(mapQueries(plan), rows, source.pageVersion, true) } };
  const calls = [], commands = [];
  let head = initial, revision = 1;
  const send = async raw => {
    calls.push(raw);
    const commandId = 'test-' + calls.length;
    const command = validateFastCommand({ ...raw, commandId });
    commands.push(command);
    const action = command.payload.actions?.[0];
    if (action && action.type !== 'read') revision++;
    const pageVersion = revision + ':doc:' + revision;
    const result = command.kind === 'wait' ? { matched: true } :
      command.kind === 'probe' ? scan(command.payload.queries, rows, pageVersion, false) :
      { observation: scan(command.payload.nextProbe.queries, rows, pageVersion, true), actions: [{ actionId: action.actionId,
        ...(action.type === 'read' ? { text: 'Stock' } : { status: 'confirmed', expectedMatched: true }) }],
        verification: { matched: true, groupMatched: true, businessResultVerified: false } };
    head = { ...source, commandId, pageVersion, result,
      ...(action?.type === 'read' && { readProof: { actionId: action.actionId, outcome: 'verified',
        pageId: source.pageId, pageVersion, origin: new URL(source.url).origin } }) };
    amend(head, raw, calls.length);
    return head;
  };
  return { initial, calls, commands, latest: () => head,
    run: overrides => runMapPlan({ initial: head, plan, send, map: () => ({ commandId: head.commandId }), ...overrides }) };
}

test('a bounded public vocabulary only; validate every step before any command', () => {
  assert.deepEqual(validateMapPlan({ steps: [read] }), { steps: [read] });
  assert.deepEqual(mapQueries(local(fill, click, fill, read)), ['Search', 'Details', 'Stock']);
  assert.equal(mapQueries(local(...Array.from({ length: 12 }, (_, i) => ({ ...read, target: 'Index ' + i })))).length, 6);
  for (const plan of [null, {}, { steps: [fill] }, local(), local(...Array(13).fill(read)), { steps: [read], extra: true },
    local({ type: 'key', target: 'Search', value: 'Enter' }), local({ ...click, expect: '' }),
    local({ ...fill, target: 'Password' }), local({ ...fill, target: 'Email' }), local({ ...fill, target: '验证码' }),
    local({ ...fill, value: 'session_id=private' }), local({ ...fill, value: 'secret' }), local({ ...fill, target: '#box' }),
    local({ ...fill, value: 'alice@example.com' }), local({ ...fill, value: 'js:alert(1)' }),
    local({ ...click, target: 'Save changes' }), local({ ...click, target: '同意' }), local({ ...read, ref: 'r1' }),
    local(fill, { ...read, selector: 'body' }), local({ ...fill, script: 'code' }), local({ ...fill, value: {} })]) {
    assert.throws(() => validateMapPlan(plan), { code: 'INVALID_MAP_PLAN', statusCode: 400 });
  }
});

test('reuse multi-target forecasts; each guarded action has independent verification, not business proof', async () => {
  const plan = local(fill, { type: 'select', target: 'Size', value: 'M' }, click, read);
  const h = harness(plan, [search, native, first, stock]);
  const result = await h.run();
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(result.nextIndex, 4);
  assert.deepEqual(result.steps.map(r => r.type), ['fill', 'select', 'click', 'read']);
  assert.equal(result.steps[3].text, 'Stock');
  assert.deepEqual(h.calls.map(c => c.kind), Array(4).fill('browse'));
  assert.deepEqual(h.calls.map(c => c.pageVersion), ['1:doc:1', '2:doc:2', '3:doc:3', '4:doc:4']);
  assert.deepEqual(h.calls[0].payload.nextProbe.queries, ['Size', 'Details', 'Stock']);
  assert.deepEqual(h.calls[1].payload.actions[0].value, { value: 'M' });
  for (const { payload } of h.commands.slice(0, 3)) {
    const [action] = payload.actions;
    assert.equal(action.effect, false);
    assert.ok(action.guardMap.kind);
    assert.equal(payload.preconditions[0].url, source.url);
    assert.deepEqual(payload.verify, [action.expected]);
  }
  assert.deepEqual(h.calls[2].payload.stopConditions, h.calls[2].payload.verify);
  assert.doesNotMatch(JSON.stringify(result), /blue|selector|businessResult/);
});

test('same labels require an explicit choice; pin the receipt and resume without replaying the prefix', async () => {
  const h = harness(local(fill, click, read), [search, first, second, stock]);
  const result = await h.run();
  assert.equal(result.status, 'choice-required');
  assert.equal(result.nextIndex, 1);
  assert.deepEqual(result.choices.map(c => c.context), ['Alpha', 'Beta']);
  const choose = { startIndex: result.nextIndex, choice: { ref: 'r3', after: result.after } };
  for (const choice of [{ ...choose.choice, ref: 'r7' }, { ...choose.choice, after: 'open-page' }, null]) {
    assert.equal((await h.run({ ...choose, choice })).reason, 'STALE_CHOICE');
  }
  assert.equal(h.calls.length, 1);
  const resumed = await h.run(choose);
  assert.equal(resumed.status, 'verified', JSON.stringify(resumed));
  assert.deepEqual(resumed.steps.map(r => r.index), [1, 2]);
  assert.deepEqual(h.calls.map(c => c.kind), ['browse', 'probe', 'browse', 'browse']);
  assert.equal(h.calls[2].payload.actions[0].target.ref, 'r3');
  assert.equal(h.calls[2].payload.actions[0].guardMap.disambiguated, true);
});

test('never reinterpret a chosen reference after a revision, context or identity change', async () => {
  for (const mutate of [
    r => { r.pageVersion = r.result.pageVersion = '1:doc:7'; },
    r => { r.result.matches[0].candidates[0].context = 'Gamma'; },
    r => { r.result.matches[0].candidates[0].ref = 'r17'; }
  ]) {
    const h = harness(local(click), [first, second], r => { r.result = structuredClone(r.result); mutate(r); });
    const { after } = await h.run();
    const result = await h.run({ choice: { ref: 'r2', after } });
    assert.equal(result.reason, 'STALE_CHOICE');
    assert.deepEqual(h.calls.map(c => c.kind), ['probe']);
  }
});

test('exact context narrows duplicate controls but missing context is never widened', async () => {
  const h = harness(local({ ...click, context: 'Beta' }), [first, second]);
  assert.equal((await h.run()).verified, true);
  assert.equal(h.calls[0].payload.actions[0].target.ref, 'r3');
  assert.equal(h.calls[0].payload.actions[0].guardMap.disambiguated, true);
  const noContext = harness(local({ ...click, context: 'Beta' }), [first]);
  assert.equal((await noContext.run()).reason, 'CONTEXT_NOT_FOUND');
  assert.equal(noContext.calls.length, 0);
});

test('do not trust rank, an unsafe kind, a stale map row, a warning, or partial coverage', async () => {
  const controls = [
    { ...first, pointer: 'covered' }, { ...first, private: true }, { ...first, match: 'related' },
    ...['submit', 'reset', 'link', 'checkbox', 'option'].map(kind => ({ ...first, control: { kind } }))
  ];
  for (const item of controls) {
    const h = harness(local(click), [item]);
    assert.equal((await h.run()).status, 'stopped');
    assert.ok(!h.calls.some(c => c.kind === 'browse'));
  }
  for (const control of [{ kind: 'text', readonly: true }, { kind: 'email' }, { kind: 'password' }, null]) {
    const h = harness(local(fill), [{ ...search, control }]);
    assert.equal((await h.run()).reason, 'CONTROL_BLOCKED');
    assert.equal(h.calls.length, 0);
  }
  for (const patch of [
    { partialSearch: true }, { probeContinuation: { offset: 2048 } }, { loading: true }, { accessBarrier: { next: 'stop' } },
    { blockerPanel: {} }, { blockers: ['dialog'] }, { stability: { state: 'unknown' } }, { warning: 'PARTIAL_DOM' }
  ]) {
    const h = harness(local(click), [first]);
    Object.assign(h.initial.result.observation, patch);
    assert.equal((await h.run()).status, 'stopped');
    assert.equal(h.calls.length, 0);
  }
  for (const patch of [
    { commandId: 'prior' }, { blocker: 'access' }, { next: 'read-back-no-replay' },
    { controls: [{ row: 0, disabled: true }] }, { controls: [{ row: 0, kind: 'submit' }] }
  ]) {
    const h = harness(local(click), [first]);
    const result = await h.run({ map: () => ({ commandId: 'open-page', ...patch }) });
    assert.equal(result.status, 'stopped');
    assert.equal(h.calls.length, 0);
  }
});

test('no automatic repeats on uncertain delivery, missing proof, failed action, navigation or operation handoff', async () => {
  for (const mutate of [
    r => { r.status = 'unknown'; }, r => { r.operationStatus = 'paused'; }, r => { r.pageId = 'changed'; },
    r => { r.manualLock = true; }, r => { r.siteWarnings = ['inspect first']; }, r => { r.unresolvedActionCount = 1; },
    r => { r.result.newTabs = [{}]; }, r => { r.result.delivery = { doNotReplay: true }; },
    r => { r.result.actions[0].expectedMatched = false; }, r => { r.result.verification.groupMatched = false; },
    r => { r.result.actions[0].status = 'failed'; }, r => { r.result.observation.stability.state = 'changing'; },
    r => { r.taskId = 'changed'; }, r => { r.identityStatus = { scope: 'identity', verified: true }; },
    r => { r.url += '/new'; }, r => { r.url = 'https://example.org/'; },
    r => { r.pageVersion = r.result.observation.pageVersion = '1:new:7'; },
    r => { r.pageVersion = r.result.observation.pageVersion = '4:doc:1'; }
  ]) {
    const h = harness(local(click, read), [first, stock], mutate);
    const result = await h.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.doNotReplay, true);
    assert.equal(h.calls.length, 1);
    assert.equal(result.steps.length, 0);
  }
  const h = harness(local(click), [first], () => { throw Error('must-not-leak'); });
  const unknown = await h.run();
  assert.equal(unknown.doNotReplay, true);
  assert.doesNotMatch(JSON.stringify(unknown), /must-not-leak/);
});

const autostep = { type: 'autocomplete', target: 'City', value: 'Lo', option: 'London' };
const city = row('r8', 'City', 'text', 'combobox', { control: { kind: 'text', controls: ['r9'], expanded: true } });
const london = row('r9', 'London', 'option', 'option', { control: { kind: 'option', dependsOn: ['r8'] } });

test('autocomplete proves fill, waits passively for a late option and verifies selection on the original input', async () => {
  for (const delayed of [false, true]) {
    const controls = delayed ? [city] : [city, london];
    const h = harness(local(autostep), controls, (_reply, command) => {
      if (command.kind === 'wait') controls.push(london);
    });
    const result = await h.run();
    assert.equal(result.status, 'verified', JSON.stringify(result));
    assert.equal(result.steps[0].fillCommandId, 'test-1');
    assert.equal(h.calls.filter(c => c.kind === 'wait').length, Number(delayed));
    const [fillAction, choose] = h.calls.filter(c => c.kind === 'browse').map(c => c.payload.actions[0]);
    assert.deepEqual(fillAction.expected.target, { ref: city.ref });
    assert.equal(choose.type, 'click');
    assert.equal(choose.target.ref, london.ref);
    assert.equal(choose.guardMap.kind, 'option');
    assert.equal(choose.expected.target.ref, city.ref);
    assert.equal(choose.expected.value, 'London');
  }
});

test('ambiguous, detached, unrelated or replaced options cannot trigger a click or a replayed fill', async () => {
  for (const controls of [
    [city, { ...london, control: { kind: 'option', dependsOn: ['r10'] } }],
    [city, london, { ...london, ref: 'r12' }],
    [city, { ...london, control: { kind: 'submit' } }],
    [{ ...city, control: { ...city.control, expanded: false } }, london],
    [city, { ...london, pointer: 'covered' }],
    [city, london]
  ]) {
    const h = harness(local(autostep), controls, (reply, raw) => {
      if (controls[0] === city && controls[1] === london && controls.length === 2 && raw.kind === 'probe') {
        reply.result.matches[1].candidates = [{ ...london, ref: 'r15' }];
        reply.result.matches[1].recommended = 'r15';
      }
    });
    const result = await h.run();
    assert.equal(result.status, 'stopped');
    assert.equal(result.reason, 'OPTION_UNVERIFIED');
    assert.equal(result.doNotReplay, true);
    assert.equal(result.choices, undefined);
    assert.equal(h.calls.filter(c => c.kind === 'browse').length, 1);
  }
});

test('neither ranked previews nor partial reads prove text; preserve the exact read witness', async () => {
  for (const mutate of [
    r => { delete r.readProof; }, r => { r.readProof.actionId = 'different'; },
    r => { r.result.actions[0].text = 'different'; }, r => { r.result.actions[0].textTruncated = true; },
    r => { r.result.actions[0].text = 'token=not-for-output'; }
  ]) {
    const h = harness({ steps: [read] }, [stock], mutate);
    const result = await h.run();
    assert.equal(result.reason, 'READ_UNVERIFIED');
    assert.equal(result.steps.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /not-for-output/);
  }
});

test('a matching private hint may save one probe, never replace a current candidate or its proof', async () => {
  for (const candidate of [0, 2]) {
    const h = harness({ steps: [read] }, [stock]);
    h.initial.commandId = 'other-visit';
    const hint = { technique: 'read-exact-name', query: 0, candidate, verified: false, requiresVerification: true };
    const result = await h.run({ map: () => ({ commandId: h.latest().commandId, hint }) });
    assert.equal(result.status, 'verified');
    assert.deepEqual(h.calls.map(c => c.kind), candidate === 0 ? ['browse'] : ['probe', 'browse']);
    assert.equal(h.calls.at(-1).payload.actions[0].target.ref, stock.ref);
  }
  const h = harness(local(click), [first, second]);
  h.initial.commandId = 'other-visit';
  const hint = { technique: 'verify-changed-record', query: 0, candidate: 1, verified: false, requiresVerification: true };
  const result = await h.run({ map: () => ({ commandId: h.latest().commandId, hint }) });
  assert.equal(result.status, 'choice-required');
  assert.deepEqual(h.calls.map(c => c.kind), ['probe']);
});

test('passive calls must not advance the action epoch; an ordinary entry item cutoff is not probe truncation', async () => {
  const h = harness(local(fill), [search], reply => {
    reply.pageVersion = reply.result.pageVersion = '2:doc:1';
  });
  h.initial.commandId = 'probe-needed';
  assert.equal((await h.run()).reason, 'STALE_OBSERVATION');
  assert.deepEqual(h.calls.map(c => c.kind), ['probe']);
  const entry = harness(local(fill), [search]);
  entry.initial.result.observation.continuation = { offset: 60 };
  assert.equal((await entry.run()).verified, true);
});

test('a goal-only entry probe is not the first step query; refresh once with the actual target and context', async () => {
  const h = harness(local({ ...click, context: 'Beta' }), [first, second]);
  h.initial.result.observation = scan(['Search'], [search], source.pageVersion, true);
  assert.equal((await h.run()).verified, true);
  assert.deepEqual(h.calls.map(c => c.kind), ['probe', 'browse']);
  assert.deepEqual(h.calls[0].payload.queries, ['Details']);
  assert.equal(h.calls[1].payload.actions[0].target.ref, second.ref);
});

test('only locally verified candidate sets can offer a resumable choice', async () => {
  const h = harness(local(click), [], () => {
    throw Object.assign(Error(), { code: 'AMBIGUOUS_TARGET', details: { choices: [{ ref: 'unbound' }] } });
  });
  const result = await h.run();
  assert.equal(result.status, 'stopped');
  assert.equal(result.choices, undefined);
});
