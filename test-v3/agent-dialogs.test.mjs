import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright';
import { armBeforeUnloadWitness, createAgentDialogs } from '../src/runtime/agent-dialogs.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { validateFastCommand } from '../src/runtime/fast-session.mjs';

const rule = { type: 'confirm', message: 'Confirm fixture exactly?', decision: 'accept' };
const makePage = () => ({ isClosed: () => false, url: () => 'https://fixture.test/' });
const makeDialog = (page, overrides = {}) => ({ page: () => page, type: () => rule.type, message: () => rule.message, accept: async () => {}, dismiss: async () => {}, ...overrides });

test('rules expire, cannot be forged or replayed, and do not authorize old dialogs', async () => {
  let time = 10;
  const page = makePage(), foreign = makePage();
  const dialogs = createAgentDialogs({ now: () => time, isPageOwned: candidate => candidate === page });
  const old = makeDialog(page);
  assert.deepEqual(await dialogs.observe(page, old), { handled: false, reason: 'DIALOG_NO_RULE' });
  assert.throws(() => dialogs.arm(foreign, rule), { code: 'DIALOG_PAGE_NOT_OWNED' });
  for (const invalid of [{ ...rule, type: 'beforeunload' }, { ...rule, promptText: 'fixture' }, { ...rule, message: 'x'.repeat(1001) }]) {
    assert.throws(() => dialogs.arm(page, invalid), { code: 'INVALID_DIALOG_RULE' });
  }
  const handle = dialogs.arm(page, rule);
  assert.throws(() => dialogs.arm(page, rule), { code: 'DIALOG_RULE_ALREADY_ARMED' });
  assert.deepEqual(await dialogs.finish({ id: handle.id }), { observed: false, handled: false, reason: 'DIALOG_HANDLE_INVALID' });
  assert.deepEqual(await dialogs.observe(page, old), { handled: false, reason: 'DIALOG_ALREADY_OBSERVED' });
  time += 6000;
  assert.deepEqual(await dialogs.observe(page, makeDialog(page)), { handled: false, reason: 'DIALOG_RULE_EXPIRED' });
  assert.deepEqual(await dialogs.finish(handle), { observed: false, handled: false, reason: 'DIALOG_RULE_EXPIRED' });
  assert.deepEqual(await dialogs.finish(handle), { observed: false, handled: false, reason: 'DIALOG_HANDLE_INVALID' });

  let issued = 0, complete;
  const second = dialogs.arm(page, rule);
  const native = makeDialog(page, { accept: async () => { issued++; await new Promise(resolve => { complete = resolve; }); } });
  const first = dialogs.observe(page, native);
  assert.deepEqual(await dialogs.observe(page, native), { handled: false, reason: 'DIALOG_ALREADY_OBSERVED' });
  assert.deepEqual(await dialogs.observe(page, makeDialog(page)), { handled: false, reason: 'DIALOG_ALREADY_OBSERVED' });
  const final = dialogs.finish(second);
  complete();
  assert.deepEqual(await first, { handled: true, type: 'confirm', decision: 'accept' });
  assert.deepEqual(await final, { observed: true, handled: true, type: 'confirm', decision: 'accept' });
  assert.equal(issued, 1);

  const failed = dialogs.arm(page, rule);
  const rejection = await dialogs.observe(page, makeDialog(page, { accept: async () => { throw new Error('private browser details'); } }));
  assert.deepEqual(rejection, { handled: false, reason: 'DIALOG_DECISION_FAILED' });
  assert.deepEqual(await dialogs.finish(failed), { observed: true, ...rejection });
});

