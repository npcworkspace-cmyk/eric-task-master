import { redactSensitiveText } from '../lib/redaction.mjs';

const armed = new WeakSet();
const types = new Set(['popup', 'response', 'download']);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

function evidenceError(code, message) {
  return Object.assign(new Error(message), { code });
}

function webUrl(raw, { fragment = false } = {}) {
  if (typeof raw !== 'string' || raw.length > 3000) return null;
  try {
    const url = new URL(raw);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && (fragment || !url.hash)) return url;
  } catch {}
  return null;
}

function evidenceUrl(url) {
  return redactSensitiveText(url.origin + url.pathname).slice(0, 1000);
}

function exactOrigins(values) {
  return new Set((Array.isArray(values) ? values : []).filter((value) => webUrl(value)?.origin === value));
}

/**
 * Pre-arm passive receipts on a single selected Page. Keep the optional
 * Playwright handles in trusted runtime code; only serialize .evidence.
 * A matching event is browser evidence, not proof of a unique business effect.
 */
export function armAgentActionEvidence(page, spec, { signal, timeoutMs = 5000, origins, frame } = {}) {
  if (signal?.aborted) throw evidenceError('ACTION_EVIDENCE_ABORTED', 'Action evidence was cancelled');
  const kind = spec?.type;
  if (!types.has(kind) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000 ||
      Object.keys(spec).some((key) => !['type', 'url', 'method', 'status', 'allowRedirects'].includes(key))) {
    throw evidenceError('INVALID_ACTION_EVIDENCE', 'Specify one bounded popup, response or download observation');
  }
  const target = webUrl(spec.url, { fragment: kind === 'popup' });
  if (!target) throw evidenceError('INVALID_ACTION_EVIDENCE', 'An exact HTTP(S) evidence URL is required');
  const { method, status, allowRedirects } = spec;
  if (kind === 'response') {
    if (typeof method !== 'string' || !/^[A-Z]{1,16}$/.test(method) ||
        !Number.isInteger(status) || status < 100 || status > 599 || redirectStatuses.has(status) ||
        (allowRedirects !== undefined && typeof allowRedirects !== 'boolean')) {
      throw evidenceError('INVALID_ACTION_EVIDENCE', 'A response needs an exact method and a terminal HTTP status');
    }
  } else if (['method', 'status', 'allowRedirects'].some((key) => Object.hasOwn(spec, key))) {
    throw evidenceError('INVALID_ACTION_EVIDENCE', 'Method, status and redirect rules apply only to response evidence');
  }
  if (!page?.mainFrame || page.isClosed()) throw evidenceError('ACTION_EVIDENCE_PAGE_CLOSED', 'The selected page is closed');
  const main = page.mainFrame();
  const source = frame || main;
  if (source.page() !== page || source.isDetached()) {
    throw evidenceError('ACTION_EVIDENCE_FRAME_DENIED', 'The source frame must belong to the selected page');
  }
  const supported = exactOrigins(origins === undefined ? [webUrl(page.url(), { fragment: true })?.origin] : origins);
  if (!supported.has(target.origin)) {
    throw evidenceError('ACTION_EVIDENCE_ORIGIN_DENIED', 'The expected evidence origin is not explicitly authorized');
  }
  const bootstrap = kind === 'response' && source === main && page.url() === 'about:blank';
  function frameAllowed(initialNavigation = false) {
    for (let item = source; item; item = item.parentFrame()) {
      if (item.isDetached()) return false;
      const raw = item.url();
      if (raw === 'about:blank' && item === main && bootstrap && initialNavigation) continue;
      if (!supported.has(webUrl(raw, { fragment: true })?.origin)) return false;
    }
    return true;
  }
  if (!frameAllowed(bootstrap)) {
    throw evidenceError('ACTION_EVIDENCE_FRAME_DENIED', 'The source frame and its ancestors need exact origin authorization');
  }
  if (armed.has(page)) throw evidenceError('ACTION_EVIDENCE_BUSY', 'Another evidence watcher already owns this page');
  armed.add(page);

  const listeners = [];
  const popupCleanups = new Set();
  const requests = new WeakMap();
  let timer;
  let settled = false;
  let version = 0;
  const {promise, resolve, reject} = Promise.withResolvers();
  // An immediate action failure can occur before the caller starts awaiting.
  void promise.catch(() => {});
  const on = (name, callback) => {
    page.on(name, callback);
    listeners.push([name, callback]);
  };

  function settle(value, error) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    for (const [name, callback] of listeners.splice(0)) page.off(name, callback);
    for (const clean of popupCleanups) clean();
    signal?.removeEventListener('abort', abort);
    armed.delete(page);
    if (error) reject(error);
    else resolve(value);
  }
  const abort = () => settle(null, evidenceError('ACTION_EVIDENCE_ABORTED', 'Action evidence was cancelled'));
  const close = () => settle(null, evidenceError('ACTION_EVIDENCE_PAGE_CLOSED', 'The selected page closed before evidence arrived'));
  const navigation = (changed) => {
    if (changed === source || changed === main) {
      version += 1;
      // Old about:blank children can no longer prove anything about this
      // document. Release their listeners and bounded slots immediately.
      for (const clean of popupCleanups) clean();
    }
  };
  const sourceDetached = (changed) => {
    if (changed === source) settle(null, evidenceError('ACTION_EVIDENCE_FRAME_DENIED', 'The source frame detached before evidence arrived'));
  };
  on('close', close);
  on('crash', close);
  on('framenavigated', navigation);
  on('framedetached', sourceDetached);

  if (kind === 'response') {
    on('request', (request) => {
      try {
        const url = webUrl(request.url());
        const navigates = request.isNavigationRequest();
        if (!url || !supported.has(url.origin) || request.frame() !== source ||
            request.serviceWorker?.() || !frameAllowed(navigates)) return;
        const prior = request.redirectedFrom();
        if (prior) {
          const chain = requests.get(prior);
          if (!allowRedirects || !chain || chain.version !== version || chain.hops >= 8) return;
          requests.set(request, { hops: chain.hops + 1, version, navigates });
        } else if (allowRedirects || url.href === target.href) {
          requests.set(request, { hops: 0, version, navigates });
        }
      } catch {} // Frame-less requests and detached workers are not evidence.
    });
    on('response', (response) => {
      try {
        const request = response.request(), chain = requests.get(request);
        if (!chain || chain.version !== version || request.method() !== method || response.status() !== status ||
            webUrl(response.url())?.href !== target.href || response.fromServiceWorker?.() ||
            !frameAllowed(chain.navigates)) return;
        settle({ evidence: { type: kind, url: evidenceUrl(target), method, status, redirects: chain.hops } });
      } catch {}
    });
  } else if (kind === 'popup') {
    on('popup', (popup) => {
      const openedAt = version;
      void Promise.resolve().then(async () => {
        if (settled || popup === page || popup.isClosed() || await popup.opener() !== page || settled || openedAt !== version) return;
        const check = () => {
          if (settled || openedAt !== version || !frameAllowed() || popup.isClosed()) { detach(); return; }
          const raw = popup.url();
          if (raw === 'about:blank' || raw === '') return; // Wait only for the first committed web URL.
          detach();
          if (webUrl(raw, { fragment: true })?.href === target.href) {
            settle({ evidence: { type: kind, url: evidenceUrl(target) }, popup });
          }
        };
        const changed = (targetFrame) => { if (targetFrame === popup.mainFrame()) check(); };
        const detach = () => {
          popup.off('framenavigated', changed);
          popup.off('close', detach);
          popupCleanups.delete(detach);
        };
        if (popupCleanups.size >= 8) return;
        popupCleanups.add(detach);
        popup.on('framenavigated', changed);
        popup.once('close', detach);
        check();
      }).catch(() => {});
    });
  } else {
    on('download', (download) => {
      try {
        if (version !== 0 || download.page() !== page || !frameAllowed() || webUrl(download.url())?.href !== target.href) return;
        const name = download.suggestedFilename().replace(/^.*[\\/]/, '');
        settle({ evidence: { type: kind, url: evidenceUrl(target), suggestedFilename: redactSensitiveText(name).slice(0, 120) }, download });
      } catch {}
    });
  }

  timer = setTimeout(() => settle(null, evidenceError('ACTION_EVIDENCE_TIMEOUT', 'The expected action evidence was not observed')), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return {
    awaitEvidence: () => signal?.aborted
      ? Promise.reject(evidenceError('ACTION_EVIDENCE_ABORTED', 'Action evidence was cancelled')) : promise,
    dispose: () => settle(null, evidenceError('ACTION_EVIDENCE_DISPOSED', 'Action evidence watcher was released')),
  };
}
