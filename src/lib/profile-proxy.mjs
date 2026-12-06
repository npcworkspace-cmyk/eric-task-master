import { isIP } from 'node:net';
import { JsonStore } from './json-store.mjs';

const DEFAULT_TTL_MINUTES = 1440;
const MAX_RESPONSE_BYTES = 64 * 1024;
const EXTRACT_TIMEOUT_MS = 10_000;
const MAX_USED_IPS = 50_000;
const PROTOCOLS = new Set(['http', 'https', 'socks5']);
const PROVIDERS = new Set(['generic', 'kookeey', 'proxy-seller', 'youproxy', 'abcproxy']);
const IP_FAMILIES = new Set(['auto', 'ipv4', 'ipv6']);
const GEO_SOURCES = new Set(['ipwho', 'ip2location']);
const MESSAGES = Object.freeze({
  PROXY_INVALID_PROFILE_ID: 'Proxy Profile ID is invalid',
  PROXY_INVALID_CONFIG: 'Proxy configuration is invalid',
  PROXY_INVALID_SOURCE: 'Proxy source is invalid',
  PROXY_INVALID_PROTOCOL: 'Proxy protocol is invalid',
  PROXY_INVALID_ADDRESS: 'Proxy address is invalid',
  PROXY_INVALID_EXTRACT_URL: 'Proxy extraction URL must be an HTTP or HTTPS URL',
  PROXY_INVALID_POLICY: 'Proxy refresh policy is invalid',
  PROXY_INVALID_TTL: 'Proxy lifetime must be 1-43200 whole minutes',
  PROXY_INVALID_PROVIDER: 'Proxy provider name is invalid',
  PROXY_INVALID_IP_FAMILY: 'Proxy IP family is invalid',
  PROXY_INVALID_GEO_SOURCE: 'Proxy geography source is invalid',
  PROXY_INVALID_CACHE: 'Proxy cache is invalid',
  PROXY_INVALID_CHECK: 'Proxy check result is invalid',
  PROXY_STORE_INVALID: 'Private proxy state is invalid',
  PROXY_STORE_FAILED: 'Private proxy state could not be accessed',
  PROXY_ABORTED: 'Proxy extraction was cancelled',
  PROXY_EXTRACT_TIMEOUT: 'Proxy extraction exceeded 10 seconds',
  PROXY_EXTRACT_FAILED: 'Proxy extraction request failed',
  PROXY_EXTRACT_HTTP: 'Proxy extraction returned an unsuccessful HTTP status',
  PROXY_EXTRACT_REDIRECT: 'Proxy extraction redirects are not allowed',
  PROXY_EXTRACT_TOO_LARGE: 'Proxy extraction response exceeded 64 KiB',
  PROXY_EXTRACT_INVALID_RESPONSE: 'Proxy extraction did not return a valid endpoint',
  PROXY_EXTRACT_BUSINESS_ERROR: 'Proxy supplier reported an unsuccessful extraction',
  PROXY_EXPIRED: 'Proxy supplier returned an expired endpoint',
  PROXY_CACHE_EXPIRED: 'The previously checked proxy has expired',
  PROXY_CACHE_REQUIRED: 'An unexpired cached proxy is required to refresh network information',
  PROXY_CHECK_FAILED: 'Proxy verification failed',
  PROXY_IP_IN_USE: 'This proxy exit is already assigned to another Profile',
  PROXY_IP_UNVERIFIED: 'The proxy exit could not be verified',
  PROXY_IP_ALREADY_USED: 'This extracted exit IP has already been used in this Task Master state directory',
  PROXY_HISTORY_FULL: 'Proxy exit history reached its 50000-address limit',
  PROXY_IP_FAMILY_MISMATCH: 'The observed exit IP does not match the requested IP family',
  PROXY_DUPLICATE_EXHAUSTED: 'Proxy extraction retry limit was reached without finding an unused exit IP',
  PROXY_IP_RETRY_EXHAUSTED: 'Proxy extraction retry limit was reached without finding an unused exit IP',
  PROXY_CHECK_INVALID: 'Proxy verification returned an invalid result',
  PROXY_STATE_CHANGED: 'Proxy configuration changed during verification',
  PROXY_TEST_TIMEOUT: 'Proxy verification timed out',
  PROXY_MANAGER_TIMEOUT: 'The Manager did not confirm the proxy state in time',
  PROXY_RESPONSE_INVALID: 'The proxy check service returned an invalid result',
  PROXY_CONNECT_FAILED: 'The proxy connection failed',
  PROXY_CONNECT_TIMEOUT: 'The proxy connection timed out',
  PROXY_ADAPTER_FAILED: 'The local proxy adapter could not start',
  PROXY_BROWSER_CHECK_FAILED: 'Chrome could not verify the proxy exit IP',
  PROXY_BROWSER_CLOSE_FAILED: 'The browser verification page could not be closed safely',
  PROXY_BROWSER_CLEANUP_FAILED: 'The browser verification page could not be closed safely',
  PROXY_CLEANUP_UNCONFIRMED: 'Proxy browser cleanup could not be confirmed',
  PROXY_EXIT_CHANGED: 'The browser exit IP changed during startup verification',
  PROXY_REJECTED: 'The Manager rejected the proxy update',
  PROXY_STATE_FAILED: 'Proxy state could not be confirmed',
  PROXY_INVALID: 'The proxy endpoint is invalid',
  PROXY_EXIT_CONFLICT: 'This proxy exit is already assigned to another Profile'
});