test('native Chrome handles only an exact, current-page action dialog and never echoes prompt text', { timeout: 15_000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage(), other = await context.newPage();
  const dialogs = createAgentDialogs({ isPageOwned: candidate => candidate === page });
  const unhandled = [];
  for (const owner of [page, other]) owner.on('dialog', async (native) => {
    const result = await dialogs.observe(owner, native);
    if (!result.handled) { unhandled.push(result.reason); await native.dismiss().catch(() => {}); }
  });
  await page.setContent(`<button id="exact">Exact confirm</button><output id="status"></output><script>
    document.querySelector('#exact').onclick = () => document.querySelector('#status').textContent = String(confirm(${JSON.stringify(rule.message)}));
  </script>`);
  const confirm = dialogs.arm(page, rule);
  assert.equal(await other.evaluate(message => window.confirm(message), rule.message), false);
  await page.locator('#exact').click();
  assert.equal(await page.locator('#status').textContent(), 'true');
  assert.deepEqual(await dialogs.finish(confirm), { observed: true, handled: true, type: 'confirm', decision: 'accept' });

  const mismatch = dialogs.arm(page, rule);
  assert.equal(await page.evaluate(message => window.confirm(message), `${rule.message} `), false);
  await page.locator('#exact').click();
  assert.equal(await page.locator('#status').textContent(), 'false');
  assert.deepEqual(await dialogs.finish(mismatch), { observed: false, handled: false, reason: 'DIALOG_NO_MATCH' });

  const decline = dialogs.arm(page, { ...rule, decision: 'dismiss' });
  await page.locator('#exact').click();
  assert.equal(await page.locator('#status').textContent(), 'false');
  assert.deepEqual(await dialogs.finish(decline), { observed: true, handled: true, type: 'confirm', decision: 'dismiss' });

  const alert = dialogs.arm(page, { type: 'alert', message: 'Fixture alert', decision: 'accept' });
  await page.evaluate(() => window.alert('Fixture alert'));
  assert.deepEqual(await dialogs.finish(alert), { observed: true, handled: true, type: 'alert', decision: 'accept' });

  const text = 'synthetic prompt value';
  const prompt = dialogs.arm(page, { type: 'prompt', message: 'Fixture prompt', decision: 'accept', promptText: text });
  assert.equal(await page.evaluate(() => window.prompt('Fixture prompt', 'untrusted default')), text);
  const receipt = await dialogs.finish(prompt);
  assert.deepEqual(receipt, { observed: true, handled: true, type: 'prompt', decision: 'accept' });
  assert.equal(JSON.stringify(receipt).includes(text), false);
  assert.deepEqual(unhandled, ['DIALOG_NO_RULE', 'DIALOG_NO_MATCH', 'DIALOG_NO_RULE']);
});

const leave = (src, dst, decision) => ({ type: 'navigate', value: dst, effect: decision === 'accept',
  dialog: { type: 'beforeunload', fromUrl: src, decision }, expected: { url: decision === 'accept' ? dst : src } });

test('leave decision is explicit, standalone, not fragment-only, and same-origin', () => {
  const src = 'https://fixture.test/editor', dst = 'https://fixture.test/receipt';
  const batch = (...actions) => ({ kind: 'batch', payload: { actions } });
  assert.doesNotThrow(() => validateFastCommand(batch(leave(src, dst, 'accept'))));
  assert.doesNotThrow(() => validateFastCommand(batch(leave(src, dst, 'dismiss'))));
  for (const action of [leave(src, `${src}#same-document`, 'accept'), leave(src, 'https://foreign.test/result', 'accept'),
    { ...leave(src, dst, 'accept'), effect: false }, { ...leave(src, dst, 'dismiss'), expected: { url: dst } },
    { ...leave(src, dst, 'dismiss'), dialog: { ...leave(src, dst, 'dismiss').dialog, message: 'Leave?' } }]) {
    assert.throws(() => validateFastCommand(batch(action)), { code: 'INVALID_DIALOG_RULE' });
  }
  assert.throws(() => validateFastCommand(batch(leave(src, dst, 'accept'), { type: 'read', target: { selector: 'h1' } })), { code: 'INVALID_DIALOG_RULE' });
  const page = { isClosed: () => false, url: () => src };
  const dialogs = createAgentDialogs();
  assert.throws(() => dialogs.arm(page, leave(src, dst, 'accept').dialog), { code: 'DIALOG_PROOF_REQUIRED' });
});

