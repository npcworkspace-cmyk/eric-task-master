import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFastSession, runFastSession, validateFastCommand } from '../src/runtime/fast-session.mjs';
import { removeTestTree } from './test-fs.mjs';

function harness(options = {}) {
  const records = [];
  const effects = [];
  const page = {};
  const state = { pageId: 'page-1', pageVersion: 'v1', url: 'http://fixture.test/social', title: 'fixture' };
  let onControl;
  const authorization = { version: 1, accountId: 'acct-1', resourceIds: ['res-1'], origins: ['http://fixture.test'], allowedActions: ['click', 'fill', 'navigate', 'read', 'locate'], expiresAt: new Date(Date.now() + 60000).toISOString() };
  const browser = {
    page, unsafe: null,
    meta: async () => ({ ...state }),
    observe: async () => ({ ...state, items: [], total: 0 }),
    condition: async (condition) => condition.text !== 'fail',
    identity: async () => ({ accountId: 'acct-1', resourceId: 'res-1' }),
    act: async (action) => { effects.push(action.actionId); state.pageVersion = `v${effects.length + 1}`; await options.act?.(action); },
    read: async () => 'fixture text', invalidate: () => { state.pageVersion += '-invalidate'; },
    clearUnsafe: () => { browser.unsafe = null; }, dispose: async () => {},
    ...options.browser
  };
  const runtime = {
    page, browserAdapter: browser,
    outputDir: options.outputDir,
    input: { operationId: 'op-1', authorization, identity: { account: { selector: '#account' } } },
    signal: new AbortController().signal,
    durable: async (type, payload) => {
      records.push({ type, payload });
      if (type === 'authorize') { options.authorize?.(payload); return { authorization: options.authorization || authorization, mode: 'operations' }; }
      return options.durable?.(type, payload) || { acknowledged: true };
    },
    onControl(fn) { onControl = fn; return () => {}; }
  };
  const session = createFastSession(runtime);
  const command = (kind, payload, extra = {}) => ({ schemaVersion: 1, commandId: `cmd-${records.length}-${kind}`, operationId: 'op-1', authorizationVersion: 1, ...state, kind, payload, ...extra });
  const batch = (extra = {}) => command('batch', { preconditions: [{ target: { selector: '#proof' }, text: 'pass' }], stopConditions: [], actions: [{ actionId: 'a1', type: 'click', target: { selector: '#save' } }], verify: [{ target: { selector: '#proof' }, text: 'pass' }], ...extra });
  return { session, records, effects, browser, state, runtime, command, batch, control: (value) => onControl(value) };
}

function profileHarness(t, options) {
  const h = harness(options);
  t.after(() => h.session.dispose());
  Object.assign(h.runtime.input.authorization, { scope: 'profile', resourceIds: ['*'], allowedActions: ['*'] });
  return h;
}

test('read tools authorize each side of a page read exactly once', async t => {
  for (const profile of [true, false]) {
    const h = profile ? profileHarness(t) : harness();
    if (!profile) t.after(() => h.session.dispose());
    let pages, identities;
    const { meta, identity } = h.browser;
    h.browser.meta = () => { pages++; return meta(); };
    h.browser.identity = () => { identities++; return identity(); };
    h.browser.probe = () => h.browser.observe();
    for (const [kind, payload] of [['observe', {}], ['find', { role: 'button' }], ['probe', { queries: ['Save'] }],
      ['wait', { condition: { target: { selector:'#status' }, text:'ready' } }]]) {
      pages = identities = 0;
      const before = h.records.length;
      const reply = await h.session.execute(h.command(kind, payload));
      assert.equal(reply.status, 'confirmed', kind + ': ' + reply.reason);
      const approvals = h.records.slice(before).filter(r => r.type === 'authorize').length;
      assert.deepEqual([pages, identities, approvals], profile ? [2, 0, 2] : [2, 2, 4], kind);
    }
  }
});

test('a decision event or find cannot hand back a different SPA address as the observed scene', async t => {
  const h = profileHarness(t, { durable(type, payload) {
    if (type === 'event' && payload.type === 'decision.required') h.state.url += '/other';
  } });
  const result = await h.session.execute(h.command('observe', { requestDecision: { summary:'review' } }));
  assert.equal(result.reason, 'STALE_OBSERVATION');
  const original = h.browser.observe;
  h.browser.observe = async () => {
    const scene = await original();
    h.state.url += '/new';
    return scene;
  };
  assert.equal((await h.session.execute(h.command('find', { role:'button' }))).reason, 'STALE_OBSERVATION');
});

test('a delayed wait reauthorizes before polling the next document', async t => {
  let polls = 0;
  const h = profileHarness(t, { browser: {
    condition: async () => ++polls > 1,
    waitForChange: async () => { h.runtime.input.authorization.revokedAt = new Date().toISOString(); }
  } });
  const reply = await h.session.execute(h.command('wait', {
    condition: { target: { selector:'#ready' }, state:'visible' }, pollMs:25
  }));
  assert.equal(reply.reason, 'AUTHORIZATION_EXPIRED');
  assert.equal(polls, 1);
});

test('a malformed expiry at action authorization never dispatches the action', async t => {
  const h = profileHarness(t, { authorize(request) {
    if (request.primitive) h.runtime.input.authorization.expiresAt = 'not-a-date';
  } });
  await h.session.execute(h.command('observe', {}));
  const reply = await h.session.execute(h.batch());
  assert.equal(reply.reason, 'AUTHORIZATION_EXPIRED');
  assert.deepEqual(h.effects, []);
});

test('a completed verification cannot release a later manual pause', async t => {
  const h = profileHarness(t);
  h.state.pageVersion = '1:doc:0';
  const request = await h.session.execute(h.command('verification-request', {}));
  const payload = { requestId: request.result.requestId, userConfirmed: true, reason: 'manual review complete' };
  const result = await h.session.execute(h.command('verification-handback', payload));
  assert.equal(result.result.ready, true);
  assert.equal(h.session.automationPaused, false);
  h.control({ action: 'pause' });
  for (const kind of ['verification-wait', 'verification-handback']) {
    await h.session.execute(h.command(kind, payload));
    assert.equal(h.session.automationPaused, true);
  }
  assert.equal(h.records.filter(r => r.type === 'verification' && r.payload.phase === 'handback').length, 1);
});

test('a human-only verification wait wakes on expiry and leaves the page locked', async t => {
  const h = profileHarness(t);
  const request = await h.session.execute(h.command('verification-request', { timeoutMs:50 }));
  assert.equal(request.status, 'confirmed');
  const reply = await h.session.execute(h.command('verification-wait', {
    requestId: request.result.requestId, timeoutMs:500
  }));
  assert.equal(reply.result.state, 'timed-out');
  assert.equal(reply.result.locked, true);
  assert.equal(h.session.automationPaused, true);
});

test('the page lease covers the terminal result ACK even before a lost commit is reported', async t => {
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = profileHarness(t, { durable(type, payload) {
    if (type === 'command-result' && payload.commandId === 'first') {
      pending.resolve();
      return release.promise;
    }
  } });
  const first = h.session.execute(h.command('observe', {}, { commandId: 'first' }));
  await pending.promise;
  const second = h.session.execute(h.command('observe', {}));
  release.reject(new Error('lost ACK'));
  const [a, b] = await Promise.allSettled([first, second]);
  assert.equal(a.reason?.code, 'COMMAND_RESULT_UNKNOWN');
  assert.equal(b.reason?.code, 'PAGE_BUSY');
  assert.equal(h.records.filter(r => r.type === 'command-result').length, 1);
});

