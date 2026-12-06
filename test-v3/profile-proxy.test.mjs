import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import test from 'node:test';
import { ProfileProxyStore, publicProxy, resolveProxy, validateProxyCandidate } from '../src/lib/profile-proxy.mjs';
import { removeTestTree } from './test-fs.mjs';

const CLOCK = Date.parse('2026-10-11T04:00:00.000Z');
const SECRET_URL = 'https://supplier.example/extract?key=URL_SECRET_CANARY';
const STATIC_ADDRESS = '203.0.113.7:8080:USER_SECRET_CANARY:PASS_SECRET_CANARY';
const PRIVATE_CANARIES = ['URL_SECRET_CANARY', 'USER_SECRET_CANARY', 'PASS_SECRET_CANARY'];

async function fixture(t, now = () => CLOCK) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-profile-proxy-'));
  t.after(() => removeTestTree(root));
  const filePath = path.join(root, 'private', 'profile-proxies.json');
  const store = new ProfileProxyStore({ filePath, now });
  await store.init();
  return { store, root, filePath };
}

function safeError(code) {
  return (error) => {
    assert.equal(error.code, code);
    assert.equal(error.cause, undefined);
    for (const secret of PRIVATE_CANARIES) assert.equal(inspect(error).includes(secret), false);
    return true;
  };
}

function response(value, options) {
  return new Response(typeof value === 'string' ? value : JSON.stringify(value), options);
}

function dynamicRecord(patch = {}) {
  return { revision: 1, config: {
    source: 'dynamic', protocol: 'http', extractUrl: SECRET_URL,
    policy: 'sticky', ttlMinutes: 1440, ...patch
  }, cache: null, lastCheck: null };
}

function candidateCache(patch = {}) {
  return { endpoint: { server: 'http://proxy.example:8080' },
    acquiredAt: new Date(CLOCK).toISOString(), expiresAt: new Date(CLOCK + 86_400_000).toISOString(),
    accepted: false, ...patch };
}

function browserCheck(ip, patch = {}) {
  return { status: 'ok', verification: 'browser', ip, checkedAt: new Date(CLOCK + 1000).toISOString(), ...patch };
}

test('default is no proxy and private state uses JsonStore permissions', async (t) => {
  const { store, filePath } = await fixture(t);
  assert.equal(await store.get('profile-a'), null);
  assert.deepEqual(publicProxy(null), {
    enabled: false, source: 'none', protocol: 'http', server: null,
    provider: 'generic', checkDuplicate: false, ipFamily: 'auto', geoSource: 'ipwho',
    host: null, port: null,
    policy: 'sticky', ttlMinutes: 1440, hasCredentials: false,
    hasExtractUrl: false, validUntil: null, lastCheck: { status: 'unknown', checkedAt: null }
  });
  assert.deepEqual(await resolveProxy(null), { endpoint: null, cache: null, freshExtract: false, checkHistory: false });
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), { version: 2, profiles: {}, usedIps: {} });
  if (process.platform !== 'win32') {
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(filePath))).mode & 0o777, 0o700);
  }
});

test('fixed credentials are normalized once, redacted publicly and preserved across restarts', async (t) => {
  const { store, filePath } = await fixture(t);
  const record = await store.configure('profile-a', { source: 'static', address: STATIC_ADDRESS });
  assert.equal(record.revision, 1);
  assert.deepEqual(record.config, { source: 'static', protocol: 'http', policy: 'sticky', ttlMinutes: 1440,
    provider: 'generic', checkDuplicate: false, ipFamily: 'auto', geoSource: 'ipwho',
    server: 'http://203.0.113.7:8080', username: PRIVATE_CANARIES[1], password: PRIVATE_CANARIES[2] });
  const visible = publicProxy(record);
  assert.equal(visible.server, '203.0.113.7:8080');
  assert.equal(visible.hasCredentials, true);
  for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  const source = await readFile(filePath, 'utf8');
  assert.equal(source.includes(STATIC_ADDRESS), false, 'no duplicate raw address is saved');
  const restarted = new ProfileProxyStore({ filePath, now: () => CLOCK });
  await restarted.init();
  assert.deepEqual(await restarted.get('profile-a'), record);
  const resolved = await resolveProxy(record, { now: () => CLOCK, fetchImpl: () => assert.fail('static never extracts') });
  assert.deepEqual(resolved.endpoint, { server: 'http://203.0.113.7:8080', username: PRIVATE_CANARIES[1], password: PRIVATE_CANARIES[2] });
  assert.equal(resolved.cache.expiresAt, null);
});

test('blank same-source settings retain secrets; switching sources and none clear them', async (t) => {
  const { store } = await fixture(t);
  const first = await store.configure('a', { source: 'static', address: STATIC_ADDRESS });
  assert.equal(first.revision, 1);
  const retained = await store.configure('a', { address: ' ', protocol: 'socks5', ttlMinutes: 30 });
  assert.equal(retained.revision, 2);
  assert.equal(retained.config.server, 'socks5://203.0.113.7:8080');
  assert.equal(retained.config.password, PRIVATE_CANARIES[2]);
  await assert.rejects(store.configure('a', { source: 'dynamic', extractUrl: ' ' }), safeError('PROXY_INVALID_EXTRACT_URL'));
  const dynamic = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  assert.equal(dynamic.config.username, undefined);
  assert.equal(dynamic.config.server, undefined);
  assert.equal((await store.configure('a', { extractUrl: '' })).config.extractUrl, SECRET_URL);
  const disabled = await store.configure('a', { source: 'none' });
  assert.equal(publicProxy(disabled).enabled, false);
  assert.equal(disabled.config.extractUrl, undefined);
  assert.equal(disabled.cache, null);
  assert.equal(disabled.lastCheck, null);
  const restartedBytes = JSON.stringify(await store.get('a'));
  for (const secret of PRIVATE_CANARIES) assert.equal(restartedBytes.includes(secret), false);
});

test('static address parsing supports IPv6, URL credentials and explicit default ports', async (t) => {
  const { store } = await fixture(t);
  for (const [address, scheme, server, username, password] of [
    ['[2001:db8::7]:1080:user:pass', 'socks5', 'socks5://[2001:db8::7]:1080', 'user', 'pass'],
    ['https://user%40name:p%3Aa%2Fss@[2001:db8::8]:443', 'https', 'https://[2001:db8::8]:443', 'user@name', 'p:a/ss'],
    ['http://proxy.example:80/', 'http', 'http://proxy.example:80', undefined, undefined],
    ['socks5://proxy.example:1080', 'http', 'socks5://proxy.example:1080', undefined, undefined]
  ]) {
    const record = await store.configure('a', { source: 'static', protocol: scheme, address });
    assert.equal(record.config.server, server);
    assert.equal(record.config.username, username);
    assert.equal(record.config.password, password);
    assert.equal(publicProxy(record).server, server.split('://')[1]);
  }
});

