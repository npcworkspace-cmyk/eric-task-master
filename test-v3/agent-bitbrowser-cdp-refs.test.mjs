import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { startManager } from '../src/manager.mjs';
import { runTaskWorker } from '../src/runtime/task-worker.mjs';
import { removeTestTree } from './test-fs.mjs';

test('real CDP-attached default context uses the exact observed node and closed-shadow selector engines', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'etm-bit-cdp-refs-'));
  const chromeDir = path.join(root, 'chrome');
  const profileId = 'local-cdp-fixture';
  const lifecycle = [];
  let manager, chrome, ws;
  const fixture = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <main><h1>Local CDP fixture</h1><button id="target">Fixture target</button>
        <button id="replace">Replace target</button><output id="count">0</output><div id="closed"></div></main>
        <script>
          document.querySelector('#replace').onclick = () => {
            const target = document.querySelector('#target'); target.replaceWith(target.cloneNode(true));
          };
          document.querySelector('main').onclick = (event) => {
            if (event.target.id === 'target') { const count = document.querySelector('#count'); count.textContent = String(Number(count.textContent) + 1); }
          };
          const shadow = document.querySelector('#closed').attachShadow({ mode: 'closed' });
          const deep = document.createElement('button'); deep.textContent = 'Exact closed-shadow fixture'; shadow.append(deep);
        </script>`);
      return;
    }
    if (request.method !== 'POST') { response.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const send = (data) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ success: true, data }));
    if (request.url === '/browser/pids' && input.ids?.[0] === profileId) return send(ws ? { [profileId]: process.pid } : {});
    if (request.url === '/browser/opened/ids') return send(ws ? [profileId] : []);
    if (request.url === '/browser/open' && input.id === profileId) {
      lifecycle.push('open');
      chrome = await chromium.launchPersistentContext(chromeDir, { channel: 'chrome', headless: true,
        args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'] });
      const [port, endpoint] = (await readFile(path.join(chromeDir, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/u);
      ws = `ws://127.0.0.1:${port}${endpoint}`;
      return send({ ws, pid: process.pid });
    }
    if (request.url === '/browser/close' && input.id === profileId) {
      lifecycle.push('close');
      await chrome?.close();
      ws = null;
      return send({});
    }
    response.writeHead(404).end();
  });
  t.after(async () => {
    await manager?.stop();
    await chrome?.close();
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
    await removeTestTree(root);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${fixture.address().port}`;
  const origin = `http://bit-selector-fixture.localhost:${fixture.address().port}`;
  const state = path.join(root, 'state');
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const { managerToken } = JSON.parse(await readFile(path.join(state, 'config.json'), 'utf8'));
  const api = async (route, body, status = 200) => {
    const response = await fetch(`${manager.baseUrl}/v1${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${managerToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(25000)
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  await api('/integrations/bitbrowser', { endpoint });
  const { profile } = await api('/profiles', { name: 'Local synthetic Bit endpoint', bitProfileId: profileId }, 201);
  const { operation } = await api('/operations?detail=full', {
    profileId: profile.id, mode: 'operations', showCursor: false, authorization: { origins: [origin], allowedActions: ['navigate', 'click', 'read'] }
  }, 201);
  const route = `/operations/${operation.id}`;
  let sequence = 0;
  const run = async (kind, payload, status = 'confirmed') => {
    const { command } = await api(`${route}/commands?waitMs=21000&detail=full`, { commandId: `cdp-ref-${++sequence}`, kind, payload });
    assert.equal(command.status, status, JSON.stringify(command));
    return command;
  };
  const action = (value, status) => run('batch', { actions: [value] }, status);
  await action({ type: 'navigate', value: `${origin}/` });
  const targetRef = async () => {
    const seen = await run('observe');
    const target = seen.result.items.find(item => item.role === 'button' && item.name === 'Fixture target');
    assert.ok(target?.ref, JSON.stringify(seen));
    return target.ref;
  };
  await action({ type: 'click', target: { ref: await targetRef() }, expected: { selector: '#count', text: '1' } });
  const oldRef = await targetRef();
  await action({ type: 'click', target: { selector: '#replace' }, effect: false });
  const stale = await action({ type: 'click', target: { ref: oldRef } }, 'stopped');
  assert.equal(stale.result.code, 'STALE_OBSERVATION');
  assert.equal((await action({ type: 'read', target: { selector: '#count' } })).result.actions[0].text, '1');

  const frames = await run('frames');
  const main = frames.result.frames.find(frame => frame.main);
  const deep = await run('frames', { inspect: true, frameId: main.frameId, shadowOnly: true });
  const item = deep.result.items.find(candidate => candidate.name === 'Exact closed-shadow fixture');
  assert.ok(item?.deepRef, JSON.stringify(deep));
  const read = await action({ type: 'read', target: { deepRef: item.deepRef, frameId: main.frameId } });
  assert.equal(read.result.actions[0].text, 'Exact closed-shadow fixture');
  const stopped = await api(`${route}/actions`, { action: 'stop' });
  assert.equal(stopped.result.cleanup.status, 'confirmed');
  assert.deepEqual(lifecycle, ['open', 'close']);
  assert.equal((await api('/profiles')).profiles[0].state, 'idle');
});

for (const closed of [true, false]) {
  test(`selector setup failure on an attached window reports ${closed ? 'confirmed' : 'uncertain'} cleanup`, { timeout: 5000 }, async t => {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), 'etm-bit-selector-cleanup-'));
    t.after(() => removeTestTree(outputDir));
    let opened = false, closes = 0, registrations = 0;
    const cleanup = Promise.withResolvers();
    const result = await runTaskWorker({ taskId: 'fixture-selector-cleanup', outputDir, builtin: 'fast-operations',
      profile: { bitProfileId: 'synthetic-no-browser' } }, {
      loadPlaywright: async () => ({ selectors: { register: async () => {
        if (opened) registrations++;
        throw new Error('Synthetic registration failure');
      } } }),
      loadBitBrowser: async () => ({ openBitBrowserTask: async () => {
        opened = true;
        return { context: { pages: () => assert.fail('no task page operations after failed setup'), close: async () => {
          closes++;
          if (!closed) throw new Error('Synthetic close failure');
        } } };
      } }),
      sendMessage: () => {},
      sendCleanup: async message => { cleanup.resolve(message); return true; }
    });
    assert.equal(result.error.code, 'BITBROWSER_SELECTOR_SETUP_FAILED');
    assert.equal(registrations, 2);
    assert.equal(closes, 1);
    assert.equal((await cleanup.promise).browserClosed, closed);
  });
}
