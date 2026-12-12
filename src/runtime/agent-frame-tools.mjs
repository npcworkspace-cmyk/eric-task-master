import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from '../lib/redaction.mjs';

export const AGENT_FRAME_SELECTOR = 'etm_deep';
const registrations = new WeakMap();
const MAX_FRAMES = 40;
const MAX_REFS = 240;
const MAX_NODES = 480;
const SAFE_WIDGETS = new Set(['a', 'button', 'input', 'textarea', 'select', 'option', 'label', 'summary', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'p', 'li', 'td', 'th', 'output']);
const SKIP_ELEMENTS = new Set(['head', 'style', 'script', 'noscript', 'template', 'iframe', 'frame', 'object', 'embed']);

function frameError(code, message) {
  return Object.assign(new Error(message), { code });
}

// This engine executes in Playwright's isolated utility world. The inspected
// page cannot read or overwrite the pinned registry from its own JS world.
export function agentFrameSelectorEngine() {
  function queryAll(root, serialized) {
    let pin;
    try { pin = JSON.parse(serialized); } catch { return []; }
    const doc = root.nodeType === 9 ? root : root.ownerDocument;
    if (root === doc && /^[a-f0-9-]{36}$/.test(pin?.probe || '')) {
      // Identify this client's actual selector world by a one-slot nonce.
      // CDP may see other clients' utility worlds too; their nonce is absent.
      doc.defaultView.__etm_deep_world_probe__ = pin.probe;
      return doc.documentElement ? [doc.documentElement] : [];
    }
    if (!pin || typeof pin.key !== 'string' || typeof pin.ref !== 'string') return [];
    const state = doc?.defaultView?.[pin.key];
    state?.consume(state.observer.takeRecords());
    const node = state?.pins.get(pin.ref)?.node;
    if (!node?.isConnected || node.ownerDocument !== doc || root !== doc || !state.allowed(node)) {
      throw new Error('ETM_STALE_REFERENCE: Original deep target changed, was detached, or is no longer eligible');
    }
    return [node];
  }
  return { query: (root, serialized) => queryAll(root, serialized)[0] ?? null, queryAll };
}

export async function registerAgentFrameSelector(playwright) {
  const selectors = playwright?.selectors;
  if (!selectors?.register) return false;
  let registration = registrations.get(selectors);
  if (!registration) {
    registration = Promise.resolve().then(() => selectors.register(AGENT_FRAME_SELECTOR, agentFrameSelectorEngine, { contentScript: true }));
    registrations.set(selectors, registration);
    registration.catch(() => registrations.delete(selectors));
  }
  await registration;
  return true;
}

