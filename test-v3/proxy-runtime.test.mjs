import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createProxyFixture } from '../scripts/fixtures/proxy-fixture.mjs';
import { createProfileProxyRuntime, createProxyRetryState, probeProxyRecord, receiveProxyAck, requestProxyJson } from '../src/runtime/proxy-runtime.mjs';
import { proxyChromeArguments } from '../src/runtime/browser-engine.mjs';
import { runProfileWorker } from '../src/runtime/profile-worker.mjs';
import { runTaskWorker } from '../src/runtime/task-worker.mjs';
import { Server } from 'proxy-chain';
import { cachedDiagnosticProxy, curlCheck } from '../scripts/diagnose-proxy-live.mjs';
import { removeTestTree } from './test-fs.mjs';

function proxyRequest(server, target, { method = 'GET', body } = {}) {
  const url = new URL(server);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: url.hostname, port: url.port, path: target, method,
      headers: { Host: new URL(target).host, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) } });
    request.on('error', reject);
    request.on('response', async (response) => {
      let text = '';
      for await (const chunk of response) text += chunk;
      resolve({ status: response.statusCode, text });
    });
    request.end(body);
  });
}

for (const protocol of ['http', 'socks5']) {
  test(`proxy-only check actually uses authenticated ${protocol} transport and optional observed-IP geography`, async (t) => {
    const fixture = await createProxyFixture({ protocol });
    t.after(() => fixture.close());
    const result = await probeProxyRecord(fixture.record, fixture);
    assert.equal(result.lastCheck.ip, fixture.ip);
    assert.equal(result.lastCheck.verification, 'proxy');
    assert.equal(result.lastCheck.country, 'Fixture Country');
    assert.equal(result.lastCheck.countryCode, 'US');
    assert.equal(result.lastCheck.timeZone, 'America/New_York');
    assert.equal(result.lastCheck.latitude, 40.7);
    assert.equal(result.lastCheck.longitude, -74.0);
    assert.ok(fixture.authentications > 0);
    assert.ok(fixture.upstreamRequests > 0);
    const unknown = await probeProxyRecord(fixture.record, { ipCheckUrl: fixture.ipCheckUrl, geoUrl: '' });
    assert.equal(unknown.lastCheck.status, 'ok');
    assert.equal(unknown.lastCheck.country, null);
    assert.equal(unknown.lastCheck.timeZone, null);
    assert.equal(unknown.lastCheck.latitude, null);
  });
}

test('browser verification is gated until both observed IP and geography acknowledgements succeed', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const messages = [];
  let geoAck;
  const runtime = await createProfileProxyRuntime({ proxyRecord: fixture.record }, {
    ...fixture,
    sendMessage: (message) => {
      messages.push(message);
      if (message.lastCheck?.country) geoAck = message;
      else receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId, ok: true });
    }
  });
  t.after(() => runtime.close());
  assert.equal(new URL(runtime.server).hostname, '127.0.0.1');
  assert.equal(messages[0].cache.endpoint.password, 'fixture-password', 'cache is sent privately, not omitted from internal IPC');
  assert.equal((await proxyRequest(runtime.server, 'http://business.invalid/')).status, 503);
  const page = await proxyRequest(runtime.server, runtime.initialUrl);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /fixture-password|fixture-user/u);
  const browserData = await requestProxyJson(runtime.server, fixture.ipCheckUrl);
  const posted = proxyRequest(runtime.server, runtime.initialUrl, { method: 'POST', body: JSON.stringify(browserData) });
  const checking = runtime.verifyBrowser();
  while (!geoAck) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await proxyRequest(runtime.server, 'http://business.invalid/')).status, 503, 'enriched pending ACK cannot open business traffic');
  receiveProxyAck({ type: 'proxy_ack', requestId: geoAck.requestId, ok: true });
  assert.equal((await checking).verification, 'browser');
  assert.equal((await posted).status, 200);
});

test('a duplicated actual browser IP fails verification without opening business transport', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const runtime = await createProfileProxyRuntime({ proxyRecord: fixture.record }, {
    ...fixture,
    sendMessage: (message) => receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId,
      ok: !message.lastCheck, error: { code: 'PROXY_IP_IN_USE' } })
  });
  t.after(() => runtime.close());
  const posted = proxyRequest(runtime.server, runtime.initialUrl, { method: 'POST', body: JSON.stringify({ ip: fixture.ip }) });
  await assert.rejects(runtime.verifyBrowser(), { code: 'PROXY_IP_IN_USE' });
  assert.equal((await posted).status, 409);
  assert.equal((await proxyRequest(runtime.server, 'http://business.invalid/')).status, 503);
});

test('failed authentication has a fixed error without secret userinfo or direct fallback', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const record = structuredClone(fixture.record);
  record.config.password = 'private-wrong-password';
  await assert.rejects(probeProxyRecord(record, fixture), (error) => {
    assert.equal(error.code, 'PROXY_CHECK_FAILED');
    assert.equal(error.proxyCache.endpoint.password, 'private-wrong-password');
    assert.equal(error.proxyCache.endpoint.server, record.config.server);
    assert.doesNotMatch(error.message, /private-wrong-password|fixture-user/u);
    assert.doesNotMatch(JSON.stringify(error), /private-wrong-password|fixture-user/u);
    return true;
  });
  assert.equal(fixture.authentications, 0);
});

test('Chrome receives only a loopback proxy address and no bypass or UDP escape option', () => {
  const args = proxyChromeArguments('http://127.0.0.1:12435');
  assert.ok(args.includes('--proxy-bypass-list=<-loopback>'));
  assert.ok(args.includes('--disable-quic'));
  assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.throws(() => proxyChromeArguments('http://private:secret@127.0.0.1:12435'), { code: 'PROXY_ADAPTER_INVALID' });
  assert.throws(() => proxyChromeArguments('http://0.0.0.0:12435'), { code: 'PROXY_ADAPTER_INVALID' });
});

