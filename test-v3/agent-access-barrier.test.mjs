import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

const origin = 'https://fixture.test';
const title = '<title>Access Denied</title>';
const heading = '<h1>Access Denied</h1>';
const message = 'You don\'t have permission to access "http://fixture.test/" on this server.';
const denied = heading + message + '<p>Reference #private-fixture</p>';
const expected = { kind: 'access-denied', next: 'stop' };

async function fixture(t) {
  await registerFastReferenceSelector({ selectors });
  const chrome = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await chrome.newPage();
  let response, sequence = 0;
  await page.route('**/*', route => route.fulfill(response));
  const visit = async (body, status = 403, head = title) => {
    response = { status, contentType: 'text/html;charset=utf-8', body: '<!doctype html>' + head + '<body>' + body + '</body>' };
    await page.goto(origin + '/case-' + (++sequence));
  };
  const authorization = { version: 1, scope: 'profile', origins: [origin], resourceIds: ['*'], accountId: 'test', allowedActions: ['click'] };
  const session = createFastSession({ page, context: page.context(), input: { operationId: 'test', authorization, showCursor: false },
    durable: async type => type === 'authorize' ? { authorization } : { acknowledged: true } });
  t.after(async () => { await session.dispose(); await chrome.close(); });
  const run = (kind = 'observe', payload = {}) => session.execute({ schemaVersion: 1, operationId: 'test',
    commandId: 'a' + (++sequence), authorizationVersion: 1, kind, payload });
  return { visit, run, page };
}

test('top-level 403 is a bounded advisory independent of the scene slice, not an action or state transition', async t => {
  const { visit, run, page } = await fixture(t);
  await visit(denied);
  const start = page.url();
  const first = await run();
  assert.deepEqual(first.result.accessBarrier, expected);
  assert.equal(first.result.items.find(item => item.role === 'heading').name, 'Access Denied');
  for (const reply of [first, await run('observe', { baselineId: first.result.baselineId }),
    await run('observe', { scope: 'p', fields: ['state'], maxItems: 1 }),
    await run('find', { query: 'unrelated', role: 'link' }),
    await run('probe', { queries: ['Home'], includeBlockers: true })]) {
    assert.equal(reply.status, 'confirmed');
    assert.ok(!reply.needsDecision);
    assert.deepEqual(reply.result.accessBarrier, expected);
    assert.deepEqual(compactOperationsReply(reply).result.accessBarrier, expected);
    assert.doesNotMatch(JSON.stringify(reply.result.accessBarrier), /permission|fixture|Reference|https?:/);
  }
  assert.deepEqual(compactOperationsReply({ result: { observation: first.result } }).result.observation.accessBarrier, expected);
  assert.equal(page.url(), start);
  await visit(heading + '<p>' + message + '</p>');
  assert.deepEqual((await run()).result.accessBarrier, expected);
  await visit('<h1>Public article</h1>', 200);
  assert.equal((await run()).result.accessBarrier, undefined);
});

test('Access Denied examples, forms, hidden text, child frames and stale navigation metadata do not identify a barrier', async t => {
  const { visit, run, page } = await fixture(t);
  for (const [body, status, head] of [
    [denied, 200], [denied, 401], [denied, 403, '<title>Advice</title>'],
    ['<article>' + denied + '</article>'], [heading + '<pre><code>' + message + '</code></pre>'],
    [denied + '<form><input type="password"></form>'], [heading + '<iframe srcdoc="' + message.replaceAll('"', '&quot;') + '"></iframe>'],
    [heading + '<span style="opacity:0">' + message + '</span>'], [heading + '<div data-private>' + message + '</div>'],
    [denied.replace('fixture.test', 'unrelated.test')], [heading + denied], ['<h1 hidden>Access Denied</h1>' + message],
    [heading + '<p>Learn about permission errors</p>']
  ]) {
    await visit(body, status, head);
    assert.equal((await run()).result.accessBarrier, undefined, body);
    assert.equal((await run('probe', { queries: ['Access Denied'] })).result.accessBarrier, undefined, body);
  }
  await visit(denied);
  await page.evaluate(() => history.replaceState({}, '', '/article'));
  assert.equal((await run()).result.accessBarrier, undefined);
});