test('leave witness refuses a replaced document, mismatched navigation, and unrelated frame prompt', async () => {
  const src = 'https://fixture.test/editor', dst = 'https://fixture.test/destination';
  const frame = { id: 'top', loaderId: 'first-document', url: src };
  const validStart = { frameId: 'top', loaderId: 'next-document', navigationType: 'differentDocument', url: dst };
  const validDialog = { frameId: 'top', url: src, type: 'beforeunload', hasBrowserHandler: true };
  const cdp = Object.assign(new EventEmitter(), { send: async () => ({ frameTree: { frame } }), detach: async () => {} });
  const page = { isClosed: () => false, url: () => src, frames: () => [frame], context: () => ({ newCDPSession: async () => cdp }) };
  const arm = () => armBeforeUnloadWitness(page, { fromUrl: src, toUrl: dst });
  const replaced = await arm();
  cdp.emit('Page.frameNavigated', { frame: { ...frame, loaderId: 'not-the-draft' } });
  assert.throws(() => replaced.begin(), { code: 'DIALOG_SOURCE_OUT_OF_SCOPE' });
  await replaced.close();
  for (const [started, dialog] of [[{ ...validStart, url: 'https://fixture.test/wrong' }, validDialog],
    [validStart, { ...validDialog, frameId: 'unrelated-child' }]]) {
    const witness = await arm();
    witness.begin();
    cdp.emit('Page.frameStartedNavigating', started);
    cdp.emit('Page.javascriptDialogOpening', dialog);
    assert.equal(await witness.matches(), false);
    await witness.close();
    assert.equal(cdp.eventNames().length, 0);
  }
});

test('native Chrome cancels and accepts only the exactly witnessed leave navigation', { timeout: 20_000 }, async t => {
  let destinationHits = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/destination') { destinationHits += 1; return res.end('<h1>Owned destination</h1>'); }
    if (req.url === '/child') return res.end('<p>Unselected same-origin child</p>');
    res.end(`<button id="edit">Edit unsaved review</button><output id="review"></output>${req.url === '/embedded' ? '<iframe src="/child"></iframe>' : ''}<script>
      document.querySelector('#edit').onclick = () => {
        document.querySelector('#review').textContent = 'Unsaved revision';
        addEventListener('beforeunload', event => { event.preventDefault(); event.returnValue = 'Not a trusted message'; });
      };
    </script>`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const src = `${origin}/editor`, dst = `${origin}/destination`;
  const instance = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => instance.close());
  const context = await instance.newContext(), page = await context.newPage(), peer = await context.newPage();
  await peer.goto(`${origin}/unrelated`);
  await page.goto(src);
  const browser = createFastBrowser({ page, context });
  t.after(() => browser.dispose());
  await browser.act({ type: 'click', target: { selector: '#edit' } });
  const initial = await browser.meta();
  await assert.rejects(browser.validateAction(leave(`${origin}/stale`, dst, 'accept')), { code: 'DIALOG_SOURCE_OUT_OF_SCOPE' });
  assert.equal(destinationHits, 0);
  const dismissed = await browser.act(leave(src, dst, 'dismiss'), 6000, initial);
  assert.deepEqual(dismissed.dialog, { type: 'beforeunload', decision: 'dismiss' });
  assert.equal(page.url(), src);
  assert.equal(await browser.read({ selector: '#review' }), 'Unsaved revision');
  assert.equal(destinationHits, 0);

  const accepted = await browser.act(leave(src, dst, 'accept'), 6000, await browser.meta());
  assert.deepEqual(accepted.dialog, { type: 'beforeunload', decision: 'accept' });
  assert.equal(await browser.read({ selector: 'h1' }), 'Owned destination');
  assert.equal(destinationHits, 1);
  assert.equal(peer.url(), `${origin}/unrelated`);

  // A child-frame page and undeclared prompt never inherit the leave consent.
  const embedded = `${origin}/embedded`;
  await page.goto(embedded, { waitUntil: 'load' });
  await assert.rejects(browser.validateAction(leave(embedded, dst, 'accept')), { code: 'DIALOG_SOURCE_OUT_OF_SCOPE' });
  await page.goto(src);
  await browser.act({ type: 'click', target: { selector: '#edit' } });
  await assert.rejects(browser.act({ type: 'navigate', value: dst }, 6000, await browser.meta()), /navigation cancelled by beforeunload dialog|net::ERR_ABORTED/iu);
  assert.equal(browser.unsafe, 'UNEXPECTED_DIALOG');
  assert.equal(page.url(), src);
  assert.equal(destinationHits, 1);
});
