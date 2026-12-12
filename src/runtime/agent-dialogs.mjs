import { randomUUID } from 'node:crypto';

const TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload']);
const DECISIONS = new Set(['accept', 'dismiss']);
const FIELDS = new Set(['type', 'message', 'decision', 'promptText']);
const LEAVE_FIELDS = new Set(['type', 'fromUrl', 'decision']);
const DIALOG_WINDOW_MS = 6000;
const WITNESS_WAIT_MS = 350;

const error = (code, message) => Object.assign(new Error(message), { code });
const missed = reason => ({ handled: false, reason });

function exactHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error();
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href !== value) throw new Error();
  return url;
}

function checkedSpec(spec) {
  if (spec?.type === 'beforeunload') {
    try {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.keys(spec).some(key => !LEAVE_FIELDS.has(key)) ||
          !['type', 'fromUrl', 'decision'].every(key => Object.hasOwn(spec, key)) || !DECISIONS.has(spec.decision)) throw new Error();
      return { type: 'beforeunload', fromUrl: exactHttpUrl(spec.fromUrl).href, decision: spec.decision };
    } catch { throw error('INVALID_DIALOG_RULE', 'A leave-page dialog requires an exact source URL and an explicit accept or dismiss decision, without message text'); }
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.keys(spec).some(key => !FIELDS.has(key)) ||
      !['type', 'message', 'decision'].every(key => Object.hasOwn(spec, key)) ||
      !TYPES.has(spec.type) || !DECISIONS.has(spec.decision) || typeof spec.message !== 'string' || spec.message.length > 1000 ||
      (Object.hasOwn(spec, 'promptText') && (spec.type !== 'prompt' || spec.decision !== 'accept' || typeof spec.promptText !== 'string' || spec.promptText.length > 500))) {
    throw error('INVALID_DIALOG_RULE', 'Dialog requires an exact bounded alert, confirm or prompt rule');
  }
  return { type: spec.type, message: spec.message, decision: spec.decision, promptText: Object.hasOwn(spec, 'promptText') ? spec.promptText : undefined };
}

export function validateBeforeUnloadAction(action) {
  const spec = checkedSpec(action?.dialog);
  try {
    const source = exactHttpUrl(spec.fromUrl), destination = exactHttpUrl(action.value);
    const actualDestination = new URL(destination), actualSource = new URL(source);
    actualDestination.hash = ''; actualSource.hash = '';
    if (spec.type !== 'beforeunload' || action.type !== 'navigate' || action.target !== undefined ||
        action.effect !== (spec.decision === 'accept') || source.origin !== destination.origin || actualSource.href === actualDestination.href ||
        action.expected?.url !== (spec.decision === 'accept' ? destination.href : source.href)) throw new Error();
    return { fromUrl: source.href, toUrl: destination.href, decision: spec.decision };
  } catch {
    throw error('INVALID_DIALOG_RULE', 'A leave-page decision requires one exact, same-origin document navigation, matching result URL, and explicit effect:true to leave or effect:false to stay');
  }
}

