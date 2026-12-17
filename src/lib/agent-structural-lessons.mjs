import { createHash } from 'node:crypto';
import { cleanInformationURL } from './agent-public-url.mjs';

const lifetime = 7 * 86400000, limit = 64;
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const validHash = s => typeof s === 'string' && /^[0-9a-f]{64}$/u.test(s);
const text = s => typeof s === 'string' && s.length <= 160 && !/…|redacted|@|[\p{Cc}\p{Cf}]/iu.test(s)
  ? s.normalize('NFKC').trim().replace(/\s+/gu,' ') : '';
const unique = items => items.length === 1 ? items[0] : undefined;

// This vocabulary is local code. Neither a stored row nor a foreign page
// supplies an instruction, locator, URL, value, ref or outcome at recall.
const methods = new Map([
  ['table', 'read-by-row-name'], ['grid', 'read-by-row-name'], ['list', 'read-by-item-name'],
  ['pagination', 'verify-next-record'], ['filter', 'verify-filtered-record'],
  ['scroll-grid', 'rebind-row-after-scroll']
]);

function structure(items) {
  const container = unique(items.filter(i => ['grid','table','list'].includes(i.role)));
  const kind = container?.role || 'list';
  const records = items.filter(i => i.role === (kind === 'list' ? 'listitem' : 'row') && !i.editable);
  if (!container && items.some(i => ['grid','table','list','row'].includes(i.role))) return;
  if (records.length < 2) return;
  const names = new Map();
  for (const row of records) {
    const name = text(row.name);
    if (name) names.set(name, names.has(name) ? null : row);
  }
  const named = [...names.values()].filter(Boolean);
  const next = unique(items.filter(i => ['button','link'].includes(i.role) &&
    /^(?:next(?: page)?|下一页|下一頁)$/iu.test(text(i.name))));
  const filter = unique(items.filter(i => ['textbox','searchbox','combobox'].includes(i.role) &&
    /^(?:search|filter|搜索|搜尋|筛选|篩選)(?: by \w+)?$/iu.test(text(i.name))));
  const controls = new Map([['pagination', next], ['filter', filter], ['scroll-grid', kind === 'grid' && container]]);
  const supports = pattern => pattern === kind ? named.length > 0 : !!controls.get(pattern);
  return {kind, records, named, controls, supports};
}

function technique({receipt}, command, {origin, shape}) {
  const {operationId, commandId, reply, envelope} = command;
  const {payload} = envelope;
  const {result, readProof} = reply;
  const action = payload.actions?.length === 1 && payload.actions[0];
  const actual = result.actions?.length === 1 && result.actions[0];
  const target = action?.target;
  if (!operationId || !commandId || !command.learningTask || command.delivered !== true || command.collection ||
      command.status !== 'confirmed' || commandId !== reply.commandId || operationId !== envelope.operationId ||
      commandId !== envelope.commandId || reply.identityStatus?.scope !== 'profile' ||
      envelope.kind !== 'batch' || payload.browse !== true || payload.followTab || action?.effect !== false ||
      !action.actionId || action.actionId !== actual?.actionId || action.pageId || action.transport || action.interaction ||
      action.expected || action.modifiers || action.button || action.clickCount ||
      !text(target?.name) || !target.role || Object.keys(target).length !== 2 ||
      envelope.pageId && envelope.pageId !== reply.pageId ||
      envelope.pageVersion && envelope.pageVersion !== (receipt?.pageVersion ?? reply.pageVersion) ||
      ['pageId','pageVersion','url'].some(k => result.observation?.[k] !== reply[k])) return;
  const hit = i => i?.role === target.role && text(i.name) === text(target.name);
  if (action.type === 'read') {
    if (!receipt && !payload.outcome && readProof?.outcome === 'verified' && readProof.origin === origin &&
        readProof.actionId === action.actionId && readProof.pageId === reply.pageId && readProof.pageVersion === reply.pageVersion &&
        text(actual.text) === text(target.name) && shape.named.some(hit)) return shape.kind;
    return;
  }

  // The gesture alone is not a lesson. Bind a changed, independently sampled
  // result to one visible record in the current collection, not an input echo.
  const goal = payload.outcome, proof = result.outcome;
  if (actual.status !== 'confirmed' || !receipt?.localReceipt || receipt.effect !== false ||
      receipt.operationId !== operationId || receipt.commandId !== commandId || receipt.actionId !== action.actionId ||
      receipt.kind !== action.type || receipt.status !== 'confirmed' || receipt.origin !== origin ||
      receipt.pageId !== reply.pageId || !receipt.pageVersion || !cleanInformationURL(receipt.resourceId, origin) ||
      receipt.after?.pageId !== reply.pageId || receipt.after.url !== reply.url || receipt.after.pageVersion !== reply.pageVersion ||
      goal?.mode !== 'change' || goal.origin !== origin || !goal.id || goal.id !== proof?.id ||
      proof.mode !== 'change' || proof.verified !== true || proof.resultMatchedBefore !== false || proof.samples !== 3 ||
      proof.pageId !== reply.pageId || proof.pageVersion !== reply.pageVersion || proof.url !== reply.url ||
      !goal.checks?.length || proof.checks?.length !== goal.checks.length ||
      !goal.checks.every((c,i) => proof.checks[i]?.matched === true && proof.checks[i].text === c.text)) return;
  const observed = text(proof.checks.at(-1).text);
  if (!observed || !unique(shape.records.filter(i => !i.textContinuation &&
      (!i.textRange || !i.textRange.start && i.textRange.end === i.textRange.total) &&
      text(i.text ?? i.name) === observed))) return;
  if (action.type === 'click' && hit(shape.controls.get('pagination'))) return 'pagination';
  if (action.type === (target.role === 'combobox' ? 'select' : 'fill') && hit(shape.controls.get('filter'))) return 'filter';
  if (action.type === 'scroll' && actual.result?.moved === true && hit(shape.controls.get('scroll-grid'))) return 'scroll-grid';
}