test('native worker never announces ready after proxy rejection and closes adapter after Chrome', async () => {
  const order = [];
  const messages = [];
  const result = await runProfileWorker({ userDataDir: 'isolated' }, {
    prepareProxy: async () => ({ server: 'http://127.0.0.1:14566', initialUrl: 'http://check.invalid/test',
      verifyBrowser: async () => { throw Object.assign(new Error('Exit IP in use'), { code: 'PROXY_IP_IN_USE' }); },
      close: async () => order.push('adapter') }),
    openChrome: async (_profile, options) => {
      assert.equal(options.proxyServer, 'http://127.0.0.1:14566');
      return { ready: async () => {}, close: async () => { order.push('browser'); return true; } };
    }, sendMessage: (message) => messages.push(message), sendCleanup: async () => true
  });
  assert.equal(result.ok, false);
  assert.ok(!messages.some((message) => message.type === 'ready'));
  assert.deepEqual(order, ['browser', 'adapter']);
});

test('unconfirmed native Chrome close keeps its adapter attached for Manager containment', async () => {
  let closed = false;
  await runProfileWorker({ userDataDir: 'isolated' }, {
    prepareProxy: async () => ({ server: 'http://127.0.0.1:14566', initialUrl: 'http://check.invalid/test',
      verifyBrowser: async () => { throw new Error('failure'); }, close: async () => { closed = true; } }),
    openChrome: async () => ({ ready: async () => {}, close: async () => false }),
    sendMessage: () => {}, sendCleanup: async () => true
  });
  assert.equal(closed, false);
});

test('automated worker rejects a conflicting IP before importing user task code and closes in ownership order', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-proxy-worker-'));
  t.after(() => removeTestTree(directory));
  const marker = path.join(directory, 'imported');
  const modulePath = path.join(directory, 'job.mjs');
  await writeFile(modulePath, `import { writeFile } from 'node:fs/promises'; await writeFile(${JSON.stringify(marker)}, 'imported'); export async function run() { return 'ran'; }`);
  const order = [];
  const page = { isClosed: () => false, screenshot: async () => Buffer.from('fixture') };
  const result = await runTaskWorker({ taskId: 'proxy-gate', profile: { userDataDir: path.join(directory, 'profile') },
    modulePath, outputDir: path.join(directory, 'output'), timeoutMs: 5_000 }, {
    prepareProxy: async () => ({ server: 'http://127.0.0.1:14566',
      verifyBrowser: async () => { throw Object.assign(new Error('Exit IP in use'), { code: 'PROXY_IP_IN_USE' }); },
      close: async () => order.push('adapter') }),
    loadPlaywright: async () => ({ chromium: { launchPersistentContext: async (_directory, options) => {
      assert.ok(options.args.includes('--proxy-server=http://127.0.0.1:14566'));
      return { pages: () => [page], close: async () => order.push('browser') };
    } } }), sendMessage: () => {}, sendCleanup: async () => true
  });
  assert.equal(result.state, 'error');
  assert.equal(result.error.code, 'PROXY_IP_IN_USE');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  assert.deepEqual(order, ['browser', 'adapter']);
});

test('dynamic extraction failure is recorded by fixed private IPC without reflecting extraction secrets', async () => {
  const messages = [];
  const record = { revision: 1, config: { source: 'dynamic', protocol: 'http', policy: 'sticky', ttlMinutes: 1440,
    extractUrl: 'https://supplier.invalid/private-token?key=private-key' } };
  await assert.rejects(createProfileProxyRuntime({ proxyRecord: record }, {
    fetchImpl: async () => { throw new Error('https://supplier.invalid/private-token?key=private-key'); },
    sendMessage: (message) => { messages.push(message); receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId, ok: true }); }
  }), { code: 'PROXY_EXTRACT_FAILED' });
  assert.equal(messages[0].lastCheck.status, 'error');
  assert.equal(messages[0].lastCheck.verification, 'browser');
  assert.equal(messages[0].resolutionId, undefined, 'pre-resolution failure has no pending cache candidate');
  assert.doesNotMatch(JSON.stringify(messages), /private-token|private-key/u);
});

test('literal percent escapes in upstream credentials are not decoded into different passwords', async (t) => {
  const username = 'user%3Araw';
  const password = 'pass%2Fraw:session-r24@/#?&+';
  let accepted = false;
  const upstream = new Server({ host: '127.0.0.1', port: 0, verbose: false,
    prepareRequestFunction: (request) => {
      accepted = request.username === username && request.password === password;
      return { requestAuthentication: !accepted, customResponseFunction: () => ({
        headers: { 'Content-Type': 'application/json' }, body: '{"ip":"198.51.100.19"}' }) };
    } });
  upstream.on('requestFailed', () => {});
  await upstream.listen();
  t.after(() => upstream.close(true));
  const result = await probeProxyRecord({ config: { source: 'static', protocol: 'http',
    server: `http://127.0.0.1:${upstream.port}`, username, password } }, { ipCheckUrl: 'http://fixture.invalid/ip', geoUrl: '' });
  assert.equal(result.lastCheck.ip, '198.51.100.19');
  assert.equal(accepted, true);
});

test('cached diagnostic uses the exact valid cache for open policy without invoking extraction', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => { requests++; throw new Error('Extraction must not occur'); });
  const now = () => Date.parse('2026-10-11T08:00:00Z');
  const record = { config: { source: 'dynamic', protocol: 'http', policy: 'open', extractUrl: 'https://must-not-contact.invalid/' },
    cache: { endpoint: { server: 'http://127.0.0.1:12345', username: 'cached', password: 'local-only' },
      acquiredAt: '2026-10-11T07:00:00Z', expiresAt: '2026-10-12T07:00:00Z' } };
  const result = await cachedDiagnosticProxy(record, { now });
  assert.deepEqual(result.endpoint, record.cache.endpoint);
  assert.deepEqual(result.cache, record.cache);
  await assert.rejects(cachedDiagnosticProxy({ ...record, cache: null }, { now }), { code: 'PROXY_CACHE_UNAVAILABLE' });
  await assert.rejects(cachedDiagnosticProxy({ ...record, cache: { ...record.cache, expiresAt: '2026-10-11T07:30:00Z' } }, { now }),
    { code: 'PROXY_CACHE_EXPIRED' });
  assert.equal(requests, 0);
});