// Playwright's public dialog event identifies the Page, not the originating
// frame or the requested navigation. Subscribe to read-only Chromium metadata
// on this owned page and leave all native decisions with the single existing
// Playwright handler. Missing or conflicting metadata must never approve loss
// of unsaved changes (including on older BitBrowser Chromium builds).
export async function armBeforeUnloadWitness(page, spec, { valid = () => true } = {}) {
  const exactSource = () => valid() && !page.isClosed() && page.url() === spec.fromUrl && page.frames().length === 1;
  if (!exactSource()) throw error('DIALOG_SOURCE_OUT_OF_SCOPE', 'Leave confirmation applies only to the authorized single-frame source document');
  let cdp, root, active = false, navigation, matched, nativeDecision, complete, expired = false, conflicting = false;
  const beforeDecision = new Promise(resolve => { complete = resolve; });
  const onStarted = (event) => {
    if (!active || event.frameId !== root.id) return;
    if (navigation || event.url !== spec.toUrl || event.navigationType !== 'differentDocument' || !event.loaderId || event.loaderId === root.loaderId) {
      conflicting = true; complete(false); return;
    }
    navigation = event;
  };
  const onOpening = (event) => {
    if (!active || event.type !== 'beforeunload') return;
    matched = !matched && !conflicting && navigation && event.frameId === root.id && event.url === spec.fromUrl && event.hasBrowserHandler === true;
    if (!matched) conflicting = true;
    complete(Boolean(matched));
  };
  const onNavigated = (event) => {
    if (!root || event.frame?.id !== root.id || event.frame.loaderId === root.loaderId) return;
    if (!matched) { conflicting = true; complete(false); }
  };
  const onUrlChange = (event) => {
    if (root && event.frameId === root.id) { conflicting = true; complete(false); }
  };
  const onClosed = (event) => {
    if (!active || !matched || event.frameId !== root.id) return;
    if (nativeDecision !== undefined || typeof event.result !== 'boolean') { conflicting = true; return; }
    nativeDecision = event.result;
  };
  const close = async () => {
    expired = true; complete(false);
    if (!cdp) return;
    cdp.off('Page.frameStartedNavigating', onStarted);
    cdp.off('Page.javascriptDialogOpening', onOpening);
    cdp.off('Page.javascriptDialogClosed', onClosed);
    cdp.off('Page.frameNavigated', onNavigated);
    cdp.off('Page.navigatedWithinDocument', onUrlChange);
    await cdp.detach().catch(() => {});
  };
  try {
    cdp = await page.context().newCDPSession(page);
    cdp.on('Page.frameStartedNavigating', onStarted);
    cdp.on('Page.javascriptDialogOpening', onOpening);
    cdp.on('Page.javascriptDialogClosed', onClosed);
    cdp.on('Page.frameNavigated', onNavigated);
    cdp.on('Page.navigatedWithinDocument', onUrlChange);
    await cdp.send('Page.enable');
    const { frameTree } = await cdp.send('Page.getFrameTree');
    root = frameTree?.frame;
    if (!root?.id || !root.loaderId || frameTree.childFrames?.length || root.url !== spec.fromUrl || !exactSource()) {
      throw error('DIALOG_SOURCE_OUT_OF_SCOPE', 'The exact source document could not be pinned');
    }
    return {
      begin() { if (!exactSource() || active || expired || conflicting) throw error('DIALOG_SOURCE_OUT_OF_SCOPE', 'Source document changed before the navigation decision'); active = true; },
      async matches() {
        if (!active || expired || conflicting || !exactSource()) return false;
        let timer;
        try {
          const proof = await Promise.race([beforeDecision, new Promise(resolve => { timer = setTimeout(() => resolve(false), WITNESS_WAIT_MS); })]);
          return proof === true && !expired && !conflicting && exactSource();
        } finally { clearTimeout(timer); }
      },
      async verify(decision) {
        const { frameTree } = await cdp.send('Page.getFrameTree');
        const frame = frameTree?.frame;
        const accepted = decision === 'accept';
        const expectedUrl = accepted ? spec.toUrl : spec.fromUrl;
        const expectedLoader = accepted ? navigation?.loaderId : root.loaderId;
        if (expired || conflicting || !matched || nativeDecision !== accepted || !frame || frame.id !== root.id || frame.loaderId !== expectedLoader ||
            frame.url !== expectedUrl || page.url() !== expectedUrl) throw error('DIALOG_NAVIGATION_UNVERIFIED', 'Native leave decision did not confirm the exact expected document');
      },
      close
    };
  } catch (cause) {
    await close();
    throw cause.code === 'DIALOG_SOURCE_OUT_OF_SCOPE' ? cause : error('DIALOG_PROOF_UNAVAILABLE', 'This browser cannot attribute the leave dialog to an exact owned document');
  }
}