test('browse is explicit, idempotent and cannot silently reclassify normal or guarded actions', async t => {
  const h = harness(); t.after(() => h.session.dispose());
  const click = { type: 'click', target: { ref: 'r1' } };
  const command = h.command('browse', { actions: [click] });
  assert.equal(validateFastCommand(h.batch()).payload.actions[0].effect, true);
  assert.equal(validateFastCommand(validateFastCommand(command)).payload.actions[0].effect, false);
  assert.throws(() => validateFastCommand(h.batch({ browse: true })), { code: 'INVALID_BROWSE_ACTION' });
  for (const change of [{ effect: true }, { interaction: {} }, { preflightId: 'id' }, { type: 'upload' }, { target: { x: 1, y: 2 } }]) {
    assert.throws(() => validateFastCommand(h.command('browse', { actions: [{ ...click, ...change }] })), { code: 'INVALID_BROWSE_ACTION' });
  }
  assert.equal((await h.session.execute(command)).reason, 'BROWSE_SCOPE_REQUIRED');
  assert.deepEqual(h.effects, []);
});

test('browse retries only the metadata read across a delayed navigation', async t => {
  const h = profileHarness(t);
  h.state.pageVersion = '1:doc:0';
  await h.session.execute(h.command('observe', {}));
  let reads = 0;
  h.browser.act = async action => h.effects.push(action.actionId);
  h.browser.meta = async () => {
    if (h.effects.length && ++reads === 1) throw Object.assign(Error('transition'), { code: 'OBSERVATION_UNAVAILABLE' });
    if (reads > 2) h.state.url = 'http://fixture.test/arrived';
    return { ...h.state };
  };
  const reply = await h.session.execute(h.command('browse', { actions: [{ type: 'click', target: { ref: 'r1' } }] }));
  assert.equal(reply.status, 'confirmed', reply.reason);
  assert.equal(reply.result.transition, 'page-changed');
  assert.equal(reply.result.observation.url, 'http://fixture.test/arrived');
  assert.equal(h.effects.length, 1);
});

test('transient browse read failures recover within a single dispatch, without retrying authority errors', async t => {
  for (const error of ['OBSERVATION_UNAVAILABLE', 'AUTHORIZATION_CHANGED']) {
    const h = profileHarness(t);
    await h.session.execute(h.command('observe', {}));
    let reads = 0;
    h.browser.observe = async () => {
      if (!reads++) throw Object.assign(new Error('loading'), { code: error });
      return { ...h.state, items: [], total: 0 };
    };
    const r = await h.session.execute(h.command('browse', { actions: [{ type: 'navigate', value: h.state.url }] }));
    if (error === 'OBSERVATION_UNAVAILABLE') assert.equal(r.status, 'confirmed');
    else assert.equal(r.reason, error);
    assert.equal(h.effects.length, 1);
  }
});

test('a late native click obstruction remains visible without inferring safe redelivery', async t => {
  const h = profileHarness(t);
  await h.session.execute(h.command('observe', {}));
  h.browser.act = async () => { throw Object.assign(Error('layer intercepts pointer events'), {name:'TimeoutError'}); };
  const r = await h.session.execute(h.command('browse', {actions:[{type:'click',target:{ref:'r1'}}]}));
  assert.equal(r.status, 'stopped');
  assert.equal(r.result.details.pointer, 'covered');
  assert.equal(r.result.details.next, 'inspect-blocker');
  assert.equal(r.result.details.doNotReplay, true);
  assert.notEqual(r.result.details.dispatched, false);
});

test('a slow document root gets a bounded grace period without repeating the navigation', async t => {
  const h = profileHarness(t);
  await h.session.execute(h.command('observe', {}));
  const observe = h.browser.observe;
  let reads = 0;
  h.browser.observe = async opts => {
    if (++reads <= 5) throw Object.assign(Error('no root'), { code: 'OBSERVATION_UNAVAILABLE', details: { cause: 'DOCUMENT_NOT_READY' } });
    return observe(opts);
  };
  const r = await h.session.execute(h.command('browse', { actions: [{ type: 'navigate', value: h.state.url }] }));
  assert.equal(r.status, 'confirmed', r.reason);
  assert.equal(r.result.readRetries, 5);
  assert.equal(h.effects.length, 1);
});

test('a missing body after all polls gets one bounded browser event, not another dispatch', async t => {
  const h = profileHarness(t);
  await h.session.execute(h.command('observe', {}));
  const observe = h.browser.observe;
  let events = 0;
  h.browser.page.waitForLoadState = async (state, {timeout}) => {
    assert.equal(state, 'domcontentloaded');
    assert.ok(timeout > 0 && timeout <= 2000);
    events++;
  };
  h.browser.observe = async opts => {
    if (!events) throw Object.assign(Error('root missing'), {code:'OBSERVATION_UNAVAILABLE', details:{cause:'DOCUMENT_NOT_READY'}});
    return observe(opts);
  };
  const r = await h.session.execute(h.command('browse', { actions: [{ type: 'navigate', value: h.state.url }] }));
  assert.equal(r.status, 'confirmed', r.reason);
  assert.equal(r.result.readRetries, 7);
  assert.equal(events, 1);
  assert.equal(h.effects.length, 1);
});

test('browse read budget starts on late failure; a dispatched action is never replayed', async t => {
  for (const recovers of [true, false]) {
    const h = profileHarness(t);
    await h.session.execute(h.command('observe', {}));
    const observe = h.browser.observe;
    let reads = 0;
    h.browser.observe = async opts => {
      if (!reads++ && recovers) await new Promise(resolve => setTimeout(resolve, 600));
      if (opts.scope === 'main' || recovers && reads > 1) return observe();
      throw Object.assign(Error('context destroyed'), { code: 'OBSERVATION_UNAVAILABLE' });
    };
    const r = await h.session.execute(h.command('browse', { actions: [{ type: 'navigate', value: h.state.url }] }));
    assert.equal(r.status, recovers ? 'confirmed' : 'stopped');
    assert.equal(h.effects.length, 1);
    if (recovers) assert.equal(r.result.readRetries, 1);
    else {
      assert.ok(r.result.readRetries > 0 && r.result.readRetries <= 4);
      assert.equal(r.reason, 'OBSERVATION_UNAVAILABLE');
      assert.deepEqual(r.result.delivery, { actionId: h.effects[0], actionType: 'navigate', dispatched: true, doNotReplay: true, next: 'inspect-current-page' });
      assert.equal(r.observation.diagnosticScope, 'main');
      assert.equal(r.result.outcome, undefined);
      assert.deepEqual(h.records.findLast(e => e.type === 'command-result').payload.result.delivery, r.result.delivery);
    }
  }
});