class ProfileProxyError extends Error {
  constructor(code, statusCode = 400) {
    super(MESSAGES[code]);
    this.name = 'ProfileProxyError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function fail(code, statusCode) {
  throw new ProfileProxyError(code, statusCode);
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function profileKey(value) {
  if (typeof value !== 'string' || !value || value.length > 128 ||
      /[\s\u0000-\u001f\u007f/\\]/u.test(value) ||
      ['__proto__', 'constructor', 'prototype'].includes(value)) {
    fail('PROXY_INVALID_PROFILE_ID');
  }
  return value;
}

function protocol(value) {
  if (!PROTOCOLS.has(value)) fail('PROXY_INVALID_PROTOCOL');
  return value;
}

function credential(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('PROXY_INVALID_ADDRESS');
  }
  return value;
}

function endpointFromParts(host, port, scheme, username = '', password = '') {
  if (typeof host !== 'string' || !host || /[\s/@?#]/u.test(host)) fail('PROXY_INVALID_ADDRESS');
  const numericPort = Number(port);
  if (!/^\d{1,5}$/u.test(String(port)) || !Number.isInteger(numericPort) ||
      numericPort < 1 || numericPort > 65535) fail('PROXY_INVALID_ADDRESS');
  let bareHost = host;
  if (host.startsWith('[') && host.endsWith(']')) bareHost = host.slice(1, -1);
  if (bareHost.includes(':') && isIP(bareHost) !== 6) fail('PROXY_INVALID_ADDRESS');
  if (/^[\d.]+$/u.test(bareHost) && isIP(bareHost) !== 4) fail('PROXY_INVALID_ADDRESS');
  const formattedHost = isIP(bareHost) === 6 ? `[${bareHost}]` : bareHost;
  let parsed;
  try { parsed = new URL(`${protocol(scheme)}://${formattedHost}:${numericPort}`); }
  catch { fail('PROXY_INVALID_ADDRESS'); }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash ||
      !['', '/'].includes(parsed.pathname)) fail('PROXY_INVALID_ADDRESS');
  username = credential(username);
  password = credential(password);
  if (password && !username) fail('PROXY_INVALID_ADDRESS');
  // URL.port removes the default HTTP/HTTPS port; preserve it explicitly.
  return {
    server: `${scheme}://${parsed.hostname}:${numericPort}`,
    ...(username ? { username } : {}),
    ...(password ? { password } : {})
  };
}

function parseEndpoint(value, fallbackProtocol = 'http') {
  if (typeof value !== 'string' || !value.trim() || /[\r\n\u0000]/u.test(value)) {
    fail('PROXY_INVALID_ADDRESS');
  }
  const address = value.trim();
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(address)) {
    let parsed;
    try { parsed = new URL(address); }
    catch { fail('PROXY_INVALID_ADDRESS'); }
    const scheme = parsed.protocol.slice(0, -1);
    if (!PROTOCOLS.has(scheme) || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname)) {
      fail('PROXY_INVALID_ADDRESS');
    }
    const portMatch = /^(?:[^@]*@)?(?:\[[^\]]+\]|[^:]+):(\d{1,5})$/u.exec(
      address.slice(address.indexOf('://') + 3).replace(/\/$/u, '')
    );
    if (!portMatch) fail('PROXY_INVALID_ADDRESS');
    let username;
    let password;
    try {
      username = decodeURIComponent(parsed.username);
      password = decodeURIComponent(parsed.password);
    } catch { fail('PROXY_INVALID_ADDRESS'); }
    return endpointFromParts(parsed.hostname, portMatch[1], scheme, username, password);
  }
  const match = /^(\[[^\]]+\]|[^:\s]+):(\d{1,5})(?::([^:]*):([^:]*))?$/u.exec(address);
  if (!match) fail('PROXY_INVALID_ADDRESS');
  return endpointFromParts(match[1], match[2], fallbackProtocol, match[3] ?? '', match[4] ?? '');
}

