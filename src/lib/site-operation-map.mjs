import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { cleanInformationURL } from './agent-public-url.mjs';
import { siteSkillScene } from './agent-site-skills.mjs';
import { fingerprint } from './operations-contracts.mjs';
import { publicText } from './map-plan.mjs';

const lifetime = 30 * 60000;
const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const text = value => typeof value === 'string' && value.trim() && value.length <= 160 &&
  !/redacted|…|@|[\p{Cc}\p{Cf}]/iu.test(value) ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
const one = matches => matches.length === 1 ? matches[0] : undefined;
const actions = new Set(['read', 'click', 'navigate', 'scroll', 'select', 'fill', 'key', 'back', 'forward', 'hover']);
const fields = new Set(['searchbox', 'textbox', 'search', 'textarea', 'text', 'number', 'date', 'time', 'month',
  'week', 'range', 'datetime-local', 'color', 'url', 'tel', 'checkbox', 'radio', 'select', 'combobox', 'listbox',
  'slider', 'switch', 'spinbutton']);
const kinds = new Set([...fields, 'button', 'submit', 'reset', 'tab', 'option', 'link', 'menuitem']);
const records = new Set(['heading', 'row', 'cell', 'listitem', 'status', 'article']);
const roles = new Set([...records, ...kinds, 'dialog', 'alertdialog', 'navigation', 'grid', 'list', 'table',
  'tabpanel', 'form', 'region', 'main', 'section', 'tr', 'td', 'li', 'p']);

function restricted(item) {
  return item.private || item.dataPrivate || item.sensitive || Object.hasOwn(item, 'data-private') ||
    ['password', 'file', 'email', 'hidden'].includes(item.control?.kind) ||
    [item.name, item.text, item.value].some(v => typeof v === 'string' && /redacted/iu.test(v));
}

// Non-executable positions in the FULL receipt. Never serialize the observed
// refs, DOM ids, labels, selectors, form values, or page-supplied role names.
function structure(items) {
  const refs = new Map(), groups = new Map();
  const named = new Set(), duplicate = new Set();
  const rows = items.map((item, row) => {
    const control = item.control;
    const role = roles.has(item.role) ? item.role : roles.has(item.tag) ? item.tag : 'other';
    const kind = kinds.has(control?.kind) ? control.kind : role;
    const privateRow = restricted(item);
    if (item.ref && !privateRow) refs.set(item.ref, refs.has(item.ref) ? null : row);
    const name = !privateRow && !item.nameContinuation && !item.nameRange && item.nameExact !== false && text(item.name);
    const key = hash(role, kind, name || null);
    if (named.has(key)) duplicate.add(key);
    named.add(key);
    const info = { row, kind };
    if (control?.group && !privateRow) {
      if (!groups.has(control.group)) groups.set(control.group, groups.size + 1);
      info.group = groups.get(control.group);
    }
    for (const flag of ['required', 'disabled', 'readonly', 'invalid', 'autocomplete']) {
      if (control?.[flag] === true || item[flag] === true) info[flag] = true;
    }
    if (typeof (control?.expanded ?? item.expanded) === 'boolean') info.expanded = control?.expanded ?? item.expanded;
    if (item.pointer) info.obstructed = true;
    return { role, info, key, label: name && hash(role, name), ref: item.ref && hash(item.ref), privateRow,
      eligible: !!name && !!item.ref && !item.pointer && !info.disabled && !info.readonly && !info.invalid &&
        (!item.editable || fields.has(kind)) && (role !== 'link' || item.tag === 'a') };
  });
  for (const entry of rows) {
    const { info, key, privateRow } = entry, item = items[info.row];
    if (duplicate.has(key)) entry.eligible = false;
    if (!privateRow) for (const relation of ['controls', 'dependsOn']) {
      const links = item.control?.[relation];
      if (!Array.isArray(links)) continue;
      const targets = links.slice(0, 4).map(ref => refs.get(ref)).filter(n => Number.isInteger(n) && n !== info.row);
      if (targets.length) info[relation] = targets;
    }
    const { row, ...state } = info;
    entry.signature = hash(key, state, item.selected === true, item.pressed === true, item.checked === true);
  }
  const priority = c => c.dependsOn || c.controls ? 3 : c.invalid || c.required ? 2 : fields.has(c.kind) ? 1 : 0;
  const controls = rows.filter(r => !r.privateRow && kinds.has(r.info.kind)).map(r => r.info)
    .sort((a, b) => priority(b) - priority(a));
  const has = (...names) => rows.some(({ role }) => names.includes(role));
  const type = has('dialog', 'alertdialog') ? 'dialog' : has('form') || groups.size || controls.some(c => fields.has(c.kind)) ? 'form'
    : has('table', 'grid', 'row', 'tr') ? 'table' : has('list', 'listitem', 'li') ? 'list'
    : has('article', 'heading') ? 'article' : has('navigation', 'link') ? 'navigation' : 'page';
  return { rows, type, controls };
}

