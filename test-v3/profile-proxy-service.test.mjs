import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProfileStore } from '../src/lib/profile-store.mjs';
import { ProfileProxyStore, resolveProxy } from '../src/lib/profile-proxy.mjs';
import { createTaskService } from '../src/runtime/task-service.mjs';
import { removeTestTree } from './test-fs.mjs';

async function until(check) {
  for (let count = 0; count < 500; count++) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Proxy service fixture timed out');
}

class Worker extends EventEmitter {
  constructor(pid, alive) { super(); this.pid = pid; this.alive = alive; this.connected = true; this.messages = []; alive.add(pid); }
  send(message, _handle, _options, callback) {
    this.messages.push(message);
    callback?.(null);
    if (message.type === 'start') this.config = message.config;
    if (message.type === 'open') this.profile = message.profile;
    if (message.type === 'stop' || message.type === 'close') {
      setImmediate(() => {
        this.emit('message', { type: message.type === 'close' ? 'closed' : 'cleanup', browserClosed: true });
        this.alive.delete(this.pid); this.connected = false; this.exitCode = 0; this.emit('exit', 0, null);
      });
    }
  }
}

async function setup(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-proxy-service-'));
  const alive = new Set(); const workers = [];
  const profileStore = new ProfileStore({ filePath: path.join(root, 'profiles.json'), profilesRoot: path.join(root, 'profiles'),
    processAlive: (pid) => alive.has(pid), profileUsageProbe: async () => 'inactive' });
  await profileStore.init();
  const workerFactory = () => { const worker = new Worker(9000 + workers.length, alive); workers.push(worker); return worker; };
  const proxyStore = new ProfileProxyStore({ filePath: path.join(root, 'profile-proxies.json') });
  const probeOptions = options.proxyProbe ? { proxyProbe: async (record, probeOptions) => {
    const result = await options.proxyProbe(record, probeOptions);
    if (!result.cache && record.config.source === 'static') {
      return { ...await resolveProxy(record), ...result };
    }
    return result;
  } } : {};
  const service = createTaskService({ stateDir: path.join(root, 'tasks'), profileStore, workerFactory, profileWorkerFactory: workerFactory,
    profileUsageProbe: async () => 'inactive', processAlive: (pid) => alive.has(pid),
    terminateTree: async (pid) => { alive.delete(pid); return true; }, proxyStore, ...options, ...probeOptions });
  t.after(async () => {
    try { await service.close(); }
    catch (error) {
      if (error.code !== 'STATE_STORE_EXTERNALLY_MODIFIED') throw error;
      await service.containForStateRecovery();
    }
    await removeTestTree(root);
  });
  const first = await service.createProfile({ name: 'Proxy A' });
  const second = await service.createProfile({ name: 'Proxy B' });
  const source = path.join(root, 'job.mjs');
  await writeFile(source, 'export async function run() { return { ok: true }; }');
  return { root, alive, workers, service, profileStore, proxyStore, first, second, source };
}

const settings = { source: 'static', protocol: 'http', address: 'proxy.example:8080:PROXY_USER:PROXY_PASSWORD' };
const check = (ip) => ({ status: 'ok', checkedAt: new Date().toISOString(), ip, country: 'Fixture country', verification: 'browser' });

async function proxyMessage(worker, message) {
  worker.emit('message', { type: 'proxy', ...message });
  return until(() => worker.messages.find((value) => value.type === 'proxy_ack' && value.requestId === message.requestId));
}

async function candidate(worker, requestId, cache = null, options = {}) {
  const record = worker.config?.profile.proxyRecord || worker.profile.proxyRecord;
  const resolved = cache ? { cache, freshExtract: true, checkHistory: true } : await resolveProxy(record);
  const resolutionId = `candidate_${requestId}`;
  const ack = await proxyMessage(worker, { requestId: `${requestId}_cache`, revision: record.revision,
    resolutionId, cache: resolved.cache, freshExtract: resolved.freshExtract, checkHistory: resolved.checkHistory, ...options });
  assert.equal(ack.ok, true);
  return resolutionId;
}