test('static split fields preserve omitted secrets, support clearing and keep protocol aligned', async (t) => {
  const { store, filePath } = await fixture(t);
  const first = await store.configure('a', { source: 'static', protocol: 'http',
    host: '203.0.113.7', port: '8080', username: PRIVATE_CANARIES[1], password: PRIVATE_CANARIES[2] });
  assert.equal(first.config.server, 'http://203.0.113.7:8080');
  const moved = await store.configure('a', { host: '2001:db8::8', port: 1080, protocol: 'socks5' });
  assert.equal(moved.config.server, 'socks5://[2001:db8::8]:1080');
  assert.equal(moved.config.username, PRIVATE_CANARIES[1]);
  assert.equal(moved.config.password, PRIVATE_CANARIES[2]);
  const visible = publicProxy(moved);
  assert.equal(visible.host, '2001:db8::8');
  assert.equal(visible.port, 1080);
  assert.equal(visible.server, '[2001:db8::8]:1080');
  assert.equal(visible.protocol, 'socks5');
  for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  const restarted = new ProfileProxyStore({ filePath });
  await restarted.init();
  assert.deepEqual(await restarted.get('a'), moved);
  const emptyPassword = await store.configure('a', { host: '203.0.113.8', port: 443, protocol: 'https', password: '' });
  assert.equal(emptyPassword.config.username, PRIVATE_CANARIES[1]);
  assert.equal(emptyPassword.config.password, undefined);
  assert.equal(emptyPassword.config.server, 'https://203.0.113.8:443');
  const cleared = await store.configure('a', { username: '', password: '' });
  assert.equal(cleared.config.username, undefined);
  assert.equal(cleared.config.password, undefined);
  assert.equal(publicProxy(cleared).hasCredentials, false);
  await store.configure('a', { username: PRIVATE_CANARIES[1], password: PRIVATE_CANARIES[2] });
  const reset = await store.configure('a', { clearCredentials: true });
  assert.equal(publicProxy(reset).hasCredentials, false);
  assert.equal(reset.config.server, 'https://203.0.113.8:443');
  const newSource = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  assert.equal(newSource.config.source, 'dynamic');
  const unauthenticated = await store.configure('a', { source: 'static', host: 'proxy.example', port: 80 });
  assert.equal(publicProxy(unauthenticated).hasCredentials, false);
  assert.equal(publicProxy(unauthenticated).port, 80);
  const legacy = await store.configure('a', { address: STATIC_ADDRESS });
  assert.equal(legacy.config.password, PRIVATE_CANARIES[2], 'old address format remains supported');
});

test('static split fields reject partial, mixed, invalid and ambiguous credential inputs atomically', async (t) => {
  const { store } = await fixture(t);
  const original = await store.configure('a', { source: 'static', address: STATIC_ADDRESS });
  for (const [patch, code] of [
    [{ host: '203.0.113.8' }, 'PROXY_INVALID_ADDRESS'],
    [{ port: 8080 }, 'PROXY_INVALID_ADDRESS'],
    [{ address: STATIC_ADDRESS, host: '203.0.113.8', port: 8080 }, 'PROXY_INVALID_CONFIG'],
    [{ address: '', host: '203.0.113.8', port: 8080 }, 'PROXY_INVALID_CONFIG'],
    [{ host: '', port: 8080 }, 'PROXY_INVALID_ADDRESS'],
    [{ host: 'http://proxy.example', port: 8080 }, 'PROXY_INVALID_ADDRESS'],
    [{ host: 'user:PASS_SECRET_CANARY@proxy.example', port: 8080 }, 'PROXY_INVALID_ADDRESS'],
    [{ host: '999.1.1.1', port: 8080 }, 'PROXY_INVALID_ADDRESS'],
    [{ host: '203.0.113.8', port: 0 }, 'PROXY_INVALID_ADDRESS'],
    [{ host: '203.0.113.8', port: 65536 }, 'PROXY_INVALID_ADDRESS'],
    [{ host: '203.0.113.8', port: 1.5 }, 'PROXY_INVALID_ADDRESS'],
    [{ host: '203.0.113.8', port: 8080, protocol: 'ftp' }, 'PROXY_INVALID_PROTOCOL'],
    [{ host: '203.0.113.8', port: 8080, username: '' }, 'PROXY_INVALID_ADDRESS'],
    [{ host: '203.0.113.8', port: 8080, username: null }, 'PROXY_INVALID_ADDRESS'],
    [{ host: '203.0.113.8', port: 8080, password: 'bad\nPASS_SECRET_CANARY' }, 'PROXY_INVALID_ADDRESS'],
    [{ clearCredentials: 'true' }, 'PROXY_INVALID_CONFIG'],
    [{ clearCredentials: true, username: PRIVATE_CANARIES[1] }, 'PROXY_INVALID_CONFIG'],
    [{ clearCredentials: true, password: PRIVATE_CANARIES[2] }, 'PROXY_INVALID_CONFIG'],
    [{ clearCredentials: true, address: STATIC_ADDRESS }, 'PROXY_INVALID_CONFIG']
  ]) {
    await assert.rejects(store.configure('a', patch), safeError(code));
    assert.deepEqual(await store.get('a'), original, 'invalid input must preserve the entire previous record');
  }
  const cleared = await store.configure('a', { clearCredentials: true, username: '', password: '' });
  assert.equal(publicProxy(cleared).hasCredentials, false);
});

test('invalid addresses, TTLs, extraction URLs and unsafe object keys fail without secrets', async (t) => {
  const { store } = await fixture(t);
  for (const address of [
    '', '203.0.113.1', '203.0.113.1:0:user:pass', '203.0.113.1:65536:user:pass',
    '999.0.0.1:8080:user:pass', '203.0.113.1:8080:user', '203.0.113.1:8080::pass',
    '2001:db8::1:1080:user:pass', 'http://user:PASS_SECRET_CANARY@host:8080/path',
    'http://host:8080?key=URL_SECRET_CANARY', 'http://host', 'ftp://host:8080',
    'http://user:%ZZ@host:8080', 'host:8080:user:pass\nother:8080:user:pass'
  ]) await assert.rejects(store.configure('a', { source: 'static', address }), safeError('PROXY_INVALID_ADDRESS'));
  for (const ttlMinutes of [0, 43201, 1.5, '1440', NaN]) {
    await assert.rejects(store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, ttlMinutes }), safeError('PROXY_INVALID_TTL'));
  }
  for (const extractUrl of ['', 'not a url URL_SECRET_CANARY', 'file:///private', 'https://user:PASS_SECRET_CANARY@host/', 'https://host/#URL_SECRET_CANARY']) {
    await assert.rejects(store.configure('a', { source: 'dynamic', extractUrl }), safeError('PROXY_INVALID_EXTRACT_URL'));
  }
  await assert.rejects(store.configure('__proto__', { source: 'none' }), safeError('PROXY_INVALID_PROFILE_ID'));
  await assert.rejects(store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, policy: 'sometimes' }), safeError('PROXY_INVALID_POLICY'));
  await assert.rejects(store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, protocol: 'ftp' }), safeError('PROXY_INVALID_PROTOCOL'));
  assert.equal(await store.get('a'), null, 'rejected configurations leave no partial state');
});