function normalizeEndpoint(value, fallbackProtocol) {
  if (!object(value)) fail('PROXY_INVALID_ADDRESS');
  const parsed = parseEndpoint(value.server, fallbackProtocol);
  const username = value.username ?? parsed.username ?? '';
  const password = value.password ?? parsed.password ?? '';
  return endpointFromParts(new URL(parsed.server).hostname,
    parsed.server.slice(parsed.server.lastIndexOf(':') + 1),
    new URL(parsed.server).protocol.slice(0, -1), username, password);
}

function extractionUrl(value) {
  if (typeof value !== 'string') fail('PROXY_INVALID_EXTRACT_URL');
  let parsed;
  try { parsed = new URL(value.trim()); }
  catch { fail('PROXY_INVALID_EXTRACT_URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname ||
      parsed.username || parsed.password || parsed.hash) fail('PROXY_INVALID_EXTRACT_URL');
  return parsed.href;
}

function staticEndpoint(previous, patch, scheme, sameSource) {
  const hasHost = Object.hasOwn(patch, 'host');
  const hasPort = Object.hasOwn(patch, 'port');
  const hasAddress = Object.hasOwn(patch, 'address');
  if (hasAddress && (hasHost || hasPort)) fail('PROXY_INVALID_CONFIG');
  if (hasHost !== hasPort) fail('PROXY_INVALID_ADDRESS');
  if (patch.clearCredentials !== undefined && typeof patch.clearCredentials !== 'boolean') fail('PROXY_INVALID_CONFIG');
  for (const field of ['username', 'password']) {
    if (patch[field] !== undefined) credential(patch[field]);
  }
  if (patch.clearCredentials && (patch.username || patch.password)) fail('PROXY_INVALID_CONFIG');
  const address = typeof patch.address === 'string' && !patch.address.trim() ? undefined : patch.address;
  const endpoint = hasHost
    ? endpointFromParts(patch.host, patch.port, scheme)
    : address === undefined && sameSource && previous.server
      ? normalizeEndpoint({ ...previous, server: previous.server.replace(/^[^:]+:/u, `${scheme}:`) }, scheme)
      : parseEndpoint(address, scheme);
  if (patch.clearCredentials && address !== undefined && (endpoint.username || endpoint.password)) {
    fail('PROXY_INVALID_CONFIG');
  }
  // Old address inputs remain complete replacements. Split fields retain the
  // stored secret when omitted, without ever returning it to the editor.
  const savedCredentials = address === undefined && sameSource ? previous : endpoint;
  return normalizeEndpoint({ ...endpoint,
    username: patch.clearCredentials ? '' : patch.username ?? savedCredentials.username ?? '',
    password: patch.clearCredentials ? '' : patch.password ?? savedCredentials.password ?? ''
  }, scheme);
}

function normalizeConfig(previous, patch) {
  if (!object(patch)) fail('PROXY_INVALID_CONFIG');
  const source = patch.source ?? previous?.source ?? 'none';
  if (!['none', 'static', 'dynamic'].includes(source)) fail('PROXY_INVALID_SOURCE');
  if (source === 'none') return { source, protocol: 'http', policy: 'sticky', ttlMinutes: DEFAULT_TTL_MINUTES,
    provider: 'generic', checkDuplicate: false, ipFamily: 'auto', geoSource: 'ipwho' };
  const sameSource = previous?.source === source;
  const scheme = protocol(patch.protocol ?? (sameSource ? previous.protocol : 'http'));
  const policy = patch.policy ?? (sameSource ? previous.policy : 'sticky');
  if (!['open', 'sticky', 'until-invalid'].includes(policy)) fail('PROXY_INVALID_POLICY');
  const ttlMinutes = patch.ttlMinutes ?? (sameSource ? previous.ttlMinutes : DEFAULT_TTL_MINUTES);
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 43200) fail('PROXY_INVALID_TTL');
  const config = { source, protocol: scheme, policy, ttlMinutes };
  for (const [field, allowed, fallback, code] of [
    ['provider', PROVIDERS, 'generic', 'PROXY_INVALID_PROVIDER'],
    ['ipFamily', IP_FAMILIES, 'auto', 'PROXY_INVALID_IP_FAMILY'],
    ['geoSource', GEO_SOURCES, 'ipwho', 'PROXY_INVALID_GEO_SOURCE']
  ]) {
    const value = patch[field] === undefined ? (sameSource ? previous[field] ?? fallback : fallback) : patch[field];
    if (!allowed.has(value)) fail(code);
    config[field] = value;
  }
  const checkDuplicate = patch.checkDuplicate === undefined
    ? (sameSource ? previous.checkDuplicate ?? false : false) : patch.checkDuplicate;
  if (typeof checkDuplicate !== 'boolean') fail('PROXY_INVALID_CONFIG');
  config.checkDuplicate = checkDuplicate;
  if (source === 'static') {
    const endpoint = staticEndpoint(previous, patch, scheme, sameSource);
    config.protocol = new URL(endpoint.server).protocol.slice(0, -1);
    Object.assign(config, endpoint);
  } else {
    const value = typeof patch.extractUrl === 'string' && !patch.extractUrl.trim() ? undefined : patch.extractUrl;
    config.extractUrl = extractionUrl(value === undefined && sameSource ? previous.extractUrl : value);
  }
  return config;
}