test('split custom-proxy settings and approximate location survive the public Profile API without credentials', async (t) => {
  const { service, first } = await setup(t, { proxyProbe: async (record) => {
    assert.equal(record.config.username, 'SPLIT_USER');
    assert.equal(record.config.password, 'SPLIT_PASSWORD');
    return { lastCheck: { ...check('198.51.100.31'), verification: 'proxy',
      countryCode: 'US', timeZone: 'America/New_York', latitude: 40.7, longitude: -74.0 } };
  } });
  const configured = await service.updateProfile(first.id, { proxy: { source: 'static', protocol: 'http',
    host: 'proxy.example', port: 8080, username: 'SPLIT_USER', password: 'SPLIT_PASSWORD' } });
  assert.equal(configured.proxy.host, 'proxy.example');
  assert.equal(configured.proxy.port, 8080);
  const retained = await service.updateProfile(first.id, { proxy: { source: 'static', protocol: 'http',
    host: 'proxy.example', port: 8080 } });
  assert.equal(retained.proxy.hasCredentials, true);
  const tested = await service.testProfileProxy(first.id);
  assert.equal(tested.profile.proxy.lastCheck.ip, '198.51.100.31');
  assert.equal(tested.profile.proxy.lastCheck.countryCode, 'US');
  assert.equal(tested.profile.proxy.lastCheck.timeZone, 'America/New_York');
  assert.equal(tested.profile.proxy.lastCheck.latitude, 40.7);
  assert.equal(tested.profile.proxy.lastCheck.longitude, -74.0);
  assert.doesNotMatch(JSON.stringify(tested), /SPLIT_USER|SPLIT_PASSWORD/u);
  const cleared = await service.updateProfile(first.id, { proxy: { source: 'static', protocol: 'http',
    host: 'proxy.example', port: 8080, clearCredentials: true } });
  assert.equal(cleared.proxy.hasCredentials, false);
});

test('private Profile proxy settings persist without leaking through public state; card tests are bounded to idle Profiles', async (t) => {
  const fixture = await setup(t, { proxyProbe: async () => ({ lastCheck: { ...check('198.51.100.11'), verification: 'proxy' } }) });
  const { service, first, root, source, workers } = fixture;
  const configured = await service.updateProfile(first.id, { proxy: settings });
  assert.equal(configured.proxy.hasCredentials, true);
  assert.doesNotMatch(JSON.stringify(configured), /PROXY_USER|PROXY_PASSWORD/u);
  const tested = await service.testProfileProxy(first.id);
  assert.equal(tested.profile.proxy.lastCheck.ip, '198.51.100.11');
  assert.equal(tested.profile.proxy.lastCheck.verification, 'proxy');
  await assert.rejects(service.rotateProfileProxy(first.id), { code: 'PROXY_NOT_DYNAMIC' });
  const task = await service.create({ modulePath: source, profileId: first.id });
  await until(() => workers[0]?.config);
  assert.equal(workers[0].config.profile.proxyRecord.config.password, 'PROXY_PASSWORD');
  await assert.rejects(service.testProfileProxy(first.id), { code: 'PROFILE_PROXY_BUSY' });
  await assert.rejects(service.updateProfile(first.id, { proxy: { source: 'none' } }), { code: 'PROFILE_PROXY_BUSY' });
  for (const file of ['profiles.json', 'tasks/tasks.json']) {
    assert.doesNotMatch(await readFile(path.join(root, file), 'utf8'), /PROXY_USER|PROXY_PASSWORD/u);
  }
  assert.match(await readFile(path.join(root, 'profile-proxies.json'), 'utf8'), /PROXY_PASSWORD/u);
  await service.stop(task.id);
  assert.equal((await service.updateProfile(first.id, { proxy: { source: 'none' } })).proxy.enabled, false);
});