test('configuration revisions isolate late cache/check writes and each Profile has independent state', async (t) => {
  const { store, filePath } = await fixture(t);
  const first = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  const second = await store.configure('b', { source: 'static', address: '203.0.113.8:8080:b:other' });
  const resolved = await resolveProxy(first, { now: () => CLOCK, fetchImpl: async () => response(STATIC_ADDRESS) });
  assert.equal(await store.record('a', first.revision, { cache: resolved.cache, lastCheck: {
    status: 'ok', ip: '2001:db8::7', country: 'US', region: 'CA', city: 'City',
    verification: 'proxy', latencyMs: 42, username: PRIVATE_CANARIES[1], extractUrl: SECRET_URL
  } }), true);
  const saved = await store.get('a');
  assert.equal(saved.revision, first.revision);
  assert.equal(saved.lastCheck.verification, 'proxy');
  assert.equal(saved.lastCheck.latencyMs, 42);
  assert.equal(saved.lastCheck.username, undefined);
  assert.deepEqual(await store.get('b'), second);
  const changed = await store.configure('a', { ttlMinutes: 20 });
  assert.equal(changed.revision, first.revision + 1);
  const diskRevision = (await stat(filePath, { bigint: true })).ino;
  assert.equal(await store.record('a', first.revision, { cache: resolved.cache }), false);
  assert.equal((await stat(filePath, { bigint: true })).ino, diskRevision, 'stale revision must not replace the private file');
  assert.deepEqual(await store.get('a'), changed);
  assert.equal(await store.record('missing', 1, { cache: resolved.cache }), false);
  assert.equal(await store.remove('a'), true);
  assert.equal(await store.get('a'), null);
  assert.equal(await store.remove('a'), false);
});

test('public checks redact arbitrary errors, invalid IPs and explicitly mark stale results', async (t) => {
  const { store } = await fixture(t);
  const record = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  await store.record('a', record.revision, { lastCheck: {
    status: 'error', code: 'ARBITRARY_SUPPLIER_CODE', message: SECRET_URL,
    ip: '203.0.113.999', country: 'US', verification: 'browser', latencyMs: 3,
    location: { token: PRIVATE_CANARIES[2] }
  } });
  const visible = publicProxy(await store.get('a'));
  assert.equal(visible.lastCheck.code, 'PROXY_CHECK_FAILED');
  assert.equal(visible.lastCheck.ip, undefined);
  assert.equal(visible.lastCheck.location, undefined);
  assert.equal(visible.lastCheck.verification, 'browser');
  for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  const expiry = new Date(Date.now() - 1).toISOString();
  const cache = { endpoint: { server: 'http://203.0.113.7:8080' },
    acquiredAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: expiry };
  await store.record('a', record.revision, { cache, lastCheck: { status: 'ok', ip: '203.0.113.7' } });
  assert.equal(publicProxy(await store.get('a')).lastCheck.status, 'stale');
});

test('public geography admits validated timezone and coordinates without manufacturing unknown values', async (t) => {
  const { store, filePath } = await fixture(t);
  const record = await store.configure('a', { source: 'static', host: '203.0.113.7', port: 8080 });
  assert.deepEqual(publicProxy(record).lastCheck, { status: 'unknown', checkedAt: null });
  await store.record('a', record.revision, { lastCheck: {
    status: 'ok', ip: '203.0.113.7', country: 'United States', countryCode: 'us', region: 'California', city: 'Los Angeles',
    timeZone: 'America/Los_Angeles', latitude: 34.0522, longitude: -118.2437,
    streetAddress: PRIVATE_CANARIES[2], username: PRIVATE_CANARIES[1], extractUrl: SECRET_URL
  } });
  const saved = await store.get('a');
  const visible = publicProxy(saved).lastCheck;
  assert.equal(visible.countryCode, 'US');
  assert.equal(visible.timeZone, 'America/Los_Angeles');
  assert.equal(visible.latitude, 34.0522);
  assert.equal(visible.longitude, -118.2437);
  assert.equal(visible.streetAddress, undefined);
  assert.equal(visible.username, undefined);
  for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  const restarted = new ProfileProxyStore({ filePath });
  await restarted.init();
  assert.deepEqual(publicProxy(await restarted.get('a')).lastCheck, visible);
  for (const supplied of [
    { countryCode: 'USA', timeZone: 'Not/A_Timezone', latitude: 90.001, longitude: -180.001 },
    { countryCode: '1X', timeZone: SECRET_URL, latitude: '0', longitude: '0' },
    { countryCode: '', timeZone: 'x'.repeat(129), latitude: NaN, longitude: Infinity },
    { countryCode: null, timeZone: null, latitude: null, longitude: null }
  ]) {
    await store.record('a', record.revision, { lastCheck: { status: 'ok', ip: '203.0.113.7', ...supplied } });
    const check = publicProxy(await store.get('a')).lastCheck;
    for (const field of ['countryCode', 'timeZone', 'latitude', 'longitude']) assert.equal(check[field], undefined);
    for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(check).includes(secret), false);
  }
  await store.record('a', record.revision, { lastCheck: { status: 'ok', timeZone: 'UTC', latitude: 0, longitude: 0 } });
  assert.equal(publicProxy(await store.get('a')).lastCheck.latitude, 0);
  assert.equal(publicProxy(await store.get('a')).lastCheck.longitude, 0);
  await store.record('a', record.revision, { lastCheck: { status: 'ok', latitude: -90, longitude: 180 } });
  assert.equal(publicProxy(await store.get('a')).lastCheck.latitude, -90);
  assert.equal(publicProxy(await store.get('a')).lastCheck.longitude, 180);
});

test('fresh cache invalidates the old exit check but combined new cache/check is retained', async (t) => {
  const { store } = await fixture(t);
  const record = await store.configure('a', { source: 'static', address: STATIC_ADDRESS });
  const first = await resolveProxy(record, { now: () => CLOCK });
  await store.record('a', record.revision, { cache: first.cache, lastCheck: { status: 'ok', ip: '203.0.113.7' } });
  await store.record('a', record.revision, { cache: first.cache });
  assert.equal((await store.get('a')).lastCheck.status, 'ok', 'unchanged cache preserves check');
  const refreshed = await resolveProxy(record, { now: () => CLOCK + 1000 });
  await store.record('a', record.revision, { cache: refreshed.cache });
  assert.equal(publicProxy(await store.get('a')).lastCheck.status, 'unknown');
  await store.record('a', record.revision, { cache: { ...refreshed.cache,
    endpoint: { server: 'http://203.0.113.8:8080' } }, lastCheck: { status: 'error', code: 'PROXY_IP_IN_USE', message: SECRET_URL } });
  assert.equal(publicProxy(await store.get('a')).lastCheck.code, 'PROXY_IP_IN_USE');
  assert.equal(publicProxy(await store.get('a')).lastCheck.message.includes('URL_SECRET_CANARY'), false);
  await store.record('a', record.revision, { lastCheck: { status: 'error', code: 'PROXY_IP_UNVERIFIED' } });
  assert.equal(publicProxy(await store.get('a')).lastCheck.code, 'PROXY_IP_UNVERIFIED');
});

