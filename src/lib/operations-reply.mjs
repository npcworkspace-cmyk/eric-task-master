import { redactSensitiveValue, sliceRedactedText } from './redaction.mjs';
import { fingerprint } from './operations-contracts.mjs';

const PAGE_FIELDS = ['pageId', 'pageVersion', 'url', 'title'];
const NAMED_ROLES = new Set(['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'option', 'heading', 'slider', 'spinbutton']);
const CHECKED_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);
const ROLE_BY_TAG = { button: 'button', a: 'link', input: 'textbox', textarea: 'textbox', select: 'combobox', h1: 'heading', h2: 'heading', h3: 'heading', li: 'listitem', dialog: 'dialog' };
const STATE_FIELDS = ['disabled', 'checked', 'selected', 'expanded', 'pressed', 'required', 'invalid', 'readonly', 'editable', 'modal', 'multiline', 'pointer'];
const GENERIC_TAGS = new Set(['body', 'main', 'section', 'article', 'div', 'span', 'form', 'table', 'tbody', 'tr', 'td', 'ul', 'ol', 'p']);
const EMPTY_CONTAINER_TAGS = new Set(['body', 'main', 'section', 'article', 'div', 'form', 'table', 'tbody', 'tr', 'td', 'ul', 'ol']);

function routineCommand(reply) {
  if (typeof reply.commandId !== 'string' || reply.status !== 'confirmed' || typeof reply.pageId !== 'string' || typeof reply.pageVersion !== 'string') return false;
  if (reply.operationStatus && reply.operationStatus !== 'running') return false;
  if (reply.pending || reply.pauseReason || reply.unresolvedActionCount > 0 || reply.unresolvedActions?.length) return false;
  if (reply.result?.actions?.some(action => action?.status !== 'confirmed' && !(action?.status === undefined && action?.matched === true))) return false;
  return ![reply, reply.result, reply.observation, reply.result?.observation].some(value => value && typeof value === 'object'
    && (value.needsDecision || value.reason || value.error || value.code || value.warning || value.warnings?.length || value.automationPaused || value.humanOwned || value.revoked));
}

function compactSuccessReceipt(reply) {
  if (!routineCommand(reply)) return;
  for (const key of ['operationId', 'taskId']) delete reply[key];
  if (reply.operationStatus === 'running') delete reply.operationStatus;
  for (const key of ['evidenceRef', 'reason', 'pending', 'pauseReason']) if (reply[key] === null) delete reply[key];
  if (reply.needsDecision === false) delete reply.needsDecision;
  if (reply.unresolvedActionCount === 0) delete reply.unresolvedActionCount;
  if (Array.isArray(reply.unresolvedActions) && !reply.unresolvedActions.length) delete reply.unresolvedActions;
  const identity = reply.identityStatus;
  // Absence defaults to NOT website-account-verified, never to verified.
  if (identity?.scope === 'profile' && identity.websiteAccountVerified === false
    && Object.keys(identity).length === 2) delete reply.identityStatus;
  const result = reply.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return;
  if (typeof result.elapsedMs === 'number') delete result.elapsedMs;
  if (Array.isArray(result.actions)) {
    for (const action of result.actions) if (action?.matched === true && typeof action.elapsedMs === 'number') delete action.elapsedMs;
    const retained = result.actions.filter(action => action?.status !== 'confirmed' || Object.keys(action).some(key => !['actionId', 'status'].includes(key)));
    if (!retained.length) delete result.actions;
    else if (retained.length !== result.actions.length) { result.actionCount = result.actions.length; result.actions = retained; }
  }
  const verification = result.verification;
  if (verification && verification.matched === null && verification.businessResultVerified === false
    && Object.keys(verification).every(key => ['matched', 'businessResultVerified'].includes(key))) delete result.verification;
  if (!Object.keys(result).length) delete reply.result;
}

function insufficient(message, reply) {
  const compactReceipt = {};
  for (const key of ['id', 'operationId', 'taskId', 'commandId', 'status', 'operationStatus', 'pageId', 'pageVersion']) {
    if (typeof reply?.[key] === 'string') compactReceipt[key] = reply[key].slice(0, 256);
  }
  const unresolved = reply?.unresolvedActions ?? reply?.unresolved;
  if (Array.isArray(unresolved)) compactReceipt.unresolvedActionCount = unresolved.length;
  if (Number.isSafeInteger(reply?.unresolvedActionCount)) compactReceipt.unresolvedActionCount = reply.unresolvedActionCount;
  Object.assign(compactReceipt, { needsDecision: true, reason: 'OUTPUT_CONTEXT_INSUFFICIENT', fullReceiptRequired: true });
  return Object.assign(new Error(message), { code: 'CONTEXT_INSUFFICIENT', compactReceipt });
}

// Only a stored command has a read-only recovery path. Never shorten arbitrary
// fields (in particular warnings, unresolved effects, checks or outcome data).
function fitCommandPreview(output, safe, maxChars, length, hasScene) {
  const reply = output.command?.reply ?? output;
  const operationId = safe.operationId ?? safe.id;
  const commandId = output.command?.commandId ?? reply.commandId;
  if (!operationId || !commandId || !reply.result || output.fullReceipt ||
      ![operationId, commandId].every(id => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,160}$/u.test(id))) return;

  const previews = [];
  const { result } = reply;
  if (['failed', 'stopped', 'unknown'].includes(reply.status) && result.code) {
    for (const part of [result, result.details]) {
      const text = part?.message;
      if (typeof text !== 'string' || text.length <= 256) continue;
      delete part.message;
      part.messageTruncated = true;
      if (text !== previews[0]?.text) previews.push({ part, key: 'message', text });
    }
  }
  if (Array.isArray(result.actions)) for (const action of result.actions) {
    const text = action?.text;
    if (!action?.actionId || typeof text !== 'string' || text.length <= 256) continue;
    // A prefix must never satisfy the normal read/learning contract.
    delete action.text;
    delete action.readProof;
    delete reply.readProof;
    action.textTruncated = true;
    action.textLength = text.length;
    previews.push({ part: action, key: 'textPreview', text });
  }
  if (!previews.length) return;
  for (const key of ['operationId', 'taskId']) if (safe[key]) output[key] = safe[key];
  output.fullReceiptRequired = true;
  output.fullReceipt = { method: 'GET', path: `/v1/operations/${encodeURIComponent(operationId)}?commandId=${encodeURIComponent(commandId)}&detail=full`,
    command: `ops get ${operationId} --command ${commandId} --detail full` };
  const available = maxChars - length() - (hasScene ? 512 : 0);
  const budget = Math.floor(available / previews.length);
  for (const { part, key, text } of previews) {
    // Bound each encoded string too: control characters can expand sixfold.
    let limit = Math.min(key === 'message' ? 256 : 512, budget - key.length - 6, text.length - 1);
    while (limit > 0) {
      let preview;
      try { preview = sliceRedactedText(text, 0, limit); }
      catch { break; } // No safe prefix; leave only the marker and full receipt.
      if (preview.length <= limit && !/[\uD800-\uDBFF]$/u.test(preview) && JSON.stringify({ [key]: preview }).length <= budget) {
        part[key] = preview;
        break;
      }
      limit = Math.floor(limit / 2);
    }
  }
}

