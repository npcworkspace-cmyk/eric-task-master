import { delay, fastError } from './fast-browser.mjs';
import { redactSensitiveText } from '../lib/redaction.mjs';

const tailGesture = a => a?.type === 'click' || a?.type === 'key' && a.value === 'Enter';

export function validateFeedback({ actions, browse, followTab, readiness, verify, outcome }) {
  if (followTab === undefined && readiness === undefined) return;
  const last = actions.at(-1);
  const invalid = message => { throw fastError('INVALID_COMMAND', message); };
  if (!browse || !tailGesture(last) || last.expected || verify?.length || outcome ||
      followTab !== undefined && readiness !== undefined) invalid('Use one browse hint on a final click or Enter without separate verification');
  if (followTab !== undefined) {
    let url;
    try { url = new URL(followTab); } catch {}
    if (typeof followTab !== 'string' || followTab.length > 2048 || !url || !['http:', 'https:'].includes(url.protocol) ||
        url.username || url.password || redactSensitiveText(url.href) !== url.href) invalid('followTab requires one exact nonsecret HTTP(S) URL');
    return;
  }
  if (!readiness || typeof readiness !== 'object' || Array.isArray(readiness)) invalid('Invalid readiness options');
  for (const [key, value] of Object.entries(readiness)) {
    if (key === 'timeoutMs') {
      if (!Number.isInteger(value) || value < 100 || value > 5000) invalid('readiness.timeoutMs must be 100–5000');
    } else if (!['scope','results','loading','empty','blocked','input'].includes(key) ||
      typeof value !== 'string' || !value.trim() || value.length > 512) invalid('Expected bounded CSS readiness selectors');
  }
  if (readiness.input && !actions.slice(0,-1).some(a => a.type === 'fill')) invalid('input needs a fill in this command');
}

// Only pages in the managed context qualify. A popup event by itself never
// confers ownership (especially for a borrowed BitBrowser context).
export function watchTabs(source, context, pageId) {
  const previous = new Set(context.pages());
  const popups = new Set();
  const seen = p => { if (popups.size < 8) popups.add(p); };
  source.on('popup', seen);
  const opened = () => context.pages().filter(p => !previous.has(p) && !p.isClosed());
  return {
    changed: () => opened().length > 0,
    dispose: () => source.off('popup', seen),
    async inspect(allowed, expected) {
      const pages = opened();
      const rows = [];
      for (const candidate of pages.slice(0, 4)) {
        const address = candidate.url();
        if (!allowed(address)) continue;
        const related = popups.has(candidate) && await candidate.opener().catch(() => null) === source;
        const title = await candidate.title().catch(() => '');
        if (!opened().includes(candidate) || candidate.url() !== address) continue;
        rows.push({ pageId: pageId(candidate), opener: related, title: redactSensitiveText(title).slice(0, 96),
          url: redactSensitiveText(address).slice(0, 400), selected: false });
      }
      const current = opened();
      const follow = expected && pages.length === 1 && current.length === 1 && current[0] === pages[0] &&
        rows[0]?.opener && pages[0].url() === expected && allowed(expected);
      return { rows, omitted: Math.max(0, current.length - rows.length), follow: follow ? rows[0].pageId : null };
    }
  };
}

