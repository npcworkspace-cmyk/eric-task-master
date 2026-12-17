import { MAX_CONTAINER_DELTA } from '../lib/operations-actions.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });

async function scrollExactElement(element, { x, y, settleMs }) {
  const document = element.ownerDocument;
  const view = document.defaultView;
  if (!element.isConnected || !view || view.document !== document) return { error: 'detached' };
  const privateRegion = '[data-private],[data-sensitive],[data-secret],[hidden],[inert],[aria-hidden="true"],input,textarea,select,[contenteditable]';
  for (let current = element; current; current = current.parentElement || current.getRootNode().host) {
    if (current.matches(privateRegion)) return { error: 'unsafe' };
  }
  const style = view.getComputedStyle(element);
  if (element === document.scrollingElement || ['BODY', 'HTML', 'IFRAME'].includes(element.tagName) ||
      !element.getClientRects().length || style.visibility !== 'visible' ||
      element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return { error: 'unsafe' };
  const acceptsScroll = (overflow) => ['auto', 'scroll', 'hidden', 'overlay'].includes(overflow);
  const horizontal = acceptsScroll(style.overflowX) && element.scrollWidth > element.clientWidth;
  const vertical = acceptsScroll(style.overflowY) && element.scrollHeight > element.clientHeight;
  if ((!horizontal && !vertical) || (x && !horizontal) || (y && !vertical)) return { error: 'no-overflow' };

  const position = () => ({ x: element.scrollLeft, y: element.scrollTop });
  const same = (a, b) => a.x === b.x && a.y === b.y;
  const before = position();
  // An element-local operation does not focus the target or chain to an ancestor at an edge.
  view.Element.prototype.scrollBy.call(element, { left: x, top: y, behavior: 'instant' });
  let previous = position();
  if (!same(before, previous)) await new Promise(resolve => {
    let stable = 0, animation;
    const started = view.performance.now();
    const done = () => { view.cancelAnimationFrame(animation); view.clearTimeout(timer); resolve(); };
    const timer = view.setTimeout(done, settleMs);
    const sample = () => {
      if (!element.isConnected) return done();
      const next = position();
      stable = same(previous, next) ? stable + 1 : 0;
      previous = next;
      if (stable >= 2 && view.performance.now() - started >= Math.min(32, settleMs)) return done();
      animation = view.requestAnimationFrame(sample);
    };
    animation = view.requestAnimationFrame(sample);
  });
  if (!element.isConnected || view.document !== document) return { error: 'detached' };
  const after = position();
  return { before, after, moved: !same(before, after) };
}

export async function scrollAgentContainer(locator, delta = {}, { timeoutMs = 1500, checkCurrent } = {}) {
  const { x = 0, y = 0 } = delta || {};
  if (!delta || typeof delta !== 'object' || Array.isArray(delta) ||
      ![x, y].every(value => Number.isFinite(value) && Math.abs(value) <= MAX_CONTAINER_DELTA) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw fail('INVALID_CONTAINER_SCROLL', 'Container scrolling requires finite x/y deltas up to 4,000 CSS pixels and a positive timeout');
  }
  const started = performance.now();
  await checkCurrent?.();
  const handle = await locator.elementHandle({ timeout: Math.max(1, timeoutMs - (performance.now() - started)) });
  let outcome;
  try {
    if (!handle) throw fail('STALE_OBSERVATION', 'The exact scroll container is no longer attached');
    await checkCurrent?.();
    const remaining = timeoutMs - (performance.now() - started);
    if (remaining <= 0) throw fail('CONTAINER_SCROLL_TIMEOUT', 'The scroll deadline expired before dispatch');
    outcome = await handle.evaluate(scrollExactElement, { x, y, settleMs: Math.min(remaining, 160) });
    await checkCurrent?.();
  } finally { await handle?.dispose().catch(() => {}); }
  if (outcome.error === 'detached') throw fail('STALE_OBSERVATION', 'The exact scroll container changed');
  if (outcome.error === 'unsafe') throw fail('SCROLL_TARGET_UNSAFE', 'Only a visible non-private element distinct from the page root can be scrolled');
  if (outcome.error === 'no-overflow') throw fail('SCROLL_TARGET_NOT_CONTAINER', 'The specified element does not scroll on the requested axis');
  return outcome;
}
