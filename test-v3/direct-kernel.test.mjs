import assert from 'node:assert/strict';
import test from 'node:test';
import { directCommand } from '../src/lib/direct-command.mjs';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { startMapFixture } from './fixtures/map-cli.mjs';

const origin = 'https://catalog.example';
const reads = Array.from({ length: 16 }, (_, i) => ['read', i + 1]);
const changed = [['click', 1], ['read', 2, 'changed']];

async function fixture(t, options = {}) {
  const page = {}, tabs = [page];
  const state = { pageId: 'A', pageVersion: '1:doc:1', url: origin + '/catalog' };
  const authorization = { version: 1, scope: 'profile', accountId: 'profile:qa',
    origins: [origin], resourceIds: ['*'], allowedActions: ['read', 'click'] };
  const stats = { clicks: 0, vector: 0, scalar: 0, approvals: 0 };
  const browserAdapter = {
    page, meta: async () => ({ ...state }), invalidate() {}, dispose: async () => {},
    observe: async () => {
      if (stats.clicks || stats.vector) options.handoff?.(state,tabs);
      return { ...state, items: [] };
    },
    act: async () => { stats.clicks++; },
    sampleResult: async () => stats.clicks ? options.result() : options.before ?? 'Previous',
    waitForChange: async (_, ms) => new Promise(resolve => setTimeout(resolve, ms)),
    read: async ({ ref }) => { stats.scalar++; return ref; },
    readRefs: async names => {
      stats.vector++;
      options.onRead?.(session);
      return { texts: names.map(ref => 'sample-' + ref), pageVersion: '1:doc:2' };
    }
  };
  const session = createFastSession({ page, context: { pages: () => tabs }, browserAdapter,
    input: { operationId: 'op_test', authorization, showCursor: false, ...options.input },
    durable: async type => {
      if (type !== 'authorize') return { acknowledged: true };
      stats.approvals++;
      return { authorization, ...(stats.vector && options.authorize?.(authorization, stats.approvals)) };
    }
  });
  t.after(() => session.dispose());
  let serial = 0;
  const execute = steps => session.execute({ commandId: 'cmd' + ++serial, operationId: 'op_test',
    authorizationVersion: 1, ...directCommand(steps) });
  assert.equal((await execute(['see'])).status, 'confirmed');
  stats.approvals = 0;
  return { execute, stats };
}

test('sixteen direct reads share one snapshot but have independent receipts', async t => {
  const { execute, stats } = await fixture(t);
  const reply = await execute(reads);
  assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
  assert.deepEqual(stats, { clicks: 0, scalar: 0, vector: 1, approvals: 3 });
  assert.equal(reply.readProof, undefined);
  assert.equal(reply.result.completed, 16);
  assert.equal(new Set(reply.result.actions.map(a => a.actionId)).size, 16);
  for (const [i, { actionId, text, readProof }] of reply.result.actions.entries()) {
    assert.equal(text, 'sample-r' + (i + 1));
    assert.equal(readProof.actionId, actionId);
    assert.equal(readProof.pageVersion, '1:doc:2');
    assert.equal(readProof.outcome, 'verified');
    assert.equal(readProof.origin, origin);
  }
});

test('identity-bound reads retain their per-step path', async t => {
  const { execute, stats } = await fixture(t, { input: { identity: {} } });
  assert.equal((await execute(reads)).status, 'confirmed');
  assert.deepEqual(stats, { clicks: 0, scalar: 16, vector: 0, approvals: 18 });
});

for (const [reason, options] of [
  ['MANUAL_TAKEOVER', { onRead: session => session.control({ action: 'takeover' }) }],
  ['MANUAL_TAKEOVER', { authorize: () => ({ takeover: true }) }],
  ['AUTHORIZATION_EXPIRED', { authorize: auth => ({ authorization: { ...auth, revokedAt: 'now' } }) }],
  ['ACCOUNT_CHANGED', { authorize: auth => ({ authorization: { ...auth, accountId: 'profile:other' } }) }],
  ['ACTION_NOT_ALLOWED', { authorize: (auth,n) => n === 3 && ({ authorization: { ...auth, allowedActions: [] } }) }],
  ['SCENE_CHANGED', { handoff: state => { state.url = origin + '/next'; } }],
  ['SCENE_CHANGED', { handoff: (_, tabs) => tabs.push({}) }]
]) {
  test('a snapshot cannot cross a handoff: ' + reason, async t => {
    const { execute } = await fixture(t, options);
    const reply = await execute(reads);
    assert.equal(reply.reason, reason);
    assert.equal(reply.status, 'stopped');
    assert.doesNotMatch(JSON.stringify(reply), /sample-r|readProof/);
  });
}

for (const after of ['加载中…', 'Loading...', 'Different', null]) {
  test('changed refuses a late transition to ' + after + ' without another click', async t => {
    let current = 'Ready';
    const { execute, stats } = await fixture(t, { result: () => current, handoff: () => { current = after; } });
    const reply = await execute(changed);
    assert.equal(reply.reason, 'CHANGE_UNVERIFIED');
    assert.equal(reply.result.doNotReplay, true);
    assert.equal(reply.result.actions, undefined);
    assert.equal(stats.clicks, 1);
  });
}

test('a loading baseline stops before dispatch', async t => {
  const { execute, stats } = await fixture(t, { before: '正在加载数据……' });
  assert.equal((await execute(changed)).reason, 'BASELINE_UNAVAILABLE');
  assert.equal(stats.clicks, 0);
});

test('Chrome: ordered reads, stale bindings and unmarked loading states', { timeout: 90000 }, async t => {
  const { url, call, records } = await startMapFixture(t, '<!doctype html><main><h1>Catalog</h1>' +
    '<button onclick="lookup()">Check</button><output>Previous</output><script>' +
    'function lookup() { fetch("/record/check"); const out = document.querySelector("output");' +
    'out.textContent = "Loading..."; setTimeout(() => out.textContent = "加载中…",300);' +
    'setTimeout(() => out.textContent = "Loading dock",650); }</script></main>');
  const opened = await call(['open', url]);
  const items = opened.items;
  const ref = name => items.find(item => item.name === name || item.text === name).ref;
  const click = ref('Check'), output = ref('Previous');
  const result = await call(['do', opened.id], reads.map((_, i) => ['read', i % 2 ? click : output]));
  assert.equal(result.status, 'confirmed', JSON.stringify(result));
  assert.deepEqual(result.result.actions.map(row => row.text), reads.map((_, i) => i % 2 ? 'Check' : 'Previous'));
  const done = await call(['do', opened.id], [['click', click], ['read', output, 'changed']]);
  assert.equal(done.status, 'confirmed', JSON.stringify(done));
  assert.equal(done.result.actions.at(-1).text, 'Loading dock');
  assert.deepEqual(records, ['check']);
  const stale = await call(['do', opened.id], [['read', click], ['read', 'r999999999'], ['read', output]]);
  assert.equal(stale.reason, 'STALE_OBSERVATION');
  assert.equal(stale.result.completed, 1);
  assert.equal(stale.result.actions, undefined);
  await call(['close', opened.id]);
});