test('curl diagnostic safely quotes credentials and returns connection summaries, not IP or authentication strings', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const result = await curlCheck(fixture.record.config, fixture.ipCheckUrl);
  assert.equal(result.ok, true);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.validIP, true);
  assert.doesNotMatch(JSON.stringify(result), /198\.51\.100|fixture-user|fixture-password/u);
});

test('invalid optional geo values and geo failures remain unknown without invalidating a verified exit', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  let broken = false;
  const geo = http.createServer((_request, response) => {
    if (broken) { response.writeHead(503); response.end('unavailable'); return; }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ success: true, ip: fixture.ip, country_code: 'USA', timezone: { id: 'MadeUp/Place' },
      latitude: 91, longitude: '12.5' }));
  });
  await new Promise((resolve) => geo.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { geo.closeAllConnections(); geo.close(resolve); }));
  const options = { ipCheckUrl: fixture.ipCheckUrl, geoUrl: `http://127.0.0.1:${geo.address().port}/` };
  for (const failLookup of [false, true]) {
    broken = failLookup;
    const result = await probeProxyRecord(fixture.record, options);
    assert.equal(result.lastCheck.status, 'ok');
    assert.equal(result.lastCheck.ip, fixture.ip);
    for (const field of ['countryCode', 'timeZone', 'latitude', 'longitude']) assert.equal(result.lastCheck[field], null);
  }
});

test('selected SOCKS5 protocol controls a scheme-less TXT endpoint even when extraction URL says p=http', async (t) => {
  const fixture = await createProxyFixture({ protocol: 'socks5' });
  t.after(() => fixture.close());
  let extractions = 0;
  const address = new URL(fixture.record.config.server);
  const record = { revision: 1, config: { source: 'dynamic', protocol: 'socks5', policy: 'sticky', ttlMinutes: 1440,
    extractUrl: 'https://supplier.invalid/extract?p=http&format=4' } };
  const result = await probeProxyRecord(record, { ipCheckUrl: fixture.ipCheckUrl, geoUrl: '', fetchImpl: async (url) => {
    assert.equal(new URL(url).searchParams.get('p'), 'http');
    extractions++;
    return new Response(`${address.hostname}:${address.port}:${fixture.record.config.username}:${fixture.record.config.password}`, {
      headers: { 'Content-Type': 'text/plain' }
    });
  } });
  assert.equal(extractions, 1);
  assert.equal(result.cache.endpoint.server, fixture.record.config.server);
  assert.equal(result.lastCheck.ip, fixture.ip);
  assert.ok(fixture.authentications > 0);
});

test('plain HTTP over SOCKS5 sends the destination hostname to the proxy without local DNS resolution', async (t) => {
  const hostname = 'only-via-proxy.invalid';
  const fixture = await createProxyFixture({ protocol: 'socks5', remoteHosts: { [hostname]: '127.0.0.1' } });
  const originalLookup = dns.lookup;
  let localLookups = 0;
  t.mock.method(dns, 'lookup', (host, ...args) => {
    if (host !== hostname) return originalLookup(host, ...args);
    localLookups++;
    const callback = args.at(-1);
    queueMicrotask(() => callback(Object.assign(new Error('Local DNS must not resolve this hostname'), { code: 'ENOTFOUND' })));
  });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fixture.close();
  });
  const target = new URL(fixture.ipCheckUrl);
  target.hostname = hostname;
  const result = await probeProxyRecord(fixture.record, { ipCheckUrl: target.href, geoUrl: '', timeoutMs: 1_500 });
  assert.equal(result.lastCheck.ip, fixture.ip);
  assert.equal(result.cache.endpoint.server, fixture.record.config.server, 'public/cache protocol remains socks5');
  assert.equal(localLookups, 0);
  assert.ok(fixture.authentications > 0);
  assert.deepEqual(fixture.destinations, [{ host: hostname, type: 3 }], 'SOCKS ATYP 3 carries the unresolved hostname');
});

test('live gateway diagnostics preserve explicit and default proxy ports without making network requests', async () => {
  const { EventEmitter } = await import('node:events');
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../scripts/acceptance-proxy-live.mjs', import.meta.url), 'utf8');
  const diagnosticFunction = source.slice(source.indexOf('async function gatewayDiagnostic('), source.indexOf('\ntry {'));
  assert.ok(diagnosticFunction.startsWith('async function gatewayDiagnostic('));
  for (const [server, host, port] of [
    ['http://proxy.example:80', 'proxy.example', 80],
    ['https://proxy.example:443', 'proxy.example', 443],
    ['http://[2001:db8::1]:3128', '2001:db8::1', 3128]
  ]) {
    let captured;
    const result = await runInNewContext(`${diagnosticFunction}; gatewayDiagnostic({server})`, {
      URL, server, setTimeout, clearTimeout,
      lookup: async (hostname) => { assert.equal(hostname, host); return { address: '192.0.2.1', family: 4 }; },
      connect: (options) => {
        captured = options;
        const socket = new EventEmitter();
        socket.destroy = () => {};
        socket.setTimeout = () => queueMicrotask(() => socket.emit('connect'));
        return socket;
      }
    });
    assert.equal(captured.host, host);
    assert.equal(captured.port, port);
    assert.equal(result.gatewayTcp, 'reachable');
  }
});

function acknowledgeAll(messages = []) {
  return (message) => {
    messages.push(message);
    receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId, ok: true });
  };
}