export function createStructuralLessons(store, now = Date.now, { siteSkillScene, siteName }) {
  let rows = [], writes = Promise.resolve();
  const fresh = r => Number.isSafeInteger(r?.at) && r.at <= now() && r.at > now() - lifetime;
  function inspect(reply, profileId, options) {
    const result = reply?.result, view = result?.observation || result;
    if (!profileId || !view || reply.status !== 'confirmed' || reply.needsDecision || reply.fullReceiptRequired ||
        reply.identityStatus && (reply.identityStatus.scope !== 'profile' || reply.identityStatus.warning) ||
        reply.manualLock || reply.storageFailure || reply.unresolvedActionCount || reply.siteWarnings?.length ||
        result.progress || result.delivery || result.priorDelivery || result.newTabs?.length || result.omittedTabs ||
        result.readiness && result.readiness.state !== 'ready' || view.accessBarrier || view.loading || view.blockerPanel ||
        view.blockers?.length || view.restricted || view.diagnosticScope || view.containerRef || view.ambiguous ||
        view.partialSearch || view.probeContinuation || view.stability && view.stability.state !== 'stable' ||
        options?.within || options?.offset || view.omitted?.textCharacters ||
        !cleanInformationURL(reply.url)) return;
    const scene = siteSkillScene(reply, options);
    if (!scene || scene.items.some(i => i.sensitive || i.private || i.dataPrivate || i.role === 'dialog' ||
        i.role === 'alertdialog' || /redacted/iu.test(i.name) || /redacted/iu.test(i.value) || /redacted/iu.test(i.text))) return;
    const shape = structure(scene.items.filter(i => !i.disabled && !i.pointer && !i.readonly));
    if (!shape) return;
    let host;
    try { host = siteName(scene.url.hostname, 'public'); } catch { return; }
    return {owner:digest('owner',profileId), site:digest('site',host), origin:scene.url.origin, shape};
  }
  return {
    async load(snapshot = store.read()) {
      const state = await snapshot;
      if (state.schemaVersion !== 1 || !Array.isArray(state.rules) || !Array.isArray(state.structures)) return;
      rows = state.structures.slice(-limit).filter(r => fresh(r) && [r.owner,r.site,r.evidence].every(validHash) &&
        ['grid','table','list'].includes(r.kind) && methods.has(r.pattern))
        .map(({owner, site, kind, pattern, evidence, at}) => ({owner, site, kind, pattern, evidence, at}));
    },
    record(context, command) {
      if (command.autoLearn !== true || !['read','click','fill','select','scroll'].includes(command.envelope?.payload?.actions?.[0]?.type)) return;
      const source = inspect(command.reply, context.profileId, command.envelope.payload.observation);
      if (!source) return;
      const {owner,site,shape:{kind}} = source;
      const pattern = technique(context, command, source);
      if (!pattern) return;
      const evidence = digest(command.operationId,command.commandId);
      if (rows.some(r => fresh(r) && (r.evidence === evidence ||
          r.owner === owner && r.site === site && r.kind === kind && r.pattern === pattern))) return;
      const snapshot = rows = [...rows.filter(fresh).slice(1-limit), {owner,site,kind,pattern,evidence,at:now()}];
      writes = store.update(state => {
        if (state.schemaVersion !== 1 || !Array.isArray(state.rules)) throw Error('Invalid Site Skill store');
        state.structures = snapshot;
      }).catch(() => { if (rows === snapshot) rows = []; });
    },
    flush: () => writes,
    apply(reply, profileId, compact, options) {
      if (!rows.length) return;
      const current = inspect(reply, profileId, options);
      if (!current) return;
      const patterns = new Set(rows.filter(r => fresh(r) && r.owner === current.owner && r.site !== current.site &&
        r.kind === current.shape.kind && current.shape.supports(r.pattern)).map(r => r.pattern));
      if (!patterns.size) return;
      const hints = [...patterns].slice(-2).map(pattern => ({
        pattern, technique:methods.get(pattern), requiresVerification:true, verified:false
      }));
      if (compact && JSON.stringify({...reply,siteTechniques:hints}).length > 4000) return;
      reply.siteTechniques = hints;
    }
  };
}
