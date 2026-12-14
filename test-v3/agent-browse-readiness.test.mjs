import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

const origin = 'http://action.test';
const target = { selector: '#target' };
async function fixture(t, route) {
  await registerFastReferenceSelector({ selectors });
  const chrome = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.route('**/*', route);
  await page.goto(origin + '/start');
  return page;
}

function operations(t, page) {
  const authorization = { version: 1, scope: 'profile', origins: [origin], resourceIds: ['*'], accountId: 'test', allowedActions: ['*'] };
  const calls = [];
  const session = createFastSession({
    page, context: page.context(), input: { operationId: 'qa', authorization, showCursor: false },
    durable: async (type, data) => {
      calls.push([type, data]);
      return type === 'authorize' ? { authorization } : { acknowledged: true };
    }
  });
  t.after(() => session.dispose());
  let n = 0;
  const issue = (kind, payload = {}) => session.execute({ schemaVersion: 1, operationId: 'qa', commandId: 'qa-' + ++n, authorizationVersion: 1, kind, payload });
  return { issue, calls };
}

const mask = '<div style="position:fixed;inset:0;opacity:0" id="mask" data-private>redacted-blocker-name</div>';
const controls = '<button id="target" onclick="this.textContent=Number(this.textContent)+1"><span>0</span></button>';
const html = body => ({ contentType: 'text/html', body: '<!doctype html>' + body });

test('an unchanged full overlay stops before initiating a click without disclosing blocker content', async t => {
  const page = await fixture(t, route => route.fulfill(html(controls + mask)));
  const { issue, calls } = operations(t, page);
  await issue('observe');
  for (const kind of ['browse', 'batch']) {
    const reply = await issue(kind, { actions: [{ type: 'click', target }] });
    assert.equal(reply.reason, 'TARGET_NOT_ACTIONABLE', JSON.stringify(reply.result?.details));
    assert.equal(reply.status, 'stopped');
    assert.deepEqual(reply.result.details, { pointer: 'covered', blocker: 'overlay', dispatched: false, next: 'inspect-blocker' });
    const compact = compactOperationsReply(reply);
    assert.equal(compact.result.details.next, 'inspect-blocker');
    assert.doesNotMatch(JSON.stringify(compact), /redacted-blocker-name/);
  }
  assert.equal(await page.textContent('#target'), '0');
  assert.equal(calls.some(([type]) => type === 'action'), false);
});

test('a transient cover and a native nested dialog button keep a single trusted action', async t => {
  const page = await fixture(t, route => route.fulfill(html(controls + mask)));
  const browser = createFastBrowser({ page, context: page.context() });
  t.after(() => browser.dispose());
  const action = { type: 'click', target, effect: false };
  await page.evaluate(() => setTimeout(() => document.getElementById('mask').remove(), 320));
  await browser.validateAction(action);
  await browser.act(action);
  assert.equal(await page.textContent('#target'), '1');
  await page.setContent(controls + '<div role="dialog" style="position:fixed;inset:0"><button id="ok" onclick="this.parentElement.remove()"><b>OK</b></button></div>');
  await assert.rejects(browser.validateAction(action), error => error.code === 'TARGET_NOT_ACTIONABLE' && error.details?.blocker === 'dialog');
  const close = { ...action, target: { selector: '#ok' } };
  await browser.validateAction(close);
  await browser.act(close);
  await browser.validateAction(action);
  await browser.act(action);
  assert.equal(await page.textContent('#target'), '1');
});

test('a partial cover and a fading mask defer to native actionability; a replaced target is never approved', async t => {
  const page = await fixture(t, route => route.fulfill(html(controls + mask)));
  const browser = createFastBrowser({ page, context: page.context() });
  t.after(() => browser.dispose());
  const action = { type: 'click', target, effect: false };
  await page.evaluate(() => {
    const box = document.querySelector('#target').getBoundingClientRect();
    Object.assign(document.querySelector('#mask').style, { width: '5px', left: box.left + box.width / 2 - 2 + 'px' });
  });
  await browser.validateAction(action);
  await page.evaluate(() => {
    const mask = document.querySelector('#mask');
    Object.assign(mask.style, { width: '', left: '0px' });
    mask.animate([{ opacity: 0.5 }, { opacity: 0 }], 900).onfinish = () => mask.remove();
  });
  await browser.validateAction(action);
  await browser.act(action);
  assert.equal(await page.textContent('#target'), '1');
  await page.setContent(controls + mask);
  await page.evaluate(() => {
    const button = document.querySelector('#target');
    setTimeout(() => button.replaceWith(button.cloneNode(true)), 250);
  });
  await assert.rejects(browser.validateAction(action), { code: 'STALE_OBSERVATION' });
  assert.equal(await page.textContent('#target'), '0');
});

