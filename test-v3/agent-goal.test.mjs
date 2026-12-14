import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { planGoal, normalizeGoalPlan } from '../src/runtime/agent-goal.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { createFastSession } from '../src/runtime/fast-session.mjs';

const origin = 'https://goal.test';
const before = { url: origin + '/view', pageId: 'tab', pageVersion: '0:document:1' };
const goal = { id: 'catalog', origin, mode: 'state', scope: '#record',
  checks: [{ selector: 'h1', text: 'Object A' }, { selector: 'p', text: 'Ready' }] };
const request = { queries: ['Details', 'Search'], outcome: goal };
const sample = () => ({ pageId: before.pageId, url: before.url, document: 'document',
  checks: goal.checks.map(({ text }) => ({ matched: true, text })) });
const scene = () => ({ ...before, search: { from: 0, to: 3, total: 3 }, partialSearch: false,
  matches: request.queries.map((label, queryIndex) => ({ queryIndex, recommended: 'r' + queryIndex,
    candidates: [{ ref: 'r' + queryIndex, role: 'button', match: 'exact', label, region: 'main' }] })) });

test('plan accepts only the same immutable outcome and bounded probe input', () => {
  const normalized = normalizeGoalPlan(request);
  assert.deepEqual(normalized.outcome, { ...goal, timeoutMs: 1500 });
  assert.equal(goal.timeoutMs, undefined);
  assert.equal(normalized.actions, undefined);
  for (const extra of [{ queries: [] }, { queries: Array(7).fill('X') }, { scope: 'main' },
    { regions: ['unknown'] }, { offset: 1 }, { actions: [{ type: 'click' }] }, { stability: { state: 'stable' } },
    { routeScope: null }, { routeScope:' ' }, { routeScope:'a'.repeat(2049) }]) {
    assert.throws(() => normalizeGoalPlan({ ...request, ...extra }), { code: 'INVALID_COMMAND' });
  }
  for (const change of [{ origin: origin + '/' }, { checks: [] }, { checks: [{ selector: 'input', text: '[REDACTED]' }] },
    { mode: 'existing' }, { checks: [goal.checks[0], goal.checks[0]] }]) {
    assert.throws(() => normalizeGoalPlan({ ...request, outcome: { ...goal, ...change } }), { code: 'INVALID_OUTCOME' });
  }
});

test('exact stable state skips probes; preexisting content never proves a change', async () => {
  for (const mode of ['state', 'change']) {
    const times = [];
    const result = await planGoal({ ...request, outcome: { ...goal, mode } }, {
      meta: () => before, readOutcome: target => { times.push(performance.now()); assert.equal(target.mode, mode); return sample(); }
    }, before);
    assert.equal(times.length, 3);
    assert.ok(times[1] - times[0] >= 40);
    assert.equal(result.next, mode === 'state' ? 'done' : 'existing');
    assert.equal(result.proof.verified, mode === 'state');
    assert.equal(result.proof.existing, true);
    assert.equal(result.proof.samples, 3);
    assert.deepEqual(result.proof.checks, sample().checks);
    assert.equal(result.candidate, undefined);
  }
});

