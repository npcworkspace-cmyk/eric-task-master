import { createHash } from 'node:crypto';
import { redactSensitiveText } from '../lib/redaction.mjs';

const maxJsonBody = 512 * 1024;
const maxStreamBody = 48 * 1024;
const maxPostData = 48 * 1024;
const maxWireBytes = maxJsonBody + 16 * 1024; // including response headers/framing
const maxEntries = 100;
const maxExtraOrigins = 12;
const lifetimeMs = 120_000;
const code = (message) => Object.assign(new Error(message), { code: 'INVALID_NETWORK_OBSERVATION' });
const protectedKey = /token|secret|password|authorization|cookie|credential|session|signature|api.?key|otp/iu;

function matchesPath(pathname, prefix) {
  return pathname === prefix || prefix.endsWith('/') && pathname.startsWith(prefix) ||
    pathname.startsWith(prefix + '/');
}

function parsedUrl(value) {
  try { return new URL(value); } catch { return null; }
}

function pageOrigin(value) {
  const pageUrl = parsedUrl(value);
  return pageUrl && ['http:', 'https:'].includes(pageUrl.protocol) && !pageUrl.username && !pageUrl.password
    ? pageUrl.origin
    : null;
}

function captureOrigins(pageUrl, { siteRoot, extraOrigins = [], allowedOrigins } = {}) {
  if (!Array.isArray(extraOrigins) || extraOrigins.length > maxExtraOrigins) {
    throw code('Extra network origins must be a bounded array of exact origins.');
  }
  if (extraOrigins.length === 0) return new Set([pageUrl.origin]);
  const root = typeof siteRoot === 'string' && siteRoot.toLowerCase();
  const withinRoot = (hostname) => hostname === root || hostname.endsWith('.' + root);
  if (!root || root.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(root) ||
      !withinRoot(pageUrl.hostname) || !Array.isArray(allowedOrigins) || !allowedOrigins.includes(pageUrl.origin)) {
    throw code('Extra network origins require the current origin to be exactly authorized within the selected DNS site root.');
  }
  const origins = new Set([pageUrl.origin]);
  for (const item of extraOrigins) {
    const url = typeof item === 'string' ? parsedUrl(item) : null;
    if (!url || item !== url.origin || url.protocol !== pageUrl.protocol ||
        !withinRoot(url.hostname) || !allowedOrigins.includes(url.origin)) {
      throw code('Each extra network origin must be explicitly authorized within the selected DNS site root and use the page protocol.');
    }
    origins.add(url.origin);
  }
  return origins;
}