test('browse back avoids a stalled DOMContentLoaded without repeating navigation or claiming business proof', async t => {
  let delayed = false, backCalls = 0;
  const page = await fixture(t, route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/pending') return;
    const start = url.pathname === '/start';
    return route.fulfill(html('<h1>' + (start ? 'Source' : 'Product') + '</h1>' + (delayed && start ? '<script defer src="/pending"></script>' : '')));
  });
  const goBack = page.goBack.bind(page);
  page.goBack = async options => { backCalls++; return goBack(options); };
  await page.goto(origin + '/product');
  delayed = true;
  const { issue } = operations(t, page);
  await issue('observe');
  const reply = await issue('browse', { actions: [{ type: 'back' }], timeoutMs: 4500 });
  assert.equal(reply.status, 'confirmed', JSON.stringify(reply.result));
  assert.equal(reply.result.actions[0].result?.readiness, 'pending');
  assert.equal(compactOperationsReply(reply).result.actions[0].result.next, 'inspect-current-document');
  assert.equal(reply.result.verification.businessResultVerified, false);
  assert.ok(reply.result.observation.items.some(x => x.name === 'Source'));
  assert.equal(backCalls, 1);
  const next = await issue('browse', { actions: [{ type: 'forward', expected: { selector: 'h1', text: 'Product' } }] });
  assert.equal(next.status, 'confirmed', JSON.stringify(next.result));
  assert.equal(next.result.actions[0].expectedMatched, true);
  const end = await issue('browse', { actions: [{ type: 'forward' }] });
  assert.equal(end.reason, 'NAVIGATION_FAILED');
  assert.equal(end.result.details.navigation, 'not-committed');
});

test('same-URL replaceState keeps a real reference but never transfers it to a different node, route or document', async t => {
  const page = await fixture(t, route => route.fulfill(html(controls)));
  const browser = createFastBrowser({ page, context: page.context() });
  t.after(() => browser.dispose());
  const read = async () => ({ ref: (await browser.observe({ scope: '#target' })).items[0].ref });
  const validate = target => browser.validateAction({ type: 'click', target, effect: false }, 1500, { browse: true });
  const first = await read();
  await page.evaluate(() => history.replaceState({ hydrated: true }, '', location.href));
  await validate(first);
  await page.evaluate(() => document.querySelector('button').outerHTML = document.querySelector('button').outerHTML);
  await assert.rejects(validate(first), { code: 'STALE_OBSERVATION' });
  const second = await read();
  await page.evaluate(() => history.pushState({}, '', '#other'));
  await assert.rejects(validate(second), { code: 'STALE_OBSERVATION' });
  const third = await read();
  await page.reload();
  await assert.rejects(validate(third), { code: 'STALE_OBSERVATION' });
  assert.equal(await page.textContent('#target'), '0');
});

test('same-document history gets one transition, ordinary batches keep their original lifecycle', async t => {
  const page = await fixture(t, r => r.fulfill(html('<h1>History</h1>')));
  await page.evaluate(() => history.pushState({}, '', '#chapter2'));
  const { issue } = operations(t, page);
  const policy = [];
  for (const op of ['goBack', 'goForward']) {
    const navigate = page[op].bind(page);
    page[op] = async options => { policy.push(options.waitUntil); return navigate(options); };
  }
  await issue('observe');
  const before = page.listenerCount('framenavigated');
  assert.equal((await issue('browse', { actions: [{ type: 'back' }] })).status, 'confirmed');
  assert.equal(page.url(), origin + '/start');
  assert.equal((await issue('batch', { actions: [{ type: 'forward' }] })).status, 'confirmed');
  assert.equal(page.url(), origin + '/start#chapter2');
  assert.deepEqual(policy, ['commit', 'domcontentloaded']);
  assert.equal(page.listenerCount('framenavigated'), before);
});