test('fail closed on denied origins, changed pages, indeterminate goals, withdrawal and cancellation', async () => {
  const browser = { meta: () => before, readOutcome: sample };
  const denied = { ...browser, readOutcome: () => assert.fail('must not read') };
  await assert.rejects(planGoal(request, denied, before, { allowed: () => false }), { code: 'OUTCOME_SCOPE_CHANGED' });
  await assert.rejects(planGoal(request, denied, { ...before, url: 'https://other.test/' }), { code: 'OUTCOME_SCOPE_CHANGED' });
  await assert.rejects(planGoal(request, denied, before, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  for (const state of ['blocked', 'unknown', 'changing', 'loading']) {
    const result = await planGoal(request, denied, before, { stability: { state } });
    assert.equal(result.next, state === 'blocked' ? 'inspect-blocker' : 'wait');
    assert.equal(result.proof.verified, false);
  }
  await assert.rejects(planGoal(request, { ...browser, readOutcome: () => ({ ...sample(), document: 'other' }) }, before),
    { code: 'OUTCOME_SCOPE_CHANGED' });
  await assert.rejects(planGoal(request, { ...browser, meta: () => ({ ...before, pageVersion: '0:document:2' }) }, before),
    { code: 'STALE_OBSERVATION' });
  const barrier = { kind: 'access-denied', next: 'stop' };
  const blocked = await planGoal(request, { ...browser, probe: () => ({ ...scene(), accessBarrier: barrier }) },
    { ...before, title: 'Access Denied' });
  assert.equal(blocked.next, 'stop');
  assert.equal(blocked.proof.verified, false);
  let n = 0;
  const changed = await planGoal(request, { ...browser, readOutcome: () => {
    const s = sample(); if (++n === 3) s.checks[1] = { reason: 'different' }; return s;
  } }, before);
  assert.equal(changed.next, 'wait');
  assert.equal(changed.proof.verified, false);
  for (const reason of ['restricted', 'ambiguous', 'narrow-selector', 'different']) {
    const s = sample();
    s.checks[0] = { reason };
    const result = await planGoal({ ...request, outcome: { ...goal, mode: 'change' } },
      { ...browser, readOutcome: () => s }, before);
    assert.equal(result.next, 'inspect-goal');
  }
});

test('one ordered probe: exact fallback only, never act on truncated, blocked or ambiguous hints', async () => {
  const check = async (change, next, index) => {
    const s = scene();
    change(s);
    let probes = 0;
    const result = await planGoal(request, {
      meta: () => before, readOutcome: () => ({ ...sample(), checks: [sample().checks[0], { reason: 'missing' }] }),
      probe: input => { probes++; assert.equal(input.includeBlockers, true); return s; }
    }, before, { stability: { state: 'stable' } });
    assert.equal(probes, 1);
    assert.equal(result.next, next);
    assert.equal(result.proof.verified, false);
    assert.equal(result.candidate?.queryIndex, index);
    if (index !== undefined) assert.equal(result.candidate.ref, 'r' + index);
  };
  await check(() => {}, 'inspect-candidate', 0);
  await check(s => { s.matches[0].ambiguous = true; }, 'inspect-candidate', 1);
  await check(s => { s.matches[0].candidates[0].pointer = 'covered'; }, 'inspect-candidate', 1);
  await check(s => { s.matches[0].candidates[0].match = 'related'; }, 'inspect-candidate', 1);
  await check(s => { s.matches.forEach(m => m.ambiguous = true); }, 'disambiguate');
  const offscreen = s => s.matches.forEach(m => {
    m.count = 1; delete m.recommended; m.candidates[0].pointer = 'offscreen';
  });
  await check(offscreen, 'scroll-into-view');
  await check(s => { offscreen(s); s.matches.forEach(m => m.count = 2); }, 'inspect-blocker');
  await check(s => { offscreen(s); s.blockers = ['dialog']; }, 'inspect-blocker');
  await check(s => { offscreen(s); s.partialSearch = true; }, 'probe');
  await check(s => { s.partialSearch = true; }, 'probe');
  await check(s => { s.search.to = 2; s.continuation = { offset: 2 }; }, 'probe');
  await check(s => { s.warning = 'PARTIAL_DOM'; }, 'probe');
  await check(s => { s.loading = true; }, 'wait');
  await check(s => { s.blockers = ['dialog']; }, 'inspect-blocker');
  await check(s => { s.accessBarrier = { kind: 'access-denied', next: 'stop' }; }, 'stop');
});

test('plan retries only one unpinned same-document read and never reuses a sample', async t => {
  for (const mode of ['hydrate', 'pinned', 'replace', 'churn', 'revoked']) {
    const state = { ...before };
    const page = { url: () => state.url, evaluate: async () => [2, 0, 1] };
    const authorization = { scope:'profile', version:1, accountId:'test', origins:[origin],
      resourceIds:['*'], allowedActions:['read'] };
    let reads = 0;
    const browserAdapter = { page, meta: async () => ({ ...state }), dispose:async () => {},
      readOutcome: async () => {
        reads++;
        if (reads === 1 || mode === 'churn') state.pageVersion = mode === 'replace' ? '0:other:2' : '0:document:' + (1 + reads);
        return sample();
      },
      act: () => assert.fail('Planning cannot act') };
    const session = createFastSession({ page, browserAdapter,
      input:{ operationId:'test', authorization, showCursor:false },
      durable:async type => type === 'authorize'
        ? { authorization:mode === 'revoked' && reads ? { ...authorization, allowedActions:[] } : authorization }
        : { acknowledged:true } });
    t.after(() => session.dispose());
    const reply = await session.execute({ kind:'plan', operationId:'test', commandId:mode,
      authorizationVersion:1, schemaVersion:1, payload:request,
      ...(mode === 'pinned' && { pageVersion:before.pageVersion }) });
    if (mode === 'hydrate') {
      assert.equal(reply.result.next, 'done', JSON.stringify(reply));
      assert.equal(reply.result.readRetries, 1);
      assert.equal(reply.result.proof.samples, 3);
      assert.equal(reads, 4);
    } else {
      assert.equal(reply.reason, 'STALE_OBSERVATION', JSON.stringify(reply));
      assert.equal(reply.result.proof, undefined);
      assert.equal(reads, mode === 'churn' ? 2 : 1);
    }
  }
});

test('local Chrome: independent readback, one frame for alternate routes, no clicks, no private results', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><main id="record"><h1>Object A</h1><p>Before</p><button>Details</button><div id="choices"><button>Details</button></div>' +
    '<button>Search</button><div data-private>private text</div></main><script>window.hits=0;onclick=()=>hits++</script>' }));
  await page.goto(before.url);
  const adapter = createFastBrowser({ page, context: page.context() });
  t.after(() => adapter.dispose());
  const plan = async () => planGoal(request, adapter, await adapter.meta());
  const initial = await plan();
  assert.equal(initial.next, 'inspect-candidate');
  assert.equal(initial.candidate.queryIndex, 1);
  assert.equal(initial.candidate.role, 'button');
  assert.equal(initial.candidate.label, 'Search');
  assert.ok(initial.candidate.ref);
  assert.doesNotMatch(JSON.stringify(initial), /private text/);
  const scoped = async routeScope => planGoal({ ...request, routeScope }, adapter, await adapter.meta());
  const unique = await scoped('#choices');
  assert.equal(unique.candidate.queryIndex, 0);
  assert.equal(unique.candidate.label, 'Details');
  assert.equal(unique.proof.verified, false);
  for (const boundary of ['#missing', 'button']) {
    await assert.rejects(scoped(boundary), { code: 'CONTEXT_INSUFFICIENT' });
  }
  await page.evaluate(() => { document.querySelector('p').textContent = 'Ready'; });
  const done = await scoped('#choices'); // Proof is outside the route, in #record.
  assert.equal(done.next, 'done');
  assert.equal(done.proof.samples, 3);
  assert.equal(done.proof.verified, true);
  await page.evaluate(() => { document.querySelector('p').setAttribute('data-private', ''); });
  assert.equal((await plan()).next, 'inspect-goal');
  assert.equal(await page.evaluate(() => window.hits), 0);
});

