import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

const target = { selector: '#collection' };
const action = { type: 'click', target, effect: false };
const controls = '<button id="collection" style="width:180px;height:48px">Collection</button>';
const mask = '<div id="layer" data-private style="display:none">' +
  '<div style="position:fixed;inset:0;opacity:0"></div>' +
  '<div style="position:fixed;inset:0 0 0 48%"><button>private-choice</button></div></div>';
async function fixture(t, offscreen = false) {
  await registerFastReferenceSelector({ selectors });
  const chrome = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  const body = '<!doctype html><body style="margin:0;text-align:center">' +
    (offscreen ? '<div style="height:200vh"></div>' : '') + controls + mask +
    '<script>window.hits=[];document.addEventListener("click",event=>hits.push([event.target.id,event.isTrusted]),true)</script>';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body }));
  await page.goto('http://museum.test/');
  return page;
}

test('browse reports a delayed split fixed overlay after scrolling; no gesture, consent, or private content', async t => {
  const page = await fixture(t, true);
  await page.evaluate(() => addEventListener('scroll', () => {
    const layer = document.querySelector('#layer');
    layer.style.display = 'block';
    layer.animate([{ opacity: 0 }, { opacity: 1 }], 200);
  }, { once: true }));
  const authorization = { version: 1, scope: 'profile', origins: ['http://museum.test'], resourceIds: ['*'], accountId: 'qa', allowedActions: ['*'] };
  const session = createFastSession({
    page, context: page.context(), input: { operationId: 'qa', authorization, showCursor: false },
    durable: async type => type === 'authorize' ? { authorization } : { acknowledged: true }
  });
  t.after(() => session.dispose());
  const issue = (kind, payload = {}) => session.execute({ schemaVersion: 1, operationId: 'qa', commandId: 'qa-' + kind, authorizationVersion: 1, kind, payload });
  await issue('observe');
  const start = performance.now();
  const reply = compactOperationsReply(await issue('browse', { actions: [{ type: 'click', target }] }));
  assert.equal(reply.reason, 'TARGET_NOT_ACTIONABLE');
  assert.equal(reply.result.details.pointer, 'covered');
  assert.equal(reply.result.details.next, 'inspect-blocker');
  assert.equal(reply.result.details.dispatched, false);
  assert.ok(performance.now() - start < 4000);
  assert.doesNotMatch(JSON.stringify(reply), /private-choice/);
  assert.deepEqual(await page.evaluate(() => hits), []);
});

test('a dialog arriving between validation and dispatch stops a browse click, not a click inside it', async t => {
  const page = await fixture(t);
  const browser = createFastBrowser({ page, context: page.context() });
  t.after(() => browser.dispose());
  const scene = { ...await browser.meta(), browse: true };
  await browser.validateAction(action, 5000, scene);
  await page.evaluate(() => {
    const layer = document.querySelector('#layer');
    layer.setAttribute('role', 'dialog');
    layer.style.display = 'block';
    layer.lastChild.innerHTML = '<button id="inspect">Inspect</button>';
  });
  await assert.rejects(browser.act(action, 5000, scene), error => error.code === 'TARGET_NOT_ACTIONABLE' &&
    error.details?.blocker === 'dialog' && error.details?.dispatched === false);
  const inside = { ...action, target: { selector: '#inspect' } };
  await browser.validateAction(inside, 5000, scene);
  await browser.act(inside, 5000, scene);
  assert.deepEqual(await page.evaluate(() => hits), [['inspect', true]]);
});

test('offscreen browse refuses a replacement; ordinary validation does not scroll', async t => {
  const page = await fixture(t, true);
  const browser = createFastBrowser({ page, context: page.context() });
  t.after(() => browser.dispose());
  await browser.validateAction(action);
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.evaluate(() => addEventListener('scroll', () => {
    const old = document.querySelector('#collection');
    old.replaceWith(old.cloneNode(true));
  }, { once: true }));
  await assert.rejects(browser.act(action, 5000, { ...await browser.meta(), browse: true }), { code: 'STALE_OBSERVATION' });
  assert.deepEqual(await page.evaluate(() => hits), []);
});

test('oversized card requires an independent fixed screen cover, not a partial sheet or a regular batch', async t => {
  const page = await fixture(t);
  const browser = createFastBrowser({ page, context: page.context() });
  t.after(() => browser.dispose());
  await page.evaluate(() => {
    document.querySelector('#collection').style.height = '180vh';
    const layer = document.querySelector('#layer');
    layer.style.display = 'block';
    layer.lastChild.setAttribute('role', 'dialog');
    layer.firstChild.style.bottom = '16px';
  });
  await browser.validateAction(action, 5000, { browse: true });
  await page.evaluate(() => { document.querySelector('#layer').firstChild.style.bottom = '0'; });
  await browser.validateAction(action);
  await browser.validateAction({ ...action, effect: true }, 5000, { browse: true });
  await assert.rejects(browser.validateAction(action, 5000, { browse: true }), error =>
    error.code === 'TARGET_NOT_ACTIONABLE' && error.details?.blocker === 'dialog');
  assert.deepEqual(await page.evaluate(() => hits), []);
});

test('a fading late mask defers to native actionability for one trusted click', async t => {
  const page = await fixture(t);
  const browser = createFastBrowser({ page, context: page.context() });
  t.after(() => browser.dispose());
  const scene = { ...await browser.meta(), browse: true };
  await browser.validateAction(action, 5000, scene);
  await page.evaluate(() => {
    const layer = document.querySelector('#layer');
    layer.style.display = 'block';
    layer.animate([{ opacity: 1 }, { opacity: 0 }], 800).onfinish = () => layer.remove();
  });
  await browser.act(action, 5000, scene);
  assert.deepEqual(await page.evaluate(() => hits), [['collection', true]]);
});
