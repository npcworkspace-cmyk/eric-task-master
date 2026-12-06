import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';
import { RequestError, Server } from 'proxy-chain';
import { resolveProxy } from '../lib/profile-proxy.mjs';

const IP_URLS = Object.freeze({ auto: 'https://api64.ipify.org?format=json',
  ipv4: 'https://api.ipify.org?format=json', ipv6: 'https://api6.ipify.org?format=json' });
const GEO_URLS = Object.freeze({ ipwho: 'https://ipwho.is/', ip2location: 'https://api.ip2location.io/' });
const acknowledgements = new Map();
const proxyError = (code, message) => Object.assign(new Error(message), { code });
const duplicateCodes = new Set(['PROXY_IP_IN_USE', 'PROXY_IP_ALREADY_USED']);
const connectionCodes = new Set(['PROXY_CONNECT_FAILED', 'PROXY_CONNECT_TIMEOUT', 'PROXY_CHECK_FAILED',
  'PROXY_TEST_TIMEOUT', 'PROXY_BROWSER_CHECK_FAILED', 'PROXY_IP_FAMILY_MISMATCH']);

function checkerOptions(record, options) {
  return { ...options, ipFamily: record.config.ipFamily || 'auto', geoSource: record.config.geoSource || 'ipwho',
    ipCheckUrl: options.ipCheckUrl || IP_URLS[record.config.ipFamily || 'auto'] };
}

async function resolveRecord(record, options) {
  if (!options.cachedOnly || record.config.source !== 'dynamic') return resolveProxy(record, options);
  const cache = record.cache;
  const now = (options.now || Date.now)();
  if (!cache || !Number.isFinite(Date.parse(cache.acquiredAt)) || Date.parse(cache.acquiredAt) > now ||
      !Number.isFinite(Date.parse(cache.expiresAt)) || Date.parse(cache.expiresAt) <= now) {
    throw proxyError('PROXY_CACHE_REQUIRED', 'An unexpired cached proxy is required');
  }
  try {
    const normalized = await resolveProxy({ config: { ...cache.endpoint, source: 'static', protocol: record.config.protocol } }, options);
    return { endpoint: normalized.endpoint, cache: { ...cache, endpoint: normalized.endpoint },
      freshExtract: false, checkHistory: cache.accepted !== true };
  } catch { throw proxyError('PROXY_CACHE_REQUIRED', 'A valid cached proxy is required'); }
}

function geoTargetUrl(ip, options) {
  const base = options.geoUrl ?? GEO_URLS[options.geoSource || 'ipwho'];
  if (!base) return null;
  if (options.geoSource === 'ip2location') {
    const url = new URL(base);
    url.searchParams.set('ip', ip);
    return url.href;
  }
  return `${base}${encodeURIComponent(ip)}`;
}

/** One startup budget shared by all attempts, never a task/business retry. */
export function createProxyRetryState(profile) {
  let freshCandidates = 0;
  let cacheFallbackUsed = false;
  return {
    note(runtime) {
      if (runtime?.freshExtract) freshCandidates++;
      if (runtime?.cacheFallbackUsed) cacheFallbackUsed = true;
    },
    retry(error, runtime, signal) {
      if (signal?.aborted || !runtime || profile?.proxyRecord?.config?.source !== 'dynamic') return false;
      const fresh = runtime.freshExtract === true;
      const mayReplaceCache = profile.proxyRecord.config.policy === 'until-invalid';
      if (duplicateCodes.has(error?.code)) {
        if (fresh) return freshCandidates < 6;
        if (mayReplaceCache && !cacheFallbackUsed && freshCandidates < 6) { cacheFallbackUsed = true; return true; }
      }
      if (!fresh && mayReplaceCache && !cacheFallbackUsed && connectionCodes.has(error?.code)) {
        cacheFallbackUsed = true;
        return true;
      }
      return false;
    },
    failure(error, runtime, signal) {
      return !signal?.aborted && profile?.proxyRecord?.config?.source === 'dynamic' && runtime?.freshExtract === true &&
        duplicateCodes.has(error?.code) && freshCandidates >= 6
        ? proxyError('PROXY_DUPLICATE_EXHAUSTED', 'No unused exit IP was found after five re-extractions') : error;
    }
  };
}

