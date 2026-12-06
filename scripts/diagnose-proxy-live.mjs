#!/usr/bin/env node
// Explicit opt-in: extracts once and compares clients without logging secrets.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { ProfileProxyStore, resolveProxy } from '../src/lib/profile-proxy.mjs';
import { createProfileProxyRuntime, probeProxyRecord, receiveProxyAck } from '../src/runtime/proxy-runtime.mjs';

const target = 'https://api.ipify.org?format=json';
const quote = (value) => `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
export async function curlCheck(endpoint, checkUrl = target) {
  return new Promise((resolve) => {
    const child = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', ['--config', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    });
    let stdout = ''; let tail = ''; let settled = false;
    const finish = (result) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => { child.kill(); finish({ ok: false, code: 'CLIENT_TIMEOUT' }); }, 16000);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 65536) stdout += chunk;
      tail = (tail + chunk.toString()).slice(-512);
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.once('error', () => finish({ ok: false, code: 'CLIENT_UNAVAILABLE' }));
    child.once('close', (code) => {
      let data;
      try { data = JSON.parse(stdout.split('TASKMASTER_HTTP_CODE:')[0]); } catch {}
      const httpStatus = Number(/TASKMASTER_HTTP_CODE:(\d{3})/u.exec(tail)?.[1] || 0);
      finish({ ok: code === 0 && httpStatus >= 200 && httpStatus < 400,
        code: code === 0 ? 'OK' : `CLIENT_EXIT_${code}`, httpStatus, validIP: Boolean(isIP(data?.ip || '')) });
    });
    const config = ['silent', 'show-error', 'fail', 'max-time = 12', 'connect-timeout = 5',
      'write-out = "TASKMASTER_HTTP_CODE:%{http_code}"', `url = ${quote(checkUrl)}`,
      `proxy = ${quote(endpoint?.server || '')}`, 'noproxy = ""'];
    if (endpoint?.username) config.push(`proxy-user = ${quote(`${endpoint.username}:${endpoint.password || ''}`)}`);
    child.stdin.end(`${config.join('\n')}\n`);
  });
}

async function connectHandshake(endpoint) {
  if (!['http:', 'https:'].includes(new URL(endpoint.server).protocol)) return { skipped: true };
  const url = new URL(endpoint.server);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (settled) return; settled = true; request.destroy(); resolve(result); };
    const request = (url.protocol === 'https:' ? https : http).request({ hostname: url.hostname, port: url.port,
      method: 'CONNECT', path: 'api.ipify.org:443', headers: {
        Host: 'api.ipify.org:443', ...(endpoint.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${endpoint.username}:${endpoint.password || ''}`).toString('base64')}` } : {})
      } });
    request.setTimeout(10000, () => finish({ code: 'HANDSHAKE_TIMEOUT' }));
    request.once('connect', (response, socket) => { socket.destroy(); finish({ httpStatus: response.statusCode }); });
    request.once('response', (response) => { response.resume(); finish({ httpStatus: response.statusCode }); });
    request.once('error', () => finish({ code: 'HANDSHAKE_FAILED' }));
    request.end();
  });
}

export async function cachedDiagnosticProxy(record, { now = Date.now } = {}) {
  const cache = record?.cache;
  if (!cache?.endpoint || !['static', 'dynamic'].includes(record?.config?.source)) {
    throw Object.assign(new Error('No cached diagnostic endpoint is available'), { code: 'PROXY_CACHE_UNAVAILABLE' });
  }
  const currentTime = now();
  const expiry = cache.expiresAt === null ? null : Date.parse(cache.expiresAt);
  if (!Number.isFinite(Date.parse(cache.acquiredAt)) || Date.parse(cache.acquiredAt) > currentTime ||
      (record.config.source === 'dynamic' && expiry === null) ||
      (expiry !== null && (!Number.isFinite(expiry) || expiry <= currentTime || expiry <= Date.parse(cache.acquiredAt)))) {
    throw Object.assign(new Error('The cached diagnostic endpoint has expired'), { code: 'PROXY_CACHE_EXPIRED' });
  }
  const normalized = await resolveProxy({ config: { source: 'static', protocol: record.config.protocol,
    ...cache.endpoint, policy: 'sticky', ttlMinutes: 1440 } }, { now });
  return { endpoint: normalized.endpoint, cache };
}

async function main(args) {
 let local;
 try {
  if (!args[0] || args[0].startsWith('--')) throw Object.assign(new Error(), { code: 'PROXY_INPUT_FILE_REQUIRED' });
  const inputFile = path.resolve(args[0]);
  const store = new ProfileProxyStore({ filePath: path.join(path.dirname(inputFile), 'private-diagnostic-state.json') });
  await store.init();
  const cached = args.includes('--cached') || args.includes('--matrix');
  const record = cached ? await store.get('diagnostic')
    : await store.configure('diagnostic', JSON.parse(await readFile(inputFile, 'utf8')));
  const resolved = cached ? await cachedDiagnosticProxy(record) : await resolveProxy(record);
  if (!cached) await store.record('diagnostic', record.revision, { cache: resolved.cache });
  if (args.includes('--matrix')) {
    const variants = [
      { protocol: 'http', label: 'ipify-https', url: target },
      { protocol: 'http', label: 'ipinfo-https', url: 'https://ipinfo.io/json' },
      { protocol: 'http', label: 'example-https', url: 'https://example.com/' },
      { protocol: 'https', label: 'ipify-https', url: target },
      { protocol: 'socks5', label: 'ipify-https', url: target }
    ];
    const checks = await Promise.all(variants.map(async (variant) => ({ protocol: variant.protocol, target: variant.label,
      ...await curlCheck({ ...resolved.endpoint, server: resolved.endpoint.server.replace(/^[^:]+:/u,
        `${variant.protocol === 'socks5' ? 'socks5h' : variant.protocol}:`) }, variant.url) })));
    console.log(JSON.stringify({ cachedEndpoint: true, reextracted: false,
      configuredProtocol: new URL(resolved.endpoint.server).protocol.slice(0, -1), checks }));
    return;
  }
  if (cached) {
    const [handshake, plainHttpClient] = await Promise.all([
      connectHandshake(resolved.endpoint), curlCheck(resolved.endpoint, 'http://api.ipify.org?format=json')
    ]);
    console.log(JSON.stringify({ cachedEndpoint: true, reextracted: false, handshake, plainHttpClient }));
    return;
  }
  const fixedRecord = { ...record, config: { source: 'static', protocol: new URL(resolved.endpoint.server).protocol.slice(0, -1),
    policy: 'sticky', ttlMinutes: 1440, ...resolved.endpoint }, cache: resolved.cache };
  const [direct, standardClient, runtime] = await Promise.all([
    curlCheck(null), curlCheck(resolved.endpoint),
    probeProxyRecord(fixedRecord, { geoUrl: '', timeoutMs: 12000 }).then((value) => ({ ok: true, validIP: Boolean(isIP(value.lastCheck.ip)) }),
      (error) => ({ ok: false, code: /^PROXY_[A-Z_]+$/u.test(error?.code || '') ? error.code : 'PROXY_CHECK_FAILED' }))
  ]);
  local = await createProfileProxyRuntime({ proxyRecord: fixedRecord }, {
    geoUrl: '', sendMessage: (message) => receiveProxyAck({ type: 'proxy_ack', requestId: message.requestId, ok: true })
  });
  const standardClientViaAdapter = await curlCheck({ server: local.server });
  console.log(JSON.stringify({ extracted: true, sameEndpoint: true, direct, standardClient, runtime, standardClientViaAdapter }));
 } catch (error) {
  console.log(JSON.stringify({ ok: false, code: /^[A-Z0-9_]+$/u.test(error?.code || '') ? error.code : 'PROXY_DIAGNOSTIC_FAILED' }));
  process.exitCode = 1;
 } finally { await local?.close(); }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv.slice(2));
}
