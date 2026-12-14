import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

const DEFAULT_API_URL = 'http://127.0.0.1:54345';
const DEFAULT_TIMEOUT_MS = 20_000;

function bitError(code, message) {
  return Object.assign(new Error(message), { code });
}

function loopbackUrl(value, { cdp = false } = {}) {
  let url;
  try { url = new URL(value); } catch {}
  const protocols = cdp ? ['ws:', 'wss:'] : ['http:', 'https:'];
  if (!url || !protocols.includes(url.protocol)
      || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash
      || (cdp ? !/^\/devtools\/browser\/[\w-]+$/.test(url.pathname) : url.pathname !== '/')) {
    throw bitError('BITBROWSER_ENDPOINT_INVALID', 'BitBrowser requires a local loopback endpoint');
  }
  // Avoid resolving a configurable name when we already know this endpoint must be local.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

export function normalizeBitBrowserEndpoint(value) {
  const address = typeof value === 'string' ? value.trim() : '';
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?\/?$/iu.test(address)) {
    throw Object.assign(bitError('BITBROWSER_ENDPOINT_INVALID', 'Enter a local HTTP(S) address such as http://127.0.0.1:54345'), { statusCode: 400 });
  }
  try { return loopbackUrl(address).origin; }
  catch (error) { throw Object.assign(error, { statusCode: 400 }); }
}

export function resolveBitBrowserConnection(savedEndpoint) {
  const environmentUrl = process.env.ERIC_TASK_MASTER_BITBROWSER_URL?.trim();
  const endpoint = normalizeBitBrowserEndpoint(savedEndpoint ?? (environmentUrl || DEFAULT_API_URL));
  let keyEndpoint;
  try { keyEndpoint = normalizeBitBrowserEndpoint(environmentUrl || DEFAULT_API_URL); } catch {}
  // A saved/tested address is independent of the operator's environment key.
  // Never forward that key when changing protocol, host or port.
  const apiKey = endpoint === keyEndpoint ? process.env.ERIC_TASK_MASTER_BITBROWSER_KEY || undefined : undefined;
  return { endpoint, source: savedEndpoint == null ? (environmentUrl ? 'environment' : 'default') : 'saved', apiKey };
}

export async function testBitBrowserConnection({ endpoint, apiKey }) {
  const url = new URL('/browser/list', normalizeBitBrowserEndpoint(endpoint));
  const client = url.protocol === 'https:' ? https : http;
  const payload = Buffer.from(JSON.stringify({ page: 0, pageSize: 1 }));
  const signal = AbortSignal.timeout(3000);
  try {
    // A direct local socket never follows redirects or inherits an env proxy.
    const response = await new Promise((resolve, reject) => {
      const request = client.request(url, {
        method: 'POST', agent: false, signal,
        headers: { 'content-type': 'application/json', 'content-length': payload.length,
          ...(apiKey ? { 'x-api-key': apiKey } : {}) }
      }, resolve);
      request.on('error', reject);
      request.end(payload);
    });
    if (!(response.statusCode >= 200 && response.statusCode < 300)) {
      response.destroy();
      throw new Error();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.byteLength;
      if (size > 128 * 1024) throw new Error();
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (body?.success !== true || !Array.isArray(body.data?.list)) throw new Error();
  } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw Object.assign(bitError('BITBROWSER_TEST_TIMEOUT', 'BitBrowser did not respond in time; check that its local API is running'), { statusCode: 504 });
    }
    throw Object.assign(bitError('BITBROWSER_TEST_FAILED', 'Could not verify the BitBrowser Local API; check the address, API access and key'), { statusCode: 502 });
  }
}