function dynamicRecord(fixture, { policy = 'open', accepted = true } = {}) {
  return { revision: 1, config: { source: 'dynamic', protocol: 'http', policy, ttlMinutes: 1440,
    extractUrl: 'https://supplier.invalid/extract', ipFamily: 'auto', geoSource: 'ipwho' },
    cache: { endpoint: { ...fixture.record.config, source: undefined },
      acquiredAt: new Date(Date.now() - 1_000).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), accepted } };
}

test('IP-family selection chooses its checker and rejects a mismatched actual browser exit', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  for (const [ipFamily, hostname] of [['auto', 'api64.ipify.org'], ['ipv4', 'api.ipify.org'], ['ipv6', 'api6.ipify.org']]) {
    const record = structuredClone(fixture.record);
    record.config.ipFamily = ipFamily;
    const runtime = await createProfileProxyRuntime({ proxyRecord: record }, { geoUrl: '', sendMessage: acknowledgeAll() });
    try {
      const page = await proxyRequest(runtime.server, runtime.initialUrl);
      assert.ok(page.text.includes(`https://${hostname}?format=json`));
      assert.ok(page.text.includes('language:navigator.language'));
      if (ipFamily === 'ipv6') {
        const post = proxyRequest(runtime.server, runtime.initialUrl, { method: 'POST', body: JSON.stringify({ ip: fixture.ip }) });
        await assert.rejects(runtime.verifyBrowser(), { code: 'PROXY_IP_FAMILY_MISMATCH' });
        assert.equal((await post).status, 400);
        assert.equal((await proxyRequest(runtime.server, 'http://business.invalid/')).status, 503);
      }
    } finally { await runtime.close(); }
  }
  await assert.rejects(probeProxyRecord({ ...fixture.record, config: { ...fixture.record.config, ipFamily: 'ipv6' } }, fixture),
    { code: 'PROXY_IP_FAMILY_MISMATCH' });
});

test('IP2Location maps only reported geography and proxy classification, never inventing browser language', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const geo = http.createServer((request, response) => {
    assert.equal(new URL(request.url, 'http://fixture.local').searchParams.get('ip'), fixture.ip);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ip: fixture.ip, country_name: 'Fixture USA', country_code: 'US',
      region_name: 'Fixture NY', city_name: 'Fixture City', zip_code: '10001', time_zone: '-04:00',
      latitude: 40.7, longitude: -74.0, is_proxy: true }));
  });
  await new Promise((resolve) => geo.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { geo.closeAllConnections(); geo.close(resolve); }));
  const result = await probeProxyRecord({ ...fixture.record, config: { ...fixture.record.config, geoSource: 'ip2location' } },
    { ipCheckUrl: fixture.ipCheckUrl, geoUrl: `http://127.0.0.1:${geo.address().port}/`, language: 'invented' });
  assert.equal(result.lastCheck.country, 'Fixture USA');
  assert.equal(result.lastCheck.region, 'Fixture NY');
  assert.equal(result.lastCheck.city, 'Fixture City');
  assert.equal(result.lastCheck.postalCode, '10001');
  assert.equal(result.lastCheck.timeZoneOffset, '-04:00');
  assert.equal(result.lastCheck.isProxy, true);
  assert.equal(result.lastCheck.timeZone, null, 'an offset is not an IANA time zone');
  assert.equal(result.lastCheck.language, null);
});

test('cached-only card check never extracts, including when the cached line fails', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  let extractions = 0;
  const options = { ...fixture, cachedOnly: true, fetchImpl: async () => { extractions++; throw new Error('must not fetch'); } };
  const record = dynamicRecord(fixture);
  const result = await probeProxyRecord(record, options);
  assert.equal(result.freshExtract, false);
  assert.equal(result.checkHistory, false);
  assert.equal(result.lastCheck.status, 'ok');
  await assert.rejects(probeProxyRecord({ ...record, cache: null }, options), { code: 'PROXY_CACHE_REQUIRED' });
  await assert.rejects(probeProxyRecord({ ...record, cache: { ...record.cache, expiresAt: new Date(0).toISOString() } }, options),
    { code: 'PROXY_CACHE_REQUIRED' });
  await assert.rejects(probeProxyRecord({ ...record, cache: { ...record.cache,
    endpoint: { ...record.cache.endpoint, password: 'wrong-private-password' } } }, options), { code: 'PROXY_CHECK_FAILED' });
  assert.equal(extractions, 0);
});

test('until-invalid reuses a connected cached adapter and geography failure never triggers extraction', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const geo = http.createServer((_request, response) => { response.writeHead(503); response.end('unavailable'); });
  await new Promise((resolve) => geo.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { geo.closeAllConnections(); geo.close(resolve); }));
  let extractions = 0;
  const messages = [];
  const runtime = await createProfileProxyRuntime({ proxyRecord: dynamicRecord(fixture, { policy: 'until-invalid' }) }, {
    ipCheckUrl: fixture.ipCheckUrl, geoUrl: `http://127.0.0.1:${geo.address().port}/`,
    fetchImpl: async () => { extractions++; throw new Error('must not extract'); },
    sendMessage: acknowledgeAll(messages)
  });
  t.after(() => runtime.close());
  assert.equal(runtime.freshExtract, false);
  assert.ok(fixture.upstreamRequests > 0, 'the cached adapter is checked before Chrome launch');
  const post = proxyRequest(runtime.server, runtime.initialUrl, { method: 'POST',
    body: JSON.stringify({ ip: fixture.ip, language: 'zh-CN' }) });
  const check = await runtime.verifyBrowser();
  assert.equal((await post).status, 200);
  assert.equal(check.language, 'zh-CN');
  assert.equal(check.country, null);
  assert.equal(extractions, 0);
  assert.ok(messages.every((message) => message.resolutionId === runtime.resolutionId));
});