test('local Chrome session: read authority, stable target, blocked state and existing proof handoff', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  for (const read of [false, true]) {
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><main id="record"><h1>Object A</h1><p>Before</p><button>Details</button></main>' }));
    await page.goto(before.url);
    const authorization = { scope: 'profile', version: 1, accountId: 'test', origins: [origin],
      resourceIds: ['*'], allowedActions: [read ? 'read' : 'navigate'] };
    const session = createFastSession({ page, context: page.context(), input: { operationId: 'test', authorization, showCursor: false },
      durable: async type => type === 'authorize' ? { authorization } : { acknowledged: true } });
    t.after(() => session.dispose());
    let sequence = 0;
    const run = () => session.execute({ kind: 'plan', operationId: 'test', commandId: 'test' + (++sequence),
      authorizationVersion: 1, schemaVersion: 1, payload: request });
    const initial = await run();
    if (!read) {
      assert.equal(initial.reason, 'BROWSE_SCOPE_REQUIRED', JSON.stringify(initial));
      assert.equal(initial.result.proof, undefined);
      continue;
    }
    assert.equal(initial.result.next, 'inspect-candidate', JSON.stringify(initial));
    assert.equal(initial.result.stability.state, 'stable');
    assert.equal(initial.result.candidate.label, 'Details');
    await page.evaluate(() => { document.querySelector('p').textContent = 'Ready'; });
    const done = await run();
    assert.equal(done.result.next, 'done', JSON.stringify(done));
    assert.equal(done.result.proof.verified, true);
    assert.equal(done.readProof, undefined);
    assert.equal(done.result.verification, undefined);
    await page.evaluate(() => {
      const modal = document.createElement('dialog');
      modal.textContent = 'Confirm';
      document.body.append(modal);
      modal.showModal();
    });
    const blocked = await run();
    assert.equal(blocked.result.next, 'inspect-blocker', JSON.stringify(blocked));
    assert.equal(blocked.result.proof.verified, false);
    assert.equal(blocked.result.candidate, undefined);
  }
});
