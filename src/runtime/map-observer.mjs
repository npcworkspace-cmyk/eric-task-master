// No names, text, values, URLs, selectors or references cross out of the
// isolated world. Even a successful diagnostic remains a failed observation.
const categories = ['form', 'button', 'link', 'input', 'select', 'textarea', 'dialog', 'combobox', 'listbox', 'option', 'checkbox', 'radio', 'tab', 'textbox'];
const limit = 1024;

function countStructure(scope, categories, limit) {
  const roots = scope ? Document.prototype.querySelectorAll.call(document, scope)
    : [Object.getOwnPropertyDescriptor(Document.prototype, 'body').get.call(document)];
  if (roots.length !== 1 || !roots[0]) return;
  const walk = Document.prototype.createTreeWalker.call(document, roots[0], NodeFilter.SHOW_ELEMENT);
  const privateArea = '[hidden],[inert],[aria-hidden="true"],[data-private],[data-sensitive],[data-account-id],input[type=password],input[type=email],input[autocomplete="one-time-code"]';
  const counts = categories.map(() => 0);
  const localName = Object.getOwnPropertyDescriptor(Element.prototype, 'localName').get;
  let node = roots[0];
  for (let i = 0; node && i < limit; i++, node = walk.nextNode()) {
    const role = Element.prototype.getAttribute.call(node, 'role');
    const name = localName.call(node);
    const kind = categories.includes(role) ? role : name === 'a' && Element.prototype.hasAttribute.call(node, 'href') ? 'link' : name;
    const index = categories.indexOf(kind);
    if (index < 0 || Element.prototype.closest.call(node, privateArea) ||
        !Element.prototype.checkVisibility.call(node, { checkOpacity: true, checkVisibilityCSS: true })) continue;
    counts[index]++;
  }
  return { counts, truncated: Boolean(node) };
}

export async function isolatedStructure(page, scope, current) {
  const advisory = { source: 'isolated-dom', advisory: true, status: 'unavailable' };
  if (!current() || scope != null && (typeof scope !== 'string' || scope.length > 512 || !scope.trim())) return advisory;
  let session, expired = false, timer;
  const detach = () => {
    const attached = session;
    session = null;
    if (attached) void attached.detach().catch(() => {});
  };
  const valid = () => !expired && current();
  const run = async () => {
    session = await page.context().newCDPSession(page);
    if (!valid()) return advisory;
    const { frameTree } = await session.send('Page.getFrameTree');
    if (!valid()) return advisory;
    const { executionContextId } = await session.send('Page.createIsolatedWorld',
      { frameId: frameTree.frame.id, worldName: 'etm-map-structure' });
    if (!valid() || !Number.isSafeInteger(executionContextId) || executionContextId <= 0) return advisory;
    const response = await session.send('Runtime.evaluate', {
      contextId: executionContextId, returnByValue: true, silent: true, timeout: 400,
      expression: `(${countStructure.toString()})(${JSON.stringify(scope)},${JSON.stringify(categories)},${limit})`
    });
    const sample = response.result?.value;
    if (!valid() || response.exceptionDetails || !Array.isArray(sample?.counts) || sample.counts.length !== categories.length) return advisory;
    // Rebuild from local keys and bounded integers; never echo CDP payloads.
    let total = 0;
    const counts = {};
    for (const [index, count] of sample.counts.entries()) {
      if (!Number.isSafeInteger(count) || count < 0 || (total += count) > limit) return advisory;
      if (count) counts[categories[index]] = count;
    }
    return total ? { ...advisory, status: 'partial', counts, ...(sample.truncated === true && { truncated: true }) } : advisory;
  };
  try {
    const diagnostic = run().catch(() => advisory).finally(() => { if (expired) detach(); });
    return await Promise.race([diagnostic, new Promise(resolve => { timer = setTimeout(() => resolve(advisory), 1000); })]);
  } finally {
    clearTimeout(timer);
    expired = true;
    detach();
  }
}