test('concurrent configuration and result writes serialize around revision checks', async (t) => {
  const { store } = await fixture(t);
  const original = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  const resolved = await resolveProxy(original, { now: () => CLOCK, fetchImpl: async () => response(STATIC_ADDRESS) });
  const [configured, recorded] = await Promise.all([
    store.configure('a', { ttlMinutes: 20 }),
    store.record('a', original.revision, { cache: resolved.cache })
  ]);
  assert.equal(recorded, false);
  assert.deepEqual(await store.get('a'), configured);
  const [accepted, changed] = await Promise.all([
    store.record('a', configured.revision, { cache: resolved.cache }),
    store.configure('a', { ttlMinutes: 21 })
  ]);
  assert.equal(accepted, true);
  assert.equal((await store.get('a')).revision, changed.revision);
  assert.equal((await store.get('a')).cache, null);
});

test('sticky cache survives restarts and only expiration or forceNew re-extracts', async (t) => {
  let clock = CLOCK;
  const { store, filePath } = await fixture(t, () => clock);
  const record = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, ttlMinutes: 2 });
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls += 1;
    assert.equal(url, SECRET_URL);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    return response(`203.0.113.${calls}:8080:user:pass`);
  };
  const first = await resolveProxy(record, { now: () => clock, fetchImpl });
  assert.equal(first.cache.expiresAt, new Date(CLOCK + 120_000).toISOString());
  await store.record('a', record.revision, { cache: first.cache });
  const restarted = new ProfileProxyStore({ filePath, now: () => clock });
  await restarted.init();
  const cached = await restarted.get('a');
  assert.deepEqual(await resolveProxy(cached, { now: () => clock, fetchImpl }), { ...first, freshExtract: false });
  assert.equal(calls, 1);
  const forced = await resolveProxy(cached, { now: () => clock, forceNew: true, fetchImpl });
  assert.equal(forced.endpoint.server, 'http://203.0.113.2:8080');
  clock += 120_000;
  const expired = await resolveProxy(cached, { now: () => clock, fetchImpl });
  assert.equal(expired.endpoint.server, 'http://203.0.113.3:8080');
  assert.equal(calls, 3);
});

test('open policy refreshes normally; card tests prefer valid cache without changing launch policy', async () => {
  const record = dynamicRecord({ policy: 'open' });
  let calls = 0;
  const fetchImpl = async () => response(`203.0.113.${++calls}:8080:user:pass`);
  const first = await resolveProxy(record, { now: () => CLOCK, fetchImpl });
  record.cache = first.cache;
  const card = await resolveProxy(record, { now: () => CLOCK, fetchImpl, preferCached: true });
  assert.equal(card.endpoint.server, first.endpoint.server);
  assert.equal(calls, 1);
  await resolveProxy(record, { now: () => CLOCK, fetchImpl });
  assert.equal(calls, 2);
  await resolveProxy(record, { now: () => CLOCK, fetchImpl, preferCached: true, forceNew: true });
  assert.equal(calls, 3);
});

test('supplier-neutral JSON supports endpoint objects and first data/list/array entries', async () => {
  const record = dynamicRecord({ protocol: 'socks5', ttlMinutes: 30 });
  for (const body of [
    { ip: '203.0.113.7', port: 1080, username: 'user', password: 'pass' },
    { host: '[2001:db8::7]', port: '1080', user: 'user', pass: 'pass' },
    { code: 0, data: { list: [{ server: 'socks5://user:pass@proxy.example:1080' }, { host: 'ignored', port: 80 }] } },
    { code: 200, array: ['203.0.113.7:1080:user:pass'] },
    [{ ip: '2001:db8::7', port: 1080, user: 'user', pass: 'pass' }]
  ]) {
    const result = await resolveProxy(record, { now: () => CLOCK, fetchImpl: async () => response(body) });
    assert.equal(result.endpoint.server.startsWith('socks5://'), true);
    assert.equal(result.endpoint.username, 'user');
    assert.equal(result.endpoint.password, 'pass');
  }
});

test('bracketed IPv6 TXT is not mistaken for JSON arrays while genuine JSON stays strict', async () => {
  const record = dynamicRecord();
  const address = '[2001:db8::8]:8080:USER_SECRET_CANARY:PASS_SECRET_CANARY';
  for (const body of [address, JSON.stringify([address])]) {
    const resolved = await resolveProxy(record, { now: () => CLOCK, fetchImpl: async () => response(body) });
    assert.deepEqual(resolved.endpoint, { server: 'http://[2001:db8::8]:8080',
      username: 'USER_SECRET_CANARY', password: 'PASS_SECRET_CANARY' });
    assert.equal(publicProxy({ ...record, cache: resolved.cache }).server, '[2001:db8::8]:8080');
  }
  for (const body of ['["[2001:db8::8]:8080:user:PASS_SECRET_CANARY"', '[2001:db8::8]', '[{bad JSON}]']) {
    await assert.rejects(resolveProxy(record, { now: () => CLOCK, fetchImpl: async () => response(body) }),
      safeError('PROXY_EXTRACT_INVALID_RESPONSE'));
  }
  await assert.rejects(resolveProxy(record, { now: () => CLOCK,
    fetchImpl: async () => response(address, { headers: { 'content-type': 'application/json' } }) }),
  safeError('PROXY_EXTRACT_INVALID_RESPONSE'), 'a declared JSON body must remain valid JSON');
});

test('runtime verification error codes keep fixed secret-free public messages', async (t) => {
  const { store } = await fixture(t);
  const record = await store.configure('a', { source: 'static', address: STATIC_ADDRESS });
  for (const code of ['PROXY_TEST_TIMEOUT', 'PROXY_CONNECT_FAILED', 'PROXY_BROWSER_CHECK_FAILED',
    'PROXY_RESPONSE_INVALID', 'PROXY_ADAPTER_FAILED', 'PROXY_MANAGER_TIMEOUT', 'PROXY_EXIT_CHANGED',
    'PROXY_CACHE_REQUIRED', 'PROXY_BROWSER_CLOSE_FAILED', 'PROXY_BROWSER_CLEANUP_FAILED',
    'PROXY_CLEANUP_UNCONFIRMED', 'PROXY_CONNECT_TIMEOUT']) {
    await store.record('a', record.revision, { lastCheck: { status: 'error', code, message: SECRET_URL } });
    const visible = publicProxy(await store.get('a'));
    assert.equal(visible.lastCheck.code, code);
    assert.notEqual(visible.lastCheck.message, SECRET_URL);
    for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  }
});

test('valid supplier expiry clamps local TTL, including epoch seconds, and expired endpoints fail', async () => {
  const record = dynamicRecord({ ttlMinutes: 30 });
  for (const expiresAt of [new Date(CLOCK + 60_000).toISOString(), (CLOCK + 60_000) / 1000]) {
    const result = await resolveProxy(record, { now: () => CLOCK, fetchImpl: async () => response({
      expiresAt, data: { ip: '203.0.113.7', port: 8080 }
    }) });
    assert.equal(result.cache.expiresAt, new Date(CLOCK + 60_000).toISOString());
  }
  const local = await resolveProxy(record, { now: () => CLOCK, fetchImpl: async () => response({
    expiresAt: new Date(CLOCK + 3_600_000).toISOString(), server: '203.0.113.7:8080'
  }) });
  assert.equal(local.cache.expiresAt, new Date(CLOCK + 1_800_000).toISOString());
  await assert.rejects(resolveProxy(record, { now: () => CLOCK, fetchImpl: async () => response({
    expiresAt: new Date(CLOCK).toISOString(), ip: '203.0.113.7', port: 8080
  }) }), safeError('PROXY_EXPIRED'));
});