test('until-invalid replaces a failed cache once and keeps the new adapter gated for actual Chrome verification', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const record = dynamicRecord(fixture, { policy: 'until-invalid' });
  record.cache.endpoint.password = 'wrong-private-password';
  let extractions = 0;
  const messages = [];
  const runtime = await createProfileProxyRuntime({ proxyRecord: record }, {
    ipCheckUrl: fixture.ipCheckUrl, geoUrl: '', sendMessage: acknowledgeAll(messages), fetchImpl: async () => {
      extractions++;
      const url = new URL(fixture.record.config.server);
      return new Response(`${url.hostname}:${url.port}:fixture-user:fixture-password`);
    }
  });
  t.after(() => runtime.close());
  assert.equal(extractions, 1);
  assert.equal(runtime.freshExtract, true);
  assert.equal(runtime.cacheFallbackUsed, true);
  assert.equal((await proxyRequest(runtime.server, 'http://business.invalid/')).status, 503);
  const candidates = messages.filter((message) => message.cache);
  assert.equal(candidates.length, 2);
  assert.notEqual(candidates[0].resolutionId, candidates[1].resolutionId);
  assert.equal(candidates[1].cache.accepted, false);
  assert.equal(messages.find((message) => message.lastCheck?.status === 'error').lastCheck.code, 'PROXY_CHECK_FAILED');
});

test('verification-page close is bounded and uncertain cleanup never opens the business gate', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const messages = [];
  const runtime = await createProfileProxyRuntime({ proxyRecord: fixture.record }, {
    ...fixture, pageCloseTimeoutMs: 20, sendMessage: acknowledgeAll(messages)
  });
  t.after(() => runtime.close());
  let post;
  let closes = 0;
  const page = { goto: async () => { post = proxyRequest(runtime.server, runtime.initialUrl,
    { method: 'POST', body: JSON.stringify({ ip: fixture.ip, language: 'en-US' }) }); },
  close: () => { closes++; return new Promise(() => {}); } };
  await assert.rejects(runtime.verifyBrowser({ newPage: async () => page }), { code: 'PROXY_BROWSER_CLEANUP_FAILED' });
  assert.equal((await post).status, 200, 'the postback is released before attempting to close its page');
  assert.equal(closes, 1, 'one late close operation is observed, not retried');
  assert.equal((await proxyRequest(runtime.server, 'http://business.invalid/')).status, 503);
  assert.equal(messages.at(-1).lastCheck.code, 'PROXY_BROWSER_CLEANUP_FAILED');
});