test('actual browser exits are claimed atomically, reject duplicates, and become reusable only after cleanup', async (t) => {
  const { service, workers, first, second, source } = await setup(t);
  await service.updateProfile(first.id, { proxy: settings });
  await service.updateProfile(second.id, { proxy: settings });
  const tasks = await Promise.all([first, second].map((profile) => service.create({ modulePath: source, profileId: profile.id })));
  await until(() => workers.length === 2 && workers.every((worker) => worker.config));
  const announce = async (worker, ip, requestId, revision = worker.config.profile.proxyRecord.revision) => {
    const resolutionId = await candidate(worker, requestId);
    return proxyMessage(worker, { requestId, revision, resolutionId, lastCheck: check(ip) });
  };
  const replies = await Promise.all(workers.map((worker, index) => announce(worker, '198.51.100.20', `claim_${index}`)));
  assert.equal(replies.filter((reply) => reply.ok).length, 1);
  assert.equal(replies.find((reply) => !reply.ok).error.code, 'PROXY_IP_IN_USE');
  const winner = replies[0].ok ? 0 : 1; const loser = 1 - winner;
  assert.equal((await announce(workers[loser], '::ffff:198.51.100.20', 'mapped_duplicate')).error.code, 'PROXY_IP_IN_USE');
  assert.equal((await announce(workers[loser], '198.51.100.21', 'separate')).ok, true);
  assert.equal((await announce(workers[loser], '198.51.100.22', 'stale', 999)).error.code, 'PROXY_STATE_CHANGED');
  await service.stop(tasks[winner].id);
  assert.equal((await announce(workers[loser], '198.51.100.20', 'after_cleanup')).ok, true);
});

test('invalid mixed metadata and proxy patch does not partially change the Profile', async (t) => {
  const { service, first } = await setup(t);
  await assert.rejects(service.updateProfile(first.id, { name: 'must not change', proxy: { source: 'static', address: 'invalid' } }), { code: 'INVALID_PROFILE_PATCH' });
  assert.equal((await service.listProfiles()).find((profile) => profile.id === first.id).name, 'Proxy A');
});

test('a pending card test blocks configuration and manual opening while queued task waits for its completion', async (t) => {
  let finish; let entered = false;
  const { service, workers, first, source } = await setup(t, { proxyProbe: async () => {
    entered = true; return new Promise((resolve) => { finish = resolve; });
  } });
  await service.updateProfile(first.id, { proxy: settings });
  const testing = service.testProfileProxy(first.id);
  await until(() => entered);
  await assert.rejects(service.updateProfile(first.id, { proxy: { source: 'none' } }), { code: 'PROFILE_PROXY_BUSY' });
  await assert.rejects(service.openProfile(first.id), { code: 'PROFILE_OPERATION_ACTIVE' });
  await service.create({ modulePath: source, profileId: first.id });
  assert.equal(workers.length, 0);
  finish({ lastCheck: { ...check('198.51.100.30'), verification: 'proxy' } });
  await testing;
  await until(() => workers[0]?.config);
});

test('proxy file replacement fences every Manager state write', async (t) => {
  const { service, root, first } = await setup(t);
  await service.updateProfile(first.id, { proxy: settings });
  const file = path.join(root, 'profile-proxies.json');
  await writeFile(file, JSON.stringify({ version: 1, profiles: {} }));
  await assert.rejects(service.updateProfile(first.id, { name: 'must not write' }), { code: 'STATE_STORE_EXTERNALLY_MODIFIED' });
  const snapshot = JSON.parse(await readFile(path.join(root, 'profiles.json'), 'utf8'));
  assert.equal(snapshot.profiles.find((profile) => profile.id === first.id).name, 'Proxy A');
});

const dynamicSettings = { source: 'dynamic', protocol: 'http', extractUrl: 'https://fixture.invalid/extract',
  policy: 'until-invalid', checkDuplicate: true };
const dynamicCache = (serial = 0) => ({ endpoint: { server: `http://proxy${serial}.example:8080` },
  acquiredAt: new Date(Date.now() - 1000 + serial).toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(), accepted: false });

