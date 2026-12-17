// Top-level viewport hints only. No text, form values, selectors, or URLs in
// the sample. Native target checks remain mandatory, even for a stable page.
function sampleViewport() {
  const root = document.documentElement, body = document.body;
  if (!root || !body) return [0, 0];
  const w = root.clientWidth || innerWidth, h = root.clientHeight || innerHeight;
  const layout = [performance.timeOrigin, w, h, scrollX, scrollY, root.scrollHeight, body.childElementCount];
  // Reuse geometry only within this synchronous sample. Each quiet-period
  // check reads fresh boxes even for a previously seen node.
  const boxes = new WeakMap(), inspected = new WeakSet();
  const box = node => {
    if (!boxes.has(node)) boxes.set(node, node.getBoundingClientRect());
    return boxes.get(node);
  };
  const rect = node => {
    if (!node) return layout.push(0, 0, 0, 0);
    const b = box(node);
    layout.push(Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height));
  };
  const main = document.querySelector('main,[role=main]');
  const busy = [root, body, main].some(el => el?.getAttribute('aria-busy') === 'true');
  const ready = busy || !body.firstChild || document.readyState === 'loading' ? 0 :
    document.readyState === 'complete' ? 2 : 1;
  rect(main);
  rect(document.querySelector('button,a[href],input,[role=button]'));
  // Sample painted geometry, including transparent layers intercepting hits.
  // Ignore fixed app shells unless the layer has independent cover evidence.
  const modal = document.querySelector('dialog[open],[aria-modal=true],[role=dialog],[role=alertdialog]');
  let blocked = 0;
  if (modal) {
    const b = box(modal);
    if (b.width && b.height && modal.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))) blocked = 1;
  }
  for (const [x, y] of [[.5, .5], [.25, .25], [.75, .75]]) {
    const hit = document.elementFromPoint(w * x, h * y);
    rect(hit);
    if (hit?.closest('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')) blocked = 1;
    let el = hit;
    for (let i = 0; el && el !== body && el !== root && i < 8; i++, el = el.parentElement) {
      if (inspected.has(el)) continue;
      inspected.add(el);
      const style = getComputedStyle(el);
      if (style.position !== 'fixed' && style.position !== 'absolute') continue;
      const b = box(el);
      if (b.width >= .8 * w && b.height >= .8 * h &&
          (Number(style.opacity) === 0 || !el.firstElementChild || Number(style.zIndex) > 0)) blocked = 1;
    }
  }
  return [ready, blocked, ...layout];
}

// A timed-out evaluation cannot be cancelled by Playwright. Do not queue more
// samples behind a hung renderer. Never retain documents or observation data.
const pending = new WeakSet();
function readViewport(page) {
  pending.add(page);
  return Promise.resolve().then(() => page.evaluate(sampleViewport)).finally(() => pending.delete(page));
}

// A matched result must already wait for another independent read. Use
// that gap for one optional geometry sample, never a scene or a target.
// A slow renderer cannot delay the proof or stack more viewport requests.
export function primeViewport(page, state) {
  if (!page?.evaluate || pending.has(page) || page.url?.() !== state.url) return;
  const seed = { page, state };
  readViewport(page).then(sample => {
    if (Array.isArray(sample) && sample[0] === 2 && sample[1] === 0 &&
        sample.length <= 32 && sample.every(Number.isFinite)) {
      seed.sample = sample;
      seed.at = performance.now();
    }
  }).catch(() => {});
  return seed;
}
const phases = {
  'before-click': [200, 18],
  'after-navigation': [260, 55],
  // Leave time for one more quiet pair when a background renderer is
  // briefly busy. Stable pages still exit as soon as two samples agree.
  plan: [210, 28],
  observe: [120, 28]
};

export async function assessPageStability(page, { phase = 'observe', budgetMs, signal, expectedUrl, seed } = {}) {
  const start = performance.now();
  const [limit, quietMs] = Object.hasOwn(phases, phase) ? phases[phase] : phases.observe;
  const budget = Math.min(limit, budgetMs ?? limit);
  let samples = 0;
  const report = (state = 'unknown', score = 0) =>
    ({ score, state, waitedMs: Math.round(performance.now() - start), samples });
  if (!(budget > 0) || signal?.aborted || !page?.evaluate || pending.has(page)) return report();
  const until = start + budget;
  let expire, timer, wake, timedOut = false, navigated = false;
  const stop = new Promise(resolve => { expire = () => resolve(null); });
  const onNavigate = frame => {
    if (frame === page.mainFrame?.()) { navigated = true; expire(); }
  };
  try {
    const url = expectedUrl ?? page.url();
    timer = setTimeout(() => { timedOut = true; expire(); }, budget);
    signal?.addEventListener('abort', expire, { once: true });
    page.on?.('framenavigated', onNavigate);
    let last, since, state, score;
    if (phase === 'observe' && seed?.page === page && seed.sample && start - seed.at <= limit) {
      last = seed.sample;
      since = seed.at;
      samples++;
    }
    while (samples < 7 && performance.now() < until) {
      if (signal?.aborted || page.url() !== url || pending.has(page)) return report();
      const read = readViewport(page);
      const sample = await Promise.race([read, stop]);
      if (timedOut) break;
      if (!Array.isArray(sample) || sample.length < 2 || sample.length > 32 || !sample.every(Number.isFinite) ||
          ![0, 1, 2].includes(sample[0]) || ![0, 1].includes(sample[1]) ||
          navigated || signal?.aborted || page.url() !== url) return report();
      samples++;
      const now = performance.now();
      if (!last || sample.length !== last.length || sample.some((v, i) => v !== last[i])) since = now;
      last = sample;
      const [ready, blocked] = sample;
      const quiet = now - since;
      if (blocked) {
        state = 'blocked';
        score = 15;
        if (quiet >= quietMs) break;
      } else if (!ready) {
        state = 'loading';
        score = 30;
      } else {
        const needed = ready === 2 ? quietMs : quietMs * 2;
        if (quiet >= needed) return report('stable', ready === 2 ? 100 : 85);
        state = 'changing';
        score = 50 + Math.floor(30 * quiet / needed);
      }
      // Reserve a round trip. Do not sleep through the remaining budget if
      // another useful sample is unlikely to fit.
      const ms = ready ? quietMs : Math.min(65, 22 * samples);
      if (until - now < ms + 10 || samples >= 7) break;
      const pause = new Promise(resolve => { wake = setTimeout(resolve, ms, true); });
      if (!await Promise.race([pause, stop])) break;
    }
    return navigated || signal?.aborted || page.url() !== url ? report() : report(state, score);
  } catch {
    return report();
  } finally {
    clearTimeout(timer);
    clearTimeout(wake);
    signal?.removeEventListener('abort', expire);
    page.off?.('framenavigated', onNavigate);
  }
}