export async function closeProxyAttempt(closeBrowser, runtime, { timeoutMs = 10_000 } = {}) {
  try {
    const closed = await bounded(closeBrowser, { timeoutMs, code: 'PROXY_CLEANUP_UNCONFIRMED' });
    if (closed === false) throw proxyError('PROXY_CLEANUP_UNCONFIRMED', 'Chrome cleanup could not be confirmed');
    await bounded(() => runtime.close(), { timeoutMs, code: 'PROXY_CLEANUP_UNCONFIRMED' });
  } catch { throw proxyError('PROXY_CLEANUP_UNCONFIRMED', 'Proxy startup cleanup could not be confirmed'); }
}

export function receiveProxyAck(message) {
  if (message?.type !== 'proxy_ack') return false;
  const finish = acknowledgements.get(message.requestId);
  if (!finish) return false;
  finish(message);
  return true;
}

function bounded(operation, { signal, timeoutMs = 20_000, code = 'PROXY_TEST_TIMEOUT' } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve(value);
    };
    const abort = () => finish(proxyError('PROXY_ABORTED', 'Proxy operation was cancelled'));
    const timer = setTimeout(() => finish(proxyError(code, 'Proxy operation timed out')), timeoutMs);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(operation).then((value) => finish(null, value), finish);
  });
}

function acknowledge(sendMessage, revision, payload, options) {
  const requestId = `proxy_${randomUUID().replaceAll('-', '')}`;
  let finish;
  const pending = new Promise((resolve, reject) => {
    finish = (message) => message.ok ? resolve() : reject(proxyError(
      message.error?.code || 'PROXY_REJECTED',
      duplicateCodes.has(message.error?.code) ? 'The observed exit IP was rejected as a duplicate' : 'The Manager rejected the proxy update'
    ));
    acknowledgements.set(requestId, finish);
  });
  return bounded(() => {
    sendMessage({ type: 'proxy', requestId, revision, ...payload });
    return pending;
  }, { ...options, code: 'PROXY_MANAGER_TIMEOUT' }).finally(() => acknowledgements.delete(requestId));
}

async function recordFailure(record, error, options, metadata = {}) {
  if (options.signal?.aborted || typeof options.sendMessage !== 'function') return;
  const code = /^PROXY_[A-Z0-9_]{1,80}$/u.test(error?.code || '') ? error.code : 'PROXY_CHECK_FAILED';
  await acknowledge(options.sendMessage, record.revision, { ...metadata, lastCheck: {
    status: 'error', checkedAt: new Date().toISOString(), verification: 'browser',
    code, message: 'Profile proxy verification failed'
  } }, { timeoutMs: 2_000 }).catch(() => {});
}

function upstreamUrl(endpoint) {
  const url = new URL(endpoint.server);
  if (!['http:', 'https:', 'socks5:'].includes(url.protocol)) throw proxyError('PROXY_INVALID', 'The proxy protocol is unsupported');
  // proxy-chain uses socks-proxy-agent for plain HTTP. Its socks5 scheme
  // resolves destinations locally; socks5h keeps both HTTP and CONNECT DNS
  // on the upstream proxy while the public Profile protocol stays SOCKS5.
  if (url.protocol === 'socks5:') url.protocol = 'socks5h:';
  if (endpoint.username !== undefined) url.username = encodeURIComponent(endpoint.username);
  if (endpoint.password !== undefined) url.password = encodeURIComponent(endpoint.password);
  return url.href;
}