// The page returns only state bits. Never return a form value, matched text,
// credentials or HTML. A readiness hint cannot prove a business outcome.
function inspectSignals({ rules, address, query }) {
  if (location.href !== address) return { changing: true };
  const visible = node => {
    if (node.closest('[inert],[hidden],[aria-hidden=true],[data-private],[data-sensitive]')) return false;
    const style = getComputedStyle(node);
    return style.visibility === 'visible' && style.opacity !== '0' && !!node.getClientRects().length;
  };
  const any = (root, selector) => {
    if (!selector) return false;
    if (root.matches?.(selector) && visible(root)) return true;
    const nodes = root.querySelectorAll(selector);
    for (let i = 0; i < Math.min(64, nodes.length); i++) if (visible(nodes[i])) return true;
    return false;
  };
  try {
    const roots = rules.scope ? document.querySelectorAll(rules.scope) : [document.body];
    const root = roots.length === 1 && roots[0];
    if (!root) return { state: 'unknown', reason: roots.length > 1 ? 'ambiguous-scope' : 'missing-scope' };
    if (any(document, rules.blocked || 'dialog[open],[aria-modal=true]')) return { state: 'blocked' };
    if (any(root, rules.loading || '[aria-busy=true],[role=progressbar],progress:not([value]),[data-loading=true]')) return { state: 'loading' };
    let inputMatched;
    if (rules.input) {
      const boxes = document.querySelectorAll(rules.input);
      const box = boxes[0];
      if (boxes.length !== 1 || !box.matches('input[type=search],input[type=text],input:not([type])') || !visible(box)) return { state: 'unknown', reason: 'ambiguous-input' };
      inputMatched = box.value === query;
      if (!inputMatched) return { state: 'unknown', reason: 'query-not-applied', inputMatched };
    }
    const empty = any(root, rules.empty);
    const ready = any(root, rules.results);
    if (empty && ready) return { state: 'unknown', reason: 'conflicting-signals', inputMatched };
    // Transient comparison only. Do not serialize text, inputs or this
    // fingerprint into any receipt. A spinner/URL alone may leave old results.
    if (!empty && !ready) return { state: 'unknown', inputMatched };
    const selector = empty ? rules.empty : rules.results;
    const nodes = root.matches(selector) ? [root] : root.querySelectorAll(selector);
    let stamp = 2166136261;
    for (let i = 0; i < Math.min(64, nodes.length); i++) {
      if (!visible(nodes[i])) continue;
      const label = (nodes[i].innerText || '').slice(0, 256);
      stamp = Math.imul(stamp ^ label.length, 16777619);
      for (let j = 0; j < label.length; j++) stamp = Math.imul(stamp ^ label.charCodeAt(j), 16777619);
    }
    return { state: empty ? 'empty' : 'ready', ...(inputMatched !== undefined && { inputMatched }), stamp };
  } catch { return { state: 'unknown', reason: 'invalid-signal' }; }
}

export async function readSignals(page, rules, address, query) {
  try {
    return await page.evaluate(inspectSignals, { rules, address, query });
  } catch { return { changing: true }; }
}

export async function settleSignals({ page, rules, query, baseline, source, current, read, deadlineAt, signal, check, sameDocument }) {
  const until = Math.min(deadlineAt - 100, performance.now() + (rules?.timeoutMs ?? 1800));
  let last, seenLoading = false;
  for (;;) {
    check();
    if (current.pageId !== source.pageId || new URL(current.url).origin !== new URL(source.url).origin) return { state: 'unknown', reason: 'scope-changed' };
    const { stamp, ...sample } = await readSignals(page, rules || {}, current.url, query);
    const { state, reason } = sample;
    if (!rules && !seenLoading && state !== 'loading' && state !== 'blocked') return;
    if (state === 'blocked' || ['invalid-signal','ambiguous-scope'].includes(reason)) return sample;
    if (state === 'loading') seenLoading = true;
    const stable = last && last.state === state && last.stamp === stamp && sameDocument(last.version, current.pageVersion);
    if (state === 'ready' || state === 'empty') {
      const comparable = baseline && !baseline.changing && (!baseline.reason || baseline.reason === 'missing-scope') &&
        !['blocked', 'loading'].includes(baseline.state);
      if (stable && comparable && (baseline.state !== state || baseline.stamp !== stamp ||
          !sameDocument(source.pageVersion, current.pageVersion))) return sample;
    }
    if (performance.now() + 75 >= until || (!rules && state === 'unknown')) {
      if (state === 'loading') return sample;
      if (state === 'ready' || state === 'empty') return { state: 'unknown', reason: stable ? 'preexisting' : 'unstable' };
      if (!reason && current.url === source.url && current.pageVersion.split(':').at(-1) === source.pageVersion.split(':').at(-1) &&
          sameDocument(current.pageVersion, source.pageVersion) && !sample.changing && !seenLoading) return { state: 'unchanged' };
      return sample.changing ? { state: 'unknown', reason: 'changing' } : sample;
    }
    last = { state, stamp, version: current.pageVersion };
    await delay(75, signal);
    current = await read();
  }
}