for (const ordering of ['close-awaits-post-completion', 'post-before-close-confirmation', 'close-before-post-delivery',
  'native-blank-navigation', 'rejected-no-navigation', 'abort-after-post-before-close', 'close-timeout-then-late-resolution']) {
  test(`controlled verification script lifecycle: ${ordering}`, async (t) => {
    const deferred = () => {
      let resolve;
      const promise = new Promise((complete) => { resolve = complete; });
      return { promise, resolve };
    };
    const closeStarted = deferred();
    const closeConfirmation = deferred();
    const postDelivery = deferred();
    const cleanupFailure = deferred();
    const controller = new AbortController();
    const events = [];
    const messages = [];
    const ip = '198.51.100.44';
    const ipCheckUrl = 'http://controlled-ip.invalid/ip';
    const native = ordering === 'native-blank-navigation';
    const rejected = ordering === 'rejected-no-navigation';
    const abortLate = ordering === 'abort-after-post-before-close';
    const timeoutLate = ordering === 'close-timeout-then-late-resolution';
    let prepareRequest;
    // No listening socket or Chrome process: exercise the actual intercepted
    // HTML and decision promises, not a fabricated dependency on business traffic.
    class ControlledServer {
      constructor(options) { this.port = 14566; prepareRequest = options.prepareRequestFunction; }
      on() {}
      async listen() {}
      async close() {}
    }
    const runtime = await createProfileProxyRuntime({ proxyRecord: { revision: 1,
      config: { source: 'static', protocol: 'http', server: 'http://127.0.0.1:14321' } } }, {
      ServerClass: ControlledServer, ipCheckUrl, geoUrl: '', signal: controller.signal,
      pageCloseTimeoutMs: timeoutLate ? 30 : 100,
      sendMessage: (message) => {
        messages.push(message);
        if (message.lastCheck?.code === 'PROXY_BROWSER_CLEANUP_FAILED') cleanupFailure.resolve();
        receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId,
          ok: !rejected || message.lastCheck?.status !== 'ok', error: { code: 'PROXY_IP_IN_USE' } });
      }
    });
    t.after(async () => { closeConfirmation.resolve(); postDelivery.resolve(); await runtime.close(); });
    const intercepted = async (method, body) => {
      const request = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, url: runtime.initialUrl });
      return prepareRequest({ request, hostname: 'taskmaster-profile-check.invalid', port: 80, isHttp: true })
        .customResponseFunction();
    };
    const businessRequest = () => prepareRequest({ request: { method: 'GET', url: 'http://business.invalid/' },
      hostname: 'business.invalid', port: 80, isHttp: true });
    let scriptRun;
    let closes = 0;
    const page = {
      goto: async () => {
        const response = await intercepted('GET');
        assert.equal(response.statusCode ?? 200, 200);
        const script = /<script>([\s\S]*?)<\/script>/u.exec(response.body)[1];
        scriptRun = runInNewContext(script, {
          navigator: { language: 'fr-FR' },
          location: { href: runtime.initialUrl, replace: (url) => {
            assert.equal(url, 'about:blank');
            events.push('navigation');
          } },
          document: { getElementById: () => ({ textContent: '' }) },
          fetch: async (url, options = {}) => {
            if (url === ipCheckUrl) return { ok: true, json: async () => ({ ip }) };
            assert.equal(url, runtime.initialUrl);
            const reply = await intercepted(options.method || 'GET', options.body);
            if (!rejected) assert.equal(reply.statusCode, 200, 'both Manager ACKs must release the POST decision');
            if (ordering === 'close-before-post-delivery') await postDelivery.promise;
            events.push('post-delivered');
            return { ok: reply.statusCode === 200, json: async () => JSON.parse(reply.body) };
          }
        });
      },
      close: async () => {
        closes++;
        events.push('close-started');
        closeStarted.resolve();
        if (ordering === 'post-before-close-confirmation' || abortLate || timeoutLate) await closeConfirmation.promise;
        else await scriptRun;
        events.push('close-confirmed');
      }
    };
    let verified = false;
    if (native) await page.goto();
    const checking = runtime.verifyBrowser(native ? undefined : { newPage: async () => page }).then((check) => {
      verified = true;
      return check;
    });
    checking.catch(() => {});
    let completed = false;
    checking.then(() => { completed = true; }, () => { completed = true; });
    if (native) {
      await scriptRun;
      const check = await checking;
      assert.equal(check.ip, ip);
      assert.deepEqual(events, ['post-delivered', 'navigation']);
      assert.equal(closes, 0, 'native verification must not need an automation close');
      assert.equal(businessRequest().upstreamProxyUrl, 'http://127.0.0.1:14321/');
      return;
    }
    if (rejected) {
      await assert.rejects(checking, { code: 'PROXY_IP_IN_USE' });
      await scriptRun;
      assert.equal(verified, false);
      assert.ok(!events.includes('navigation'));
      assert.equal(closes, 1);
      assert.throws(businessRequest, { statusCode: 503 });
      return;
    }
    await closeStarted.promise;
    assert.throws(businessRequest, { statusCode: 503 }, 'starting close cannot authorize business traffic');
    assert.equal(verified, false);
    if (abortLate || timeoutLate) {
      await scriptRun;
      assert.ok(events.includes('post-delivered'), 'the accepted POST decision precedes cancellation or timeout');
      assert.ok(!events.includes('navigation'));
      if (abortLate) controller.abort();
      else {
        await cleanupFailure.promise;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(completed, false, 'finally must still observe the same pending close after its first timeout');
      }
      assert.throws(businessRequest, { statusCode: 503 });
      closeConfirmation.resolve();
      const code = abortLate ? 'PROXY_ABORTED' : 'PROXY_BROWSER_CLEANUP_FAILED';
      await assert.rejects(checking, { code });
      assert.equal(verified, false, 'late close confirmation cannot authorize a failed verification');
      assert.equal(closes, 1, 'cleanup observes one close operation instead of starting a replacement');
      assert.equal(events.filter((event) => event === 'close-confirmed').length, 1);
      if (timeoutLate) assert.equal(messages.at(-1).lastCheck.code, code);
      assert.equal(messages.filter((message) => message.lastCheck?.status === 'error').length, timeoutLate ? 1 : 0,
        'a cancelled lease must not send a stale failure update');
      assert.throws(businessRequest, { statusCode: 503 });
      return;
    }
    if (ordering === 'post-before-close-confirmation') {
      await scriptRun;
      assert.ok(events.includes('post-delivered'));
      assert.ok(!events.includes('navigation'), 'automated success must not race a self-navigation with close');
      assert.equal(verified, false, 'a successful POST is not a confirmed page close');
      assert.throws(businessRequest, { statusCode: 503 });
      closeConfirmation.resolve();
    } else if (ordering === 'close-before-post-delivery') {
      assert.ok(!events.includes('post-delivered'));
      assert.ok(!events.includes('navigation'));
      postDelivery.resolve();
    }
    const check = await checking;
    assert.equal(check.ip, ip);
    assert.equal(check.language, 'fr-FR');
    assert.equal(closes, 1);
    assert.ok(events.indexOf('post-delivered') < events.indexOf('close-confirmed'));
    assert.ok(!events.includes('navigation'), 'only native verification navigates to about:blank');
    assert.equal(businessRequest().upstreamProxyUrl, 'http://127.0.0.1:14321/');
    assert.equal(messages.filter((message) => message.lastCheck?.status === 'ok').length, 2);
  });
}

test('startup retry budget permits only six fresh candidates and excludes stop, unknown active exit and Manager failures', () => {
  const profile = { proxyRecord: { config: { source: 'dynamic' } } };
  const retry = createProxyRetryState(profile);
  for (let index = 1; index <= 6; index++) {
    const runtime = { freshExtract: true };
    retry.note(runtime);
    assert.equal(retry.retry({ code: 'PROXY_IP_ALREADY_USED' }, runtime), index < 6);
  }
  const cached = createProxyRetryState({ proxyRecord: { config: { source: 'dynamic', policy: 'until-invalid' } } });
  assert.equal(cached.retry({ code: 'PROXY_CONNECT_FAILED' }, { freshExtract: false }), true);
  assert.equal(cached.retry({ code: 'PROXY_CONNECT_FAILED' }, { freshExtract: false }), false);
  for (const code of ['PROXY_IP_UNVERIFIED', 'PROXY_MANAGER_TIMEOUT', 'PROXY_STATE_CHANGED', 'CHROME_LAUNCH_FAILED']) {
    assert.equal(createProxyRetryState(profile).retry({ code }, { freshExtract: true }), false);
  }
  assert.equal(createProxyRetryState(profile).retry({ code: 'PROXY_IP_IN_USE' }, { freshExtract: true }, { aborted: true }), false);
});

