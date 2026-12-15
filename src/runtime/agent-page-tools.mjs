import { createHash, randomUUID } from 'node:crypto';
import { isSensitiveKey, sensitiveTextRules } from '../lib/redaction.mjs';

const TEXT_RULES = sensitiveTextRules();
const ATTRIBUTES = new Set(['href', 'src', 'alt', 'title', 'aria-label']);
const PRIVATE_ELEMENTS = 'input,textarea,select,[contenteditable],[data-sensitive],[data-private]';
const EMBEDDED_ELEMENTS = 'iframe,frame,object,embed,fencedframe';
const PRINT_PRIVATE = '[data-sensitive],[data-private],input[type="password" i],input[autocomplete~="current-password" i],input[autocomplete~="new-password" i],input[autocomplete~="one-time-code" i]';
const CAPTURE_TTL_MS = 30_000;
const MAX_CAPTURE_BYTES = 400 * 1024;
const MAX_FULL_HEIGHT = 4096;
const MAX_FULL_AREA = 4 * 1024 * 1024;
const MAX_PDF_BYTES = 4 * 1024 * 1024;
const PDF_CHUNK_BYTES = 64 * 1024;
const PAPER = { A4: [210 / 25.4, 297 / 25.4], Letter: [8.5, 11] };

function toolError(code, message) { return Object.assign(new Error(message), { code }); }
function size(value, fallback, min, max, field) {
  if (value === undefined) value = fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw toolError('INVALID_PAGE_TOOL', `${field} must be an integer from ${min} to ${max}`);
  return value;
}
function css(value, name = 'selector') {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || value.includes('>>')) throw toolError('INVALID_PAGE_TOOL', `${name} must be a CSS selector of 1–500 characters`);
  return value;
}

function viewportClip(rect, scene) {
  if (!rect || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key])) || rect.width <= 0 || rect.height <= 0) {
    throw toolError('INVALID_CAPTURE_REGION', 'Capture clip needs finite x/y and positive width/height');
  }
  const x = Math.max(0, Math.floor(rect.x)), y = Math.max(0, Math.floor(rect.y));
  const right = Math.min(scene.width, Math.ceil(rect.x + rect.width)), bottom = Math.min(scene.height, Math.ceil(rect.y + rect.height));
  if (right <= x || bottom <= y) throw toolError('CAPTURE_REGION_NOT_VISIBLE', 'Capture region does not intersect the current viewport');
  return { x, y, width: right - x, height: bottom - y };
}