test('HTTP, redirect, malformed JSON and business errors fail closed without raw provider data', async () => {
  const record = dynamicRecord();
  for (const [body, options, code] of [
    ['URL_SECRET_CANARY', { status: 500 }, 'PROXY_EXTRACT_HTTP'],
    ['URL_SECRET_CANARY', { status: 302 }, 'PROXY_EXTRACT_REDIRECT'],
    ['{"data":"PASS_SECRET_CANARY"', {}, 'PROXY_EXTRACT_INVALID_RESPONSE'],
    [{ error: SECRET_URL, ip: '203.0.113.7', port: 8080 }, {}, 'PROXY_EXTRACT_BUSINESS_ERROR'],
    [{ code: 400, data: { ip: '203.0.113.7', port: 8080 }, message: SECRET_URL }, {}, 'PROXY_EXTRACT_BUSINESS_ERROR'],
    [{ success: false, data: STATIC_ADDRESS }, {}, 'PROXY_EXTRACT_BUSINESS_ERROR'],
    [{ status: 503, ip: '203.0.113.7', port: 8080 }, {}, 'PROXY_EXTRACT_BUSINESS_ERROR'],
    [{ data: { status: 'error', server: '203.0.113.7:8080' } }, {}, 'PROXY_EXTRACT_BUSINESS_ERROR'],
    ['error URL_SECRET_CANARY', {}, 'PROXY_EXTRACT_INVALID_RESPONSE'],
    [{ data: [] }, {}, 'PROXY_EXTRACT_INVALID_RESPONSE'],
    ['203.0.113.7:8080:user:pass\n203.0.113.8:8080:user:pass', {}, 'PROXY_EXTRACT_INVALID_RESPONSE']
  ]) await assert.rejects(resolveProxy(record, { now: () => CLOCK,
    fetchImpl: async () => response(body, options) }), safeError(code));
  await assert.rejects(resolveProxy(record, { fetchImpl: async () => { throw new Error(SECRET_URL); } }), safeError('PROXY_EXTRACT_FAILED'));
});

test('stream and declared content lengths are bounded to 64 KiB', async () => {
  for (const supplied of [
    response('x', { headers: { 'content-length': '65537' } }),
    new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(32_768));
      controller.enqueue(new Uint8Array(32_769));
      controller.close();
    } }))
  ]) await assert.rejects(resolveProxy(dynamicRecord(), { fetchImpl: async () => supplied }), safeError('PROXY_EXTRACT_TOO_LARGE'));
});

test('extraction and body reads stop at 10 seconds even when a supplier ignores abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const fetchImpl of [() => new Promise(() => {}), async () => new Response(new ReadableStream())]) {
    const pending = resolveProxy(dynamicRecord(), { fetchImpl });
    const rejected = assert.rejects(pending, safeError('PROXY_EXTRACT_TIMEOUT'));
    await Promise.resolve();
    t.mock.timers.tick(10_000);
    await rejected;
  }
});

test('caller cancellation is distinct from timeout and pre-aborted calls never fetch', async () => {
  const controller = new AbortController();
  let fetched = false;
  const pending = resolveProxy(dynamicRecord(), { signal: controller.signal, fetchImpl: () => {
    fetched = true;
    return new Promise(() => {});
  } });
  const rejected = assert.rejects(pending, safeError('PROXY_ABORTED'));
  controller.abort(SECRET_URL);
  await rejected;
  assert.equal(fetched, true);
  await assert.rejects(resolveProxy(dynamicRecord(), { signal: controller.signal,
    fetchImpl: () => assert.fail('pre-aborted request fetched') }), safeError('PROXY_ABORTED'));
});