for (const succeeds of [true, false]) {
  test(`native duplicate retries retain ownership and ${succeeds ? 'become ready only on candidate six' : 'stop after six fresh candidates'}`, async () => {
    const profile = { userDataDir: 'isolated', proxyRecord: { config: { source: 'dynamic' } } };
    const order = [];
    const messages = [];
    const forces = [];
    let candidates = 0;
    let cleanups = 0;
    let startupSignal;
    const result = await runProfileWorker(profile, {
      prepareProxy: async (_profile, options) => {
        forces.push(options.forceNew);
        startupSignal ||= options.signal;
        assert.equal(options.signal, startupSignal);
        const candidate = ++candidates;
        return { server: 'http://127.0.0.1:14566', initialUrl: 'http://check.invalid/test', freshExtract: true,
          verifyBrowser: async () => {
            if (candidate < 6 || !succeeds) throw Object.assign(new Error('history duplicate'), { code: 'PROXY_IP_ALREADY_USED' });
          }, close: async () => order.push(`adapter${candidate}`) };
      },
      openChrome: async () => {
        const candidate = candidates;
        return { ready: async () => {}, waitForClose: async () => {}, close: async () => { order.push(`browser${candidate}`); return true; } };
      },
      sendMessage: (message) => { messages.push(message); if (message.type === 'ready') order.push('ready'); },
      sendCleanup: async () => { cleanups++; return true; }
    });
    assert.equal(result.ok, succeeds);
    if (!succeeds) assert.equal(result.error.code, 'PROXY_DUPLICATE_EXHAUSTED');
    assert.equal(candidates, 6);
    assert.deepEqual(forces, [false, true, true, true, true, true]);
    assert.equal(cleanups, 1, 'only final cleanup may release the lease');
    assert.equal(messages.filter((message) => message.type === 'ready').length, succeeds ? 1 : 0);
    assert.deepEqual(order.slice(0, 10), Array.from({ length: 5 }, (_, index) => [`browser${index + 1}`, `adapter${index + 1}`]).flat());
    if (succeeds) assert.equal(order[10], 'ready');
  });
}

test('native retry refuses an unconfirmed close and retains its adapter for containment', async () => {
  let candidates = 0;
  let adaptersClosed = 0;
  let cleanup;
  const result = await runProfileWorker({ userDataDir: 'isolated', proxyRecord: { config: { source: 'dynamic' } } }, {
    prepareProxy: async () => { candidates++; return { server: 'http://127.0.0.1:14566', freshExtract: true,
      verifyBrowser: async () => { throw Object.assign(new Error('duplicate'), { code: 'PROXY_IP_IN_USE' }); },
      close: async () => { adaptersClosed++; } }; },
    openChrome: async () => ({ ready: async () => {}, close: async () => false }),
    sendMessage: () => {}, sendCleanup: async (message) => { cleanup = message; return true; }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'PROXY_CLEANUP_UNCONFIRMED');
  assert.equal(candidates, 1);
  assert.equal(adaptersClosed, 0);
  assert.equal(cleanup.browserClosed, false);
});

test('automated duplicate retries do not import business code or emit final cleanup between attempts', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-proxy-retry-'));
  t.after(() => removeTestTree(directory));
  const marker = path.join(directory, 'imported');
  const modulePath = path.join(directory, 'job.mjs');
  await writeFile(modulePath, `import { writeFile } from 'node:fs/promises'; await writeFile(${JSON.stringify(marker)}, 'imported'); export async function run(){ return 42; }`);
  const order = [];
  const forces = [];
  let candidates = 0;
  let cleanups = 0;
  const page = { isClosed: () => false, screenshot: async () => Buffer.from('fixture') };
  const result = await runTaskWorker({ taskId: 'retry', profile: { userDataDir: path.join(directory, 'profile'),
    proxyRecord: { config: { source: 'dynamic' } } }, modulePath, outputDir: path.join(directory, 'output'), timeoutMs: 5_000 }, {
    prepareProxy: async (_profile, options) => {
      forces.push(options.forceNew);
      const candidate = ++candidates;
      return { server: 'http://127.0.0.1:14566', freshExtract: true,
        verifyBrowser: async () => {
          await assert.rejects(readFile(marker), { code: 'ENOENT' });
          if (candidate < 3) throw Object.assign(new Error('duplicate'), { code: 'PROXY_IP_ALREADY_USED' });
        }, close: async () => order.push(`adapter${candidate}`) };
    },
    loadPlaywright: async () => ({ chromium: { launchPersistentContext: async () => {
      const candidate = candidates;
      return { pages: () => [page], close: async () => order.push(`browser${candidate}`) };
    } } }), sendMessage: () => {}, sendCleanup: async () => { cleanups++; return true; }
  });
  assert.equal(result.state, 'finished');
  assert.equal(result.result, 42);
  assert.deepEqual(forces, [false, true, true]);
  assert.equal(cleanups, 1);
  assert.deepEqual(order, ['browser1', 'adapter1', 'browser2', 'adapter2', 'browser3', 'adapter3']);
});

test('native startup timeout is shared across retries and cannot start another candidate after abort', async () => {
  let candidates = 0;
  const result = await runProfileWorker({ userDataDir: 'isolated', proxyRecord: { config: { source: 'dynamic' } } }, {
    openTimeoutMs: 35,
    prepareProxy: async (_profile, options) => {
      candidates++;
      return { server: 'http://127.0.0.1:14566', freshExtract: true, close: async () => {}, verifyBrowser: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (options.signal.aborted) throw options.signal.reason;
        throw Object.assign(new Error('duplicate'), { code: 'PROXY_IP_IN_USE' });
      } };
    },
    openChrome: async () => ({ ready: async () => {}, close: async () => true }),
    sendMessage: () => {}, sendCleanup: async () => true
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'PROFILE_OPEN_TIMEOUT');
  assert.ok(candidates < 6);
});