function jpegDimensions(image) {
  if (image[0] === 255 && image[1] === 216) for (let offset = 2; offset + 8 < image.length;) {
    if (image[offset++] !== 255) break;
    const marker = image[offset++], length = image.readUInt16BE(offset);
    if (length < 2 || offset + length > image.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 7) {
      return { width: image.readUInt16BE(offset + 5), height: image.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  throw toolError('CAPTURE_UNAVAILABLE', 'Browser did not produce a valid JPEG');
}

function pngDimensions(image) {
  if (image.length < 24 || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || image.subarray(12, 16).toString() !== 'IHDR') {
    throw toolError('CAPTURE_UNAVAILABLE', 'Browser did not produce a valid PNG');
  }
  return { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
}

const imageDigest = image => createHash('sha256').update(image).digest('hex');

// Playwright clips against the original window surface when a native window
// keeps that surface and CDP independently overrides its layout viewport.
// For that case, protect the direct CDP screenshot with a temporary stylesheet
// that paints no sensitive controls or embedded frame content.
function nativeCaptureMask({ key, token, selector, action }) {
  const state = window[key];
  if (!state) return false;
  state.masks ??= new Map();
  const prior = state.masks.get(token);
  if (action === 'remove') {
    if (prior) for (const root of prior.roots) root.adoptedStyleSheets = root.adoptedStyleSheets.filter(sheet => sheet !== prior.sheet);
    state.masks.delete(token);
    return true;
  }
  const roots = [document];
  let inspected = 0;
  for (const root of roots) for (const node of root.querySelectorAll('*')) {
    if (++inspected > 15_000 || roots.length > 160) return false;
    if (node.shadowRoot) roots.push(node.shadowRoot);
  }
  if (action === 'verify') {
    return Boolean(prior && roots.every(root => root.adoptedStyleSheets.includes(prior.sheet) &&
      [...root.querySelectorAll(selector)].every(node => getComputedStyle(node).opacity === '0')));
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`${selector}{opacity:0!important;animation:none!important;transition:none!important}`);
  state.masks.set(token, { roots, sheet });
  for (const root of roots) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  return roots.every(root => [...root.querySelectorAll(selector)].every(node => getComputedStyle(node).opacity === '0'));
}

// The screenshot alone cannot detect an invisible hit interceptor. Pin the
// bounded geometry and pointer behavior in the painted region as well.
function hitLayout({ key, rect }) {
  const state = window[key];
  if (!state) return null;
  state.nodeIds ??= new WeakMap();
  state.nodeId ??= 0;
  const rows = [];
  let inspected = 0;
  const visit = root => {
    for (const element of root.querySelectorAll('*')) {
      if (++inspected > 5000 || rows.length > 1400) return false;
      if (element.localName === 'x-pw-glass' || window[state.cursorKey]?.ownedHosts?.has(element)) continue;
      const box = element.getBoundingClientRect();
      if (box.right > rect.x && box.bottom > rect.y && box.left < rect.x + rect.width && box.top < rect.y + rect.height) {
        if (!state.nodeIds.has(element)) state.nodeIds.set(element, ++state.nodeId);
        const style = getComputedStyle(element);
        rows.push([state.nodeIds.get(element), box.x, box.y, box.width, box.height, style.pointerEvents, style.visibility,
          style.display, style.zIndex, style.transform, style.clipPath, style.overflowX, style.overflowY, style.borderRadius]);
      }
      if (element.shadowRoot && !visit(element.shadowRoot)) return false;
    }
    return true;
  };
  return visit(document) ? rows : null;
}

async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(toolError('PDF_TIMEOUT', 'PDF printing exceeded its time limit')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// Runs in Chromium. Return only bounded, sanitized plain data from the selected DOM.
function collect(elements, { mode, fields, offset, maxRows, maxChars, rules, privateElements, address, publicOnly }) {
  if (location.href !== address) return { error: 'STALE_EXTRACTION' };
  const redact = rules.map(({ source, flags, replacement }) => [new RegExp(source, flags), replacement]);
  const excluded = `${privateElements},script,style,template,noscript,[hidden],[aria-hidden="true"]` +
    (publicOnly?',dialog,[role=dialog],[aria-modal=true],[role=alertdialog]':'');
  let truncated = false;
  const visible = node => !node.closest(excluded) && node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
  const clean = (text, bound = 700) => {
    if (!text) return '';
    if (text.length > 32_768) { truncated = true; return '[text omitted: too large]'; }
    for (const [pattern, replacement] of redact) text = text.replace(pattern, replacement);
    text = text.replace(/\s+/gu, ' ').trim();
    if (text.length > bound) { truncated = true; return text.slice(0, bound); }
    return text;
  };
  const textOf = node => {
    if (!node || !visible(node)) return null;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const pieces = [];
    let length = 0, visits = 0;
    for (let part; (part = walker.nextNode());) {
      if (++visits > 400 || length + part.length > 32_768) { truncated = true; return '[text omitted: too large]'; }
      const owner = part.parentElement;
      if (!owner || owner.closest(excluded) || getComputedStyle(owner).display === 'none' || getComputedStyle(owner).visibility !== 'visible' || !owner.getClientRects().length) continue;
      length += part.length;
      pieces.push(part.nodeValue);
    }
    const text=clean(pieces.join(''));
    // A verified heading read uses rendered text. Only adopt a provable CSS
    // transform of the already-filtered heading, never arbitrary descendant text.
    if(publicOnly && mode==='article' && /^H[1-6]$/u.test(node.tagName) && text && text.length<=160 &&
       !/redacted|text omitted/iu.test(text) && !node.querySelector(excluded)) {
      const transform=getComputedStyle(node).textTransform;
      const expected=transform==='uppercase'?text.toUpperCase():transform==='lowercase'?text.toLowerCase():null;
      if(expected && clean(node.innerText)===expected)return expected;
    }
    return text;
  };
  const attributeOf = (node, attribute) => {
    if (!node || !visible(node)) return null;
    const value = node.getAttribute(attribute);
    if (value === null) return null;
    if (attribute !== 'href' && attribute !== 'src') return clean(value);
    try {
      const url = new URL(value, document.baseURI);
      if (!['http:', 'https:'].includes(url.protocol)) return null;
      url.username = ''; url.password = ''; url.search = ''; url.hash = '';
      return clean(url.href);
    } catch { return null; }
  };

  const render = cell => ({ text: textOf(cell), header: cell.tagName === 'TH' || ['columnheader', 'rowheader'].includes(cell.getAttribute('role')),
    rowSpan: cell.rowSpan ?? (Number(cell.getAttribute('aria-rowspan')) || 1), colSpan: cell.colSpan ?? (Number(cell.getAttribute('aria-colspan')) || 1),
    ...(['row', 'col', 'rowgroup', 'colgroup'].includes(cell.scope) ? { scope: cell.scope } : {}),
    ...(cell.id ? { id: clean(cell.id, 100) } : {}), ...(cell.headers ? { headers: clean(cell.headers, 250) } : {}) });
  let source = elements;
  let describe = node => Object.fromEntries(fields.map(({ name, selector, attribute }) => {
    const target = selector ? node.querySelector(selector) : node;
    return [name, attribute ? attributeOf(target, attribute) : textOf(target)];
  }));
  const metadata = { mode, offset };
  if (mode !== 'rows') {
    const visibleElements = elements.filter(visible);
    if (visibleElements.length !== 1) return { error: visibleElements.length ? 'AMBIGUOUS_EXTRACTION_SCOPE' : 'EXTRACTION_SCOPE_NOT_FOUND' };
    let root = visibleElements[0];
    // Prefer a single visible content landmark with a real title. A site
    // logo in the global header can be an h1 too. Legacy scopes are exact.
    if (publicOnly && mode === 'article' && root===document.body) {
      const mains=Array.from(root.querySelectorAll('main,[role="main"]')).filter(visible);
      if (mains.length===1 && Array.from(mains[0].querySelectorAll('h1,h2')).some(visible)) {
        root=mains[0];
        metadata.landmark='main';
      }
    }
    if (mode === 'table') {
      if (!root.matches('table,[role="table"],[role="grid"]')) return { error: 'EXTRACTION_SCOPE_NOT_TABLE' };
      metadata.caption = textOf(root.caption) || clean(root.getAttribute('aria-label')) || null;
      source = root.rows ?? root.querySelectorAll('[role="row"]');
      describe = row => {
        const cells = Array.from(row.cells ?? row.querySelectorAll(':scope > [role="cell"],:scope > [role="gridcell"],:scope > [role="columnheader"],:scope > [role="rowheader"]'));
        if (cells.length > 25) truncated = true;
        return { section: row.parentElement.tagName.toLowerCase(), cells: cells.slice(0, 25).map(render) };
      };
    } else {
      const heading = root.querySelector('h1,h2');
      metadata.title = textOf(heading) || null;
      source = root.querySelectorAll(publicOnly ? 'h1,h2,h3,h4,h5,h6,p,blockquote,li,pre,dt,dd' :
        'h1,h2,h3,h4,h5,h6,p,blockquote,li');
      if (publicOnly && mode==='article') {
        // Nested navigation and TOCs can consume hundreds of rows before
        // the article. Keep ordinary lists and visible examples in DOM order.
        if(source.length<=5000) source=Array.from(source).filter(n=>
          !n.closest('nav,[role=navigation],footer,[role=contentinfo]') &&
          !(n.tagName==='LI' && n.querySelector('li,pre,p')) &&
          !(n.tagName==='LI' && n.querySelector('a') && n.textContent.trim()===n.querySelector('a').textContent.trim()));
        // Find the content title before spending the row budget on a site menu.
        // Keep the same order on every page of the bounded extraction.
        const titles=Array.from(root.querySelectorAll('h1')).filter(h=>visible(h) &&
          !h.closest('nav,footer,[role="navigation"],[role="contentinfo"]') && textOf(h));
        if (!titles.length && metadata.landmark==='main') {
          const outside=Array.from(document.querySelectorAll('h1')).filter(h=>visible(h) &&
            !h.closest('nav,footer,[role="navigation"],[role="contentinfo"]') &&
            textOf(h)?.length>1 && document.title.toLowerCase().includes(textOf(h).toLowerCase()));
          if(outside.length===1 && !root.contains(outside[0]))titles.push(outside[0]);
        }
        if (titles.length && titles.length<=8 && source.length<5000) {
          source=[...titles,...Array.from(source).filter(n=>!titles.includes(n))];
          metadata.title=textOf(titles[0]);
        }
      }
      if (!source.length && !(publicOnly && root.querySelector('h1,h2,h3,h4,h5,h6,p,blockquote,li,pre,dt,dd'))) source = [root];
      // Bind evidence to the preceding section *within* its card/section,
      // before pagination. Never borrow a title from the preceding card.
      const sections=new WeakMap(), titles=new WeakMap();
      if(publicOnly && source.length<=5000) {
        const recent=new WeakMap();
        for(const node of source) {
          const owner=node.closest('article,section,li,[role="listitem"],[role="region"],[data-card],tr,details') || root;
          if(/^H[1-6]$/.test(node.tagName)) {
            if(!visible(node))continue;
            if(node.tagName==='H1')recent.delete(owner);
            else recent.set(owner,node);
          } else if(node.tagName==='P' && owner.tagName==='LI' && node.parentElement===owner) {
            recent.set(owner,node);
          } else if(recent.has(owner)) {
            const label=recent.get(owner);
            if(label.tagName!=='P' || node.tagName==='PRE' && visible(label)) sections.set(node,label);
          }
        }
      }
      describe = node => {
        const heading=/^H[1-6]$/.test(node.tagName);
        const record={type:heading?'heading':'text',...(publicOnly && node.tagName==='PRE' && {example:true}),
          ...(publicOnly && node.tagName==='H1' && node.closest('main,[role=main]') && {inMain:true}),
          ...(heading && {level:Number(node.tagName[1])}),text:textOf(node)};
        const label=sections.get(node);
        if(label) {
          if(!titles.has(label))titles.set(label,textOf(label));
          const title=titles.get(label);
          if(title && title.length<=120 && !/redacted|text omitted|[@<>]/iu.test(title) &&
            (label.tagName!=='P' || /[:：]$/u.test(title))) record.section=title;
        }
        return record;
      };
    }
  }
  const records = [];
  let next = Math.min(offset, source.length);
  // Bound selections considered as well as results, including hidden elements and empty pages.
  const end = Math.min(next + 250, source.length);
  let used = JSON.stringify(metadata).length + 120;
  for (; next < end && records.length < maxRows; next++) {
    const node = source[next];
    if (!visible(node)) continue;
    const record = describe(node);
    const cost = JSON.stringify(record).length + 1;
    if (used + cost > maxChars) {
      if (!records.length) return { error: 'EXTRACTION_RECORD_TOO_LARGE' };
      break;
    }
    records.push(record);
    used += cost;
  }
  return { ...metadata, records, matched: source.length, truncated: truncated || next < source.length,
    ...(next < source.length ? { nextOffset: next } : {}) };
}

function pageScene({ key, seed, cursorKey, selector, point, deepHit, privateElements, embeddedElements, ownerMarker, cleanup }) {
  let state = window[key];
  if (cleanup) {
    if (state) { state.observer.disconnect(); document.removeEventListener('scroll', state.scroll, true); delete window[key]; }
    return;
  }
  if (!state) {
    state = { documentId: seed, revision: 0 };
    const decoration = node => Boolean(window[state.cursorKey]?.ownedHosts?.has(node)) || node.nodeName?.toLowerCase() === 'x-pw-glass';
    const update = records => {
      if (records.some(record => record.attributeName !== ownerMarker && !decoration(record.target) && (record.type !== 'childList' || [...record.addedNodes, ...record.removedNodes].some(node => !decoration(node))))) state.revision++;
    };
    state.observer = new MutationObserver(update);
    state.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    state.drain = () => update(state.observer.takeRecords());
    state.scroll = () => { state.revision++; };
    document.addEventListener('scroll', state.scroll, true);
    window[key] = state;
  }
  state.cursorKey = cursorKey;
  state.drain();
  const view = window.visualViewport;
  const scene = { documentId: state.documentId, revision: state.revision, url: location.href, origin: self.origin, width: innerWidth, height: innerHeight,
    scrollX, scrollY, pixelRatio: devicePixelRatio, visualX: view?.offsetLeft ?? 0, visualY: view?.offsetTop ?? 0, visualScale: view?.scale ?? 1 };
  if (point) {
    let hit = document.elementFromPoint(point.x, point.y);
    for (let depth = 0; deepHit && hit?.shadowRoot && depth < 12; depth++) {
      const deeper = hit.shadowRoot.elementFromPoint(point.x, point.y);
      if (!deeper || deeper === hit) break;
      hit = deeper;
    }
    scene.targetHit = Boolean(hit);
    for (let node = hit; node && scene.targetHit; node = node.getRootNode().host) {
      if (node.closest(`${privateElements},${embeddedElements}`)) scene.targetHit = false;
      if (deepHit) for (let ancestor = node; ancestor && scene.targetHit; ancestor = ancestor.parentElement) {
        if (getComputedStyle(ancestor).opacity === '0') scene.targetHit = false;
      }
    }
    if (selector !== undefined) {
      const targets = document.querySelectorAll(selector);
      scene.targetHit &&= targets.length === 1 && targets[0].contains(hit);
    }
    if (scene.targetHit) {
      state.nodeIds ??= new WeakMap(); state.nodeId ??= 0;
      if (!state.nodeIds.has(hit)) state.nodeIds.set(hit, ++state.nodeId);
      scene.hitNode = state.nodeIds.get(hit);
    }
  }
  return scene;
}

function frameOwnerBox(owner, { point, marker, token, op, privateElements } = {}) {
  if (op === 'remove') {
    if (owner.getAttribute(marker) === token) owner.removeAttribute(marker);
    return true;
  }
  if (!owner.isConnected || owner.getRootNode() !== document || owner.localName !== 'iframe') return null;
  // Only map a plain CSS-pixel translation. A transformed surface can show a
  // pixel from one place while Chromium sends input to a different one.
  for (let node = owner; node; node = node.parentElement) {
    const css = getComputedStyle(node);
    if (css.transform !== 'none' || css.scale !== 'none' || css.rotate !== 'none' || css.translate !== 'none' ||
        css.perspective !== 'none' || Number(css.zoom) !== 1 || css.visibility !== 'visible' || css.opacity === '0' || node.matches(privateElements)) return null;
    if (node === owner && [css.paddingTop, css.paddingLeft, css.paddingBottom, css.paddingRight].some(value => Number.parseFloat(value))) return null;
  }
  if (op === 'mark') { owner.setAttribute(marker, token); return true; }
  if (op === 'verify') return owner.getAttribute(marker) === token && document.querySelectorAll(`[${marker}="${token}"]`).length === 1;
  const bounds = owner.getBoundingClientRect();
  if (point && document.elementFromPoint(point.x, point.y) !== owner) return null;
  return { x: bounds.x + owner.clientLeft, y: bounds.y + owner.clientTop, width: owner.clientWidth, height: owner.clientHeight };
}

function afterMaskPaint() {
  return new Promise(resolve => {
    let update;
    // Occluded child frames can be throttled to one paint per second.
    // Require both real animation frames, never release an unverified mask.
    const deadline = setTimeout(() => { cancelAnimationFrame(update); resolve(false); }, 3000);
    update = requestAnimationFrame(() => {
      update = requestAnimationFrame(() => { clearTimeout(deadline); resolve(true); });
    });
  });
}

export function createAgentPageTools({ isPageAllowed = () => true, cursorKey, resolveTarget, captureWrapper, frameTools } = {}) {
  const captures = new Map();
  const viewports = new Map();
  const touched = new Map();
  const key = `__etm_page_tools_${randomUUID().replaceAll('-', '')}`;
  const ownerMarker = `data-etm-frame-mask-${randomUUID().replaceAll('-', '')}`;
  let disposed = false;
  const active = page => {
    if (disposed || !page || page.isClosed() || !isPageAllowed(page)) throw toolError('BROWSER_PAGE_UNAVAILABLE', 'Only the current authorized task page is available');
  };
  const unwatch = (page, entry) => {
    page.off('framenavigated', entry.navigate);
    page.off('frameattached', entry.changed);
    page.off('framedetached', entry.detached);
    page.off('close', entry.close);
  };
  const watch = page => {
    let entry = touched.get(page);
    if (!entry) {
      active(page);
      entry = { epoch: 0, frameEpoch: 0, scopes: new Set(), navigate: frame => {
        entry.frameEpoch++;
        if (frame === page.mainFrame()) entry.epoch++;
      }, changed: () => { entry.frameEpoch++; } };
      entry.detached = frame => { entry.scopes.delete(frame); entry.changed(); };
      entry.close = () => {
        unwatch(page, entry);
        touched.delete(page);
        entry.scopes.clear();
        revoke(page);
        const state = viewports.get(page);
        viewports.delete(page);
        state?.cdp?.detach().catch(() => {});
      };
      page.on('close', entry.close);
      page.on('framenavigated', entry.navigate);
      page.on('frameattached', entry.changed);
      page.on('framedetached', entry.detached);
      touched.set(page, entry);
    }
    return entry;
  };
  const scene = async (page, { scope = page, ...options } = {}) => {
    const watcher = watch(page);
    if (!options.cleanup) {
      if (scope !== page && scope.isDetached?.()) throw toolError('STALE_CAPTURE', 'Frame detached before capture');
      watcher.scopes.add(scope);
    }
    const value = await scope.evaluate(pageScene, { key, seed: randomUUID(), cursorKey, privateElements: PRIVATE_ELEMENTS, embeddedElements: EMBEDDED_ELEMENTS, ownerMarker, ...options });
    return { ...value, navigationEpoch: watcher.epoch };
  };
  const revoke = page => { for (const [id, entry] of captures) if (entry.page === page) captures.delete(id); };
  const assertScene = (before, after) => {
    if (Object.keys(before).some(property => before[property] !== after[property])) throw toolError('STALE_CAPTURE', 'Page, layout or scroll changed; take a fresh capture');
  };
  const imageOf = (page, { quality, clip, fullPage = false, native, frameId, format = 'jpeg', timeout = 5000 }) => {
    const selector = `${PRIVATE_ELEMENTS},${EMBEDDED_ELEMENTS}`;
    const settings = format === 'jpeg' ? { quality } : {};
    const takeNative = async () => {
      const { data } = await native.cdp.send('Page.captureScreenshot', { format, ...settings, fromSurface: true,
        captureBeyondViewport: true, clip: { ...clip, x: clip.x + native.scrollX, y: clip.y + native.scrollY, scale: 1 / native.pixelRatio } });
      return Buffer.from(data, 'base64');
    };
    const shot = frameId ? () => maskedFrameImage(page, frameId, native ? takeNative : () => page.screenshot({
      type: 'jpeg', quality, scale: 'css', caret: 'initial', timeout, clip
    })) : native ? async () => {
      const token = randomUUID();
      const mask = action => page.evaluate(nativeCaptureMask, { key, token, selector, action });
      try {
        if (!await mask('add')) throw toolError('CAPTURE_MASK_UNAVAILABLE', 'Could not safely hide private controls and embedded frames');
        const data = await takeNative();
        if (!await mask('verify')) throw toolError('CAPTURE_MASK_UNAVAILABLE', 'Private control masking changed during capture');
        return data;
      } finally { await mask('remove').catch(() => {}); }
    } : () => page.screenshot({ type: format, ...settings, scale: 'css', caret: 'initial', timeout, fullPage,
      ...(clip ? { clip } : {}), mask: [page.locator(selector)], maskColor: '#292929' });
    const protectedShot = !frameId && frameTools ? async () => {
      await frameTools.assertVisualPrivacy(page, undefined, cursorKey);
      const image = await shot();
      await frameTools.assertVisualPrivacy(page, undefined, cursorKey);
      return image;
    } : shot;
    return captureWrapper ? captureWrapper(page, protectedShot) : protectedShot();
  };
  async function hitLayoutDigest(page, rect) {
    const rows = await page.evaluate(hitLayout, { key, rect });
    return rows && imageDigest(JSON.stringify(rows));
  }
  function frameChain(page, frameId) {
    if (!frameTools || typeof frameId !== 'string' || !/^frm_[0-9a-f-]{36}$/u.test(frameId)) {
      throw toolError('INVALID_CAPTURE_REGION', 'Copy the exact frameId from the authorized frames list');
    }
    const target = frameTools.resolveFrame(page, { frameId });
    const scopes = [];
    for (let frame = target; frame && frame !== page.mainFrame(); frame = frame.parentFrame()) scopes.unshift(frame);
    if (!scopes.length || scopes.length > 5) throw toolError('CAPTURE_FRAME_UNSUPPORTED', 'Visual capture requires a child frame at depth 1–5');
    return [page, ...scopes];
  }
  async function visualRoute(page, frameId, point) {
    const frameEpoch = watch(page).frameEpoch;
    const scopes = frameChain(page, frameId);
    const docs = [], bounds = [];
    let offset = { x: 0, y: 0 };
    for (const [index, scope] of scopes.entries()) {
      if (index) {
        const owner = await scope.frameElement();
        let box;
        try { box = await owner.evaluate(frameOwnerBox, { privateElements: PRIVATE_ELEMENTS, point: point ? { x: point.x - offset.x, y: point.y - offset.y } : undefined }); }
        finally { await owner.dispose().catch(() => {}); }
        if (!box || !box.width || !box.height) throw toolError(point ? 'CAPTURE_TARGET_MISMATCH' : 'CAPTURE_FRAME_UNSUPPORTED', 'Frame geometry is unavailable or the frame is not the current unobstructed hit');
        offset = { x: offset.x + box.x, y: offset.y + box.y };
        bounds.push({ ...offset, width: box.width, height: box.height });
      }
      const doc = await scene(page, { scope });
      if (doc.origin === 'null' || doc.origin !== new URL(scope.url()).origin || doc.visualScale !== 1 || doc.visualX || doc.visualY) {
        throw toolError('CAPTURE_FRAME_UNSUPPORTED', 'Visual capture requires a proven nonopaque document without pinch zoom');
      }
      docs.push(doc);
    }
    if (frameEpoch !== watch(page).frameEpoch || frameChain(page, frameId).at(-1) !== scopes.at(-1)) throw toolError('STALE_CAPTURE', 'Frame tree changed; take a fresh capture');
    return { scopes, docs, bounds, offset, signature: JSON.stringify({ docs, bounds, frameEpoch }) };
  }
  async function maskedFrameImage(page, frameId, captureImage) {
    const scopes = frameChain(page, frameId);
    const epoch = watch(page).frameEpoch, token = randomUUID();
    const owners = [], masks = [];
    try {
      await frameTools.assertVisualPrivacy(page, frameId, cursorKey);
      for (const [index, scope] of scopes.entries()) {
        const child = scopes[index + 1];
        if (child) {
          const owner = await child.frameElement();
          owners.push(owner);
          if (!await owner.evaluate(frameOwnerBox, { marker: ownerMarker, token, privateElements: PRIVATE_ELEMENTS, op: 'mark' })) throw toolError('CAPTURE_MASK_UNAVAILABLE', 'Could not identify the allowed frame owner');
        }
        const selector = `${PRIVATE_ELEMENTS},:is(${EMBEDDED_ELEMENTS})${child ? `:not([${ownerMarker}="${token}"])` : ''}`;
        const mask = action => scope.evaluate(nativeCaptureMask, { key, token, selector, action });
        masks.push(mask);
        if (!await mask('add')) throw toolError('CAPTURE_MASK_UNAVAILABLE', 'Could not hide private controls and unrelated frames');
      }
      const verify = async () => {
        if (epoch !== watch(page).frameEpoch || frameChain(page, frameId).at(-1) !== scopes.at(-1) ||
          !(await Promise.all(owners.map(owner => owner.evaluate(frameOwnerBox, { marker: ownerMarker, token, privateElements: PRIVATE_ELEMENTS, op: 'verify' })))).every(Boolean) ||
          !(await Promise.all(masks.map(mask => mask('verify')))).every(Boolean)) throw toolError('CAPTURE_MASK_UNAVAILABLE', 'Frame or privacy masks changed during capture');
      };
      await verify();
      // The OOPIF can still hold the previous compositor surface even after
      // CSS style verification. A synchronous read of opacity alone isn't a paint.
      if (!(await Promise.all(scopes.map(scope => scope.evaluate(afterMaskPaint)))).every(Boolean)) {
        throw toolError('CAPTURE_MASK_UNAVAILABLE', 'Could not verify a freshly painted frame surface');
      }
      await verify();
      const image = await captureImage();
      await frameTools.assertVisualPrivacy(page, frameId, cursorKey);
      await verify();
      return image;
    } finally {
      await Promise.allSettled(masks.map(mask => mask('remove')));
      await Promise.allSettled(owners.map(async owner => {
        try { await owner.evaluate(frameOwnerBox, { marker: ownerMarker, token, op: 'remove' }); }
        finally { await owner.dispose(); }
      }));
    }
  }
  async function frameLayout(route, rect) {
    const rows = await Promise.all(route.scopes.map((scope, index) => {
      const anchor = route.bounds[index - 1] ?? { x: 0, y: 0 };
      return scope.evaluate(hitLayout, { key, rect: { ...rect, x: rect.x - anchor.x, y: rect.y - anchor.y } });
    }));
    return rows.every(Boolean) ? imageDigest(JSON.stringify(rows)) : null;
  }
  function frameCrop(route, viewport, clip) {
    const leaf = route.docs.at(-1);
    const local = clip === undefined ? { x: 0, y: 0, width: leaf.width, height: leaf.height } : viewportClip(clip, leaf);
    const limits = [{ x: 0, y: 0, width: viewport.width, height: viewport.height }, ...route.bounds,
      { ...local, x: route.offset.x + local.x, y: route.offset.y + local.y }];
    const x = Math.ceil(Math.max(...limits.map(box => box.x)));
    const y = Math.ceil(Math.max(...limits.map(box => box.y)));
    const width = Math.floor(Math.min(...limits.map(box => box.x + box.width))) - x;
    const height = Math.floor(Math.min(...limits.map(box => box.y + box.height))) - y;
    if (width <= 0 || height <= 0) throw toolError('CAPTURE_REGION_NOT_VISIBLE', 'The requested frame crop is outside the visible viewport');
    return { x, y, width, height };
  }
  async function confirmFrameHit(page, entry, point, proof) {
    const check = async () => {
      const route = await visualRoute(page, entry.frameId, point);
      if (route.signature !== entry.frameSignature) throw toolError('STALE_CAPTURE', 'Frame, layout or scroll changed; take a fresh capture');
      if (!entry.hitLayout || await frameLayout(route, entry.rect) !== entry.hitLayout) throw toolError('CAPTURE_TARGET_MISMATCH', 'Frame hit geometry changed; take a fresh capture');
      const local = { x: point.x - route.offset.x, y: point.y - route.offset.y };
      const hit = await scene(page, { scope: route.scopes.at(-1), point: local, deepHit: true });
      assertScene(route.docs.at(-1), hit);
      if (!hit.targetHit || !hit.hitNode) throw toolError('CAPTURE_TARGET_MISMATCH', 'Frame hit is private, blocked or points to another embedded document');
      return hit.hitNode;
    };
    const cacheKey = `${point.x}:${point.y}`;
    const first = await check();
    const prior = entry.hits.get(cacheKey);
    if (proof === 'hit' && prior !== undefined) {
      active(page);
      if (watch(page).frameEpoch !== entry.frameEpoch || prior !== first) {
        throw toolError('CAPTURE_TARGET_MISMATCH', 'The captured frame hit changed');
      }
      return;
    }
    if (imageDigest(await imageOf(page, entry)) !== entry.digest) throw toolError('STALE_CAPTURE_PAINT', 'Captured frame content changed; take a fresh capture');
    // A clipped raster temporarily changes Chrome's compositor surface. An
    // OOPIF can still have valid DOM geometry while its input surface is
    // being restored. Wait for the unmasked frame chain to paint *before*
    // the final route/layout/hit check, never after it or by replaying input.
    const scopes = frameChain(page, entry.frameId);
    if (!(await Promise.all(scopes.map(scope => scope.evaluate(afterMaskPaint)))).every(Boolean)) {
      throw toolError('CAPTURE_TARGET_MISMATCH', 'Could not verify a restored frame surface before input');
    }
    const last = await check();
    active(page);
    if (watch(page).frameEpoch !== entry.frameEpoch || first !== last || entry.hits.has(cacheKey) && entry.hits.get(cacheKey) !== last) {
      throw toolError('CAPTURE_TARGET_MISMATCH', 'The captured frame hit changed');
    }
    if (entry.hits.size < 32) entry.hits.set(cacheKey, last);
  }
  async function targetBounds(page, target) {
    const locator = target?.selector !== undefined
      ? page.locator(`css=${css(target.selector, 'target selector')}`)
      : await resolveTarget?.(page, target);
    if (!locator || await locator.count() !== 1 || !await locator.evaluate(element => element.ownerDocument.defaultView === window.top, undefined, { timeout: 1500 })) {
      throw toolError('CAPTURE_TARGET_UNAVAILABLE', 'Capture needs one currently observed target in the top page');
    }
    const bounds = await locator.boundingBox({ timeout: 1500 });
    if (!bounds) throw toolError('CAPTURE_REGION_NOT_VISIBLE', 'The capture target is not displayed');
    // A fractional Windows scale can report 15.999999 instead of 16.
    // Rounding outwards would include a neighboring control's hover paint.
    // Clip target captures to the rendered pixel edges; explicit clips keep
    // their outward rounding. Never exclude a visible full target pixel.
    const x = Math.round(bounds.x), y = Math.round(bounds.y);
    const width = Math.round(bounds.x + bounds.width) - x;
    const height = Math.round(bounds.y + bounds.height) - y;
    return width && height ? { x, y, width, height } : bounds;
  }
  async function confirmVisualHit(page, entry, point, proof) {
    if (!entry.hitLayout || await hitLayoutDigest(page, entry.rect) !== entry.hitLayout) {
      throw toolError('CAPTURE_TARGET_MISMATCH', 'Captured hit geometry changed or is too complex; take a smaller fresh capture or use an exact target');
    }
    const session = await page.context().newCDPSession(page);
    try {
      const { frameTree } = await session.send('Page.getFrameTree');
      const readHit = async () => {
        const hit = await session.send('DOM.getNodeForLocation', {
          x: Math.floor(point.x + entry.scene.scrollX), y: Math.floor(point.y + entry.scene.scrollY),
          includeUserAgentShadowDOM: false, ignorePointerEventsNone: false
        });
        if (!Number.isInteger(hit.backendNodeId) || hit.frameId !== frameTree?.frame?.id) {
          throw toolError('CAPTURE_TARGET_MISMATCH', 'Browser hit must be a node in this authorized top-page document');
        }
        return hit.backendNodeId;
      };
      const first = await readHit(), pointKey = `${point.x}:${point.y}`;
      const prior = entry.hits.get(pointKey);
      if (proof === 'hit' && prior !== undefined) {
        if (prior !== first) throw toolError('CAPTURE_TARGET_MISMATCH', 'Browser hit changed since the visual point was bound');
        return;
      }
      const image = await imageOf(page, entry);
      if (imageDigest(image) !== entry.digest) throw toolError('STALE_CAPTURE_PAINT', 'Captured visual content changed; take a fresh capture');
      const last = await readHit();
      if (first !== last || entry.hits.has(pointKey) && entry.hits.get(pointKey) !== last || await hitLayoutDigest(page, entry.rect) !== entry.hitLayout) {
        throw toolError('CAPTURE_TARGET_MISMATCH', 'Browser hit changed since the visual point was bound');
      }
      if (entry.hits.size < 32) entry.hits.set(pointKey, last);
    } finally { await session.detach().catch(() => {}); }
  }
  async function restore(page, state) {
    if (state.cdp) {
      try { await state.cdp.send('Emulation.clearDeviceMetricsOverride'); }
      finally { await state.cdp.detach().catch(() => {}); }
    } else if (!page.isClosed()) await page.setViewportSize(state.original);
  }

  return {
    setCursorKey(value) { cursorKey = value; },
    setTargetResolver(value) { resolveTarget = value; },
    setCaptureWrapper(value) { captureWrapper = value; },
    // Only the one locked re-read following a title-only public article.
    // No polling in the Manager, no renderer data returned. The subsequent
    // extraction still rechecks the page and applies all privacy filters.
    async waitForBody(page,url) {
      active(page);
      await page.evaluate(({url,privateElements})=>{
        const root=document.querySelector('main,[role=main]') || document.body;
        if(!root || location.href!==url)return;
        const ready=()=>{
          if(location.href!==url || !root.isConnected)return true;
          const nodes=root.querySelectorAll('p,pre,blockquote,dt,dd,li');
          for(let i=0;i<Math.min(100,nodes.length);i++){
            const n=nodes[i];
            if(!n.closest(privateElements+',nav,footer,[role=navigation],[aria-hidden=true],[hidden]') &&
              n.getClientRects().length && n.textContent.trim().length>3)return true;
          }
          return false;
        };
        return new Promise(resolve=>{
          let scheduled;
          function finish(){
            observer.disconnect();
            clearTimeout(deadline);
            clearTimeout(scheduled);
            resolve();
          }
          const settle=()=>{
            clearTimeout(scheduled);
            scheduled=setTimeout(()=>{if(ready())finish();},175);
          };
          const observer=new MutationObserver(settle);
          const deadline=setTimeout(finish,1800);
          observer.observe(root,{childList:true,subtree:true,characterData:true});
          settle();
        });
      },{url,privateElements:PRIVATE_ELEMENTS});
      active(page);
    },
    async extract(page, { mode, selector, fields = [], offset, maxRows, maxChars, publicOnly } = {}) {
      active(page);
      if (!['rows', 'table', 'article'].includes(mode)) throw toolError('INVALID_PAGE_TOOL', 'Extraction mode must be rows, table or article');
      if (mode === 'rows') {
        css(selector);
        if (!Array.isArray(fields) || !fields.length || fields.length > 16 || new Set(fields.map(field => field?.name)).size !== fields.length) throw toolError('INVALID_PAGE_TOOL', 'Rows require 1–16 uniquely named fields');
        for (const field of fields) {
          if (!field || typeof field.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(field.name) || isSensitiveKey(field.name) || ['constructor', 'prototype'].includes(field.name)) throw toolError('INVALID_PAGE_TOOL', 'Field names must be safe identifiers');
          if (field.selector !== undefined) css(field.selector, 'field selector');
          if (field.attribute !== undefined && !ATTRIBUTES.has(field.attribute)) throw toolError('INVALID_PAGE_TOOL', 'Attribute is not available for extraction');
        }
      } else if (selector !== undefined) css(selector);
      const limits = { offset: size(offset, 0, 0, 10_000, 'offset'), maxRows: size(maxRows, 20, 1, 50, 'maxRows'), maxChars: size(maxChars, 12_000, 1_000, 32_000, 'maxChars') };
      try {
        const address = page.url();
        const watcher = watch(page), epoch = watcher.epoch;
        if (!selector && mode === 'article') selector = await page.locator('css=article:visible').count() ? 'article' : 'main,[role="main"]';
        const result = await page.locator(`css=${selector ?? 'table,[role="table"],[role="grid"]'}`).evaluateAll(collect,
          { mode, fields, ...limits, privateElements: PRIVATE_ELEMENTS, rules: TEXT_RULES, address, publicOnly });
        active(page);
        if (address !== page.url() || epoch !== watcher.epoch) throw toolError('STALE_EXTRACTION', 'The page changed during extraction');
        if (result.error) throw toolError(result.error, 'Extraction could not return an unambiguous bounded result');
        return result;
      } catch (error) { throw error.code ? error : toolError('EXTRACTION_UNAVAILABLE', 'CSS scope or page is unavailable for extraction'); }
    },
    async viewport(page, { width, height, reset = false } = {}) {
      active(page);
      const configured = Boolean(reset || width !== undefined || height !== undefined);
      if (typeof reset !== 'boolean' || (reset && (width !== undefined || height !== undefined)) || (width === undefined) !== (height === undefined)) throw toolError('INVALID_PAGE_TOOL', 'Set both viewport dimensions or request reset');
      if (width !== undefined) { size(width, undefined, 240, 1920, 'width'); size(height, undefined, 240, 1440, 'height'); }
      let state = viewports.get(page);
      if (configured) revoke(page);
      if (reset && state) { await restore(page, state); viewports.delete(page); state = undefined; }
      else if (width !== undefined) {
        if (!state) {
          watch(page);
          state = { original: page.viewportSize() };
          if (!state.original) {
            state.cdp = await page.context().newCDPSession(page);
            try { active(page); }
            catch (error) { await state.cdp.detach().catch(() => {}); throw error; }
          }
          viewports.set(page, state);
        }
        if (state.cdp) await state.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false, dontSetVisibleSize: true });
        else await page.setViewportSize({ width, height });
        state.requested = { width, height };
      }
      const actual = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      return { ...actual, requested: state?.requested ?? null };
    },
    async capture(page, { quality, clip, selector, target, frameId, fullPage = false } = {}, { evidencePng = false } = {}) {
      active(page);
      quality = size(quality, 55, 30, 75, 'quality');
      if (typeof fullPage !== 'boolean' || [clip !== undefined, selector !== undefined, target !== undefined, fullPage].filter(Boolean).length > 1 ||
          (target !== undefined && (!target || typeof target !== 'object' || Array.isArray(target)))) {
        throw toolError('INVALID_CAPTURE_REGION', 'Specify at most one of clip, selector, observed target or fullPage');
      }
      if (frameId !== undefined && (fullPage || selector !== undefined || target !== undefined)) {
        throw toolError('INVALID_CAPTURE_REGION', 'Frame captures use the exact frameId and an optional frame-local clip');
      }
      const epoch = watch(page).epoch, address = page.url();
      // Flush a pending resize/scroll event before binding the image. A hidden
      // task tab may throttle animation frames, so never wait on one alone.
      // Out-of-process children dispatch scroll in their own rendering cycles.
      // Flush each authorized document before taking the first signature.
      const scopes = frameId === undefined ? [page] : frameChain(page, frameId);
      await Promise.all(scopes.map(scope => scope.evaluate(() => new Promise(resolve => {
        const frame = requestAnimationFrame(() => { clearTimeout(timeout); resolve(); });
        const timeout = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, 100);
      }))));
      const before = await scene(page);
      if (before.navigationEpoch !== epoch || before.url !== address) throw toolError('STALE_CAPTURE', 'Page changed before capture; take a fresh capture');
      if (selector !== undefined || target !== undefined) clip = await targetBounds(page, target ?? { selector });
      const nativeViewport = viewports.get(page);
      const native = nativeViewport?.cdp ? { cdp: nativeViewport.cdp, pixelRatio: before.pixelRatio, scrollX: before.scrollX, scrollY: before.scrollY } : undefined;
      // Fractional OS DPI can round JS innerWidth to one CSS pixel larger
      // than the explicit layout metrics. Exclude this incomplete edge pixel.
      const viewport = nativeViewport?.requested ? { width: Math.min(before.width, nativeViewport.requested.width), height: Math.min(before.height, nativeViewport.requested.height) } : before;
      if (viewport.width > 1920 || viewport.height > 1440 || before.visualScale !== 1 || before.visualX || before.visualY) throw toolError('CAPTURE_VIEWPORT_UNSUPPORTED', 'Set a viewport at or below 1920 × 1440, without pinch zoom');
      const route = frameId !== undefined ? await visualRoute(page, frameId) : undefined;
      const frameEpoch = watch(page).frameEpoch;
      const region = route ? frameCrop(route, viewport, clip) : clip === undefined ? undefined : viewportClip(clip, viewport);
      const rect = region ?? { x: 0, y: 0, width: viewport.width, height: viewport.height };
      let documentRect;
      if (fullPage) {
        const bounds = await page.evaluate(() => ({ width: Math.max(innerWidth, document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
          height: Math.max(innerHeight, document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0) }));
        if (bounds.width > 1920 || bounds.height > MAX_FULL_HEIGHT || bounds.width * bounds.height > MAX_FULL_AREA) {
          throw toolError('CAPTURE_TOO_LARGE', 'Full-page evidence is too large; choose a viewport or crop');
        }
        documentRect = { x: -before.scrollX, y: -before.scrollY, ...bounds };
      }
      const layout = fullPage || evidencePng ? null : route ? await frameLayout(route, rect) : await hitLayoutDigest(page, rect);
      if (route && !layout) throw toolError('CAPTURE_FRAME_UNSUPPORTED', 'Frame layout is too complex to bind to pixels safely');
      const image = await imageOf(page, { quality, clip: fullPage ? (native ? documentRect : undefined) : rect, fullPage, native, frameId,
        // Give a hidden renderer time to rasterize the initial image, never
        // relax the two immediate pre-click checks or remove their masks.
        timeout: 10000, format: evidencePng ? 'png' : 'jpeg' });
      active(page);
      assertScene(before, await scene(page));
      if (image.length > (evidencePng ? 5 * 1024 * 1024 : MAX_CAPTURE_BYTES)) throw toolError('CAPTURE_TOO_LARGE', 'Choose a smaller screenshot region or reduce JPEG quality');
      if (evidencePng) return { mimeType: 'image/png', data: image.toString('base64'), ...pngDimensions(image), actionable: false };
      const { width, height } = jpegDimensions(image);
      if (fullPage) {
        if (width > 1920 || height > MAX_FULL_HEIGHT || width * height > MAX_FULL_AREA) throw toolError('CAPTURE_TOO_LARGE', 'Full-page evidence exceeded its bound');
        return { mimeType: 'image/jpeg', data: image.toString('base64'), width, height, fullPage: true, actionable: false };
      }
      if (width !== rect.width || height !== rect.height) throw toolError('CAPTURE_VIEWPORT_UNSUPPORTED', `Screenshot was ${width} × ${height}; capture expected ${rect.width} × ${rect.height} CSS pixels`);
      const after = route ? await visualRoute(page, frameId) : undefined;
      if (route && after.signature !== route.signature) throw toolError('STALE_CAPTURE', 'Frame changed during capture');
      const stableLayout = layout && layout === (after ? await frameLayout(after, rect) : await hitLayoutDigest(page, rect)) ? layout : null;
      assertScene(before, await scene(page));
      active(page);
      while (captures.size >= 12) captures.delete(captures.keys().next().value);
      const captureId = `capture_${randomUUID().replaceAll('-', '')}`;
      captures.set(captureId, { page, scene: before, rect, clip: rect, quality, native, frameId, frameSignature: route?.signature, frameEpoch,
        digest: imageDigest(image), hitLayout: stableLayout, hits: new Map(), expiresAt: Date.now() + CAPTURE_TTL_MS });
      return { captureId, mimeType: 'image/jpeg', data: image.toString('base64'), width, height, visualCoordinates: Boolean(stableLayout),
        ...(region ? { clip: region } : {}), ...(route ? { frameId } : {}) };
    },
    async pdf(page, { format = 'A4', landscape = false, printBackground = false } = {}) {
      active(page);
      if (typeof format !== 'string' || !Object.hasOwn(PAPER, format) || typeof landscape !== 'boolean' || typeof printBackground !== 'boolean') {
        throw toolError('INVALID_PAGE_TOOL', 'PDF requires A4 or Letter paper and boolean landscape/printBackground options');
      }
      const deadline = Date.now() + 20_000;
      const bounded = promise => within(promise, Math.max(1, deadline - Date.now()));
      const before = await bounded(scene(page));
      const origin = new URL(before.url).origin;
      const verifyPrintable = async () => {
        const main = page.mainFrame(), frames = page.frames();
        if (frames.length > 32 || frames.some(frame => frame !== main && (origin === 'null' || new URL(frame.url()).origin !== origin))) {
          throw toolError('PDF_FRAME_UNSUPPORTED', 'PDF cannot include cross-origin or uninspectable frames');
        }
        // A screen-hidden credential node could become visible under site print
        // CSS. Reject it rather than mutating the page or relying on screen style.
        if ((await bounded(Promise.all(frames.map(frame => frame.locator(PRINT_PRIVATE).count())))).some(Boolean)) {
          throw toolError('PDF_PRIVATE_CONTENT', 'PDF is unavailable while the page contains a password, verification code or private field');
        }
      };
      let session, handle;
      try {
        await verifyPrintable();
        active(page);
        assertScene(before, await bounded(scene(page)));
        session = await bounded(page.context().newCDPSession(page));
        const [paperWidth, paperHeight] = PAPER[format];
        const printed = await bounded(session.send('Page.printToPDF', {
          landscape, displayHeaderFooter: false, printBackground, paperWidth, paperHeight, preferCSSPageSize: false,
          transferMode: 'ReturnAsStream'
        }));
        handle = printed.stream;
        if (!handle) throw toolError('PDF_UNAVAILABLE', 'This browser cannot return a managed PDF stream');
        const chunks = [];
        let bytes = 0;
        for (;;) {
          if (Date.now() >= deadline) throw toolError('PDF_TIMEOUT', 'PDF printing exceeded its time limit');
          const { data, base64Encoded, eof } = await bounded(session.send('IO.read', { handle, size: PDF_CHUNK_BYTES }));
          const chunk = Buffer.from(data, base64Encoded ? 'base64' : 'utf8');
          bytes += chunk.length;
          if (bytes > MAX_PDF_BYTES) throw toolError('PDF_TOO_LARGE', 'PDF exceeds the 4 MiB managed artifact limit');
          if (chunk.length) chunks.push(chunk);
          else if (!eof) throw toolError('PDF_UNAVAILABLE', 'The PDF stream did not return a complete document');
          if (eof) break;
        }
        await verifyPrintable();
        active(page);
        assertScene(before, await bounded(scene(page)));
        const pdf = Buffer.concat(chunks, bytes);
        if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-' || !pdf.subarray(-24).includes('%%EOF')) {
          throw toolError('PDF_UNAVAILABLE', 'The browser did not return a complete PDF');
        }
        return pdf;
      } catch (error) {
        if (error.code) throw error;
        throw toolError('PDF_UNAVAILABLE', 'The current page or browser does not support managed PDF printing');
      } finally {
        if (handle) await within(session.send('IO.close', { handle }), 1000).catch(() => {});
        if (session) await within(session.detach(), 1000).catch(() => {});
      }
    },
    async resolvePoint(page, { captureId, x, y, selector, frameId, frameUrl } = {}, { proof } = {}) {
      active(page);
      if (selector !== undefined) css(selector);
      const entry = captures.get(captureId);
      if (!entry || entry.page !== page || Date.now() > entry.expiresAt) throw toolError('STALE_CAPTURE', 'Capture is unavailable for this page; take a fresh capture');
      if (frameId !== entry.frameId || frameUrl !== undefined || (frameId && selector !== undefined)) throw toolError('INVALID_CAPTURE_POINT', 'Use this capture’s frameId and image point without a CSS selector');
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= entry.rect.width || y >= entry.rect.height) throw toolError('INVALID_CAPTURE_POINT', 'Point must be inside the captured image');
      const mapped = { x: entry.rect.x + x, y: entry.rect.y + y };
      const point = selector === undefined ? { x: Math.floor(mapped.x), y: Math.floor(mapped.y) } : mapped;
      if (entry.frameId) { await confirmFrameHit(page, entry, point, proof); return point; }
      let result;
      try { result = await scene(page, { selector, point }); }
      catch { throw toolError('INVALID_CAPTURE_POINT', 'Target CSS or page is unavailable'); }
      active(page);
      assertScene(entry.scene, result);
      if (!result.targetHit) throw toolError('CAPTURE_TARGET_MISMATCH', 'Current hit is not the unique unobstructed target');
      if (selector === undefined) {
        try { await confirmVisualHit(page, entry, point, proof); }
        catch (error) { throw error.code ? error : toolError('CAPTURE_TARGET_MISMATCH', 'Browser could not prove the visual hit'); }
        active(page);
        const after = await scene(page, { point });
        assertScene(entry.scene, after);
        if (!after.targetHit) throw toolError('CAPTURE_TARGET_MISMATCH', 'Current visual hit became unavailable');
      }
      return point;
    },
    async dispose() {
      disposed = true;
      captures.clear();
      for (const [page, entry] of touched) unwatch(page, entry);
      await Promise.allSettled([...viewports].map(([page, state]) => restore(page, state)));
      await Promise.allSettled([...touched].filter(([page]) => !page.isClosed()).flatMap(([page, entry]) =>
        [...entry.scopes].map(scope => scene(page, { scope, cleanup: true }))));
      viewports.clear(); touched.clear();
    }
  };
}
