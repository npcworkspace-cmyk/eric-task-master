import { MAX_PASTE_BYTES } from '../lib/operations-actions.mjs';

function sanitizeFragment(input) {
  if (typeof Element.prototype.setHTML !== 'function') return { code: 'PASTE_HTML_UNSUPPORTED' };
  const tags = ['b', 'strong', 'i', 'em', 'u', 's', 'del', 'mark', 'sub', 'sup', 'span', 'code', 'pre', 'br', 'p', 'div',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'];
  const block = new Set(['p', 'div', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'li', 'caption', 'tr']);
  const inert = document.implementation.createHTMLDocument('').createElement('div');
  try { inert.setHTML(input, { sanitizer: { elements: tags, attributes: [], comments: false, dataAttributes: false,
    replaceWithChildrenElements: ['a'] } }); }
  catch { return { code: 'PASTE_HTML_UNSUPPORTED' }; }
  const chunks = [];
  let nodes = 0;
  function read(node, depth) {
    if (++nodes > 1000 || depth > 32) return false;
    if (node.nodeType === Node.TEXT_NODE) { chunks.push(node.data); return true; }
    const name = node.localName;
    if (node.nodeType !== Node.ELEMENT_NODE || !tags.includes(name) || node.attributes.length ||
        node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;
    for (const child of node.childNodes) if (!read(child, depth + 1)) return false;
    if (name === 'br' || block.has(name)) {
      if (name === 'tr' && chunks.at(-1) === '\t') chunks.pop();
      chunks.push('\n');
    } else if (name === 'td' || name === 'th') chunks.push('\t');
    return true;
  }
  for (const child of inert.childNodes) if (!read(child, 1)) return { code: 'PASTE_HTML_TOO_COMPLEX' };
  const text = chunks.join('').trim();
  return text ? { text, html: inert.innerHTML } : { code: 'PASTE_HTML_EMPTY' };
}

// The page never receives raw HTML, including pages that override DOM
// methods in their own JavaScript world. Only the two sanitized strings
// returned from this isolated Chromium world enter the exact editor.
export async function sanitizeAgentPasteHtml(page, input) {
  const fail = code => Object.assign(new Error('HTML paste requires a supported Chromium sanitizer and a bounded formatting fragment; use plain text when unavailable'), { code });
  let session;
  try {
    session = await page.context().newCDPSession(page);
    const { frameTree } = await session.send('Page.getFrameTree');
    const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'etm-paste-sanitizer' });
    const response = await session.send('Runtime.evaluate', { contextId: executionContextId, returnByValue: true, silent: true, timeout: 1500,
      expression: `(${sanitizeFragment.toString()})(${JSON.stringify(input)})` });
    const safe = response.result?.value;
    if (!safe || response.exceptionDetails || safe.code) throw fail(safe?.code || 'PASTE_HTML_UNSUPPORTED');
    if ([safe.html, safe.text].some(item => typeof item !== 'string' || Buffer.byteLength(item) > MAX_PASTE_BYTES)) throw fail('PASTE_HTML_TOO_COMPLEX');
    return safe;
  } catch (error) {
    throw fail(/^PASTE_HTML_/u.test(error.code || '') ? error.code : 'PASTE_HTML_UNSUPPORTED');
  } finally { await session?.detach().catch(() => {}); }
}

// Evaluated on the exact locator, with all focus and target checks repeated in
// the same document immediately before dispatch. No OS clipboard is involved.
export function pageEditorOperation(element, { selectionOnly = false, checkOnly = false, text, html, format = 'text' } = {}) {
  const control = element.matches('textarea,input:is([type="text"],[type="search"],[type="tel"],[type="url"],:not([type]))');
  const hidden = '[data-private],[data-sensitive],[data-secret],[inert],[hidden],[aria-hidden="true"],input[type="password"],input[type="email"]';
  const blocked = node => {
    if (node.matches(hidden)) return true;
    const name = `${node.id} ${node.getAttribute('name') || ''} ${node.getAttribute('aria-label') || ''}`;
    const autocomplete = node.getAttribute('autocomplete') || '';
    return /password|passwd|pwd|api.?key|token|secret|otp|verification.?code/i.test(name) ||
      /(?:^|\s)(?:one-time-code|current-password|new-password|email|username|cc-[\w-]+)(?:\s|$)/i.test(autocomplete);
  };
  function allowed() {
    if (!element.isConnected) return false;
    for (let node = element; node; node = node.parentElement || node.getRootNode().host) {
      if (blocked(node)) return false;
    }
    return true;
  }
  const root = element.getRootNode();
  if (selectionOnly) {
    const visible = node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    if (!allowed() || !visible(element)) return { code: 'SELECTION_PRIVATE' };
    let selected;
    if (control) {
      if (root.activeElement !== element) return { text: '' };
      selected = element.value.slice(element.selectionStart, element.selectionEnd);
    } else {
      const selection = root.getSelection?.();
      if (!selection?.rangeCount || selection.isCollapsed) return { text: '' };
      const range = selection.getRangeAt(0);
      if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return { code: 'SELECTION_OUTSIDE_TARGET' };
      const children = element.querySelectorAll('*');
      if (children.length > 1000) return { code: 'SELECTION_TOO_LARGE' };
      for (const child of children) {
        if (range.intersectsNode(child) && (blocked(child) || !visible(child))) {
          return { code: 'SELECTION_PRIVATE' };
        }
      }
      selected = range.toString();
    }
    return selected.length > 8000 ? { code: 'SELECTION_TOO_LARGE' } : { text: selected };
  }
  const eligible = () => allowed() && (control || element.isContentEditable) && !element.matches(':disabled,[readonly],[aria-readonly="true"]');
  if (!eligible()) return null;
  if (checkOnly) return true;
  const current = () => eligible() && element.getRootNode() === root && root.activeElement === element;
  if (!current()) element.focus({ preventScroll: true });
  if (!current()) return null;

  const data = new DataTransfer();
  data.setData('text/plain', text);
  if (format === 'tsv') data.setData('text/tab-separated-values', text);
  if (format === 'html') data.setData('text/html', html);
  const state = () => control ? element.value : element.textContent;
  const before = state();
  const defaultAllowed = element.dispatchEvent(new ClipboardEvent('paste', {
    clipboardData: data, bubbles: true, composed: true, cancelable: true
  }));
  if (!defaultAllowed || before !== state()) return 'page-paste-event';

  // Synthetic paste does not insert text by default. Apply the default only
  // if the exact editor still owns its selection, and honor beforeinput.
  const input = { inputType: 'insertFromPaste', data: text, bubbles: true, composed: true };
  if (!current() || !element.dispatchEvent(new InputEvent('beforeinput', { ...input, cancelable: true })) ||
      !current() || before !== state()) return 'page-paste-event';
  if (control) {
    element.setRangeText(text, element.selectionStart, element.selectionEnd, 'end');
  } else {
    const selection = root.getSelection?.();
    if (!selection?.rangeCount) return 'page-paste-event';
    const range = selection.getRangeAt(0);
    if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return 'page-paste-event';
    const node = element.ownerDocument.createTextNode(text);
    range.deleteContents(); range.insertNode(node);
    range.setStartAfter(node); range.collapse(true);
    selection.removeAllRanges(); selection.addRange(range);
  }
  element.dispatchEvent(new InputEvent('input', input));
  return 'plain-text-insertion';
}
