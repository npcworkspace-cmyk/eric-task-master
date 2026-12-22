import { compileFunction } from 'node:vm';
import { redactedChunk, sensitiveTextRules } from '../lib/redaction.mjs';

// Playwright serializes one function without imported dependencies. Compile
// only trusted module code and constant policy once; inputs travel as data.
export function pageReader(read, { many = false } = {}) {
  const params = many ? ['elements', 'options'] : ['options'];
  const reader = `(${domReader})(${JSON.stringify(sensitiveTextRules())})`;
  const args = [...params, reader];
  if (!many) args.push(redactedChunk);
  return compileFunction(`return (${read})(${args.join(', ')});`, params);
}

function domReader(rules) {
  // Legacy libraries replace window.Element. Named forms can replace
  // body/title, and named inputs can hide any method on a form.
  const element = Object.getPrototypeOf(HTMLElement.prototype);
  const nodeProto = Object.getPrototypeOf(element);
  const doc = Object.getPrototypeOf(HTMLDocument.prototype);
  const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
  const docField = name => getter(doc, name).call(document);
  const parent = getter(nodeProto, 'parentElement');
  const matchesSelector = (node, selector) => element.matches.call(node, selector);
  const closest = (node, selector) => element.closest.call(node, selector);
  const attr = (node, key) => {
    const value = element.getAttribute.call(node, key);
    if (value !== null && typeof value !== 'string') throw new TypeError('Invalid DOM attribute');
    return value;
  };
  const tagName = getter(element, 'tagName');
  const patterns = rules.map(({ source, flags }) => new RegExp(source, flags));
  const redact = value => {
    let result = String(value);
    for (let i = 0; i < patterns.length; i++) result = result.replace(patterns[i], rules[i].replacement);
    return result;
  };
  const html = docField('contentType') === 'text/html';
  const childCount = getter(element, 'childElementCount');
  const contents = getter(nodeProto, 'textContent');
  // Observations retain exact source text while pruning blocked subtrees.
  // Extraction additionally counts every visited text node (hidden or not)
  // against its work limit and emits only rendered, eligible fragments.
  const readText = (node, reject, visible) => {
    if (!visible && html && !childCount.call(node)) return contents.call(node);
    const walker = visible ? doc.createTreeWalker.call(document, node, NodeFilter.SHOW_TEXT) :
      doc.createTreeWalker.call(document, node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, child =>
        child.nodeType === nodeProto.TEXT_NODE ? NodeFilter.FILTER_ACCEPT :
          matchesSelector(child, reject) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP);
    let text = '', visits = 0;
    for (let child; (child = walker.nextNode());) {
      if (visible) {
        if (++visits > 400 || text.length + child.length > 32_768) return null;
        const owner = parent.call(child);
        if (!owner || !visible(owner)) continue;
      }
      text += child.data;
    }
    return text;
  };
  return { element, nodeProto, doc, getter, docField, parent, matchesSelector, closest, attr, tagName,
    redact, patterns, readText };
}

export const pageSnapshot = pageReader(scanDOM);

