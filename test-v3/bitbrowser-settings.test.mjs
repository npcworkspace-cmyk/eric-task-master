import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

async function vendor(t, reply) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ method: request.method, url: request.url, key: request.headers['x-api-key'], body: JSON.parse(Buffer.concat(chunks)) });
    reply(response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, requests };
}

test('BitBrowser endpoint settings authorize callers, pin the env key, and survive a restart', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-bit-settings-'));
  const configPath = path.join(dataDir, 'config.json');
  const restore = ['ERIC_TASK_MASTER_BITBROWSER_URL', 'ERIC_TASK_MASTER_BITBROWSER_KEY'].map(name => [name, process.env[name]]);
  const success = (response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ success: true, data: { list: [{ name: 'fixture-profile-never-returned' }] } }));
  };
  const environment = await vendor(t, success);
  const alternative = await vendor(t, success);
  const redirect = await vendor(t, (response) => {
    response.writeHead(307, { Location: `${alternative.endpoint}/must-not-be-called` });
    response.end();
  });
  const oversized = await vendor(t, (response) => response.end('x'.repeat(130 * 1024)));
  const apiKey = 'bitbrowser-api-key-test-only';
  let manager, token, workerConnection;
  t.after(async () => {
    await manager?.stop();
    for (const [name, value] of restore) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await removeTestTree(dataDir);
  });
  process.env.ERIC_TASK_MASTER_BITBROWSER_URL = environment.endpoint;
  process.env.ERIC_TASK_MASTER_BITBROWSER_KEY = apiKey;
  async function start() {
    manager = await createManager({ dataDir, port: 0, taskServiceFactory: async ({ getBitBrowserConnection }) => {
      workerConnection = getBitBrowserConnection;
      return { close: async () => {} };
    } });
    await manager.start();
    token = JSON.parse(await readFile(configPath, 'utf8')).managerToken;
  }
  await start();
  function settings(options = {}) {
    const { body, authenticated = true, testConnection = false, origin } = options;
    const url = `http://127.0.0.1:${manager.address.port}/v1/integrations/bitbrowser${testConnection ? '/test' : ''}`;
    return fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
        ...(origin ? { origin } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  }

  assert.equal((await settings({ authenticated: false })).status, 401);
  assert.equal((await settings({ authenticated: false, body: { endpoint: alternative.endpoint }, origin: 'https://not-the-dashboard.invalid' })).status, 401);
  assert.deepEqual(await (await settings()).json(), { ok: true, endpoint: environment.endpoint, source: 'environment', keyConfigured: true });
  assert.deepEqual(await (await settings({ body: {}, testConnection: true })).json(), { ok: true, connected: true });
  assert.deepEqual(environment.requests, [{ method: 'POST', url: '/browser/list', key: apiKey, body: { page: 0, pageSize: 1 } }]);

  for (const endpoint of ['https://example.invalid:54345', `${environment.endpoint}/path`, `${environment.endpoint}?x`, `${environment.endpoint}/#`, 'http://u:p@127.0.0.1:54345']) {
    assert.equal((await settings({ body: { endpoint } })).status, 400);
  }
  assert.equal((await settings({ body: { endpoint: alternative.endpoint, apiKey } })).status, 400);
  assert.equal(environment.requests.length, 1);

  assert.deepEqual(await (await settings({ body: { endpoint: alternative.endpoint }, testConnection: true })).json(), { ok: true, connected: true });
  assert.equal(alternative.requests.length, 1);
  assert.equal(alternative.requests[0].key, undefined);
  assert.equal((await (await settings()).json()).endpoint, environment.endpoint);
  assert.equal((await settings({ body: { endpoint: redirect.endpoint }, testConnection: true })).status, 502);
  assert.equal(alternative.requests.length, 1);
  assert.equal((await settings({ body: { endpoint: oversized.endpoint }, testConnection: true })).status, 502);

  const before = await workerConnection();
  assert.equal(before.apiKey, apiKey);
  assert.deepEqual(await (await settings({ body: { endpoint: `${alternative.endpoint}/` } })).json(), {
    ok: true, endpoint: alternative.endpoint, source: 'saved', keyConfigured: false
  });
  assert.deepEqual(await workerConnection(), { endpoint: alternative.endpoint, source: 'saved', apiKey: undefined });
  assert.equal(before.endpoint, environment.endpoint);
  assert.equal((await readFile(configPath, 'utf8')).includes(apiKey), false);

  await manager.stop();
  await start();
  assert.deepEqual(await (await settings()).json(), { ok: true, endpoint: alternative.endpoint, source: 'saved', keyConfigured: false });
  assert.deepEqual(await workerConnection(), { endpoint: alternative.endpoint, source: 'saved', apiKey: undefined });
});