test('external edits and explicit fencing prevent all subsequent private writes', async (t) => {
  const { store, filePath } = await fixture(t);
  const initial = await store.configure('a', { source: 'static', address: STATIC_ADDRESS });
  await writeFile(filePath, '{"version":1,"profiles":{}}\n');
  await assert.rejects(store.assertUnchanged(), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  await assert.rejects(store.configure('b', { source: 'none' }), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  await assert.rejects(store.record('a', initial.revision, { lastCheck: { status: 'ok' } }), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), { version: 1, profiles: {} });
  const reopened = new ProfileProxyStore({ filePath });
  await reopened.init();
  reopened.fence();
  await assert.rejects(reopened.get('a'), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  await assert.rejects(reopened.remove('a'), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
});

test('corrupt private JSON never propagates JSON parser excerpts or provider secrets', async (t) => {
  const { filePath } = await fixture(t);
  await writeFile(filePath, '{"extractUrl":"URL_SECRET_CANARY","password":"PASS_SECRET_CANARY"');
  const malformed = new ProfileProxyStore({ filePath });
  await assert.rejects(malformed.init(), safeError('PROXY_STORE_FAILED'));
  await writeFile(filePath, JSON.stringify({ version: 1, profiles: { a: {
    revision: 1, config: { source: 'static', protocol: 'http', server: SECRET_URL, username: PRIVATE_CANARIES[1] }
  } } }));
  const corrupt = new ProfileProxyStore({ filePath });
  await assert.rejects(corrupt.init(), safeError('PROXY_STORE_INVALID'));
});

test('provider labels, independent policies and selection defaults are bounded and persist', async (t) => {
  const { store, filePath } = await fixture(t);
  let record = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  assert.equal(record.config.policy, 'sticky', 'legacy sticky is not silently changed');
  for (const provider of ['generic', 'kookeey', 'proxy-seller', 'youproxy', 'abcproxy']) {
    record = await store.configure('a', { provider, policy: 'until-invalid', checkDuplicate: true,
      ipFamily: 'ipv6', geoSource: 'ip2location' });
    const visible = publicProxy(record);
    for (const [field, value] of Object.entries({ provider, policy: 'until-invalid', checkDuplicate: true,
      ipFamily: 'ipv6', geoSource: 'ip2location' })) assert.equal(visible[field], value);
    for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  }
  const retained = await store.configure('a', { ttlMinutes: 25, extractUrl: '' });
  assert.equal(retained.config.provider, 'abcproxy');
  assert.equal(retained.config.checkDuplicate, true);
  assert.equal(retained.config.ipFamily, 'ipv6');
  assert.equal(retained.config.geoSource, 'ip2location');
  assert.equal(retained.config.extractUrl, SECRET_URL);
  const restarted = new ProfileProxyStore({ filePath, now: () => CLOCK });
  assert.deepEqual(await restarted.get('a'), retained);
  for (const [patch, code] of [
    [{ provider: 'arbitrary-supplier' }, 'PROXY_INVALID_PROVIDER'],
    [{ provider: null }, 'PROXY_INVALID_PROVIDER'],
    [{ ipFamily: 'both' }, 'PROXY_INVALID_IP_FAMILY'],
    [{ geoSource: 'browser' }, 'PROXY_INVALID_GEO_SOURCE'],
    [{ checkDuplicate: 'true' }, 'PROXY_INVALID_CONFIG'],
    [{ policy: 'invalid' }, 'PROXY_INVALID_POLICY']
  ]) {
    await assert.rejects(store.configure('a', patch), safeError(code));
    assert.deepEqual(await store.get('a'), retained);
  }
  const switched = await store.configure('a', { source: 'static', host: 'proxy.example', port: 8080 });
  assert.equal(switched.config.provider, 'generic');
  assert.equal(switched.config.checkDuplicate, false);
  assert.equal(switched.config.ipFamily, 'auto');
  assert.equal(switched.config.geoSource, 'ipwho');
});

test('resolution flags distinguish fresh extraction, unaccepted candidate and accepted reuse', async () => {
  let calls = 0;
  const fetchImpl = async () => response(`203.0.113.${++calls}:8080:user:pass`);
  for (const policy of ['sticky', 'until-invalid']) {
    const record = dynamicRecord({ policy });
    const first = await resolveProxy(record, { now: () => CLOCK, fetchImpl });
    assert.equal(first.freshExtract, true);
    assert.equal(first.checkHistory, true);
    assert.equal(first.cache.accepted, false);
    record.cache = first.cache;
    const pending = await resolveProxy(record, { now: () => CLOCK + 1000, fetchImpl });
    assert.equal(pending.freshExtract, false);
    assert.equal(pending.checkHistory, true, 'a Node-tested candidate is not browser-accepted');
    record.cache.accepted = true;
    const accepted = await resolveProxy(record, { now: () => CLOCK + 2000, fetchImpl });
    assert.equal(accepted.freshExtract, false);
    assert.equal(accepted.checkHistory, false);
    const forced = await resolveProxy(record, { now: () => CLOCK + 3000, forceNew: true, fetchImpl });
    assert.equal(forced.freshExtract, true);
    assert.equal(forced.checkHistory, true);
    assert.equal(forced.cache.accepted, false);
    const expired = await resolveProxy(record, { now: () => CLOCK + 86_400_000, fetchImpl });
    assert.equal(expired.freshExtract, true);
  }
  const open = dynamicRecord({ policy: 'open' });
  open.cache = { ...(await resolveProxy(open, { now: () => CLOCK, fetchImpl })).cache, accepted: true };
  assert.equal((await resolveProxy(open, { now: () => CLOCK, fetchImpl })).freshExtract, true);
  assert.equal((await resolveProxy(open, { now: () => CLOCK, fetchImpl, preferCached: true })).checkHistory, false);
});

test('v1 migration preserves revisions, canonicalizes historical browser exits and rejects false acceptance', async (t) => {
  const { filePath } = await fixture(t);
  const config = dynamicRecord().config;
  const checkedAt = new Date(CLOCK + 2000).toISOString();
  await writeFile(filePath, JSON.stringify({ version: 1, profiles: {
    verified: { revision: 7, config, cache: candidateCache(), lastCheck: browserCheck('2001:0db8:0:0:0:0:0:8', { revision: 7, checkedAt }) },
    earlier: { revision: 3, config, cache: candidateCache(), lastCheck: browserCheck('2001:db8::8', { revision: 3 }) },
    nodeOnly: { revision: 2, config, cache: candidateCache(), lastCheck: browserCheck('203.0.113.2', { verification: 'proxy', revision: 2 }) },
    staleRevision: { revision: 4, config, cache: candidateCache(), lastCheck: browserCheck('203.0.113.3', { revision: 3 }) },
    beforeCache: { revision: 5, config, cache: candidateCache({ acquiredAt: new Date(CLOCK + 3000).toISOString() }),
      lastCheck: browserCheck('203.0.113.4', { revision: 5 }) },
    noCache: { revision: 6, config, cache: null, lastCheck: browserCheck('::ffff:203.0.113.5', { revision: 6 }) }
  } }));
  const migrated = new ProfileProxyStore({ filePath, now: () => CLOCK });
  await migrated.init();
  const disk = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(disk.version, 2);
  assert.equal((await migrated.get('verified')).revision, 7);
  assert.equal((await migrated.get('verified')).cache.accepted, true);
  for (const id of ['nodeOnly', 'staleRevision', 'beforeCache']) assert.equal((await migrated.get(id)).cache.accepted, false);
  assert.deepEqual(disk.usedIps, { '2001:db8::8': new Date(CLOCK + 1000).toISOString(),
    '203.0.113.4': new Date(CLOCK + 1000).toISOString(), '203.0.113.5': new Date(CLOCK + 1000).toISOString() });
  assert.equal(await migrated.lookupIp('2001:0db8:0:0:0:0:0:8'), new Date(CLOCK + 1000).toISOString());
  assert.equal(await migrated.lookupIp('::ffff:cb00:7105'), new Date(CLOCK + 1000).toISOString());
  assert.equal(await migrated.lookupIp('203.0.113.2'), null);
  const restarted = new ProfileProxyStore({ filePath, now: () => CLOCK });
  await restarted.init();
  assert.deepEqual(await restarted.get('verified'), await migrated.get('verified'));
});

test('browser confirmation records only observed exit IP while Node checks do not promote acceptance', async (t) => {
  const { store, filePath } = await fixture(t);
  const record = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, checkDuplicate: true });
  const cache = candidateCache({ endpoint: { server: 'http://203.0.113.7:8080', username: PRIVATE_CANARIES[1], password: PRIVATE_CANARIES[2] } });
  assert.equal(await store.record('a', record.revision, { cache: { ...cache, accepted: true } }), true);
  assert.equal((await store.get('a')).cache.accepted, false, 'legacy cache-only record cannot assert browser acceptance');
  assert.equal(await store.confirmCheck('a', record.revision, { cache, lastCheck: browserCheck('2001:db8::8', { verification: 'proxy' }),
    checkHistory: true, markUsed: false }), true);
  assert.equal(await store.lookupIp('2001:db8::8'), null);
  assert.equal((await store.get('a')).cache.accepted, false);
  await assert.rejects(store.confirmCheck('a', record.revision, { cache,
    lastCheck: browserCheck('2001:db8::8', { verification: 'proxy' }), markUsed: true }), safeError('PROXY_CHECK_INVALID'));
  assert.equal(await store.confirmCheck('a', record.revision, { cache, lastCheck: browserCheck('2001:db8::8'),
    checkHistory: true, markUsed: true }), true);
  assert.equal((await store.get('a')).cache.accepted, true);
  assert.equal(await store.lookupIp('2001:0db8:0:0:0:0:0:8'), new Date(CLOCK + 1000).toISOString());
  assert.equal(await store.lookupIp('203.0.113.7'), null, 'gateway host is never treated as observed exit IP');
  assert.equal(await store.confirmCheck('a', record.revision, { cache, lastCheck: browserCheck('2001:db8::8', { verification: 'proxy' }),
    checkHistory: false, markUsed: false }), true);
  assert.equal((await store.get('a')).cache.accepted, true, 'Node recheck cannot downgrade an accepted identical cache');
  const restarted = new ProfileProxyStore({ filePath, now: () => CLOCK });
  assert.equal((await restarted.get('a')).cache.accepted, true);
  assert.equal(await restarted.lookupIp('2001:db8::8'), new Date(CLOCK + 1000).toISOString());
  for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(publicProxy(await store.get('a'))).includes(secret), false);
});