export function createAgentNetwork() {
  let active = null;
  async function stop(owner = active) {
    if (!owner || owner !== active || owner.stopped) return;
    owner.stopped = true;
    clearTimeout(owner.timer);
    for (const [emitter, name, handler] of owner.listeners) emitter.off(name, handler);
    owner.listeners.length = 0;
    owner.http.clear();
    owner.sockets.clear();
    await owner.session.detach().catch(() => {});
  }
  function headersValue(headers, name) {
    return Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1];
  }
  function routeId(pathname) {
    return createHash('sha256').update(pathname).digest('hex').slice(0, 12);
  }
  function safeData(value, pick, limit = maxStreamBody) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > limit) return undefined;
    let parsed;
    try { parsed = JSON.parse(value); } catch { return undefined; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    function project(item, depth) {
      if (depth > 6) return null;
      if (typeof item === 'string') return redactSensitiveText(item).slice(0, 1500);
      if (Array.isArray(item)) return item.slice(0, 50).map((child) => project(child, depth + 1));
      if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item)
        .filter(([key]) => !protectedKey.test(key)).slice(0, 50).map(([key, child]) => [key, project(child, depth + 1)]));
      return item;
    }
    const valueOut = project(Object.fromEntries(pick.filter((key) => Object.hasOwn(parsed, key)).map((key) => [key, parsed[key]])), 0);
    return Buffer.byteLength(JSON.stringify(valueOut)) <= 4096 ? valueOut : undefined;
  }
  async function start(page, options = {}) {
    const { prefix, pick = [], graphqlOperation, streams = false, errors = true } = options;
    const currentUrl = page.url();
    const origin = pageOrigin(currentUrl);
    if (!origin || typeof streams !== 'boolean' || typeof errors !== 'boolean' ||
        (prefix !== undefined && (typeof prefix !== 'string' || !/^\/[\w./~-]{1,180}$/u.test(prefix))) ||
        (!prefix && streams) ||
        !Array.isArray(pick) || pick.length > 12 || pick.some((key) => typeof key !== 'string' || !/^[a-zA-Z_]\w{0,63}$/u.test(key) || protectedKey.test(key)) ||
        (pick.length && !prefix) ||
        (graphqlOperation !== undefined && (typeof graphqlOperation !== 'string' || !/^\w{1,100}$/u.test(graphqlOperation)))) {
      throw code('Network data requires an exact same-origin path prefix and bounded, non-sensitive top-level pick keys');
    }
    const origins = captureOrigins(new URL(currentUrl), options);
    await stop();
    const session = await page.context().newCDPSession(page);
    if (pageOrigin(page.url()) !== origin) {
      await session.detach().catch(() => {});
      throw code('The observed page left its authorized origin while starting capture.');
    }
    const capture = { session, page, stopped: false, origin, rows: [], seq: 0, dropped: 0,
      http: new Map(), sockets: new Map(), listeners: [] };
    const listen = (name, handler, emitter = session) => {
      emitter.on(name, handler);
      capture.listeners.push([emitter, name, handler]);
    };
    const add = (row) => {
      if (capture !== active || capture.stopped) return;
      capture.rows.push({ sequence: ++capture.seq, ...row });
      if (capture.rows.length > maxEntries) { capture.rows.shift(); capture.dropped++; }
    };
    const matched = (value, ws = false) => {
      const url = parsedUrl(value);
      if (!url || url.username || url.password ||
          !(ws ? ['ws:', 'wss:'] : ['http:', 'https:']).includes(url.protocol)) return null;
      const effective = ws ? url.origin.replace(/^ws/u, 'http') : url.origin;
      return origins.has(effective) ? url : null;
    };
    const graphqlMatches = (request) => {
      if (graphqlOperation === undefined) return true;
      if (typeof request.postData !== 'string' || Buffer.byteLength(request.postData) > maxPostData) return false;
      try { return JSON.parse(request.postData)?.operationName === graphqlOperation; } catch { return false; }
    };
    listen('Network.requestWillBeSent', ({ requestId, request }) => {
      // A redirect reuses requestId. It must never inherit a prior path's
      // projection, even when we do not track the replacement request.
      capture.http.delete(requestId);
      const url = matched(request.url);
      if (!url || capture.http.size >= 300) return;
      const selected = prefix && matchesPath(url.pathname, prefix);
      if (!selected && !errors) return;
      capture.http.set(requestId, { origin: url.origin, route: routeId(url.pathname), method: request.method,
        interested: Boolean(selected && graphqlMatches(request)), body: false, eventStream: false, encoded: 0, decoded: 0 });
    });
    listen('Network.responseReceived', ({ requestId, response, type }) => {
      const entry = capture.http.get(requestId);
      if (!entry) return;
      if (matched(response.url)?.origin !== entry.origin) { capture.http.delete(requestId); return; }
      if (errors && response.status >= 300 && response.status <= 599) add({ type: 'http-status', route: entry.route, method: entry.method, status: response.status, resourceType: type });
      const lengthHeader = headersValue(response.headers, 'content-length');
      const length = Number(lengthHeader);
      const ok = entry.interested && pick.length && response.status >= 200 && response.status < 300;
      entry.eventStream = ok && /^text\/event-stream(?:;|$)/iu.test(response.mimeType || '');
      entry.body = ok &&
        /(?:^|[+/])json(?:;|$)/iu.test(response.mimeType || '') &&
        (lengthHeader === undefined || (Number.isSafeInteger(length) && length > 0 && length <= maxJsonBody));
    });
    listen('Network.dataReceived', ({ requestId, dataLength, encodedDataLength }) => {
      const entry = capture.http.get(requestId);
      if (!entry?.body) return;
      entry.decoded += Math.max(0, Number(dataLength) || 0);
      entry.encoded += Math.max(0, Number(encodedDataLength) || 0);
      if (entry.decoded > maxJsonBody || entry.encoded > maxWireBytes) entry.body = false;
    });
    listen('Network.loadingFailed', ({ requestId }) => capture.http.delete(requestId));
    listen('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
      const entry = capture.http.get(requestId);
      capture.http.delete(requestId);
      if (!entry?.body || capture.stopped || encodedDataLength > maxWireBytes) return;
      void session.send('Network.getResponseBody', { requestId }).then(({ body, base64Encoded }) => {
        if (base64Encoded) return;
        const data = safeData(body, pick, maxJsonBody);
        if (data) add({ type: 'json', route: entry.route, data });
      }).catch(() => {});
    });
    if (errors) listen('Runtime.consoleAPICalled', ({ type, stackTrace }) => {
      const first = stackTrace?.callFrames?.[0];
      const url = matched(first?.url);
      if (type === 'error' && url) add({ type: 'console-error', route: routeId(url.pathname), line: first.lineNumber });
    });
    if (errors) listen('Runtime.exceptionThrown', ({ exceptionDetails }) => {
      const url = matched(exceptionDetails?.url);
      if (url) add({ type: 'uncaught-exception', route: routeId(url.pathname), line: exceptionDetails.lineNumber });
    });
    if (streams) {
      listen('Network.eventSourceMessageReceived', ({ requestId, data }) => {
        const entry = capture.http.get(requestId);
        const selected = entry?.eventStream && safeData(data, pick);
        if (selected) add({ type: 'sse', route: entry.route, data: selected });
      });
      listen('Network.webSocketCreated', ({ requestId, url: value }) => {
        const url = matched(value, true);
        if (url && matchesPath(url.pathname, prefix) && capture.sockets.size < 40) capture.sockets.set(requestId, routeId(url.pathname));
      });
      listen('Network.webSocketClosed', ({ requestId }) => capture.sockets.delete(requestId));
      listen('Network.webSocketFrameReceived', ({ requestId, response }) => {
        const route = capture.sockets.get(requestId);
        if (route && response?.opcode === 1 && pick.length) {
          const data = safeData(response.payloadData, pick);
          if (data) add({ type: 'websocket', route, data });
        }
      });
    }
    active = capture;
    listen('framenavigated', frame => {
      // Additional response origins never extend control of the observed page.
      if (frame === page.mainFrame() && pageOrigin(frame.url()) !== origin) {
        capture.rows.length = 0;
        void stop(capture);
      }
    }, page);
    listen('close', () => void stop(capture), page);
    try {
      await session.send('Network.enable', { maxTotalBufferSize: maxJsonBody * 4, maxResourceBufferSize: maxJsonBody, maxPostDataSize: graphqlOperation ? maxPostData : 0 });
      if (errors) await session.send('Runtime.enable');
      if (capture.stopped || pageOrigin(page.url()) !== origin) {
        throw code('The observed page left its authorized origin while starting capture.');
      }
    } catch (error) { await stop(capture); throw error; }
    capture.timer = setTimeout(() => void stop(capture), lifetimeMs);
    capture.timer.unref?.();
    return { active: true, next: 0 };
  }
  function read(page, { after = 0 } = {}) {
    if (!Number.isSafeInteger(after) || after < 0) throw code('Network cursor must be a non-negative integer');
    if (!active || active.page !== page || pageOrigin(page.url()) !== active.origin) return { active: false, rows: [], next: after, dropped: 0 };
    const rows = active.rows.filter((entry) => entry.sequence > after).slice(0, 12);
    return { active: !active.stopped, rows, next: rows.at(-1)?.sequence ?? after, dropped: active.dropped };
  }
  return { start, read, stop };
}