function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function normalizeCache(value, scheme) {
  if (value === null) return null;
  if (!object(value)) fail('PROXY_INVALID_CACHE');
  try {
    const endpoint = normalizeEndpoint(value.endpoint, scheme);
    const acquiredAt = timestamp(value.acquiredAt);
    const expiresAt = value.expiresAt === null ? null : timestamp(value.expiresAt);
    if (!acquiredAt || (value.expiresAt !== null && !expiresAt) ||
        (expiresAt !== null && Date.parse(expiresAt) <= Date.parse(acquiredAt))) fail('PROXY_INVALID_CACHE');
    if (value.accepted !== undefined && typeof value.accepted !== 'boolean') fail('PROXY_INVALID_CACHE');
    return { endpoint, acquiredAt, expiresAt, accepted: value.accepted === true };
  } catch { fail('PROXY_INVALID_CACHE'); }
}

function normalizeCheck(value, revision, now) {
  if (value === null) return null;
  if (!object(value) || !['unknown', 'ok', 'error', 'stale'].includes(value.status)) fail('PROXY_INVALID_CHECK');
  const checkedAt = value.checkedAt == null ? new Date(now()).toISOString() : timestamp(value.checkedAt);
  if (!checkedAt) fail('PROXY_INVALID_CHECK');
  const check = { status: value.status, checkedAt, revision };
  if (typeof value.ip === 'string' && isIP(value.ip)) check.ip = value.ip;
  for (const field of ['country', 'region', 'city']) {
    if (typeof value[field] === 'string' && value[field].length <= 160 &&
        !/[\u0000-\u001f\u007f]/u.test(value[field])) check[field] = value[field];
  }
  if (typeof value.countryCode === 'string' && /^[a-z]{2}$/iu.test(value.countryCode)) {
    check.countryCode = value.countryCode.toUpperCase();
  }
  if (typeof value.timeZone === 'string' && value.timeZone.length <= 128 &&
      /^[a-z\d_+./-]+$/iu.test(value.timeZone)) {
    try {
      check.timeZone = new Intl.DateTimeFormat('en-US', { timeZone: value.timeZone }).resolvedOptions().timeZone;
    } catch { /* An unrecognized timezone stays unknown. */ }
  }
  for (const [field, limit] of [['latitude', 90], ['longitude', 180]]) {
    if (Number.isFinite(value[field]) && Math.abs(value[field]) <= limit) check[field] = value[field];
  }
  for (const [field, limit] of [['postalCode', 40], ['language', 80]]) {
    if (typeof value[field] === 'string' && value[field].length > 0 && value[field].length <= limit &&
        !/[\u0000-\u001f\u007f]/u.test(value[field])) check[field] = value[field];
  }
  if (typeof value.timeZoneOffset === 'string' && /^[+-](?:[01]\d|2[0-3]):[0-5]\d$/u.test(value.timeZoneOffset)) {
    check.timeZoneOffset = value.timeZoneOffset;
  }
  if (typeof value.isProxy === 'boolean') check.isProxy = value.isProxy;
  if (['proxy', 'browser'].includes(value.verification)) check.verification = value.verification;
  if (Number.isFinite(value.latencyMs) && value.latencyMs >= 0) check.latencyMs = value.latencyMs;
  if (value.status === 'error' || value.status === 'stale') {
    check.code = Object.hasOwn(MESSAGES, value.code) ? value.code
      : value.status === 'stale' ? 'PROXY_CACHE_EXPIRED' : 'PROXY_CHECK_FAILED';
    check.message = MESSAGES[check.code];
  }
  return check;
}

function storedRecord(value, now) {
  if (!object(value) || !Number.isSafeInteger(value.revision) || value.revision < 1 || !object(value.config)) {
    fail('PROXY_STORE_INVALID', 500);
  }
  try {
    const config = normalizeConfig(value.config, {});
    return {
      revision: value.revision,
      config,
      cache: value.cache == null ? null : normalizeCache(value.cache, config.protocol),
      lastCheck: value.lastCheck == null ? null : normalizeCheck(value.lastCheck, value.lastCheck.revision ?? value.revision, now)
    };
  } catch { fail('PROXY_STORE_INVALID', 500); }
}

