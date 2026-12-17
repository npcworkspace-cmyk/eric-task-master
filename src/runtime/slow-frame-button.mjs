// Narrow path for local, exact-text-verified browse gestures. Never invoke
// DOM click(), scroll through an obstruction or replay a dispatched input.
function sampleButton(el, { prior, tabText, key, opensDialog, background }) {
  const reject = reason => prior ? { rejected:reason } : null;
  if (prior && (prior.node !== el || prior.parent !== el.parentElement)) return reject('node');
  const root = el.getRootNode();
  const dialog = el.closest('dialog');
  const ancestors = [], hosts = [];
  for (let p = el; p;) {
    if (p.assignedSlot) return reject('slot');
    ancestors.push(p);
    if (p.parentElement) p = p.parentElement;
    else {
      const r = p.getRootNode();
      if (r === document) break;
      if (r.mode !== 'open' || r.host?.shadowRoot !== r) return reject('root');
      p = r.host;
      hosts.push(p);
    }
  }
  if (prior && (prior.ancestors.length !== ancestors.length || ancestors.some((p,i)=>p!==prior.ancestors[i]))) return reject('ancestor');
  if (opensDialog) {
    const expected = document.querySelectorAll(opensDialog);
    if (root !== document || dialog || expected.length !== 1 || !expected[0].matches('dialog:not([open])') ||
        (prior && prior.dialogToOpen !== expected[0])) return reject('modal');
  }
  if (dialog && (root !== document || !dialog.matches(':modal'))) return reject('modal');
  if (window.top !== window || !(el instanceof HTMLButtonElement) || el.form || !el.isConnected ||
      !el.textContent.trim() || el.textContent.length > 256 ||
      ancestors.some(p => (p !== dialog && p.matches('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]')) ||
        p.matches('form,a,label,[disabled],[inert],[aria-disabled=true],[aria-hidden=true],[data-private],[data-sensitive],[contenteditable],tr,[role=row],[data-row-id],[data-row-key],[data-record-id]')) ||
      el.matches('[form],[formaction],[popovertarget],[command],[aria-labelledby]') ||
      el.querySelector('iframe,object,embed,a,button,input,select,textarea,[tabindex],[contenteditable],[role]') ||
      el.getClientRects().length !== 1 || visualViewport?.scale !== 1) return reject('eligibility');
  if (tabText) {
    if (root !== document || dialog) return reject('tab');
    const list = el.closest('[role="tablist"]');
    // Decorated tabs can insert independent ripple or focus layers. Only
    // plain text buttons qualify for coordinates; otherwise use native checks.
    if (el.childElementCount || !list || (prior && prior.list !== list) || !el.matches('[role="tab"][aria-selected="false"]') ||
        el.innerText.trim().replace(/\s+/gu, ' ') !== tabText ||
        (prior && prior.controls !== el.getAttribute('aria-controls'))) return reject('tab');
  } else if (el.matches('[role]:not([role=button])')) return reject('role');
  const b = el.getBoundingClientRect();
  if (b.width < 8 || b.height < 8 || b.top < 0 || b.left < 0 ||
      b.right > document.documentElement.clientWidth || b.bottom > document.documentElement.clientHeight) return reject('viewport');
  for (const p of ancestors) {
    const s = getComputedStyle(p);
    if (s.visibility !== 'visible' || s.opacity !== '1' || s.pointerEvents === 'none') return reject('visibility');
    for (const animation of p.getAnimations()) {
      if (!animation.pending && animation.playState !== 'running') continue;
      // A hover tint can outlast a whole background frame. Accept only
      // native, paint-only transitions on the verified tab itself. Motion,
      // opacity, custom animations and any ancestor change still stop input.
      if (!tabText || p !== el || typeof CSSTransition !== 'function' || !(animation instanceof CSSTransition) ||
          !/^(?:color|background-color|border-(?:top|bottom|left|right)-color)$/u.test(animation.transitionProperty)) return reject('animation');
    }
  }
  const x = Math.floor(b.left + b.width / 2), y = Math.floor(b.top + b.height / 2);
  hosts.reverse();
  const hitButton = (x,y) => {
    let scope = document;
    // Only descend through verified open hosts on this button's ancestry.
    for (const p of hosts) {
      if (scope.elementFromPoint(x,y) !== p) return false;
      scope = p.shadowRoot;
    }
    return scope === root && el.contains(scope.elementFromPoint(x,y));
  };
  for (const [dx,dy] of [[0,0],[-2,-2],[2,2],[-2,2],[2,-2]]) {
    if (!hitButton(x + dx, y + dy)) return reject('hit-test');
  }
  const signature = JSON.stringify([location.href, b.x, b.y, b.width, b.height, el.id, el.type,
    el.name, el.value, el.getAttribute('aria-label'), el.textContent]);
  const ref = window[key]?.ids?.get(el);
  const point = { x, y, hover: el.matches('button:hover'), ref: typeof ref === 'string' ? ref : undefined };
  if (prior) return prior.signature === signature ? point : reject('signature');
  // Measure actual frame delivery. document.hidden can be false even for
  // a throttled page. Keep the label and address entirely in the renderer.
  const sample = { node: el, parent: el.parentElement, ancestors, signature, point, frames: 0,
    dialogToOpen: opensDialog && document.querySelector(opensDialog) };
  if (tabText) {
    sample.list = el.closest('[role="tablist"]');
    sample.controls = el.getAttribute('aria-controls');
  }
  if (!background) sample.raf = requestAnimationFrame(() => {
    sample.frames++;
    sample.raf = requestAnimationFrame(() => sample.frames++);
  });
  return sample;
}