test('pending browser candidates cannot bypass historical duplicate checks; geography ACK is idempotent', async (t) => {
  const { service, proxyStore, workers, first, source } = await setup(t);
  await service.updateProfile(first.id, { proxy: dynamicSettings });
  const seed = await proxyStore.get(first.id);
  await proxyStore.confirmCheck(first.id, seed.revision, { cache: dynamicCache(), lastCheck: check('198.51.100.61'), markUsed: true });
  await service.updateProfile(first.id, { proxy: dynamicSettings });
  await service.create({ modulePath: source, profileId: first.id });
  await until(() => workers[0]?.config);
  const worker = workers[0]; const revision = worker.config.profile.proxyRecord.revision;
  const rejectedId = await candidate(worker, 'historical', { ...dynamicCache(1), accepted: true },
    { freshExtract: false, checkHistory: false });
  assert.equal((await proxyStore.get(first.id)).cache, null, 'Pending IPC must not install reusable cache');
  const rejected = await proxyMessage(worker, { requestId: 'historical_ip', revision, resolutionId: rejectedId,
    lastCheck: check('198.51.100.61') });
  assert.equal(rejected.error.code, 'PROXY_IP_ALREADY_USED');
  assert.equal((await proxyStore.get(first.id)).cache, null, 'A rejected candidate must stay out of cache');
  const distinctCache = dynamicCache(2);
  const acceptedId = await candidate(worker, 'distinct', distinctCache);
  assert.equal((await proxyMessage(worker, { requestId: 'distinct_ip', revision, resolutionId: acceptedId,
    lastCheck: check('198.51.100.62') })).ok, true);
  const firstSeen = await proxyStore.lookupIp('198.51.100.62');
  assert.equal((await proxyStore.get(first.id)).cache.accepted, true);
  assert.equal((await proxyMessage(worker, { requestId: 'distinct_cache_replay', revision, resolutionId: acceptedId,
    cache: distinctCache, freshExtract: true, checkHistory: true })).ok, true);
  assert.equal((await proxyMessage(worker, { requestId: 'distinct_cache_redefine', revision, resolutionId: acceptedId,
    cache: dynamicCache(3), freshExtract: true, checkHistory: true })).error.code, 'PROXY_CHECK_INVALID');
  assert.equal((await proxyMessage(worker, { requestId: 'distinct_geo', revision, resolutionId: acceptedId,
    lastCheck: { ...check('198.51.100.62'), postalCode: '10001', language: 'zh-CN' } })).ok, true);
  assert.equal(await proxyStore.lookupIp('198.51.100.62'), firstSeen);
  assert.equal((await proxyStore.get(first.id)).lastCheck.language, 'zh-CN');
  assert.equal((await proxyMessage(worker, { requestId: 'changed_geo', revision, resolutionId: acceptedId,
    lastCheck: check('198.51.100.63') })).error.code, 'PROXY_EXIT_CHANGED');
});

test('card extraction retries history duplicates, but transport observations do not register browser usage', async (t) => {
  let calls = 0;
  const { service, proxyStore, first, second } = await setup(t, { proxyProbe: async (_record, options) => {
    calls++;
    assert.equal(options.forceNew, true);
    return { cache: dynamicCache(calls), freshExtract: true, checkHistory: true,
      lastCheck: { ...check(calls < 4 ? '198.51.100.70' : '198.51.100.71'), verification: 'proxy' } };
  } });
  await service.updateProfile(first.id, { proxy: dynamicSettings });
  await service.updateProfile(second.id, { proxy: dynamicSettings });
  const record = await proxyStore.get(first.id);
  await proxyStore.confirmCheck(first.id, record.revision, { cache: dynamicCache(), lastCheck: check('198.51.100.70'), markUsed: true });
  const tested = await service.rotateProfileProxy(second.id);
  assert.equal(calls, 4);
  assert.equal(tested.profile.proxy.lastCheck.ip, '198.51.100.71');
  assert.equal((await proxyStore.get(second.id)).cache.accepted, false);
  assert.equal(await proxyStore.lookupIp('198.51.100.71'), null);
});

