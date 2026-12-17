import { setTimeout as delay } from 'node:timers/promises';

const error = (code, message) => Object.assign(new Error(message), { code });
const messages = {
  PORTAL_UNSUPPORTED_TRIGGER: 'Portal selection needs a visible exact trigger, not a native select',
  PORTAL_ALREADY_OPEN: 'Close the already open popup before starting a portal selection',
  PORTAL_TRIGGER_CHANGED: 'The exact popup trigger changed after opening',
  PORTAL_TRIGGER_UNVERIFIED: 'The native pointer did not reach the exact popup trigger',
  PORTAL_POPUP_AMBIGUOUS: 'Several popups opened or the trigger refers to duplicate popup IDs; no option was selected',
  PORTAL_OPTION_AMBIGUOUS: 'The opened popup contains more than one matching visible option',
  PORTAL_NOT_FOUND: 'No new popup could be attributed to the exact trigger',
  PORTAL_OPTION_NOT_FOUND: 'The opened popup has no matching visible enabled option',
  PORTAL_OPTION_CHANGED: 'The exact popup or option changed before selection',
  PORTAL_SCAN_LIMIT: 'Too many popup candidates or options for a bounded selection'
};

// Private JSHandle state in the trigger's document; it does not alter page markup,
// retain a page-global list of options, or accept a selector from page content.
function snapshotPopupTrigger(trigger, expectedName) {
  const doc = trigger.ownerDocument, triggerRoot = trigger.getRootNode();
  const popupSelector = '[role~="listbox"],[role~="menu"]';
  const optionSelector = '[role~="option"],[role~="menuitem"],[role~="menuitemradio"],[role~="menuitemcheckbox"]';
  const privateSelector = '[data-private],[data-sensitive],[inert],[hidden],[aria-hidden="true"]';
  const normalize = (value) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  const idsOf = (node, attr) => (node.getAttribute(attr) || '').trim().split(/\s+/u).filter(Boolean);
  const relations = () => [...new Set([...idsOf(trigger, 'aria-controls'), ...idsOf(trigger, 'aria-owns')])];
  // document.querySelectorAll never crosses into a shadow root, so these
  // scopes are disjoint. A fresh walk is required after each trusted input.
  const inRoots = selector => triggerRoot === doc ? [...doc.querySelectorAll(selector)] :
    [...doc.querySelectorAll(selector), ...triggerRoot.querySelectorAll(selector)];
  const displayed = (element, checkPrivate) => {
    if (!element.isConnected || !element.getClientRects().length) return false;
    for (let node = element; node; node = node.parentElement || node.getRootNode().host) {
      if (checkPrivate && node.matches(privateSelector)) return false;
      const style = doc.defaultView.getComputedStyle(node);
      if ((node === element && style.visibility !== 'visible') || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const visible = node => displayed(node, true);
  const painted = node => displayed(node, false);
  const enabled = (element) => !element.closest(':disabled,[aria-disabled="true"]');
  const linked = (ids) => {
    const matches = [];
    for (const id of ids) {
      const owners = inRoots(`#${CSS.escape(id)}`);
      if (owners.length > 1) return null;
      if (owners.length) matches.push(owners[0]);
    }
    return matches;
  };
  const initialIDs = relations();
  const initialLinked = initialIDs.length <= 16 ? linked(initialIDs) : [];
  const initial = inRoots(popupSelector);
  let rejection = null;
  if (!visible(trigger) || !enabled(trigger) || trigger.matches('select,input[type="password"]')) rejection = 'PORTAL_UNSUPPORTED_TRIGGER';
  else if (initialIDs.length > 16 || initial.length > 120) rejection = 'PORTAL_SCAN_LIMIT';
  else if (!initialLinked) rejection = 'PORTAL_POPUP_AMBIGUOUS';
  else if (trigger.getAttribute('aria-expanded') === 'true' || initialLinked.some(painted)) rejection = 'PORTAL_ALREADY_OPEN';
  const before = new Set(rejection ? [] : [...initial, ...initialLinked].filter(painted));
  let sawPointer = false, oversized = false;
  // Record visible popups again at the trusted gesture, especially those that
  // appeared while waiting for actionability or the caller's scope check.
  const recordPointer = (event) => {
    if (!event.isTrusted || !event.composedPath().includes(trigger)) return;
    sawPointer = true;
    const visibleAtPointer = [...new Set([...inRoots(popupSelector), ...(initialLinked || [])])];
    oversized = visibleAtPointer.length > 120;
    if (!oversized) visibleAtPointer.filter(painted).forEach((popup) => before.add(popup));
    cleanup();
  };
  const cleanup = () => triggerRoot.removeEventListener('pointerdown', recordPointer, true);
  if (!rejection) triggerRoot.addEventListener('pointerdown', recordPointer, true);

  const nameOf = (option) => {
    const ids = idsOf(option, 'aria-labelledby');
    if (ids.length > 12) return '';
    const root = option.getRootNode();
    const labels = ids.map((id) => root.getElementById?.(id)).filter(Boolean);
    const label = normalize(labels.map((item) => item.textContent || '').join(' '));
    return label || normalize(option.getAttribute('aria-label')) || normalize(option.innerText);
  };
  const pick = () => {
    if (!trigger.isConnected || trigger.ownerDocument !== doc || trigger.getRootNode() !== triggerRoot || !visible(trigger)) return 'PORTAL_TRIGGER_CHANGED';
    if (!sawPointer) return 'PORTAL_TRIGGER_UNVERIFIED';
    if (oversized) return 'PORTAL_SCAN_LIMIT';
    const ids = relations();
    if (ids.length > 16) return 'PORTAL_SCAN_LIMIT';
    // A predeclared ownership relationship cannot be silently switched during the click.
    if (initialIDs.length && (ids.length !== initialIDs.length || initialIDs.some((id) => !ids.includes(id)))) return 'PORTAL_TRIGGER_CHANGED';
    const related = ids.length ? linked(ids) : null;
    if (ids.length && !related) return 'PORTAL_POPUP_AMBIGUOUS';
    if (!related && trigger.hasAttribute('aria-expanded') && trigger.getAttribute('aria-expanded') !== 'true') return 'PORTAL_NOT_FOUND';
    const roots = related || inRoots(popupSelector);
    if (roots.length > 120) return 'PORTAL_SCAN_LIMIT';
    // A dynamically assigned ID may prove a role popup, whose prior visibility
    // we observed, but not an arbitrary pre-existing wrapper.
    const opened = roots.filter((root) => !before.has(root) && root !== trigger && !root.contains(trigger) && visible(root) &&
      (!related || initialIDs.length || root.matches(popupSelector)));
    if (opened.length > 1) return 'PORTAL_POPUP_AMBIGUOUS';
    if (!opened.length) return 'PORTAL_NOT_FOUND';
    const popup = opened[0], options = popup.querySelectorAll(optionSelector);
    if (options.length > 500) return 'PORTAL_SCAN_LIMIT';
    let match;
    const wrapper = related && !popup.matches(popupSelector);
    for (const option of options) {
      const nearest = option.closest(popupSelector);
      if (nearest !== popup && !(wrapper && (!nearest || popup.contains(nearest)))) continue;
      if (!visible(option) || nameOf(option) !== expectedName) continue;
      if (match) return 'PORTAL_OPTION_AMBIGUOUS';
      match = option;
    }
    return match && enabled(match) ? match : 'PORTAL_OPTION_NOT_FOUND';
  };
  return { rejection, pick, cleanup };
}

export async function selectPortalOption(triggerLocator, name, { timeoutMs = 5000, checkCurrent = () => {} } = {}) {
  if (typeof name !== 'string' || !name.trim() || name.length > 2000) throw error('PORTAL_OPTION_NOT_FOUND', 'Supply one exact option name');
  const deadline = performance.now() + Math.min(Math.max(Math.floor(timeoutMs) || 1, 1), 10000);
  let status = 'PORTAL_NOT_FOUND';
  function remaining() {
    const time = Math.ceil(deadline - performance.now());
    if (time < 1) throw error(status, messages[status]);
    return time;
  }
  const trigger = await triggerLocator.elementHandle({ timeout: remaining() });
  let snapshot;
  try {
    snapshot = await trigger.evaluateHandle(snapshotPopupTrigger, name.replace(/\s+/gu, ' ').trim());
    const rejection = await snapshot.evaluate((state) => state.rejection);
    if (rejection) throw error(rejection, messages[rejection]);
    await checkCurrent();
    await trigger.click({ timeout: remaining() });
    while (true) {
      remaining();
      await checkCurrent();
      const match = await snapshot.evaluateHandle((state) => state.pick());
      try {
        const option = match.asElement();
        if (option) {
          await option.click({ timeout: remaining(), trial: true });
          await checkCurrent();
          if (!await snapshot.evaluate((state, candidate) => state.pick() === candidate, option)) {
            throw error('PORTAL_OPTION_CHANGED', messages.PORTAL_OPTION_CHANGED);
          }
          await option.click({ timeout: remaining() });
          return { delivery: 'portal-option' };
        }
        status = await match.jsonValue();
        if (status !== 'PORTAL_NOT_FOUND' && status !== 'PORTAL_OPTION_NOT_FOUND') throw error(status, messages[status]);
      } finally { await match.dispose().catch(() => {}); }
      await delay(Math.min(30, remaining()));
    }
  } finally {
    if (snapshot) await snapshot.evaluate((state) => state.cleanup()).catch(() => {});
    await Promise.all([snapshot?.dispose().catch(() => {}), trigger.dispose().catch(() => {})]);
  }
}