test('browse preserves dispatch on interrupted metadata but never on a subsequent rejected gesture', async t => {
  for (const failRead of [true, false]) {
    const h = profileHarness(t);
    await h.session.execute(h.command('observe', {}));
    const meta = h.browser.meta;
    h.browser.meta = async () => {
      if (failRead && h.effects.length) throw Object.assign(Error('loading'), { code: 'OBSERVATION_UNAVAILABLE' });
      return meta();
    };
    h.browser.validateAction = async (_, ms, options) => {
      assert.equal(options.browse, true);
      if (h.effects.length) throw Object.assign(Error('blocked'), { code: 'TARGET_NOT_ACTIONABLE' });
    };
    const actions = ['a', 'b'].map(v => ({ type: 'fill', target: { selector: '#search' }, value: v }));
    const r = await h.session.execute(h.command('browse', { actions }));
    assert.equal(r.reason, failRead ? 'OBSERVATION_UNAVAILABLE' : 'TARGET_NOT_ACTIONABLE');
    assert.equal(h.effects.length, 1);
    assert.equal(r.result.delivery?.dispatched, failRead ? true : undefined);
    assert.equal(r.result.details?.dispatched, failRead ? true : undefined);
    if (!failRead) assert.deepEqual(r.result.priorDelivery, { actionIds: [h.effects[0]], doNotReplay: true });
  }
});

test('a completed gesture remains visible when its deadline expires during dispatch', async t => {
  const h = profileHarness(t, { act: () => new Promise(resolve => setTimeout(resolve, 180)) });
  await h.session.execute(h.command('observe', {}));
  const r = await h.session.execute(h.command('browse', { timeoutMs: 100, actions: [{ type: 'click', target: { ref: 'r1' } }] }));
  assert.equal(r.reason, 'CONDITION_TIMEOUT');
  assert.equal(r.result.delivery.doNotReplay, true);
  assert.equal(r.result.progress.next, 'inspect-current-page');
  assert.equal(h.effects.length, 1);
});

test('redaction does not invent a navigation or hide a changed destination, and invalid selectors do not retry', async t => {
  for (const scenario of ['stable', 'changed', 'invalid']) {
    const h = profileHarness(t);
    h.state.url += '?token=privateFixtureA';
    await h.session.execute(h.command('observe', {}));
    let reads = 0;
    h.browser.observe = async () => {
      reads++;
      if (scenario === 'invalid') throw Object.assign(Error('invalid'), { code: 'OBSERVATION_UNAVAILABLE', details: { cause: 'INVALID_SELECTOR' } });
      if (scenario === 'changed' && reads === 1) h.state.url = h.state.url.replace('privateFixtureA', 'privateFixtureB');
      return { ...h.state, url: 'http://fixture.test/social?token=[REDACTED]', items: [], total: 0 };
    };
    const r = await h.session.execute(h.command('browse', { actions: [{ type: 'navigate', value: 'http://fixture.test/social' }] }));
    assert.equal(r.status, scenario === 'invalid' ? 'stopped' : 'confirmed');
    assert.equal(r.result.readRetries, scenario === 'changed' ? 1 : undefined);
    assert.doesNotMatch(JSON.stringify(r), /privateFixture/);
    assert.equal(h.effects.length, 1);
  }
});

test('identical scene failures advise route change but do not lock a recovered or narrower inspection', async t => {
  const h = profileHarness(t);
  const read = scope => h.session.execute(h.command('observe', { scope }));
  const observe = h.browser.observe;
  const broken = async () => { throw Object.assign(Error('loading'), { code: 'OBSERVATION_UNAVAILABLE' }); };
  h.browser.observe = broken;
  assert.equal((await read()).result.progress.attempts, 1);
  assert.equal((await read()).result.progress.next, 'change-route-or-stop');
  assert.equal((await read('h1')).result.progress.attempts, 1);
  assert.equal((await read()).result.progress.remaining, 0);
  h.browser.observe = observe;
  assert.equal((await read()).status, 'confirmed');
  h.browser.observe = broken;
  assert.equal((await read()).result.progress.attempts, 1);
});

test('outcome contract rejects invalid, sensitive and cross-tab requests before the browser runs', t => {
  const h = profileHarness(t);
  const origin = new URL(h.state.url).origin;
  const actions = [{ type: 'click', target: { ref: 'r1' } }];
  const check = { selector: 'h1', text: 'Ready' };
  const outcome = { id: 'inspect', origin, checks: [check] };
  for (const overrides of [{ checks: [] }, { checks: [check, check] }, { timeoutMs: 10 }, { origin: origin + '/other' },
    { mode: 'ambiguous' }, { checks: [{ selector: 'h1', text: 'token=secret' }] }, { checks: [{ ...check, contains: 'R' }] },
    { checks: [{ ...check, text: ' ' }] }, { checks: [{ ...check, selector: '*' }] }, { script: true }]) {
    assert.throws(() => validateFastCommand(h.command('browse', { actions, outcome: { ...outcome, ...overrides } })), { code: 'INVALID_OUTCOME' });
  }
  for (const a of [{ ...actions[0], pageId: 'another' }, { type: 'new-tab', value: origin }]) {
    assert.throws(() => validateFastCommand(h.command('browse', { actions: [a], outcome })), { code: 'INVALID_OUTCOME' });
  }
  assert.throws(() => validateFastCommand(h.batch({ outcome })), { code: 'INVALID_OUTCOME' });
  assert.deepEqual(h.effects, []);
});

test('outcome refuses late, disappearing and same-origin unauthorized evidence', async t => {
  for (const scenario of ['late', 'gone', 'forbidden']) {
    const h = profileHarness(t);
    h.state.pageVersion = '1:doc:1';
    const allowed = h.state.url;
    h.runtime.input.authorization.resourceIds = [allowed];
    await h.session.execute(h.command('observe', {}));
    let sampled = 0, vanished = false;
    h.browser.act = async action => h.effects.push(action.actionId);
    h.browser.readOutcome = async (goal, url) => {
      assert.equal(url, allowed);
      const after = h.effects.length === 1;
      if (after && scenario === 'late') await new Promise(resolve => setTimeout(resolve, 120));
      if (after && scenario === 'forbidden') h.state.url = allowed + '/other';
      sampled++;
      return { pageId: h.state.pageId, url, document: 'doc', checks: [
        after && !vanished ? { matched: true, text: 'Ready' } : { reason: 'different' }
      ] };
    };
    h.browser.observe = async () => {
      vanished = scenario === 'gone';
      return { ...h.state, items: [], total: 0 };
    };
    const r = await h.session.execute(h.command('browse', { actions: [{ type: 'click', target: { ref: 'r1' } }],
      outcome: { id: 'test', origin: new URL(allowed).origin, checks: [{ selector: 'h1', text: 'Ready' }], timeoutMs: scenario === 'late' ? 100 : 500 } }));
    assert.equal(r.reason, scenario === 'forbidden' ? 'OUTCOME_SCOPE_CHANGED' : 'OUTCOME_UNVERIFIED', JSON.stringify(r));
    assert.equal(sampled, scenario === 'gone' ? 4 : 2);
    assert.equal(h.effects.length, 1);
  }
});