// Runs only in the page. Captures safe current values; sensitive controls are
// masked before slicing. No credentials or full HTML are collected.
function scanDOM({ key, cursorKey, serial, metadataOnly, scope, expectedRef, descriptorRules, maxItems, offset, fields, search, captureDestinations, peer, textMode = 'own', textOffset = 0, maxTextChars = 2000, valueOffset = 0, maxValueChars = 512, nameOffset = 0, maxNameChars = 512 }, dom, sliceText) {
  const { element, nodeProto, doc, getter, docField, parent, matchesSelector, closest, attr, tagName,
    redact, patterns, readText } = dom;
  const stringField = value => typeof value === 'string' ? value : '';
  const inputType = el => getter(HTMLInputElement.prototype, 'type').call(el);
  const valueOf = el => {
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype :
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype :
      el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : null;
    return proto ? stringField(getter(proto, 'value').call(el)) : '';
  };
  const contains = (node, child) => nodeProto.contains.call(node, child);
  const outerHost = node => {
    const root = nodeProto.getRootNode.call(node);
    return root instanceof ShadowRoot ? root.host : null;
  };
  const owned = (node) => Boolean(window[cursorKey]?.ownedHosts.has(node));
  const relevant = (records) => records.some((record) => {
    if (owned(record.target)) return false;
    if (record.type === 'childList') return [...record.addedNodes, ...record.removedNodes].some((node) => !owned(node));
    return true;
  });
  let state = window[key];
  if (!state || state.document !== document) {
    state?.observer?.disconnect();
    state = { document, epoch: `${Date.now()}-${Math.random()}`, revision: 0, ids: new WeakMap(), references: new Map(), next: 0 };
    // Prefix-free decimal namespace per document (also covers peer tabs and
    // same-URL reloads). Never rebind an old short ID to a new document.
    const prefix = 'r' + String(serial).length + serial;
    // A virtual grid can keep the same connected node while assigning another
    // business record to it. The selector engine checks this binding on polls.
    const rowFor = (node) => {
      for (let row = node; row; row = parent.call(row) || outerHost(row)) {
        if (!matchesSelector(row, 'tr,[role~="row"],[data-row-key],[data-row-id],[data-record-id]')) continue;
        const explicit = ['data-row-key', 'data-row-id', 'data-record-id', 'data-record', 'data-key'].map(name => attr(row, name));
        const label = element.querySelector.call(row, ':scope > th[scope="row"], :scope > [role~="rowheader"]');
        const key = explicit.some(value => value) ? explicit : [attr(row, 'aria-rowindex'), label?.textContent?.trim() || null];
        return { row, key: JSON.stringify(key) };
      }
      return { row: null, key: null };
    };
    // A guarded discovery click resolves the ordinary real-node binding
    // plus its DOM-only destination snapshot on every native selector poll.
    state.publicPage = () => {
      state.pageGate='restricted';
      if (/verify (?:you are|that you)|captcha|security check|access denied|just a moment|人机验证|安全验证/iu.test(docField('title'))) return false;
      const markers = doc.querySelectorAll.call(document,
        'dialog[open],[aria-modal=true],[role=alertdialog],[role=dialog],input[type=password],input[autocomplete="one-time-code"],[data-account-id],[data-sitekey],iframe[src*="captcha" i],iframe[src*="challenges.cloudflare" i]');
      if (markers.length > 64) return false;
      const dialogs='dialog[open],[aria-modal=true],[role=alertdialog],[role=dialog]';
      const visible=Array.from(markers).filter(node=>!closest(node,'[hidden],[aria-hidden=true]') &&
        element.checkVisibility.call(node, { checkOpacity:true,checkVisibilityCSS:true }));
      if(!visible.length)return true;
      if(!visible.every(n=>matchesSelector(n,dialogs)))return false;
      state.pageGate='dialog';
      // A dormant, non-modal drawer does not block the rest of the page.
      // Never admit an open native/modal/alert dialog or a focused drawer.
      return visible.every(n=>{
        if(!matchesSelector(n,'[role=dialog]') || matchesSelector(n,'dialog[open],[aria-modal=true],:modal') ||
            contains(n,docField('activeElement')))return false;
        const b=element.getBoundingClientRect.call(n);
        return !b.width || !b.height || b.right<=0 || b.bottom<=0 || b.left>=innerWidth || b.top>=innerHeight;
      });
    };
    state.linkVersion = el => {
      const target = attr(el,'target') ?? doc.querySelector.call(document,'base[target]')?.getAttribute('target');
      if (!(el instanceof HTMLAnchorElement) || el.onclick || matchesSelector(el,'[download],[ping],[onclick],[aria-labelledby]') ||
          closest(el,'form,dialog,[role=dialog],[aria-modal=true],[role=alertdialog],[contenteditable],[inert],[hidden],[data-private],[data-sensitive],[data-account-id],[aria-hidden=true],[aria-disabled=true]') ||
          element.querySelector.call(el,'button,a,input,textarea,select,iframe,[contenteditable],[data-private],[data-sensitive]') ||
          target && target.toLowerCase() !== '_self') return;
      const name = (attr(el,'aria-label') || el.textContent || '').replace(/\s+/gu,' ').trim();
      const raw = attr(el,'href');
      const title = attr(el,'title');
      if (!name || name.length > 160 || !raw || raw.length > 2048 || el.textContent.length > 512 || title?.length > 512) return;
      return JSON.stringify([location.href,raw,el.href,target,attr(el,'role'),name,el.textContent,title]);
    };
    // A connected control can change meaning between two gestures. Bind its
    // semantics, not typed values, selection or arbitrary editor contents.
    // This comparison stays in the document, never in a receipt or log.
    const clickVersion = node => {
      const control = closest(node,'a,button,input,select,textarea,summary,[contenteditable],[role=button],[role=link],[role=tab],[role=option],[role=menuitem],[role=textbox],[role=combobox],[onclick]');
      if (!control) return;
      const button = control instanceof HTMLButtonElement, input = control instanceof HTMLInputElement;
      const proto = button ? HTMLButtonElement.prototype : input ? HTMLInputElement.prototype :
        control instanceof HTMLSelectElement ? HTMLSelectElement.prototype :
        control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : null;
      const form = proto && getter(proto, 'form').call(control);
      const editor = matchesSelector(control,'textarea,select,[contenteditable],[role=textbox],[role=combobox]');
      const text = el => el && getter(nodeProto, 'textContent').call(el);
      const ids = attr(control,'aria-labelledby') || '';
      if (ids.length > 512) return null;
      const labels = ids.trim().split(/\s+/u).filter(Boolean);
      if (labels.length > 8) return null;
      const fields = [
        ...['role','type','name','title','aria-label','placeholder','autocomplete','contenteditable','href','target','download','form','formaction','formtarget','formmethod','onclick','onkeydown','onchange']
          .map(name => attr(control,name)),
        control instanceof HTMLAnchorElement ? control.href : null,
        ...(form ? ['id','action','target','method'].map(name => attr(form,name)) : []),
        form || tagName.call(control) === 'A' ? getter(nodeProto,'baseURI').call(control) : null,
        input && /^(button|submit|reset|image)$/u.test(inputType(control)) ? valueOf(control) : editor ? null : text(control),
        ids, ...labels.map(id => text(doc.getElementById.call(document,id)))
      ];
      if (fields.some(value => value?.length > 4096)) return null;
      const signature = JSON.stringify(fields);
      return signature.length <= 4096 ? signature : null;
    };
    const live = (entry, ref) => entry && getter(nodeProto, 'isConnected').call(entry.node) &&
      getter(nodeProto, 'ownerDocument').call(entry.node) === state.document && state.ids.get(entry.node) === ref;
    state.referenceNode = (ref) => {
      const guarded = ref.startsWith('link:');
      const mapped = ref.startsWith('map:');
      const direct = ref.startsWith('direct:');
      if (guarded) ref = ref.slice(5);
      if (mapped) ref = ref.slice(4);
      if (direct) ref = ref.slice(7);
      const entry = state.references.get(ref);
      if (!live(entry, ref)) return null;
      if (direct && (entry.url !== location.href || entry.click === null || clickVersion(entry.node) !== entry.click)) return null;
      if (guarded && (!entry.link || entry.link !== state.linkVersion(entry.node) || !state.publicPage() ||
          !element.checkVisibility.call(entry.node,{checkOpacity:true,checkVisibilityCSS:true}))) return null;
      if (mapped) {
        // A connected node can change its type, form, label or ownership.
        // Require the exact observed revision on every native selector poll.
        state.consume(state.observer.takeRecords());
        const el = entry.node;
        if (entry.mapRevision !== state.revision || !state.publicPage() ||
            closest(el, 'a,[contenteditable],[hidden],[inert],[aria-hidden=true],[aria-disabled=true],[data-private],[data-sensitive],[data-account-id]') ||
            matchesSelector(el, ':disabled,input[type=password],input[type=email],[readonly],[aria-readonly=true],[formaction],[formtarget]') ||
            element.querySelector.call(el, 'a,button,input,textarea,select,iframe,[contenteditable],[data-private],[data-sensitive],[data-account-id]') ||
            !element.checkVisibility.call(el, { checkOpacity:true, checkVisibilityCSS:true })) return null;
      }
      const current = rowFor(entry.node);
      return current.row === entry.row && current.key === entry.key ? entry.node : null;
    };
    state.bindReference = (node, discovery = false) => {
      let ref = state.ids.get(node);
      // Keep identity across ordinary post-gesture observations, including
      // hidden/offscreen anchors. Only a fresh visible find arms guardLink.
      const previous = ref && state.references.get(ref);
      const prior = previous?.discovery;
      const identity = discovery || prior ? state.linkVersion(node) : undefined;
      const click = clickVersion(node);
      const row = rowFor(node);
      if (ref) state.references.delete(ref);
      if (!live(previous, ref) || previous.node !== node || previous.url !== location.href ||
          previous.click !== click || prior && prior !== identity || previous.row !== row.row || previous.key !== row.key) {
        ref = prefix + ++state.next;
        state.ids.set(node, ref);
      }
      state.references.set(ref, { node, ...row, discovery:identity, click, url:location.href });
      while (state.references.size > 1000) state.references.delete(state.references.keys().next().value);
      return ref;
    };
    // Cache membership only, never text, visibility, geometry or authority.
    // Rewalk small structural changes lazily; discard the index on churn.
    state.consume = records => {
      if (!relevant(records)) return;
      state.revision++;
      for (let i = 0; i < Math.min(records.length, 64); i++) {
        const change = records[i];
        if (change.type === 'attributes' && /^aria-(expanded|pressed|checked|selected)$/u.test(change.attributeName)) {
          const entry = state.references.get(state.ids.get(change.target));
          if (entry) entry.toggleAt = state.revision;
        } else if (change.type === 'childList' && element.isPrototypeOf(change.target) && tagName.call(change.target) === 'OUTPUT') {
          state.outputAt = state.revision;
        }
      }
      state.wake?.();
      const index = state.index;
      if (!index) return;
      if (records.length > 64) { state.index = null; return; }
      for (const record of records) {
        if (record.type === 'attributes') {
          if (/^(role|contenteditable|hidden|aria-hidden|data-(fast-context|account-id|resource-id|error))$/iu.test(record.attributeName))
            index.dirty.add(record.target);
        } else if (record.type === 'childList') {
          if (!index.prune) for (const node of record.removedNodes) {
            if (element.isPrototypeOf(node)) { index.prune = true; break; }
          }
          if (record.addedNodes.length > 16) { state.index = null; return; }
          for (const node of record.addedNodes) if (element.isPrototypeOf(node)) index.dirty.add(node);
        }
        if (index.dirty.size > 16) { state.index = null; return; }
      }
    };
    state.observer = new MutationObserver(state.consume);
    state.observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    window[key] = state;
  }
  state.consume(state.observer.takeRecords());
  const metadata = () => ({ url: location.href, title: docField('title'), epoch: state.epoch, revision: state.revision });
  if (maxItems === 0 && !scope) return { ...metadata(), parsing: docField('readyState') === 'loading' };
  const referenced = expectedRef && state.referenceNode(expectedRef);
  if (expectedRef && !referenced) return { staleRef: true };
  const body = docField('body'), documentElement = docField('documentElement');
  if (!documentElement || (!body && docField('readyState') === 'loading' &&
      docField('contentType') === 'text/html')) return { unavailable: 'DOCUMENT_NOT_READY' };
  const roots = expectedRef ? [referenced] : scope ? doc.querySelectorAll.call(document, scope) : [body || documentElement];
  const root = roots[0];
  if (expectedRef && state.ids.get(root) !== expectedRef) return { staleRef: true };
  // A confirmed navigation can still land on a denial page. Never infer a
  // barrier from a search hit, a child frame or an article quoting the error.
  // Keep this advisory independent of the current query and observation slice.
  const accessBarrier = (() => {
    try {
      if (window !== window.top || !body || docField('title').trim() !== 'Access Denied' ||
          !/^https?:$/u.test(location.protocol)) return;
      const navigation = performance.getEntriesByType('navigation')[0];
      if (navigation?.responseStatus !== 403 || navigation.name !== location.href) return;
      const headings = doc.querySelectorAll.call(document, 'h1');
      if (headings.length !== 1 || doc.querySelector.call(document,
        'article,[role="article"],pre,code,blockquote,form,input,button,textarea,select,iframe,[contenteditable]')) return;
      const visible = node => !closest(node, '[hidden],[inert],[aria-hidden="true"],[data-private],[data-sensitive],script,style,template') &&
        element.checkVisibility.call(node, { checkOpacity: true, checkVisibilityCSS: true });
      if (!visible(headings[0]) || headings[0].innerText.trim() !== 'Access Denied') return;
      const walker = doc.createTreeWalker.call(document, body, NodeFilter.SHOW_TEXT);
      let sawHeading = false;
      for (let i = 0; i < 64; i++) {
        const text = walker.nextNode();
        if (!text) return;
        const owner = parent.call(text);
        if (!text.data.trim() || !visible(owner)) continue;
        if (contains(headings[0], text)) { sawHeading = true; continue; }
        if (!sawHeading || text.data.length > 2048) return;
        const denied = /^You don't have permission to access "(https?:\/\/[^"\s]+)" on this server\./u.exec(text.data.trim().replace(/\s+/gu, ' '));
        if (denied && new URL(denied[1]).host === location.host) return { kind: 'access-denied', next: 'stop' };
        return;
      }
    } catch { /* Missing timing or inaccessible DOM is not evidence. */ }
  })();
  if (metadataOnly) return { ...metadata(), ...(accessBarrier && { accessBarrier }) };
  const descriptor = descriptorRules && { direct: new RegExp(descriptorRules.direct.source, descriptorRules.direct.flags), compact: descriptorRules.compact.map(rule => new RegExp(rule.source, rule.flags)), named: new RegExp(descriptorRules.named.source, descriptorRules.named.flags) };
  const sensitiveName = value => {
    const name = String(value || '').trim();
    const compact = name.replace(/[-_\s]/g, '').toLowerCase();
    return Boolean(descriptor && (descriptor.direct.test(name) || descriptor.compact.some(pattern => pattern.test(compact)) || descriptor.named.test(name)));
  };
  class UnsafeChunk extends Error {}
  const chunk = (value, offset, limit) => {
    const start = Math.min(offset, value.length);
    try {
      const text = sliceText(value, start, limit, redact, patterns);
      return { text, range: { start, end: start + text.length, total: value.length } };
    } catch (error) {
      if (error.code === 'UNSAFE_TEXT_OFFSET' || error.code === 'CONTEXT_INSUFFICIENT') throw new UnsafeChunk(error.code);
      throw error;
    }
  };
  const sceneSelector = 'a,button,input,select,textarea,output,[role],[contenteditable]:not([contenteditable="false"]),iframe,canvas,h1,h2,h3,p,li,dialog,[data-fast-context],[data-account-id],[data-resource-id],[data-error]';
  const observedSelector = sceneSelector + (search?.terms ? ',h4,h5,h6,pre,caption,th' : '') +
    (search?.context || search?.plan ? ',legend' : '');
  const hidden = 'script,style,[hidden],[aria-hidden="true"]';
  const ordinals = new WeakMap();
  const previous = getter(element, 'previousElementSibling');
  const pathFor = (el) => {
    const parts = [];
    while (el && el !== documentElement) {
      const tag = tagName.call(el).toLowerCase();
      if (!ordinals.has(el)) {
        let rank = 1;
        for (let sibling = previous.call(el); sibling; sibling = previous.call(sibling)) {
          if (tagName.call(sibling) !== tagName.call(el)) continue;
          if (ordinals.has(sibling)) { rank += ordinals.get(sibling); break; }
          rank++;
        }
        ordinals.set(el, rank);
      }
      parts.unshift(`${tag}:nth-of-type(${ordinals.get(el)})`);
      el = parent.call(el);
    }
    return `html > ${parts.join(' > ')}`;
  };
  // Match redacted fields before budgeting the reply. Only hits acquire refs,
  // selector paths and pointer samples. Indexes are in the scoped scene.
  const matches = value => {
    const normalized = value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ');
    return search.exact ? normalized === search.query : normalized.includes(search.query);
  };
  // Anchor a long preview on the actual hit where the source positions are
  // unambiguous. Never open a slice inside a redaction or a surrogate pair.
  const previewStart = (value, fallback, limit) => {
    if (!search?.query || value.length <= limit || value.includes('[REDACTED]')) return fallback;
    const plain = value.toLowerCase();
    const index = plain.indexOf(search.query);
    if (plain.length !== value.length || index < 0 || index + search.query.length <= limit) return fallback;
    const at = Math.max(0, index - 64);
    const begin = at > 0 && /[\uDC00-\uDFFF]/u.test(value[at]) ? at - 1 : at;
    return redact(value.slice(begin)) === value.slice(begin) ? begin : fallback;
  };
  // Hints only: the renderer samples the same bounded scene, without moving
  // the pointer or scrolling. A clear centre never authorizes dispatch.
  const clips = new WeakMap();
  const samplePointer = el => {
    if (closest(el, '[inert]')) return 'inert';
    if (matchesSelector(el, ':disabled') || closest(el, '[aria-disabled="true"]')) return 'disabled';
    const style = getComputedStyle(el);
    if (style.visibility !== 'visible' || Number(style.opacity) === 0 ||
        element.checkVisibility?.call(el, { checkOpacity: true }) === false) return 'hidden';
    if (style.pointerEvents === 'none') return 'no-pointer';
    const box = [...element.getClientRects.call(el)].find(r => r.width > 0 && r.height > 0);
    if (!box) return 'hidden';
    let { left, top, right, bottom } = box;
    for (let node = parent.call(el); node && node !== body && style.position !== 'fixed'; node = parent.call(node)) {
      if (!clips.has(node)) {
        const { overflowX: x, overflowY: y } = getComputedStyle(node);
        clips.set(node, x === 'visible' && y === 'visible' ? null : { x, y, box: element.getBoundingClientRect.call(node) });
      }
      const clip = clips.get(node);
      if (!clip) continue;
      for (const axis of ['x', 'y']) {
        if (clip[axis] === 'visible') continue;
        if (axis === 'x') {
          left = Math.max(left, clip.box.left); right = Math.min(right, clip.box.right);
        } else {
          top = Math.max(top, clip.box.top); bottom = Math.min(bottom, clip.box.bottom);
        }
        if (left >= right || top >= bottom) return ['auto', 'scroll'].includes(clip[axis]) ? 'offscreen' : 'clipped';
      }
    }
    left = Math.max(left, 0); right = Math.min(right, innerWidth);
    top = Math.max(top, 0); bottom = Math.min(bottom, innerHeight);
    if (left >= right || top >= bottom) return 'offscreen';
    const hit = doc.elementFromPoint.call(document, (left + right) / 2, (top + bottom) / 2);
    if (!hit || !contains(el, hit) || matchesSelector(hit, 'iframe,object,embed')) return 'covered';
  };
  // Probe, scene and link hints can all describe the same control. Share
  // samples only inside this synchronous read, never between observations.
  const pointers = new WeakMap();
  const pointerHint = el => {
    if (!pointers.has(el)) pointers.set(el, samplePointer(el));
    return pointers.get(el);
  };
  const items = [];
  const editableContent = 'textarea,[contenteditable]:not([contenteditable="false"])';
  const privateContent = '[data-private],[data-sensitive]' + (search ? ',' + editableContent : '');
  // cloneNode(true) can invoke page-defined constructors and copy the whole
  // document before returning the first control. Walk only eligible text.
  const blocked = privateContent + ',' + hidden + ',input[type="password"],input[type="email"],input[autocomplete="one-time-code"]';
  const textOf = (node, omit) => readText(node, omit ? blocked + ',' + omit : blocked);
  const labelText = node => !node || closest(node, privateContent) ? '' :
    textOf(node, tagName.call(node) === 'LABEL' ? 'input,textarea,select' : '');
  const landmark = 'main,article,table,pre,nav,header,footer,dialog,form,[role="dialog"],[role="alertdialog"],[role="search"],[role="table"],[role="main"],[role="navigation"],[role="banner"],[role="contentinfo"]';
  const regionOf = el => {
    const node = closest(el, landmark);
    if (!node) return 'page';
    const role = attr(node, 'role');
    if (['dialog', 'search', 'table', 'navigation', 'main', 'banner', 'contentinfo'].includes(role)) return role;
    if (role === 'alertdialog') return 'dialog';
    const tag = tagName.call(node).toLowerCase();
    return ({ nav: 'navigation', header: 'banner', footer: 'contentinfo', pre: 'code' })[tag] || tag;
  };
  const preview = (value, limit = 68, needle) => {
    const clean = redact(value).replace(/\s+/gu, ' ').trim();
    if (!clean || clean.includes('[REDACTED]') || clean.includes('<') || redact(clean) !== clean) return '';
    if (clean.length <= limit) return clean;
    const at = needle && clean.toLowerCase().indexOf(needle);
    let from = at > 0 && at + needle.length > limit ? Math.max(0, at - 16) : 0;
    if (/[\uDC00-\uDFFF]/u.test(clean[from])) from--;
    let end = Math.min(clean.length, from + limit);
    if (/[\uD800-\uDBFF]/u.test(clean[end - 1])) end--;
    const excerpt = clean.slice(from, end);
    return redact(excerpt) === excerpt ? (from ? '…' : '') + excerpt + (end < clean.length ? '…' : '') : '';
  };
  const privateArea = '[data-private],[data-sensitive],textarea,[contenteditable]:not([contenteditable="false"]),input,select,' + hidden;
  const headingSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"],caption,th[scope="row"],[role="rowheader"],legend';
  const recordOf = el => closest(el, 'article,tr,[role="row"],[data-record-id],[data-row-key],li,[role="listitem"]');
  // A long article may contain many identically named links. Index the
  // preceding section while walking the bounded window; never use a later
  // heading, an adjacent record or a private label to disambiguate them.
  const sections = new WeakMap();
  const sectionOf = el => closest(el, 'article,main,section,fieldset,dialog,[role="dialog"],[role="main"]');
  const sectionHeading = el => {
    const section = sectionOf(el);
    const record = recordOf(el);
    return section && (!record || record === section || contains(record, section))
      ? sections.get(section) : undefined;
  };
  const contextOf = el => {
    const record = recordOf(el) || closest(el, 'section,fieldset,dialog,[role="dialog"]');
    const header = sectionHeading(el) || (record && !matchesSelector(record, 'article,section') &&
      element.querySelector.call(record, headingSelector));
    if (header && !closest(header, privateArea) && header !== el &&
        !contains(header, el)) return preview(textOf(header, 'input,textarea,select,[contenteditable]'), 52);
    return '';
  };
  if (roots.length !== 1) {
    // Return references only in the selected page. Do not infer uniqueness or
    // silently broaden the actual read to one of these suggested boundaries.
    const choices = roots.length ? roots : doc.querySelectorAll.call(document,
      'main,[role="main"],article,table,pre,section,h1,[role="dialog"]');
    const suggestions = [];
    for (let i = 0; i < Math.min(choices.length, 40) && suggestions.length < 5; i++) {
      const node = choices[i];
      try {
        if (owned(node) || closest(node, privateArea) || !element.getClientRects.call(node).length ||
            pointerHint(node) === 'hidden') continue;
        const summary = preview(textOf(node, 'input,textarea,select,[contenteditable]'));
        suggestions.push({ ref: state.bindReference(node), region: regionOf(node), ...(summary && { summary }) });
      } catch { /* an unreadable scope is not a candidate */ }
    }
    return { unsupported: true, scopeMatches: roots.length, scopeCandidates: suggestions, epoch: state.epoch, revision: state.revision };
  }
  // Count the exact scene, retaining only the requested window. Skip entire
  // hidden subtrees rather than checking every descendant against all parents.
  const selected = [];
  const linkSearch = search?.role === 'link' && !search.terms;
  const publicPage = linkSearch && state.publicPage();
  const directory = search?.directory;
  const privateLink = 'form,dialog,[role=dialog],[aria-modal=true],[role=alertdialog],[contenteditable],[data-private],[data-sensitive],[data-account-id],[inert],[hidden],[aria-hidden=true]';
  const menus = directory && new WeakMap();
  const revealFor = el => {
    if (!publicPage || !matchesSelector(el,'a[href]') || closest(el,privateLink) ||
        !closest(el,'nav,[role=navigation],[role=menubar],[role=menu]')) return;
    const menu = closest(el,'ul,ol,[role=menu]');
    const group = menu && parent.call(menu);
    if (!group || !matchesSelector(group,'li,[role=menuitem]')) return;
    if (!menus.has(menu)) {
      const triggers = element.querySelectorAll.call(group,':scope > button,:scope > a,:scope > [aria-haspopup=menu]');
      const trigger = triggers.length === 1 && triggers[0];
      const label = trigger && textOf(trigger).replace(/\s+/gu,' ').trim();
      const visible = trigger && !closest(trigger,privateLink) && !pointerHint(trigger) &&
        !matchesSelector(trigger,'[onclick],[onmouseover],[onmouseenter],[download],[form]') &&
        !element.querySelector.call(trigger,privateArea) && !sensitiveName(attr(trigger,'id'));
      menus.set(menu,visible && label && label.length<=80 && redact(label)===label &&
        trigger.innerText?.replace(/\s+/gu,' ').trim()===label &&
        !/@|redacted|captcha|log.?out|sign.?out|password|验证|注销/iu.test(label) ? {trigger,label} : null);
    }
    return menus.get(menu);
  };
  // Probe-only headings and table labels must not shift ordinary observe
  // offsets. Accumulate both windows on the very same tree walk.
  const entryItems = search?.entry ? new Set() : null;
  let sceneTotal = 0;
  const limit = search ? 2048 : maxItems;
  let total = 0;
  function* walkScene(start) {
    if (owned(start) || closest(start, hidden)) return;
    if (start === root || matchesSelector(start, observedSelector)) yield start;
    const walk = doc.createTreeWalker.call(document, start, NodeFilter.SHOW_ELEMENT, node =>
      owned(node) || matchesSelector(node, hidden) ? NodeFilter.FILTER_REJECT :
        matchesSelector(node, observedSelector) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP);
    for (let el = walk.nextNode(); el; el = walk.nextNode()) yield el;
  }
  function* candidates() {
    // Scoped reads already visit just their root. Never evict the whole-page
    // index for those, or reuse it for a probe with a different selector.
    if (scope || expectedRef || peer || search) return yield* walkScene(root);
    const index = state.index;
    if (index?.root === root) {
      if (closest(root, hidden) || index.dirty.has(documentElement)) {
        state.index = null;
        return yield* walkScene(root);
      }
      if (!index.dirty.size && !index.prune) return yield* index.nodes;
      state.index = null;
      const dirty = [...index.dirty].filter(node => contains(root, node));
      const nodes = new Set(index.nodes.filter(el => contains(root, el) && !dirty.some(node => contains(node, el))));
      for (const node of dirty) {
        for (const el of walkScene(node)) {
          nodes.add(el);
          if (nodes.size > 4096) return yield* walkScene(root);
        }
      }
      index.nodes = [...nodes];
      if (dirty.length) index.nodes.sort((a,b) => nodeProto.compareDocumentPosition.call(a,b) & 4 ? -1 : 1);
      index.dirty.clear();
      index.prune = false;
      state.index = index;
      return yield* index.nodes;
    }
    let nodes = [];
    for (const el of walkScene(root)) {
      if (nodes?.length === 4096) nodes = null;
      nodes?.push(el);
      yield el;
    }
    state.index = nodes && !closest(root, hidden) && { root, nodes, dirty: new Set() };
  }
  for (const el of candidates()) {
    if (!element.getClientRects.call(el).length && !(directory && revealFor(el))) continue;
    if (entryItems && (el === root || matchesSelector(el, sceneSelector))) {
      if (sceneTotal++ < maxItems) entryItems.add(el);
    }
    if (total++ >= offset && selected.length < limit) selected.push(el);
  }
  const start = Math.min(offset, total);
  const coverage = search && { from: start, to: start + selected.length, total };
  const actionable = (el, role) => matchesSelector(el, 'input,textarea,button,select,a[href],canvas,[contenteditable]:not([contenteditable="false"])') ||
    ['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'option', 'switch', 'slider', 'spinbutton',
      'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'searchbox'].includes(role);
  const unpunctuated = text => text.replace(/[\p{P}\s]+/gu, '');
  const probe = search?.terms?.map(({ text, aliases }, queryIndex) => ({
    queryIndex, query: text, aliases, loose: unpunctuated(text), count: 0, candidates: [], ready: 0
  }));
  const candidateLimit = search?.entry ? 2 : maxItems;
  const regions = new Set(), blockers = new Set();
  // Modal state is global (a scoped search can be blocked by a sibling).
  // Labels and refs, however, must belong to the requested search window.
  const dialogs = [];
  const controls = [];
  let panelTitle;
  if (probe) {
    const layers = doc.querySelectorAll.call(document, 'dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"]');
    for (let i = 0; i < Math.min(64, layers.length) && dialogs.length < 2; i++) {
      const layer = layers[i];
      if (closest(layer, hidden) || owned(layer) ||
          !element.checkVisibility.call(layer, { checkOpacity: true, checkVisibilityCSS: true })) continue;
      const box = element.getBoundingClientRect.call(layer);
      if (box.width && box.height && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth) dialogs.push(layer);
    }
    if (dialogs.length) blockers.add('dialog');
  }
  const panel = dialogs.length === 1 && dialogs[0];
  const insidePanel = el => panel && el && contains(panel, el);
  // Only literal, bounded exit choices, never affirmative or guessed icon actions.
  const exitChoice = /^(?:close(?: (?:this )?(?:dialog|window|modal|popup|banner|cookie control))?|dismiss|reject(?: all)?(?: (?:optional |non-essential )?cookies)?|decline(?: all)?(?: cookies)?|(?:only )?(?:strictly )?(?:necessary|essential)(?: cookies)?(?: only)?|关闭(?:弹窗|对话框)?|拒绝(?:全部|所有)?|仅必要|關閉|拒絕(?:全部)?|僅必要)$/iu;
  const plain = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  // Context is a strict narrowing of the current read, not a name fallback.
  // Index preceding headings by their closest owner. Tab siblings can follow
  // the target, so discover them from this same bounded window on first use.
  const scoped = directory || search?.context || search?.plan;
  const headers = scoped && new WeakMap(), tabs = scoped && new WeakMap(), publicNames = scoped && new WeakMap();
  const owner = el => closest(el, 'tr,[role="row"],[data-row-key],[data-row-id],[data-record-id],li:not([role="presentation"]),[role="listitem"],article,main,section,fieldset,table,form,dialog,[role="dialog"],[role="main"]');
  const anchorName = el => {
    if (!el) return '';
    if (!publicNames.has(el)) {
      let name = '';
      if (!closest(el, privateArea) && !element.querySelector.call(el, privateArea) &&
          !sensitiveName(attr(el, 'id')) && !sensitiveName(attr(el, 'name')) && !pointerHint(el)) {
        const text = textOf(el).replace(/\s+/gu, ' ').trim();
        if (text && text.length <= 80 && !/[<>@…\p{Cc}\p{Cf}]|\[redacted\]/iu.test(text.normalize('NFKC')) &&
            !text.includes('…') && typeof el.innerText === 'string' && plain(el.innerText) === plain(text) &&
            redact(text) === text && redact(plain(text)) === plain(text)) name = text;
      }
      publicNames.set(el, name);
    }
    return publicNames.get(el);
  };
  let indexedTabs = false;
  const anchorsOf = (el, role) => {
    const group = owner(el);
    const header = headers.get(group);
    const context = header && !contains(header, el) && !contains(el, header)
      ? anchorName(header) : '';
    let sibling;
    if (role === 'tab') {
      if (!indexedTabs) {
        for (const tab of selected) {
          if (attr(tab,'role') !== 'tab') continue;
          const list = closest(tab,'[role="tablist"]');
          if (!list || owner(tab) !== owner(list)) continue;
          if (!tabs.has(list)) tabs.set(list, []);
          tabs.get(list).push(tab);
        }
        indexedTabs = true;
      }
      const peers = tabs.get(closest(el,'[role="tablist"]'));
      if (peers && peers.length <= 64 && peers.includes(el)) {
        for (const peer of peers) {
          if (peer === el) continue;
          const name = anchorName(peer);
          if (!name || search.context && plain(name) !== search.context) continue;
          if (sibling) { sibling = undefined; break; }
          sibling = name;
          if (!search.context) break;
        }
      }
    }
    return { context, sibling };
  };
  // Discovery hint, not a promise about JS handlers or redirects. Do not
  // return destinations. Honor the document base for paths *and* targets.
  const linkKeys = publicPage && new Map();
  const linkKey = el => {
    const raw = attr(el, 'href')?.trim();
    const target = attr(el, 'target') ?? doc.querySelector.call(document, 'base[target]')?.getAttribute('target');
    if (!state.linkVersion(el) || !raw || /[?#@\\\p{Cc}]/u.test(raw) || target && target.toLowerCase() !== '_self') return false;
    try {
      const url = new URL(raw, getter(nodeProto, 'baseURI').call(document));
      const path = decodeURIComponent(url.pathname).normalize('NFKC');
      if (!/^https?:$/u.test(url.protocol) || url.origin !== location.origin ||
          url.username || url.password || url.href !== url.origin + url.pathname || url.href === location.href ||
          /[?#%@\\\p{Cc}\p{Cf}]|\[REDACTED\]/iu.test(path) || redact(path) !== path ||
          /\.(?:zip|tar|gz|exe|msi|dmg|pkg|deb|rpm|apk|iso|csv|xlsx?|docx?|pdf|rar|7z|bin|tgz)$/iu.test(path) ||
          /\b(?:log ?(?:in|out)|sign ?(?:in|out|up)|register|account|admin|checkout|cart|payment|pay|order|purchase|submit|delete|remove|unsubscribe|subscribe|accept|confirm|authorize|authenticate|oauth|verify|reset|password|token|download|upload|install|logout|redirect|callback|consent)\b|注销|退出|登录|下载|支付|付款|确认|删除|注册/iu.test(path.replace(/[^\p{L}\p{N}]+/gu,' '))) return false;
      // Keys only compare destinations inside this one response. Never
      // place the address itself on an item or in the reference store.
      if (!linkKeys.has(url.href)) linkKeys.set(url.href, linkKeys.size + 1);
      return linkKeys.get(url.href);
    } catch { return false; }
  };
  const collect = (el, role, name, text) => {
    const label = plain(name), body = plain(text);
    const region = regionOf(el);
    regions.add(region);
    if (search.includeBlockers && insidePanel(el) && !closest(el, privateArea)) {
      if (!panelTitle && (el === panel && attr(el, 'aria-label') || role === 'heading') &&
          !pointerHint(el) && !/[@\d]/u.test(name)) panelTitle = preview(name, 64);
      if (controls.length < 3 && (role === 'button' || role === 'link') &&
          label.length <= 60 && exitChoice.test(label) && !pointerHint(el)) {
        const literal = preview(name, 64);
        if (literal && !literal.endsWith('…')) controls.push({ ref: state.bindReference(el), role, label: literal });
      }
    }
    let sampled, looseLabel;
    for (const group of probe) {
      const { query, aliases, loose } = group;
      const exact = label === query || !label && body === query;
      const named = label.includes(query);
      const contains = named || body.includes(query);
      if (!contains && !aliases.includes(label) && (!loose || (looseLabel ??= unpunctuated(label || body)) !== loose)) continue;
      if (!sampled) {
        const pointer = pointerHint(el);
        const control = actionable(el, role);
        const context = contextOf(el);
        if (pointer && ['covered', 'inert', 'clipped', 'disabled', 'no-pointer'].includes(pointer)) blockers.add(pointer);
        sampled = { pointer, control, context, record: sectionHeading(el) || recordOf(el) };
      }
      const { pointer, control } = sampled;
      let context = sampled.context;
      if (scoped && exact && control) sampled.anchors ??= anchorsOf(el,role);
      if (search.context) {
        if (!exact || !control || !role || closest(el, privateArea)) continue;
        context = [sampled.anchors.context,sampled.anchors.sibling].find(value => value && plain(value) === search.context);
        if (!context) continue;
        if (group.count) group.recordConflict = true;
      }
      const match = exact ? 'exact' : contains ? 'contains' : 'related';
      const source = named || name && !contains ? name : text;
      const candidate = { region, match, label: preview(source, 84, query), ...(role && { role }), ...(pointer && { pointer }), ...(context && { context }) };
      if (search.plan && exact && control) candidate.anchors = sampled.anchors;
      // Only one exact, unobstructed control can be recommended. Ranking
      // affects presentation only, never action resolution or authorization.
      if (control && exact && sampled.record) {
        group.record ??= sampled.record;
        if (group.record !== sampled.record) group.recordConflict = true;
      }
      const ready = control && exact && !pointer && candidate.label && candidate.label.length <= 84 && !candidate.label.endsWith('…');
      const score = (ready ? 1000 : 0) + (control ? 120 : 0) + (exact ? 80 : contains ? 40 : 0) +
        (search.preferred.includes(region) ? 30 : region === 'main' || region === 'dialog' ? 10 : 0) -
        (pointer === 'offscreen' ? 50 : pointer ? 300 : 0);
      group.count++;
      if (ready) group.ready++;
      // Stable top-k: ties retain document order, even when only two slots fit.
      if (group.candidates.length === candidateLimit && score <= group.candidates.at(-1).score) continue;
      group.candidates.push({ score, el, candidate });
      group.candidates.sort((a, b) => b.score - a.score);
      if (group.candidates.length > candidateLimit) group.candidates.pop();
    }
  };
  let matched = 0;
  let unreadable = 0;
  let matchedRecord;
  let recordConflict = false;
  // Only index returned rows. Never discover a new target (or issue a ref)
  // through an IDREF. Group keys are local aliases, not raw form names.
  const formKeys = new Map(), rows = new Map();
  const controlRoles = new Set(['button', 'tab', 'tabpanel', 'link', 'textbox', 'searchbox', 'combobox', 'listbox',
    'option', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'menu', 'menuitem', 'treeitem', 'dialog']);
  const controlOf = (el, role) => {
    const input = el instanceof HTMLInputElement, button = el instanceof HTMLButtonElement;
    const select = el instanceof HTMLSelectElement, textarea = el instanceof HTMLTextAreaElement;
    const native = input || button || select || textarea;
    if (!native && !controlRoles.has(role)) return;
    const proto = input ? HTMLInputElement.prototype : button ? HTMLButtonElement.prototype :
      select ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
    const form = native ? getter(proto, 'form').call(el) : null;
    const owner = form || closest(el, 'form,fieldset,[role=form],[role=search]');
    if (owner && closest(owner, '[data-private],[data-sensitive],[data-account-id]')) return;
    let kind = matchesSelector(el, 'a[href]') ? 'link' : role;
    if (input || button) {
      kind = getter(proto, 'type').call(el);
      if (!/^(?:button|submit|reset|text|search|checkbox|radio|number|range|date|datetime-local|month|time|week|url|tel|color|file|image)$/u.test(kind)) return;
      if (button && kind === 'submit' && !form && !attr(el, 'type') && !attr(el, 'form')) kind = 'button';
    } else if (select || textarea) kind = select ? 'select' : 'textarea';
    const control = { kind };
    if (owner) {
      if (!formKeys.has(owner)) formKeys.set(owner, 'g' + (formKeys.size + 1));
      control.group = formKeys.get(owner);
    }
    if (select && element.hasAttribute.call(el, 'multiple')) control.multiple = true;
    if (matchesSelector(el, ':required,[aria-required="true"]')) control.required = true;
    if (matchesSelector(el, ':disabled') || closest(el, '[aria-disabled="true"],[inert]')) control.disabled = true;
    if (matchesSelector(el, '[readonly],[aria-readonly="true"]')) control.readonly = true;
    const expanded = attr(el, 'aria-expanded');
    if (expanded === 'true' || expanded === 'false') control.expanded = expanded === 'true';
    if (matchesSelector(el, '[list],[aria-autocomplete=list],[aria-autocomplete=inline],[aria-autocomplete=both],[autocomplete]:not([autocomplete=off i])')) control.autocomplete = true;
    return control;
  };
  const annotate = (el, item, index) => {
    try {
      const prior = index.get(el);
      const control = prior?.control || controlOf(el, item.role);
      if (!control) return;
      item.control = control;
      if (!prior) index.set(el, item);
      const entry = state.references.get(item.ref);
      if (entry) entry.mapRevision = state.revision;
    } catch { /* unavailable hints must not turn into action bindings */ }
  };
  const relate = index => {
    const options = new Map();
    const connect = (from, to) => {
      if (!from || !to || from === to || from.control.controls?.includes(to.ref) ||
          from.control.controls?.length >= 4 || to.control.dependsOn?.length >= 4) return;
      (from.control.controls ??= []).push(to.ref);
      (to.control.dependsOn ??= []).push(from.ref);
    };
    for (const [el, item] of index) {
      if (item.role !== 'option') continue;
      const list = closest(el, '[role=listbox],[role=combobox]');
      if (!list) continue;
      connect(index.get(list), item);
      if (!options.has(list)) options.set(list, []);
      if (options.get(list).length < 4) options.get(list).push(item);
    }
    for (const [el, item] of index) {
      for (const name of ['aria-controls', 'aria-owns', 'list']) {
        const value = attr(el, name);
        if (!value || value.length > 512) continue;
        for (const id of value.trim().split(/\s+/u, 4)) {
          const target = doc.getElementById.call(document, id);
          if (!target) continue;
          connect(item, index.get(target));
          // A listbox need not have a name matching the probe. Project the
          // declared edge to its returned options without binding the panel.
          for (const child of options.get(target) || []) connect(item, child);
        }
      }
    }
  };
  const implicitRoles = { button: 'button', textarea: 'textbox', select: 'combobox', dialog: 'dialog',
    h1: 'heading', h2: 'heading', h3: 'heading', li: 'listitem' };
  const inputRoles = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button',
    reset: 'button', range: 'slider', number: 'spinbutton' };
  const implicitRole = (el, tag) => {
    if (tag === 'a' && element.hasAttribute.call(el, 'href')) return 'link';
    if (tag !== 'input') return implicitRoles[tag] || null;
    const type = inputType(el);
    if (type === 'search') return el.list ? 'combobox' : 'searchbox';
    return inputRoles[type] || 'textbox';
  };
  const readItem = (el, index) => {
    const domId = attr(el, 'id');
    if (directory && (!publicPage || closest(el,privateLink) ||
        element.querySelector.call(el,'[data-private],[data-sensitive],[data-account-id]'))) return;
    const sensitive = Boolean(closest(el, '[data-private],[data-sensitive]')) || matchesSelector(el, 'input[type="password"],input[type="email"],input[autocomplete="one-time-code"]') || /password|passwd|pwd|api.?key|token|secret|otp|verification.?code/i.test(`${attr(el, 'name') || ''} ${domId || ''} ${stringField(el.name)} ${stringField(el.id)}`);
    const result = { tag: tagName.call(el).toLowerCase(), domId: sensitive ? null : domId || null };
    const roleAttr = attr(el, 'role');
    const role = (probe && roleAttr && !/^[a-z][a-z-]{0,35}$/u.test(roleAttr) ? null : roleAttr) || implicitRole(el, result.tag);
    if (scoped && matchesSelector(el, headingSelector)) {
      const group = owner(el);
      if (group) {
        headers.delete(group);
        if (!sensitive && !closest(el, 'a,button')) headers.set(group, el);
      }
    }
    if (search && matchesSelector(el, 'h1,h2,h3,h4,h5,h6,[role="heading"]')) {
      const section = sectionOf(el);
      const record = recordOf(el);
      if (section && (!record || record === section || contains(record, section))) {
        sections.delete(section);
        if (!sensitive && !closest(el, privateArea) && !closest(el, 'a,button') && pointerHint(el) !== 'hidden') sections.set(section, el);
      }
    }
    if (search?.role && role !== search.role) return;
    let cleanText;
    const allText = () => cleanText ??= textOf(el);
    const ariaLabel = attr(el, 'aria-label');
    const label = ariaLabel || attr(el, 'aria-labelledby')?.split(/\s+/u).filter(Boolean).map((labelId) => {
      const labelled = doc.getElementById.call(document, labelId);
      return labelText(labelled);
    }).join(' ').trim() || (matchesSelector(el, 'button,input,meter,output,progress,select,textarea') && el.labels instanceof NodeList ?
      Array.from(el.labels, labelText).join(' ').trim() : '');
    const hasName = Boolean(label) || ['button', 'link', 'option', 'heading'].includes(role);
    const fullName = label || (hasName && !sensitive ? allText().trim() || (result.tag === 'input' && (!search || ['button', 'submit', 'reset'].includes(inputType(el))) ? valueOf(el) : '') : '');
    const excludeContent = search && Boolean(closest(el, editableContent));
    const safeName = sensitive ? '[REDACTED]' : hasName ? redact(excludeContent ? label : fullName) : '';
    const includeText = !fields || fields.includes('text');
    let fullText;
    if (includeText) {
      // A default scene reports each represented descendant once. A full read,
      // or an explicit textMode continuation, retains its exact source basis.
      fullText = sensitive ? '[REDACTED]' : excludeContent ? '' : redact((textMode === 'full' ? ariaLabel || allText() : textOf(el, observedSelector)).trim());
    }
    if (probe) {
      if (!sensitive && !excludeContent && !safeName.includes('[REDACTED]') && !fullText.includes('[REDACTED]')) {
        collect(el, role, safeName, fullText);
      }
      if (!entryItems?.has(el)) return;
    }
    if (search && !probe) {
      if (search.query && !(hasName && matches(safeName)) && !matches(fullText)) return;
      if (matched >= maxItems) {
        matched++;
        coverage.next ??= offset + index;
        return;
      }
      result.searchIndex = offset + index;
      if (linkKeys && result.tag === 'a' && !sensitive && !excludeContent && !safeName.includes('[REDACTED]')) {
        const key = linkKey(el);
        if (key) { result.sameOriginLink = true; result.linkKey = key; }
      }
    }
    const linkHint = result.sameOriginLink || directory ? pointerHint(el) : null;
    const hiddenLink = linkHint === 'hidden';
    const reveal = directory && hiddenLink && result.sameOriginLink && revealFor(el);
    if (directory && hiddenLink && (!reveal || el.childElementCount || ariaLabel ||
        !safeName || /@|redacted|[\p{Cc}\p{Cf}]/iu.test(safeName))) return;
    result.ref = state.bindReference(el,result.sameOriginLink);
    if (result.sameOriginLink && !linkHint) {
      const binding = state.references.get(result.ref);
      binding.link = binding.discovery;
    }
    if (search?.directory) {
      const name = safeName.replace(/\s+/gu,' ').trim();
      const clipped = name.length > 160;
      const context = result.sameOriginLink && anchorsOf(el,role).context;
      items.push({ref:result.ref,role,region:regionOf(el),searchIndex:result.searchIndex,
        ...(clipped ? {nameExact:false} : {name}),
        ...(context && context!==name && {context}),
        ...(result.sameOriginLink && {sameOriginLink:true,linkKey:result.linkKey}),
        ...(reveal && {revealRef:state.bindReference(reveal.trigger),revealLabel:reveal.label}),
        ...(linkHint && {pointer:linkHint})});
      matched++;
      return;
    }
    result.selector = pathFor(el);
    if (includeText) {
      const slice = chunk(fullText, previewStart(fullText, textOffset, maxTextChars), maxTextChars);
      result.text = slice.text;
      result.textMode = textMode;
      result.textRange = slice.range;
      result.textContinuation = result.textRange.end < fullText.length ? { ref: result.ref, detail: 'full', fields: ['text'], textMode, textOffset: result.textRange.end, maxItems: 1 } : null;
    }
    const field = (name, value, start, limit) => {
      const slice = chunk(value, start, limit);
      result[name] = slice.text;
      if (slice.range.start > 0 || slice.range.end < slice.range.total) result[`${name}Range`] = slice.range;
      if (name === 'name' && (slice.range.start > 0 || slice.range.end < slice.range.total)) result.nameExact = false;
      if (slice.range.end < slice.range.total) result[`${name}Continuation`] = { ref: result.ref, detail: 'full', fields: [name], [`${name}Offset`]: slice.range.end, maxItems: 1, [`max${name[0].toUpperCase()}${name.slice(1)}Chars`]: limit };
    };
    if ((!fields || fields.includes('state') || fields.includes('name')) && hasName) {
      field('name', safeName, previewStart(safeName, nameOffset, maxNameChars), maxNameChars);
    }
    if (!search && (!fields || fields.includes('state') || fields.includes('value')) && (matchesSelector(el, 'input,textarea,[contenteditable]:not([contenteditable="false"])') || result.tag === 'select')) {
      field('value', sensitive || hasName && sensitiveName(fullName) ? '[REDACTED]' : redact(el.isContentEditable === true ? allText() : valueOf(el)), valueOffset, maxValueChars);
    }
    if (!fields || fields.includes('state')) {
      result.role = role;
      result.editable = matchesSelector(el, 'input,textarea,[contenteditable]:not([contenteditable="false"])');
      result.disabled = matchesSelector(el, ':disabled,[aria-disabled="true"]');
      if (actionable(el, role)) {
        const hint = pointerHint(el);
        if (hint) result.pointer = hint;
        if (search && !sensitive && !excludeContent) {
          result.region = regionOf(el);
          const context = contextOf(el);
          if (context) result.context = context;
          const record = sectionHeading(el) || recordOf(el);
          if (record && search.query && safeName.normalize('NFKC').trim().toLowerCase() === search.query) {
            matchedRecord ??= record;
            if (matchedRecord !== record) recordConflict = true;
          }
        }
      }
      const checked = attr(el, 'aria-checked');
      result.checked = el.indeterminate === true || checked === 'mixed' ? 'mixed' : checked !== null ? checked === 'true' : el.checked === true;
      for (const attribute of ['expanded', 'pressed', 'selected', 'required', 'invalid', 'readonly', 'modal']) {
        const value = attr(el, `aria-${attribute}`);
        if (value !== null) result[attribute] = value === 'true' ? true : value === 'false' ? false : value;
      }
      if (el.required === true) result.required = true;
      if (el.readOnly === true) result.readonly = true;
      if (!peer && !sensitive && !excludeContent && !safeName.includes('[REDACTED]') &&
          (!hasName || !sensitiveName(fullName))) annotate(el, result, rows);
    }
    items.push(result);
    if (search) matched++;
  };
  for (const [index, el] of selected.entries()) {
    try { readItem(el, index); }
    catch (error) {
      if (error instanceof UnsafeChunk) throw error;
      // One bad widget must not hide valid siblings, change source indexes,
      // leak its exception or imply that the result set is complete.
      unreadable++;
      if (!search || entryItems?.has(el)) items.push({ warning: 'UNREADABLE_ELEMENT' });
    }
  }
  relate(rows);
  if (probe) {
    const candidatesByNode = new Map();
    const partialSearch = start > 0 || coverage.to < total || unreadable > 0;
    const visible = selector => {
      const nodes = doc.querySelectorAll.call(document, selector);
      for (let i = 0; i < Math.min(64, nodes.length); i++) {
        const node = nodes[i];
        if (!closest(node, privateArea) && element.checkVisibility.call(node, { checkOpacity: true, checkVisibilityCSS: true })) return true;
      }
      return false;
    };
    const loading = docField('readyState') === 'loading' || visible('[aria-busy="true"],progress:not([value]),[role="progressbar"]:not([aria-valuenow])');
    const matches = probe.map(({ queryIndex, count, ready, recordConflict, candidates }) => {
      const hits = candidates.map(({ el, candidate }) => {
        const hit = { ref: state.bindReference(el), ...candidate };
        const privateMarker = '[data-private],[data-sensitive],[data-account-id]';
        if (closest(el, privateMarker) || element.querySelector.call(el, privateMarker + ',input,textarea,select,[contenteditable]')) hit.private = true;
        else if (!sensitiveName(candidate.label)) annotate(el, hit, candidatesByNode);
        return hit;
      });
      // Plain role=dialog can be a non-modal widget. Preserve its ordinary
      // controls, but never turn an explicit consent query into advice.
      const allowed = !dialogs.length || insidePanel(candidates[0]?.el) &&
        (exitChoice.test(hits[0].label) || !matchesSelector(panel, 'dialog[open],[aria-modal="true"],[role="alertdialog"]') &&
          !/\b(?:accept|allow|agree|consent|approve|confirm|yes|ok)\b|接受|同意|允许|允許|确认|確認/iu.test(hits[0].label));
      return { queryIndex, count, candidates: hits,
        ...(ready > 1 || recordConflict ? { ambiguous: true } : ready === 1 && allowed && !partialSearch && !loading ? { recommended: hits[0].ref } : {}) };
    });
    relate(candidatesByNode);
    return { epoch: state.epoch, revision: state.revision, url: location.href, search: coverage,
      ...(search.entry && {items, total:sceneTotal, offset, title:docField('title')}),
      ...(accessBarrier && { accessBarrier }),
      matches, regions: [...regions], loading, partialSearch, ...(search.includeBlockers ? { blockers: [...blockers] } :
        dialogs.length ? { blockers: ['dialog'] } : {}),
      ...(controls.length && { blockerPanel: { ...(panelTitle && { title: panelTitle }), controls } }),
      ...(unreadable && { warning: 'PARTIAL_DOM', unreadable }),
      ...(coverage.to < total && (search.entry ? {probeContinuation:{offset:coverage.to}} : {continuation:{offset:coverage.to}})) };
  }
  return { url: location.href, title: docField('title'), epoch: state.epoch, revision: state.revision, items, total, offset,
    ...(captureDestinations && linkKeys && !unreadable && !coverage.next && coverage.to===total &&
      { destinations:Array.from(linkKeys.keys(),url=>url.length<=4096 ? url : null) }),
    ...(directory && !publicPage && {directoryBlocked:true,directoryGate:state.pageGate}),
    ...(accessBarrier && { accessBarrier }),
    ...(unreadable ? { warning: 'PARTIAL_DOM', unreadable } : {}),
    ...(coverage ? { search: coverage, matchedInWindow: matched, ...(recordConflict && { ambiguous: true }) } : {}) };
}
