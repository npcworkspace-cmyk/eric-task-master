#!/usr/bin/env node
// Explicit opt-in only. May consume supplier extraction/traffic quota.
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connect } from 'node:net';
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { createManager } from '../src/manager.mjs';
import { probeChromeProfileUsage } from '../src/lib/process-tree.mjs';
import { ProfileProxyStore } from '../src/lib/profile-proxy.mjs';

let manager;
let root;
let profileDirectory;
let failure;
let result;
let diagnostic;

async function gatewayDiagnostic(endpoint) {
  if (!endpoint?.server) return { extracted: false };
  const url = new URL(endpoint.server);
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  let dnsTimer;
  let dns;
  try {
    dns = await Promise.race([lookup(hostname).then(() => 'resolved', () => 'failed'),
      new Promise((resolve) => { dnsTimer = setTimeout(() => resolve('timeout'), 3000); })]);
  } finally { clearTimeout(dnsTimer); }
  const tcp = await new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(5000, () => finish('timeout'));
    socket.once('connect', () => finish('reachable'));
    socket.once('error', () => finish('failed'));
  });
  return { extracted: true, gatewayDns: dns, gatewayTcp: tcp };
}
try {
  if (!process.argv[2]) throw Object.assign(new Error(), { code: 'PROXY_INPUT_FILE_REQUIRED' });
  const inputFile = path.resolve(process.argv[2]);
  const protocolOverride = process.argv.find((argument) => argument.startsWith('--cached-protocol='))?.split('=')[1];
  let proxy;
  if (protocolOverride !== undefined) {
    if (!['http', 'https', 'socks5'].includes(protocolOverride)) throw Object.assign(new Error(), { code: 'PROXY_INVALID_PROTOCOL' });
    const diagnosticStore = new ProfileProxyStore({ filePath: path.join(path.dirname(inputFile), 'private-diagnostic-state.json') });
    await diagnosticStore.init();
    const record = await diagnosticStore.get('diagnostic');
    const cache = record?.cache;
    if (!cache?.endpoint || !cache.expiresAt || Date.parse(cache.expiresAt) <= Date.now()) {
      throw Object.assign(new Error(), { code: 'PROXY_CACHE_EXPIRED' });
    }
    const endpoint = cache.endpoint;
    const parsed = new URL(endpoint.server);
    proxy = { source: 'static', protocol: protocolOverride,
      host: parsed.hostname.replace(/^\[|\]$/gu, ''), port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
      username: endpoint.username || '', password: endpoint.password || '' };
  } else proxy = JSON.parse(await readFile(inputFile, 'utf8'));
  root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-proxy-live-state-'));
  manager = await createManager({ dataDir: root, port: 0, scope: 'project' });
  await manager.start();
  const profile = await manager.taskService.createProfile({ name: 'Isolated proxy verification' });
  profileDirectory = (await manager.profileStore.get(profile.id)).userDataDir;
  await manager.taskService.updateProfile(profile.id, { proxy });
  const tested = await manager.taskService.testProfileProxy(profile.id);
  if (tested.profile.proxy.lastCheck.status !== 'ok') {
    const record = await readFile(path.join(root, 'profile-proxies.json'), 'utf8').then(JSON.parse);
    diagnostic = await gatewayDiagnostic(record.profiles[profile.id]?.cache?.endpoint);
    throw Object.assign(new Error(), { code: tested.profile.proxy.lastCheck.code || 'PROXY_CHECK_FAILED' });
  }
  const modulePath = path.join(root, 'live-check.mjs');
  await writeFile(modulePath, `export async function run({page}) {
    await page.goto('https://api.ipify.org?format=json', {waitUntil:'domcontentloaded',timeout:20000});
    return JSON.parse(await page.locator('body').innerText());
  }`, { mode: 0o600 });
  const created = await manager.taskService.create({ modulePath, profileId: profile.id, timeoutMs: 60000 });
  let task;
  const deadline = Date.now() + 75000;
  do {
    task = await manager.taskService.get(created.id);
    if (['finished', 'error', 'stopped'].includes(task.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  if (task.state !== 'finished') throw Object.assign(new Error(), { code: task.error?.code || 'PROXY_LIVE_TASK_FAILED' });
  const view = (await manager.taskService.listProfiles()).find((item) => item.id === profile.id);
  const observed = view.proxy.lastCheck;
  diagnostic = { browserTaskFinished: true, verification: observed.verification || null,
    observedIp: isIP(observed.ip || '') ? observed.ip : null,
    taskIp: isIP(task.result?.ip || '') ? task.result.ip : null,
    cardProbeIp: isIP(tested.profile.proxy.lastCheck.ip || '') ? tested.profile.proxy.lastCheck.ip : null };
  result = { connectivity: isIP(observed.ip || '') && isIP(task.result?.ip || '') ? 'ok' : 'unknown',
    verification: observed.verification || null, ip: observed.ip,
    country: observed.country || null, region: observed.region || null, city: observed.city || null,
    countryCode: observed.countryCode || null, timeZone: observed.timeZone || null,
    latitude: observed.latitude ?? null, longitude: observed.longitude ?? null,
    protocol: view.proxy.protocol, reextracted: protocolOverride === undefined,
    browserVerified: observed.verification === 'browser',
    taskIp: isIP(task.result?.ip || '') ? task.result.ip : null,
    ipStableAcrossChecks: task.result?.ip === observed.ip && tested.profile.proxy.lastCheck.ip === observed.ip,
    checkedAt: observed.checkedAt, cardProbeIp: tested.profile.proxy.lastCheck.ip };
  if (observed.verification !== 'browser' || !isIP(task.result?.ip || '')) {
    throw Object.assign(new Error(), { code: 'PROXY_BROWSER_CHECK_FAILED' });
  }
  if (task.result.ip !== observed.ip) throw Object.assign(new Error(), { code: 'PROXY_EXIT_CHANGED' });
} catch (error) {
  // Never echo arbitrary supplier responses, extraction URLs or credentials.
  failure = { code: /^[A-Z0-9_]+$/u.test(error?.code || '') ? error.code : 'PROXY_LIVE_TEST_FAILED' };
} finally {
  let contained = false;
  try { await manager?.stop(); contained = !profileDirectory || await probeChromeProfileUsage(profileDirectory) === 'inactive'; }
  catch { failure ||= { code: 'PROXY_LIVE_CLEANUP_UNCONFIRMED' }; }
  if (root && contained && path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('taskmaster-proxy-live-state-')) {
    await rm(root, { recursive: true, force: true }).catch(() => { failure ||= { code: 'PROXY_LIVE_CLEANUP_FAILED' }; });
  }
}
process.stdout.write(`${JSON.stringify({ ok: !failure, isolatedProfiles: true, ...(result || {}), ...(diagnostic ? { diagnostic } : {}), ...(failure ? { error: failure } : {}) })}\n`);
if (failure) process.exitCode = 1;