test('nextProbe overlaps only geometry with outcome proof; changed and blocked scenes cannot reuse it', async t => {
  for (const scenario of ['stable','revision','cover','failure','stalled','proof-lost']) {
    const h = profileHarness(t);
    h.state.pageVersion = '1:doc:1';
    await h.session.execute(h.command('observe', {}));
    const calls = [];
    let proofs = 0;
    h.browser.act = async action => h.effects.push(action.actionId);
    h.browser.page.url = () => h.state.url;
    h.browser.page.evaluate = async () => {
      if (!h.effects.length) return [2,0];
      calls.push('layout-' + proofs);
      if (proofs === 1 && scenario === 'stalled') return new Promise(() => {});
      if (proofs === 1 && scenario === 'failure') throw Error('renderer unavailable');
      return [2, Number(proofs > 1 && scenario === 'cover')];
    };
    h.browser.readOutcome = async (_, url) => {
      if (h.effects.length) {
        calls.push('proof-' + (++proofs));
        if (proofs === 2 && scenario === 'revision') h.state.pageVersion = '1:doc:2';
      }
      return { pageId:h.state.pageId, url, document:'doc', checks:[
        proofs && !(proofs === 3 && scenario === 'proof-lost') ? { matched:true, text:'Done' } : { reason:'different' }
      ] };
    };
    h.browser.observe = async () => {
      calls.push('observe');
      return { ...h.state, items:[], total:0, matches:[{recommended:'r1'}] };
    };
    const r = await h.session.execute(h.command('browse', {
      actions:[{type:'click',target:{ref:'r1'}}], nextProbe:{ queries:['Next'] },
      outcome:{ id:'done',origin:'http://fixture.test',checks:[{selector:'h1',text:'Done'}] }
    }));
    assert.equal(h.effects.length,1);
    assert.deepEqual(calls.slice(0,3),['proof-1','layout-1','proof-2']);
    assert.equal(proofs,3);
    if (scenario === 'proof-lost') { assert.equal(r.reason,'OUTCOME_UNVERIFIED'); continue; }
    assert.equal(r.status,'confirmed',r.reason);
    assert.equal(r.result.outcome.samples,3);
    const {stability,matches} = r.result.observation;
    assert.equal(stability.state,scenario === 'cover' ? 'blocked' : scenario === 'stalled' ? 'unknown' : 'stable');
    assert.equal(matches[0].recommended, stability.state === 'stable' ? 'r1' : undefined);
    const freshSamples = calls.filter(c => c === 'layout-2').length;
    if (scenario === 'stable' || scenario === 'stalled') assert.equal(freshSamples, scenario === 'stable' ? 1 : 0);
    else assert.ok(freshSamples >= 2, `${scenario} must sample fresh geometry twice; an early timer can require another sample`);
    assert.deepEqual(calls.slice(-2),['observe','proof-3']);
  }
});

test('failed final proof consumes the route budget; read-only probes never claim a gesture', async t => {
  for (const readOnly of [false, true]) {
    const h = profileHarness(t);
    h.state.pageVersion = '1:doc:0';
    await h.session.execute(h.command('observe', {}));
    let success = false;
    h.browser.act = async action => { h.effects.push(action.actionId); success = true; };
    h.browser.observe = async () => { success = false; return { ...h.state, items: [], total: 0 }; };
    h.browser.readOutcome = async (_, url) => ({ pageId: h.state.pageId, url, document: 'doc',
      checks: [success ? { matched: true, text: 'Done' } : { reason: 'different' }] });
    const outcome = { id: 'flash', origin: 'http://fixture.test', checks: [{ selector: 'h1', text: 'Done' }], timeoutMs: 200 };
    const run = () => h.session.execute(h.command('browse', { actions: [{ type: readOnly ? 'read' : 'click', target: { ref: 'r1' } }], outcome }));
    for (let i = 1; i <= 2; i++) {
      const r = await run();
      assert.equal(r.reason, 'OUTCOME_UNVERIFIED');
      assert.equal(r.result.details.dispatched, !readOnly);
      assert.equal(r.result.progress.attempts, i);
    }
    assert.equal((await run()).reason, 'NO_PROGRESS');
    assert.equal(h.effects.length, readOnly ? 0 : 2);
  }
});

test('unchanged browse clicks cannot turn into an unbounded loop or business success', async t => {
  const h = profileHarness(t);
  h.state.pageVersion = '1:doc:42';
  h.browser.act = async action => {
    h.effects.push(action.actionId);
    h.state.pageVersion = (1 + h.effects.length) + ':doc:42';
  };
  await h.session.execute(h.command('observe', {}));
  const click = () => h.session.execute(h.command('browse', { actions: [{ type: 'click', target: { ref: 'r1' } }] }));
  const first = await click();
  assert.equal(first.result.transition, 'same-document');
  assert.equal(first.result.progress.reason, 'no-visible-transition');
  assert.equal(first.result.verification.businessResultVerified, false);
  assert.equal((await click()).result.progress.remaining, 0);
  assert.equal((await click()).reason, 'NO_PROGRESS');
  assert.equal(h.effects.length, 2);
});

test('two misses stop identical actions and finds, not a different route or a corrected page', async t => {
  const h = profileHarness(t);
  h.state.pageVersion = '1:doc:0';
  let attempts = 0;
  h.browser.validateAction = async action => {
    if (action.target.ref !== 'r1') return;
    attempts++;
    throw Object.assign(Error('covered'), { code: 'TARGET_NOT_ACTIONABLE' });
  };
  const find = query => h.session.execute(h.command('find', { query }));
  const click = ref => h.session.execute(h.command('browse', { actions: [{ type: 'click', target: { ref },
    expected: { selector: '#menu', state: 'visible' } }] }));
  assert.equal((await find('open')).result.progress.remaining, 1);
  assert.equal((await find(' OPEN ')).result.progress.remaining, 0);
  assert.equal((await find('open')).reason, 'NO_PROGRESS');
  assert.equal((await find('alternative')).result.progress.remaining, 1);
  assert.equal((await click('r1')).result.progress.remaining, 1);
  h.state.pageVersion = '2:doc:15';
  assert.equal((await click('r1')).result.progress.remaining, 0);
  await h.session.execute(h.command('observe', {}));
  assert.equal((await click('r1')).reason, 'NO_PROGRESS');
  assert.equal(attempts, 2);
  assert.equal((await click('r2')).status, 'confirmed');
  assert.equal((await click('r1')).result.progress.remaining, 1);
  assert.equal(attempts, 3);
});

test('a failed scene allows only a scoped bare navigation from the same readable origin and document', async t => {
  for (const scenario of ['ok', 'unsafe-target', 'wrong-origin', 'new-document', 'handback']) {
    const h = profileHarness(t);
    const observe = h.browser.observe;
    await h.session.execute(h.command('observe', {}));
    h.browser.observe = async () => { throw Object.assign(Error('unavailable'), { code: 'OBSERVATION_UNAVAILABLE' }); };
    const read = await h.session.execute(h.command('observe', {}));
    assert.equal(read.result.recovery, 'navigate-only');
    const action = { type: 'navigate', value: 'http://fixture.test/next' };
    if (scenario === 'handback') { h.control({ action: 'takeover' }); h.control({ action: 'resume' }); }
    if (scenario === 'new-document') h.state.pageVersion = 'v2';
    if (scenario === 'wrong-origin') action.value = 'http://not-allowed.test/';
    if (scenario === 'unsafe-target') action.target = { ref: 'r7' };
    h.browser.observe = observe;
    const next = await h.session.execute(h.command('batch', { actions: [action] }));
    assert.equal(next.status, scenario === 'ok' ? 'confirmed' : 'stopped', scenario + ': ' + next.reason);
    assert.equal(h.effects.length, scenario === 'ok' ? 1 : 0);
  }
});