test('duplicate extraction exhausts at initial plus five retries without replacing the previously accepted line', async (t) => {
  let calls = 0;
  const { service, proxyStore, first } = await setup(t, { proxyProbe: async () => {
    calls++;
    return { cache: dynamicCache(calls + 1), freshExtract: true, checkHistory: true,
      lastCheck: { ...check('198.51.100.80'), verification: 'proxy' } };
  } });
  await service.updateProfile(first.id, { proxy: dynamicSettings });
  const record = await proxyStore.get(first.id); const original = dynamicCache();
  await proxyStore.confirmCheck(first.id, record.revision, { cache: original, lastCheck: check('198.51.100.80'), markUsed: true });
  const tested = await service.rotateProfileProxy(first.id);
  assert.equal(calls, 6);
  assert.equal(tested.profile.proxy.lastCheck.code, 'PROXY_DUPLICATE_EXHAUSTED');
  const after = await proxyStore.get(first.id);
  assert.equal(after.cache.endpoint.server, original.endpoint.server);
  assert.equal(after.cache.accepted, true);
});

test('refresh network information requires a current dynamic cache and never asks for extraction', async (t) => {
  let calls = 0;
  const { service, proxyStore, first } = await setup(t, { proxyProbe: async (record, options) => {
    calls++;
    assert.deepEqual(options, { forceNew: false, preferCached: true, cachedOnly: true });
    return { cache: record.cache, freshExtract: false, checkHistory: false,
      lastCheck: { ...check('198.51.100.90'), verification: 'proxy' } };
  } });
  await service.updateProfile(first.id, { proxy: dynamicSettings });
  await assert.rejects(service.testProfileProxy(first.id, { cachedOnly: true }), { code: 'PROXY_CACHE_REQUIRED' });
  assert.equal(calls, 0);
  const record = await proxyStore.get(first.id);
  await proxyStore.confirmCheck(first.id, record.revision, { cache: dynamicCache(), lastCheck: check('198.51.100.90'), markUsed: true });
  const firstSeen = await proxyStore.lookupIp('198.51.100.90');
  assert.equal((await service.testProfileProxy(first.id, { cachedOnly: true })).profile.proxy.lastCheck.status, 'ok');
  assert.equal(calls, 1);
  assert.equal((await proxyStore.get(first.id)).cache.accepted, true);
  assert.equal(await proxyStore.lookupIp('198.51.100.90'), firstSeen);
  await assert.rejects(service.testProfileProxy(first.id, { cachedOnly: 'yes' }), { code: 'PROXY_CHECK_INVALID' });
});

test('ordinary testing never silently extracts a replacement for a conflicting legacy sticky cache', async (t) => {
  let calls = 0;
  const { service, proxyStore, first, second, workers, source } = await setup(t, { proxyProbe: async (record, options) => {
    calls++;
    assert.equal(options.forceNew, false);
    return { cache: record.cache, freshExtract: false, checkHistory: false,
      lastCheck: { ...check('198.51.100.95'), verification: 'proxy' } };
  } });
  await service.updateProfile(first.id, { proxy: settings });
  await service.updateProfile(second.id, { proxy: { ...dynamicSettings, policy: 'sticky' } });
  const secondRecord = await proxyStore.get(second.id);
  await proxyStore.confirmCheck(second.id, secondRecord.revision, { cache: dynamicCache(),
    lastCheck: check('198.51.100.95'), markUsed: true });
  await service.create({ modulePath: source, profileId: first.id });
  await until(() => workers[0]?.config);
  const resolutionId = await candidate(workers[0], 'active_legacy_guard');
  assert.equal((await proxyMessage(workers[0], { requestId: 'active_legacy_ip',
    revision: workers[0].config.profile.proxyRecord.revision, resolutionId,
    lastCheck: check('198.51.100.95') })).ok, true);
  const tested = await service.testProfileProxy(second.id);
  assert.equal(calls, 1);
  assert.equal(tested.profile.proxy.lastCheck.code, 'PROXY_IP_IN_USE');
  assert.equal((await proxyStore.get(second.id)).cache.accepted, true);
});