function integer(value, fallback, maximum, name, minimum = 1) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) throw Object.assign(new Error(`${name} must be an integer from ${minimum} to ${maximum}`), { code: 'INVALID_COMMAND' });
  return result;
}

function compactItem(item, page, direct) {
  const result = {};
  const privateItem = item.private === true || item.sensitive === true || item.dataPrivate === true || Object.hasOwn(item, 'data-private');
  const role = item.role || ROLE_BY_TAG[item.tag];
  if (item.ref) result.ref = item.ref;
  // Peer-page scenes can deliberately have no executable ref. In that case the
  // selector is still necessary; never remove the only available target path.
  else if (item.selector) result.selector = item.selector;
  if (Number.isSafeInteger(item.searchIndex)) result.searchIndex = item.searchIndex;
  if (role) result.role = role;
  else if (item.tag && (!GENERIC_TAGS.has(item.tag) || !item.ref && !item.selector)) result.tag = item.tag;
  if (item.domId && !item.ref && !item.selector) result.domId = item.domId;
  const name = item.name ?? (NAMED_ROLES.has(role) ? item.text : undefined);
  if (name !== undefined && name !== null && name !== '') result.name = privateItem ? '[REDACTED]' : name;
  if (Object.hasOwn(item, 'value')) result.value = privateItem ? '[REDACTED]' : item.value;
  for (const field of ['name', 'value']) {
    const range = item[`${field}Range`];
    if (range && (range.start > 0 || range.end < range.total)) result[`${field}Range`] = { ...range };
    if (item[`${field}Continuation`]) {
      const original = item[`${field}Continuation`];
      const { scope, ref, ...rest } = original;
      result[`${field}Continuation`] = { ...(item.ref ? { ref: item.ref } : { scope: scope || item.selector }), ...rest };
    }
  }
  if (item.nameExact === false) result.nameExact = false;
  // A submit and an ordinary button can look identical. Only expose the
  // browser's semantic kind and flags, never group ids, relations or values.
  const control = item.control;
  if (direct && typeof control?.kind === 'string' && !privateItem &&
      ![item.name, item.text, item.value].some(v => typeof v === 'string' && /redacted/iu.test(v)) &&
      /^(?:button|submit|reset|text|search|checkbox|radio|number|range|date|datetime-local|month|time|week|url|tel|color|image|select|textarea)$/u.test(control.kind)) {
    result.kind = control.kind;
    for (const flag of ['multiple', 'readonly', 'disabled']) if (control[flag] === true) result[flag] = true;
  }
  if (!privateItem && item.region) result.region = item.region;
  if (!privateItem && role === 'link' && item.sameOriginLink === true) {
    result.sameOriginLink = true;
    if (Number.isSafeInteger(item.linkKey) && item.linkKey > 0) result.linkKey = item.linkKey;
  }
  if (!privateItem && role === 'heading' && item.tag === 'h1' && Number.isSafeInteger(item.searchIndex)) result.tag = 'h1';
  if (!privateItem && item.context) result.context = item.context;
  for (const field of ['name', 'value']) if (typeof result[field] === 'string' && result[field].length > 512 && (item.ref || item.selector)
    && !(item[`${field}Range`] && item[`${field}Range`].end < item[`${field}Range`].total)) {
    const full = result[field];
    const preview = sliceRedactedText(full, 0, 512);
    if (preview.length < full.length) {
      const start = item[`${field}Range`]?.start || 0;
      result[field] = preview;
      result[`${field}Range`] = { start, end: start + preview.length, total: item[`${field}Range`]?.total ?? full.length };
      result[`${field}Continuation`] = { ...(item.ref ? { ref: item.ref } : { scope: item.selector }), detail: 'full', fields: [field], [`${field}Offset`]: start + preview.length,
        [`max${field[0].toUpperCase()}${field.slice(1)}Chars`]: 512, maxItems: 1,
        ...(page.pageId ? { textPageId: page.pageId } : {}), ...(page.pageVersion ? { textPageVersion: page.pageVersion } : {}) };
      if (field === 'name') result.nameExact = false;
    }
  }
  for (const key of STATE_FIELDS) {
    if (!Object.hasOwn(item, key) || item[key] === null || item[key] === undefined) continue;
    if (item[key] === false && !['expanded', 'pressed', 'selected'].includes(key) && !(key === 'checked' && CHECKED_ROLES.has(role))) continue;
    result[key] = item[key];
  }
  for (const key of ['href', 'level', 'warning', 'error', 'description']) if (item[key] !== undefined && item[key] !== null) result[key] = item[key];
  if (typeof item.text === 'string' && item.text !== '' && (item.text !== name || item.textRange && (item.textRange.start > 0 || item.textRange.end < item.textRange.total))) {
    result.text = privateItem ? '[REDACTED]' : item.text;
  }
  if (typeof result.text === 'string' && item.textRange && (item.textRange.start > 0 || item.textRange.end < item.textRange.total || item.textRange.total !== result.text.length)) result.textRange = { ...item.textRange };
  if (item.textContinuation) result.textContinuation = continuation(item, result, page);
  if (result.text === result.value && typeof result.value === 'string' && !result.textRange && !result.textContinuation
    && !result.valueRange && !result.valueContinuation) delete result.text;
  return result;
}