test('a late local transition extends readback without repeating the action', async t => {
  let changedAt;
  const h = harness({
    act: async () => { changedAt = performance.now() + 5250; },
    browser: { condition: async predicate => predicate.selector === '#ready' && performance.now() >= changedAt }
  });
  t.after(() => h.session.dispose());
  await h.session.execute(h.command('observe', {}));
  const actions = [{ actionId: 'wait-once', type: 'click', target: { selector: '#go' },
    effect: false, expected: { selector: '#ready', state: 'visible' } }];
  const reply = await h.session.execute(h.batch({ timeoutMs: 9000, preconditions: [], verify: [], actions }));
  assert.equal(reply.status, 'confirmed');
  assert.equal(reply.result.actions[0].expectedMatched, true);
  assert.deepEqual(h.effects, ['wait-once']);
});

test('a background click uses spare budget only when allowed; an explicit group deadline still wins', async t => {
  const timeouts = [];
  const h = harness({ browser: {
    act: async (_action, ms) => timeouts.push(ms),
    condition: async () => true
  } });
  t.after(() => h.session.dispose());
  for (const [effect, timeoutMs] of [[false, 20000], [false, 4500], [true, 20000]]) {
    await h.session.execute(h.command('observe', {}));
    const actions = [{ actionId: 'click-' + timeouts.length, type: 'click', target: { selector: '#go' },
      effect, expected: { selector: '#ready', state: 'visible' } }];
    const r = await h.session.execute(h.batch({ timeoutMs, actions }));
    assert.equal(r.status, 'confirmed', r.reason);
  }
  assert.ok(timeouts[0] > 10000 && timeouts[0] <= 18000);
  assert.ok(timeouts[1] > 0 && timeouts[1] < 4500);
  assert.equal(timeouts[2], 10000);
});

test('versioned commands reject oversized groups and missing safety conditions', () => {
  assert.throws(() => validateFastCommand({ schemaVersion: 1, commandId: 'c', kind: 'batch', payload: { actions: [] } }), { code: 'INVALID_COMMAND' });
});

for (const failure of [false, true]) {
  test(`opt-in receipt timing remains separate from the ${failure ? 'unacknowledged' : 'acknowledged'} result`, async (t) => {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-receipt-timing-'));
    const ackFailure = Object.assign(new Error('private detail omitted from timing'), { code: 'FIXTURE_ACK_FAILED' });
    const h = harness({ outputDir, durable: async (type, payload) => {
      if (type !== 'command-result' || !payload.diagnostics) return;
      assert.equal((await readdir(outputDir)).includes(payload.diagnostics.receiptTimingRef), false);
      if (failure) throw ackFailure;
    } });
    t.after(async () => { await h.session.dispose(); await removeTestTree(outputDir); });
    const plain = await h.session.execute(h.command('observe', {}));
    assert.equal(plain.diagnostics, undefined);
    assert.deepEqual(await readdir(outputDir), []);

    const requested = h.command('observe', { diagnostics: true });
    if (failure) {
      await assert.rejects(h.session.execute(requested), { code: 'COMMAND_RESULT_UNKNOWN' });
      assert.equal(h.session.unresolved, true);
    } else assert.equal((await h.session.execute(requested)).status, 'confirmed');
    const result = h.records.filter(({ type, payload }) => type === 'command-result' && payload.commandId === requested.commandId);
    assert.equal(result.length, 1, 'diagnostics never persist another result');
    const { diagnostics } = result[0].payload;
    const legacy = JSON.parse(await readFile(path.join(outputDir, diagnostics.evidenceRef), 'utf8'));
    assert.equal(legacy.recordedThrough, 'pre-result-commit');
    assert.ok(!legacy.stages.some(({ stage }) => stage === 'result-commit'));
    assert.ok(legacy.stages.some(({ stage, event }) => stage === 'page-check' && event === 'end'));
    const raw = await readFile(path.join(outputDir, diagnostics.receiptTimingRef), 'utf8');
    assert.ok(!raw.includes('http://fixture.test') && !raw.includes('private detail'));
    const completed = JSON.parse(raw);
    assert.equal(completed.recordedThrough, failure ? 'result-commit-unacknowledged' : 'result-commit-ack');
    const stage = completed.stages.find(({ stage, event }) => stage === 'result-commit' && event === (failure ? 'fail' : 'end'));
    assert.ok(Number.isFinite(stage?.elapsedMs) && stage.elapsedMs >= 0);
    assert.ok(!(await readdir(outputDir)).some(name => name.endsWith('.partial')));
  });
}

test('every declared condition is validated before any batch action can run', async (t) => {
  const h = harness(); t.after(() => h.session.dispose());
  await h.session.execute(h.command('observe', {}));
  const malformed = { target: { selector: '#checkbox' }, cheked: true };
  const cases = [
    { preconditions: [malformed] }, { stopConditions: [malformed] }, { verify: [malformed] },
    ...['preconditions', 'guard', 'expected'].map(field => ({ actions: [
      { actionId: 'first', type: 'click', target: { selector: '#save' } },
      { actionId: 'later', type: 'click', target: { selector: '#save' }, [field]: field === 'preconditions' ? [malformed] : malformed }
    ] })),
    { actions: [{ actionId: 'first', type: 'click', target: { selector: '#save' } }, { actionId: 'wait', type: 'wait', value: { condition: malformed } }] }
  ];
  for (const payload of cases) await assert.rejects(h.session.execute(h.batch(payload)), { code: 'INVALID_CONDITION' });
  assert.equal(h.effects.length, 0);
  assert.equal(h.records.some(record => record.type === 'action'), false);
});

for (const type of ['read', 'locate', 'wait']) {
  test(`${type} does not skip its declared expected condition`, async (t) => {
    const h = harness(); t.after(() => h.session.dispose());
    await h.session.execute(h.command('observe', {}));
    const action = { actionId: `checked-${type}`, type, target: { selector: '#proof' },
      ...(type === 'wait' ? { value: { condition: { target: { selector: '#ready' }, text: 'pass' } } } : {}),
      expected: { target: { selector: '#proof' }, text: 'fail' } };
    const result = await h.session.execute(h.batch({ actions: [action], verify: [], timeoutMs: 35 }));
    assert.equal(result.status, 'stopped'); assert.equal(result.reason, 'CONDITION_TIMEOUT');
    assert.equal(h.effects.length, 0);
    assert.equal(h.session.unresolved, false);
  });
}

test('actual action expected readback is recorded without inventing unchecked group proof', async (t) => {
  const h = harness(); t.after(() => h.session.dispose());
  h.browser.condition = async (condition) => condition.text === 'new result' ? h.effects.length > 0 : condition.text !== 'fail';
  await h.session.execute(h.command('observe', {}));
  const reply = await h.session.execute(h.batch({ verify: [], actions: [
    { actionId: 'verified-save', type: 'click', target: { selector: '#save' }, expected: { target: { selector: '#proof' }, text: 'new result' } }
  ] }));
  assert.equal(reply.status, 'confirmed'); assert.equal(reply.result.actions[0].expectedMatched, true);
  assert.equal(reply.result.verification.actionExpectedMatched, 1);
  assert.equal(reply.result.verification.businessResultVerified, true);
  assert.equal(reply.result.verification.groupMatched, undefined);
  const saved = h.records.filter(record => record.type === 'action' && record.payload.status === 'confirmed').at(-1).payload;
  assert.equal(saved.verification.expectedMatched, true); assert.equal(saved.verification.method, 'readback');
});