async function readBody(stream, maximumBytes = 16 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > maximumBytes) {
      stream.destroy();
      throw proxyError('PROXY_RESPONSE_INVALID', 'The proxy check response is too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** An explicit local proxy transport; never uses fetch's direct connection. */
export async function requestProxyJson(server, targetUrl, { signal, timeoutMs = 15_000 } = {}) {
  const target = new URL(targetUrl);
  const proxy = new URL(server);
  if (!['http:', 'https:'].includes(target.protocol)) throw proxyError('PROXY_CHECK_INVALID', 'The proxy check endpoint is invalid');
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  let tunnel;
  let secure;
  let agent;
  let request;
  try {
    return await bounded(async () => {
      if (target.protocol === 'https:') {
        tunnel = await new Promise((resolve, reject) => {
          const connect = http.request({ hostname: proxy.hostname, port: proxy.port, method: 'CONNECT',
            path: `${target.hostname}:${target.port || 443}`, signal: controller.signal });
          connect.once('connect', (response, socket, head) => {
            if (response.statusCode !== 200) { socket.destroy(); return reject(proxyError('PROXY_CONNECT_FAILED', 'The proxy tunnel could not be established')); }
            if (head.length) socket.unshift(head);
            resolve(socket);
          });
          connect.once('error', reject);
          connect.end();
        });
        secure = tls.connect({ socket: tunnel, servername: isIP(target.hostname) ? undefined : target.hostname });
        agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => secure;
      }
      const body = await new Promise((resolve, reject) => {
        request = target.protocol === 'https:'
          ? https.request(target, { agent, signal: controller.signal, headers: { Accept: 'application/json' } })
          : http.request({ hostname: proxy.hostname, port: proxy.port, path: target.href,
            headers: { Host: target.host, Accept: 'application/json' }, signal: controller.signal });
        request.once('response', (response) => {
          if (response.statusCode !== 200) { response.resume(); return reject(proxyError('PROXY_CHECK_FAILED', 'The proxy check service did not accept the request')); }
          readBody(response).then(resolve, reject);
        });
        request.once('error', reject);
        request.end();
      });
      try { return JSON.parse(body); } catch { throw proxyError('PROXY_RESPONSE_INVALID', 'The proxy check service returned an invalid response'); }
    }, { signal: controller.signal, timeoutMs });
  } catch (error) {
    if (error?.code?.startsWith('PROXY_')) throw error;
    throw proxyError('PROXY_CONNECT_FAILED', 'The proxy connection failed');
  } finally {
    controller.abort();
    signal?.removeEventListener('abort', abort);
    request?.destroy();
    secure?.destroy();
    tunnel?.destroy();
    agent?.destroy();
  }
}

function checkedIp(data, family = 'auto') {
  const ip = typeof data?.ip === 'string' ? data.ip.trim() : '';
  if (!isIP(ip)) throw proxyError('PROXY_RESPONSE_INVALID', 'The proxy check service did not return an IP address');
  if ((family === 'ipv4' && isIP(ip) !== 4) || (family === 'ipv6' && isIP(ip) !== 6)) {
    throw proxyError('PROXY_IP_FAMILY_MISMATCH', 'The observed exit IP does not match the selected IP family');
  }
  return ip;
}

async function lastCheck(server, ip, startedAt, verification, options) {
  let location = {};
  try {
    const target = geoTargetUrl(ip, options);
    if (target) {
      const geo = await requestProxyJson(server, target, { signal: options.signal, timeoutMs: 4_000 });
      if (geo.success !== false && (!geo.ip || geo.ip === ip)) location = geo;
    }
  } catch { /* Geography is optional; a failed lookup is unknown, not a connection failure. */ }
  const text = (value) => typeof value === 'string' ? value.slice(0, 160) : null;
  const countryCode = typeof location.country_code === 'string' && /^[A-Z]{2}$/u.test(location.country_code)
    ? location.country_code : null;
  let timeZone = typeof location.timezone?.id === 'string' && location.timezone.id.length <= 128 &&
    !/[\u0000-\u001f\u007f]/u.test(location.timezone.id) ? location.timezone.id : null;
  if (timeZone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { timeZone = null; }
  }
  const coordinate = (value, limit) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit ? value : null;
  const offset = options.geoSource === 'ip2location' ? location.time_zone : location.timezone?.utc;
  const timeZoneOffset = typeof offset === 'string' && /^[+-](?:[01]\d|2[0-3]):[0-5]\d$/u.test(offset) ? offset : null;
  const ip2location = options.geoSource === 'ip2location';
  return { status: 'ok', checkedAt: new Date().toISOString(), ip,
    country: text(ip2location ? location.country_name : location.country),
    region: text(ip2location ? location.region_name : location.region), city: text(ip2location ? location.city_name : location.city),
    countryCode, timeZone, latitude: coordinate(location.latitude, 90), longitude: coordinate(location.longitude, 180),
    postalCode: text(ip2location ? location.zip_code : location.postal)?.slice(0, 40) || null,
    timeZoneOffset, isProxy: typeof location.is_proxy === 'boolean' ? location.is_proxy : null,
    language: verification === 'browser' ? options.language ?? null : null,
    verification, latencyMs: Math.max(0, Date.now() - startedAt) };
}

async function adapter(endpoint, { prepareRequestFunction, ServerClass = Server } = {}) {
  let server;
  try {
    const upstreamProxyUrl = upstreamUrl(endpoint);
    server = new ServerClass({ host: '127.0.0.1', port: 0, verbose: false,
      prepareRequestFunction: (request) => prepareRequestFunction?.(request) || { upstreamProxyUrl } });
    // Never forward dependency error payloads, which can contain credentials.
    server.on('requestFailed', () => {});
    await server.listen();
    return { server: `http://127.0.0.1:${server.port}`, close: () => server.close(true), upstreamProxyUrl };
  } catch {
    await server?.close(true).catch(() => {});
    throw proxyError('PROXY_ADAPTER_FAILED', 'The local proxy adapter could not start');
  }
}

export async function probeProxyRecord(record, options = {}) {
  options = checkerOptions(record, options);
  const startedAt = Date.now();
  const resolved = await resolveRecord(record, options);
  let local;
  try {
    local = await adapter(resolved.endpoint, options);
    const ip = checkedIp(await requestProxyJson(local.server, options.ipCheckUrl, options), options.ipFamily);
    return { cache: resolved.cache, freshExtract: resolved.freshExtract, checkHistory: resolved.checkHistory,
      lastCheck: await lastCheck(local.server, ip, startedAt, 'proxy', options) };
  } catch (error) {
    // Manager-only recovery data: preserve a freshly extracted endpoint after
    // a line check fails, without putting credentials into public errors.
    Object.defineProperty(error, 'proxyCache', { value: resolved.cache, configurable: true });
    throw error;
  } finally {
    if (local) await bounded(() => local.close(), { timeoutMs: options.closeTimeoutMs || 10_000,
      code: 'PROXY_CLEANUP_UNCONFIRMED' });
  }
}

export async function createProfileProxyRuntime(profile, options = {}) {
  const record = profile?.proxyRecord;
  if (!record || record.config?.source === 'none') return null;
  options = checkerOptions(record, options);
  const resolutionId = `resolution_${randomUUID().replaceAll('-', '')}`;
  const startedAt = Date.now();
  let resolved;
  try { resolved = await resolveRecord(record, options); }
  // No cache ACK exists yet, so this failure cannot refer to a pending
  // resolution. The Manager still fences it by the worker lease and revision.
  catch (error) { await recordFailure(record, error, options); throw error; }
  const metadata = { resolutionId, freshExtract: resolved.freshExtract === true, checkHistory: resolved.checkHistory === true };
  let local;
  let authorized = false;
  let automaticVerification = false;
  let settleObservation;
  let settleDecision;
  const observation = new Promise((resolve, reject) => { settleObservation = { resolve, reject }; });
  const decision = new Promise((resolve) => { settleDecision = resolve; });
  const ipUrl = options.ipCheckUrl;
  const checkTarget = new URL(ipUrl);
  const geoUrl = geoTargetUrl('198.51.100.1', options);
  const geoTarget = geoUrl ? new URL(geoUrl) : null;
  const nonce = randomUUID().replaceAll('-', '');
  const initialUrl = `http://taskmaster-profile-check.invalid/${nonce}`;
  const upstreamProxyUrl = upstreamUrl(resolved.endpoint);
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; script-src 'unsafe-inline'; connect-src 'self' ${checkTarget.origin}; base-uri 'none'; frame-ancestors 'none'` };
  const html = `<!doctype html><meta charset="utf-8"><title>Task Master proxy check</title><p id="result">Checking Profile proxy…</p><script>
  (async()=>{try{const r=await fetch(${JSON.stringify(ipUrl).replaceAll('<', '\\u003c')},{cache:'no-store'});if(!r.ok)throw 0;const d=await r.json();const a=await fetch(location.href,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ip:d.ip,language:navigator.language})});if(!a.ok)throw 0;const next=await a.json();if(next.action==='blank')location.replace('about:blank')}catch{document.getElementById('result').textContent='Profile proxy check failed';fetch(location.href,{method:'POST',body:'{}'}).catch(()=>{})}})();</script>`;
  try {
    local = await adapter(resolved.endpoint, { ...options, prepareRequestFunction: ({ request, hostname, port, isHttp }) => {
      if (isHttp && request.url === initialUrl) return { customResponseFunction: async () => {
        if (request.method === 'GET') return { headers, body: html };
        if (request.method !== 'POST') return { statusCode: 405, body: '' };
        try {
          const data = JSON.parse(await readBody(request, 1_024));
          const ip = checkedIp(data, options.ipFamily);
          const language = typeof data.language === 'string' && data.language.length <= 80 &&
            !/[\u0000-\u001f\u007f]/u.test(data.language) ? data.language : null;
          settleObservation.resolve({ ip, language });
          const accepted = await decision;
          return { statusCode: accepted ? 200 : 409,
            headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ action: accepted ? (automaticVerification ? 'close' : 'blank') : 'reject' }) };
        } catch (error) {
          settleObservation.reject(error?.code === 'PROXY_IP_FAMILY_MISMATCH' ? error :
            proxyError('PROXY_BROWSER_CHECK_FAILED', 'Chrome could not verify the proxy exit IP'));
          return { statusCode: 400, body: '' };
        }
      } };
      // Before the Manager accepts the actual Chrome egress, only its IP check
      // may leave the machine. Restored tabs cannot start business requests.
      const permittedCheck = [checkTarget, geoTarget].filter(Boolean).some((target) =>
        hostname === target.hostname && Number(port) === Number(target.port || (target.protocol === 'https:' ? 443 : 80)));
      if (!authorized && !permittedCheck) {
        throw new RequestError('Profile proxy verification pending', 503);
      }
      return { upstreamProxyUrl };
    } });
    observation.catch(() => {});
    await acknowledge(options.sendMessage, record.revision, { ...metadata, cache: resolved.cache }, options);
    if (record.config.policy === 'until-invalid' && !metadata.freshExtract && !options.forceNew && !options.cachedOnly) {
      try { checkedIp(await requestProxyJson(local.server, ipUrl, options), options.ipFamily); }
      catch (error) {
        if (!connectionCodes.has(error?.code) || options.signal?.aborted) throw error;
        await recordFailure(record, error, options, metadata);
        settleDecision(false);
        await bounded(() => local.close(), { timeoutMs: options.closeTimeoutMs || 10_000, code: 'PROXY_CLEANUP_UNCONFIRMED' });
        local = null;
        const fresh = await createProfileProxyRuntime(profile, { ...options, forceNew: true });
        fresh.cacheFallbackUsed = true;
        return fresh;
      }
    }
    let closePromise;
    return {
      server: local.server, initialUrl, ...metadata,
      recordFailure: (error) => recordFailure(record, error, options, metadata),
      async verifyBrowser(context) {
        // Target.closeTarget can ACK without closing a target when its page
        // simultaneously commits a self-navigation. Only native Chrome needs
        // the blank-page action; automated verification owns the page close.
        automaticVerification = Boolean(context);
        let page;
        let pageClosed = false;
        let pageClosePromise;
        const closePage = async () => {
          if (!page || pageClosed) return;
          pageClosePromise ||= Promise.resolve().then(() => page.close());
          await bounded(() => pageClosePromise, { timeoutMs: options.pageCloseTimeoutMs || 5_000,
            code: 'PROXY_BROWSER_CLEANUP_FAILED' });
          pageClosed = true;
        };
        try {
          if (context) {
            page = await bounded(() => context.newPage(), options);
            if (options.signal?.aborted) throw proxyError('PROXY_ABORTED', 'Proxy operation was cancelled');
            await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs || 20_000 });
          }
          const { ip, language } = await bounded(() => observation, options);
          const check = { status: 'ok', checkedAt: new Date().toISOString(), ip,
            country: null, region: null, city: null, language, verification: 'browser', latencyMs: Date.now() - startedAt };
          await acknowledge(options.sendMessage, record.revision, { ...metadata, lastCheck: check }, options);
          const enriched = await lastCheck(local.server, ip, startedAt, 'browser', { ...options, language });
          await acknowledge(options.sendMessage, record.revision, { ...metadata, lastCheck: enriched }, options);
          settleDecision(true);
          await closePage();
          if (options.signal?.aborted) throw proxyError('PROXY_ABORTED', 'Proxy operation was cancelled');
          authorized = true;
          return enriched;
        } catch (error) {
          settleDecision(false);
          await recordFailure(record, error, options, metadata);
          throw error;
        } finally {
          await closePage().catch(() => {});
        }
      },
      async close() {
        authorized = false;
        settleDecision(false);
        closePromise ||= local.close();
        await bounded(() => closePromise, { timeoutMs: options.closeTimeoutMs || 10_000, code: 'PROXY_CLEANUP_UNCONFIRMED' });
      }
    };
  } catch (error) {
    settleDecision(false);
    if (local) await bounded(() => local.close(), { timeoutMs: options.closeTimeoutMs || 10_000,
      code: 'PROXY_CLEANUP_UNCONFIRMED' }).catch(() => {});
    await recordFailure(record, error, options, metadata);
    throw error;
  }
}