test('history duplicate check is atomic across Profiles and only applies to requested new candidates', async (t) => {
  const { store, filePath } = await fixture(t);
  const first = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, checkDuplicate: true });
  const second = await store.configure('b', { source: 'dynamic', extractUrl: SECRET_URL, checkDuplicate: true });
  const result = await Promise.allSettled([
    store.confirmCheck('a', first.revision, { cache: candidateCache(), lastCheck: browserCheck('2001:0db8::8'), checkHistory: true, markUsed: true }),
    store.confirmCheck('b', second.revision, { cache: candidateCache(), lastCheck: browserCheck('2001:db8::8'), checkHistory: true, markUsed: true })
  ]);
  assert.equal(result[0].status, 'fulfilled');
  assert.equal(result[0].value, true);
  assert.equal(result[1].status, 'rejected');
  safeError('PROXY_IP_ALREADY_USED')(result[1].reason);
  assert.deepEqual(await store.get('b'), second, 'failed candidate leaves cache and lastCheck untouched');
  const diskBefore = await readFile(filePath, 'utf8');
  await assert.rejects(store.confirmCheck('a', first.revision, { cache: candidateCache({ acquiredAt: new Date(CLOCK + 5000).toISOString() }),
    lastCheck: browserCheck('2001:db8::8'), checkHistory: true, markUsed: true }), safeError('PROXY_IP_ALREADY_USED'));
  assert.equal(await readFile(filePath, 'utf8'), diskBefore, 'failed duplicate does not rewrite any private state');
  assert.equal(await store.confirmCheck('a', first.revision, { lastCheck: browserCheck('2001:db8::8', { checkedAt: new Date(CLOCK + 9000).toISOString() }),
    checkHistory: false, markUsed: true }), true, 'accepted cache reuse is not rejected as history duplicate');
  assert.equal(await store.lookupIp('2001:db8::8'), new Date(CLOCK + 1000).toISOString(), 'first seen time does not move');
  const unchecked = await store.configure('b', { checkDuplicate: false });
  assert.equal(await store.confirmCheck('b', unchecked.revision, { cache: candidateCache(), lastCheck: browserCheck('2001:db8::8'),
    checkHistory: true, markUsed: true }), true, 'historical option is independent from runtime active ownership guard');
});

test('new Node-tested candidates remain subject to history checking until real browser acceptance', async (t) => {
  const { store } = await fixture(t);
  const first = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, checkDuplicate: true });
  const second = await store.configure('b', { source: 'dynamic', extractUrl: SECRET_URL, checkDuplicate: true });
  await store.confirmCheck('a', first.revision, { cache: candidateCache(), lastCheck: browserCheck('203.0.113.9', { verification: 'proxy' }),
    checkHistory: true, markUsed: false });
  await store.confirmCheck('b', second.revision, { cache: candidateCache(), lastCheck: browserCheck('203.0.113.9'),
    checkHistory: true, markUsed: true });
  const resolution = await resolveProxy(await store.get('a'), { now: () => CLOCK + 2000,
    fetchImpl: () => assert.fail('candidate remains locally unexpired') });
  assert.equal(resolution.freshExtract, false);
  assert.equal(resolution.checkHistory, true);
  await assert.rejects(store.confirmCheck('a', first.revision, { cache: resolution.cache, lastCheck: browserCheck('203.0.113.9'),
    checkHistory: resolution.checkHistory, markUsed: true }), safeError('PROXY_IP_ALREADY_USED'));
  assert.equal((await store.get('a')).cache.accepted, false);
});

test('history survives disabling or deleting Profiles, while stale confirmations cannot modify it', async (t) => {
  const { store, filePath } = await fixture(t);
  const first = await store.configure('a', { source: 'static', host: 'proxy.example', port: 8080 });
  const resolved = await resolveProxy(first, { now: () => CLOCK });
  await store.confirmCheck('a', first.revision, { cache: resolved.cache, lastCheck: browserCheck('203.0.113.8'), markUsed: true });
  const accepted = await resolveProxy(await store.get('a'), { now: () => CLOCK + 2000 });
  assert.equal(accepted.cache.accepted, true);
  assert.equal(accepted.checkHistory, false);
  assert.equal(accepted.cache.acquiredAt, resolved.cache.acquiredAt);
  await store.configure('a', { source: 'none' });
  const before = await readFile(filePath, 'utf8');
  assert.equal(await store.confirmCheck('a', first.revision, { cache: resolved.cache, lastCheck: browserCheck('203.0.113.9'), markUsed: true }), false);
  assert.equal(await store.confirmCheck('missing', 1, { markUsed: 'invalid' }), false, 'revision check precedes candidate validation');
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal(await store.lookupIp('203.0.113.9'), null);
  await store.remove('a');
  assert.equal(await store.lookupIp('203.0.113.8'), new Date(CLOCK + 1000).toISOString());
  await assert.rejects(store.lookupIp('proxy.example'), safeError('PROXY_CHECK_INVALID'));
});

test('history limit never evicts and only blocks registering a new actual browser exit', async (t) => {
  const { filePath } = await fixture(t);
  const usedIps = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) =>
    [`10.0.${i >> 8}.${i & 255}`, new Date(CLOCK).toISOString()]));
  await writeFile(filePath, JSON.stringify({ version: 2, profiles: {}, usedIps }));
  const store = new ProfileProxyStore({ filePath, now: () => CLOCK });
  const record = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  const before = await readFile(filePath, 'utf8');
  await assert.rejects(store.confirmCheck('a', record.revision, { cache: candidateCache(), lastCheck: browserCheck('203.0.113.8'), markUsed: true }),
    safeError('PROXY_HISTORY_FULL'));
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal(await store.confirmCheck('a', record.revision, { cache: candidateCache(),
    lastCheck: browserCheck('203.0.113.8', { verification: 'proxy' }), markUsed: false }), true);
  assert.equal(await store.lookupIp('203.0.113.8'), null);
  assert.equal(await store.confirmCheck('a', record.revision, { cache: candidateCache(), lastCheck: browserCheck('10.0.0.0'), markUsed: true }), true);
  const final = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(Object.keys(final.usedIps).length, 50_000);
  assert.deepEqual(final.usedIps, usedIps);
});