const recovery = new Map([
  ['ambiguous', 'narrow-scope'], ['missing', 'find-current-target'], ['stale', 'observe-and-rebind'],
  ['covered', 'inspect-blocker'], ['dialog', 'inspect-dialog'], ['loading', 'wait-and-observe'],
  ['no-change', 'change-route'], ['uncertain', 'read-back-no-replay'], ['access', 'human-review'],
  ['identity', 'verify-account'], ['popup', 'inspect-tabs'], ['unreadable', 'inspect-fallback'],
  ['unverified', 'inspect-outcome'], ['stopped', 'inspect-receipt']
]);

function blocked(reply, scene) {
  const { identityStatus } = reply, r = reply.result || {};
  const code = reply.reason || r.code;
  if (reply.status === 'unknown' || reply.unresolvedActionCount || reply.unresolvedActions?.length ||
      r.priorDelivery || r.delivery || r.details?.doNotReplay || r.details?.dispatched || code === 'WRITE_RESULT_UNKNOWN') return 'uncertain';
  if (identityStatus?.warning || identityStatus?.verified === false || ['ACCOUNT_CHANGED', 'IDENTITY_UNVERIFIED'].includes(code)) return 'identity';
  if (scene?.accessBarrier || scene?.restricted || reply.manualLock || reply.verificationLock ||
      reply.humanOwned || reply.automationPaused || r.readiness?.state === 'blocked') return 'access';
  if (r.newTabs?.length || r.omittedTabs) return 'popup';
  if (scene?.blockerPanel || scene?.blockers?.includes('dialog') || code === 'UNEXPECTED_DIALOG') return 'dialog';
  if (code === 'OBSERVATION_UNAVAILABLE' || scene?.unreadable) return 'unreadable';
  if (scene?.loading || scene?.stability && scene.stability.state !== 'stable' ||
      r.readiness && r.readiness.state !== 'ready') return 'loading';
  if (code === 'STALE_OBSERVATION') return 'stale';
  if (code === 'AMBIGUOUS_TARGET' || scene?.ambiguous) return 'ambiguous';
  if (code === 'TARGET_NOT_FOUND') return 'missing';
  if (code === 'TARGET_NOT_ACTIONABLE' || r.details?.pointer === 'covered' || scene?.blockers?.length) return 'covered';
  if (r.progress?.reason === 'no-visible-transition') return 'no-change';
  if (code === 'OUTCOME_UNVERIFIED') return 'unverified';
  if (reply.status !== 'confirmed' || reply.needsDecision || reply.storageFailure || reply.pending || r.progress ||
      reply.operationStatus && reply.operationStatus !== 'running' || reply.fullReceiptRequired || reply.pauseReason ||
      [reply, r, scene].some(s => s?.warning || s?.warnings?.length || s?.revoked || s?.error)) return 'stopped';
}

// An entry scan and a pure probe use different item windows. Their complete
// query groups, not the visible DOM prefix, establish unique probe targets.
function scan(scene, reply) {
  if (!Array.isArray(scene?.matches) || !scene.matches.length || scene.matches.length > 8) return;
  const { search, matches } = scene;
  const complete = scene.partialSearch === false && search?.from === 0 && Number.isSafeInteger(search.total) &&
    search.to === search.total && !scene.probeContinuation && (scene.items || !scene.continuation) &&
    Array.isArray(scene.blockers) && !scene.blockers.length && ['url', 'pageId', 'pageVersion'].every(k => scene[k] === reply[k]) &&
    matches.every((g, i) => g?.queryIndex === i && !g.truncated && !g.ambiguous && Array.isArray(g.candidates) &&
      g.count === g.candidates.length && g.count <= 8);
  const entries = matches.flatMap((group, query) => (Array.isArray(group?.candidates) ? group.candidates : []).slice(0, 8).map((hit, candidate) => ({
    ...hit, query, candidate, name: hit?.label, exact: group.count === 1 && hit?.match === 'exact' &&
      publicText(hit.label) && !hit.warning && hit.region !== 'dialog' && /^r[0-9]+$/u.test(hit.ref)
  })));
  const { rows, controls, type } = structure(entries);
  for (const r of rows) {
    const item = entries[r.info.row];
    r.eligible &&= item.exact;
    Object.assign(r.info, { query: item.query, candidate: item.candidate });
  }
  return { rows, controls, type, entries, complete: !!complete && !rows.some(r => r.privateRow) };
}