function continuation(source, item, page) {
  const original = source.textContinuation || {};
  return {
    ...(source.ref ? { ref: source.ref } : { scope: original.scope || source.selector }),
    detail: 'full', fields: ['text'], textMode: original.textMode || source.textMode || 'full',
    textOffset: item.textRange?.end ?? original.textOffset ?? 0, maxItems: 1,
    ...(original.textPageId || page.pageId ? { textPageId: original.textPageId || page.pageId } : {}),
    ...(original.textPageVersion || page.pageVersion ? { textPageVersion: original.textPageVersion || page.pageVersion } : {})
  };
}

function sceneLike(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.items)
    && (typeof value.pageVersion === 'string' || typeof value.pageId === 'string' || Number.isSafeInteger(value.total) && value.omitted && value.items.every(item => item?.ref || item?.selector));
}

// Generic fallback for legacy full scenes. Only remove an ancestor aggregate
// when all of its text is already represented by included descendant text.
function deduplicate(items, originals) {
  if (items.length < 2 || !originals.some(i => i.selector && i.text)) return;
  const normalized = text => String(text || '').replace(/\s+/gu, '');
  // Link each selector to its nearest included ancestor, in scene order.
  const parents = new Set(originals.map(item => item.selector).filter(Boolean));
  const children = new Map();
  for (const { selector, text, name } of originals) {
    for (let i = selector?.lastIndexOf(' > '); i > 0; i = selector.lastIndexOf(' > ', i - 1)) {
      const parent = selector.slice(0, i);
      if (!parents.has(parent)) continue;
      children.set(parent, (children.get(parent) ?? '') + (text || name || ''));
      break;
    }
  }
  for (let i = 0; i < items.length; i++) {
    const original = originals[i], item = items[i];
    if (!original.selector || !item.text || original.textRange?.start || original.textRange && original.textRange.end < original.textRange.total) continue;
    if (original.role || original.name || ['button', 'a', 'input', 'textarea', 'select'].includes(original.tag)) continue;
    if (children.has(original.selector) && normalized(original.text) === normalized(children.get(original.selector))) {
      delete item.text; delete item.textRange; delete item.textContinuation;
    }
  }
}