export function createAgentDialogs({ now = Date.now, isPageOwned = () => true } = {}) {
  const byPage = new WeakMap();
  const handles = new WeakMap();
  const seen = new WeakSet();

  const owned = page => {
    try { return Boolean(page && typeof page === 'object' && !page.isClosed() && isPageOwned(page) === true); }
    catch { return false; }
  };
  const disarm = (rule, result) => {
    if (byPage.get(rule.page) === rule) byPage.delete(rule.page);
    if (result) rule.result = result;
  };

  return {
    armed(page) {
      const rule = byPage.get(page);
      return Boolean(rule && !rule.observed && owned(page) && now() < rule.expiresAt);
    },
    arm(page, spec, { beforeUnload, valid = () => true } = {}) {
      const checked = checkedSpec(spec);
      if (!owned(page)) throw error('DIALOG_PAGE_NOT_OWNED', 'Dialog rule is allowed only on the selected task page');
      if (checked.type === 'beforeunload' && (!beforeUnload?.matches || page.url() !== checked.fromUrl)) {
        throw error('DIALOG_PROOF_REQUIRED', 'Leave-page authorization requires a pinned navigation witness');
      }
      const start = now();
      if (!Number.isFinite(start)) throw error('DIALOG_CLOCK_UNAVAILABLE', 'Dialog rule could not be timed');
      const old = byPage.get(page);
      if (old) {
        if (old.expiresAt > start) throw error('DIALOG_RULE_ALREADY_ARMED', 'A different action already owns this page dialog window');
        disarm(old, missed('DIALOG_RULE_EXPIRED'));
      }
      const handle = Object.freeze({ id: `dialog_${randomUUID().replaceAll('-', '')}` });
      const rule = { handle, page, url: page.url(), spec: checked, valid, beforeUnload, expiresAt: start + DIALOG_WINDOW_MS, observed: false };
      byPage.set(page, rule);
      handles.set(handle, rule);
      return handle;
    },
    async observe(page, dialog) {
      if (!dialog || typeof dialog !== 'object' || seen.has(dialog)) return missed('DIALOG_ALREADY_OBSERVED');
      seen.add(dialog);
      const rule = byPage.get(page);
      if (!rule) return missed('DIALOG_NO_RULE');
      const stop = reason => { const result = missed(reason); disarm(rule, result); return result; };
      let type, message;
      try {
        if (!owned(page) || !rule.valid() || dialog.page() !== page || page.url() !== rule.url) return stop('DIALOG_PAGE_CHANGED');
        if (!Number.isFinite(now()) || now() >= rule.expiresAt) return stop('DIALOG_RULE_EXPIRED');
        if (rule.observed) return missed('DIALOG_ALREADY_OBSERVED');
        type = dialog.type(); message = dialog.message();
      } catch { return stop('DIALOG_UNAVAILABLE'); }
      if (!TYPES.has(type) || type !== rule.spec.type || (type !== 'beforeunload' && message !== rule.spec.message)) return stop('DIALOG_NO_MATCH');
      // Reserve the sole native decision before invoking it. Never retry: a
      // lost browser receipt could follow an already applied dialog decision.
      rule.observed = true;
      const { decision, promptText } = rule.spec;
      rule.pending = (async () => {
        let timeout;
        try {
          await Promise.race([
            Promise.resolve().then(async () => {
              if (type === 'beforeunload' && !await rule.beforeUnload.matches()) throw error('DIALOG_SOURCE_UNVERIFIED', 'Native leave dialog did not match the exact navigation witness');
              if (!owned(page) || !rule.valid() || page.url() !== rule.url) throw error('DIALOG_PAGE_CHANGED', 'Selected dialog page changed');
              if (now() >= rule.expiresAt) throw error('DIALOG_RULE_EXPIRED', 'Native dialog rule expired');
              return decision === 'accept' ? dialog.accept(promptText) : dialog.dismiss();
            }),
            new Promise((_, reject) => { timeout = setTimeout(() => reject(error('DIALOG_DECISION_TIMEOUT', 'Native dialog outcome is unknown')), Math.max(0, rule.expiresAt - now())); })
          ]);
          return { handled: true, type, decision };
        } catch (cause) {
          return missed(['DIALOG_DECISION_TIMEOUT', 'DIALOG_PAGE_CHANGED', 'DIALOG_RULE_EXPIRED', 'DIALOG_SOURCE_UNVERIFIED'].includes(cause?.code) ? cause.code : 'DIALOG_DECISION_FAILED');
        } finally { clearTimeout(timeout); }
      })();
      rule.result = await rule.pending;
      return rule.result;
    },
    async finish(handle) {
      const rule = handles.get(handle);
      if (!rule || rule.handle !== handle || rule.handle.id !== handle.id) return { observed: false, ...missed('DIALOG_HANDLE_INVALID') };
      handles.delete(handle);
      disarm(rule);
      const result = rule.pending ? await rule.pending : rule.result ?? missed(now() >= rule.expiresAt ? 'DIALOG_RULE_EXPIRED' : 'DIALOG_NOT_OBSERVED');
      return { observed: rule.observed, ...result };
    }
  };
}