function snapshot({ command, reply, operationId, mapManaged }, scene, blocker) {
  if (!reply.pageId || !reply.pageVersion) return;
  const probe = scan(scene, reply);
  if (!Array.isArray(scene?.items) && !probe) return;
  const items = scene.items?.slice(0, 128) || probe.entries;
  if (items.some(item => !item || typeof item !== 'object')) return;
  const { rows, controls, type } = scene.items ? structure(items) : probe;
  const options = (command.kind === 'observe' ? command.payload : command.payload?.observation) || {};
  const complete = !probe && items.length === scene.items?.length && !scene.partialSearch && !scene.probeContinuation &&
    !scene.omitted?.textCharacters && !scene.diagnosticScope && !scene.containerRef && !options.within && !options.offset &&
    !items.some(i => i.warning || i.textContinuation || i.textRange && (i.textRange.start || i.textRange.end !== i.textRange.total)) &&
    siteSkillScene(reply, options);
  const url = reply.url || scene.url;
  const origin = URL.canParse(url) ? new URL(url).origin : null;
  const version = reply.pageVersion.split(':');
  const page = hash(url), document = hash(version.length >= 3 ? version.slice(1, -1) : version);
  const query = command.payload?.openProbe || command.payload?.nextProbe || command.payload;
  const window = probe && hash(query?.queries);
  const shape = hash(window, rows.map(r => r.signature), probe?.rows.map(r => r.signature));
  const managed = mapManaged === true && probe?.complete && URL.canParse(url);
  const bound = (!!complete || managed) && !blocker && command.operationId === operationId && command.authorizationVersion > 0 &&
    reply.identityStatus?.scope === 'profile' && !reply.siteWarnings?.length && !command.payload?.followTab &&
    !rows.some(r => r.privateRow) && type !== 'dialog';
  const host = bound && new URL(url).hostname;
  const learnable = bound && cleanInformationURL(url) &&
    /\.[a-z][a-z0-9-]+$/iu.test(host) && !/\.(localhost|local|localdomain|internal|lan|home|test|invalid|onion)$/iu.test(host);
  const candidates = probe?.rows;
  return { page, site: hash(origin), version: hash(reply.pageVersion), document, shape, complete: !!complete,
    rows, controls, type, bound, learnable, candidates, window,
    ...(scene.delta === true && { patch: { kind: 'partial', changedOrAdded: items.length,
      removed: Array.isArray(scene.removed) ? scene.removed.length : 0 } }),
    probe: probe && { complete: probe.complete, candidates: candidates.length } };
}

function changes(previous, current) {
  if (!current) return { kind: 'unobserved' };
  if (current.patch) return current.patch;
  if (current.probe?.complete) {
    if (!previous?.probe?.complete || previous.window !== current.window) return { kind: 'probe' };
    if (previous.document !== current.document || previous.page !== current.page) return { kind: 'navigation' };
    return { ...compare(previous.candidates, current.candidates, previous.version !== current.version), scope: 'probe' };
  }
  if (!current.complete) return { kind: 'partial' };
  if (!previous) return { kind: 'entry' };
  if (previous.document !== current.document) return { kind: 'navigation' };
  if (!previous.complete) return { kind: 'refreshed' };
  return compare(previous.rows, current.rows, previous.version !== current.version, previous.page !== current.page);
}

function compare(before, after, revised, moved = false) {
  const old = new Map();
  for (const row of before) {
    if (!old.has(row.key)) old.set(row.key, []);
    old.get(row.key).push(row.signature);
  }
  let added = 0, changed = 0;
  for (const row of after) {
    const signature = old.get(row.key)?.shift();
    if (!signature) added++;
    else if (signature !== row.signature) changed++;
  }
  const removed = before.length + added - after.length;
  const kind = moved || added || removed || changed || before.some((r, i) => after[i]?.signature !== r.signature)
    ? 'spa' : revised ? 'revised' : 'unchanged';
  return { kind, added, removed, changed };
}

