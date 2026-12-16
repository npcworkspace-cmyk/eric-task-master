import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { open, stat } from 'node:fs/promises';
import { redactSensitiveText, redactSensitiveValue, sensitiveTextRules, sensitiveDescriptorRules, sliceRedactedText } from '../lib/redaction.mjs';
import { isAgentContainerScroll, sameDocument, validateAgentActionShape } from '../lib/operations-actions.mjs';
import { scopeIncludes } from '../lib/operations-contracts.mjs';
import { cleanInformationURL } from '../lib/agent-public-url.mjs';
import { inspectDropFilePaths, loadDropFiles, pageFileDrop } from './agent-file-drop.mjs';
import { pageEditorOperation, sanitizeAgentPasteHtml } from './agent-editor-tools.mjs';
import { createFastCursor } from './fast-cursor.mjs';
import { FAST_REFERENCE_ENGINE } from './fast-reference-selector.mjs';
import { armBeforeUnloadWitness, createAgentDialogs, validateBeforeUnloadAction } from './agent-dialogs.mjs';
import { selectPortalOption } from './agent-portal-select.mjs';
import { scrollAgentContainer } from './agent-scroll-container.mjs';
import { probeSearch } from './agent-probe.mjs';
import { isolatedStructure } from './map-observer.mjs';
import { verifiedSlowButton } from './slow-frame-button.mjs';

const TEXT_REDACTION_RULES = sensitiveTextRules();
const DESCRIPTOR_REDACTION_RULES = sensitiveDescriptorRules();
const MAX_PASTE_BYTES = 8 * 1024 * 1024;

async function loadPasteImage(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw fastError('INVALID_IMAGE_PATH', 'Image paste requires an explicitly authorized absolute file path');
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) throw fastError('IMAGE_UNAVAILABLE', 'The selected image file could not be opened');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 12 || stat.size > MAX_PASTE_BYTES) throw fastError('INVALID_IMAGE_SIZE', 'Image paste requires a regular file of at most 8 MiB');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw fastError('IMAGE_CHANGED', 'The selected image changed while being read');
      offset += bytesRead;
    }
    const magic = bytes.subarray(0, 6).toString('hex');
    const mime = magic.startsWith('89504e470d0a') ? 'image/png' : magic.startsWith('ffd8ff') ? 'image/jpeg' :
      /^474946383[79]61/u.test(magic) ? 'image/gif' :
      bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
    if (!mime) throw fastError('INVALID_IMAGE_TYPE', 'Paste supports PNG, JPEG, GIF and WebP file bytes only');
    return { data: bytes.toString('base64'), mime, bytes: bytes.length, name: path.basename(file).slice(-150) };
  } finally { await handle.close(); }
}