test('a cached browser connection failure gets one fresh replacement, not a second network-failure retry', async () => {
  const forces = [];
  let candidates = 0;
  let cleanupCount = 0;
  const result = await runProfileWorker({ userDataDir: 'isolated', proxyRecord: { config: { source: 'dynamic', policy: 'until-invalid' } } }, {
    prepareProxy: async (_profile, options) => {
      forces.push(options.forceNew);
      candidates++;
      return { server: 'http://127.0.0.1:14566', freshExtract: options.forceNew, close: async () => {},
        verifyBrowser: async () => { throw Object.assign(new Error('line unavailable'), { code: 'PROXY_CONNECT_FAILED' }); } };
    },
    openChrome: async () => ({ ready: async () => {}, close: async () => true }),
    sendMessage: () => {}, sendCleanup: async () => { cleanupCount++; return true; }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'PROXY_CONNECT_FAILED');
  assert.equal(candidates, 2);
  assert.deepEqual(forces, [false, true]);
  assert.equal(cleanupCount, 1);
});

test('Stop arriving during a native attempt close prevents replacement Chrome launch', async () => {
  const controller = new AbortController();
  let candidates = 0;
  let browserCloses = 0;
  let cleanups = 0;
  const result = await runProfileWorker({ userDataDir: 'isolated', proxyRecord: { config: { source: 'dynamic' } } }, {
    signal: controller.signal,
    prepareProxy: async () => {
      candidates++;
      return { server: 'http://127.0.0.1:14566', freshExtract: true, close: async () => {},
        verifyBrowser: async () => { throw Object.assign(new Error('duplicate'), { code: 'PROXY_IP_IN_USE' }); } };
    },
    openChrome: async () => ({ ready: async () => {}, close: async () => { browserCloses++; controller.abort(); return true; } }),
    sendMessage: () => {}, sendCleanup: async () => { cleanups++; return true; }
  });
  assert.equal(result.ok, false);
  assert.equal(candidates, 1);
  assert.equal(browserCloses, 1);
  assert.equal(cleanups, 1);
});

test('automated startup timeout covers all duplicate attempts and prevents business import', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-proxy-retry-timeout-'));
  t.after(() => removeTestTree(directory));
  let candidates = 0;
  const page = { isClosed: () => false, screenshot: async () => Buffer.from('fixture') };
  const result = await runTaskWorker({ taskId: 'retry-timeout', profile: { userDataDir: path.join(directory, 'profile'),
    proxyRecord: { config: { source: 'dynamic' } } }, modulePath: path.join(directory, 'must-not-import.mjs'),
    outputDir: path.join(directory, 'output'), timeoutMs: 35 }, {
    prepareProxy: async () => {
      candidates++;
      return { server: 'http://127.0.0.1:14566', freshExtract: true, close: async () => {},
        verifyBrowser: async () => { await new Promise((resolve) => setTimeout(resolve, 20));
          throw Object.assign(new Error('duplicate'), { code: 'PROXY_IP_IN_USE' }); } };
    },
    loadPlaywright: async () => ({ chromium: { launchPersistentContext: async () => ({ pages: () => [page], close: async () => {} }) } }),
    sendMessage: () => {}, sendCleanup: async () => true
  });
  assert.equal(result.state, 'error');
  assert.equal(result.error.code, 'TASK_TIMEOUT');
  assert.ok(candidates < 6);
});

test('the sixth duplicate reports a fixed exhausted failure using the same pending resolution ID', async (t) => {
  const fixture = await createProxyFixture();
  t.after(() => fixture.close());
  const profile = { proxyRecord: dynamicRecord(fixture) };
  const state = createProxyRetryState(profile);
  for (let index = 0; index < 5; index++) state.note({ freshExtract: true });
  const messages = [];
  const address = new URL(fixture.record.config.server);
  const runtime = await createProfileProxyRuntime(profile, {
    ...fixture,
    fetchImpl: async () => new Response(`${address.hostname}:${address.port}:fixture-user:fixture-password`),
    sendMessage: (message) => {
      messages.push(message);
      receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId,
        ok: message.lastCheck?.status !== 'ok', error: { code: 'PROXY_IP_ALREADY_USED' } });
    }
  });
  t.after(() => runtime.close());
  state.note(runtime);
  const post = proxyRequest(runtime.server, runtime.initialUrl, { method: 'POST', body: JSON.stringify({ ip: fixture.ip }) });
  let duplicate;
  try { await runtime.verifyBrowser(); } catch (error) { duplicate = error; }
  assert.equal((await post).status, 409);
  assert.equal(state.retry(duplicate, runtime), false);
  const failure = state.failure(duplicate, runtime);
  assert.equal(failure.code, 'PROXY_DUPLICATE_EXHAUSTED');
  await runtime.recordFailure(failure);
  assert.equal(messages.at(-1).resolutionId, runtime.resolutionId);
  assert.equal(messages.at(-1).lastCheck.code, 'PROXY_DUPLICATE_EXHAUSTED');
  assert.doesNotMatch(messages.at(-1).lastCheck.message, /fixture-user|fixture-password|supplier/u);
});

test('legacy sticky never replaces a failing or conflicting cache, while fresh duplicates retain the bounded retry rule', async () => {
  const profile = { userDataDir: 'isolated', proxyRecord: { config: { source: 'dynamic', policy: 'sticky' } } };
  for (const code of ['PROXY_CONNECT_FAILED', 'PROXY_TEST_TIMEOUT', 'PROXY_IP_IN_USE', 'PROXY_IP_ALREADY_USED']) {
    const state = createProxyRetryState(profile);
    state.note({ freshExtract: false });
    assert.equal(state.retry({ code }, { freshExtract: false }), false, code);
    let candidates = 0;
    const result = await runProfileWorker(profile, {
      prepareProxy: async (_profile, options) => {
        candidates++;
        assert.equal(options.forceNew, false);
        return { server: 'http://127.0.0.1:14566', freshExtract: false, close: async () => {},
          verifyBrowser: async () => { throw Object.assign(new Error('cached line failed'), { code }); } };
      },
      openChrome: async () => ({ ready: async () => {}, close: async () => true }),
      sendMessage: () => {}, sendCleanup: async () => true
    });
    assert.equal(candidates, 1);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
  }
  const fresh = createProxyRetryState(profile);
  fresh.note({ freshExtract: true });
  assert.equal(fresh.retry({ code: 'PROXY_IP_ALREADY_USED' }, { freshExtract: true }), true);
  const untilInvalid = createProxyRetryState({ proxyRecord: { config: { source: 'dynamic', policy: 'until-invalid' } } });
  assert.equal(untilInvalid.retry({ code: 'PROXY_IP_IN_USE' }, { freshExtract: false }), true);
});