/** A presentation-only copy. Durable/internal replies must never use this as storage. */
export function compactOperationsReply(fullReply, options = {}) {
  const maxChars = integer(options.maxChars, 4000, 64000, 'maxChars', 512);
  const maxItems = integer(options.maxItems, 60, 200, 'maxItems');
  const safe = redactSensitiveValue(fullReply, { maxDepth: 64, maxItems: Number.MAX_SAFE_INTEGER });
  if (!safe || typeof safe !== 'object') {
    if ((JSON.stringify(safe)?.length || 0) > maxChars) throw insufficient('Reply value exceeds the compact budget; request explicit full detail', safe);
    return safe;
  }
  const scenes = [], receipts = [];
  const walk = (value, inherited = {}) => {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => walk(item, inherited));
    const page = { ...inherited };
    for (const key of PAGE_FIELDS) if (value[key] !== undefined) page[key] = value[key];
    const result = {};
    const scene = sceneLike(value);
    for (const [key, child] of Object.entries(value)) {
      if (key === 'items' && scene) continue;
      result[key] = walk(child, page);
    }
    if (scene) {
      const candidates = value.items.map(item => compactItem(item, page, options.direct === true));
      deduplicate(candidates, value.items);
      result.items = [];
      scenes.push({ output: result, original: value, candidates, page, consumed: 0, redundant: 0 });
    }
    if (typeof result.commandId === 'string') receipts.push(result);
    return result;
  };
  const result = walk(safe);
  const main = scenes.find(scene => scene.output === result.observation || scene.output === result.result?.observation || scene.output === result.result || scene.output === result);
  if (main && main.output !== result && !Array.isArray(result)) {
    for (const key of PAGE_FIELDS) {
      if (result[key] === undefined && main.output[key] !== undefined) result[key] = main.output[key];
      if (result[key] === main.output[key]) delete main.output[key];
    }
  }
  for (const receipt of receipts) compactSuccessReceipt(receipt);
  const command = result.command?.reply ?? result;
  // Direct step receipts inherit the enclosing action and page. Never drop
  // mismatching coordinates, or a revision sampled before a later mutation.
  if (options.direct === true && command.status === 'confirmed' && Array.isArray(command.result?.actions) &&
      command.result.actions.some(a => a?.readProof) && URL.canParse(command.url)) {
    const origin = new URL(command.url).origin, urlHash = fingerprint(command.url);
    for (const action of command.result.actions) {
      const proof = action?.readProof;
      if (proof?.outcome !== 'verified' || proof.actionId !== action.actionId ||
          proof.pageId !== command.pageId || proof.origin !== origin || proof.urlHash !== urlHash) continue;
      delete proof.actionId;
      delete proof.pageId;
      delete proof.origin;
      delete proof.urlHash;
      if (proof.pageVersion === command.pageVersion) delete proof.pageVersion;
    }
  }
  // Probe is not a full scene or a learning receipt. Shrink at the group
  // boundary only, never slicing a label or dropping a query. Keep counts,
  // ambiguity, blockers and coverage even when additional candidates don't fit.
  const entry = command.result?.observation?.matches ? command.result.observation : null;
  const probe = entry || command.result;
  if (Array.isArray(probe?.matches) && probe.search && (entry || !probe.items) &&
      probe.matches.every(m => Number.isSafeInteger(m.queryIndex) && Array.isArray(m.candidates))) {
    for (const key of PAGE_FIELDS) if (command[key] !== undefined && probe[key] === command[key]) delete probe[key];
    for (let keep = 3; keep >= 1 && JSON.stringify(result).length > maxChars - (entry ? 1100 : 0); keep--) {
      for (const group of probe.matches) if (group.candidates.length > keep) {
        group.candidates.length = keep;
        group.truncated = true;
      }
    }
  }
  const update = scene => {
    const { original, output, candidates, consumed, redundant } = scene;
    const extra = candidates.length - consumed;
    const before = original.omitted?.before ?? original.offset ?? 0;
    const originalAfter = original.omitted?.after ?? Math.max(0, (original.total ?? candidates.length) - (original.offset || 0) - candidates.length);
    const redundantCount = (original.omitted?.redundant || 0) + redundant;
    output.omitted = { ...(original.omitted || {}), before, after: originalAfter + extra,
      textCharacters: output.items.reduce((sum, item) => sum + (item.textRange ? Math.max(0, item.textRange.total - (item.textRange.end - item.textRange.start)) : 0), 0), ...(redundantCount ? { redundant: redundantCount } : {}) };
    output.continuation = extra ? { offset: original.delta ? 0 : (original.offset || 0) + consumed, detail: 'full' } : original.continuation || null;
    // Entry probes scan beyond the displayed scene. Its continuation is
    // independent of the probe window and must not weaken the latter.
    if (original.search && !original.matches) {
      output.partialSearch = Boolean(extra || original.partialSearch);
      if (output.partialSearch) delete output.recommended;
      else if (original.recommended) output.recommended = original.recommended;
      if (extra) {
        const offset = original.items[consumed].searchIndex;
        output.continuation = { offset };
        output.omitted.after = original.search.total - offset;
      }
    }
    if (output.offset === 0) delete output.offset;
    if (!original.delta && !before && !output.omitted.after && original.total === output.items.length + redundantCount) delete output.total;
    else if (original.total !== undefined) output.total = original.total;
    for (const key of ['before', 'after', 'textCharacters', 'redundant']) if (output.omitted[key] === 0) delete output.omitted[key];
    if (!Object.keys(output.omitted).length) delete output.omitted;
    if (output.continuation === null) delete output.continuation;
  };
  for (const scene of scenes) update(scene);
  const length = () => JSON.stringify(result).length;
  if (length() > maxChars) {
    fitCommandPreview(result, safe, maxChars, length, scenes.length > 0);
    if (length() > maxChars) throw insufficient('Reply safety/status envelope exceeds the compact budget; request explicit full detail', safe);
  }
  for (const scene of scenes) {
    // The envelope and accepted prefix are fixed while packing this scene.
    // Recount only the changing pagination fields and the new JSON item.
    const frame = () => JSON.stringify({ ...scene.output, items: [] }).length;
    let fixed = length() - frame();
    for (let i = 0; i < scene.candidates.length && scene.output.items.length < maxItems; i++) {
      const source = scene.original.items[i], candidate = scene.candidates[i];
      if (EMPTY_CONTAINER_TAGS.has(source.tag)
        && Object.keys(candidate).every(key => ['ref', 'selector', 'tag', 'domId'].includes(key))) {
        scene.consumed += 1; scene.redundant += 1; update(scene); continue;
      }
      const item = { ...candidate };
      scene.output.items.push(item); scene.consumed += 1; update(scene);
      // Entry probes can start with an already-paged body. A smaller prefix
      // must resume in the original field, not at its old chunk boundary or
      // at the independent scene/probe offsets. Leave room for controls.
      const firstEntry = scene.output === entry && scene.output.items.length === 1;
      const preview = firstEntry && (source.ref || source.selector) && typeof item.text === 'string' &&
        item.text.length > 256 && (!source.textRange || source.textRange.end - source.textRange.start === item.text.length);
      const cost = () => JSON.stringify(item).length + Number(scene.output.items.length > 1);
      const added = cost(), size = fixed + frame() + added;
      if (size <= maxChars && !(preview && item.textContinuation && source.tag === 'body' &&
          scene.candidates.length > 1 && size > maxChars - 512)) { fixed += added; continue; }
      if (typeof item.text === 'string' && item.text && (source.ref || source.selector)
        && (preview || !(source.textRange && source.textRange.end < source.textRange.total))) {
        const originalText = item.text;
        const start = item.textRange?.start || 0;
        const total = item.textRange?.total ?? originalText.length;
        let low = 1, high = preview ? 256 : originalText.length, best = -1;
        const setText = count => {
          item.text = sliceRedactedText(originalText, 0, count);
          if (/[\uD800-\uDBFF]$/u.test(item.text)) item.text = sliceRedactedText(originalText, 0, item.text.length - 1);
          item.textRange = { start, end: start + item.text.length, total };
          item.textContinuation = continuation(source, item, scene.page);
          update(scene);
        };
        if (preview) {
          setText(high);
          if (item.text && fixed + frame() + cost() <= maxChars) { fixed += cost(); continue; }
        }
        while (low <= high) {
          const middle = Math.floor((low + high) / 2); setText(middle);
          if (fixed + frame() + cost() <= maxChars) {
            if (item.text) best = middle;
            low = middle + 1;
          } else high = middle - 1;
        }
        if (best >= 1) { setText(best); fixed += cost(); continue; }
      }
      scene.output.items.pop(); scene.consumed -= 1; update(scene);
      // A long read can fit the envelope alone but crowd out its first
      // actionable control. Retry packing that item once, never the action.
      if (!scene.output.items.length && scenes.length === 1 && !result.fullReceipt) {
        fitCommandPreview(result, safe, maxChars, length, true);
        if (result.fullReceipt) { fixed = length() - frame(); i -= 1; continue; }
      }
      break;
    }
    if (scene.candidates.length > scene.redundant && !scene.output.items.length && scenes.length === 1) throw insufficient('Compact budget cannot preserve one item and its continuation', safe);
  }
  if (length() > maxChars) throw insufficient('Reply safety/status envelope exceeds the compact budget', safe);
  return result;
}