export function fastError(code, message, details) {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

export function boundedInteger(value, fallback, maximum, name, minimum = 1) {
  const number = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw fastError('INVALID_COMMAND', `${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return number;
}

const CONDITION_KEYS = new Set(['target', 'selector', 'url', 'urlPrefix', 'state', 'attribute', 'equals', 'value', 'values', 'text', 'includes', 'checked']);
const CONDITION_STATES = new Set(['visible', 'hidden', 'absent', 'attached', 'actionable']);
const has = (value, key) => Object.hasOwn(value, key);
export function validateFastCondition(value) {
  const invalid = message => { throw fastError('INVALID_CONDITION', message); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Condition must be an object');
  for (const key of Object.keys(value)) if (!CONDITION_KEYS.has(key)) invalid(`Unsupported condition field: ${key}`);
  for (const key of ['url', 'urlPrefix']) if (has(value, key) && (typeof value[key] !== 'string' || !value[key])) invalid(`${key} must be a nonempty string`);
  if (has(value, 'state') && !CONDITION_STATES.has(value.state)) invalid('Unsupported condition state');
  if (has(value, 'target') && has(value, 'selector')) invalid('Use target or selector, not both');
  const target = value.target || (has(value, 'selector') ? { selector: value.selector } : null);
  if (target) {
    if (typeof target !== 'object' || Array.isArray(target)) invalid('Condition target must be structured');
    for (const key of Object.keys(target)) if (!['ref', 'selector', 'role', 'name', 'text', 'deepRef', 'frameId', 'frameUrl'].includes(key)) invalid(`Unsupported condition target field: ${key}`);
    for (const key of ['ref', 'selector', 'role', 'name', 'text', 'deepRef', 'frameId', 'frameUrl']) if (has(target, key) && typeof target[key] !== 'string') invalid(`Condition target ${key} must be a string`);
    const forms = Number(Boolean(target.ref)) + Number(Boolean(target.deepRef)) + Number(Boolean(target.selector)) + Number(Boolean(target.role) && typeof target.name === 'string') + Number(has(target, 'text'));
    if (forms !== 1 || has(target, 'role') !== has(target, 'name')) invalid('Condition target must use one exact selector, role/name, text or ref');
    if (has(target, 'selector') && (!target.selector || target.selector.length > 2000)) invalid('Condition selector must contain 1-2000 characters');
  } else if (has(value, 'target') || has(value, 'selector')) invalid('Condition target is missing');
  if (!target && !has(value, 'url') && !has(value, 'urlPrefix')) invalid('Condition needs a target or URL predicate');
  const predicates = ['state', 'attribute', 'equals', 'value', 'values', 'text', 'includes', 'checked'];
  if (!target && predicates.some(key => has(value, key))) invalid('DOM predicates need a target');
  if (has(value, 'attribute') !== has(value, 'equals')) invalid('Attribute conditions require attribute and equals');
  if (has(value, 'attribute') && (typeof value.attribute !== 'string' || !value.attribute || value.attribute.length > 256)) invalid('Attribute name must contain 1-256 characters');
  const scalar = item => item === null || ['string', 'boolean'].includes(typeof item) || typeof item === 'number' && Number.isFinite(item);
  for (const key of ['value', 'equals']) if (has(value, key) && !scalar(value[key])) invalid(`${key} must be a finite scalar`);
  for (const key of ['text', 'includes']) if (has(value, key) && (typeof value[key] !== 'string' || key === 'includes' && !value[key])) invalid(`${key} must be ${key === 'includes' ? 'a nonempty string' : 'a string'}`);
  if (has(value, 'values') && (!Array.isArray(value.values) || value.values.some(item => typeof item !== 'string'))) invalid('values must be an array of exact selected strings');
  if (has(value, 'value') && has(value, 'values')) invalid('Use value or selected values, not both');
  if (has(value, 'checked') && typeof value.checked !== 'boolean' && value.checked !== 'mixed') invalid('checked must be boolean or mixed');
  if (value.state === 'absent' && ['attribute', 'value', 'values', 'text', 'includes', 'checked'].some(key => has(value, key))) invalid('Absent targets cannot also prove DOM content or state');
  return value;
}

export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason || fastError('TASK_STOPPED', 'Stopped')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

// Runs only in the page. Captures safe current values; sensitive controls are
// masked before slicing. No credentials or full HTML are collected.
function pageSnapshot({ key, cursorKey, serial, metadataOnly, scope, expectedRef, redactionRules = [], descriptorRules, maxItems, offset, fields, search, captureDestinations, peer, textMode = 'own', textOffset = 0, maxTextChars = 2000, valueOffset = 0, maxValueChars = 512, nameOffset = 0, maxNameChars = 512 }) {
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
    state.referenceNode = (ref) => {
      const guarded = ref.startsWith('link:');
      const mapped = ref.startsWith('map:');
      const direct = ref.startsWith('direct:');
      if (guarded) ref = ref.slice(5);
      if (mapped) ref = ref.slice(4);
      if (direct) ref = ref.slice(7);
      const entry = state.references.get(ref);
      if (!entry || !getter(nodeProto, 'isConnected').call(entry.node) ||
          getter(nodeProto, 'ownerDocument').call(entry.node) !== state.document || state.ids.get(entry.node) !== ref) return null;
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
      if (!ref || previous?.url !== location.href || previous?.click !== click || prior && prior !== identity || state.referenceNode(ref) !== node) {
        if (ref) state.references.delete(ref);
        ref = prefix + ++state.next;
        state.ids.set(node, ref);
      }
      state.references.delete(ref);
      state.references.set(ref, { node, ...rowFor(node), discovery:identity, click, url:location.href });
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
  if (maxItems === 0 && !scope) return metadata();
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
  const redactors = redactionRules.map(({ source, flags, replacement }) => ({ pattern: new RegExp(source, flags), replacement }));
  const descriptor = descriptorRules && { direct: new RegExp(descriptorRules.direct.source, descriptorRules.direct.flags), compact: descriptorRules.compact.map(rule => new RegExp(rule.source, rule.flags)), named: new RegExp(descriptorRules.named.source, descriptorRules.named.flags) };
  const sensitiveName = value => {
    const name = String(value || '').trim();
    const compact = name.replace(/[-_\s]/g, '').toLowerCase();
    return Boolean(descriptor && (descriptor.direct.test(name) || descriptor.compact.some(pattern => pattern.test(compact)) || descriptor.named.test(name)));
  };
  const redact = (value) => {
    let result = String(value);
    for (const { pattern, replacement } of redactors) result = result.replace(pattern, replacement);
    return result;
  };
  class UnsafeChunk extends Error {}
  const chunk = (value, start, limit) => {
    if (start >= value.length) return { text: '', range: { start: value.length, end: value.length, total: value.length } };
    const stable = text => redact(text) === text;
    if (!stable(value.slice(start))) throw new UnsafeChunk('UNSAFE_TEXT_OFFSET: Requested source offset creates a new secret boundary; restart from offset 0');
    const marker = '[REDACTED]';
    const spans = [];
    for (const { pattern } of redactors) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(value))) if (match[0].includes(marker)) spans.push([match.index, match.index + match[0].length]);
    }
    for (let at = value.indexOf(marker); at >= 0; at = value.indexOf(marker, at + marker.length)) spans.push([at, at + marker.length]);
    const merged = [];
    for (const span of spans.sort((a, b) => a[0] - b[0])) {
      const previous = merged.at(-1);
      if (previous && span[0] < previous[1]) previous[1] = Math.max(previous[1], span[1]);
      else merged.push(span);
    }
    const target = Math.min(value.length, start + limit);
    const snap = (end, forward) => {
      for (const [from, finish] of merged) if (from < end && finish > end) { end = forward ? finish : from > start ? from : finish; break; }
      return end;
    };
    const safeEnd = end => end > start && stable(value.slice(start, end)) && stable(value.slice(end));
    const checked = new Set();
    for (const forward of [false, true]) for (let shift = 0; shift <= 32; shift++) {
      const end = snap(Math.min(value.length, Math.max(start, target + (forward ? shift : -shift))), forward);
      if (checked.has(end)) continue;
      checked.add(end);
      if (safeEnd(end)) return { text: value.slice(start, end), range: { start, end, total: value.length } };
    }
    throw new UnsafeChunk('CONTEXT_INSUFFICIENT: No redaction-stable boundary fits; request a larger full field read');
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
  const pointerHint = (el) => {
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
  const items = [];
  const editableContent = 'textarea,[contenteditable]:not([contenteditable="false"])';
  const privateContent = '[data-private],[data-sensitive]' + (search ? ',' + editableContent : '');
  // cloneNode(true) can invoke page-defined constructors and copy the whole
  // document before returning the first control. Walk only eligible text.
  const blocked = privateContent + ',' + hidden + ',input[type="password"],input[type="email"],input[autocomplete="one-time-code"]';
  const textOf = (node, omit = '') => {
    const reject = omit ? blocked + ',' + omit : blocked;
    const walk = doc.createTreeWalker.call(document, node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, child =>
      child.nodeType === nodeProto.TEXT_NODE ? NodeFilter.FILTER_ACCEPT :
        matchesSelector(child, reject) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP);
    let text = '';
    for (let child = walk.nextNode(); child; child = walk.nextNode()) text += child.data;
    return text;
  };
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
  const probe = search?.terms?.map((term, queryIndex) => ({ queryIndex, count: 0, candidates: [], ready: 0 }));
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
  const unpunctuated = text => text.replace(/[\p{P}\s]+/gu, '');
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
    let sampled;
    for (const group of probe) {
      const { text: query, aliases } = search.terms[group.queryIndex];
      const exact = label === query || !label && body === query;
      const contains = label.includes(query) || body.includes(query);
      const loose = unpunctuated(query);
      if (!contains && !aliases.includes(label) && !(loose && unpunctuated(label || body) === loose)) continue;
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
      const source = label.includes(query) || name && !body.includes(query) ? name : text;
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
      group.candidates.push({ score, el, candidate });
      group.candidates.sort((a, b) => b.score - a.score);
      if (group.candidates.length > (search.entry ? 2 : maxItems)) group.candidates.pop();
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
      const control = controlOf(el, item.role);
      if (!control) return;
      item.control = control;
      const prior = index.get(el);
      if (prior) item.control = prior.control;
      else index.set(el, item);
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
  const readItem = (el, index) => {
    const domId = attr(el, 'id');
    if (directory && (!publicPage || closest(el,privateLink) ||
        element.querySelector.call(el,'[data-private],[data-sensitive],[data-account-id]'))) return;
    const sensitive = Boolean(closest(el, '[data-private],[data-sensitive]')) || matchesSelector(el, 'input[type="password"],input[type="email"],input[autocomplete="one-time-code"]') || /password|passwd|pwd|api.?key|token|secret|otp|verification.?code/i.test(`${attr(el, 'name') || ''} ${domId || ''} ${stringField(el.name)} ${stringField(el.id)}`);
    const result = { tag: tagName.call(el).toLowerCase(), domId: sensitive ? null : domId || null };
    const implicitRoles = { button: 'button', textarea: 'textbox', select: 'combobox', dialog: 'dialog', h1: 'heading', h2: 'heading', h3: 'heading', li: 'listitem' };
    const inputRoles = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider', number: 'spinbutton',
      search: result.tag==='input' && el.list ? 'combobox' : 'searchbox' };
    const roleAttr = attr(el, 'role');
    const role = (probe && roleAttr && !/^[a-z][a-z-]{0,35}$/u.test(roleAttr) ? null : roleAttr) || implicitRoles[result.tag] || (result.tag === 'a' && element.hasAttribute.call(el, 'href') ? 'link' : null) || (result.tag === 'input' ? inputRoles[inputType(el)] || 'textbox' : null);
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
    const label = ariaLabel || (attr(el, 'aria-labelledby') || '').split(/\s+/u).filter(Boolean).map((labelId) => {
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
      matches, regions: [...regions], loading, partialSearch, ...(search.includeBlockers && { blockers: [...blockers] }),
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

function returnedRelations(items) {
  const retained = new Set(items.map(item => item.ref));
  return items.map(item => {
    if (!item.control?.controls && !item.control?.dependsOn) return item;
    const control = { ...item.control };
    for (const key of ['controls', 'dependsOn']) if (control[key]) {
      control[key] = control[key].filter(ref => retained.has(ref));
      if (!control[key].length) delete control[key];
    }
    return { ...item, control };
  });
}

export function compactObservation(snapshot, { maxChars = 12000, maxItems = 60, offset = 0 } = {}) {
  boundedInteger(maxChars, 12000, 64000, 'maxChars', 512);
  boundedInteger(maxItems, 60, 200, 'maxItems');
  boundedInteger(offset, 0, Number.MAX_SAFE_INTEGER, 'offset', 0);
  const safe = redactSensitiveValue(snapshot);
  const items = [];
  const envelope = { ...safe, items, omitted: { before: offset, after: Math.max(0, safe.total - offset), textCharacters: 0 }, continuation: null };
  if (JSON.stringify(envelope).length > maxChars) throw fastError('CONTEXT_INSUFFICIENT', 'Observation safety envelope exceeds the requested budget');
  for (const original of safe.items.slice(0, maxItems)) {
    const item = { ...original };
    for (const name of ['name', 'value']) if (item[`${name}Continuation`]) item[`${name}Continuation`] = { ...item[`${name}Continuation`], ...(safe.pageId && safe.pageVersion ? { textPageId: safe.pageId, textPageVersion: safe.pageVersion } : {}) };
    if (typeof item.text === 'string' && !item.textRange) item.textRange = { start: 0, end: item.text.length, total: item.text.length };
    items.push(item);
    const setText = (text, limit = text.length) => {
      item.text = sliceRedactedText(text, 0, limit);
      item.textRange = { ...item.textRange, end: item.textRange.start + item.text.length };
      item.textContinuation = item.textRange.end < item.textRange.total ? { ...(item.textMode && item.ref ? { ref: item.ref, detail: 'full', fields: ['text'], textMode: item.textMode } : { scope: item.selector }), textOffset: item.textRange.end, maxItems: 1, ...(safe.pageId && safe.pageVersion ? { textPageId: safe.pageId, textPageVersion: safe.pageVersion } : {}) } : null;
    };
    if (typeof item.text === 'string') {
      const originalText = item.text;
      setText('');
      const remaining = maxChars - JSON.stringify(envelope).length - 120;
      if (remaining < 1 && originalText.length) { items.pop(); break; }
      let limit = Math.max(0, remaining);
      setText(originalText, limit);
      // JSON escaping can occupy more than one output character per text character.
      while (item.text.length && JSON.stringify(envelope).length > maxChars - 80 && limit > 0) {
        limit = Math.max(0, limit - Math.max(1, Math.ceil(limit / 4)));
        setText(originalText, limit);
      }
      if (originalText.length && !item.text.length) { items.pop(); break; }
    }
    if (JSON.stringify(envelope).length > maxChars - 80) { items.pop(); break; }
  }
  envelope.omitted.after = Math.max(0, safe.total - offset - items.length);
  if (safe.items.length && !items.length) throw fastError('CONTEXT_INSUFFICIENT', 'Requested observation budget cannot preserve one item and its omission metadata');
  envelope.omitted.textCharacters = items.reduce((sum, item) => sum + (item.textRange ? item.textRange.total - (item.textRange.end - item.textRange.start) : 0), 0);
  envelope.continuation = envelope.omitted.after ? { offset: offset + items.length } : null;
  envelope.items = returnedRelations(items);
  return envelope;
}

export function observationDelta(previous, current) {
  const partial = snapshot => snapshot.offset > 0 || snapshot.omitted?.before > 0 || snapshot.omitted?.after > 0 || snapshot.omitted?.textCharacters > 0 ||
    snapshot.continuation || snapshot.items.some(item => ['text', 'name', 'value'].some(field => item[`${field}Range`]?.end < item[`${field}Range`]?.total));
  if (partial(previous) || partial(current)) return { ...current, baselineReset: true };
  const old = new Map(previous.items.map((item) => [item.ref, JSON.stringify(item)]));
  const next = new Map(current.items.map((item) => [item.ref, JSON.stringify(item)]));
  return {
    ...current,
    items: returnedRelations(current.items.filter((item) => old.get(item.ref) !== JSON.stringify(item))),
    removed: previous.items.filter((item) => !next.has(item.ref)).map((item) => item.ref),
    unchanged: current.items.filter((item) => old.get(item.ref) === JSON.stringify(item)).length,
    delta: true
  };
}

// Bootstrap-style dialogs can be visible while their keyboard handler still
// ignores dismissal. Wait for finite entrance transitions, never a spinner.
async function settleDialog(modal, timeoutMs, check) {
  const end = performance.now() + Math.min(timeoutMs, 6000);
  for (;;) {
    check();
    const left = Math.ceil(end - performance.now());
    if (left <= 0) throw fastError('TARGET_NOT_ACTIONABLE', 'Dialog is still transitioning');
    const pending = await modal.evaluate(el => {
      if (!el.matches('dialog,[role="dialog"],[aria-modal="true"],.modal')) return false;
      return el.getAnimations({ subtree: true }).some(a =>
        (a.pending || a.playState === 'running') && Number.isFinite(a.effect?.getComputedTiming().endTime));
    }, undefined, { timeout: left });
    if (!pending) return;
    await delay(Math.min(75, left));
  }
}

// Reject only a stable, separate, full cover. Never expose the interceptor's
// text or use a synthetic/forced click. Partial or scrollable hits, shadow DOM
// and transitions still get native actionability and target revalidation.
function pointerCover(el, { prior, browse, scroll, frameMs }) {
  if (prior && prior.el !== el) return 'changed';
  if (window !== window.top || el.getRootNode() !== document || el.getClientRects().length !== 1) return null;
  const box = el.getBoundingClientRect();
  const width = document.documentElement.clientWidth || innerWidth;
  const height = document.documentElement.clientHeight || innerHeight;
  const clipped = box.left < 0 || box.top < 0 || box.right > width || box.bottom > height;
  const offscreen = box.bottom <= 0 || box.right <= 0 || box.top >= height || box.left >= width;
  if (scroll && offscreen) {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    // Background Chrome can deliver scroll listeners almost a second after
    // updating the geometry. Re-resolve the original node after that frame.
    return new Promise(resolve => {
      const frame = requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve({ el, scrolled: true });
      });
      const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve({ frameTimeout: true }); }, frameMs);
    });
  }
  if (box.width < 4 || box.height < 4 || offscreen || clipped && !browse) return null;
  const hit = document.elementFromPoint((Math.max(0, box.left) + Math.min(width, box.right)) / 2,
    (Math.max(0, box.top) + Math.min(height, box.bottom)) / 2);
  if (!hit || el.contains(hit) || hit.contains(el) || hit === document.body || hit === document.documentElement) return null;
  const modal = hit.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]');
  let layer = modal && !modal.contains(el) ? modal : hit;
  // A fixed backdrop and its banner can be separate siblings. Require a
  // common branch outside the target, never the shared page/container.
  let fixed = false;
  if (browse) {
    for (let p = hit; p && !p.contains(el); p = p.parentElement) {
      if (getComputedStyle(p).position === 'fixed') fixed = true;
      if (fixed) layer = p;
    }
  }
  for (const node of [el, hit]) {
    for (let p = node; p; p = p.parentElement) {
      if ((!browse || prior?.layer || node === el) && p.getAnimations().some(a => (a.pending || a.playState === 'running') &&
          Number.isFinite(a.effect?.getComputedTiming().endTime))) return null;
      if (!fixed && node === el && p !== el && p !== document.scrollingElement &&
          (p.scrollHeight > p.clientHeight || p.scrollWidth > p.clientWidth) &&
          getComputedStyle(p).overflow !== 'visible') return null;
    }
  }
  // For an oversized card, blocked *visible* corners alone prove nothing:
  // require an independent fixed layer spanning the viewport as well.
  if (clipped && !fixed) return null;
  const xs = clipped ? [1, width / 2, width - 2] : [box.left + 1, box.right - 1];
  const ys = clipped ? [1, height / 2, height - 2] : [box.top + 1, box.bottom - 1];
  for (const x of xs) {
    for (const y of ys) {
      const point = document.elementFromPoint(x, y);
      if (!layer.contains(point)) return null;
      if (clipped) {
        let p = point;
        while (p && p !== layer && getComputedStyle(p).position !== 'fixed') p = p.parentElement;
        if (!p || getComputedStyle(p).position !== 'fixed') return null;
      }
    }
  }
  if (!prior?.layer) return { el, layer, x: box.left, y: box.top, w: box.width, h: box.height };
  if (prior.layer !== layer || prior.x !== box.left || prior.y !== box.top ||
      prior.w !== box.width || prior.h !== box.height) return null;
  return modal && !modal.contains(el) ? 'dialog' : 'overlay';
}

function simpleBrowseClick(action, browse) {
  return browse === true && action.type === 'click' && action.effect === false && (!action.kind || action.kind === 'click') &&
    !action.target.frameId && !action.target.frameUrl && !action.target.deepRef && !action.dialog && !action.transport &&
    !action.interaction && !action.evidence && !action.preflightId && !action.modifiers &&
    (!action.button || action.button === 'left') && (!action.clickCount || action.clickCount === 1);
}

async function checkCover(target, timeoutMs, browse = false, scroll = false) {
  if (timeoutMs < 800 || !target.evaluateHandle) return;
  const until = performance.now() + timeoutMs;
  let prior = await target.evaluateHandle(pointerCover, { browse, scroll, frameMs: Math.min(1800, timeoutMs - 500) }, { timeout: timeoutMs });
  try {
    const state = await prior.evaluate(value => value?.frameTimeout ? 'timeout' : value?.scrolled ? 'scrolled' : Boolean(value));
    if (state === 'timeout') throw fastError('TARGET_NOT_ACTIONABLE', 'No frame after scroll; inspect the current target');
    if (!state) return;
    if (state === 'scrolled') {
      await delay(60);
      const before = prior;
      prior = await target.evaluateHandle(pointerCover, { browse, prior }, { timeout: Math.max(1, until - performance.now()) });
      await before.dispose().catch(() => {});
      const current = await prior.evaluate(value => value === 'changed' ? 'changed' : Boolean(value));
      if (current === 'changed') throw fastError('STALE_OBSERVATION', 'The click target was replaced during scrolling');
      if (!current) return;
    }
    await delay(500);
    const remaining = until - performance.now();
    if (remaining <= 0) throw fastError('TARGET_NOT_ACTIONABLE', 'Pointer check exceeded target resolution budget');
    const blocker = await target.evaluate(pointerCover, { browse, prior }, { timeout: remaining });
    if (blocker === 'changed') throw fastError('STALE_OBSERVATION', 'The click target was replaced while inspecting a blocker');
    if (blocker) throw fastError('TARGET_NOT_ACTIONABLE', 'Another layer covers the target. Inspect the blocker before acting.', {
      pointer: 'covered', blocker, dispatched: false, next: 'inspect-blocker'
    });
  } finally { await prior.dispose().catch(() => {}); }
}

function optionPoint(el, point) {
  if (window !== window.top || el.getRootNode() !== document || !el.isConnected ||
      !el.matches('[role="option"]') || el.closest('a,button,[data-private],[inert],[disabled],[aria-disabled=true],[aria-hidden=true]')) return null;
  const box = el.getBoundingClientRect();
  const x = point?.x ?? Math.floor(box.left + box.width / 2), y = point?.y ?? Math.floor(box.top + box.height / 2);
  if (x < box.left + 2 || x > box.right - 2 || y < box.top + 2 || y > box.bottom - 2) return null;
  for (let parent = el; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (Number(style.opacity) === 0 || style.visibility !== 'visible') return null;
  }
  const hit = document.elementFromPoint(x, y);
  if (!hit || !el.contains(hit) || hit.closest('a,button,input,select,textarea,label,[contenteditable],[role=button],[role=link]')) return null;
  return { x, y };
}

async function clickOnce(page, locator, options, check, proof, resolve, slowPointer) {
  const end = performance.now() + options.timeout;
  const remaining = () => {
    check();
    const ms = Math.ceil(end - performance.now());
    if (ms <= 0) throw fastError('TARGET_NOT_ACTIONABLE', 'Click deadline expired before dispatch');
    return ms;
  };
  const menu = await locator.evaluate(el => el.matches('[role="option"]') && !el.closest('button,a,[data-private]') &&
    el.getRootNode() === document && window === window.top, undefined, { timeout: remaining() });
  if (!menu) {
    if (slowPointer && remaining() > 800 && await verifiedSlowButton(page, locator, remaining, fastError, slowPointer)) {
      return { method: 'verified-button-point' };
    }
    // A slow map redraw can lose the native ACK after a radio already
    // switched. Only accept a transition of the same labelled control.
    const checkable = typeof proof.checked === 'boolean' && proof.selector &&
      await locator.evaluate(el => el.matches('label,input[type=radio],input[type=checkbox]'), undefined, { timeout: remaining() });
    if (!checkable) return locator.click({ ...options, timeout: remaining() });
    const control = await resolve({ selector: proof.selector }).catch(error => {
      if (error.code === 'TARGET_NOT_FOUND') return null;
      throw error;
    });
    if (!control) return locator.click({ ...options, timeout: remaining() });
    const node = await control.elementHandle({ timeout: remaining() });
    try {
      const bound = () => locator.evaluate((el, input) => input.isConnected && input.matches('input[type=radio],input[type=checkbox]') &&
        (el === input || el.control === input) && !input.indeterminate ? input.checked : null, node, { timeout: remaining() });
      const before = await bound();
      try { return await locator.click({ ...options, timeout: remaining() }); }
      catch (error) {
        if (error.name !== 'TimeoutError' || before !== !proof.checked) throw error;
        check();
        if (!await node.evaluate((el, checked) => el.isConnected && !el.indeterminate && el.checked === checked, proof.checked) ||
            !await control.evaluate((el, previous) => el === previous, node, { timeout: 500 })) throw error;
        check();
        return { method: 'checked-transition-after-timeout' };
      }
    } finally { await node.dispose().catch(() => {}); }
  }
  const node = await locator.elementHandle({ timeout: remaining() });
  try {
    const label = el => [el.id, el.getAttribute('role'), el.getAttribute('aria-label'), el.textContent].join('\u0000');
    const original = await node.evaluate(label);
    // A focused search box can keep an off-screen list scrolling for seconds
    // on an occluded window. Settle both scroll containers before hit testing.
    await node.evaluate(el => {
      const box = el.getBoundingClientRect();
      if (box.top < 0 || box.bottom > innerHeight || box.left < 0 || box.right > innerWidth) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      }
    });
    const verify = async () => {
      if (await locator.count() !== 1 || !await locator.evaluate((el, bound) => el === bound, node, { timeout: remaining() }) ||
          await node.evaluate(label) !== original) throw fastError('STALE_OBSERVATION', 'Menu option changed before click');
      check();
    };
    // A second scroll during a real elementHandle.click can stall on an
    // occluded window even after a successful trial. Only the trial may time
    // out here: after dispatch there is deliberately no retry.
    let trialTimedOut = false;
    try {
      await node.click({ ...options, timeout: Math.min(2200, remaining()), trial: true });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      trialTimedOut = true;
    }
    await verify();
    let point = await node.evaluate(optionPoint);
    // A transient opening backdrop can outlast the short trial when the
    // tab is in the background. Only wait before moving, never after a hit
    // changed. The same option must still be uniquely bound at each sample.
    while (!point && trialTimedOut && remaining() > 350) {
      await delay(100);
      await verify();
      point = await node.evaluate(optionPoint);
    }
    if (!point) throw fastError('TARGET_NOT_ACTIONABLE', 'Menu option is not directly reachable');
    for (const move of [false, true]) {
      if (move) { remaining(); await page.mouse.move(point.x, point.y); }
      await delay(Math.min(95, remaining()));
      await verify();
      if (!await node.evaluate(optionPoint, point)) throw fastError('TARGET_NOT_ACTIONABLE', 'Menu option moved or is covered');
    }
    remaining();
    await page.mouse.click(point.x, point.y);
    return { method: 'verified-option-point', trialTimedOut };
  } finally { await node.dispose().catch(() => {}); }
}

// One document turn for the whole assertion. No page content from unexpected
// targets, private subtrees or unsuccessful comparisons crosses the boundary.
function inspectOutcome({ goal, key, url }) {
  if (location.origin !== goal.origin || location.href !== url) return { reason: 'wrong-origin' };
  const state = window[key];
  if (!state || state.document !== document) return { reason: 'document-changing' };
  const { scope, checks } = goal;
  const sample = { url: location.href, document: state.epoch };
  const error = reason => ({ ...sample, reason });
  try {
    // Parse even when the scope does not yet exist, before dispatch.
    for (const c of checks) document.documentElement.matches(c.selector);
    const roots = scope ? document.querySelectorAll(scope) : [document];
    if (roots.length !== 1) return error(roots.length ? 'ambiguous-scope' : 'missing-scope');
    const restricted = '[data-private],[data-sensitive],input,textarea,select,[contenteditable],iframe,script,style,template';
    const hidden = '[hidden],[aria-hidden=true]';
    const shown = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true }) &&
      [...el.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
    const rows = checks.map(({ selector, text }) => {
      const found = roots[0].querySelectorAll(selector);
      if (found.length !== 1) return { reason: found.length ? 'ambiguous' : 'missing' };
      const el = found[0];
      if (!(el instanceof HTMLElement) || el.closest(restricted) || el.querySelector(restricted)) return { reason: 'restricted' };
      const sensitive = node => /password|passwd|pwd|api.?key|token|secret|otp|verification.?code/i.test(node.id + ' ' + (node.getAttribute('name') || ''));
      for (let p = el; p; p = p.parentElement) if (sensitive(p)) return { reason: 'restricted' };
      const descendants = el.getElementsByTagName('*');
      if (descendants.length > 128) return { reason: 'narrow-selector' };
      for (const child of descendants) if (sensitive(child)) return { reason: 'restricted' };
      if (el.closest(hidden) || !shown(el)) return { reason: 'hidden' };
      // innerText alone includes opacity-zero descendants.
      for (const child of descendants) {
        if (child.textContent.trim() && (child.matches(hidden) || !shown(child))) return { reason: 'hidden-content' };
      }
      const actual = el.innerText.trim().replace(/\s+/gu, ' ');
      return actual === text ? { matched: true, text: actual } : { reason: 'different' };
    });
    return { ...sample, checks: rows };
  } catch { return error('invalid-selector'); }
}

function directReadText(value) {
  const text = typeof value === 'string' ? redactSensitiveText(value) : null;
  const size = text?.length ?? value;
  if (size > 8000) throw fastError('CONTEXT_INSUFFICIENT', 'Text exceeds the bounded direct read; use scoped observe with textOffset continuation', { totalCharacters: size });
  return text;
}

export function createFastBrowser({ page: initialPage, context, signal, outputDir, pageTools, frameTools, showCursor = false, onEvent = async () => {} }) {
  const key = `__etm_${randomUUID().replaceAll('-', '')}`;
  const ids = new WeakMap();
  const refs = new Map();
  const rememberRef = (key, record) => {
    refs.delete(key);
    refs.set(key, record);
    if (refs.size > 1000) refs.delete(refs.keys().next().value);
  };
  const baselines = new Map();
  const attached = new Map();
  let pointerPositions = new WeakMap();
  const unsafePages = new WeakMap();
  const intentionallyClosed = new WeakSet();
  const cursor = createFastCursor({ enabled: showCursor });
  pageTools?.setCursorKey?.(cursor.key);
  pageTools?.setTargetResolver?.((selected, target) => {
    if (selected !== page) throw fastError('STALE_OBSERVATION', 'Capture belongs to the selected task page only');
    return locator(target, { timeoutMs: 1500 });
  });
  pageTools?.setCaptureWrapper?.((selected, screenshot) => cursor.without(selected, screenshot));
  let page = initialPage;
  let epoch = 0;
  let disposed = false;
  let stageRecorder = null;
  const htmlPastes = new WeakMap();
  const visualPreflights = new WeakMap();
  const visualClickKey = (target) => JSON.stringify([target.captureId, target.x, target.y, target.selector, target.frameId, target.frameUrl]);
  const timedVisualCheck = async (stage, action, options) => {
    const at = performance.now();
    const report = (event, error) => {
      try { stageRecorder?.({ stage, event, actionId: action.actionId, actionType: action.type,
        ...(event === 'begin' ? {} : { elapsedMs: performance.now() - at }), ...(error ? { code: error.code || 'FAILED' } : {}) }); }
      catch { /* diagnostics cannot change the action */ }
    };
    report('begin');
    try {
      const point = await pageTools.resolvePoint(page, action.target, options);
      report('end');
      return point;
    } catch (error) { report('fail', error); throw error; }
  };
  const dialogs = createAgentDialogs({ isPageOwned: (candidate) => candidate === page && attached.has(candidate) });
  const handlingDialogs = new WeakSet();
  const nativeAction = async (action, perform, binding) => {
    const record = (event, error) => { try { stageRecorder?.({ stage: 'native-action', event, actionId: action.actionId, actionType: action.type, ...(error ? { code: error.code || error.name || 'ACTION_FAILED' } : {}) }); } catch { /* diagnostics cannot alter execution */ } };
    record('begin');
    let dialogHandle, leaveWitness;
    try {
      active();
      if (unsafePages.has(page) || handlingDialogs.has(page)) throw fastError(unsafePages.get(page)?.code || 'UNEXPECTED_DIALOG', 'A native dialog interrupted action preparation');
      if (binding && (page !== binding.page || epoch !== binding.epoch)) throw fastError('STALE_OBSERVATION', 'Page or control ownership changed during action preparation');
      if (action.dialog) {
        const valid = () => !disposed && !signal?.aborted && !binding.commandSignal?.aborted && page === binding.page && epoch === binding.epoch &&
          (binding.deadlineAt === undefined || performance.now() < binding.deadlineAt);
        // Playwright supplies the Page, not the source frame, for a native
        // dialog. Do not infer approval across a different frame/origin.
        if (action.target?.frameId || action.target?.frameUrl || action.target?.deepRef ||
            page.frames().some((frame) => frame !== page.mainFrame() &&
              (!/^https?:\/\//u.test(frame.url()) || new URL(frame.url()).origin !== new URL(page.url()).origin))) {
          throw fastError('DIALOG_FRAME_SCOPE_UNCERTAIN', 'An expected dialog requires an unambiguous task-page source');
        }
        if (action.dialog.type === 'beforeunload') {
          leaveWitness = await armBeforeUnloadWitness(page, validateBeforeUnloadAction(action), { valid });
          if (unsafePages.has(page) || handlingDialogs.has(page)) throw fastError('UNEXPECTED_DIALOG', 'Another dialog interrupted navigation preparation');
        }
        dialogHandle = dialogs.arm(page, action.dialog, { beforeUnload: leaveWitness, valid });
      }
      leaveWitness?.begin();
      let result, navigationCancelled = false;
      try { result = await perform(); }
      catch (error) {
        // Playwright turns an intentional beforeunload dismissal into a
        // navigation error. Suppress it only provisionally, then require the
        // witnessed decision and same exact document below.
        if (!leaveWitness || action.dialog.decision !== 'dismiss' || !/(?:navigation cancelled by beforeunload dialog|net::ERR_ABORTED)/iu.test(error.message || '')) throw error;
        navigationCancelled = true;
      }
      if (dialogHandle) {
        const evidence = await dialogs.finish(dialogHandle);
        dialogHandle = null;
        if (!evidence.handled) throw fastError(evidence.reason || 'DIALOG_NOT_OBSERVED', 'The exact declared native dialog outcome was not observed');
        if (leaveWitness) {
          if (navigationCancelled !== (evidence.decision === 'dismiss')) throw fastError('DIALOG_NAVIGATION_UNVERIFIED', 'Expected navigation cancellation did not occur');
          await leaveWitness.verify(evidence.decision);
        }
        binding.dialogEvidence = { type: evidence.type, decision: evidence.decision };
      }
      record('end'); return result;
    } catch (error) {
      const failure = /\bETM_STALE_REFERENCE\b/u.test(error.message || '') ? fastError('STALE_OBSERVATION', 'The observed target or its record changed; observe again') : error;
      record('fail', failure); throw failure;
    } finally {
      if (dialogHandle) await dialogs.finish(dialogHandle).catch(() => {});
      await leaveWitness?.close();
    }
  };
  const id = (value) => { if (!ids.has(value)) ids.set(value, `page_${randomUUID().slice(0, 12)}`); return ids.get(value); };
  // Check the original address, not a redacted preview. Strict sessions use
  // website resource IDs, not URLs, so read only the configured identity first.
  const tabRow = async (value, { authorization: auth, identity } = {}, readTitle = true) => {
    if (value.isClosed()) return null;
    const url = value.url();
    const current = () => !value.isClosed() && value.url() === url;
    let verifyIdentity;
    try {
      if (auth && url !== 'about:blank') {
        const address = new URL(url);
        if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password ||
            !scopeIncludes(auth.origins, address.origin)) return null;
        if (auth.scope === 'profile') {
          if (!scopeIncludes(auth.resourceIds, url)) return null;
        } else {
          const read = spec => value.locator(spec.selector).evaluateAll((nodes, attribute) => nodes.length === 1
            ? (attribute ? nodes[0].getAttribute(attribute) : nodes[0].innerText.trim()) : null, spec.attribute);
          verifyIdentity = async () => {
            if (!identity?.account?.selector || !identity.resource?.selector || !current()) return false;
            const [account, resource] = await Promise.all([read(identity.account), read(identity.resource)]);
            return account === auth.accountId && resource && scopeIncludes(auth.resourceIds, resource) && current();
          };
          if (!await verifyIdentity()) return null;
        }
      }
      const title = readTitle && url !== 'about:blank' ? await value.title() : '';
      if (readTitle && verifyIdentity && !await verifyIdentity()) return null;
      return current() ? { value, url, title, pageId: id(value), selected: value === page } : null;
    } catch { return null; } // A closing/navigating or unverified tab is not a candidate.
  };
  const tabRows = async (guard, readTitle = true) => {
    const rows = await Promise.all(context.pages().map(value => tabRow(value, guard, readTitle)));
    const managed = new Set(context.pages());
    return rows.filter(row => row && managed.has(row.value) && !row.value.isClosed() && row.value.url() === row.url);
  };
  const emit = (type, summary) => { void Promise.resolve(onEvent({ type, summary, priority: 'high', dedupeKey: `${type}:${id(page)}:${epoch}` })).catch(() => {}); };
  const detach = value => {
    const handlers = attached.get(value);
    if (!handlers) return;
    value.off?.('framenavigated', handlers.navigation);
    value.off?.('dialog', handlers.dialog);
    value.off?.('close', handlers.close);
    attached.delete(value);
  };
  const attach = (value) => {
    if (disposed || attached.has(value) || value.isClosed?.()) return;
    let address = value.url?.();
    const navigation = (frame) => {
      if (frame !== value.mainFrame?.()) return;
      pointerPositions.delete(value);
      // replaceState can announce another navigation to exactly the same URL.
      // Keep bindings only as candidates: locator still requires the original
      // page, document nonce, connected node and record. In-flight actions
      // always retain their epoch fence, even for a same-URL event.
      const next = value.url?.();
      if (page === value) {
        epoch += 1;
        if (!next || next !== address) refs.clear();
      }
      address = next;
      void cursor.navigation(value);
    };
    const dialog = (dialogValue) => {
      const reject = () => {
        unsafePages.set(value, { code: 'UNEXPECTED_DIALOG', token: randomUUID() }); epoch += 1; refs.clear();
        emit('page.dialog', redactSensitiveText(dialogValue.message()).slice(0, 250));
        return dialogValue.dismiss().catch(() => {});
      };
      if (!dialogs.armed(value)) { void reject(); return; }
      handlingDialogs.add(value);
      void (async () => {
        try {
          const outcome = await dialogs.observe(value, dialogValue).catch(() => null);
          if (outcome?.handled) return;
          await reject();
        } finally { handlingDialogs.delete(value); }
      })().catch(() => {});
    };
    const close = () => {
      detach(value);
      if (page !== value) return;
      epoch += 1;
      refs.clear(); baselines.clear();
      if (!intentionallyClosed.has(value)) emit('browser.disconnected', 'Selected page closed');
    };
    value.on?.('framenavigated', navigation); value.on?.('dialog', dialog); value.on?.('close', close);
    attached.set(value, { navigation, dialog, close });
  };
  attach(page);
  void cursor.select(page);
  const active = () => {
    if (signal?.aborted) throw signal.reason || fastError('TASK_STOPPED', 'Stopped');
    if (disposed || page.isClosed?.()) throw fastError('BROWSER_DISCONNECTED', 'Browser page unavailable');
  };
  let serial = 0;
  const snapshotOf = async (selected, options) => {
    const before = epoch;
    try {
      // A page check should not serialize the entire observer on every call.
      if (!options.maxItems && !options.metadataOnly) {
        const metadata = await selected.evaluate(key => {
          const state = window[key];
          if (state?.document !== document) return;
          state.consume(state.observer.takeRecords());
          const doc = Object.getPrototypeOf(HTMLDocument.prototype);
          const title = Object.getOwnPropertyDescriptor(doc,'title').get.call(document);
          return { url: location.href, title, epoch: state.epoch, revision: state.revision };
        }, key);
        if (metadata) return metadata;
      }
      return await selected.evaluate(pageSnapshot, { ...options, serial: ++serial });
    }
    catch (error) {
      const message = error.message || '';
      if (/\bUNSAFE_TEXT_OFFSET\b/u.test(message)) throw fastError('UNSAFE_TEXT_OFFSET', 'Requested source offset creates a secret boundary; restart this field from offset 0');
      if (/\bCONTEXT_INSUFFICIENT\b/u.test(message)) throw fastError('CONTEXT_INSUFFICIENT', 'No redaction-stable boundary fits; request a larger full field read');
      const cause = /execution context was destroyed|cannot find context|navigat/iu.test(message) ? 'DOCUMENT_CHANGING' :
        /SyntaxError|not a valid selector/u.test(message) && options.scope ? 'INVALID_SELECTOR' :
        error.name === 'TypeError' || /TypeError/u.test(message) ? 'DOM_TYPE_ERROR' :
        error.name === 'RangeError' || /RangeError/u.test(message) ? 'DOM_RANGE_ERROR' : 'DOM_READ_FAILED';
      const details = { cause };
      if (cause === 'DOM_TYPE_ERROR' || cause === 'DOM_RANGE_ERROR') {
        // Metadata may be requested before authorization. Never broaden a
        // ref-only read to a selector or a peer-tab read to the selected tab.
        details.fallback = await isolatedStructure(selected, options.scope, () =>
          options.maxItems > 0 && !options.expectedRef && !options.peer && selected === page && epoch === before &&
          !disposed && !signal?.aborted && !unsafePages.has(selected) && !selected.isClosed?.());
      }
      throw fastError('OBSERVATION_UNAVAILABLE', 'Structure unavailable; use a scoped screenshot', details);
    }
  };
  const meta = async () => {
    active();
    const value = await snapshotOf(page, { key, cursorKey: cursor.key, scope: null, maxItems: 0, offset: 0 });
    return { pageId: id(page), pageVersion: `${epoch}:${value.epoch}:${value.revision}`, url: value.url, title: value.title };
  };
  function frameScope(target) {
    if (!target?.frameUrl && !target?.frameId) return page;
    if (frameTools) return frameTools.resolveFrame(page, target);
    let top, selected;
    try { top = new URL(page.url()); selected = new URL(target.frameUrl); } catch {}
    if (!top || !selected || top.origin !== selected.origin || !['http:', 'https:'].includes(selected.protocol)) {
      throw fastError('FRAME_ORIGIN_DENIED', 'Frame actions are limited to an exact same-origin frame');
    }
    const matches = page.frames().filter((frame) => frame !== page.mainFrame() && frame.url() === selected.href);
    if (matches.length !== 1) throw fastError(matches.length ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND', 'Frame URL must identify exactly one current child frame');
    return matches[0];
  }
  const guardLink = (action, browse) => {
    if (action.guardLink === undefined) return false;
    const ref = refs.get(action.target?.ref);
    if (action.guardLink !== true || !action.target?.ref || !/^r[0-9]+$/u.test(action.target.ref) ||
        Object.keys(action.target).length !== 1 || !simpleBrowseClick(action,browse) || action.expected ||
        !ref?.sameOriginLink || ref.pointer || ref.role !== 'link' || ref.nameExact === false ||
        !ref.name || ref.nameRange || ref.nameContinuation) {
      throw fastError('INVALID_TARGET','Guarded navigation requires a fresh visible native link reference');
    }
    return true;
  };
  const guardMap = (action, browse) => {
    const guard = action.guardMap;
    if (guard === undefined) return false;
    const ref = action.target?.ref;
    const row = refs.get(ref);
    const hit = row?.mapCandidate;
    if (browse !== true || action.effect !== false || action.guardLink !== undefined ||
        !guard || typeof guard !== 'object' || Array.isArray(guard) ||
        Object.keys(guard).some(key => !['kind', 'role', 'label', 'disambiguated'].includes(key)) ||
        !/^r[0-9]+$/u.test(ref) || Object.keys(action.target).length !== 1 ||
        action.strategy || action.interaction || action.preflightId || action.dialog || action.transport ||
        action.evidence || action.modifiers || action.kind && action.kind !== action.type) {
      throw fastError('INVALID_TARGET', 'Map gestures require a single inspected browse reference');
    }
    if (!hit || hit.ambiguous && guard.disambiguated !== true ||
        guard.kind !== hit.control.kind || guard.role !== hit.role || guard.label !== hit.label ||
        hit.control.disabled || hit.control.readonly) {
      throw fastError('STALE_OBSERVATION', 'Map candidate is unavailable or no longer matches the probe');
    }
    const field = item => ['search','text'].includes(item?.control?.kind) && ['searchbox','textbox','combobox'].includes(item.role);
    if (action.type === 'fill' && field(hit) && typeof action.value === 'string') return true;
    if (action.type === 'select' && hit.control.kind === 'select' && hit.role === 'combobox' && !hit.control.multiple &&
        typeof action.value?.value === 'string' && Object.keys(action.value).length === 1) return true;
    if (simpleBrowseClick(action, browse)) {
      if (['button','tab'].includes(hit.control.kind) && ['button','tab'].includes(hit.role)) return true;
      const sourceRef = action.expected?.target?.ref;
      const source = refs.get(sourceRef);
      if (hit.role === 'option' && hit.control.kind === 'option' && action.expected?.value === hit.label &&
          hit.control.dependsOn?.includes(sourceRef) && source?.pageId === row.pageId && source.pageVersion === row.pageVersion &&
          field(source.mapCandidate) && source.mapCandidate.control.controls?.includes(ref)) return true;
    }
    throw fastError('INVALID_TARGET', 'Map gesture does not match the observed local control');
  };
  const locator = async (target, { timeoutMs = 0, guarded = false, mapped = false, direct = false } = {}) => {
    active();
    if (!target || typeof target !== 'object') throw fastError('INVALID_TARGET', 'A structured target is required');
    if (target.deepRef) {
      if (!frameTools || target.ref || target.selector || target.role || target.text) throw fastError('INVALID_TARGET', 'Use only an inspected deep reference and its optional frame identity');
      return frameTools.locator(page, target);
    }
    const scope = frameScope(target);
    let value;
    if (target.ref) {
      if (scope !== page) throw fastError('INVALID_TARGET', 'Frame targets cannot reuse a top-level reference');
      const ref = refs.get(target.ref);
      const current = await meta();
      if (!ref || !sameDocument(ref.pageVersion, current.pageVersion) || ref.pageId !== current.pageId) throw fastError('STALE_OBSERVATION', 'Target document changed; observe the page again');
      if (mapped && ref.pageVersion !== current.pageVersion) throw fastError('STALE_OBSERVATION', 'The mapped scene changed; probe the target again');
      const prefix = guarded ? 'link:' : mapped ? 'map:' : direct ? 'direct:' : '';
      value = page.locator(`${FAST_REFERENCE_ENGINE}=${JSON.stringify({ key, ref: prefix + target.ref })}`);
    } else if (target.selector && typeof target.selector === 'string' && target.selector.length <= 2000) value = scope.locator(target.selector);
    else if (target.role && typeof target.name === 'string') value = scope.getByRole(target.role, { name: target.name, exact: true });
    else if (typeof target.text === 'string') value = scope.getByText(target.text, { exact: true });
    else throw fastError('INVALID_TARGET', 'Use selector, exact role/name, exact text or a fresh reference');
    let count;
    try { count = await value.count(); }
    catch (error) { if (/\bETM_STALE_REFERENCE\b/u.test(error.message || '')) throw fastError('STALE_OBSERVATION', 'The observed target or its record changed; observe again'); throw error; }
    if (target.ref && count !== 1) throw fastError('STALE_OBSERVATION', 'The originally observed target is no longer connected');
    if (!count && timeoutMs > 0) { await value.waitFor({ state: 'attached', timeout: timeoutMs }).catch(() => {}); count = await value.count(); }
    if (count !== 1) throw fastError(count ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND', `Target matched ${count} elements`, { target: redactSensitiveValue(target), matches: count });
    return value;
  };
  const pinTarget = async (target) => {
    if ((target?.frameUrl || target?.frameId) && !target?.deepRef) throw fastError('PREFLIGHT_FRAME_REF_REQUIRED', 'Use an exact deep frame reference for rehearsed frame actions');
    const original = await locator(target, { timeoutMs: 2500 });
    if (!await original.isVisible() || !await original.isEnabled()) throw fastError('TARGET_NOT_ACTIONABLE', 'Rehearsal did not find one visible and enabled target');
    if (target.ref || target.deepRef) return structuredClone(target);
    const state = await meta();
    const reference = await original.evaluate((element, stateKey) => {
      const documentState = element.ownerDocument.defaultView[stateKey];
      if (!element.isConnected || documentState?.document !== element.ownerDocument) return null;
      return documentState.bindReference(element);
    }, key, { timeout: 2500 });
    const current = await meta();
    if (!reference || state.pageId !== current.pageId || !sameDocument(state.pageVersion, current.pageVersion)) {
      throw fastError('STALE_OBSERVATION', 'Could not bind the actual target element in the current document');
    }
    rememberRef(reference, { pageId: state.pageId, pageVersion: state.pageVersion });
    return { ref: reference };
  };
  const condition = async (value) => {
    active();
    validateFastCondition(value);
    if (has(value, 'url') && page.url() !== value.url) return false;
    if (has(value, 'urlPrefix') && !page.url().startsWith(value.urlPrefix)) return false;
    if (!value.target && !value.selector) return true;
    let target;
    try { target = await locator(value.target || { selector: value.selector }); }
    catch (error) { if (error.code === 'TARGET_NOT_FOUND') return value.state === 'absent'; throw error; }
    if (value.state === 'absent') return false;
    if (value.state === 'actionable' && (!await target.isVisible() || !await target.isEnabled())) return false;
    if (value.state === 'hidden' && await target.isVisible()) return false;
    if (value.state === 'visible' && !await target.isVisible()) return false;
    if (has(value, 'attribute') && await target.getAttribute(value.attribute) !== (value.equals === null ? null : String(value.equals))) return false;
    if (has(value, 'checked')) {
      const state = await target.evaluate(element => {
        const role = element.getAttribute('role'), aria = element.getAttribute('aria-checked');
        const native = element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type);
        const supported = native || ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role);
        return { supported, available: native && aria === null || ['true', 'false', 'mixed'].includes(aria), checked: element.indeterminate || aria === 'mixed' ? 'mixed' : aria !== null ? aria === 'true' : Boolean(element.checked) };
      });
      if (!state.supported || !state.available) throw fastError('INVALID_CONDITION', 'checked requires an actual checkable control with a known state');
      if (state.checked !== value.checked) return false;
    }
    if (has(value, 'value') || has(value, 'values')) {
      const state = await target.evaluate(element => ({ editable: element.isContentEditable, select: element.tagName === 'SELECT',
        multiple: element.tagName === 'SELECT' && element.multiple, values: element.tagName === 'SELECT' ? [...element.selectedOptions].map(option => option.value) : null }));
      if (has(value, 'values')) {
        if (!state.select) throw fastError('INVALID_CONDITION', 'values requires a native select control');
        if (JSON.stringify([...state.values].sort()) !== JSON.stringify([...value.values].sort())) return false;
      } else {
        if (state.multiple) throw fastError('INVALID_CONDITION', 'Multiple select proof requires exact values, not its first value');
        if ((state.editable ? await target.innerText() : await target.inputValue()) !== String(value.value)) return false;
      }
    }
    if (has(value, 'text') && (await target.innerText()).trim() !== value.text) return false;
    if (has(value, 'includes') && !(await target.innerText()).includes(value.includes)) return false;
    return !['state', 'attribute', 'value', 'values', 'text', 'includes', 'checked'].some(key => has(value, key)) ? await target.isVisible() : true;
  };
  return {
    meta, locator, condition,
    // A wakeup only asks the caller to recheck. Never turn a mutation into
    // a successful verify. Host timer covers suspended/background renderer
    // timers, CSS and property-only changes not seen by MutationObserver.
    async waitForChange(source, ms, stop, ref) {
      active();
      const selected = page;
      if (!source || !selected.on) return delay(ms, stop);
      if (stop.aborted || selected.url() !== source.url) return;
      const [, documentId, revision] = source.pageVersion.split(':');
      return new Promise(resolve => {
        const finish = event => {
          clearTimeout(timer);
          for (const type of ['framenavigated','popup','close']) selected.off(type, finish);
          stop.removeEventListener('abort', finish);
          resolve(event === 'control');
        };
        const timer = setTimeout(finish, ms);
        stop.addEventListener('abort', finish, { once: true });
        for (const type of ['framenavigated','popup','close']) selected.on(type, finish);
        selected.evaluate(({key, documentId, revision, ms, ref}) => {
          const state = window[key];
          if (state?.epoch !== documentId || state.document !== document) return;
          return new Promise(done => {
            // Keep at most one waiting closure even when page timers throttle.
            state.wake?.();
            const wake = () => {
              clearTimeout(timer);
              if (state.wake === wake) state.wake = null;
              done(ref && (state.references.get(ref)?.toggleAt > revision || state.outputAt > revision) ? 'control' : '');
            };
            const timer = setTimeout(wake, ms);
            state.wake = wake;
            if (state.revision !== revision) wake();
          });
        }, { key, documentId, revision: Number(revision), ms, ref }).then(finish, finish);
      });
    },
    async collectMeta() {
      active();
      const selected = page;
      const { epoch: documentId, revision, ...metadata } = await snapshotOf(selected, { key, cursorKey: cursor.key, metadataOnly: true });
      if (metadata.unavailable) throw fastError('OBSERVATION_UNAVAILABLE', 'Document root is not ready', { cause: metadata.unavailable });
      return redactSensitiveValue({ ...metadata, pageId: id(selected), pageVersion: `${epoch}:${documentId}:${revision}`,
        metadataOnly: true, items: [], ...(unsafePages.has(selected) && { warning: unsafePages.get(selected).code }) });
    },
    async publicArticleAllowed(expectedUrl) {
      active();
      // The same public-document gate used for discovery must still hold
      // on arrival. Return a boolean only, never the marker or its value.
      return page.evaluate(({key,expectedUrl}) => {
        const state = window[key];
        if (location.href !== expectedUrl || state?.document !== document || !state.publicPage()) return false;
        if (location.href !== location.origin + location.pathname ||
            /\b(?:account|admin|profile|login|logout|password|checkout|verify|auth|captcha|dashboard)\b/iu.test(
              decodeURIComponent(location.pathname).normalize('NFKC').replace(/[_-]+/gu,' '))) return false;
        const privateRoots = document.querySelectorAll('[data-private],[data-sensitive],[data-user-id],[data-account-id]');
        if (privateRoots.length > 64 || Array.from(privateRoots).some(el =>
          !el.closest('[hidden],[aria-hidden=true]') && el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))) return false;
        const heading = document.querySelector('h1,[role=heading]');
        return !heading || !/captcha|verify (?:you are|that you)|security check|access denied|人机验证|安全验证/iu.test(heading.innerText?.slice(0,256));
      }, {key,expectedUrl}).catch(() => false);
    },
    tabId: id,
    get page() { return page; },
    get unsafe() { return unsafePages.get(page)?.code || null; },
    get unsafeToken() { return unsafePages.get(page)?.token || null; },
    clearUnsafe(token) { const value = unsafePages.get(page); if (value?.code !== 'UNEXPECTED_DIALOG' || token && value.token !== token) return false; unsafePages.delete(page); return true; },
    setStageRecorder(value) { stageRecorder = typeof value === 'function' ? value : null; },
    setCursorEnabled: (value) => cursor.setEnabled(value),
    pauseCursor: (value) => cursor.setPaused(value),
    get cursorState() { return { enabled: cursor.enabled, paused: cursor.paused, position: cursor.position }; },
    async readOutcome(goal, url) {
      active();
      const selected = page;
      let snapshot;
      try { snapshot = await selected.evaluate(inspectOutcome, { goal, key, url }); }
      catch { throw fastError('OBSERVATION_UNAVAILABLE', 'Outcome document changed while reading'); }
      if (snapshot.reason === 'document-changing') throw fastError('OBSERVATION_UNAVAILABLE', 'Inspect the current document');
      return { ...snapshot, pageId: id(selected) };
    },
    withoutCursor: (capture) => cursor.without(page, capture),
    pinTarget,
    async adoptActionPopup(candidate, expectedUrl) {
      active();
      const opener = page;
      if (candidate.isClosed() || candidate.url() !== expectedUrl || await candidate.opener() !== opener) {
        throw fastError('POPUP_UNVERIFIED', 'The popup no longer matches the authorized action and opener');
      }
      if (context.adoptApprovedPopup) await context.adoptApprovedPopup(candidate, opener);
      if (page !== opener || !context.pages().includes(candidate) || candidate.url() !== expectedUrl || candidate.isClosed()) {
        throw fastError('POPUP_UNVERIFIED', 'The exact popup could not be bound to this task');
      }
      attach(candidate);
      return { openedPageId: id(candidate), openerPageId: id(opener) };
    },
    async saveActionDownload(download) {
      if (!outputDir) throw fastError('OUTPUT_DIRECTORY_REQUIRED', 'Download requires the task output directory');
      const temporary = await download.path();
      const file = temporary && await stat(temporary);
      if (!file?.isFile() || file.size > 25 * 1024 * 1024) throw fastError('DOWNLOAD_SIZE_UNSUPPORTED', 'Evidence download must be a regular file up to 25 MiB');
      const evidenceRef = `download-${randomUUID()}-${path.basename(download.suggestedFilename()).replace(/[^A-Za-z0-9._-]/gu, '_').slice(-100) || 'file'}`;
      await download.saveAs(path.join(outputDir, evidenceRef));
      return { evidenceRef, bytes: file.size };
    },
    async positionCursor(target, { click = false } = {}) { return cursor.point(page, await locator(target), { click }); },
    invalidate() { epoch += 1; refs.clear(); baselines.clear(); pointerPositions = new WeakMap(); },
    async probe(options, { plan = false } = {}) {
      const search = probeSearch(options);
      if (plan) search.plan = true;
      return this.observe({ scope: options.scope, maxItems: options.maxItems ?? 3, offset: options.offset }, search);
    },
    async observe(options = {}, search) {
      active();
      if (options.detail !== undefined && !['compact', 'full'].includes(options.detail)) throw fastError('INVALID_COMMAND', 'detail must be compact or full');
      const textMode = options.textMode || (options.detail === 'full' ? 'full' : 'own');
      if (!['own', 'full'].includes(textMode)) throw fastError('INVALID_COMMAND', 'textMode must be own or full');
      if (options.ref && options.scope) throw fastError('INVALID_COMMAND', 'Use either ref or scope, not both');
      // pageSnapshot resolves the exact node and row inside the read itself.
      // No locator count or second selector lookup on this path.
      const binding = options.ref && refs.get(options.ref);
      if (options.ref && binding?.pageId !== id(page)) throw fastError('STALE_OBSERVATION', 'Reference is not on this page');
      const scope = binding?.selector || options.scope || null;
      const maxItems = boundedInteger(options.maxItems, 60, 200, 'maxItems');
      if (options.maxChars !== undefined) boundedInteger(options.maxChars, 12000, 64000, 'maxChars', 512);
      const captureMaxChars = boundedInteger(options.captureMaxChars, options.maxChars ?? 12000, 64000, 'captureMaxChars', 512);
      const offset = boundedInteger(options.offset, 0, Number.MAX_SAFE_INTEGER, 'offset', 0);
      const textOffset = boundedInteger(options.textOffset, 0, 10000000, 'textOffset', 0);
      const maxTextChars = boundedInteger(options.maxTextChars, 2000, 8000, 'maxTextChars');
      const valueOffset = boundedInteger(options.valueOffset, 0, 10000000, 'valueOffset', 0);
      const maxValueChars = boundedInteger(options.maxValueChars, 512, 8000, 'maxValueChars');
      const nameOffset = boundedInteger(options.nameOffset, 0, 10000000, 'nameOffset', 0);
      const maxNameChars = boundedInteger(options.maxNameChars, 512, 8000, 'maxNameChars');
      // The page never receives previously learned destination hashes.
      // Keep its same-scan address table transient and local to the Worker.
      const {shortcutDestination,shortcutEvidence,...publicSearch}=search || {};
      const captureDestinations=shortcutEvidence===true && search.directory===true && search.role==='link' &&
        !search.query && !search.exact && !search.terms && !scope && !offset;
      const snapshot = await snapshotOf(page, { key, cursorKey: cursor.key, scope, expectedRef: options.ref, redactionRules: TEXT_REDACTION_RULES, descriptorRules: DESCRIPTOR_REDACTION_RULES, maxItems, offset, fields: options.fields, search:search && publicSearch, captureDestinations, textMode, textOffset, maxTextChars, valueOffset, maxValueChars, nameOffset, maxNameChars });
      const destinations=snapshot.destinations;
      delete snapshot.destinations;
      if (snapshot.unavailable) throw fastError('OBSERVATION_UNAVAILABLE', 'Document root is not ready; retry observation', { cause: 'DOCUMENT_NOT_READY' });
      if (snapshot.staleRef) throw fastError('STALE_OBSERVATION', 'Target element changed while expanding its reference');
      const version = `${epoch}:${snapshot.epoch}:${snapshot.revision}`;
      if (binding && (refs.get(options.ref) !== binding || !sameDocument(binding.pageVersion, version)))
        throw fastError('STALE_OBSERVATION', 'Document changed while expanding its reference');
      const mapCandidates = new Map();
      const remember = rows => {
        for (const item of rows) if (item.ref) {
          rememberRef(item.ref, { ...item, pageId: id(page), pageVersion: version, mapCandidate: mapCandidates.get(item.ref) });
          if (item.revealRef && !refs.has(item.revealRef)) rememberRef(item.revealRef,{ pageId:id(page),pageVersion:version });
        }
      };
      if (snapshot.unsupported) {
        remember(snapshot.scopeCandidates);
        throw fastError('CONTEXT_INSUFFICIENT', `Observation scope matched ${snapshot.scopeMatches} elements`, {
          pageId: id(page), pageVersion: version, matches: snapshot.scopeMatches, scopeCandidates: redactSensitiveValue(snapshot.scopeCandidates),
          next: snapshot.scopeCandidates.length ? 'inspect-scope-candidate' : 'inspect-page'
        });
      }
      if (options.textPageId && options.textPageId !== id(page) || options.textPageVersion && options.textPageVersion !== version) throw fastError('STALE_OBSERVATION', 'Text continuation changed; restart the scoped read before combining context');
      if (search?.terms) {
        const { epoch: _, revision: __, ...advisory } = snapshot;
        if (!advisory.warning && !advisory.partialSearch && !advisory.loading && !unsafePages.has(page)) {
          for (const group of advisory.matches) for (const hit of group.candidates) {
            const ambiguous = group.ambiguous && group.count === group.candidates.length;
            if ((hit.ref === group.recommended || ambiguous) && hit.match === 'exact' && hit.control &&
                !hit.private && !hit.pointer && hit.label && !hit.label.includes('…')) {
              mapCandidates.set(hit.ref, { ...hit, ambiguous });
            }
          }
        }
        remember(advisory.matches.flatMap(group => group.candidates));
        if (advisory.blockerPanel) remember(advisory.blockerPanel.controls);
        if (unsafePages.get(page)) {
          advisory.warning = unsafePages.get(page).code;
          for (const group of advisory.matches) delete group.recommended;
        }
        const scene = { ...advisory, pageId: id(page), pageVersion: version };
        if (!search.entry) return redactSensitiveValue(scene);
        const entry = compactObservation(scene, { maxChars:captureMaxChars, maxItems, offset });
        remember(entry.items);
        return entry;
      }
      let current = compactObservation({ ...snapshot, epoch: undefined, revision: undefined, pageId: id(page), pageVersion: version }, { ...options, maxChars: captureMaxChars, maxItems, offset });
      remember(current.items);
      if (search) {
        const { from, to, total, next } = current.search;
        // A byte cutoff can truncate a sparse set of hits at an arbitrary
        // scene index. Resume at the first unsent hit, not the hit count.
        const resume = snapshot.items[current.items.length]?.searchIndex ?? next ?? to;
        current.search = { from, to, total };
        current.omitted.after = Math.max(0, total - resume);
        current.continuation = resume < total ? { offset: resume } : null;
        current.partialSearch = from > 0 || resume < total || Boolean(current.unreadable);
        if (unsafePages.get(page)) current.warning = unsafePages.get(page).code;
        if (captureDestinations && destinations?.length && !current.partialSearch && !current.warning &&
            !current.accessBarrier && !current.ambiguous && cleanInformationURL(current.url)) {
          const origin=new URL(current.url).origin;
          const hashes=destinations.map(url=>{
            if (!url || !cleanInformationURL(url,origin)) return;
            // Canonical URL.href is ASCII without whitespace (same as hashSiteSkillName).
            const hash=createHash('sha256').update(url).digest('hex');
            if (shortcutDestination===undefined || shortcutDestination===hash) return hash;
          });
          for (const item of current.items) {
            const hash=item.sameOriginLink && hashes[item.linkKey-1];
            if (hash && item.name && item.nameExact!==false && (!item.pointer || item.pointer==='offscreen'))
              item.destinationHash=hash;
          }
          // A shortcut hint must never turn a complete directory into a partial one.
          if (JSON.stringify(current).length>captureMaxChars)
            for (const item of current.items) delete item.destinationHash;
        }
        if (search.query && !current.partialSearch && !current.warning && current.items.length > 1) {
          const ready = current.items.filter(item => item.region && !item.pointer && item.nameExact !== false &&
            !item.name?.includes('[REDACTED]') && item.name?.normalize('NFKC').toLowerCase().trim() === search.query);
          if (ready.length > 1 || current.ambiguous) current.ambiguous = true;
          else if (ready.length === 1) current.recommended = ready[0].ref;
        }
        return current;
      }
      const scopeKey = JSON.stringify([options.ref, scope, offset, maxItems, options.fields || null, textOffset, maxTextChars, textMode, captureMaxChars, valueOffset, maxValueChars, nameOffset, maxNameChars]);
      const previous = baselines.get(options.baselineId);
      const baselineId = `observation_${randomUUID().slice(0, 12)}`;
      const original = current;
      if (options.baselineId && !current.unreadable && previous?.scopeKey === scopeKey && !previous.value.unreadable && previous.value.pageId === current.pageId && previous.documentEpoch === snapshot.epoch) current = observationDelta(previous.value, current);
      else if (options.baselineId) current = { ...current, baselineReset: true };
      baselines.set(baselineId, { value: original, scopeKey, documentEpoch: snapshot.epoch });
      while (baselines.size > 16) baselines.delete(baselines.keys().next().value);
      if (showCursor && !cursor.position) await cursor.point(page, null, { anchor: true });
      return { ...current, baselineId, ...(unsafePages.get(page) ? { warning: unsafePages.get(page).code } : {}) };
    },
    async observePages(pageIds, options = {}) {
      active();
      if (options.detail !== undefined && !['compact', 'full'].includes(options.detail)) throw fastError('INVALID_COMMAND', 'detail must be compact or full');
      const textMode = options.textMode || (options.detail === 'full' ? 'full' : 'own');
      if (!['own', 'full'].includes(textMode)) throw fastError('INVALID_COMMAND', 'textMode must be own or full');
      return Promise.all(pageIds.map(async (pageId) => {
        const value = context.pages().find((item) => id(item) === pageId && !item.isClosed());
        if (!value) throw fastError('TARGET_NOT_FOUND', 'Selected observation tab no longer exists', { pageId });
        const snapshot = await snapshotOf(value, { key, cursorKey: cursor.key, peer: true, scope: options.scope || null, redactionRules: TEXT_REDACTION_RULES, descriptorRules: DESCRIPTOR_REDACTION_RULES, maxItems: boundedInteger(options.maxItems, 30, 200, 'maxItems'), offset: boundedInteger(options.offset, 0, Number.MAX_SAFE_INTEGER, 'offset', 0), textMode,
          textOffset: boundedInteger(options.textOffset, 0, 10000000, 'textOffset', 0), maxTextChars: boundedInteger(options.maxTextChars, 1000, 8000, 'maxTextChars'),
          valueOffset: boundedInteger(options.valueOffset, 0, 10000000, 'valueOffset', 0), maxValueChars: boundedInteger(options.maxValueChars, 512, 8000, 'maxValueChars'),
          nameOffset: boundedInteger(options.nameOffset, 0, 10000000, 'nameOffset', 0), maxNameChars: boundedInteger(options.maxNameChars, 512, 8000, 'maxNameChars') });
        if (snapshot.unavailable) throw fastError('OBSERVATION_UNAVAILABLE', 'Tab document root is not ready; retry observation', { pageId, cause: 'DOCUMENT_NOT_READY' });
        if (snapshot.unsupported) throw fastError('CONTEXT_INSUFFICIENT', 'Tab observation scope is not unique', { pageId, matches: snapshot.scopeMatches });
        const version = `${epoch}:${snapshot.epoch}:${snapshot.revision}`;
        if (options.textPageId && options.textPageId !== pageId || options.textPageVersion && options.textPageVersion !== version) throw fastError('STALE_OBSERVATION', 'Text continuation changed; restart the scoped read before combining context');
        const result = compactObservation({ ...snapshot, epoch: undefined, revision: undefined, pageId, pageVersion: version }, { maxChars: options.maxChars ?? 4000, maxItems: options.maxItems ?? 30, offset: options.offset ?? 0 });
        // A reference belongs to the selected page's latest observation. Peer
        // tab reads use their selectors plus pageId; they never move selection.
        return { ...result, referenceMode: 'selectors-with-pageId', items: result.items.map(({ ref, ...item }) => {
          for (const name of ['text', 'name', 'value']) if (item[`${name}Continuation`]) { const { ref: continuationRef, ...continuation } = item[`${name}Continuation`]; item[`${name}Continuation`] = { ...continuation, scope: item.selector }; }
          return item;
        }) };
      }));
    },
    // One synchronous renderer turn. Never resolve a missing ref by position,
    // selector or label, and never read past a stale row or an oversized field.
    async readRefs(names, source) {
      active();
      const selected = page;
      const [, documentId] = source.pageVersion.split(':');
      const stale = names.findIndex(name => {
        const ref = refs.get(name);
        return ref?.pageId !== source.pageId || !sameDocument(ref.pageVersion, source.pageVersion);
      });
      const sample = await selected.evaluate(({ key, documentId, url, names }) => {
        const state = window[key];
        if (state?.epoch !== documentId || state.document !== document || location.href !== url) return;
        state.consume(state.observer.takeRecords());
        const innerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText').get;
        const values = [];
        for (const name of names) {
          const node = state.referenceNode(name);
          if (!(node instanceof HTMLElement) || state.references.get(name).url !== url) break;
          const value = innerText.call(node);
          if (value.length > 8000) { values.push(value.length); break; }
          values.push(value);
        }
        return { values, revision: state.revision };
      }, { key, documentId, url: source.url, names: stale < 0 ? names : names.slice(0, stale) });
      active();
      if (!sample || page !== selected || id(page) !== source.pageId || String(epoch) !== source.pageVersion.split(':')[0]) {
        throw fastError('STALE_OBSERVATION', 'Document changed during read; observe again');
      }
      return { pageVersion: [epoch,documentId,sample.revision].join(':'), texts: sample.values.map(directReadText) };
    },
    async sampleResult(target, timeout) {
      const element = await locator(target);
      const text = await element.evaluate(el => {
        const blocked = '[hidden],[aria-hidden=true],[aria-busy=true],[data-loading=true],progress:not([value]),[role=progressbar]:not([aria-valuenow]),[inert],[data-private],[data-sensitive],input[type=password],input[autocomplete=one-time-code]';
        if (!el.isConnected || !el.getClientRects().length ||
            !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
            el.closest(blocked) || el.querySelector(blocked)) return null;
        return el.innerText?.trim().slice(0, 8001) ?? null;
      }, null, { timeout });
      if (text === null) return null;
      if (text.length > 8000) throw fastError('CONTEXT_INSUFFICIENT', 'Choose a smaller result region');
      return redactSensitiveText(text);
    },
    async read(target, { publicURL }={}) {
      let value;
      try { value=await locator(target); }
      catch(error) {
        // Browser accessibility names sometimes include decorative link icons.
        // Only a standalone public read can use exact rendered heading text.
        // Never change locator semantics for clicks, assertions or write guards.
        if (error.code!=='TARGET_NOT_FOUND' || !publicURL || target.role!=='heading' ||
            !target.name || Object.keys(target).some(k=>k!=='role' && k!=='name') ||
            !await this.publicArticleAllowed(publicURL)) throw error;
        const match=await page.evaluate(({name,url})=>{
          if (location.href!==url) return false;
          const nodes=document.querySelectorAll('h1,h2,h3,h4,h5,h6');
          if (nodes.length>256) return false;
          const exact=Array.from(nodes).filter(n=>n.innerText.trim().replace(/\s+/gu,' ')===name);
          const h=exact[0];
          const skip='[hidden],[aria-hidden=true],form,[contenteditable],[inert],[data-private],[data-sensitive],[data-account-id],[data-user-id]';
          return exact.length===1 && !h.closest(skip) && !h.querySelector(skip) &&
            !h.matches('[role],[aria-label],[aria-labelledby]') &&
            h.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && h.getClientRects().length>0 &&
            h.innerText.trim().replace(/\s+/gu,' ');
        },{name:target.name,url:publicURL});
        if (!match || !await this.publicArticleAllowed(publicURL)) throw error;
        return redactSensitiveText(match);
      }
      return directReadText(await value.innerText());
    },
    async readSelection(target) {
      const frame = target?.frameId || target?.frameUrl ? frameScope(target) : null;
      const value = await locator(target);
      if (!await value.isVisible()) throw fastError('SELECTION_PRIVATE', 'Selection target is not visible');
      const result = await value.evaluate(pageEditorOperation, { selectionOnly: true });
      if (frame && frameScope(target) !== frame) throw fastError('STALE_OBSERVATION', 'The selected frame changed during readback');
      if (result.code) throw fastError(result.code, 'Selection must be bounded to this exact, visible, non-private element');
      return redactSensitiveText(result.text);
    },
    async readIdentifier(target, attribute) {
      const value = await locator(target);
      const result = attribute ? await value.getAttribute(attribute) : (await value.innerText()).trim();
      if (!result || result.length > 256) throw fastError('IDENTITY_UNVERIFIED', 'Object identity is missing or unbounded');
      return result;
    },
    async refresh(url) {
      active();
      if (url) await page.goto(url, { timeout: 10000, waitUntil: 'domcontentloaded' });
      else await page.reload({ timeout: 10000, waitUntil: 'domcontentloaded' });
      epoch += 1; refs.clear(); baselines.clear();
    },
    async identity(config, { timeoutMs = 0 } = {}) {
      if (!config?.account?.selector || !config.resource?.selector) throw fastError('IDENTITY_UNVERIFIED', 'Configure actual page account and resource identity selectors before protected operations');
      const read = async (spec, field) => {
        let value;
        try { value = await locator({ selector: spec.selector }, { timeoutMs }); }
        catch (error) { error.details = { ...error.details, phase: 'identity', field }; throw error; }
        return String(spec.attribute ? await value.getAttribute(spec.attribute) : (await value.innerText()).trim());
      };
      return { accountId: await read(config.account, 'account'), resourceId: config.resource ? await read(config.resource, 'resource') : null };
    },
    async validateAction(action, timeoutMs = 5000, { browse, direct } = {}) {
      validateAgentActionShape(action);
      const guarded = guardLink(action,browse);
      const mapped = guardMap(action,browse);
      if (action.dialog?.type === 'beforeunload') {
        const spec = validateBeforeUnloadAction(action);
        if (page.url() !== spec.fromUrl || page.frames().length !== 1) throw fastError('DIALOG_SOURCE_OUT_OF_SCOPE', 'Leave confirmation requires the current authorized single-frame source document');
      }
      if (['navigate', 'back', 'forward', 'reload', 'new-tab', 'close-tab'].includes(action.type) || ['scroll', 'key', 'type'].includes(action.type) && !action.target) return;
      if (action.target?.x !== undefined) {
        if (pageTools) {
          if (!action.target.captureId) throw fastError('CAPTURE_REQUIRED', 'Coordinate actions require a fresh captureId and image point');
          if (action.type === 'click') {
            visualPreflights.delete(action);
            const bind = { page, epoch, key: visualClickKey(action.target) };
            await timedVisualCheck('visual-preflight', action);
            if (page === bind.page && epoch === bind.epoch && visualClickKey(action.target) === bind.key) visualPreflights.set(action, bind);
          } else await pageTools.resolvePoint(page, action.target);
          if (action.type === 'drag') {
            if (action.to?.captureId !== action.target.captureId) throw fastError('INVALID_TARGET', 'Visual drag needs two points from the same capture');
            await pageTools.resolvePoint(page, action.to);
          }
        }
        return;
      }
      const value = await locator(action.target, { timeoutMs, guarded, mapped, direct });
      if (action.type !== 'upload' && !await value.isVisible() || !await value.isEnabled()) throw fastError('TARGET_NOT_ACTIONABLE', 'Target is not visible and enabled');
      if (action.type === 'click' && !action.target.frameId && !action.target.frameUrl && !action.target.deepRef) {
        await checkCover(value, timeoutMs, simpleBrowseClick(action, browse));
      }
      if (action.type === 'drop-files') {
        if (await value.evaluate(pageFileDrop, { checkOnly: true }, { timeout: timeoutMs }) !== 'ready') throw fastError('DROP_TARGET_UNSAFE', 'The selected file-drop target must be a visible, unobscured, non-private element');
        await inspectDropFilePaths(action.value);
      }
      if (action.type === 'paste-content' && !await value.evaluate(pageEditorOperation, { checkOnly: true }, { timeout: timeoutMs })) {
        throw fastError('PASTE_TARGET_UNSAFE', 'Paste requires a non-private editable control');
      }
      if (action.type === 'paste-content' && action.format === 'html') htmlPastes.set(action, await sanitizeAgentPasteHtml(page, action.value));
      if (action.type === 'drag') await locator(action.to, { timeoutMs });
      if (['upload', 'upload-chooser'].includes(action.type) && !(Array.isArray(action.value) ? action.value : [action.value]).every((file) => typeof file === 'string' && path.isAbsolute(file))) throw fastError('INVALID_TARGET', 'Upload requires explicitly authorized absolute file paths');
      if (action.type === 'set-checked' && typeof action.value !== 'boolean') throw fastError('INVALID_TARGET', 'Set checked requires a boolean value');
    },
    async act(action, timeoutMs = 5000, expectedScene) {
      active();
      validateAgentActionShape(action);
      const guarded = guardLink(action,expectedScene?.browse);
      const mapped = guardMap(action,expectedScene?.browse);
      const previous = pointerPositions.get(page);
      if (action.type !== 'fill') pointerPositions.delete(page);
      const binding = { page, epoch, commandSignal: expectedScene?.signal, deadlineAt: expectedScene?.deadlineAt };
      const deadlineAt = expectedScene?.deadlineAt;
      if (deadlineAt !== undefined && !Number.isFinite(deadlineAt)) throw fastError('INVALID_COMMAND', 'Action deadline must be a finite monotonic timestamp');
      const checkDeadline = () => {
        if (deadlineAt === undefined) return;
        const remaining = deadlineAt - performance.now();
        if (remaining <= 0) throw fastError('CONDITION_TIMEOUT', 'Action group deadline expired before native dispatch');
        timeoutMs = timeoutMs > 0 ? Math.min(timeoutMs, remaining) : remaining;
      };
      checkDeadline();
      if (expectedScene !== undefined) {
        const expectedPageId = expectedScene?.pageId, expectedVersion = expectedScene?.pageVersion;
        if (typeof expectedPageId !== 'string' || typeof expectedVersion !== 'string') throw fastError('INVALID_COMMAND', 'Expected action scene needs pageId and pageVersion');
        const current = await meta();
        if (expectedScene.direct && current.url !== expectedScene.url) throw fastError('SCENE_CHANGED', 'Address changed after validation');
        if (page !== binding.page || epoch !== binding.epoch || current.pageId !== expectedPageId
          || !sameDocument(current.pageVersion, expectedVersion) || current.pageVersion.split(':')[0] !== expectedVersion.split(':')[0]) {
          throw fastError('STALE_OBSERVATION', 'Page, document or control ownership changed after the action was approved');
        }
        checkDeadline();
      }
      const boundFrames = [action.target, action.to].filter((target) => target?.frameUrl || target?.frameId).map((target) => [target, frameScope(target)]);
      const checkCurrent = () => {
        active();
        checkDeadline();
        if (binding.commandSignal?.aborted) throw binding.commandSignal.reason || fastError('TASK_STOPPED', 'Action was stopped');
        if (page !== binding.page || epoch !== binding.epoch) throw fastError('STALE_OBSERVATION', 'Page or control ownership changed before dispatch');
        if (expectedScene?.direct && action.type !== 'new-tab' && page.url() !== expectedScene.url)
          throw fastError('SCENE_CHANGED', 'Address changed before native dispatch');
        if (unsafePages.has(page) || handlingDialogs.has(page)) throw fastError('UNEXPECTED_DIALOG', 'A native dialog interrupted the current action');
        for (const [target, expected] of boundFrames) if (frameScope(target) !== expected) throw fastError('STALE_OBSERVATION', 'The frame changed before dispatch');
      };
      const native = perform => nativeAction(action, () => {
        checkCurrent();
        return perform();
      }, binding);
      let result;
      if (action.type === 'navigate') {
        await cursor.navigation(page);
        const url = new URL(action.value);
        if (!['http:', 'https:'].includes(url.protocol)) throw fastError('INVALID_TARGET', 'Navigation requires HTTP(S)');
        await native(() => page.goto(url.href, { timeout: timeoutMs, waitUntil: 'domcontentloaded' }));
      } else if (['back', 'forward', 'reload'].includes(action.type)) {
        await cursor.navigation(page);
        const method = action.type === 'back' ? 'goBack' : action.type === 'forward' ? 'goForward' : 'reload';
        const fastHistory = expectedScene?.browseTail === true && action.effect === false &&
          action.type !== 'reload' && !action.dialog && !action.evidence && !action.transport;
        result = await native(async () => {
          const selected = binding.page;
          if (!fastHistory) {
            await selected[method]({ timeout: timeoutMs, waitUntil: 'domcontentloaded' });
            return;
          }
          // Some history restores never deliver DOMContentLoaded. Wait for the
          // actual commit once, then let the session re-authorize the destination
          // and inspect/verify it. A changed URL alone does not prove anything.
          const until = performance.now() + timeoutMs;
          let committed = false;
          const observe = frame => { if (frame === selected.mainFrame()) committed = true; };
          selected.on('framenavigated', observe);
          try {
            await selected[method]({ timeout: timeoutMs, waitUntil: 'commit' });
          } finally { selected.off('framenavigated', observe); }
          if (!committed) throw fastError('NAVIGATION_FAILED', 'No history entry committed; inspect the current page', { navigation: 'not-committed' });
          const left = until - performance.now();
          if (left <= 0) throw fastError('CONDITION_TIMEOUT', 'History navigation exceeded its action deadline');
          try { await selected.waitForLoadState('domcontentloaded', { timeout: Math.min(700, left) }); }
          catch (error) {
            if (error.name !== 'TimeoutError' || left <= 700) throw error;
            return { navigation: 'committed', readiness: 'pending', next: 'inspect-current-document' };
          }
        });
      } else if (action.type === 'new-tab') {
        if (action.value && !['http:', 'https:'].includes(new URL(action.value).protocol)) throw fastError('INVALID_TARGET', 'New-tab navigation requires HTTP(S)');
        const next = await context.newPage();
        try {
          active();
          if (page !== binding.page || epoch !== binding.epoch) throw fastError('STALE_OBSERVATION', 'Page or control ownership changed while opening a tab');
        } catch (error) {
          await next.close().catch(() => {});
          throw error;
        }
        page = next; binding.page = next; refs.clear(); baselines.clear(); attach(page); await cursor.select(page);
        if (action.value) await native(() => page.goto(action.value, { timeout: timeoutMs, waitUntil: 'domcontentloaded' }));
        result = { pageId: id(page), url: page.url() };
      } else if (action.type === 'close-tab') {
        intentionallyClosed.add(page); await native(() => page.close());
        page = context.pages().find((value) => !value.isClosed()) || await context.newPage(); refs.clear(); baselines.clear(); attach(page); await cursor.select(page);
        result = { pageId: id(page), url: page.url() };
      } else if ((action.type === 'key' || action.type === 'type') && !action.target) {
        if (action.type === 'key') {
          if (action.value === 'Escape' && action.effect === false && action.expected?.state === 'hidden' && action.expected.selector) {
            const modal = await locator({ selector: action.expected.selector });
            await settleDialog(modal, timeoutMs, checkCurrent);
          }
          await native(() => page.keyboard.press(String(action.value)));
        }
        else await native(() => page.keyboard.type(String(action.value)));
      } else if (action.type === 'scroll' && !action.target) {
        const delta = action.value || {};
        if (![delta.x || 0, delta.y || 0].every((n) => Number.isFinite(n) && Math.abs(n) <= 10000)) throw fastError('INVALID_TARGET', 'Scroll is bounded to 10000 pixels');
        await cursor.point(page, null, { anchor: true });
        await native(() => page.mouse.wheel(delta.x || 0, delta.y || 0));
      } else if (action.target?.x !== undefined) {
        if (pageTools && !action.target.captureId) throw fastError('CAPTURE_REQUIRED', 'Coordinate actions require a fresh captureId and image point');
        const preflight = visualPreflights.get(action);
        visualPreflights.delete(action);
        const reuse = preflight && preflight.page === page && preflight.epoch === epoch && preflight.key === visualClickKey(action.target);
        // The exact same click already verified pixels before the effect was
        // reserved. Check ownership/layout/hit again here, and paint after moving.
        const { x, y } = !pageTools ? action.target : action.type === 'click'
          ? await timedVisualCheck('visual-before-move', action, reuse ? { proof: 'hit' } : undefined)
          : await pageTools.resolvePoint(page, action.target);
        if (!pageTools) {
          const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
          if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) throw fastError('INVALID_TARGET', 'Coordinates must be inside the current viewport');
        }
        await cursor.point(page, { boundingBox: async () => ({ x, y, width: 1, height: 1 }) }, { click: action.type === 'click' });
        if (action.type === 'click') await native(async () => {
          if (pageTools) {
            await page.mouse.move(x, y);
            const confirmed = await timedVisualCheck('visual-before-click', action);
            if (confirmed.x !== x || confirmed.y !== y) throw fastError('STALE_CAPTURE', 'The exact click point changed before dispatch');
            checkCurrent();
          }
          await page.mouse.click(x, y, { button: action.button || 'left', clickCount: action.clickCount || 1 });
        });
        else if (action.type === 'hover') await native(async () => {
          if (pageTools) await pageTools.resolvePoint(page, action.target);
          checkDeadline();
          await page.mouse.move(x, y);
        });
        else if (action.type === 'scroll' && pageTools) {
          const { x: dx = 0, y: dy = 0 } = action.value || {};
          if (![dx, dy].every((n) => Number.isFinite(n) && Math.abs(n) <= 4000)) throw fastError('INVALID_TARGET', 'Wheel deltas are limited to 4000 pixels');
          await native(async () => { await page.mouse.move(x, y); await pageTools.resolvePoint(page, action.target); checkDeadline(); await page.mouse.wheel(dx, dy); });
        } else if (action.type === 'drag' && pageTools && action.to?.captureId === action.target.captureId) {
          const to = await pageTools.resolvePoint(page, action.to);
          await native(async () => {
            await page.mouse.move(x, y); await pageTools.resolvePoint(page, action.target);
            await pageTools.resolvePoint(page, action.to);
            checkDeadline();
            await page.mouse.down();
            try { await page.mouse.move(to.x, to.y, { steps: 12 }); }
            finally { await page.mouse.up(); }
          });
        } else throw fastError('INVALID_TARGET', 'This action is not supported for a captured point');
      } else {
        const direct = expectedScene?.direct;
        const value = await locator(action.target,{guarded,mapped,direct});
        if (action.type !== 'upload' && !await value.isVisible() || !await value.isEnabled()) throw fastError('TARGET_NOT_ACTIONABLE', 'Target is not visible and enabled');
        // Native locator actions already scroll and perform their own actionability
        // waits. A preparatory scroll duplicates stable-frame waits, even for fill.
        await cursor.point(page, value, { click: action.type === 'click' });
        if (action.type === 'click') {
          const surface=await value.evaluate((el,{guarded,direct}={})=>{
            const embedded=el.matches('button,a,[role=button],[role=link]') && !!el.querySelector('iframe,object,embed');
            const hover = direct && Boolean(el.closest('[onmouseenter],[onmouseover],[onpointerenter],[onpointerover]') ||
              el.onmouseenter || el.onmouseover || el.onpointerenter || el.onpointerover);
            if (!(guarded || hover) || embedded || document.visibilityState!=='hidden') return {embedded,hover};
            // A background tab may receive stable animation frames a second apart.
            // Extend one native hover only if its centre actually hits the target.
            const b=el.getBoundingClientRect();
            const x=(Math.max(b.left,0)+Math.min(b.right,innerWidth))/2;
            const y=(Math.max(b.top,0)+Math.min(b.bottom,innerHeight))/2;
            return {embedded,hover,backgroundHit:el.contains(document.elementFromPoint(x,y))};
          },{guarded:guarded || mapped,direct},{timeout:timeoutMs});
          if (surface.embedded) {
            throw fastError('TARGET_NOT_ACTIONABLE', 'Control contains an embedded document; inspect its scope first',
              {pointer:'covered', dispatched:false, next:'inspect-blocker'});
          }
          if (simpleBrowseClick(action, expectedScene?.browse)) {
            checkCurrent();
            const until = performance.now() + timeoutMs;
            await checkCover(value, timeoutMs, true, true);
            checkCurrent();
            timeoutMs = Math.min(timeoutMs, until - performance.now());
            if (timeoutMs <= 0) throw fastError('TARGET_NOT_ACTIONABLE', 'Click deadline expired before dispatch');
          }
          const options = { timeout: timeoutMs, button: action.button || 'left', clickCount: action.clickCount || 1, modifiers: action.modifiers };
          const proof = action.expected;
          const local = action.effect === false && (!action.kind || action.kind === 'click') && (proof?.selector || proof?.target) &&
            !['hidden', 'absent'].includes(proof.state) && (proof.state === 'visible' || proof.state === 'actionable' ||
              ['text', 'includes', 'checked', 'attribute', 'value', 'values'].some(key => Object.hasOwn(proof, key))) &&
            !boundFrames.length && !action.target.deepRef && !action.dialog && !action.transport &&
            !action.interaction && !action.evidence && !action.preflightId && !action.modifiers && options.button === 'left' && options.clickCount === 1;
          const slowButton = local && expectedScene?.localVerifiedButton === true && expectedScene.browse === true &&
            context.pages().length > 1 && proof.selector && (expectedScene.tabText || typeof proof.text === 'string' && proof.text.trim());
          const pointer = slowButton ? { key, previous, positions: pointerPositions, tabText: expectedScene.tabText } : null;
          if (local && !mapped && !surface.hover) result = await native(() => clickOnce(page, value, options, checkCurrent, proof, locator, pointer));
          else await native(async () => {
            if (!guarded && !mapped && !surface.hover) return value.click(options);
            const targetKind = mapped ? 'Map control' : direct ? 'Control' : 'Link';
            // Hover can trigger a menu or a mask, never a second click. Use
            // the native timeout so a failed hover cannot continue in the background.
            const until = performance.now() + timeoutMs;
            try {
              // Leave room for the pointer acknowledgement after two slow
              // stability frames, and reserve part of the same deadline for click.
              const budget=surface.backgroundHit ? Math.max(1200,Math.min(5400,timeoutMs*0.67)) : 1200;
              await value.hover({ timeout: Math.min(budget, timeoutMs) });
            } catch (error) {
              if (error.name !== 'TimeoutError') throw error;
              checkCurrent();
              const covered = /intercepts pointer events/u.test(error.message || '');
              throw fastError('TARGET_NOT_ACTIONABLE', targetKind + ' hover timed out before the click', {
                phase:mapped ? 'map-hover' : direct ? 'direct-hover' : 'link-hover', dispatched:false, ...(surface.backgroundHit && {backgroundHit:true}),
                ...(covered && {pointer:'covered'}),
                next:covered ? 'inspect-blocker' : 'inspect-current-page'
              });
            }
            checkCurrent();
            await locator(action.target,{guarded,mapped,direct});
            checkCurrent();
            options.timeout = Math.min(timeoutMs, until - performance.now());
            if (options.timeout <= 0) throw fastError('TARGET_NOT_ACTIONABLE', targetKind + ' click budget elapsed before dispatch',
              { dispatched:false, next:'inspect-current-page' });
            try { await value.click(options); }
            catch (error) {
              if (error.name !== 'TimeoutError') throw error;
              // Playwright may still be waiting on navigation after the real
              // click. A timeout proves neither delivery nor non-delivery.
              throw fastError('ACTION_FAILED', targetKind + ' click timed out; inspect the current page without replay', {
                phase:mapped ? 'map-click' : direct ? 'direct-click' : 'link-click', deliveryUncertain:true, doNotReplay:true, next:'inspect-current-page'
              });
            }
          });
        }
        else if (action.type === 'hover') await native(() => value.hover({ timeout: timeoutMs }));
        else if (action.type === 'fill') await native(() => value.fill(String(action.value), { timeout: timeoutMs }));
        else if (action.type === 'type') await native(() => value.pressSequentially(String(action.value), { timeout: timeoutMs }));
        else if (action.type === 'select' && action.strategy === 'portal') {
          const pinned = action.target.ref || action.target.deepRef ? action.target :
            boundFrames.length ? null : await pinTarget(action.target);
          const trigger = pinned ? await locator(pinned) : value;
          result = await native(() => selectPortalOption(trigger, action.value, { timeoutMs, checkCurrent: async () => {
            checkCurrent();
            // Validate both the node and its business row, even if the trigger
            // survived in the DOM while opening the portal refreshed the grid.
            if (pinned) await locator(pinned);
            checkCurrent();
          } }));
        }
        else if (action.type === 'select') await native(() => value.selectOption(action.value, { timeout: timeoutMs }));
        else if (action.type === 'set-checked') await native(() => value.setChecked(action.value, { timeout: timeoutMs }));
        else if (action.type === 'key') await native(() => value.press(String(action.value), { timeout: timeoutMs }));
        else if (action.type === 'drag') {
          const destination = await locator(action.to, { timeoutMs });
          let targetPosition;
          if (action.effect === false && action.expected && !boundFrames.length && !action.target.deepRef && !action.to.deepRef) {
            const node = await value.elementHandle({ timeout: timeoutMs });
            try {
              targetPosition = await destination.evaluate((to, from) => {
                if (!from.isConnected || !from.parentElement || from.parentElement !== to.parentElement || from === to) return;
                const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
                if (from.tagName !== to.tagName || Math.abs(a.left - b.left) > 2 || Math.abs(a.width - b.width) > 2 ||
                    Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 2 || to.clientHeight < 12) return;
                // A moving list changes order at the midpoint. Stop well
                // inside the destination, on the far side of that threshold.
                return { x: to.clientWidth / 2, y: to.clientHeight * (b.top > a.top ? 0.78 : 0.22) };
              }, node, { timeout: timeoutMs });
            } finally { await node.dispose(); }
          }
          await native(() => value.dragTo(destination, { timeout: timeoutMs, targetPosition }));
        }
        else if (action.type === 'upload') { await native(() => value.setInputFiles(action.value, { timeout: timeoutMs })); result = { uploadedFiles: Array.isArray(action.value) ? action.value.length : 1 }; }
        else if (action.type === 'upload-chooser') await native(async () => {
          const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: timeoutMs }), value.click({ timeout: timeoutMs })]);
          await chooser.setFiles(action.value, { timeout: timeoutMs });
          result = { uploadedFiles: Array.isArray(action.value) ? action.value.length : 1 };
        });
        else if (action.type === 'drop-files') {
          const element = await value.elementHandle({ timeout: timeoutMs });
          try {
            const { files, bytes, signature } = await loadDropFiles(action.value);
            if (expectedScene?.dropSignature && expectedScene.dropSignature !== signature) throw fastError('DROP_FILE_CHANGED', 'Selected file contents differ from the rehearsed files');
            const delivered = await native(() => element.evaluate(pageFileDrop, { files }));
            if (delivered !== 'dropped') throw fastError(delivered === 'unsafe' ? 'DROP_TARGET_UNSAFE' : 'DROP_TARGET_DECLINED', 'Exact file-drop element did not accept the drag; no files were dispatched');
            result = { droppedFiles: files.length, bytes, delivery: 'page-file-drop-event' };
          } finally { await element.dispose().catch(() => {}); }
        }
        else if (action.type === 'paste-content') {
          const payload = action.format === 'html' ? htmlPastes.get(action) || await sanitizeAgentPasteHtml(page, action.value) : { text: action.value };
          htmlPastes.delete(action);
          const delivery = await native(() => value.evaluate(pageEditorOperation,
            { ...payload, format: action.format }, { timeout: timeoutMs }));
          if (!delivery) throw fastError('PASTE_TARGET_UNSAFE', 'Paste editor changed or no longer owns focus');
          result = { bytes: Buffer.byteLength(action.value), format: action.format || 'text', delivery };
        }
        else if (action.type === 'paste-image') {
          const image = await loadPasteImage(action.value);
          await native(async () => {
            await value.focus({ timeout: timeoutMs });
            const delivered = await value.evaluate((element, file) => {
              if (!element.isConnected || element.getRootNode().activeElement !== element ||
                  !element.isContentEditable || element.closest('[data-private],[aria-hidden="true"]')) return false;
              const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
              const contents = new DataTransfer();
              contents.items.add(new File([bytes], file.name, { type: file.mime }));
              element.dispatchEvent(new ClipboardEvent('paste', {
                bubbles: true, composed: true, cancelable: true, clipboardData: contents
              }));
              return true;
            }, image, { timeout: timeoutMs });
            if (!delivered) throw fastError('IMAGE_PASTE_TARGET_CHANGED', 'The authorized editor is no longer the exact active editable target');
          });
          result = { imageBytes: image.bytes, mimeType: image.mime, delivery: 'page-paste-event' };
        }
        else if (action.type === 'download') {
          if (!outputDir) throw fastError('OUTPUT_DIRECTORY_REQUIRED', 'Download requires the task output directory');
          const waiting = page.waitForEvent('download', { timeout: timeoutMs });
          waiting.catch(() => {});
          await native(() => value.click({ timeout: timeoutMs }));
          const download = await waiting;
          const fileName = `download-${randomUUID()}-${path.basename(download.suggestedFilename()).replace(/[^A-Za-z0-9._-]/gu, '_').slice(-120) || 'file'}`;
          await download.saveAs(path.join(outputDir, fileName));
          if (await download.failure()) throw fastError('DOWNLOAD_FAILED', 'Browser download did not complete');
          result = { evidenceRef: fileName, suggestedFilename: download.suggestedFilename() };
        }
        else if (isAgentContainerScroll(action)) result = await native(() => scrollAgentContainer(value, action.value, { timeoutMs, checkCurrent }));
        else if (action.type === 'scroll') await native(() => value.scrollIntoViewIfNeeded({ timeout: timeoutMs }));
        else throw fastError('INVALID_ACTION', 'Unsupported action type');
      }
      epoch += 1;
      // Same-document references remain bound to their original node, allowing
      // exact post-action readback. Navigation/control/tab changes invalidate
      // them separately; replacement nodes never inherit a reference.
      return binding.dialogEvidence ? { ...result, dialog: binding.dialogEvidence } : result;
    },
    tabs() { return context.pages().filter((value) => !value.isClosed()).map((value) => ({ pageId: id(value), url: redactSensitiveText(value.url()), selected: value === page })); },
    async inspectTabs(guard) {
      return (await tabRows(guard)).map(({ pageId, title, url, selected }) =>
        ({ pageId, title: redactSensitiveText(title), url: redactSensitiveText(url), selected }));
    },
    metrics() { return { pages: context.pages().filter((value) => !value.isClosed()).length, attachedPages: attached.size, targetReferences: refs.size, observationBaselines: baselines.size, cursor: { enabled: cursor.enabled, paused: cursor.paused, position: cursor.position }, selectedPageListeners: Object.fromEntries(['framenavigated', 'dialog', 'close'].map((event) => [event, page.listenerCount?.(event) ?? null])) }; },
    async selectTab(selection, guard) {
      const pageId = typeof selection === 'string' ? selection : selection?.pageId;
      let row;
      if (pageId) {
        const target = context.pages().find(value => id(value) === pageId && !value.isClosed());
        if (target) row = await tabRow(target, guard, false);
      } else if (selection && ['url', 'title', 'urlIncludes', 'titleIncludes'].some((key) => typeof selection[key] === 'string' && selection[key])) {
        const rows = await tabRows(guard, Boolean(selection.title || selection.titleIncludes));
        const matches = rows.filter((row) => (!selection.url || row.url === selection.url) && (!selection.title || row.title === selection.title) && (!selection.urlIncludes || row.url.includes(selection.urlIncludes)) && (!selection.titleIncludes || row.title.includes(selection.titleIncludes)));
        if (matches.length !== 1) throw fastError(matches.length ? 'AMBIGUOUS_TARGET' : 'TARGET_NOT_FOUND', 'Tab selection must identify exactly one page', { matches: matches.length });
        row = matches[0];
      }
      if (!row) throw fastError('TARGET_NOT_FOUND', 'Selected tab does not exist');
      const next = row.value, previous = page;
      const current = () => context.pages().includes(next) && !next.isClosed() && next.url() === row.url;
      // Agent tab selection changes the automation target, not native focus.
      await cursor.select(next);
      try {
        if (!current()) throw fastError('STALE_OBSERVATION', 'Selected tab changed during selection');
        page = next;
        epoch += 1;
        const state = await meta();
        const strict = guard?.authorization && guard.authorization.scope !== 'profile';
        if (strict && !await tabRow(next, guard, false) || !current() || guard && state.url !== row.url) {
          throw fastError('STALE_OBSERVATION', 'Selected tab changed during selection');
        }
        attach(page); refs.clear(); baselines.clear();
        return state;
      } catch (error) {
        page = previous;
        await cursor.select(previous);
        throw error;
      }
    },
    async dispose() {
      disposed = true;
      stageRecorder = null;
      await cursor.dispose();
      for (const value of attached.keys()) {
        detach(value);
        if (!value.isClosed?.()) await value.evaluate((storageKey) => { window[storageKey]?.observer?.disconnect(); window[storageKey]?.wake?.(); delete window[storageKey]; }, key).catch(() => {});
      }
      refs.clear(); baselines.clear();
    }
  };
}
