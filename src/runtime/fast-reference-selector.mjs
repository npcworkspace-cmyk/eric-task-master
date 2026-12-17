export const FAST_REFERENCE_ENGINE = 'etm_ref';

// A native selector resolves the originally observed node on every Playwright
// actionability poll. No ordinal CSS path, DOM attribute or replacement match.
export function fastReferenceEngine() {
  const queryAll = (root, selector) => {
    let binding;
    try { binding = JSON.parse(selector); } catch { return []; }
    if (!binding || typeof binding.key !== 'string' || typeof binding.ref !== 'string') return [];
    // A form's named inputs can shadow ownerDocument and contains.
    const owner = Object.getOwnPropertyDescriptor(Node.prototype, 'ownerDocument').get;
    const doc = root === document ? root : owner.call(root);
    const state = doc === document && window[binding.key];
    const node = state?.referenceNode?.(binding.ref);
    if (!node || owner.call(node) !== doc ||
        !(root === doc || root === node || Node.prototype.contains.call(root, node))) throw new Error('ETM_STALE_REFERENCE: Original target or record changed');
    return [node];
  };
  return { query: (root, selector) => queryAll(root, selector)[0] || null, queryAll };
}

// Share initialization only inside the same Playwright registry and world.
// Failed registration never falls back to CSS and can be retried on next launch.
export function selectorRegistration(...args) {
  const pending = new WeakMap();
  return async playwright => {
    const selectors = playwright?.selectors;
    if (!selectors?.register) return false;
    if (!pending.has(selectors)) {
      const ready = Promise.resolve().then(() => selectors.register(...args));
      pending.set(selectors,ready);
      ready.catch(() => pending.delete(selectors));
    }
    await pending.get(selectors);
    return true;
  };
}

export const registerFastReferenceSelector = selectorRegistration(FAST_REFERENCE_ENGINE, fastReferenceEngine);
