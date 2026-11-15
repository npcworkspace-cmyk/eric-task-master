import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { redactSensitiveText, redactSensitiveValue } from '../lib/redaction.mjs';
import { sameDocument } from '../lib/operations-actions.mjs';
import { createFastCursor } from './fast-cursor.mjs';

export function fastError(code, message, details) {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

export function boundedInteger(value, fallback, maximum, name, minimum = 1) {
  const number = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw fastError('INVALID_COMMAND', `${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return number;
}

export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason || fastError('TASK_STOPPED', 'Stopped')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

// Runs only in the page. No credentials, input values or full HTML are collected.
function pageSnapshot({ key, cursorKey, scope, maxItems, offset, fields, textOffset = 0, maxTextChars = 2000 }) {
  const owned = (node) => Boolean(window[cursorKey]?.ownedHosts.has(node));
  const relevant = (records) => records.some((record) => {
    if (owned(record.target)) return false;
    if (record.type === 'childList') return [...record.addedNodes, ...record.removedNodes].some((node) => !owned(node));
    return true;
  });
  let state = window[key];
  if (!state || state.document !== document) {
    state?.observer?.disconnect();
    state = { document, epoch: `${Date.now()}-${Math.random()}`, revision: 0, ids: new WeakMap(), next: 0 };
    state.observer = new MutationObserver((records) => { if (relevant(records)) state.revision += 1; });
    state.observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    window[key] = state;
  }
  const pending = state.observer.takeRecords();
  if (relevant(pending)) state.revision += 1;
  if (maxItems === 0 && !scope) return { url: location.href, title: document.title, epoch: state.epoch, revision: state.revision, items: [], total: 0, offset };
  const roots = scope ? document.querySelectorAll(scope) : [document.body || document.documentElement];
  if (roots.length !== 1 || !roots[0]) return { unsupported: true, scopeMatches: roots.length };
  const root = roots[0];
  const all = [root, ...root.querySelectorAll('a,button,input,select,textarea,[role],[contenteditable]:not([contenteditable="false"]),iframe,canvas,h1,h2,h3,p,li,[data-fast-context],[data-account-id],[data-resource-id],[data-error]')];
  const visible = all.filter((el) => {
    if (!(el instanceof Element) || owned(el) || el.closest('script,style,[hidden],[aria-hidden="true"]')) return false;
    return el.getClientRects().length > 0;
  });
  const pathFor = (el) => {
    const parts = [];
    while (el && el !== document.documentElement) {
      const tag = el.tagName.toLowerCase();
      const siblings = el.parentElement ? [...el.parentElement.children].filter((item) => item.tagName === el.tagName) : [];
      parts.unshift(`${tag}:nth-of-type(${siblings.indexOf(el) + 1})`);
      el = el.parentElement;
    }
    return `html > ${parts.join(' > ')}`;
  };
  const items = visible.slice(offset, offset + maxItems).map((el) => {
    if (!state.ids.has(el)) state.ids.set(el, `r${++state.next}`);
    const sensitive = el.matches('input[type="password"],input[type="email"],input[autocomplete="one-time-code"],[data-private]') || /password|token|secret|otp|verification.?code/i.test(`${el.name || ''} ${el.id || ''}`);
    const result = { ref: state.ids.get(el), selector: pathFor(el), tag: el.tagName.toLowerCase(), domId: sensitive ? null : el.id || null };
    if (!fields || fields.includes('text')) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('script,style,[hidden],[aria-hidden="true"],[data-private],input[type="password"],input[autocomplete="one-time-code"]').forEach((node) => node.remove());
      const fullText = sensitive ? '[REDACTED]' : (el.getAttribute('aria-label') || clone.textContent || '').trim();
      result.text = fullText.slice(textOffset, textOffset + maxTextChars);
      result.textRange = { start: Math.min(textOffset, fullText.length), end: Math.min(textOffset + maxTextChars, fullText.length), total: fullText.length };
      result.textContinuation = result.textRange.end < fullText.length ? { scope: result.selector, textOffset: result.textRange.end, maxItems: 1 } : null;
    }
    if (!fields || fields.includes('state')) {
      result.role = el.getAttribute('role');
      result.editable = el.matches('input,textarea,[contenteditable]:not([contenteditable="false"])');
      result.disabled = el.matches(':disabled,[aria-disabled="true"]');
      result.checked = Boolean(el.checked);
    }
    return result;
  });
  return { url: location.href, title: document.title, epoch: state.epoch, revision: state.revision, items, total: visible.length, offset };
}

export function compactObservation(snapshot, { maxChars = 12000, maxItems = 60, offset = 0 } = {}) {
  boundedInteger(maxChars, 12000, 64000, 'maxChars', 512);
  boundedInteger(maxItems, 60, 200, 'maxItems');
  boundedInteger(offset, 0, 100000, 'offset', 0);
  const safe = redactSensitiveValue(snapshot);
  const items = [];
  const envelope = { ...safe, items, omitted: { before: offset, after: Math.max(0, safe.total - offset), textCharacters: 0 }, continuation: null };
  if (JSON.stringify(envelope).length > maxChars) throw fastError('CONTEXT_INSUFFICIENT', 'Observation safety envelope exceeds the requested budget');
  for (const original of safe.items.slice(0, maxItems)) {
    const item = { ...original };
    if (typeof item.text === 'string' && !item.textRange) item.textRange = { start: 0, end: item.text.length, total: item.text.length };
    items.push(item);
    const setText = (text) => {
      item.text = text;
      item.textRange = { ...item.textRange, end: item.textRange.start + text.length };
      item.textContinuation = item.textRange.end < item.textRange.total ? { scope: item.selector, textOffset: item.textRange.end, maxItems: 1, ...(safe.pageId && safe.pageVersion ? { textPageId: safe.pageId, textPageVersion: safe.pageVersion } : {}) } : null;
    };
    if (typeof item.text === 'string') {
      const originalText = item.text;
      setText('');
      const remaining = maxChars - JSON.stringify(envelope).length - 120;
      if (remaining < 1 && originalText.length) { items.pop(); break; }
      setText(originalText.slice(0, Math.max(0, remaining)));
      // JSON escaping can occupy more than one output character per text character.
      while (item.text.length && JSON.stringify(envelope).length > maxChars - 80) setText(item.text.slice(0, Math.max(0, item.text.length - Math.max(1, Math.ceil(item.text.length / 4)))));
    }
    if (JSON.stringify(envelope).length > maxChars - 80) { items.pop(); break; }
  }
  envelope.omitted.after = Math.max(0, safe.total - offset - items.length);
  if (safe.items.length && !items.length) throw fastError('CONTEXT_INSUFFICIENT', 'Requested observation budget cannot preserve one item and its omission metadata');
  envelope.omitted.textCharacters = items.reduce((sum, item) => sum + (item.textRange ? item.textRange.total - (item.textRange.end - item.textRange.start) : 0), 0);
  envelope.continuation = envelope.omitted.after ? { offset: offset + items.length } : null;
  return envelope;
}

export function observationDelta(previous, current) {
  const old = new Map(previous.items.map((item) => [item.ref, JSON.stringify(item)]));
  const next = new Map(current.items.map((item) => [item.ref, JSON.stringify(item)]));
  return {
    ...current,
    items: current.items.filter((item) => old.get(item.ref) !== JSON.stringify(item)),
    removed: previous.items.filter((item) => !next.has(item.ref)).map((item) => item.ref),
    unchanged: current.items.filter((item) => old.get(item.ref) === JSON.stringify(item)).length,
    delta: true
  };
}

export function createFastBrowser({ page: initialPage, context, signal, outputDir, showCursor = false, onEvent = async () => {} }) {
  const key = `__etm_${randomUUID().replaceAll('-', '')}`;
  const ids = new WeakMap();
  const refs = new Map();
  const baselines = new Map();
  const attached = new Map();
  const unsafePages = new WeakMap();
  const intentionallyClosed = new WeakSet();
  const cursor = createFastCursor({ enabled: showCursor });
  let page = initialPage;
  let epoch = 0;
  let disposed = false;
  const id = (value) => { if (!ids.has(value)) ids.set(value, `page_${randomUUID().slice(0, 12)}`); return ids.get(value); };
  const emit = (type, summary) => { void Promise.resolve(onEvent({ type, summary, priority: 'high', dedupeKey: `${type}:${id(page)}:${epoch}` })).catch(() => {}); };
  const attach = (value) => {
    if (attached.has(value)) return;
    const navigation = (frame) => { if (frame === value.mainFrame?.()) { epoch += 1; refs.clear(); void cursor.navigation(value); } };
    const dialog = (dialogValue) => { unsafePages.set(value, { code: 'UNEXPECTED_DIALOG', token: randomUUID() }); epoch += 1; refs.clear(); emit('page.dialog', redactSensitiveText(dialogValue.message()).slice(0, 250)); void dialogValue.dismiss().catch(() => {}); };
    const close = () => { epoch += 1; if (!intentionallyClosed.has(value)) emit('browser.disconnected', 'Selected page closed'); };
    value.on?.('framenavigated', navigation); value.on?.('dialog', dialog); value.on?.('close', close);
    attached.set(value, { navigation, dialog, close });
  };
  attach(page);
  void cursor.select(page);
  const active = () => {
    if (signal?.aborted) throw signal.reason || fastError('TASK_STOPPED', 'Stopped');
    if (disposed || page.isClosed?.()) throw fastError('BROWSER_DISCONNECTED', 'Browser page unavailable');
  };
  const meta = async () => {
    active();
    try {
      const value = await page.evaluate(pageSnapshot, { key, cursorKey: cursor.key, scope: null, maxItems: 0, offset: 0 });
      return { pageId: id(page), pageVersion: `${epoch}:${value.epoch}:${value.revision}`, url: value.url, title: value.title };
    } catch (error) {
      throw fastError('OBSERVATION_UNAVAILABLE', 'Page structure is unavailable; wait for navigation or inspect the current page', { cause: error.code || 'PAGE_EVALUATION_FAILED', message: redactSensitiveText(error.message || '').slice(0, 1000) });
    }
  };
  const locator = async (target, { timeoutMs = 0 } = {}) => {
    active();
    if (!target || typeof target !== 'object') throw fastError('INVALID_TARGET', 'A structured target is required');
    let value;
    if (target.ref) {
      const ref = refs.get(target.ref);
      const current = await meta();
      if (!ref || !sameDocument(ref.pageVersion, current.pageVersion) || ref.pageId !== current.pageId) throw fastError('STALE_OBSERVATION', 'Target document changed; observe the page again');
      value = page.locator(ref.selector);
      if (await value.count() === 1 && !await value.evaluate((element, data) => window[data.key]?.ids.get(element) === data.ref, { key, ref: target.ref })) {
        throw fastError('STALE_OBSERVATION', 'Target element changed');
      }
    } else if (target.selector && typeof target.selector === 'string' && target.selector.length <= 2000) value = page.locator(target.selector);
    else if (target.role && typeof target.name === 'string') value = page.getByRole(target.role, { name: target.name, exact: true });
    else if (typeof target.text === 'string') value = page.getByText(target.text, { exact: true });
    else throw fastError('INVALID_TARGET', 'Use selector, exact role/name, exact text or a fresh reference');
    let count = await value.count();
    if (!count && timeoutMs > 0) { await value.waitFor({ state: 'attached', timeout: timeoutMs }).catch(() => {}); count = await value.count(); }
    if (count !== 1) throw fastError(count ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND', `Target matched ${count} elements`, { target: redactSensitiveValue(target), matches: count });
    return value;
  };
  const condition = async (value) => {
    active();
    if (!value || typeof value !== 'object') throw fastError('INVALID_CONDITION', 'Condition must be an object');
    if (value.url !== undefined) return page.url() === value.url;
    if (value.urlPrefix !== undefined) return page.url().startsWith(value.urlPrefix);
    let target;
    try { target = await locator(value.target || { selector: value.selector }); }
    catch (error) { if (error.code === 'TARGET_NOT_FOUND') return value.state === 'absent'; throw error; }
    if (value.state === 'absent') return false;
    if (value.state === 'actionable') return await target.isVisible() && await target.isEnabled();
    if (value.state === 'hidden') return !await target.isVisible();
    if (value.attribute) return await target.getAttribute(value.attribute) === String(value.equals);
    if (value.value !== undefined) {
      const editable = await target.evaluate((element) => element.isContentEditable);
      return (editable ? await target.innerText() : await target.inputValue()) === String(value.value);
    }
    if (value.text !== undefined) return (await target.innerText()).trim() === String(value.text);
    if (value.includes !== undefined) return (await target.innerText()).includes(String(value.includes));
    return await target.isVisible();
  };
  return {
    meta, locator, condition,
    get page() { return page; },
    get unsafe() { return unsafePages.get(page)?.code || null; },
    get unsafeToken() { return unsafePages.get(page)?.token || null; },
    clearUnsafe(token) { const value = unsafePages.get(page); if (value?.code !== 'UNEXPECTED_DIALOG' || token && value.token !== token) return false; unsafePages.delete(page); return true; },
    setCursorEnabled: (value) => cursor.setEnabled(value),
    pauseCursor: (value) => cursor.setPaused(value),
    get cursorState() { return { enabled: cursor.enabled, paused: cursor.paused, position: cursor.position }; },
    withoutCursor: (capture) => cursor.without(page, capture),
    async positionCursor(target, { click = false } = {}) { return cursor.point(page, await locator(target), { click }); },
    invalidate() { epoch += 1; refs.clear(); baselines.clear(); },
    async observe(options = {}) {
      active();
      const maxItems = boundedInteger(options.maxItems, 60, 200, 'maxItems');
      const offset = boundedInteger(options.offset, 0, 100000, 'offset', 0);
      const textOffset = boundedInteger(options.textOffset, 0, 10000000, 'textOffset', 0);
      const maxTextChars = boundedInteger(options.maxTextChars, 2000, 8000, 'maxTextChars');
      let snapshot;
      try { snapshot = await page.evaluate(pageSnapshot, { key, cursorKey: cursor.key, scope: options.scope || null, maxItems, offset, fields: options.fields, textOffset, maxTextChars }); }
      catch { throw fastError('OBSERVATION_UNAVAILABLE', 'Structure unavailable; use a scoped screenshot'); }
      if (snapshot.unsupported) throw fastError('CONTEXT_INSUFFICIENT', `Observation scope matched ${snapshot.scopeMatches} elements`);
      const version = `${epoch}:${snapshot.epoch}:${snapshot.revision}`;
      if (options.textPageId && options.textPageId !== id(page) || options.textPageVersion && options.textPageVersion !== version) throw fastError('STALE_OBSERVATION', 'Text continuation changed; restart the scoped read before combining context');
      let current = compactObservation({ ...snapshot, epoch: undefined, revision: undefined, pageId: id(page), pageVersion: version }, { ...options, maxItems, offset });
      for (const item of current.items) refs.set(item.ref, { ...item, pageId: id(page), pageVersion: version });
      if (refs.size > 1000) { const recent = [...refs.entries()].slice(-200); refs.clear(); for (const [k, v] of recent) refs.set(k, v); }
      const scopeKey = JSON.stringify([options.scope || null, offset, maxItems, options.fields || null, textOffset, maxTextChars]);
      const previous = baselines.get(options.baselineId);
      const baselineId = `observation_${randomUUID().slice(0, 12)}`;
      const original = current;
      if (options.baselineId && previous?.scopeKey === scopeKey && previous.value.pageId === current.pageId && previous.documentEpoch === snapshot.epoch) current = observationDelta(previous.value, current);
      else if (options.baselineId) current = { ...current, baselineReset: true };
      baselines.set(baselineId, { value: original, scopeKey, documentEpoch: snapshot.epoch });
      while (baselines.size > 16) baselines.delete(baselines.keys().next().value);
      if (showCursor && !cursor.position) await cursor.point(page, null, { anchor: true });
      return { ...current, baselineId, ...(unsafePages.get(page) ? { warning: unsafePages.get(page).code } : {}) };
    },
    async observePages(pageIds, options = {}) {
      active();
      return Promise.all(pageIds.map(async (pageId) => {
        const value = context.pages().find((item) => id(item) === pageId && !item.isClosed());
        if (!value) throw fastError('TARGET_NOT_FOUND', 'Selected observation tab no longer exists', { pageId });
        const snapshot = await value.evaluate(pageSnapshot, { key, cursorKey: cursor.key, scope: options.scope || null, maxItems: boundedInteger(options.maxItems, 30, 200, 'maxItems'), offset: 0, maxTextChars: 1000 });
        if (snapshot.unsupported) throw fastError('CONTEXT_INSUFFICIENT', 'Tab observation scope is not unique', { pageId, matches: snapshot.scopeMatches });
        const result = compactObservation({ ...snapshot, epoch: undefined, revision: undefined, pageId, pageVersion: `${epoch}:${snapshot.epoch}:${snapshot.revision}` }, { maxChars: options.maxChars || 4000, maxItems: options.maxItems || 30 });
        // A reference belongs to the selected page's latest observation. Peer
        // tab reads use their selectors plus pageId; they never move selection.
        return { ...result, referenceMode: 'selectors-with-pageId', items: result.items.map(({ ref, ...item }) => item) };
      }));
    },
    async read(target) {
      const value = await locator(target);
      const text = redactSensitiveText(await value.innerText());
      if (text.length > 8000) throw fastError('CONTEXT_INSUFFICIENT', 'Text exceeds the bounded direct read; use scoped observe with textOffset continuation', { totalCharacters: text.length });
      return text;
    },
    async readIdentifier(target, attribute) {
      const value = await locator(target);
      const result = attribute ? await value.getAttribute(attribute) : (await value.innerText()).trim();
      if (!result || result.length > 256) throw fastError('IDENTITY_UNVERIFIED', 'Object identity is missing or unbounded');
      return result;
    },
    async refresh(url) {
      active();
      if (url) await page.goto(url, { timeout: 10000, waitUntil: 'domcontentloaded' });
      else await page.reload({ timeout: 10000, waitUntil: 'domcontentloaded' });
      epoch += 1; refs.clear(); baselines.clear();
    },
    async identity(config, { timeoutMs = 0 } = {}) {
      if (!config?.account?.selector || !config.resource?.selector) throw fastError('IDENTITY_UNVERIFIED', 'Configure actual page account and resource identity selectors before protected operations');
      const read = async (spec, field) => {
        let value;
        try { value = await locator({ selector: spec.selector }, { timeoutMs }); }
        catch (error) { error.details = { ...error.details, phase: 'identity', field }; throw error; }
        return String(spec.attribute ? await value.getAttribute(spec.attribute) : (await value.innerText()).trim());
      };
      return { accountId: await read(config.account, 'account'), resourceId: config.resource ? await read(config.resource, 'resource') : null };
    },
    async validateAction(action, timeoutMs = 5000) {
      if (['navigate', 'back', 'forward', 'reload', 'new-tab', 'close-tab'].includes(action.type) || ['scroll', 'key', 'type'].includes(action.type) && !action.target || action.target?.x !== undefined) return;
      const value = await locator(action.target, { timeoutMs });
      if (action.type !== 'upload' && !await value.isVisible() || !await value.isEnabled()) throw fastError('TARGET_NOT_ACTIONABLE', 'Target is not visible and enabled');
      if (action.type === 'drag') await locator(action.to, { timeoutMs });
      if (action.type === 'upload' && !(Array.isArray(action.value) ? action.value : [action.value]).every((file) => typeof file === 'string' && path.isAbsolute(file))) throw fastError('INVALID_TARGET', 'Upload requires explicitly authorized absolute file paths');
    },
    async act(action, timeoutMs = 5000) {
      active();
      let result;
      if (action.type === 'navigate') {
        await cursor.navigation(page);
        const url = new URL(action.value);
        if (!['http:', 'https:'].includes(url.protocol)) throw fastError('INVALID_TARGET', 'Navigation requires HTTP(S)');
        await page.goto(url.href, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
      } else if (['back', 'forward', 'reload'].includes(action.type)) {
        await cursor.navigation(page);
        await page[action.type === 'back' ? 'goBack' : action.type === 'forward' ? 'goForward' : 'reload']({ timeout: timeoutMs, waitUntil: 'domcontentloaded' });
      } else if (action.type === 'new-tab') {
        if (action.value && !['http:', 'https:'].includes(new URL(action.value).protocol)) throw fastError('INVALID_TARGET', 'New-tab navigation requires HTTP(S)');
        page = await context.newPage(); attach(page); await cursor.select(page);
        if (action.value) await page.goto(action.value, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
        result = { pageId: id(page), url: page.url() };
      } else if (action.type === 'close-tab') {
        intentionallyClosed.add(page); await page.close();
        page = context.pages().find((value) => !value.isClosed()) || await context.newPage(); attach(page); await cursor.select(page);
        result = { pageId: id(page), url: page.url() };
      } else if ((action.type === 'key' || action.type === 'type') && !action.target) {
        if (action.type === 'key') await page.keyboard.press(String(action.value));
        else await page.keyboard.type(String(action.value));
      } else if (action.type === 'scroll' && !action.target) {
        const delta = action.value || {};
        if (![delta.x || 0, delta.y || 0].every((n) => Number.isFinite(n) && Math.abs(n) <= 10000)) throw fastError('INVALID_TARGET', 'Scroll is bounded to 10000 pixels');
        await cursor.point(page, null, { anchor: true });
        await page.mouse.wheel(delta.x || 0, delta.y || 0);
      } else if (action.target?.x !== undefined) {
        const { x, y } = action.target;
        const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) throw fastError('INVALID_TARGET', 'Coordinates must be inside the current viewport');
        await cursor.point(page, { boundingBox: async () => ({ x, y, width: 1, height: 1 }) }, { click: action.type === 'click' });
        if (action.type === 'click') await page.mouse.click(x, y, { button: action.button || 'left', clickCount: action.clickCount || 1 });
        else if (action.type === 'hover') await page.mouse.move(x, y);
        else throw fastError('INVALID_TARGET', 'Coordinate targets support click and hover; other actions require a DOM target');
      } else {
        let value = await locator(action.target);
        if (action.type !== 'upload' && !await value.isVisible() || !await value.isEnabled()) throw fastError('TARGET_NOT_ACTIONABLE', 'Target is not visible and enabled');
        if (action.type !== 'upload') await value.scrollIntoViewIfNeeded({ timeout: timeoutMs });
        value = await locator(action.target);
        await cursor.point(page, value, { click: action.type === 'click' });
        if (action.type === 'click') await value.click({ timeout: timeoutMs, button: action.button || 'left', clickCount: action.clickCount || 1, modifiers: action.modifiers });
        else if (action.type === 'hover') await value.hover({ timeout: timeoutMs });
        else if (action.type === 'fill') await value.fill(String(action.value), { timeout: timeoutMs });
        else if (action.type === 'type') await value.pressSequentially(String(action.value), { timeout: timeoutMs });
        else if (action.type === 'select') await value.selectOption(action.value, { timeout: timeoutMs });
        else if (action.type === 'key') await value.press(String(action.value), { timeout: timeoutMs });
        else if (action.type === 'drag') await value.dragTo(await locator(action.to, { timeoutMs }), { timeout: timeoutMs });
        else if (action.type === 'upload') { await value.setInputFiles(action.value, { timeout: timeoutMs }); result = { uploadedFiles: Array.isArray(action.value) ? action.value.length : 1 }; }
        else if (action.type === 'download') {
          if (!outputDir) throw fastError('OUTPUT_DIRECTORY_REQUIRED', 'Download requires the task output directory');
          const waiting = page.waitForEvent('download', { timeout: timeoutMs });
          waiting.catch(() => {});
          await value.click({ timeout: timeoutMs });
          const download = await waiting;
          const fileName = `download-${randomUUID()}-${path.basename(download.suggestedFilename()).replace(/[^A-Za-z0-9._-]/gu, '_').slice(-120) || 'file'}`;
          await download.saveAs(path.join(outputDir, fileName));
          if (await download.failure()) throw fastError('DOWNLOAD_FAILED', 'Browser download did not complete');
          result = { evidenceRef: fileName, suggestedFilename: download.suggestedFilename() };
        }
        else if (action.type === 'scroll') await value.scrollIntoViewIfNeeded({ timeout: timeoutMs });
        else throw fastError('INVALID_ACTION', 'Unsupported action type');
      }
      epoch += 1;
      refs.clear();
      return result;
    },
    tabs() { return context.pages().filter((value) => !value.isClosed()).map((value) => ({ pageId: id(value), url: redactSensitiveText(value.url()), selected: value === page })); },
    async inspectTabs() { return Promise.all(context.pages().filter((value) => !value.isClosed()).map(async (value) => ({ pageId: id(value), title: redactSensitiveText(await value.title().catch(() => '')), url: redactSensitiveText(value.url()), selected: value === page }))); },
    metrics() { return { pages: context.pages().filter((value) => !value.isClosed()).length, attachedPages: attached.size, targetReferences: refs.size, observationBaselines: baselines.size, cursor: { enabled: cursor.enabled, paused: cursor.paused, position: cursor.position }, selectedPageListeners: Object.fromEntries(['framenavigated', 'dialog', 'close'].map((event) => [event, page.listenerCount?.(event) ?? null])) }; },
    async selectTab(selection) {
      let pageId = typeof selection === 'string' ? selection : selection?.pageId;
      if (!pageId && selection && ['url', 'title', 'urlIncludes', 'titleIncludes'].some((key) => typeof selection[key] === 'string' && selection[key])) {
        const rows = await Promise.all(context.pages().filter((value) => !value.isClosed()).map(async (value) => ({ pageId: id(value), url: value.url(), title: await value.title().catch(() => '') })));
        const matches = rows.filter((row) => (!selection.url || row.url === selection.url) && (!selection.title || row.title === selection.title) && (!selection.urlIncludes || row.url.includes(selection.urlIncludes)) && (!selection.titleIncludes || row.title.includes(selection.titleIncludes)));
        if (matches.length !== 1) throw fastError(matches.length ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND', 'Tab selection must identify exactly one page', { matches: matches.length });
        pageId = matches[0].pageId;
      }
      const next = context.pages().find((value) => id(value) === pageId && !value.isClosed());
      if (!next) throw fastError('TARGET_NOT_FOUND', 'Selected tab does not exist');
      await cursor.select(next); page = next; attach(page); epoch += 1; refs.clear(); baselines.clear();
      return meta();
    },
    async dispose() {
      disposed = true;
      await cursor.dispose();
      for (const [value, handlers] of attached) {
        value.off?.('framenavigated', handlers.navigation); value.off?.('dialog', handlers.dialog); value.off?.('close', handlers.close);
        if (!value.isClosed?.()) await value.evaluate((storageKey) => { window[storageKey]?.observer?.disconnect(); delete window[storageKey]; }, key).catch(() => {});
      }
      attached.clear(); refs.clear(); baselines.clear();
    }
  };
}
