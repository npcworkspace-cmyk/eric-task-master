import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright';
import { armAgentActionEvidence } from '../src/runtime/agent-action-events.mjs';

const markup = `<!doctype html><button id="post" onclick="fetch('/receipt?scope=local', {method:'POST'})">Send fixture</button>
  <button id="popup" onclick="const pop=window.open('about:blank');setTimeout(()=>pop.location.href='/popup',40)">Open fixture</button>
  <a href="/download">Download fixture</a><iframe src="/frame"></iframe>`;

test('a navigation immediately releases pending blank-popup listeners without a delivery',async()=>{
  const url=()=> 'https://fixture.test/';
  const frame={url,page:()=>page,isDetached:()=>false,parentFrame:()=>null};
  const page=Object.assign(new EventEmitter(),{url,mainFrame:()=>frame,isClosed:()=>false});
  const popup=Object.assign(new EventEmitter(),{opener:async()=>page,isClosed:()=>false,url:()=> 'about:blank'});
  const watcher=armAgentActionEvidence(page,{type:'popup',url:url()+'next'});
  try {
    page.emit('popup',popup);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(popup.listenerCount('close'),1);
    page.emit('framenavigated',frame);
    assert.equal(popup.listenerCount('close'),0);
    assert.equal(popup.listenerCount('framenavigated'),0);
  } finally {watcher.dispose();}
  await assert.rejects(watcher.awaitEvidence(),{code:'ACTION_EVIDENCE_DISPOSED'});
});

async function fixture(t) {
  let slowResponse;
  let readySlow;
  const slowStarted = new Promise((resolve) => { readySlow = resolve; });
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/slow') { slowResponse = response; readySlow(); return; }
    if (url.pathname === '/redirect') { response.writeHead(302, { location: '/receipt?scope=redirect' }); response.end(); return; }
    if (url.pathname === '/receipt') { response.writeHead(request.method === 'POST' ? 201 : 200); response.end('fixture only'); return; }
    if (url.pathname === '/download') {
      response.writeHead(200, { 'content-disposition': 'attachment; filename="fixture.txt"', 'content-type': 'text/plain' });
      response.end('fixture only'); return;
    }
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(url.pathname === '/' ? markup : '<!doctype html><p>Fixture only</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ acceptDownloads: true });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await context.newPage();
  const peer = await context.newPage();
  await Promise.all([page.goto(origin), peer.goto(origin)]);
  return {
    origin, page, peer, slowStarted, finishSlow() { slowResponse.writeHead(200); slowResponse.end('fixture only'); },
  };
}

test('pre-armed real response uses exact URL, method, status and source document; no default redirect', { timeout: 25_000 }, async (t) => {
  const { origin, page, peer, slowStarted, finishSlow } = await fixture(t);
  const req = { type: 'response', url: `${origin}/receipt?scope=local`, method: 'POST', status: 201 };
  const originalCount = page.listenerCount('request');
  const armed = armAgentActionEvidence(page, req);
  await peer.locator('#post').click();
  const child = page.frames().find((frame) => frame !== page.mainFrame());
  await child.evaluate(() => fetch('/receipt?scope=local', { method: 'POST' }).then((response) => response.text()));
  let matched = false;
  void armed.awaitEvidence().then(() => { matched = true; });
  assert.equal(matched, false);
  await page.evaluate(() => fetch('/receipt?scope=wrong', { method: 'POST' }).then((response) => response.text()));
  assert.equal(matched, false);
  await page.locator('#post').click();
  const { evidence } = await armed.awaitEvidence();
  assert.deepEqual(evidence, { type: 'response', url: `${origin}/receipt`, method: 'POST', status: 201, redirects: 0 });
  assert.equal(page.listenerCount('request'), originalCount);

  await page.evaluate(() => { void fetch('/slow'); });
  await slowStarted;
  const late = armAgentActionEvidence(page, { type: 'response', url: `${origin}/slow`, method: 'GET', status: 200 }, { timeoutMs: 220 });
  finishSlow();
  await assert.rejects(late.awaitEvidence(), { code: 'ACTION_EVIDENCE_TIMEOUT' });

  const redirect = { type: 'response', url: `${origin}/receipt?scope=redirect`, method: 'GET', status: 200 };
  const denied = armAgentActionEvidence(page, redirect, { timeoutMs: 220 });
  await page.evaluate(() => fetch('/redirect').then((response) => response.text()));
  await assert.rejects(denied.awaitEvidence(), { code: 'ACTION_EVIDENCE_TIMEOUT' });
  const optedIn = armAgentActionEvidence(page, { ...redirect, allowRedirects: true });
  await page.evaluate(() => fetch('/redirect').then((response) => response.text()));
  assert.equal((await optedIn.awaitEvidence()).evidence.redirects, 1);
  assert.equal(page.listenerCount('request'), originalCount);
});

test('popup/download are page-scoped and do not close other tabs, save files, or leave watchers running', { timeout: 25_000 }, async (t) => {
  const { origin, page, peer } = await fixture(t);
  const originalRequests = page.listenerCount('popup');
  assert.throws(() => armAgentActionEvidence(page, { type: 'popup', url: 'https://unauthorized.example/' }), {
    code: 'ACTION_EVIDENCE_ORIGIN_DENIED'
  });
  const popupWatch = armAgentActionEvidence(page, { type: 'popup', url: `${origin}/popup` });
  assert.throws(() => armAgentActionEvidence(page, { type: 'popup', url: `${origin}/popup` }), { code: 'ACTION_EVIDENCE_BUSY' });
  const unrelated = peer.waitForEvent('popup');
  await peer.locator('#popup').click();
  const otherPopup = await unrelated;
  await page.locator('#popup').click();
  const { evidence, popup } = await popupWatch.awaitEvidence();
  assert.notEqual(popup, otherPopup);
  assert.equal(await popup.opener(), page);
  assert.equal(otherPopup.isClosed(), false);
  assert.equal(evidence.url, `${origin}/popup`);
  assert.equal(page.listenerCount('popup'), originalRequests);

  const downloadWatch = armAgentActionEvidence(page, { type: 'download', url: `${origin}/download` });
  await page.getByRole('link', { name: 'Download fixture' }).click();
  const result = await downloadWatch.awaitEvidence();
  assert.equal(result.download.page(), page);
  assert.equal(result.evidence.suggestedFilename, 'fixture.txt');
  assert.equal(result.evidence.type, 'download');

  const controller = new AbortController();
  const cancel = armAgentActionEvidence(page, { type: 'popup', url: `${origin}/popup` }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancel.awaitEvidence(), { code: 'ACTION_EVIDENCE_ABORTED' });
  assert.equal(page.listenerCount('popup'), originalRequests);
});