function canonicalIp(value) {
  if (typeof value !== 'string' || !isIP(value)) fail('PROXY_CHECK_INVALID', 409);
  if (isIP(value) === 4) return value;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/iu.exec(canonical);
  if (!mapped) return canonical;
  const first = parseInt(mapped[1], 16); const second = parseInt(mapped[2], 16);
  return [first >> 8, first & 255, second >> 8, second & 255].join('.');
}

function sameCache(first, second) {
  return Boolean(first && second && first.acquiredAt === second.acquiredAt &&
    JSON.stringify(first.endpoint) === JSON.stringify(second.endpoint));
}

function cacheForCheck(current, next, scheme) {
  const cache = normalizeCache(next, scheme);
  if (cache) cache.accepted = Boolean(current?.accepted && sameCache(current, cache));
  return cache;
}

export function validateProxyCandidate(record, value) {
  if (!record?.config || !['static', 'dynamic'].includes(record.config.source)) fail('PROXY_INVALID_CACHE');
  const cache = normalizeCache(value, record.config.protocol);
  if (!cache || (record.config.source === 'dynamic' && !cache.expiresAt)) fail('PROXY_INVALID_CACHE');
  if (record.config.source === 'static') {
    let configured;
    try { configured = normalizeEndpoint(record.config, record.config.protocol); }
    catch { fail('PROXY_INVALID_CACHE'); }
    if (JSON.stringify(configured) !== JSON.stringify(cache.endpoint)) fail('PROXY_INVALID_CACHE');
  }
  let current;
  try { current = record.cache == null ? null : normalizeCache(record.cache, record.config.protocol); }
  catch { /* An invalid old cache cannot authorize reuse. */ }
  const reuseAccepted = Boolean(current?.accepted && sameCache(current, cache));
  cache.accepted = reuseAccepted;
  return { cache, reuseAccepted };
}

function applyResult(current, revision, { cache, lastCheck }, now) {
  if (cache !== undefined) {
    if (lastCheck === undefined && !sameCache(current.cache, cache)) current.lastCheck = null;
    current.cache = cache;
  }
  if (lastCheck !== undefined) current.lastCheck = normalizeCheck(lastCheck, revision, now);
}

function validateHistory(value) {
  if (!object(value) || Object.keys(value).length > MAX_USED_IPS) fail('PROXY_STORE_INVALID', 500);
  for (const [ip, seenAt] of Object.entries(value)) {
    try {
      if (canonicalIp(ip) !== ip || !timestamp(seenAt)) fail('PROXY_STORE_INVALID', 500);
    } catch { fail('PROXY_STORE_INVALID', 500); }
  }
}

export class ProfileProxyStore {
  #store;
  #now;
  #tail = Promise.resolve();
  #initPromise;

  constructor({ filePath, now = Date.now } = {}) {
    if (!filePath || typeof now !== 'function') throw new TypeError('filePath and a now function are required');
    this.#store = new JsonStore(filePath, { version: 2, profiles: {}, usedIps: {} });
    this.#now = now;
  }

