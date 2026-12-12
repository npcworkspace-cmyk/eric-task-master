import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { createAgentNetwork } from '../src/runtime/agent-network.mjs';

const secret = 'fixture-secret-do-not-retain';
const MAX_WAIT_MS = 6_000;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('network observation is read-only, bounded and scoped to the exact origin and projected fields', { timeout: 40_000 }, async (t) => {
  const foreign = http.createServer((_req, res) => {
    const body = '{"label":"from-foreign-origin"}';
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  const sockets = new Set();
  const local = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://fixture.test').pathname;
    if (pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>Passive network fixture</title><script>window.fixtureFailure = () => console.error(${JSON.stringify(secret)});</script>`);
      return;
    }
    if (pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ label: 'event', token: secret })}\n\n`);
      return;
    }
    if (pathname === '/api/missing') { res.writeHead(404); res.end('Fixture missing'); return; }
    const body = JSON.stringify(pathname === '/api/items'
      ? { label: 'item', notPicked: secret, details: { visible: 'kept', token: secret, otp: secret, signature: secret } }
      : { label: 'from-prefix-neighbor' });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  local.on('upgrade', (req, socket) => {
    const wsAccept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('error', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept + '\r\n\r\n');
    const text = Buffer.from(JSON.stringify({ label: 'socket', token: secret }));
    assert.ok(text.length < 126);
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([foreign, local].map(server => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }));
  });

  const [origin, otherOrigin] = await Promise.all([listen(local), listen(foreign)]);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const other = await context.newPage();
  await Promise.all([page.goto(origin), other.goto(origin)]);
  const observation = createAgentNetwork();
  t.after(() => observation.stop());
  await assert.rejects(observation.start(page, { prefix: '/api', pick: ['otp'] }), { code: 'INVALID_NETWORK_OBSERVATION' });
  assert.deepEqual(await observation.start(page, { prefix: '/api', pick: ['label', 'details'], streams: true }), { active: true, next: 0 });
  await page.evaluate(async (foreignOrigin) => {
    window.fixtureFailure();
    const event = new Promise((resolve, reject) => {
      const source = new EventSource('/api/events');
      source.onmessage = () => { source.close(); resolve(); };
      source.onerror = () => { source.close(); reject(new Error('Fixture SSE failed')); };
    });
    const socket = new Promise((resolve, reject) => {
      const stream = new WebSocket('ws://' + location.host + '/api/socket');
      stream.onmessage = () => { stream.close(); resolve(); };
      stream.onerror = () => reject(new Error('Fixture WS failed'));
    });
    await Promise.all([
      fetch('/api/items?token=query-credential', { cache: 'no-cache' }).then(response => response.json()),
      fetch('/api-neighbor', { cache: 'no-cache' }).then(response => response.json()),
      fetch(foreignOrigin + '/api/items', { cache: 'no-cache' }).then(response => response.json()),
      fetch('/api/missing', { cache: 'no-cache' }), event, socket
    ]);
  }, otherOrigin);
  const readDeadline = Date.now() + MAX_WAIT_MS;
  let state;
  do {
    state = observation.read(page);
    const kinds = new Set(state.rows.map(row => row.type));
    if (['json', 'sse', 'websocket', 'console-error', 'http-status'].every(kind => kinds.has(kind))) break;
    await pause(30);
  } while (Date.now() < readDeadline);
  const { rows } = state;
  const byType = (type) => rows.filter(row => row.type === type);
  assert.equal(byType('json').length, 1, JSON.stringify(rows));
  assert.deepEqual(byType('json')[0].data, { label: 'item', details: { visible: 'kept' } });
  assert.deepEqual(byType('sse').map(item => item.data), [{ label: 'event' }]);
  assert.deepEqual(byType('websocket').map(item => item.data), [{ label: 'socket' }]);
  assert.ok(byType('http-status').some(row => row.status === 404 && row.method === 'GET'));
  assert.equal(byType('console-error').length, 1);
  const serialized = JSON.stringify(rows);
  assert.equal(serialized.includes(secret), false);
  for (const privateText of ['query-credential', '/api/items', 'from-foreign-origin', 'from-prefix-neighbor']) assert.equal(serialized.includes(privateText), false);
  assert.ok(rows.every(row => /^[0-9a-f]{12}$/u.test(row.route)));
  assert.deepEqual(observation.read(other), { active: false, rows: [], next: 0, dropped: 0 });
  assert.deepEqual(observation.read(page, { after: state.next }).rows, []);

  await page.goto(otherOrigin);
  assert.deepEqual(observation.read(page), { active: false, rows: [], next: 0, dropped: 0 });
  await page.goto(origin);
  assert.equal(observation.read(page).active, false, 'returning to the original origin must not restart capture');
});