export async function verifiedSlowButton(page, target, remaining, fail,
    {key, previous, positions, tabText, opensDialog, background, measure = (_name,run)=>run()}) {
  const binding = await measure('button-bind',()=>target.evaluateHandle(sampleButton,
    {tabText, opensDialog, key, background}, {timeout:remaining()}));
  try {
    const first = await binding.evaluate(s => s?.point);
    if (!first) return false;
    // Keep the ordinary foreground path cheap when frames are flowing.
    if (!background) for (const wait of [32, 40]) {
      await new Promise(resolve => setTimeout(resolve, wait));
      if (await binding.evaluate(s => s.frames === 2)) return false;
    }
    const hit = async () => {
      const point = await target.evaluate(sampleButton, { prior: binding, tabText, opensDialog, key }, { timeout: remaining() });
      if (!point || point.rejected) throw fail('STALE_OBSERVATION', 'Button identity, position or hit target changed; inspect before continuing',
        { targetCheck:point?.rejected || 'unknown', pressSent:false, next:'inspect-current-page' });
      return point;
    };
    // For a known background tab the binding itself is the first full hit
    // test. Resolve it again after moving, before sending any button event.
    const { x, y, hover, ref } = background ? first : await measure('button-precheck', hit);
    const reuse = hover && ref && previous?.ref === ref && previous.x === x && previous.y === y &&
      performance.now() - previous.at < 30000;
    remaining();
    if (!reuse) {
      await measure('button-move',()=>page.mouse.move(x,y));
      await new Promise(resolve => setTimeout(resolve, 45));
    } else if (background) await new Promise(resolve => setTimeout(resolve, 32));
    const current = await measure('button-recheck',hit);
    if (reuse && !current.hover) throw fail('STALE_OBSERVATION', 'Pointer left the button before dispatch');
    remaining();
    // mouse.click would send another move after the final hit test, possibly
    // triggering a new hover handler. No other command can use this page
    // during dispatch. Release even if Chrome loses the down acknowledgement.
    try {
      try { await measure('button-down',()=>page.mouse.down()); }
      finally { await measure('button-up',()=>page.mouse.up()); }
    } catch {
      throw fail('ACTION_FAILED', 'Mouse acknowledgement lost; inspect the current page without replay', {
        doNotReplay:true, next:'inspect-current-page', deliveryUncertain:true
      });
    }
    if (ref && current.ref === ref && current.hover) positions.set(page, { ref, x, y, at: performance.now() });
    return true;
  } finally {
    if (!background) await binding.evaluate(s => { if (s) cancelAnimationFrame(s.raf); }).catch(() => {});
    await binding.dispose().catch(() => {});
  }
}