// Called only for a CDP-resolved backend node in the exact browser document.
// Static source; all arguments are values, never embedded expressions.
function bindInUtilityWorld(key, ref, maxRefs) {
  const doc = globalThis.document;
  const sensitive = 'input:is([type="password" i],[type="hidden" i],[type="email" i]),[data-private],[data-secret],[autocomplete~="current-password" i],'
    + '[autocomplete~="new-password" i],[autocomplete~="one-time-code" i],[autocomplete~="username" i],[autocomplete~="cc-number" i],[autocomplete~="cc-csc" i]';
  const lineage = (node) => {
    const nodes = [];
    for (let ancestor = node; ancestor && nodes.length < 120; ancestor = ancestor.parentNode || ancestor.host) nodes.push(ancestor);
    return nodes;
  };
  const allowed = (node) => node?.isConnected && node.ownerDocument === doc && node.nodeType === 1 &&
    !lineage(node).some((ancestor) => ancestor.matches?.(sensitive)) && !node.querySelector(sensitive);
  if (!allowed(this)) return null;
  const rect = this.getBoundingClientRect(), style = doc.defaultView.getComputedStyle(this);
  if (!rect.width || !rect.height || style.display === 'none' || ['collapse', 'hidden'].includes(style.visibility)) return null;
  if (!Object.hasOwn(globalThis, key)) {
    const pins = new Map();
    const roots = new WeakSet();
    const consume = (mutations) => {
      for (const m of mutations) for (const node of m.removedNodes) {
        for (const [id, pin] of pins) if (pin.lineage.has(node)) pins.delete(id);
      }
    };
    const observer = new MutationObserver(consume);
    Object.defineProperty(globalThis, key, { value: { pins, roots, observer, consume, allowed }, configurable: true });
  }
  const state = globalThis[key];
  state.consume(state.observer.takeRecords());
  const ancestors = lineage(this);
  for (const root of [doc, ...ancestors.filter((node) => node.nodeType === 11 && node.host)]) {
    if (state.roots.has(root)) continue;
    state.observer.observe(root, { childList: true, subtree: true });
    state.roots.add(root);
  }
  state.pins.set(ref, { node: this, lineage: new Set(ancestors) });
  while (state.pins.size > maxRefs) state.pins.delete(state.pins.keys().next().value);
  const tag = this.localName;
  const role = this.getAttribute('role') || ({ button: 'button', a: 'link', h1: 'heading', h2: 'heading', h3: 'heading',
    h4: 'heading', h5: 'heading', h6: 'heading', select: 'combobox', textarea: 'textbox' })[tag] ||
    (tag === 'input' ? ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button' })[this.type] || 'textbox' : null);
  // Never carry form values, raw HTML, attributes or network/credential data
  // into a scene. Text comes from surfaced controls/visible semantic items.
  const text = typeof this.innerText === 'string' && !['input', 'textarea', 'select'].includes(tag) ? this.innerText.trim().slice(0, 1000) : '';
  return { tag, role, name: (this.getAttribute('aria-label') || text).slice(0, 240), text };
}

const BIND_NODE = bindInUtilityWorld.toString().replace(/^function bindInUtilityWorld/, 'function');
const urlInfo = (raw) => {
  try {
    const url = new URL(raw);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {}
  return null;
};
const cdpFrames = (tree) => tree ? [tree.frame, ...(tree.childFrames || []).flatMap(cdpFrames)] : [];
const attrs = (node) => {
  const result = Object.create(null);
  for (let i = 0; i < (node.attributes?.length || 0); i += 2) result[node.attributes[i]] = node.attributes[i + 1];
  return result;
};
const isPrivate = (node, at) => 'data-private' in at || 'data-secret' in at ||
  (node.localName === 'input' && /^(password|hidden|email)$/i.test(at.type)) ||
  /(?:^|\s)(?:current-password|new-password|one-time-code|username|cc-number|cc-csc)(?:\s|$)/i.test(at.autocomplete || '');

export function createAgentFrameTools({ getOrigins = () => [], origins } = {}) {
  const pages = new Map();
  const refs = new Map();
  let disposed = false;

  function pageState(page) {
    if (disposed || page.isClosed?.() || typeof page.frames !== 'function') {
      throw frameError('FRAME_UNAVAILABLE', 'The selected page no longer supports frame inspection');
    }
    if (!pages.has(page)) {
      const frames = new Map();
      const key = `__etm_deep_${randomUUID().replaceAll('-', '')}`;
      const invalidateFrame = (frame) => {
        const main = frame === page.mainFrame();
        for (const [known] of frames) {
          let ancestor = known;
          while (ancestor && ancestor !== frame) ancestor = ancestor.parentFrame();
          if (main || ancestor) frames.delete(known);
        }
        for (const [ref, pin] of refs) if (pin.page === page && !frames.has(pin.frame)) refs.delete(ref);
      };
      const close = () => removePage(page);
      page.on('framenavigated', invalidateFrame);
      page.on('framedetached', invalidateFrame);
      page.once('close', close);
      pages.set(page, { frames, key, invalidateFrame, close });
    }
    return pages.get(page);
  }

  function removePage(page) {
    const state = pages.get(page);
    if (!state) return;
    page.off('framenavigated', state.invalidateFrame);
    page.off('framedetached', state.invalidateFrame);
    page.off('close', state.close);
    pages.delete(page);
    for (const [ref, pin] of refs) if (pin.page === page) refs.delete(ref);
  }

  function allowed(frame) {
    const configured = origins ?? getOrigins();
    const exact = new Set(Array.isArray(configured) ? configured : []);
    for (let item = frame; item; item = item.parentFrame()) {
      const url = urlInfo(item.url());
      if (!url || !exact.has(url.origin) || item.isDetached()) return false;
    }
    return true;
  }

  function currentFrames(page) {
    const state = pageState(page);
    const current = page.frames();
    if (current.length > MAX_FRAMES) throw frameError('FRAME_LIMIT', `Frame inspection is limited to ${MAX_FRAMES} frames`);
    for (const frame of current) if (allowed(frame) && !state.frames.has(frame)) {
      state.frames.set(frame, { frameId: `frm_${randomUUID()}`, url: frame.url() });
    }
    return { current, state };
  }

  function resolveFrame(page, { frameId, frameUrl } = {}) {
    const { current, state } = currentFrames(page);
    let frame;
    if (frameId) frame = [...state.frames].find(([, row]) => row.frameId === frameId)?.[0];
    else if (frameUrl) {
      const exact = urlInfo(frameUrl)?.href;
      const choices = current.filter((candidate) => urlInfo(candidate.url())?.href === exact);
      if (choices.length > 1) throw frameError('AMBIGUOUS_TARGET', 'Frame URL matched more than one live frame');
      [frame] = choices;
    } else frame = page.mainFrame();
    if (!frame || !current.includes(frame)) throw frameError('STALE_FRAME', 'Frame is not known in the current page; inspect the frames again');
    if (!allowed(frame)) throw frameError('FRAME_ORIGIN_DENIED', 'The frame and its ancestors require an exact origin authorization');
    const info = state.frames.get(frame);
    if (!info || info.url !== frame.url() || (frameUrl && urlInfo(frameUrl)?.href !== urlInfo(info.url)?.href)) {
      throw frameError('STALE_FRAME', 'The selected frame document changed');
    }
    return { frame, info, state, label: {
      frameId: info.frameId, url: redactSensitiveText(new URL(info.url).origin + new URL(info.url).pathname),
      origin: new URL(info.url).origin, main: frame === page.mainFrame(),
    } };
  }

  async function documentFor(frame, info, session, requireRoot = false) {
    const tree = (await session.send('Page.getFrameTree')).frameTree;
    const exact = urlInfo(info.url).href;
    const matches = (requireRoot ? [tree.frame] : cdpFrames(tree)).filter((candidate) =>
      urlInfo(candidate.url + (candidate.urlFragment || ''))?.href === exact && candidate.securityOrigin === new URL(exact).origin);
    if (matches.length !== 1) throw frameError(matches.length > 1 ? 'AMBIGUOUS_TARGET' : 'STALE_FRAME', 'Could not prove exactly one Chromium frame document');
    const cdp = matches[0];
    if (!cdp.loaderId || frame.url() !== info.url || !allowed(frame)) throw frameError('STALE_FRAME', 'Frame identity changed');
    if (tree.frame.id === cdp.id) {
      return { cdp, root: (await session.send('DOM.getDocument', { depth: 0, pierce: false })).root };
    }
    const { backendNodeId } = await session.send('DOM.getFrameOwner', { frameId: cdp.id });
    const { node } = await session.send('DOM.describeNode', { backendNodeId, depth: 1, pierce: true });
    if (!node.contentDocument) throw frameError('FRAME_UNAVAILABLE', 'No permitted document is attached to this Chromium frame');
    return { cdp, root: node.contentDocument };
  }

  async function localSession(page, frame) {
    const context = page.context();
    if (!context?.newCDPSession) throw frameError('FRAME_UNAVAILABLE', 'Frame tools require Chromium CDP');
    for (let candidate = frame; candidate && candidate !== page.mainFrame(); candidate = candidate.parentFrame()) {
      try { return await context.newCDPSession(candidate); }
      catch (error) {
        if (!/does not have a separate CDP session/i.test(error.message || '')) throw error;
      }
    }
    return context.newCDPSession(page);
  }

  async function assertVisualPrivacy(page, frameId, cursorKey) {
    const { frame } = resolveFrame(page, { frameId });
    for (let scope = frame; scope; scope = scope.parentFrame()) {
      const scoped = resolveFrame(page, { frameId: pageState(page).frames.get(scope)?.frameId });
      const session = await localSession(page, scope);
      try {
        const { root } = await documentFor(scope, scoped.info, session, scope === page.mainFrame());
        const { node } = await session.send('DOM.describeNode', { backendNodeId: root.backendNodeId, depth: -1, pierce: true });
        let cursorHost;
        if (cursorKey && scope === page.mainFrame()) {
          const { result } = await session.send('Runtime.evaluate', { expression: `globalThis[${JSON.stringify(cursorKey)}]?.host ?? null`, objectGroup: 'etm-visual-cursor' });
          if (result.objectId) ({ node: { backendNodeId: cursorHost } } = await session.send('DOM.describeNode', { objectId: result.objectId }));
          await session.send('Runtime.releaseObjectGroup', { objectGroup: 'etm-visual-cursor' });
        }
        const pending = [{ node, closed: false }];
        let seen = 0;
        while (pending.length) {
          const { node: current, closed } = pending.pop();
          if (++seen > 15_000) throw frameError('CAPTURE_MASK_UNAVAILABLE', 'Frame privacy inspection exceeds its node limit');
          if (current.backendNodeId === cursorHost || current.shadowRootType === 'user-agent') continue;
          const hiddenTree = closed || current.shadowRootType === 'closed';
          const protectedContent = hiddenTree && (['iframe','frame','object','embed','fencedframe','input','textarea','select'].includes(current.localName) ||
            ['data-private', 'data-sensitive', 'contenteditable'].some(attr => Object.hasOwn(attrs(current), attr)));
          if (protectedContent || (frameId && current.shadowRootType === 'closed')) throw frameError('CAPTURE_MASK_UNAVAILABLE', 'Use semantic targeting when a frame or private control cannot be visually masked');
          for (const child of current.children ?? []) pending.push({ node: child, closed: hiddenTree });
          for (const shadow of current.shadowRoots ?? []) pending.push({ node: shadow, closed: hiddenTree });
        }
      } finally { await session.detach().catch(() => {}); }
    }
    if (resolveFrame(page, { frameId }).frame !== frame) throw frameError('STALE_FRAME', 'Frame changed during visual privacy inspection');
  }

  async function inspect(page, { frameId, frameUrl, limit = 32, shadowOnly = false } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64 || typeof shadowOnly !== 'boolean') {
      throw frameError('INVALID_FRAME_QUERY', 'Frame queries require a limit from 1 to 64');
    }
    const { frame, info, state, label } = resolveFrame(page, { frameId, frameUrl });
    const session = await localSession(page, frame);
    const contexts = new Map();
    session.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.auxData?.type === 'isolated') {
        contexts.set(context.id, context.auxData.frameId);
      }
    });
    session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => contexts.delete(executionContextId));
    session.on('Runtime.executionContextsCleared', () => contexts.clear());
    const issued = [];
    try {
      // The registered engine runs in our utility world. No dependency on
      // Playwright's internal naming or on script execution in the main world.
      const probe = randomUUID();
      await frame.locator(`${AGENT_FRAME_SELECTOR}=${JSON.stringify({ probe })}`).count();
      await session.send('Runtime.enable');
      const { cdp, root } = await documentFor(frame, info, session);
      const candidates = [...contexts].filter(([, id]) => id === cdp.id).map(([id]) => id);
      if (!candidates.length || candidates.length > 12) throw frameError('FRAME_WORLD_UNAVAILABLE', 'Could not bound the Chromium execution contexts');
      const matches = [];
      for (const contextId of candidates) {
        const outcome = await session.send('Runtime.evaluate', { contextId, returnByValue: true, silent: true,
          expression: `globalThis.__etm_deep_world_probe__ === ${JSON.stringify(probe)} && delete globalThis.__etm_deep_world_probe__` });
        if (outcome.result?.value === true) matches.push(contextId);
      }
      if (matches.length !== 1) throw frameError('FRAME_WORLD_UNAVAILABLE', 'Could not prove this Playwright selector world');
      const executionContextId = matches[0];
      const deadline = Date.now() + 4000;
      const queue = [{ node: root, shadow: null }];
      const items = [];
      let visited = 0;
      while (queue.length && items.length < limit && visited < MAX_NODES && Date.now() < deadline) {
        const { node: summary, shadow } = queue.shift();
        const tag = summary.localName;
        if (!summary.backendNodeId || SKIP_ELEMENTS.has(tag) || isPrivate(summary, attrs(summary))) continue;
        visited += 1;
        if (state.frames.get(frame) !== info || !allowed(frame) || frame.url() !== info.url) throw frameError('STALE_FRAME', 'Frame changed during inspection');
        const { node } = await session.send('DOM.describeNode', { backendNodeId: summary.backendNodeId, depth: 1, pierce: true });
        const at = attrs(node);
        if (isPrivate(node, at)) continue;
        if (queue.length < MAX_NODES) {
          const shadows = (node.shadowRoots || []).filter((child) => ['open', 'closed'].includes(child.shadowRootType));
          for (const child of shadows.slice(0, 2)) queue.unshift({ node: child, shadow: child.shadowRootType });
          for (const child of (node.children || []).slice(0, MAX_NODES - queue.length)) {
            if (child.nodeType === 1 || child.nodeType === 9 || child.nodeType === 11) queue.push({ node: child, shadow });
          }
        }
        if (!(SAFE_WIDGETS.has(tag) || at.role || 'tabindex' in at) || (shadowOnly && !shadow)) continue;
        const deepRef = `deep_${randomUUID()}`;
        const { object } = await session.send('DOM.resolveNode', { backendNodeId: node.backendNodeId, executionContextId });
        if (!object?.objectId) continue;
        let captured;
        try {
          const result = await session.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: BIND_NODE,
            arguments: [{ value: state.key }, { value: deepRef }, { value: MAX_REFS }], returnByValue: true, silent: true });
          captured = result.result?.value;
        } finally { await session.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {}); }
        if (!captured) continue;
        refs.set(deepRef, { page, frame, info });
        issued.push(deepRef);
        items.push({ deepRef, tag: captured.tag, role: captured.role ? redactSensitiveText(captured.role).slice(0, 64) : null,
          name: redactSensitiveText(captured.name), text: redactSensitiveText(captured.text), shadow });
      }
      const latest = (await session.send('Page.getFrameTree')).frameTree;
      const own = cdpFrames(latest).find((item) => item.id === cdp.id);
      if (state.frames.get(frame) !== info || frame.url() !== info.url || !allowed(frame) || own?.loaderId !== cdp.loaderId) {
        throw frameError('STALE_FRAME', 'Frame document changed during inspection');
      }
      while (refs.size > MAX_REFS) refs.delete(refs.keys().next().value);
      return { frame: label, items, scannedNodes: visited, truncated: queue.length > 0 };
    } catch (error) {
      for (const ref of issued) refs.delete(ref);
      if (error?.code) throw error;
      throw frameError('FRAME_UNAVAILABLE', 'Could not inspect the permitted Chromium frame');
    } finally {
      await session.detach().catch(() => {});
    }
  }

  async function locator(page, { deepRef, frameId, frameUrl } = {}) {
    const pin = refs.get(deepRef);
    if (!pin || pin.page !== page) throw frameError('STALE_OBSERVATION', 'Inspect this page for a fresh deep target');
    const { frame, state, info } = resolveFrame(page, { frameId: frameId || pin.info.frameId, frameUrl });
    if (frame !== pin.frame || info !== pin.info) throw frameError('STALE_OBSERVATION', 'Deep target, frame and document must match');
    const value = frame.locator(`${AGENT_FRAME_SELECTOR}=${JSON.stringify({ key: state.key, ref: deepRef })}`);
    try {
      if (await value.count() !== 1) throw frameError('STALE_OBSERVATION', 'The original deep target is unavailable');
    } catch {
      refs.delete(deepRef);
      throw frameError('STALE_OBSERVATION', 'The original deep target was detached, replaced or became ineligible');
    }
    return value;
  }

  return {
    frames(page) {
      const { current } = currentFrames(page);
      return current.filter(allowed).map((frame) => resolveFrame(page, { frameId: pageState(page).frames.get(frame).frameId }).label);
    },
    resolveFrame: (page, target) => resolveFrame(page, target).frame,
    assertVisualPrivacy,
    inspect,
    locator,
    invalidate(page) { removePage(page); },
    dispose() { for (const page of pages.keys()) removePage(page); disposed = true; },
  };
}
