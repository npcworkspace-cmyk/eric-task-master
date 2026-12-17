import { createHash } from 'node:crypto';
import { opsError } from '../lib/operations-contracts.mjs';
import { sameDocument } from '../lib/operations-actions.mjs';
import { hashSiteSkillName, siteSkillReadTemplate, siteSkillRoute } from '../lib/agent-site-skills.mjs';
import { createApproachTracker, contiguousApproaches } from '../lib/agent-approach.mjs';
import { inferReadPath } from '../lib/agent-review-path.mjs';

// This boundary only reads committed evidence. It cannot dispatch or grant authority.
export function createSiteEvidence(store, find, unresolved) {
  async function siteSkillContext(id, commandId, { currentCommandId, routeCommandIds, auto = false, review = false } = {}) {
    if (routeCommandIds !== undefined && (!commandId || !Array.isArray(routeCommandIds) || routeCommandIds.length < 2 ||
        routeCommandIds.length > 6 || routeCommandIds.some(key => typeof key !== 'string' || !key || key.length > 160) ||
        new Set([...routeCommandIds, commandId]).size !== routeCommandIds.length + 1)) {
      throw opsError('INVALID_SITE_ROUTE', 'Provide one starting scene and 1–5 ordered browse click command IDs');
    }
    // Project intent and lineage only; avoid cloning the growing operation
    // history for every hint. Never rebind a receipt after another command.
    const { context, record, route, audit } = await store.project((data) => {
      const operation = find(data, id);
      if (currentCommandId && (operation.currentStep !== currentCommandId || operation.pending ||
          operation.status !== 'running' || operation.manualLock || operation.verificationLock)) return {};
      let route;
      if (routeCommandIds) {
        const commands = data.commands.filter(c => c.operationId === id);
        const first = commands.findIndex(c => c.commandId === routeCommandIds[0]);
        const last = commands.findIndex(c => c.commandId === commandId);
        if (store.hasArchivedHistory(id) || first < 0 || last <= first || operation.authorization.scope !== 'profile' || operation.siteSkillScope === 'public' ||
            operation.manualLock || operation.verificationLock || operation.storageFailure ||
            data.actions.some(item => item.operationId === id && unresolved(item))) {
          throw opsError('INVALID_SITE_ROUTE', 'Use an uninterrupted private browsing task with a final read');
        }
        route = [];
        // Permit passive discovery between steps, but never skip a failed
        // command, write, tab switch, or a different navigation.
        for (const c of commands.slice(first, last)) {
          if (c.status !== 'confirmed' || c.collection || c.envelope.authorizationVersion !== commands[last].envelope.authorizationVersion) {
            throw opsError('INVALID_SITE_ROUTE', 'An intervening command interrupted this route');
          }
          if (c.commandId === routeCommandIds[route.length]) {
            const receipt = route.length ? data.actions.find(a => a.operationId === id && a.commandId === c.commandId) : undefined;
            route.push({ command: c, receipt });
          } else if (!['observe', 'find', 'probe'].includes(c.envelope.kind)) {
            throw opsError('INVALID_SITE_ROUTE', 'Missing or reordered route step');
          }
        }
        if (route.length !== routeCommandIds.length) throw opsError('INVALID_SITE_ROUTE', 'Route step unavailable in this operation');
      }
      let audit;
      if (review) {
        const commands=data.commands.filter(c=>c.operationId===id);
        const last=commands.findIndex(c=>c.commandId===commandId);
        let first=last-1;
        // Only consider a single provisional read directly between two
        // article extracts. The tracker revalidates both payloads and proofs.
        const bridge=commands[first-1];
        const recheckedRead=commands[first]?.envelope.kind==='extract' &&
          bridge?.envelope.kind==='batch' && bridge.envelope.payload.actions?.[0]?.type==='read' &&
          commands[first-2]?.envelope.kind==='extract' ? bridge.commandId : undefined;
        if (recheckedRead) first-=2;
        while (first>=0 && commands[first].envelope.kind==='extract' && last-first<=4) first--;
        const click=commands[first], action=click?.envelope.payload.actions?.[0];
        const receipt=data.actions.find(a=>a.operationId===id && a.commandId===click?.commandId && a.actionId===action?.actionId);
        const segment=commands.slice(first-1,last+1);
        if (first<1 || first>=last-1 || first<last-5 || commands[first-1].envelope.kind!=='find' ||
            action?.type!=='click' || !receipt?.localReceipt || receipt.status!=='confirmed' || receipt.effect!==false ||
            receipt.pageId!==click.envelope.pageId || receipt.pageVersion!==click.envelope.pageVersion ||
            receipt.accountId!==operation.authorization.accountId || receipt.kind!=='click' ||
            !['running','stopped'].includes(operation.status) || operation.manualLock || operation.verificationLock ||
            !operation.autoLearn || !operation.goal?.trim() || operation.pending ||
            segment.some(c=>!c.autoLearn || c.learningTask!==operation.taskId || c.collection || !c.delivered || c.status!=='confirmed' ||
              c.envelope.authorizationVersion!==operation.authorization.version) ||
            data.actions.some(a=>a.operationId===id && unresolved(a))) {
          throw opsError('SITE_REVIEW_NOT_BOUND','Review requires an original learned entrance and a verified title read',409);
        }
        audit={segment,receipt,recheckedRead};
      }
      return {
        context: { taskId: operation.taskId, profileId: operation.browserSelection.profileId, scope: operation.siteSkillScope || 'private',
          ...(auto && operation.autoLearn === true && operation.siteSkillScope === 'private' && operation.authorization.scope === 'profile' &&
            !operation.identity && !operation.storageFailure && !data.storageFailure &&
            { autoLearn:true, goal: operation.goal, version:operation.authorization.version }) },
        route, audit,
        record: commandId ? store.findCommand(data, id, commandId, { hotOnly:true }) : null
      };
    });
    if (!commandId) return context;
    const actions = record?.envelope?.payload?.actions;
    if (record?.envelope?.kind !== 'batch' || actions?.length !== 1) {
      throw opsError('SITE_SKILL_READ_RECEIPT_REQUIRED', 'Provide an original single-action semantic read command');
    }
    const action = actions[0];
    const target = action.target;
    if (action.type !== 'read' || !target?.role || typeof target.name !== 'string' || !target.name.trim() || target.name.includes('[REDACTED]') || target.ref || target.selector ||
        target.frame || target.frameId || target.frameUrl || target.text || action.transport || action.interaction || action.expected || actions[0].pageId) {
      throw opsError('SITE_SKILL_READ_RECEIPT_REQUIRED', 'Only exact semantic role and name reads can teach a Site Skill');
    }
    const hydrated = await store.hydrateCommand(record);
    const reply = hydrated.reply;
    const read = reply?.result?.actions?.find((item) => item.actionId === action.actionId);
    const proof = reply?.readProof;
    const success = record.status === 'confirmed' && reply?.status === 'confirmed' && proof?.outcome === 'verified' &&
      typeof read?.text === 'string' && read.text.trim().length > 0 && !read.text.includes('[REDACTED]');
    const notFound = record.status === 'stopped' && reply?.status === 'stopped' && proof?.outcome === 'failed' &&
      proof.reason === reply.reason && ['TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET'].includes(reply.reason);
    if ((!success && !notFound) || proof.actionId !== action.actionId ||
        typeof proof.pageId !== 'string' || !proof.pageId || typeof proof.pageVersion !== 'string' || !proof.pageVersion ||
        (record.envelope.pageId && proof.pageId !== record.envelope.pageId) ||
        (record.envelope.pageVersion && !sameDocument(proof.pageVersion, record.envelope.pageVersion))) {
      throw opsError('SITE_SKILL_READ_RECEIPT_REQUIRED', 'Read receipt is incomplete, stale, or not an eligible page result');
    }
    let siteUrl;
    try { siteUrl = new URL(proof.origin); } catch { /* Not an authorized HTTP origin. */ }
    if (!siteUrl || siteUrl.origin !== proof.origin || !['http:', 'https:'].includes(siteUrl.protocol)) {
      throw opsError('SITE_SKILL_READ_RECEIPT_REQUIRED', 'Read was not on an HTTP site');
    }
    // Command IDs are scoped to an operation; two independent tasks may use the
    // same command ID without representing the same receipt.
    const receiptId = createHash('sha256').update(JSON.stringify([record.operationId, record.commandId])).digest('hex');
    let steps;
    if (route) {
      const history = await store.hydrateCommands(route.map(item => item.command));
      steps = siteSkillRoute(history.map((command, i) => ({ command, receipt: route[i].receipt })), hydrated, target, read?.text);
    }
    const templateHash = !steps && success && context.scope === 'private' &&
      siteSkillReadTemplate(reply, record.envelope.payload.observation, target, read.text);
    const evidence = { taskId:context.taskId, profileId:context.profileId, scope:context.scope,
      site: siteUrl.hostname, receiptId, outcome: success ? 'verified' : 'failed',
      ...(templateHash ? { templateHash } : {}),
      recipe: { operation: 'read-text', locator: { role: target.role, nameHash: hashSiteSkillName(target.name) }, ...(steps && { steps }) } };
    if (!auto) return evidence;
    const safeRead = context.autoLearn && record.delivered && !record.collection &&
      record.envelope.authorizationVersion === context.version && !reply.identityStatus?.warning && (notFound || !reply.needsDecision) &&
      proof.pageId === reply.pageId && new URL(reply.url || reply.observation?.url).origin === proof.origin &&
      Object.keys(target).length === 2 && !/[\p{Cc}\p{Cf}@…]/u.test(target.name) && target.name.length <= 160 &&
      (!success || hashSiteSkillName(read.text) === evidence.recipe.locator.nameHash);
    const eligible = safeRead && proof.pageVersion === reply.pageVersion;
    if (review) {
      const tracker=createApproachTracker();
      const history=await store.hydrateCommands(audit.segment);
      let tracked;
      for (const c of history) {
        if (c.reply?.commandId!==c.commandId || c.envelope.operationId!==id ||
            c.envelope.commandId!==c.commandId) break;
        tracked=await tracker(id,context,c,c.reply,{approaches:async()=>[]});
      }
      const after=audit.receipt.after;
      if (!eligible || !success || !tracked?.approach || audit.receipt.origin!==proof.origin ||
          tracked.recheckedRead!==audit.recheckedRead ||
          review==='chain' && (!sameDocument(after?.pageVersion,reply.pageVersion) ||
            audit.receipt.authorizationVersion!==context.version) ||
          after?.url!==reply.url || after.pageId!==reply.pageId || history[1].reply.url!==reply.url)
        throw opsError('SITE_REVIEW_NOT_BOUND','No matching private title and path evidence',409);
      // Count only Manager-reserved work, never time between CLI decisions
      // or latency / scores supplied by a page or review request.
      const durations=history.map(c=>Date.parse(c.updatedAt)-Date.parse(c.createdAt));
      const metrics=durations.every(ms=>Number.isSafeInteger(ms) && ms>=0 && ms<=60000) ?
        {elapsedMs:durations.reduce((sum,ms)=>sum+ms,0),checks:history.length-2} : undefined;
      // Only this sealed, complete directory can establish that an old
      // name disappeared. A targeted find cannot prove absence. Transient:
      // never expose or persist the list of alternative names.
      const directory=history[0], items=directory.reply.result.items;
      const sourceNames=review==='chain' && directory.envelope.payload.directory &&
        !directory.envelope.payload.query && !directory.envelope.payload.offset &&
        items.every(i=>typeof i.name==='string' && !i.nameRange && !i.nameContinuation && i.nameExact!==false) ?
        items.map(i=>hashSiteSkillName(i.name)) : undefined;
      return {evidence,url:reply.url,goal:context.goal,approach:tracked.approach,metrics,sourceNames,observedAt:Date.parse(history[1].createdAt),
        ...(tracked.recheckedRead && {recheckedRead:tracked.recheckedRead})};
    }
    // A drifting read is never an eligible receipt itself. Feed it only to
    // the short-lived entrance tracker, not the persistent learning store.
    if (safeRead && !eligible && success && target.role==='heading' &&
        sameDocument(proof.pageVersion,reply.pageVersion))
      return {evidence,driftContext:{goal:context.goal,autoLearn:true,version:context.version}};
    return { evidence, ...(eligible && { url:reply.url || reply.observation?.url, goal:context.goal }) };
  }

  async function reviewSitePath(id,path) {
    // Each single-hop audit replays the actual find/click/article/read segment
    // and checks its sealed click receipt. Audit the intervening commands too.
    const parts=await Promise.all(path.map(commandId=>siteSkillContext(id,commandId,{auto:true,review:'chain'})));
    const reject=()=>{throw opsError('SITE_REVIEW_NOT_BOUND','Expected one continuous, private same-origin reading path',409);};
    const commands=await store.project(data=>{
      const op=find(data,id);
      const history=data.commands.filter(c=>c.operationId===id);
      const end=history.findIndex(c=>c.commandId===path.at(-1));
      if (end<0 || end>=48 || !['running','stopped'].includes(op.status) || op.pending ||
          op.manualLock || op.verificationLock || op.storageFailure || data.storageFailure || !op.autoLearn ||
          parts.some(p=>p.evidence.taskId!==op.taskId || p.evidence.profileId!==op.browserSelection.profileId ||
            p.goal!==op.goal) || data.actions.some(a=>a.operationId===id && unresolved(a))) reject();
      const prefix=history.slice(0,end+1);
      if (prefix.some((c,i)=>!c.autoLearn || c.learningTask!==op.taskId || c.collection || !c.delivered ||
          c.status!=='confirmed' || c.envelope.authorizationVersion!==op.authorization.version ||
          c.envelope.operationId!==id || c.envelope.commandId!==c.commandId ||
          (c.previousStep??null)!==(prefix[i-1]?.commandId??null))) reject();
      return prefix;
    });
    if (!contiguousApproaches(await store.hydrateCommands(commands),path,parts)) reject();
    return parts;
  }

  // Read only for a potential route miss, never on the normal click path.
  async function confirmedArrival(id,command,reply) {
    return store.project(data=>{
      const op=find(data,id);
      const event=data.actions.find(a=>a.operationId===id && a.commandId===command.commandId &&
        a.actionId===command.envelope.payload.actions[0].actionId);
      return op.currentStep===command.commandId && !op.pending && op.autoLearn && op.taskId===command.learningTask &&
        op.status==='running' && !op.manualLock && !op.verificationLock && !data.storageFailure &&
        event?.localReceipt===true && event.effect===false && event.status==='confirmed' && event.kind==='click' &&
        event.authorizationVersion===op.authorization.version && event.accountId===op.authorization.accountId &&
        event.pageVersion===command.envelope.pageVersion && event.pageId===reply.pageId &&
        event.after?.url===reply.url && event.after.pageId===reply.pageId && event.after.pageVersion===reply.pageVersion;
    });
  }

  // Called only on explicit repair. Reconstruct the checkpoint from this
  // task's committed prefix; neither a path ID nor a URL comes from the CLI.
  async function repairPrefix(id,after,skills) {
    const reject=()=>{throw opsError('EXPLORE_INSPECT_REQUIRED','No continuous reviewed prefix. Inspect the current directory.',409);};
    const {commands,context}=await store.project(data=>{
      const op=find(data,id), commands=data.commands.filter(c=>c.operationId===id);
      if (!op.localExploration || !op.autoLearn || op.currentStep!==after || commands.at(-1)?.commandId!==after ||
          commands.length>36 || op.status!=='running' || op.pending || op.identity || op.manualLock || op.verificationLock ||
          data.storageFailure || op.storageFailure || op.authorization.scope!=='profile' || op.siteSkillScope!=='private' ||
          data.actions.some(a=>a.operationId===id && unresolved(a)) ||
          commands.some((c,i)=>!c.autoLearn || c.collection || !c.delivered || c.status!=='confirmed' ||
            c.learningTask!==op.taskId || c.envelope.operationId!==id || c.commandId!==c.envelope.commandId ||
            c.envelope.authorizationVersion!==op.authorization.version ||
            (c.previousStep??null)!==(commands[i-1]?.commandId??null))) reject();
      return {commands,context:{profileId:op.browserSelection.profileId,version:op.authorization.version,
        goal:op.goal,autoLearn:true}};
    });
    const last=commands.findLastIndex(c=>c.envelope.kind!=='find');
    if (last<0 || last===commands.length-1 || commands[0].commandId!=='open-page') reject();
    const path=last ? inferReadPath(commands.slice(0,last+1),commands[last].commandId) : [];
    if (!path || path.length>=3) reject();
    const parts=path.length ? await reviewSitePath(id,path) : [];
    const history=await store.hydrateCommands(commands), current=history.at(-1);
    if (!contiguousApproaches(history,path,parts) || !current.envelope.payload.directory) reject();
    const {gap} = await createApproachTracker()(id,context,current,current.reply,skills) || {};
    if (!gap || gap.index!==path.length) reject();
    for (const [index,p] of parts.entries()) {
      const choices=await skills.approaches({profileId:context.profileId,site:p.evidence.site,...p.approach});
      if (!choices.some(r=>r.chain?.id===gap.id && r.chain.index===index && r.review==='accepted' &&
          r.nameHash===p.approach.nameHash && r.destinationHash===hashSiteSkillName(p.url) &&
          r.titleHash===p.evidence.recipe.locator.nameHash)) reject();
    }
    return {...gap,prefix:path};
  }
  return { siteSkillContext, reviewSitePath, repairPrefix, confirmedArrival };
}