function resolve(rows, target) {
  const keys = Object.keys(target || {});
  const label = text(target?.name);
  if (label && keys.length === 2 && target.role) {
    const key = hash(target.role, label);
    return one(rows.filter(r => r.label === key));
  }
  if (target?.ref && keys.length === 1) {
    const ref = hash(target.ref);
    return one(rows.filter(r => r.ref === ref));
  }
}

// Require a sealed local action at BOTH ends of a transition. A status, URL
// change or action ACK alone is never a proof of the requested result.
function proof({ command, reply, receipt, operationId, mapManaged }, previous, current, action, pending) {
  const { payload } = command;
  const actual = reply.result?.actions?.length === 1 && reply.result.actions[0];
  if (!current?.bound || command.kind !== 'batch' || payload.browse !== true ||
      !action?.actionId || action.actionId !== actual?.actionId || action.effect !== false || action.pageId ||
      action.transport || action.interaction || action.expected && !mapManaged || action.modifiers || action.button || action.clickCount ||
      command.pageId && command.pageId !== reply.pageId ||
      command.pageVersion && command.pageVersion !== (receipt?.pageVersion ?? reply.pageVersion)) return;
  const { origin } = new URL(reply.url);
  if (action.type === 'read') {
    const managed = mapManaged && action.target?.ref && previous?.probe?.complete;
    const read = reply.readProof, target = resolve(managed ? previous.candidates : current.rows, action.target);
    if (receipt || payload.outcome || read?.outcome !== 'verified' || read.actionId !== action.actionId ||
        read.origin !== origin || read.pageId !== reply.pageId || read.pageVersion !== reply.pageVersion ||
        !target?.eligible || !records.has(target.role) || actual.textTruncated || actual.textContinuation ||
        !text(actual.text) || hash(target.role, text(actual.text)) !== target.label) return;
    if (managed) {
      if (!previous.bound || previous.version !== current.version || previous.page !== current.page ||
          command.pageId !== reply.pageId || command.pageVersion !== reply.pageVersion || action.expected) return;
      if (pending?.expected === target.label) {
        return { ...pending, evidence: 'verified-read', outcome: hash(previous.page, target.key) };
      }
      return { evidence: 'verified-read', technique: 'read-exact-name', source: previous.source,
        target: target.key, outcome: hash(previous.page, target.key) };
    }
    // A direct ref can only stand in for a name when we deliberately reused
    // the last complete scene below. It must never complete a navigation.
    if (!action.target.name && !(previous === current && payload.direct === true && action.target.ref)) return;
    if (pending && previous?.version === current.version && previous.page === current.page &&
        previous.shape === current.shape && target.role === 'heading' &&
        previous.rows[target.info.row]?.ref === target.ref) {
      return { ...pending, evidence: 'verified-read', outcome: hash(current.page, current.shape, target.key) };
    }
    return { evidence: 'verified-read', technique: 'read-exact-name', source: current.source,
      target: target.key, outcome: hash(current.page, target.key) };
  }
  if (!previous?.bound || previous.site !== current.site || actual.status !== 'confirmed' ||
      !['click', 'fill', 'select'].includes(action.type) || receipt?.localReceipt !== true ||
      receipt.kind !== action.type || receipt.effect !== false || receipt.status !== 'confirmed' ||
      receipt.operationId !== operationId || receipt.commandId !== command.commandId ||
      receipt.authorizationVersion !== command.authorizationVersion || receipt.actionId !== action.actionId ||
      receipt.pageId !== reply.pageId || receipt.origin !== origin || hash(receipt.pageVersion) !== previous.version ||
      hash(receipt.resourceId) !== previous.page || receipt.after?.pageId !== reply.pageId ||
      receipt.after.pageVersion !== reply.pageVersion || receipt.after.url !== reply.url) return;
  const target = resolve(mapManaged ? previous.candidates || [] : previous.rows, action.target);
  if (!target?.eligible) return;
  const goal = payload.outcome, result = reply.result.outcome;
  const source = previous.source, base = { source, target: target.key, row: target.info.row };
  if (mapManaged) {
    const { guardMap: guard, expected } = action, verification = reply.result.verification;
    if (!previous.probe?.complete || !current.probe?.complete || previous.page !== current.page ||
        previous.document !== current.document || action.type !== 'click' || !action.target.ref ||
        !['button', 'tab'].includes(target.role) || guard?.role !== target.role || guard.kind !== target.info.kind ||
        guard.disambiguated || hash(guard.role, text(guard.label)) !== target.label || !publicText(expected?.text) ||
        expected.text === guard.label || expected.url !== reply.url || expected.state !== 'visible' ||
        !isDeepStrictEqual(expected.target, { text: expected.text }) || !isDeepStrictEqual(payload.verify, [expected]) ||
        !isDeepStrictEqual(payload.stopConditions, [expected]) || actual.expectedMatched !== true ||
        verification?.matched !== true || verification.groupMatched !== true || verification.businessResultVerified !== false) return;
    const arrival = hash('heading', text(expected.text));
    if (!one(current.candidates.filter(r => r.eligible && r.label === arrival))) return;
    // Guarded local predicate, not a business outcome. A separate exact
    // read must witness this new heading before private transfer is possible.
    return { ...base, technique: 'verify-changed-record', evidence: 'verified-change', expected: arrival };
  }
  if (!goal && action.type === 'click' && target.role === 'link' && previous.page !== current.page) {
    return { ...base, technique: 'verify-link-arrival', evidence: 'candidate' };
  }
  if (!goal?.id || goal.origin !== origin || goal.mode !== 'change' || result?.id !== goal.id ||
      result.verified !== true || result.mode !== 'change' || result.resultMatchedBefore !== false ||
      result.samples !== 3 || result.pageId !== reply.pageId || result.pageVersion !== reply.pageVersion || result.url !== reply.url ||
      !goal.checks?.length || result.checks?.length !== goal.checks.length ||
      !goal.checks.every((c, i) => c.text && result.checks[i]?.matched === true && c.text === result.checks[i].text)) return;
  const observed = text(result.checks.at(-1).text);
  const visible = one(reply.result.observation.items.filter(i => records.has(i.role) && !i.pointer && !i.editable &&
    text(i.text || i.name) === observed));
  if (!observed || !visible || text(action.value) === observed) return;
  const technique = action.type === 'click' ? 'verify-changed-record' : 'verify-filter-result';
  if (action.type === 'click' ? !['link', 'button', 'tab'].includes(target.role) :
    !['textbox', 'combobox', 'searchbox'].includes(target.role)) return;
  return { ...base, technique, evidence: 'verified-change', outcome: hash(current.page, current.shape, visible.role, observed) };
}