async function bounded(run, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(bitError('BITBROWSER_TIMEOUT', 'BitBrowser did not respond in time')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function openProfileEndpoint({ apiUrl, profileId, apiKey, fetchImpl, timeoutMs }) {
  let response;
  let body;
  try {
    response = await fetchImpl(new URL('/browser/open', apiUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) },
      body: JSON.stringify({ id: profileId, queue: true, args: ['--start-minimized',
        '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) body = await response.json();
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw bitError('BITBROWSER_TIMEOUT', 'BitBrowser did not acknowledge this Profile open request in time');
    }
    throw bitError('BITBROWSER_UNAVAILABLE', 'BitBrowser Local API could not be reached');
  }
  if (!response.ok || body?.success !== true) {
    throw bitError('BITBROWSER_OPEN_FAILED', 'BitBrowser rejected the Profile open request; check its local API and login');
  }
  const ws = loopbackUrl(body.data?.ws, { cdp: true });
  const pid = body.data?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw bitError('BITBROWSER_WINDOW_UNVERIFIED', 'BitBrowser did not identify the browser process it opened');
  }
  return { ws, pid };
}

async function windowApi(config, route, body) {
  const { apiUrl, apiKey, fetchImpl, timeoutMs } = config;
  const response = await fetchImpl(new URL(route, apiUrl), {
    method: 'POST', headers: { 'content-type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(Math.min(timeoutMs, route === '/browser/close' ? 1600 : 1100)),
  });
  const result = response.ok ? await response.json() : null;
  if (result?.success !== true) throw bitError('BITBROWSER_WINDOW_UNVERIFIED', 'Could not verify the selected BitBrowser window');
  return result.data;
}

async function windowPid(config) {
  const { profileId } = config;
  const pids = await windowApi(config, '/browser/pids', { ids: [profileId] });
  if (!pids || typeof pids !== 'object' || Array.isArray(pids) || Object.keys(pids).some((key) => key !== profileId)) {
    throw bitError('BITBROWSER_WINDOW_UNVERIFIED', 'BitBrowser did not return a valid process list for the selected Profile');
  }
  if (!Object.hasOwn(pids, profileId)) return null;
  const pid = pids[profileId];
  if (!Number.isSafeInteger(pid) || pid <= 0) throw bitError('BITBROWSER_WINDOW_UNVERIFIED', 'BitBrowser returned an invalid process for the selected Profile');
  return pid;
}

// Read-only fallback for a *previously ready* session whose Worker died.
// An empty PID map is not proof on its own (wrong account / missing binding).
export async function bitWindowInactive({ endpoint, apiKey, profileId, fetchImpl = fetch }) {
  if (typeof profileId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(profileId)) return false;
  try {
    const config = { apiUrl: normalizeBitBrowserEndpoint(endpoint), apiKey, profileId, fetchImpl, timeoutMs: 1100 };
    const detail = await windowApi(config, '/browser/detail', { id: profileId });
    if (detail?.id !== profileId) return false;
    const opened = await windowApi(config, '/browser/opened/ids', {});
    if (!Array.isArray(opened) || !opened.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) ||
        opened.includes(profileId)) return false;
    return await windowPid(config) === null;
  } catch { return false; }
}

async function windowIdentity(config, ws) {
  const version = new URL('/json/version', ws);
  version.protocol = ws.protocol === 'wss:' ? 'https:' : 'http:';
  try {
    const reply = await config.fetchImpl(version, { redirect: 'error', signal: AbortSignal.timeout(Math.min(config.timeoutMs, 1500)) });
    if (!reply.ok) return 'unknown';
    const current = loopbackUrl((await reply.json())?.webSocketDebuggerUrl, { cdp: true });
    return current.href === ws.href ? 'same' : 'different';
  } catch (error) {
    return error?.cause?.code === 'ECONNREFUSED' || error?.code === 'ECONNREFUSED' ? 'gone' : 'unknown';
  }
}

async function closeWindow(config, { ws, pid }) {
  try {
    const current = await windowPid(config);
    const identity = await windowIdentity(config, ws);
    if (current === null && ['gone', 'different'].includes(identity)) return true;
    if (current !== pid || identity !== 'same') return false;
    // BitBrowser accepts only an ID, so check ownership immediately before
    // the one close request. Never re-open, force-kill or blindly repeat it.
    await windowApi(config, '/browser/close', { id: config.profileId }).catch(() => {});
    const deadline = Date.now() + Math.min(config.timeoutMs, 2400);
    do {
      const active = await windowPid(config);
      if (active !== null && active !== pid) return false;
      if (active === null && ['gone', 'different'].includes(await windowIdentity(config, ws))) return true;
      if (Date.now() < deadline) await delay(50);
    } while (Date.now() < deadline);
  } catch { /* Never infer clean shutdown from an unavailable vendor API. */ }
  return false;
}

async function openLocalTransport(endpoint, WebSocketImpl, timeoutMs) {
  // Playwright's URL overload follows WebSocket redirects. The runtime's
  // standard WebSocket handshake rejects them, including loopback-to-remote.
  const socket = new WebSocketImpl(endpoint.href);
  const transport = {
    send(message) { socket.send(JSON.stringify(message)); },
    close() {
      try { socket.close(); } catch {}
    },
  };
  socket.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { transport.close(); return; }
    transport.onmessage?.(message);
  });
  socket.addEventListener('close', () => transport.onclose?.());
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    const unavailable = () => reject(bitError('BITBROWSER_CDP_FAILED', 'Could not open the local BitBrowser connection'));
    socket.addEventListener('error', unavailable, { once: true });
    socket.addEventListener('close', unavailable, { once: true });
  });
  try {
    await bounded(() => ready, timeoutMs);
  } catch (error) {
    transport.close();
    throw error;
  }
  return transport;
}