test('one checked effect does not claim readback verification for another unchecked effect', async (t) => {
  const h = harness(); t.after(() => h.session.dispose());
  h.browser.condition = async (condition) => condition.text === 'new result' ? h.effects.length > 0 : condition.text !== 'fail';
  await h.session.execute(h.command('observe', {}));
  const reply = await h.session.execute(h.batch({ verify: [], actions: [
    { actionId: 'checked', type: 'click', target: { selector: '#save' }, expected: { target: { selector: '#proof' }, text: 'new result' } },
    { actionId: 'unchecked', type: 'click', target: { selector: '#other' } }
  ] }));
  assert.equal(reply.status, 'confirmed'); assert.equal(reply.result.verification.matched, true);
  assert.equal(reply.result.verification.businessResultVerified, false);
  const saved = h.records.filter(record => record.type === 'action' && record.payload.status === 'confirmed').map(record => record.payload);
  assert.equal(saved[0].verification.businessResultVerified, true);
  assert.equal(saved[1].verification.businessResultVerified, false);
});

test('a previously satisfied UI result never proves a newly dispatched effect', async (t) => {
  const h = harness(); t.after(() => h.session.dispose());
  await h.session.execute(h.command('observe', {}));
  const expected = { selector: '#already-visible', text: 'pass' };
  const reply = await h.session.execute(h.batch({ verify: [expected], actions: [
    { actionId: 'existing-status', type: 'click', target: { selector: '#save' }, expected }
  ] }));
  assert.equal(reply.status, 'confirmed');
  assert.equal(reply.result.verification.businessResultVerified, false);
  assert.equal(reply.result.verification.alreadySatisfiedActions, 1);
  assert.deepEqual(h.effects, ['existing-status']);
  const result = h.records.find(({ type, payload }) => type === 'action' && payload.status === 'confirmed').payload.verification;
  assert.equal(result.matchedBeforeAction, true);
  assert.equal(result.method, 'already-satisfied');
});

test('persistent commands reuse one browser and durable initiated ACK precedes the effect', async () => {
  const h = harness({ act: async () => { assert.equal(h.records.filter((r) => r.type === 'action').at(-1).payload.status, 'initiated'); } });
  await h.session.execute(h.command('observe', {}));
  const reply = await h.session.execute(h.batch());
  assert.equal(reply.status, 'confirmed');
  assert.deepEqual(h.effects, ['a1']);
  assert.deepEqual(h.records.filter((r) => r.type === 'action').map((r) => r.payload.status), ['prepared', 'initiated', 'confirmed']);
  assert.equal(reply.result.actions[0].status, 'confirmed');
  assert.equal((await h.session.execute(h.command('observe', {}))).pageId, 'page-1');
  await h.session.dispose();
});

test('no observation, stale references and changed authorization cannot mutate', async () => {
  const h = harness();
  assert.equal((await h.session.execute(h.batch())).reason, 'OBSERVATION_REQUIRED');
  await h.session.execute(h.command('observe', {}));
  assert.equal((await h.session.execute({ ...h.batch(), pageVersion: 'old' })).reason, 'STALE_OBSERVATION');
  await h.session.execute(h.command('observe', {}));
  h.runtime.input.authorization.version = 2;
  assert.equal((await h.session.execute(h.batch())).reason, 'AUTHORIZATION_CHANGED');
  assert.equal(h.effects.length, 0);
  await h.session.dispose();
});

test('failed readback of an unrelated action cannot clear a pending effect', async t => {
  const h = harness();
  t.after(() => h.session.dispose());
  await h.session.execute(h.command('observe', {}));
  const verify = [{ target: { selector: '#proof' }, text: 'fail' }];
  assert.equal((await h.session.execute(h.batch({ verify }))).status, 'unknown');
  const actions = [{ type: 'read', target: { selector: '#other' } }];
  assert.equal((await h.session.execute(h.batch({ actions, verify }))).reason, 'RESULT_UNVERIFIED');
  assert.equal(h.session.unresolved, true);
  assert.equal((await h.session.execute(h.batch())).reason, 'RECONCILE_REQUIRED');
  assert.deepEqual(h.effects, ['a1']);
});

test('failed final verification becomes unknown and blocks retry until reconciliation', async () => {
  const h = harness();
  await h.session.execute(h.command('observe', {}));
  assert.equal((await h.session.execute(h.batch({ verify: [{ target: { selector: '#proof' }, text: 'fail' }] }))).status, 'unknown');
  await h.session.execute(h.command('observe', {}));
  assert.equal((await h.session.execute(h.batch())).reason, 'RECONCILE_REQUIRED');
  assert.equal(h.effects.length, 1);
  assert.equal((await h.session.execute(h.command('reconcile', { actionIds: ['a1'], verify: [{ target: { selector: '#proof' }, text: 'pass' }] }))).status, 'confirmed');
  assert.equal((await h.session.execute(h.batch())).reason, 'ACTION_ALREADY_ATTEMPTED');
  await h.session.dispose();
});

test('lost completion ACK does not auto-repeat the write', async () => {
  const h = harness({ durable: (type, payload) => { if (type === 'action' && payload.status === 'confirmed') throw new Error('lost ACK'); } });
  await h.session.execute(h.command('observe', {}));
  assert.equal((await h.session.execute(h.batch())).status, 'unknown');
  assert.equal(h.effects.length, 1);
  await h.session.dispose();
});

test('second-step precondition failure preserves the first initiated action as unknown', async () => {
  let checks = 0;
  const h = harness({ browser: { condition: async () => ++checks < 2 } });
  await h.session.execute(h.command('observe', {}));
  const result = await h.session.execute(h.batch({ actions: [{ actionId: 'a1', type: 'click', target: {} }, { actionId: 'a2', type: 'click', target: {}, preconditions: [{ target: { selector: '#proof' }, text: 'pass' }] }] }));
  assert.equal(result.status, 'unknown');
  assert.deepEqual(h.effects, ['a1']);
  assert.equal(h.records.filter((r) => r.type === 'action').at(-1).payload.status, 'unknown');
  await h.session.dispose();
});

test('manual takeover stops remaining steps and resume requires a fresh observation', async () => {
  const h = harness({ act: async () => h.control({ action: 'takeover', mode: 'manual' }) });
  await h.session.execute(h.command('observe', {}));
  assert.equal((await h.session.execute(h.batch())).status, 'unknown');
  assert.equal(h.session.mode, 'operations');
  assert.equal(h.session.automationPaused, true);
  h.control({ action: 'resume', mode: 'operations' });
  assert.equal(h.session.unresolved, true);
  assert.equal(h.effects.length, 1);
  await h.session.dispose();
});

test('one page cannot accept concurrent commands', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const h = harness({ browser: { observe: async () => { await blocked; return {}; } } });
  const first = h.session.execute(h.command('observe', {}));
  await assert.rejects(h.session.execute(h.command('observe', {})), { code: 'PAGE_BUSY' });
  release(); await first;
  await h.session.dispose();
});