function keep(map, key, value, limit) {
  if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

function stateFor(graph, scene, tab) {
  const key = hash(tab, scene.page, scene.document, scene.shape, scene.complete);
  if (!graph.states.has(key)) {
    const state = { id: 's' + ++graph.count, tab: tab.slice(0, 8), site: scene.site.slice(0, 12),
      page: scene.page.slice(0, 12), type: scene.type, complete: scene.complete, items: scene.rows.length,
      controls: scene.controls.slice(0, 8), omitted: Math.max(0, scene.controls.length - 8), visits: 0 };
    if (graph.states.size >= 32) {
      const first = graph.states.values().next().value.id;
      graph.edges = graph.edges.filter(edge => edge.from !== first && edge.to !== first);
      for (const [id, last] of graph.tabs) if (last.state === first) graph.tabs.delete(id);
    }
    keep(graph.states, key, state, 32);
  }
  const state = graph.states.get(key);
  state.visits++;
  return state.id;
}

function guidance(scene, blocker, repeats, evidence) {
  if (blocker) return repeats >= 2 && ['missing', 'covered', 'ambiguous', 'no-change', 'unreadable'].includes(blocker)
    ? 'change-route' : recovery.get(blocker);
  if (scene?.probe?.complete) return evidence.startsWith('verified') ? 'review-evidence' : 'inspect-probe';
  if (!scene?.complete) return 'observe-complete-scene';
  if (evidence === 'candidate') return 'verify-arrival';
  if (evidence.startsWith('verified')) return 'review-evidence';
  if (scene.controls.some(c => c.invalid)) return 'inspect-invalid-fields';
  if (scene.controls.some(c => c.controls || c.dependsOn)) return 'inspect-dependencies';
  return ({ form: 'inspect-required-fields', navigation: 'inspect-links', table: 'inspect-rows',
    list: 'inspect-items', article: 'read-heading', dialog: 'inspect-dialog' })[scene.type] || 'probe-target';
}

async function advice(lessons, scene, session, summary, metrics, verified, elapsedMs) {
  if (!scene?.source || !lessons) return;
  try {
    if (verified?.source && verified.outcome) {
      const status = await lessons.remember({ ...verified, session, elapsedMs });
      if (status) summary.lesson = { status };
    }
    if (!verified || scene.probe) {
      const hint = await lessons.recall(scene.source);
      const target = hint && one((scene.candidates || scene.rows).filter(r => r.eligible && r.key === hint.target));
      if (target) {
        const { query, candidate, row } = target.info;
        scene.hint = target.key;
        summary.hint = { technique: hint.technique, ...(scene.candidates ? { query, candidate } : { row }), observations: hint.observations,
          elapsedMs: hint.elapsedMs, requiresVerification: true, verified: false };
        metrics.hints++;
      }
    }
  } catch {
    // The sidecar can never reject a committed command or trigger a replay.
    summary.learningUnavailable = true;
  }
}

export function createSiteOperationMap({ siteSkills, now = Date.now } = {}) {
  const sessions = new Map();
  function prune() {
    const time = now();
    for (const [id, g] of sessions) if (g.at > time || time - g.at >= lifetime) sessions.delete(id);
    return time;
  }
  return {
    forget: id => sessions.delete(id),
    current(id) {
      prune();
      return structuredClone(sessions.get(id)?.current);
    },
    inspect(id) {
      prune();
      const graph = sessions.get(id);
      if (!graph) return null;
      const { current, edges, metrics } = graph;
      const states = [...graph.states.values()];
      const site = states.find(s => s.id === current.state)?.site;
      const routes = edges.filter(e => e.from !== e.to &&
        states.some(s => s.id === e.from && s.site === site) && states.some(s => s.id === e.to && s.site === site))
        .slice(-8);
      return structuredClone({ current, states, edges, metrics, routes,
        workflow: { steps: metrics.commands, sinceProof: graph.sinceProof, next: current.next } });
    },
    async record(input) {
      const { operationId, profileId, command, reply, autoLearn, scope, goal } = input;
      if (!operationId || !profileId || !command?.commandId || command.commandId !== reply?.commandId ||
          command.operationId && command.operationId !== operationId) return null;
      const at = prune(), owner = hash(profileId, scope, command.authorizationVersion, input.mapManaged, autoLearn, goal, input.direct);
      let graph = sessions.get(operationId);
      if (owner !== graph?.owner) {
        graph = { owner, tabs: new Map(), failures: new Map(), states: new Map(), edges: [], recent: new Map(), count: 0, sinceProof: 0,
          metrics: { commands: 0, actions: 0, elapsedMs: 0, blockers: 0, repeated: 0, recoveries: 0,
            verifiedReads: 0, verifiedChanges: 0, hints: 0, reused: 0 } };
        keep(sessions, operationId, graph, 32);
      }
      const { commandId, payload = {} } = command;
      if (graph.recent.has(commandId)) return structuredClone(graph.recent.get(commandId));
      graph.at = at;
      const tab = hash(reply.pageId), previous = graph.tabs.get(tab);
      const view = reply.observation || reply.result?.observation || reply.result;
      const blocker = blocked(reply, view);
      const action = payload.actions?.length === 1 && payload.actions[0];
      const verb = actions.has(action?.type) ? action.type : payload.actions?.length ? 'batch' : 'observe';
      const metrics = graph.metrics;
      metrics.commands++;
      metrics.actions += payload.actions?.length || 0;
      const elapsedMs = Math.min(120000, Math.max(0, Math.round(Number(reply.result?.elapsedMs) || 0)));
      metrics.elapsedMs += elapsedMs;
      // A targeted read is not a new scene. Never teach an empty page or
      // carry an old navigation edge across a collection boundary.
      if (view?.metadataOnly && !blocker) {
        graph.pending = null;
        if (payload.collectPage) graph.tabs.delete(tab);
        // Never manufacture a new scene from metadata. The same private owner
        // must have observed the ref in the immediately preceding full scene;
        // both the Worker proof and fresh metadata must still agree with it.
        const linkedRead = input.direct === true && input.previousStep === graph.current?.commandId &&
          payload.direct === true && !input.mapManaged && !payload.collectPage && !payload.followTab &&
          action?.type === 'read' && action.target?.ref && previous?.source && previous.complete &&
          graph.active === tab && graph.current?.state === previous.state && command.operationId === operationId &&
          reply.identityStatus?.scope === 'profile' && !reply.siteWarnings?.length &&
          reply.result?.completed === 1 && reply.result.total === 1 && !reply.result.doNotReplay &&
          Array.isArray(view.items) && !view.items.length && ['pageId', 'pageVersion', 'url'].every(k => view[k] === reply[k]) &&
          previous.page === hash(reply.url) && previous.version === hash(reply.pageVersion) &&
          reply.readProof?.urlHash === fingerprint(reply.url) && proof(input, previous, previous, action);
        const summary = { commandId, evidence: linkedRead?.evidence || 'candidate', metadataOnly: true,
          next: linkedRead ? 'review-evidence' : 'observe' };
        graph.current = summary;
        keep(graph.recent, commandId, summary, 128);
        if (linkedRead) {
          metrics.verifiedReads++;
          graph.sinceProof = 0;
          if (previous.hint === linkedRead.target) metrics.reused++;
          await advice(siteSkills?.mapLessons, previous, hash(operationId), summary, metrics, linkedRead, elapsedMs);
        }
        return structuredClone(summary);
      }
      const scene = snapshot(input, view, blocker);
      if (scene) {
        scene.state = stateFor(graph, scene, tab);
        if (scene.learnable && autoLearn === true && scope === 'private' && typeof goal === 'string' && goal.trim()) {
          const shape = scene.candidates ? hash('probe', scene.candidates.map(r => r.signature)) : scene.shape;
          scene.source = hash(profileId, goal.trim(), scene.page, shape);
        }
      }
      const delta = changes(previous, scene);
      const linked = graph.active === tab && graph.tabs.get(tab) === previous && previous?.site === scene?.site;
      const result = proof(input, linked && previous, scene, action, linked && graph.pending);
      const evidence = blocker ? 'blocked' : result?.evidence || (verb === 'observe' ? 'observed' : 'candidate');
      const failure = graph.failures.get(tab);
      const root = blocker && hash(scene?.document, scene?.page, blocker, verb, action?.target);
      const repeats = root && root === failure?.root ? failure.repeats + 1 : 1;
      const state = scene?.state;
      const next = guidance(scene, blocker, repeats, evidence);
      const summary = { commandId, ...(scene && { state, type: scene.type, ...(scene.probe && { probe: scene.probe }),
        ...(scene.controls.length && { controls: scene.controls.slice(0, 2) }) }),
        delta, evidence, ...(blocker && { blocker, repeats }), next };
      if (blocker) {
        metrics.blockers++;
        if (repeats > 1) metrics.repeated++;
        keep(graph.failures, tab, { root, repeats, site: scene?.site }, 8);
      }
      graph.sinceProof++;
      if (result?.outcome || result?.expected) {
        if (failure?.site === scene.site) metrics.recoveries++;
        graph.failures.delete(tab);
        graph.sinceProof = 0;
        if (evidence === 'verified-read') metrics.verifiedReads++;
        else metrics.verifiedChanges++;
        if (result.followingHint || !result.edge && previous?.hint && previous.hint === result.target) metrics.reused++;
      }
      if (result?.edge && !result.expected) result.edge.evidence = 'verified-navigation';
      graph.pending = null;
      if (scene && previous && linked) {
        const source = resolve(previous.candidates || previous.rows, action?.target);
        const via = source?.info;
        const edge = { from: previous.state, to: state, action: verb, transition: delta.kind,
          ...(via && { via: via.query === undefined ? { row: via.row } : { query: via.query, candidate: via.candidate } }),
          ...(result && { technique: result.technique }),
          evidence, step: metrics.commands, elapsedMs };
        if (graph.edges.length >= 64) graph.edges.shift();
        graph.edges.push(edge);
        if (result?.evidence === 'candidate' || result?.expected && !result.outcome) {
          graph.pending = { ...result, edge, followingHint: result.evidence === 'candidate' && previous.hint === result.target };
        }
      }
      graph.active = tab;
      if (scene) keep(graph.tabs, tab, scene, 8);
      else graph.tabs.delete(tab);
      graph.current = summary;
      keep(graph.recent, commandId, summary, 128);
      if (scene?.source) {
        await advice(siteSkills?.mapLessons, scene, hash(operationId), summary, metrics, result,
          Math.min(120000, elapsedMs + (result?.edge?.elapsedMs || 0)));
      }
      return structuredClone(summary);
    }
  };
}
