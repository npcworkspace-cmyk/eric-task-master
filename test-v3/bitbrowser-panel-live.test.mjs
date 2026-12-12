import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const exec = promisify(execFile);
const route = '/v1/integrations/bitbrowser';

test('real Dashboard saves and probes BitBrowser, and CLI uses the saved endpoint without leaking a different origin’s key', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'etm-bit-panel-'));
  const secret = 'synthetic-test-bit-key-only';
  const profileId = 'fixture-bit-profile';
  const endpointVar = 'ERIC_TASK_MASTER_BITBROWSER_URL';
  const keyVar = 'ERIC_TASK_MASTER_BITBROWSER_KEY';
  const previous = { [endpointVar]: process.env[endpointVar], [keyVar]: process.env[keyVar] };
  const received = [];
  let allowProbe = true, redirectProbe = false, redirectRequests = 0;
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const fields = Buffer.concat(chunks).toString('utf8');
    received.push({ method: request.method, url: request.url, hasKey: Boolean(request.headers['x-api-key']),
      body: fields ? JSON.parse(fields) : null });
    if (request.url === '/not-followed') redirectRequests++;
    if (request.url === '/browser/list' && redirectProbe) {
      response.writeHead(307, { location: '/not-followed' }); response.end(); return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url === '/browser/list' && allowProbe
      ? { success: true, data: { list: [{ id: profileId, name: 'synthetic-private-profile-label' }], total: 1 } }
      : request.url === '/browser/pids' ? { success: true, data: {} }
        : request.url === '/browser/opened/ids' ? { success: true, data: [] }
          : { success: false, msg: 'synthetic-private-vendor-error' }));
  });
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  const endpoint = `http://127.0.0.1:${fixture.address().port}`;
  let browser, manager;
  t.after(async () => {
    await browser?.close();
    await manager?.stop();
    await new Promise(resolve => { fixture.close(resolve); fixture.closeAllConnections(); });
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await removeTestTree(root);
  });
  // Configure the fake key for a *different* local origin. Saving/testing the
  // real fixture must never deliver that key to its otherwise valid port.
  process.env[endpointVar] = endpoint.endsWith(':54345') ? 'http://127.0.0.1:54346' : 'http://127.0.0.1:54345';
  process.env[keyVar] = secret;
  manager = await startManager({ dataDir: root, port: 0, scope: 'project' });
  const authorized = async (suffix = '', body) => {
    const config = JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8'));
    return fetch(`${manager.baseUrl}${route}${suffix}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${config.managerToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };
  assert.equal((await fetch(`${manager.baseUrl}${route}`)).status, 401);
  assert.equal((await fetch(`${manager.baseUrl}${route}`, { method: 'POST', headers: {
    origin: endpoint, 'content-type': 'application/json'
  }, body: JSON.stringify({ endpoint }) })).status, 401);
  const initial = await (await authorized()).json();
  assert.deepEqual(initial, { ok: true, endpoint: process.env[endpointVar], source: 'environment', keyConfigured: true });
  for (const invalid of ['https://example.invalid:54345', `${endpoint}/browser/open`, `${endpoint}?token=synthetic`,
    endpoint.replace('http://', 'http://user:synthetic@')]) {
    assert.equal((await authorized('/test', { endpoint: invalid })).status, 400);
  }
  assert.equal(received.length, 0);

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
  await page.goto(`${manager.baseUrl}/dashboard/`);
  await page.locator('[data-view="profiles"]').click();
  const input = page.locator('#bitbrowser-endpoint');
  await page.waitForFunction(value => document.getElementById('bitbrowser-endpoint')?.value === value, initial.endpoint);
  await input.fill(endpoint);
  const testButton = page.locator('#bitbrowser-test');
  const saveButton = page.locator('#bitbrowser-save');
  assert.equal(await page.locator('#bitbrowser-form input[type="password"]').count(), 0);
  const testReply = page.waitForResponse(response => new URL(response.url()).pathname === `${route}/test`);
  await testButton.click();
  assert.deepEqual(await (await testReply).json(), { ok: true, connected: true });
  await page.waitForFunction(() => document.querySelector('#bitbrowser-status')?.textContent.trim());
  assert.equal((await (await authorized()).json()).endpoint, initial.endpoint, 'a connection test must not save the draft');
  assert.deepEqual(received, [{ method: 'POST', url: '/browser/list', hasKey: false, body: { page: 0, pageSize: 1 } }]);

  const saveReply = page.waitForResponse(response => new URL(response.url()).pathname === route && response.request().method() === 'POST');
  await saveButton.click();
  assert.deepEqual(await (await saveReply).json(), { ok: true, endpoint, source: 'saved', keyConfigured: false });
  const html = await page.content();
  assert.ok(!html.includes(secret) && !html.includes('synthetic-private-profile-label'));
  let config = await readFile(path.join(root, 'config.json'), 'utf8');
  assert.ok(config.includes(endpoint) && !config.includes(secret));

  allowProbe = false;
  const failure = await authorized('/test', { endpoint });
  assert.ok(failure.status >= 400);
  assert.ok(!(await failure.text()).includes('synthetic-private-vendor-error'));
  redirectProbe = true;
  assert.ok((await authorized('/test', { endpoint })).status >= 400);
  assert.equal(redirectRequests, 0);

  const shots = process.env.ETM_BIT_PANEL_ARTIFACT_DIR;
  if (shots) {
    await mkdir(shots, { recursive: true });
    await page.locator('#bitbrowser-form').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, 'bitbrowser-settings-desktop.png') });
  }
  await page.setViewportSize({ width: 375, height: 780 });
  await page.locator('#bitbrowser-form').scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'settings must not overflow the mobile viewport');
  if (shots) await page.screenshot({ path: path.join(shots, 'bitbrowser-settings-mobile.png') });

  const call = async (...args) => {
    const { stdout } = await exec(process.execPath, [cli, ...args, '--state-dir', root, '--port', String(manager.address.port), '--json'],
      { windowsHide: true, timeout: 12_000 });
    return JSON.parse(stdout);
  };
  await call('ops', 'bind-bit', profileId);
  const operation = await call('ops', 'start', '--profile', `bit:${profileId}`);
  assert.equal(operation.mode, 'operations');
  for (let attempt = 0; !received.some(({ url }) => url === '/browser/open') && attempt < 35; attempt++) await delay(100);
  const opened = received.find(({ url }) => url === '/browser/open');
  assert.equal(opened?.body?.id, profileId, 'a new CLI operation on the still-running Manager uses the saved vendor endpoint');
  assert.ok(received.every(({ hasKey }) => !hasKey), 'local panel settings cannot redirect the existing environment key');

  await manager.stop();
  manager = await startManager({ dataDir: root, port: 0, scope: 'project' });
  assert.deepEqual(await (await authorized()).json(), { ok: true, endpoint, source: 'saved', keyConfigured: false });
  config = await readFile(path.join(root, 'config.json'), 'utf8');
  assert.ok(!config.includes(secret));
});