test('local wait times out and quiet watchers produce no main-Agent event', async () => {
  const h = harness({ browser: { condition: async () => false } });
  assert.equal((await h.session.execute(h.command('wait', { condition: { target: { selector: '#ready' }, state: 'visible' }, timeoutMs: 30, pollMs: 25 }))).reason, 'CONDITION_TIMEOUT');
  const priorEvents = h.records.filter((r) => r.type === 'event').length;
  await h.session.execute(h.command('wait', { watch: true, watchId: 'quiet', condition: { target: { selector: '#ready' }, state: 'visible' }, pollMs: 100 }));
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(h.records.filter((r) => r.type === 'event').length, priorEvents);
  await h.session.dispose();
});

test('run loop accepts commands on the same runtime without re-launching', async () => {
  const h = harness();
  await h.session.dispose();
  const controller = new AbortController();
  h.runtime.signal = controller.signal;
  const values = [h.command('observe', {}), h.command('observe', {}, {commandId:'second'})];
  h.runtime.nextCommand = async () => values.shift();
  const commit = h.runtime.durable;
  h.runtime.durable = async (type, payload) => {
    const result = await commit(type, payload);
    if (type === 'command-result' && payload.commandId === 'second') controller.abort();
    return result;
  };
  assert.equal((await runFastSession(h.runtime)).status, 'stopped');
  assert.equal(h.records.filter(r => r.type === 'command-result').length, 2);
});

for (const mismatch of ['origin']) {
  test(`protected reads and non-refresh reconciliation refuse ${mismatch} without returning page contents`, async () => {
    let contentReads = 0;
    const h = harness({ browser: { observe: async () => { contentReads += 1; return { text: 'must-not-leak' }; }, identity: async () => ({ accountId: mismatch === 'account' ? 'foreign' : 'acct-1', resourceId: mismatch === 'missing-resource' ? null : mismatch === 'resource' ? 'foreign' : 'res-1' }) } });
    if (mismatch === 'origin') h.state.url = 'http://foreign.test/private';
    for (const kind of ['observe', 'wait', 'screenshot', 'reconcile']) {
      const reply = await h.session.execute(h.command(kind, { health: true, verify: [{ target: { selector: '#proof' }, text: 'pass' }], actionIds: ['a1'] }));
      assert.equal(reply.status, 'stopped');
      assert.equal(reply.url, undefined); assert.equal(reply.title, undefined);
      assert.ok(!JSON.stringify(reply).includes('must-not-leak'));
    }
    assert.equal(contentReads, 0);
    assert.equal(h.records.some((item) => item.type === 'reconciliation'), false);
    await h.session.dispose();
  });
}

for (const mismatch of ['account', 'resource', 'missing-resource']) {
  test(`strict ${mismatch} guards effects and reconciliation but leaves a diagnostic page readable`, async () => {
    const h = harness({ browser: { identity: async () => ({ accountId: mismatch === 'account' ? 'foreign' : 'acct-1', resourceId: mismatch === 'missing-resource' ? null : mismatch === 'resource' ? 'foreign' : 'res-1' }) } });
    const observation = await h.session.execute(h.command('observe', {}));
    assert.equal(observation.status, 'confirmed'); assert.equal(observation.identityStatus.verified, false);
    assert.equal((await h.session.execute(h.command('wait', { health: true }))).status, 'confirmed');
    assert.equal((await h.session.execute(h.command('reconcile', { actionIds: ['a1'], verify: [{ target: { selector: '#proof' }, text: 'pass' }] }))).status, 'stopped');
    assert.equal((await h.session.execute(h.batch())).status, 'stopped');
    assert.equal(h.effects.length, 0); assert.equal(h.records.some((item) => item.type === 'reconciliation'), false);
    await h.session.dispose();
  });
}

test('resource assertion cannot substitute for missing actual page resource evidence', async () => {
  const h = harness();
  assert.equal((await h.session.execute(h.command('observe', {}))).status, 'confirmed');
  h.browser.identity = async () => ({ accountId: 'acct-1', resourceId: null });
  const reply = await h.session.execute(h.batch({ resourceId: 'res-1' }));
  assert.equal(reply.status, 'stopped');
  assert.equal(reply.reason, 'IDENTITY_UNVERIFIED');
  assert.equal(h.effects.length, 0);
  assert.equal(h.records.some((item) => item.type === 'action'), false);
  await h.session.dispose();
});

test('explicit login-expired condition preserves diagnostic reading and still prevents protected effects', async () => {
  let contentReads = 0;
  const h = harness({ browser: { condition: async () => true, observe: async () => { contentReads += 1; return {}; } } });
  h.runtime.input.safetyConditions = { loginExpired: { target: { selector: '#login-expired' }, state: 'visible' } };
  const observation = await h.session.execute(h.command('observe', {}));
  assert.equal(observation.status, 'confirmed'); assert.equal(observation.identityStatus.warning, 'LOGIN_EXPIRED');
  assert.ok(contentReads > 0);
  assert.equal((await h.session.execute(h.batch())).reason, 'LOGIN_EXPIRED');
  assert.equal(h.effects.length, 0);
  assert.ok(h.records.some((item) => item.type === 'event' && item.payload.type === 'login.expired'));
  await h.session.dispose();
});

test('empty initial page returns only bootstrap metadata and can navigate without reading missing ad fields', async () => {
  let reads = 0;
  const h = harness({ act: async (action) => { h.state.url = action.value; }, browser: { read: async () => { reads += 1; throw new Error('missing ad field'); } } });
  h.state.url = 'about:blank'; h.state.title = 'must-not-return';
  h.runtime.input.businessContext = { currency: { selector: '#currency', expected: 'USD' } };
  const observation = await h.session.execute(h.command('observe', {}));
  assert.equal(observation.result.bootstrap, true);
  assert.deepEqual(observation.result.items, []);
  assert.equal(observation.title, '');
  const reply = await h.session.execute(h.batch({ preconditions: [{ url: 'about:blank' }], actions: [{ actionId: 'bootstrap-nav', type: 'navigate', effect: false, value: 'http://fixture.test/ads', expected: { url: 'http://fixture.test/ads' } }], verify: [{ url: 'http://fixture.test/ads' }] }));
  assert.equal(reply.status, 'confirmed');
  assert.equal(reads, 0);
  assert.ok(h.records.some((item) => item.type === 'authorize' && item.payload.origin === 'http://fixture.test'));
  await h.session.dispose();
});

test('an observed Chrome error page is opaque and allows only a fresh profile navigation', async t => {
  const authorization = { scope: 'profile', version: 1, accountId: 'profile:test', resourceIds: ['*'], origins: ['http://fixture.test'], allowedActions: ['*'] };
  const h = harness({ authorization, act: async a => { h.state.url = a.value; } });
  t.after(() => h.session.dispose());
  Object.assign(h.runtime.input.authorization, authorization);
  h.state.url = 'chrome-error://chromewebdata/';
  const observe = () => h.session.execute(h.command('observe', {}));
  const scene = await observe();
  assert.equal(scene.navigationError, true);
  assert.equal(scene.title, '');
  assert.deepEqual(scene.result.items, []);
  assert.equal((await h.session.execute(h.batch())).reason, 'ORIGIN_OUT_OF_SCOPE');
  await observe();
  const navigate = value => h.session.execute(h.batch({ preconditions: [], verify: [], actions: [{ actionId: 'nav-' + h.records.length, type: 'navigate', effect: false, value }] }));
  assert.equal((await navigate('http://not-allowed.test/')).reason, 'ORIGIN_OUT_OF_SCOPE');
  await observe();
  assert.equal((await navigate('http://fixture.test/next')).status, 'confirmed');
  assert.equal(h.effects.length, 1);
});