  async #safe(operation) {
    try { return await operation(); }
    catch (error) {
      if (error instanceof ProfileProxyError || error?.code === 'STATE_STORE_EXTERNALLY_MODIFIED') throw error;
      fail('PROXY_STORE_FAILED', 500);
    }
  }

  #mutate(operation) {
    const result = this.#tail.then(() => this.#safe(operation), () => this.#safe(operation));
    this.#tail = result.catch(() => {});
    return result;
  }

  async init() {
    this.#initPromise ??= this.#safe(async () => {
      await this.#store.init();
      const data = await this.#store.read();
      if (![1, 2].includes(data.version) || !object(data.profiles)) fail('PROXY_STORE_INVALID', 500);
      for (const [id, value] of Object.entries(data.profiles)) {
        profileKey(id);
        storedRecord(value, this.#now);
      }
      if (data.version === 2) validateHistory(data.usedIps);
      else {
        const usedIps = {};
        for (const [id, value] of Object.entries(data.profiles)) {
          const record = storedRecord(value, this.#now);
          const check = record.lastCheck;
          const browserChecked = check?.status === 'ok' && check.verification === 'browser' &&
            check.revision === record.revision && Boolean(check.ip);
          if (record.cache) record.cache.accepted = Boolean(browserChecked &&
            Date.parse(check.checkedAt) >= Date.parse(record.cache.acquiredAt));
          if (browserChecked) {
            const ip = canonicalIp(check.ip);
            if (!Object.hasOwn(usedIps, ip) || Date.parse(check.checkedAt) < Date.parse(usedIps[ip])) usedIps[ip] = check.checkedAt;
          }
          data.profiles[id] = record;
        }
        if (Object.keys(usedIps).length > MAX_USED_IPS) fail('PROXY_HISTORY_FULL', 409);
        data.version = 2;
        data.usedIps = usedIps;
        await this.#store.replace(data);
      }
    });
    return this.#initPromise;
  }

  async get(profileId) {
    const id = profileKey(profileId);
    await this.init();
    return this.#safe(async () => {
      const data = await this.#store.read();
      return Object.hasOwn(data.profiles, id) ? storedRecord(data.profiles[id], this.#now) : null;
    });
  }

  async configure(profileId, patch) {
    const id = profileKey(profileId);
    await this.init();
    let result;
    await this.#mutate(() => this.#store.update((data) => {
      const previous = Object.hasOwn(data.profiles, id) ? storedRecord(data.profiles[id], this.#now) : null;
      const revision = (previous?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) fail('PROXY_INVALID_CONFIG');
      result = { revision, config: normalizeConfig(previous?.config, patch), cache: null, lastCheck: null };
      data.profiles[id] = result;
    }));
    return structuredClone(result);
  }

  async record(profileId, revision, { cache, lastCheck } = {}) {
    const id = profileKey(profileId);
    await this.init();
    return this.#mutate(async () => {
      const snapshot = await this.#store.read();
      const found = Object.hasOwn(snapshot.profiles, id) ? snapshot.profiles[id] : null;
      if (!found || found.revision !== revision) return false;
      if (cache === undefined && lastCheck === undefined) return true;
      await this.#store.update((data) => {
        const current = data.profiles[id];
        applyResult(current, revision, {
          ...(cache !== undefined ? { cache: cacheForCheck(current.cache, cache, current.config.protocol) } : {}),
          ...(lastCheck !== undefined ? { lastCheck } : {})
        }, this.#now);
      });
      return true;
    });
  }

  async confirmCheck(profileId, revision, { cache, lastCheck, checkHistory = false, markUsed = false } = {}) {
    const id = profileKey(profileId);
    await this.init();
    return this.#mutate(async () => {
      const snapshot = await this.#store.read();
      const found = Object.hasOwn(snapshot.profiles, id) ? snapshot.profiles[id] : null;
      if (!found || found.revision !== revision) return false;
      if (typeof checkHistory !== 'boolean' || typeof markUsed !== 'boolean') fail('PROXY_CHECK_INVALID', 409);
      const check = normalizeCheck(lastCheck, revision, this.#now);
      if (check?.status !== 'ok' || !check.ip || (markUsed && check.verification !== 'browser')) fail('PROXY_CHECK_INVALID', 409);
      const ip = canonicalIp(check.ip);
      if ((found.config.ipFamily === 'ipv4' && isIP(ip) !== 4) ||
          (found.config.ipFamily === 'ipv6' && isIP(ip) !== 6)) fail('PROXY_IP_FAMILY_MISMATCH', 409);
      const candidate = validateProxyCandidate(found, cache === undefined ? found.cache : cache);
      const nextCache = candidate.cache;
      if ((checkHistory || !candidate.reuseAccepted) && found.config.checkDuplicate && Object.hasOwn(snapshot.usedIps, ip)) {
        fail('PROXY_IP_ALREADY_USED', 409);
      }
      if (markUsed && !Object.hasOwn(snapshot.usedIps, ip) && Object.keys(snapshot.usedIps).length >= MAX_USED_IPS) fail('PROXY_HISTORY_FULL', 409);
      if (markUsed) nextCache.accepted = true;
      await this.#store.update((data) => {
        applyResult(data.profiles[id], revision, { cache: nextCache, lastCheck: check }, this.#now);
        if (markUsed && !Object.hasOwn(data.usedIps, ip)) data.usedIps[ip] = check.checkedAt;
      });
      return true;
    });
  }

  async lookupIp(ip) {
    const canonical = canonicalIp(ip);
    await this.init();
    return this.#safe(async () => {
      const data = await this.#store.read();
      return Object.hasOwn(data.usedIps, canonical) ? timestamp(data.usedIps[canonical]) : null;
    });
  }

  async remove(profileId) {
    const id = profileKey(profileId);
    await this.init();
    let removed = false;
    await this.#mutate(() => this.#store.update((data) => {
      removed = Object.hasOwn(data.profiles, id);
      delete data.profiles[id];
    }));
    return removed;
  }

  async assertUnchanged() {
    await this.init();
    return this.#safe(() => this.#store.assertUnchanged());
  }

  fence() {
    this.#store.fence();
  }
}