test('passive JSON, SSE and WS can include only explicitly authorized API origins under the selected site', { timeout: 40_000 }, async (t) => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://' + req.headers.host);
    const isApi = url.hostname === 'api.fixture.localhost';
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Scoped passive fixture</title>');
    } else if (url.pathname === '/api/redirect') {
      res.writeHead(302, { 'Access-Control-Allow-Origin': '*', Location: 'http://unlisted.fixture.localhost:' + url.port + '/api/items' });
      res.end();
    } else if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: ' + JSON.stringify({ label: isApi ? 'authorized-event' : 'excluded-event', password: secret }) + '\n\n');
    } else if (url.pathname === '/api/compressed' || url.pathname === '/api/oversized') {
      const oversized = url.pathname === '/api/oversized';
      const bytes = gzipSync(JSON.stringify({
        label: oversized ? 'excluded-oversized' : 'authorized-compressed',
        padding: 'x'.repeat((oversized ? 600 : 495) * 1024)
      }));
      res.writeHead(200, {
        'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json',
        'Content-Encoding': 'gzip', 'Transfer-Encoding': 'chunked'
      });
      const middle = Math.floor(bytes.length / 2);
      res.write(bytes.subarray(0, middle));
      res.end(bytes.subarray(middle));
    } else {
      const body = JSON.stringify({ label: isApi ? 'authorized-data' : 'excluded-data', accessToken: secret });
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    }
  });
  server.on('upgrade', (req, socket) => {
    const wsAccept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('error', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept + '\r\n\r\n');
    const label = req.headers.host.startsWith('api.fixture.localhost:') ? 'authorized-frame' : 'excluded-frame';
    const text = Buffer.from(JSON.stringify({ label, cookie: secret }));
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await listen(server);
  const hostnameOrigin = (hostname) => 'http://' + hostname + ':' + server.address().port;
  const pageOrigin = hostnameOrigin('app.fixture.localhost');
  const api = hostnameOrigin('api.fixture.localhost');
  const notRequested = hostnameOrigin('unlisted.fixture.localhost');
  const lookalike = hostnameOrigin('api.notfixture.localhost');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pageOrigin);
  const observation = createAgentNetwork();
  t.after(() => observation.stop());
  const baseOptions = { prefix: '/api', pick: ['label'], streams: true };
  const scopedOptions = {
    ...baseOptions, siteRoot: 'fixture.localhost',
    extraOrigins: [api], allowedOrigins: [pageOrigin, api, notRequested, lookalike]
  };

  for (const override of [
    { siteRoot: undefined }, { siteRoot: '*.fixture.localhost' }, { siteRoot: 'localhost' }, { siteRoot: 'other.localhost' },
    { allowedOrigins: ['*'] }, { allowedOrigins: [api] }, { allowedOrigins: [pageOrigin] },
    { extraOrigins: [lookalike] }, { extraOrigins: [api + '/api'] }, { extraOrigins: [api + '?api_key=hidden'] },
    { extraOrigins: [api.replace('http://', 'http://name:password@')] },
    { extraOrigins: [api.replace('http:', 'https:')], allowedOrigins: [pageOrigin, api.replace('http:', 'https:')] },
    { extraOrigins: [api.replace(/:\d+$/u, ':1')] }
  ]) {
    await assert.rejects(observation.start(page, { ...scopedOptions, ...override }), { code: 'INVALID_NETWORK_OBSERVATION' });
  }

  await observation.start(page, scopedOptions);
  await page.evaluate(async ({ allowed, excluded }) => {
    const exercise = (origin) => Promise.all([
      fetch(origin + '/api/items?token=query-secret', { cache: 'no-store' }).then(response => response.json()),
      new Promise((resolve, reject) => {
        const client = new EventSource(origin + '/api/events');
        client.onmessage = () => { client.close(); resolve(); };
        client.onerror = () => { client.close(); reject(new Error('Fixture EventSource did not connect')); };
      }),
      new Promise((resolve, reject) => {
        const client = new WebSocket(origin.replace('http:', 'ws:') + '/api/socket');
        client.onmessage = () => { client.close(); resolve(); };
        client.onerror = () => reject(new Error('Fixture WebSocket did not connect'));
      })
    ]);
    await Promise.all([
      exercise(allowed), exercise(excluded),
      ...['redirect', 'compressed', 'oversized'].map(route => fetch(allowed + '/api/' + route).then(response => response.json()))
    ]);
  }, { allowed: api, excluded: notRequested });

  const nextDeadline = Date.now() + MAX_WAIT_MS;
  let rows;
  do {
    rows = observation.read(page).rows;
    if (rows.filter(row => row.data?.label.startsWith('authorized-')).length === 4) break;
    await pause(25);
  } while (Date.now() < nextDeadline);
  await pause(50);
  rows = observation.read(page).rows;
  assert.deepEqual(rows.filter(row => row.data).map(({ type, data }) => [type, data.label]).sort(), [
    ['json', 'authorized-compressed'], ['json', 'authorized-data'], ['sse', 'authorized-event'], ['websocket', 'authorized-frame']
  ]);
  assert.ok(rows.every(row => !row.data || Object.keys(row.data).join() === 'label'));
  const serialized = JSON.stringify(rows);
  assert.doesNotMatch(serialized, new RegExp('excluded-|query-secret|' + secret, 'u'));
  assert.doesNotMatch(serialized, /fixture\.localhost|\/api\//u);

  await page.goto(api);
  assert.equal(observation.read(page).active, false, 'allowed API origins do not authorize main-frame navigation for this capture');
  await page.goto(pageOrigin);
  assert.deepEqual(observation.read(page).rows, [], 'returning to the main origin does not expose the previous document capture');
});