test('IP family checks use canonical observed addresses and all new error messages stay fixed', async (t) => {
  const { store, filePath } = await fixture(t);
  let record = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, ipFamily: 'ipv6' });
  let before = await readFile(filePath, 'utf8');
  await assert.rejects(store.confirmCheck('a', record.revision, { cache: candidateCache(), lastCheck: browserCheck('203.0.113.8'), markUsed: true }),
    safeError('PROXY_IP_FAMILY_MISMATCH'));
  await assert.rejects(store.confirmCheck('a', record.revision, { cache: candidateCache(), lastCheck: browserCheck('::ffff:203.0.113.8'), markUsed: true }),
    safeError('PROXY_IP_FAMILY_MISMATCH'));
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal(await store.confirmCheck('a', record.revision, { cache: candidateCache(), lastCheck: browserCheck('2001:db8::8'), markUsed: true }), true);
  record = await store.configure('a', { ipFamily: 'ipv4' });
  before = await readFile(filePath, 'utf8');
  await assert.rejects(store.confirmCheck('a', record.revision, { cache: candidateCache(), lastCheck: browserCheck('2001:db8::8'), markUsed: true }),
    safeError('PROXY_IP_FAMILY_MISMATCH'));
  assert.equal(await readFile(filePath, 'utf8'), before);
  assert.equal(await store.confirmCheck('a', record.revision, { cache: candidateCache(), lastCheck: browserCheck('::ffff:203.0.113.8'), markUsed: true }), true);
  for (const code of ['PROXY_IP_ALREADY_USED', 'PROXY_HISTORY_FULL', 'PROXY_IP_FAMILY_MISMATCH', 'PROXY_DUPLICATE_EXHAUSTED']) {
    await store.record('a', record.revision, { lastCheck: { status: 'error', code, message: SECRET_URL } });
    const visible = publicProxy(await store.get('a')).lastCheck;
    assert.equal(visible.code, code);
    for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  }
});

test('new location and browser language fields remain explicit, validated and secret-free', async (t) => {
  const { store } = await fixture(t);
  const record = await store.configure('a', { source: 'static', host: 'proxy.example', port: 8080 });
  await store.record('a', record.revision, { lastCheck: browserCheck('203.0.113.8', {
    postalCode: '90001', language: 'en-US', timeZoneOffset: '-04:00', isProxy: false,
    extractUrl: SECRET_URL, password: PRIVATE_CANARIES[2]
  }) });
  let visible = publicProxy(await store.get('a')).lastCheck;
  assert.equal(visible.postalCode, '90001');
  assert.equal(visible.language, 'en-US');
  assert.equal(visible.timeZoneOffset, '-04:00');
  assert.equal(visible.isProxy, false);
  assert.equal(visible.country, undefined);
  assert.equal(visible.countryCode, undefined);
  for (const secret of PRIVATE_CANARIES) assert.equal(JSON.stringify(visible).includes(secret), false);
  for (const supplied of [
    { postalCode: '', language: '', timeZoneOffset: 'UTC', isProxy: 'false' },
    { postalCode: 'x'.repeat(41), language: 'x'.repeat(81), timeZoneOffset: '+24:00', isProxy: 1 },
    { postalCode: 'bad\ncode', language: 'bad\u0000tag', timeZoneOffset: '-04:60', isProxy: null },
    { postalCode: null, language: null, timeZoneOffset: null, isProxy: undefined }
  ]) {
    await store.record('a', record.revision, { lastCheck: browserCheck('203.0.113.8', supplied) });
    visible = publicProxy(await store.get('a')).lastCheck;
    for (const field of ['postalCode', 'language', 'timeZoneOffset', 'isProxy']) assert.equal(visible[field], undefined);
  }
  await store.record('a', record.revision, { lastCheck: browserCheck('203.0.113.8', {
    postalCode: 'x'.repeat(40), language: 'x'.repeat(80), timeZoneOffset: '+05:30', isProxy: true
  }) });
  visible = publicProxy(await store.get('a')).lastCheck;
  assert.equal(visible.postalCode.length, 40);
  assert.equal(visible.language.length, 80);
  assert.equal(visible.timeZoneOffset, '+05:30');
  assert.equal(visible.isProxy, true);
});

test('history lookups and atomic confirmations obey external-change fencing', async (t) => {
  const { store, filePath } = await fixture(t);
  const record = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL });
  const replacement = JSON.stringify({ version: 2, profiles: {}, usedIps: {} });
  await writeFile(filePath, replacement);
  await assert.rejects(store.confirmCheck('a', record.revision, { cache: candidateCache(),
    lastCheck: browserCheck('203.0.113.8'), markUsed: true }), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  await assert.rejects(store.lookupIp('203.0.113.8'), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  assert.equal(await readFile(filePath, 'utf8'), replacement);
});

test('candidate validation derives accepted reuse and rejects fixed-endpoint or dynamic-expiry substitutions', async (t) => {
  const { store } = await fixture(t);
  const fixed = await store.configure('a', { source: 'static', address: STATIC_ADDRESS });
  const fixedCache = (await resolveProxy(fixed, { now: () => CLOCK })).cache;
  assert.deepEqual(validateProxyCandidate(fixed, { ...fixedCache, accepted: true }), { cache: fixedCache, reuseAccepted: false });
  for (const endpoint of [
    { ...fixedCache.endpoint, server: 'http://203.0.113.8:8080' },
    { ...fixedCache.endpoint, username: 'other' },
    { ...fixedCache.endpoint, password: 'other' },
    { ...fixedCache.endpoint, server: 'socks5://203.0.113.7:8080' }
  ]) assert.throws(() => validateProxyCandidate(fixed, { ...fixedCache, endpoint }), safeError('PROXY_INVALID_CACHE'));
  const record = dynamicRecord();
  const supplied = candidateCache({ accepted: true });
  const sanitized = validateProxyCandidate(record, supplied);
  assert.equal(sanitized.reuseAccepted, false);
  assert.equal(sanitized.cache.accepted, false);
  assert.equal(supplied.accepted, true, 'pure validation does not mutate the IPC payload');
  record.cache = supplied;
  assert.equal(validateProxyCandidate(record, { ...supplied, accepted: false }).reuseAccepted, true);
  assert.equal(validateProxyCandidate(record, { ...supplied, acquiredAt: new Date(CLOCK + 1000).toISOString() }).reuseAccepted, false);
  assert.throws(() => validateProxyCandidate(record, candidateCache({ expiresAt: null })), safeError('PROXY_INVALID_CACHE'));
  assert.throws(() => validateProxyCandidate(null, supplied), safeError('PROXY_INVALID_CACHE'));
});

test('a new candidate cannot bypass history by claiming accepted or setting checkHistory false', async (t) => {
  const { store, filePath } = await fixture(t);
  const first = await store.configure('a', { source: 'dynamic', extractUrl: SECRET_URL, checkDuplicate: true });
  const second = await store.configure('b', { source: 'dynamic', extractUrl: SECRET_URL, checkDuplicate: true });
  const cache = candidateCache();
  await store.confirmCheck('a', first.revision, { cache, lastCheck: browserCheck('203.0.113.8'), markUsed: true });
  const before = await readFile(filePath, 'utf8');
  for (const markUsed of [true, false]) {
    await assert.rejects(store.confirmCheck('b', second.revision, { cache: { ...cache, accepted: true },
      lastCheck: browserCheck('203.0.113.8', { verification: markUsed ? 'browser' : 'proxy' }), checkHistory: false, markUsed }),
    safeError('PROXY_IP_ALREADY_USED'));
    assert.equal(await readFile(filePath, 'utf8'), before);
  }
  assert.equal(await store.confirmCheck('a', first.revision, { cache: { ...cache, accepted: false },
    lastCheck: browserCheck('203.0.113.8'), checkHistory: false, markUsed: true }), true,
  'the second geography ACK may reuse the originally pending payload after its first real acceptance');
  assert.equal((await store.get('a')).cache.accepted, true);
});