export function publicProxy(record) {
  const config = record?.config ?? { source: 'none', protocol: 'http', policy: 'sticky', ttlMinutes: DEFAULT_TTL_MINUTES };
  const endpoint = config.source === 'static' ? config : record?.cache?.endpoint;
  let server = null;
  let host = null;
  let port = null;
  if (endpoint?.server) {
    try {
      const parsed = parseEndpoint(endpoint.server, config.protocol);
      server = parsed.server.slice(parsed.server.indexOf('://') + 3);
      host = new URL(parsed.server).hostname.replace(/^\[|\]$/gu, '');
      port = Number(parsed.server.slice(parsed.server.lastIndexOf(':') + 1));
    } catch { /* An invalid endpoint is never reflected into the public view. */ }
  }
  let lastCheck = record?.lastCheck
    ? normalizeCheck(record.lastCheck, record.lastCheck.revision ?? record.revision, Date.now)
    : { status: 'unknown', checkedAt: null };
  const validUntil = config.source === 'dynamic' ? timestamp(record?.cache?.expiresAt) : null;
  if (lastCheck.status === 'ok' && (lastCheck.revision !== record?.revision ||
      (config.source === 'dynamic' && (!validUntil || Date.parse(validUntil) <= Date.now())))) {
    lastCheck = { ...lastCheck, status: 'stale', code: 'PROXY_CACHE_EXPIRED', message: MESSAGES.PROXY_CACHE_EXPIRED };
  }
  delete lastCheck.revision;
  return {
    enabled: config.source !== 'none',
    source: config.source,
    protocol: config.protocol,
    provider: config.provider ?? 'generic',
    checkDuplicate: config.checkDuplicate ?? false,
    ipFamily: config.ipFamily ?? 'auto',
    geoSource: config.geoSource ?? 'ipwho',
    server,
    host,
    port,
    policy: config.policy,
    ttlMinutes: config.ttlMinutes,
    hasCredentials: Boolean(endpoint?.username || endpoint?.password),
    hasExtractUrl: Boolean(config.extractUrl),
    validUntil,
    lastCheck
  };
}

function businessError(value) {
  if (!object(value)) return false;
  if (value.success === false || value.ok === false ||
      (value.error !== undefined && value.error !== null && value.error !== false && value.error !== '' && value.error !== 0)) return true;
  if (typeof value.status === 'string' && /^(?:error|failed|failure|fail)$/iu.test(value.status)) return true;
  if ((typeof value.status === 'number' || (typeof value.status === 'string' && /^\d+$/u.test(value.status))) &&
      ![0, 200, '0', '200'].includes(value.status)) return true;
  if (value.code !== undefined && ![0, 200, '0', '200', 'OK', 'ok', 'SUCCESS', 'success'].includes(value.code)) return true;
  return false;
}

function supplierExpiry(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value))) {
    const numeric = Number(value);
    const milliseconds = numeric < 1e12 ? numeric * 1000 : numeric;
    return Number.isFinite(milliseconds) && Number.isFinite(new Date(milliseconds).getTime()) ? milliseconds : null;
  }
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
}

function parseSupplier(value, scheme, inheritedExpiry = null, depth = 0) {
  if (depth > 8) fail('PROXY_EXTRACT_INVALID_RESPONSE', 502);
  if (Array.isArray(value)) return parseSupplier(value[0], scheme, inheritedExpiry, depth + 1);
  if (typeof value === 'string') return { endpoint: parseEndpoint(value, scheme), expiresAt: inheritedExpiry };
  if (!object(value)) fail('PROXY_EXTRACT_INVALID_RESPONSE', 502);
  if (businessError(value)) fail('PROXY_EXTRACT_BUSINESS_ERROR', 502);
  const ownExpiry = supplierExpiry(value.expiresAt);
  const expiresAt = ownExpiry === null ? inheritedExpiry
    : inheritedExpiry === null ? ownExpiry : Math.min(ownExpiry, inheritedExpiry);
  for (const key of ['data', 'list', 'array']) {
    if (value[key] !== undefined) return parseSupplier(value[key], scheme, expiresAt, depth + 1);
  }
  const host = value.ip ?? value.host ?? value.server;
  if (typeof host !== 'string') fail('PROXY_EXTRACT_INVALID_RESPONSE', 502);
  const parsed = value.port !== undefined && !host.includes('://') && !/\]:\d+$/u.test(host) &&
      (isIP(host) || /^\[[^\]]+\]$/u.test(host) || !host.includes(':'))
    ? endpointFromParts(host, value.port, scheme)
    : parseEndpoint(host, scheme);
  return {
    endpoint: normalizeEndpoint({ ...parsed,
      username: value.username ?? value.user ?? parsed.username,
      password: value.password ?? value.pass ?? parsed.password }, scheme),
    expiresAt
  };
}

