import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { armAgentActionEvidence } from '../src/runtime/agent-action-events.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';

test('real Chrome ignores a seeded unsolicited popup from the same opener during an authorized click', { timeout: 20_000 }, async (t) => {
  const unsolicitedGate = Promise.withResolvers();
  const approvedGate = Promise.withResolvers();
  const requests = [];
  const markup = `<!doctype html><button id="review">Open approved receipt</button><script>
    // Armed on initial load, independent of the button. The fixed seed gives
    // it a reproducible delay, and the fixture controls when it can start.
    fetch('/arm-noise').then(() => setTimeout(() => window.open('/unrequested', '_blank'), 20 + 1337 % 70));
    document.querySelector('#review').onclick = () => {
      void fetch('/prepare-receipt').then(() => window.open('/approved', '_blank'));
    };
  </script>`;
  const site = http.createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url === '/arm-noise') { await unsolicitedGate.promise; response.writeHead(204).end(); return; }
    if (request.url === '/prepare-receipt') { await approvedGate.promise; response.writeHead(204).end(); return; }
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(request.url === '/' ? markup : '<!doctype html><output>Untouched fixture</output>');
  });
  let chrome, browser, witness;
  t.after(async () => {
    unsolicitedGate.resolve();
    approvedGate.resolve();
    witness?.dispose();
    await browser?.dispose();
    await chrome?.close();
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  chrome = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await chrome.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  browser = createFastBrowser({ page, context });

  const approvedUrl = `${origin}/approved`;
  const action = { type: 'click', target: { selector: '#review' } };
  const baseline = await browser.meta();
  await browser.validateAction(action);
  witness = armAgentActionEvidence(page, { type: 'popup', url: approvedUrl }, { origins: [origin], timeoutMs: 6000 });
  const evidence = witness.awaitEvidence();
  void evidence.catch(() => {});
  const firstPopup = page.waitForEvent('popup', { timeout: 4500 });
  void firstPopup.catch(() => {});
  await browser.act(action, 4000, baseline);
  unsolicitedGate.resolve();

  const unsolicited = await firstPopup;
  await unsolicited.waitForLoadState('domcontentloaded');
  assert.equal(unsolicited.url(), `${origin}/unrequested`);
  assert.equal(await unsolicited.opener(), page);
  assert.equal(requests.includes('GET /approved'), false);
  await assert.rejects(browser.adoptActionPopup(unsolicited, approvedUrl), { code: 'POPUP_UNVERIFIED' });
  approvedGate.resolve();

  const receipt = await evidence;
  assert.equal(receipt.evidence.url, approvedUrl);
  assert.notEqual(receipt.popup, unsolicited);
  assert.equal(await receipt.popup.opener(), page);
  const adopted = await browser.adoptActionPopup(receipt.popup, approvedUrl);
  assert.equal(adopted.openerPageId, baseline.pageId);
  assert.equal((await browser.inspectTabs()).find(tab => tab.pageId === adopted.openedPageId)?.url, approvedUrl);
  assert.equal(unsolicited.isClosed(), false);
  assert.equal(await unsolicited.locator('output').textContent(), 'Untouched fixture');
  assert.deepEqual(requests.filter(request => !request.startsWith('GET ')), []);
  assert.equal(requests.filter(request => request === 'GET /prepare-receipt').length, 1, 'the authorized click fired exactly once');
});