/**
 * Trusted operations runtime only. A BitBrowser window must be closed before
 * admission. The Agent sees only task-owned tabs and never controls the Profile.
 */
export async function openBitBrowserTask(playwright, {
  profileId,
  baseUrl = DEFAULT_API_URL,
  apiKey,
  artifactsDir,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const id = typeof profileId === 'string' ? profileId.replace(/^bit:/, '') : '';
  let connection;
  let ownedWindow;
  let openAttempted = false;
  try {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw bitError('BITBROWSER_PROFILE_REQUIRED', 'An exact BitBrowser Profile ID is required');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      throw bitError('BITBROWSER_TIMEOUT_INVALID', 'BitBrowser timeout must be between 1 and 120000 ms');
    }
    if (typeof playwright?.chromium?.connectOverCDP !== 'function') {
      throw bitError('BITBROWSER_CDP_UNAVAILABLE', 'The bundled Playwright CDP client is unavailable');
    }
    if (typeof WebSocketImpl !== 'function') {
      throw bitError('BITBROWSER_CDP_UNAVAILABLE', 'BitBrowser requires a Node.js runtime with built-in WebSocket support');
    }
    connection = { apiUrl: loopbackUrl(baseUrl), profileId: id, apiKey, fetchImpl, timeoutMs };
    if (await windowPid(connection) !== null) {
      throw bitError('BITBROWSER_WINDOW_BUSY', 'Close the selected Profile in BitBrowser before starting a task');
    }
    const openedIds = await windowApi(connection, '/browser/opened/ids', {});
    if (!Array.isArray(openedIds) || !openedIds.every((value) => typeof value === 'string')) {
      throw bitError('BITBROWSER_WINDOW_UNVERIFIED', 'BitBrowser did not return a verified list of opened windows');
    }
    if (openedIds.includes(id)) throw bitError('BITBROWSER_WINDOW_BUSY', 'Close the selected Profile in BitBrowser before starting a task');
    openAttempted = true;
    ownedWindow = await openProfileEndpoint(connection);
  } catch (error) {
    const sanitized = error?.code?.startsWith('BITBROWSER_') ? error : bitError('BITBROWSER_WINDOW_UNVERIFIED', 'Could not verify the selected BitBrowser window');
    // A timed-out or malformed open can still create a window; do not guess.
    throw Object.assign(sanitized, { bitBrowserTabCleanupConfirmed: !openAttempted });
  }
  let browser;
  let transport;
  try {
    if (await windowPid(connection) !== ownedWindow.pid || await windowIdentity(connection, ownedWindow.ws) !== 'same') {
      throw bitError('BITBROWSER_WINDOW_UNVERIFIED', 'The opened BitBrowser window could not be verified');
    }
    transport = await openLocalTransport(ownedWindow.ws, WebSocketImpl, timeoutMs);
    browser = await playwright.chromium.connectOverCDP(transport, {
      timeout: timeoutMs, noDefaults: true, ...(artifactsDir && { artifactsDir })
    });
  } catch (error) {
    transport?.close();
    const windowClosed = await closeWindow(connection, ownedWindow);
    // Playwright diagnostics can contain the live CDP endpoint. Do not forward them.
    throw Object.assign(error?.code === 'BITBROWSER_WINDOW_UNVERIFIED' ? error : bitError('BITBROWSER_CDP_FAILED', 'Could not connect to the selected BitBrowser Profile'),
      { bitBrowserTabCleanupConfirmed: windowClosed });
  }

  const tabs = new Map();
  const openingMarkers = new Set();
  const opening = new Set();
  const events = new EventEmitter();
  browser.once?.('disconnected', () => events.emit('disconnected'));
  let cdp;
  let borrowed;
  let startupPages;
  let closing;
  let releaseIssue;
  let unconfirmedCreate = false;

  async function listPages() {
    const reply = await bounded(() => cdp.send('Target.getTargets'), Math.min(timeoutMs, 1500));
    if (!Array.isArray(reply?.targetInfos)) throw bitError('BITBROWSER_TAB_UNAVAILABLE', 'Could not verify the current BitBrowser tabs');
    return reply.targetInfos.filter((info) => info.type === 'page' && typeof info.targetId === 'string');
  }

  function collectOwnedPages(pages) {
    // Also clean target trees opened by our tabs without giving the Agent
    // control of those popups. Startup tabs are never treated as task tabs.
    let changed;
    do {
      changed = false;
      for (const { targetId, openerId, url } of pages) {
        if (!startupPages.has(targetId) && !tabs.has(targetId) && (tabs.has(openerId) || openingMarkers.has(url))) {
          tabs.set(targetId, null);
          changed = true;
        }
      }
    } while (changed);
    return pages.some(({ targetId }) => !startupPages.has(targetId) && !tabs.has(targetId));
  }

  async function closeOwnedTab(targetId, page) {
    if (!browser.isConnected()) return false;
    if (page?.isClosed()) return true;
    try {
      const result = await bounded(() => cdp.send('Target.closeTarget', { targetId }), Math.min(timeoutMs, 850));
      return result?.success === true;
    } catch {
      return false;
    }
  }

  function close() {
    closing ??= (async () => {
      await bounded(() => Promise.allSettled([...opening]), Math.min(timeoutMs, 500)).catch(() => {});
      let foreign = false;
      if (startupPages && browser.isConnected()) {
        try {
          foreign = collectOwnedPages(await listPages());
          if (foreign) releaseIssue = 'another tab appeared after startup';
        } catch { foreign = browser.isConnected(); releaseIssue = 'tab inventory unavailable'; }
      }
      const closed = await Promise.all([...tabs].map(([targetId, page]) => closeOwnedTab(targetId, page)));
      // A user or extension can open another tab while our targets are
      // closing. Never take a successful closeTarget ACK as proof of ownership
      // of this new tab. Keep the window when the second inventory is unclear.
      if (!foreign && startupPages && browser.isConnected()) {
        try {
          const remaining = await listPages();
          foreign = remaining.some(({ targetId }) => !startupPages.has(targetId) && !tabs.has(targetId));
          if (foreign) releaseIssue = 'another tab appeared during cleanup';
          if (foreign && remaining.some(({ targetId }) => tabs.has(targetId))) closed.push(false);
        } catch { foreign = browser.isConnected(); }
      }
      const windowClosed = !foreign && await closeWindow(connection, ownedWindow);
      // A verified gone window cannot retain a live task tab. On failure only
      // detach the client; never use Playwright / CDP to close the window.
      transport.close();
      return { windowClosed, tabClosed: windowClosed || !unconfirmedCreate && closed.every(Boolean) };
    })();
    return closing;
  }

  function newPage() {
    if (closing || !browser.isConnected()) {
      throw bitError('BITBROWSER_DISCONNECTED', 'The task is no longer connected to BitBrowser');
    }
    const run = (async () => {
      // Correlate our exact new target with its Playwright Page without adopting
      // another existing tab or recording an external URL.
      const marker = `about:blank#eric-task-${randomUUID()}`;
      openingMarkers.add(marker);
      const deadline = Date.now() + timeoutMs;
      let targetId;
      try {
        ({ targetId } = await bounded(() => cdp.send('Target.createTarget', { url: marker, background: true }), timeoutMs));
        if (!targetId) throw bitError('BITBROWSER_TAB_UNAVAILABLE', 'BitBrowser did not identify the task tab');
        tabs.set(targetId, null);
        while (browser.isConnected() && !closing && Date.now() < deadline) {
          const page = borrowed.pages().find((candidate) => !candidate.isClosed() && candidate.url() === marker);
          if (page) {
            tabs.set(targetId, page);
            // Keep the unique marker only for attach. The Agent's first authorized
            // navigation starts on an exact, empty about:blank document.
            await bounded(() => page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: timeoutMs }), timeoutMs);
            if (page.url() !== 'about:blank') throw bitError('BITBROWSER_TAB_UNAVAILABLE', 'The owned task tab did not confirm a blank startup page');
            // A hidden Chromium target may never deliver a frame to Playwright's
            // actionability checks. Keep focus local to this owned renderer.
            const focus = await bounded(() => borrowed.newCDPSession(page), timeoutMs);
            await bounded(() => focus.send('Emulation.setFocusEmulationEnabled', { enabled: true }), timeoutMs);
            events.emit('page', page);
            return page;
          }
          await delay(Math.min(25, Math.max(0, deadline - Date.now())));
        }
        throw bitError('BITBROWSER_TAB_UNAVAILABLE', 'The new BitBrowser task tab could not be attached');
      } catch {
        if (!targetId) unconfirmedCreate = true;
        else if (!closing && await closeOwnedTab(targetId, null)) tabs.delete(targetId);
        throw bitError('BITBROWSER_TAB_UNAVAILABLE', 'The new BitBrowser task tab could not be attached');
      } finally {
        if (targetId) openingMarkers.delete(marker);
      }
    })();
    opening.add(run);
    void run.finally(() => opening.delete(run)).catch(() => {});
    return run;
  }

  try {
    borrowed = browser.contexts()[0];
    if (!borrowed) throw bitError('BITBROWSER_CONTEXT_UNAVAILABLE', 'No browser context was returned for this BitBrowser Profile');
    cdp = await bounded(() => browser.newBrowserCDPSession(), timeoutMs);
    // Take the startup inventory only once. When a just-launched browser
    // has no page yet, wait for the initial surface before creating our tab.
    // Never enlarge that set after startup, even for extension welcome tabs.
    let initial = await listPages();
    const until = Date.now() + Math.min(900, timeoutMs);
    while (!initial.length && Date.now() < until) {
      await delay(70);
      initial = await listPages();
    }
    startupPages = new Set(initial.map(({ targetId }) => targetId));
    const page = await newPage();
    const context = Object.assign(events, {
      engineVersion: browser.version?.(),
      isConnected: () => browser.isConnected(),
      pages: () => [...tabs.values()].filter((tab) => tab && browser.isConnected() && !tab.isClosed()),
      newPage,
      async adoptApprovedPopup(candidate, opener) {
        if (closing || !browser.isConnected() || candidate.isClosed() ||
            ![...tabs.values()].includes(opener) || !borrowed.pages().includes(candidate) ||
            await candidate.opener() !== opener) {
          throw bitError('BITBROWSER_POPUP_NOT_OWNED', 'The popup is not associated with the Agent-owned opener');
        }
        const session = await borrowed.newCDPSession(candidate);
        try {
          const { targetInfo } = await session.send('Target.getTargetInfo');
          if (targetInfo?.type !== 'page' || typeof targetInfo.targetId !== 'string' || candidate.isClosed() || closing ||
              (tabs.has(targetInfo.targetId) && tabs.get(targetInfo.targetId) !== candidate)) {
            throw bitError('BITBROWSER_POPUP_NOT_OWNED', 'Could not confirm the exact popup target');
          }
          tabs.set(targetInfo.targetId, candidate);
          events.emit('page', candidate);
        } finally { await session.detach().catch(() => {}); }
      },
      async close() {
        const result = await close();
        if (!result.windowClosed) {
          throw bitError('BITBROWSER_RELEASE_UNCONFIRMED', 'Could not confirm that the task-owned BitBrowser window closed' +
            (releaseIssue ? ': ' + releaseIssue : ''));
        }
      },
    });
    return { page, context, close };
  } catch (error) {
    const release = await close();
    throw Object.assign(bitError(error?.code?.startsWith('BITBROWSER_') ? error.code : 'BITBROWSER_CDP_FAILED',
      error?.code?.startsWith('BITBROWSER_') ? error.message : 'Could not attach the BitBrowser task tab'),
      { release, bitBrowserTabCleanupConfirmed: release.windowClosed });
  }
}