async function responseText(response, signal) {
  const declaredLength = Number(response.headers?.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) fail('PROXY_EXTRACT_TOO_LARGE', 502);
  if (!response.body?.getReader) fail('PROXY_EXTRACT_INVALID_RESPONSE', 502);
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) fail('PROXY_EXTRACT_TOO_LARGE', 502);
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

export async function resolveProxy(record, { signal, forceNew = false, preferCached = false, fetchImpl = fetch, now = Date.now } = {}) {
  const config = record?.config;
  if (!config || config.source === 'none') return { endpoint: null, cache: null, freshExtract: false, checkHistory: false };
  if (typeof now !== 'function' || typeof fetchImpl !== 'function') fail('PROXY_INVALID_CONFIG');
  const currentTime = now();
  if (config.source === 'static') {
    const endpoint = normalizeEndpoint(config, config.protocol);
    let cache = { endpoint, acquiredAt: new Date(currentTime).toISOString(), expiresAt: null, accepted: false };
    try {
      const saved = normalizeCache(record.cache, config.protocol);
      if (saved?.accepted && JSON.stringify(saved.endpoint) === JSON.stringify(endpoint)) cache = saved;
    } catch { /* An absent or invalid fixed cache needs browser confirmation. */ }
    return { endpoint, cache, freshExtract: false, checkHistory: cache.accepted !== true };
  }
  if (config.source !== 'dynamic') fail('PROXY_INVALID_SOURCE');
  const normalized = normalizeConfig(null, config);
  if (!forceNew && (['sticky', 'until-invalid'].includes(normalized.policy) || preferCached) && record.cache) {
    let cache;
    try { cache = normalizeCache(record.cache, normalized.protocol); } catch { /* Invalid caches require extraction. */ }
    if (cache?.expiresAt && Date.parse(cache.acquiredAt) <= currentTime && Date.parse(cache.expiresAt) > currentTime) {
      return { endpoint: structuredClone(cache.endpoint), cache, freshExtract: false, checkHistory: cache.accepted !== true };
    }
  }
  if (signal?.aborted) fail('PROXY_ABORTED', 499);
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, EXTRACT_TIMEOUT_MS);
  let rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(new ProfileProxyError(timedOut ? 'PROXY_EXTRACT_TIMEOUT' : 'PROXY_ABORTED', timedOut ? 504 : 499));
  controller.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await Promise.race([aborted, (async () => {
      const response = await fetchImpl(normalized.extractUrl, { method: 'GET', redirect: 'error', signal: controller.signal });
      if (response.redirected || (response.status >= 300 && response.status < 400)) fail('PROXY_EXTRACT_REDIRECT', 502);
      if (!response.ok) fail('PROXY_EXTRACT_HTTP', 502);
      const text = (await responseText(response, controller.signal)).trim();
      if (!text) fail('PROXY_EXTRACT_INVALID_RESPONSE', 502);
      let supplied;
      try {
        const bracketedHost = /^\[([^\]]+)\]:/u.exec(text);
        const ipv6Text = bracketedHost && isIP(bracketedHost[1]) === 6;
        if ((!ipv6Text && /^[{[]/u.test(text)) || /json/iu.test(response.headers?.get('content-type') ?? '')) {
          let value;
          try { value = JSON.parse(text); } catch { fail('PROXY_EXTRACT_INVALID_RESPONSE', 502); }
          supplied = parseSupplier(value, normalized.protocol);
        } else supplied = { endpoint: parseEndpoint(text, normalized.protocol), expiresAt: null };
      } catch (error) {
        if (error instanceof ProfileProxyError && ['PROXY_EXTRACT_BUSINESS_ERROR', 'PROXY_EXTRACT_INVALID_RESPONSE'].includes(error.code)) throw error;
        fail('PROXY_EXTRACT_INVALID_RESPONSE', 502);
      }
      const acquiredAt = now();
      const expiresAt = Math.min(acquiredAt + normalized.ttlMinutes * 60_000, supplied.expiresAt ?? Infinity);
      if (expiresAt <= acquiredAt) fail('PROXY_EXPIRED', 502);
      return {
        endpoint: supplied.endpoint,
        cache: { endpoint: supplied.endpoint, acquiredAt: new Date(acquiredAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(), accepted: false },
        freshExtract: true,
        checkHistory: true
      };
    })()]);
    return result;
  } catch (error) {
    if (error instanceof ProfileProxyError) throw error;
    if (controller.signal.aborted) fail(timedOut ? 'PROXY_EXTRACT_TIMEOUT' : 'PROXY_ABORTED', timedOut ? 504 : 499);
    fail('PROXY_EXTRACT_FAILED', 502);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', onAbort);
  }
}
