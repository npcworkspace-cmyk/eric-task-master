import { createHash } from 'node:crypto';
import { cleanInformationURL } from './agent-public-url.mjs';

// Private, advisory only. Never deserialize a target, label, instruction, or
// action from the sidecar. An old reference cannot be used on a new page.
const limit = 128, lifetime = 6 * 60 * 60 * 1000;
const advice = new Map([
  ['AMBIGUOUS_TARGET', ['read', 'narrow-scope']],
  ['TARGET_NOT_ACTIONABLE', ['click', 'inspect-blocker']],
  ['no-visible-transition', ['click', 'change-route']]
]);
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const roles = new Set(['link', 'button', 'heading', 'tab']);

function pageKey(value) {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && value === url.origin + url.pathname &&
        !/redacted|%40|@/iu.test(decodeURIComponent(url.pathname))) return digest('page', value);
  } catch { /* non-canonical or unreadable path */ }
}

function label(item) {
  const name = item?.name ?? item?.label;
  if (!roles.has(item?.role) || item.editable || item.private || item.dataPrivate || item.sensitive || item.disabled ||
      item.nameExact === false || item.nameContinuation || item.nameRange || typeof name !== 'string' ||
      !name.trim() || name.length > 160 || /…|@|redacted|[\p{Cc}\p{Cf}]/iu.test(name)) return;
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

// An alternative is a suggestion to inspect, never a recorded action or a
// claim that the broader task was solved. Only rebind on a complete page.
function choices(scene, options, profileId, page) {
  const items = scene?.items;
  if (!Array.isArray(items) || items.length > 128 || scene.search || scene.unreadable || scene.offset ||
      scene.continuation || scene.omitted?.before || scene.omitted?.after || scene.delta ||
      scene.total !== undefined && scene.total !== items.length + (scene.omitted?.redundant || 0) ||
      options?.scope || options?.scopes || options?.ref || options?.fields || options?.baselineId ||
      items.some(i => !i?.ref || i.nameExact === false || i.nameRange || i.nameContinuation) ||
      new Set(items.map(i => i.ref)).size !== items.length) return [];
  const rows = items.map(i => {
    const name = label(i);
    return name && !i.pointer && ['link','button','heading'].includes(i.role) &&
      items.filter(j => j.role === i.role && (j.name ?? j.label)?.normalize('NFKC').trim().replace(/\s+/gu,' ') === name).length === 1 &&
      {ref:i.ref, role:i.role, target:digest(profileId,page,i.role,name)};
  });
  return rows.filter(Boolean);
}

function interrupted(reply) {
  return reply.fullReceiptRequired || reply.manualLock || reply.storageFailure || reply.unresolvedActionCount ||
    reply.operationStatus && reply.operationStatus !== 'running' || reply.verificationLock || reply.pending ||
    reply.result?.readiness?.state === 'blocked' || [reply.observation,reply.result,reply.result?.observation].some(s =>
      s && (s.blockerPanel || s.blockers?.includes('dialog') || s.restricted || s.accessBarrier || s.warning ||
      s.loading || s.stability && s.stability.state !== 'stable'));
}

function lesson({profileId, receipt}, command) {
  const { envelope, reply } = command;
  const payload = envelope?.payload;
  const action = payload?.actions?.length === 1 && payload.actions[0];
  const target = action?.target;
  const result = reply?.result;
  if (!profileId || !command.operationId || !command.commandId || !command.delivered || command.collection || !action || !target || envelope.kind !== 'batch' ||
      payload.browse !== true || action.effect !== false || action.pageId || action.transport || action.interaction ||
      action.expected || action.modifiers || action.button || action.clickCount || payload.outcome || payload.followTab ||
      !reply?.pageId || !reply.pageVersion || reply.identityStatus?.scope !== 'profile' || reply.identityStatus.warning ||
      command.status !== reply.status || command.commandId !== reply.commandId ||
      (envelope.pageId && envelope.pageId !== reply.pageId) ||
      (envelope.pageVersion && envelope.pageVersion !== (receipt?.pageVersion ?? reply.pageVersion)) ||
      !result || interrupted(reply) || result.delivery || result.priorDelivery || result.newTabs?.length || result.omittedTabs) return;
  const scene = reply.status === 'stopped' ? reply.observation : result.observation;
  const page = pageKey(scene?.url);
  if (!page || !Array.isArray(scene.items) || scene.pageId !== reply.pageId || scene.pageVersion !== reply.pageVersion ||
      scene.accessBarrier || scene.warning || scene.delta || scene.search || scene.loading || scene.diagnosticScope) return;
  const semantic = label(target) && typeof target.name === 'string' && Object.keys(target).length === 2;
  const item = semantic ? target : target.ref && Object.keys(target).length === 1 && scene.items.find(i => i.ref === target.ref);
  const name = label(item);
  if (!name) return;
  const matches = scene.items.filter(i => i.role === item.role && label(i) === name);
  let reason;
  if (action.type === 'read') {
    const proof = reply.readProof;
    if (!semantic || receipt || reply.status !== 'stopped' || reply.reason !== 'AMBIGUOUS_TARGET' ||
        result.code !== reply.reason || proof?.outcome !== 'failed' || proof.reason !== reply.reason ||
        proof.actionId !== action.actionId || proof.pageId !== reply.pageId || proof.pageVersion !== reply.pageVersion ||
        proof.origin !== new URL(scene.url).origin || matches.length < 2) return;
    reason = reply.reason;
  } else if (action.type === 'click' && ['button','link'].includes(item.role) && matches.length === 1 &&
      !scene.continuation && !scene.omitted?.before && !scene.omitted?.after &&
      !payload.observation?.scope && !payload.observation?.ref && !payload.observation?.fields) {
    if (reply.status === 'stopped' && reply.reason === 'TARGET_NOT_ACTIONABLE' && result.code === reply.reason &&
        result.details?.pointer === 'covered' && result.details.dispatched === false && matches[0].pointer === 'covered') {
      reason = reply.reason;
    } else if (reply.status === 'confirmed' && !reply.needsDecision && result.progress?.reason === 'no-visible-transition' &&
        result.transition === 'same-document' && reply.url === scene.url && receipt?.localReceipt === true &&
        receipt.effect === false && receipt.kind === 'click' && receipt.status === 'confirmed' &&
        receipt.actionId === action.actionId && receipt.resourceId === scene.url && receipt.after?.url === scene.url &&
        receipt.pageId === reply.pageId && receipt.after.pageId === reply.pageId && receipt.after.pageVersion === reply.pageVersion &&
        // Clicking increments the action epoch; the underlying document AND
        // DOM revision must remain identical for a no-change hint.
        reply.pageVersion.split(':').length >= 3 &&
        receipt.pageVersion.split(':').slice(1).join(':') === reply.pageVersion.split(':').slice(1).join(':')) {
      reason = result.progress.reason;
    }
  }
  if (!reason) return;
  return { page, target:digest(profileId, page, item.role, name), reason,
    evidence:digest(command.operationId, command.commandId) };
}

// Pair exactly the NEXT command of this opted-in task with the failed
// scene. A later receipt lookup, tab switch or a new task cannot bridge it.
function recovery(prev, {profileId,receipt}, command, goal) {
  const {envelope,reply:r} = command;
  const p = envelope.payload, a = p?.actions?.length === 1 && p.actions[0], t = a?.target;
  const result = r?.result, row = result?.actions?.length === 1 && result.actions[0];
  if (!goal || goal !== prev.goal || !command.previousStep || prev.evidence !== digest(command.operationId,command.previousStep) ||
      command.commandId === command.previousStep || prev.auth !== envelope.authorizationVersion ||
      !command.delivered || command.collection || command.status !== 'confirmed' || r?.status !== 'confirmed' ||
      !command.commandId || r.commandId !== command.commandId || r.identityStatus?.scope !== 'profile' ||
      r.identityStatus.warning || r.needsDecision || interrupted(r) || !r.pageVersion || r.pageId !== prev.pageId ||
      !cleanInformationURL(r.url,prev.origin) || envelope.kind !== 'batch' || !p.browse || p.followTab ||
      envelope.pageId && envelope.pageId !== prev.pageId || envelope.pageVersion && envelope.pageVersion !== prev.version ||
      !a?.actionId || a.actionId !== row?.actionId || a.type !== advice.get(prev.reason)[0] || !t ||
      a.effect !== false || a.transport || a.interaction || a.pageId || a.button || a.modifiers || a.clickCount || a.expected ||
      result.delivery || result.priorDelivery || result.progress || result.newTabs?.length || result.omittedTabs) return;
  const choice = t.ref && Object.keys(t).length === 1
    ? prev.choices.find(i => i.refHash === digest(t.ref))
    : label(t) && typeof t.name === 'string' && Object.keys(t).length === 2 &&
      prev.choices.find(i => i.target === digest(profileId,prev.page,t.role,label(t)));
  if (!choice || choice.target === prev.target) return;
  if (a.type === 'read') {
    const proof = r.readProof;
    if (receipt || p.outcome || choice.role !== 'heading' || !t.name || row.text !== t.name ||
        proof?.outcome !== 'verified' || proof.actionId !== a.actionId || proof.pageId !== prev.pageId ||
        proof.origin !== prev.origin || proof.pageVersion !== prev.version || r.pageVersion !== prev.version ||
        pageKey(r.url) !== prev.page) return;
  } else {
    const proof = result.outcome, declared = p.outcome;
    if (choice.role === 'heading' || row.status !== 'confirmed' || receipt?.localReceipt !== true ||
        receipt.kind !== 'click' || receipt.effect !== false || receipt.status !== 'confirmed' ||
        receipt.actionId !== a.actionId || receipt.commandId !== command.commandId || receipt.operationId !== command.operationId ||
        receipt.authorizationVersion !== prev.auth || receipt.pageId !== prev.pageId || receipt.pageVersion !== prev.version ||
        pageKey(receipt.resourceId) !== prev.page || receipt.origin !== prev.origin || receipt.after?.url !== r.url ||
        receipt.after.pageVersion !== r.pageVersion || receipt.after.pageId !== r.pageId ||
        !declared?.id || declared.origin !== prev.origin || declared.mode !== 'change' || proof?.verified !== true ||
        proof.mode !== 'change' || proof.resultMatchedBefore !== false || proof.samples !== 3 || proof.id !== declared.id ||
        proof.url !== r.url || proof.pageId !== r.pageId || proof.pageVersion !== r.pageVersion ||
        !declared.checks?.length || proof.checks?.length !== declared.checks.length ||
        !declared.checks.every((c,i) => c.text && proof.checks[i].matched === true && c.text === proof.checks[i].text)) return;
  }
  return choice.target;
}

export function createSiteWarnings(store, now = Date.now) {
  let rows = [], writes = Promise.resolve();
  const pending = new Map();
  const fresh = row => Number.isSafeInteger(row?.at) && row.at <= now() && row.at > now() - lifetime;
  const goalKey = goal => typeof goal === 'string' && goal.trim() && digest('goal',goal.trim());
  return {
    async load(snapshot = store.read()) {
      const state = await snapshot;
      if (state.schemaVersion !== 1 || !Array.isArray(state.rules) || !Array.isArray(state.warnings)) return;
      rows = state.warnings.slice(-limit).filter(r => fresh(r) &&
        hash(r.page) && hash(r.target) && hash(r.evidence) && advice.has(r.reason))
        .map(({page,target,evidence,reason,at,misses,goal,alternative}) => ({page,target,evidence,reason,at,
          ...(Number.isInteger(misses) && misses > 1 && misses <= 4 && {misses}),
          ...(hash(goal) && hash(alternative) && alternative !== target && {goal,alternative})}));
    },
    record(context, command) {
      const entry = lesson(context, command);
      if (!entry && !pending.size) return;
      const key = command.autoLearn === true && command.learningTask && command.operationId &&
        digest(context.profileId,command.operationId,command.learningTask);
      const prev = pending.get(key), goal = key && goalKey(context.goal);
      pending.delete(key);
      if (entry) {
        if (rows.some(r => fresh(r) && r.evidence === entry.evidence)) return;
        const old = rows.find(r => fresh(r) && r.target === entry.target && r.reason === entry.reason);
        const {reply,envelope} = command, scene = reply.observation || reply.result.observation;
        if (goal && envelope.authorizationVersion && cleanInformationURL(scene.url)) {
          const available = choices(scene,envelope.payload.observation,context.profileId,entry.page);
          if (available.length) {
            if (pending.size >= 32) pending.delete(pending.keys().next().value);
            pending.set(key,{...entry, goal, at:now(), pageId:reply.pageId, version:reply.pageVersion,
              original:old?.misses === 4 ? old.evidence : entry.evidence,
              origin:new URL(scene.url).origin, auth:envelope.authorizationVersion,
              choices:available.map(({ref,role,target}) => ({refHash:digest(ref),role,target}))});
          }
        }
        // Four means "four or more". Never turn a stuck loop into a disk
        // write per miss, or extend the warning's original expiry forever.
        if (old?.misses === 4) return;
        rows = [...rows.filter(r => fresh(r) && r.target !== entry.target).slice(1-limit),
          {...old,...entry,at:old?.at ?? now(),...(old && {misses:(old.misses || 1)+1})}];
      } else {
        if (!prev || now() < prev.at || now() - prev.at >= 60000) return;
        const alternative = recovery(prev,context,command,goal);
        const row = rows.find(r => fresh(r) && r.evidence === prev.original);
        if (!row || !alternative || row.goal === goal && row.alternative === alternative ||
            rows.some(r => fresh(r) && r.target === alternative)) return;
        rows = rows.map(r => r === row ? {...r,goal,alternative} : r);
      }
      // Neither cold history nor the sidecar is read on the common path.
      // ACK never depends on this write.
      const snapshot = rows;
      writes = store.update(state => {
        if (state.schemaVersion !== 1 || !Array.isArray(state.rules)) throw Error('Invalid Site Skill store');
        state.warnings = snapshot;
      }).catch(() => { if (rows === snapshot) rows = []; });
    },
    flush: () => writes,
    mayMatch(url) {
      if (!rows.length) return false;
      const page = pageKey(url);
      return !!page && rows.some(r => r.page === page && fresh(r));
    },
    apply(reply, profileId, compact, goal, options) {
      const page = pageKey(reply.url), result = reply.result;
      const scene = result?.observation || result;
      if (!page || !profileId || reply.status !== 'confirmed' || interrupted(reply) || reply.needsDecision ||
          reply.identityStatus?.warning || reply.identityStatus && reply.identityStatus.scope !== 'profile' ||
          !scene || scene.warning || scene.accessBarrier || scene.loading || scene.delta ||
          ['pageId','pageVersion','url'].some(k => !reply[k] || scene[k] !== undefined && scene[k] !== reply[k])) return;
      const warnings = [], seen = new Set();
      const candidates = [scene.candidate, ...(scene.matches || []).flatMap(m => m.candidates || []), ...(scene.items || [])];
      const applicable = rows.filter(r => r.page === page && fresh(r));
      const intent = goalKey(goal);
      const available = intent && applicable.some(r => r.goal === intent) ? choices(scene,options,profileId,page) : [];
      for (const item of candidates) {
        if (!item?.ref || seen.has(item.ref) || item.match && item.match !== 'exact') continue;
        const name = label(item);
        if (!name) continue;
        const key = digest(profileId, page, item.role, name);
        const row = applicable.find(r => r.target === key);
        if (!row) continue;
        const [action,next] = advice.get(row.reason);
        if (action === 'click' && candidates.some(other => other?.ref !== item.ref &&
            other?.role === item.role && label(other) === name)) continue;
        seen.add(item.ref);
        const alternative = row.alternative && row.goal === intent &&
          !applicable.some(r => r.target === row.alternative) && available
            .find(i => i.target === row.alternative && (action === 'read') === (i.role === 'heading'));
        warnings.push({ref:item.ref, action, reason:row.reason, next, ...(row.misses && {misses:row.misses}),
          ...(alternative && {alternative:{ref:alternative.ref,next:'inspect-candidate',requiresVerification:true}})});
        if (warnings.length === 3 && !available.length) break;
      }
      // Duplicate labels can otherwise crowd a proven alternative out.
      if (warnings.length > 3) warnings.sort((a,b) => Number(!!b.alternative)-Number(!!a.alternative)).splice(3);
      if (compact && warnings.length) {
        const space = 4000 - JSON.stringify(reply).length - ',"siteWarnings":'.length;
        if (JSON.stringify(warnings).length > space) for (const w of warnings) {
          delete w.alternative;
          delete w.misses;
        }
        while (warnings.length && JSON.stringify(warnings).length > space) warnings.pop();
      }
      if (!warnings.length) return;
      reply.siteWarnings = warnings;
      for (const group of [scene,...(scene.matches || [])]) {
        if (warnings.some(w => w.ref === group.recommended)) delete group.recommended;
      }
      const warning = warnings.find(w => w.ref === result.candidate?.ref);
      if (warning && result.next === 'inspect-candidate') result.next = warning.next;
    }
  };
}