test('reconciliation always emits actual identity and observed URL for Manager provenance checks', async () => {
  const h = harness();
  const reply = await h.session.execute(h.command('reconcile', { actionIds: ['old'], verify: [{ target: { selector: '#proof' }, text: 'pass' }] }));
  assert.equal(reply.status, 'confirmed');
  const result = h.records.find((item) => item.type === 'reconciliation').payload.result;
  assert.deepEqual(result.identity, { accountId: 'acct-1', resourceId: 'res-1' });
  assert.equal(result.url, h.state.url);
  assert.ok(h.records.some((item) => item.type === 'authorize'));
  await h.session.dispose();
});

test('completed one-shot watches release their slots; active watches remain bounded', async t => {
  const h = harness();
  t.after(() => h.session.dispose());
  const start = (watchId, once) => h.session.execute(h.command('wait', {
    watch:true, once, watchId, condition:{ target:{ selector:'#ready' }, state:'visible' }, pollMs:100
  }));
  for (let i = 0; i < 16; i++) {
    const reply = await start('complete-' + i, true);
    assert.equal(reply.status, 'confirmed', reply.reason);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(h.records.filter(r => r.type === 'event' && r.payload.type === 'watch.changed').length, 16);
  for (let i = 0; i < 8; i++) assert.equal((await start('continuous-' + i, false)).status, 'confirmed');
  assert.equal((await start('overflow', false)).reason, 'WATCH_LIMIT');
  await h.session.execute(h.command('wait', { cancelWatch:'continuous-0' }));
  assert.equal((await start('replacement', false)).status, 'confirmed');
});

test('watcher rebinds once after a bounded navigation context failure and checks live read authority', async () => {
  let conditionCalls = 0;
  const h = harness({ browser: { condition: async () => { conditionCalls += 1; if (conditionCalls === 1) throw Object.assign(new Error('Execution context was destroyed during navigation'), { code: 'OBSERVATION_UNAVAILABLE' }); return true; } } });
  const reply = await h.session.execute(h.command('wait', { watch: true, once: true, watchId: 'rebind', condition: { target: { selector: '#ready' }, state: 'visible' }, pollMs: 100 }));
  assert.equal(reply.status, 'confirmed');
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.ok(conditionCalls >= 2, 'the injected context failure must really be retried');
  assert.equal(h.records.filter((item) => item.type === 'event' && item.payload.type === 'watch.changed').length, 1);
  assert.equal(h.records.some((item) => item.type === 'event' && item.payload.type === 'watch.failed'), false);
  assert.ok(h.records.some((item) => item.type === 'authorize' && item.payload.backgroundRead));
  await h.session.dispose();
});

test('dialog acknowledgement needs fresh scene and durable ACK, preserves takeover, then requires observation', async () => {
  const h = harness();
  h.browser.unsafe = 'UNEXPECTED_DIALOG';
  h.control({ action: 'takeover' });
  await h.session.execute(h.command('observe', {}));
  const reply = await h.session.execute(h.command('control', { action: 'acknowledge-dialog', reason: 'Reviewed benign isolated interruption; no external effect' }));
  assert.equal(reply.status, 'confirmed');
  assert.equal(h.browser.unsafe, null);
  assert.equal(h.session.automationPaused, true);
  assert.ok(h.records.some((row) => row.type === 'dialog-acknowledgement' && row.payload.resourceId === 'res-1'));
  h.control({ action: 'resume' });
  assert.equal((await h.session.execute(h.batch())).reason, 'OBSERVATION_REQUIRED');
  await h.session.dispose();
});

test('stale dialog acknowledgement cannot clear unsafe or create a false persistence receipt', async () => {
  const h = harness(); h.browser.unsafe = 'UNEXPECTED_DIALOG';
  const reply = await h.session.execute(h.command('control', { action: 'acknowledge-dialog', reason: 'Review' }, { pageVersion: 'old' }));
  assert.equal(reply.reason, 'STALE_OBSERVATION');
  assert.equal(h.browser.unsafe, 'UNEXPECTED_DIALOG');
  assert.equal(h.records.some((row) => row.type === 'dialog-acknowledgement'), false);
  await h.session.dispose();
});

test('unknown external submit cannot be bypassed by acknowledging its dialog', async () => {
  const h = harness({ act: async () => { h.browser.unsafe = 'UNEXPECTED_DIALOG'; }, durable: (type) => { if (type === 'dialog-acknowledgement') throw Object.assign(new Error('Reconcile actual effect first'), { code: 'RECONCILIATION_REQUIRED' }); } });
  await h.session.execute(h.command('observe', {}));
  assert.equal((await h.session.execute(h.batch())).status, 'unknown');
  await h.session.execute(h.command('observe', {}));
  const reply = await h.session.execute(h.command('control', { action: 'acknowledge-dialog', reason: 'Cannot skip a real unknown write' }));
  assert.equal(reply.reason, 'RECONCILIATION_REQUIRED');
  assert.equal(h.session.unresolved, true); assert.equal(h.browser.unsafe, 'UNEXPECTED_DIALOG');
  await h.session.dispose();
});

test('cursor toggles do not release takeover, change mode or invalidate page observations', async () => {
  const h = harness();
  assert.equal(h.session.cursorEnabled, true);
  h.control({ action: 'takeover' }); const version = h.state.pageVersion;
  h.control({ action: 'cursor', visible: false });
  assert.equal(h.session.cursorEnabled, false); assert.equal(h.session.automationPaused, true);
  assert.equal(h.session.mode, 'operations'); assert.equal(h.state.pageVersion, version);
  await h.session.dispose();
});

test('cross-resource non-effect navigation preserves actual source identity and emits actual destination readback', async () => {
  const h = harness({ act: async (action) => { h.state.url = action.value; } });
  h.runtime.input.authorization.resourceIds.push('res-destination');
  h.browser.identity = async () => ({ accountId: 'acct-1', resourceId: h.state.url.endsWith('/site') ? 'res-destination' : 'res-1' });
  h.browser.refresh = async (url) => { h.state.url = url; };
  await h.session.execute(h.command('observe', {}));
  const expected = { url: 'http://fixture.test/site' };
  const navigated = await h.session.execute(h.batch({ actions: [{ actionId: 'cross-resource-navigation', type: 'navigate', effect: false, value: expected.url, expected }], verify: [expected] }));
  assert.equal(navigated.status, 'confirmed');
  const local = h.records.find((row) => row.type === 'command-result' && row.payload.localActions?.length).payload.localActions[0];
  assert.equal(local.resourceId, 'res-1');
  assert.equal(local.after.resourceId, 'res-destination');
  const reconciled = await h.session.execute(h.command('reconcile', { url: expected.url, actionIds: ['cross-resource-navigation'], verify: [expected] }));
  assert.equal(reconciled.status, 'confirmed');
  const payload = h.records.find((row) => row.type === 'reconciliation').payload;
  assert.deepEqual(payload.result.identity, { accountId: 'acct-1', resourceId: 'res-destination' });
  assert.equal(payload.result.url, expected.url); assert.deepEqual(payload.result.verification, [expected]);
  await h.session.dispose();
});
