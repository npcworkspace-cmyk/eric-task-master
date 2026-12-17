import path from 'node:path';
import { HttpError, readJson, sendJson, integerParam } from '../lib/http-utils.mjs';
import { createOperationsService } from './operations-service.mjs';
import { createAgentSiteSkills, matchingSiteSkillHints, siteSkillScene } from '../lib/agent-site-skills.mjs';
import { createSiteOperationMap } from '../lib/site-operation-map.mjs';
import { directState } from '../lib/direct-view.mjs';
import { MAX_COMMAND_BYTES } from '../lib/operations-actions.mjs';
import { createApproachTracker } from '../lib/agent-approach.mjs';
import { inferReadPath } from '../lib/agent-review-path.mjs';

// One lazy runtime per Manager. Authentication and state fences stay at the HTTP boundary.
export async function createAgentRuntime(options, { publicLearningProfiles, startCollectionQueue, isStopping }) {
  const { stateDir, runtimeMetrics } = options;
  const siteSkills = createAgentSiteSkills(path.join(stateDir, 'agent-site-skills.json'));
  const graph = createSiteOperationMap({siteSkills});
  let maps;
  await siteSkills.load();
  const operationsService = await createOperationsService({
    ...options, shortcutTarget:siteSkills.shortcutTarget,
    operationMap:{record:graph.record,forget:id => maps ? maps.forget(id) : graph.forget(id)},
    onBrowseReceipt(context,command) {
      siteSkills.warnings.record(context,command);
      if (command.autoLearn && context.goal) siteSkills.techniques.record(context,command);
    }
  });
  function agentOperationBody(body) {
    if (body?.schedule != null || body?.hostAdapter != null) {
      throw new HttpError(400, 'AGENT_SESSION_ONLY', 'Agent mode does not schedule unattended jobs or start external hosts');
    }
    if (body?.siteSkillScope === 'public' && !publicLearningProfiles.has(body.profileId || body.profile || body.browserSelection?.profileId)) {
      throw new HttpError(403, 'PUBLIC_LEARNING_PROFILE_REQUIRED', 'Public learning requires a declared clean test Profile. Use private scope for ordinary accounts.');
    }
    return body;
  }
  const trackApproach = createApproachTracker();
  async function siteSkillHints(id, reply, options, detail, payload, command) {
    const scene = siteSkillScene(reply, options);
    const warnings = siteSkills.warnings.mayMatch(reply.url);
    if (!scene && !warnings && !command.autoLearn) return;
    const context = await operationsService.siteSkillContext(id, undefined, { currentCommandId: reply.commandId, auto:true });
    if (!context) return;
    if (warnings && context.scope === 'private' && (!reply.identityStatus || reply.identityStatus.scope === 'profile')) {
      siteSkills.warnings.apply(reply, context.profileId, detail === 'compact',context.goal,options);
    }
    const tracked = context.autoLearn && await trackApproach(id,context,command,reply,siteSkills).catch(()=>null);
    if (tracked?.miss && await operationsService.confirmedArrival(id,command,reply))
      await siteSkills.miss(context,tracked.miss);
    const autoHints = context.autoLearn ? await siteSkills.hints({profileId:context.profileId,reply,options}).catch(()=>[]) : [];
    if (tracked?.hint) autoHints.unshift(tracked.hint);
    const rules = scene ? await siteSkills.list({ site: scene.url.hostname, profileId: context.profileId, includeTemplates: context.scope === 'private' }) : [];
    // Compact observations omit the native heading tag. Only for an explicit
    // route goal, re-use the committed full reply (never re-dispatch a click).
    let original = reply;
    const proof = reply.result?.outcome;
    if (detail === 'compact' && payload?.browse && payload.actions?.length === 1 && payload.actions[0].type === 'click' &&
        proof?.verified === true && proof.mode === 'change' && proof.id === payload.outcome?.id &&
        rules.some(rule => rule.scope === 'private' && rule.status === 'active' && rule.recipe.steps && rule.ruleId === proof.id)) {
      original = await operationsService.waitCommand(id, reply.commandId, 0);
    }
    const hints = scene ? matchingSiteSkillHints(rules, scene.items, scene.url.origin,
      context.scope === 'private' ? scene.url : undefined, { payload, reply, original })
      .filter(hint => !reply.siteWarnings?.some(w => w.ref === hint.currentTarget?.ref)) : [];
    for (const hint of autoHints) if (!hints.some(h=>h.currentTarget?.ref===hint.currentTarget.ref)) hints.push(hint);
    if (tracked?.avoid?.length) {
      const denied=new Set(tracked.avoid.map(h=>h.currentTarget.ref));
      hints.splice(0,hints.length,...tracked.avoid,...hints.filter(h=>!denied.has(h.currentTarget?.ref)));
    }
    // Optional advice must not displace actual evidence from compact receipts.
    if (hints.length && detail === 'compact') {
      const budget = 4000 - JSON.stringify(reply).length - ',"siteSkills":'.length;
      while (hints.length && JSON.stringify(hints).length > budget) hints.pop();
    }
    if (hints.length) reply.siteSkills = hints;
    if (tracked?.gap && detail==='full') reply.pathGap=tracked.gap;
    if (tracked?.shortcut && detail==='full') reply.shortcut=tracked.shortcut;
    if (context.autoLearn) siteSkills.techniques.apply(reply,context.profileId,detail==='compact',options);
  }
  return { operationsService, flush: siteSkills.flush, handle };

  async function handle(request, response, url, operationMatch) {
    const { pathname } = url;
    if (pathname === '/v1/agent/performance' && request.method === 'GET') {
      sendJson(response, 200, { ok:true, result:await operationsService.performanceSnapshot() });
      return;
    }
    if (pathname === '/v1/agent/handoff' && request.method === 'GET') {
      sendJson(response, 200, { ok: true, result: await operationsService.handoff(url.searchParams.get('id')) });
      return;
    }
    if (pathname === '/v1/operations' && request.method === 'GET') {
      sendJson(response, 200, { ok: true, operations: await operationsService.list({ detail: operationsService.replyDetail(url.searchParams.get('detail')) }) });
      return;
    }
    const collectionMatch = /^\/v1\/agent\/collection-queues(?:\/([A-Za-z0-9_-]{1,64})(?:\/(cancel))?)?$/u.exec(pathname);
    if (collectionMatch) {
      if (isStopping()) throw new HttpError(503, 'MANAGER_STOPPING', 'The Manager is stopping');
      const [, id, cancel] = collectionMatch;
      const collections = await startCollectionQueue();
      if (!id && request.method === 'GET') { sendJson(response, 200, { ok: true, queues: await collections.list() }); return; }
      if (!id && request.method === 'POST') { sendJson(response, 201, { ok: true, result: await collections.create(await readJson(request, { maxBytes: 128 * 1024 })) }); return; }
      if (id && !cancel && request.method === 'GET') { sendJson(response, 200, { ok: true, result: await collections.get(id) }); return; }
      if (id && cancel && request.method === 'POST') { sendJson(response, 200, { ok: true, result: await collections.cancel(id) }); return; }
    }
    if (pathname === '/v1/operations' && request.method === 'POST') {
      const body = agentOperationBody(await readJson(request));
      const disconnect = body?.profilePool !== undefined ? new AbortController() : null;
      const abort = () => disconnect.abort();
      if (disconnect) {
        response.once('close', abort);
        if (response.destroyed) abort();
      }
      try {
        sendJson(response, 201, { ok: true, operation: await operationsService.start(body, {
          detail: operationsService.replyDetail(url.searchParams.get('detail')), signal: disconnect?.signal
        }) });
      } finally { if (disconnect) response.off('close', abort); }
      return;
    }
    if (operationMatch) {
      const id = decodeURIComponent(operationMatch[1]);
      const section = operationMatch[2];
      const detail = operationsService.replyDetail(url.searchParams.get('detail'));
      if (section === 'map' && request.method === 'GET') {
        const result = graph.inspect(id);
        if (!result) throw new HttpError(404,'MAP_UNAVAILABLE','No current session map; inspect the original receipt');
        sendJson(response,200,{ok:true,result:{id,...result}});
        return;
      }
      if (section === 'map' && request.method === 'POST') {
        const disconnect = new AbortController();
        response.once('close',()=>disconnect.abort());
        const body = await readJson(request,{maxBytes:32*1024});
        const { createMapService } = await import('./map-service.mjs');
        maps ??= createMapService(graph);
        const result = await maps.execute(operationsService,id,body,disconnect.signal);
        sendJson(response,200,{ok:true,result});
        return;
      }
      if (!section && request.method === 'GET') {
        const operation=await operationsService.get(id, { detail, commandId: url.searchParams.get('commandId') });
        if (operation.exploration?.current && operation.exploration.directory && operation.exploration.authorized &&
            url.searchParams.get('repair')==='1') {
          operation.exploration.repair=await operationsService.repairPrefix(id,operation.command.commandId,siteSkills);
        }
        sendJson(response, 200, { ok: true, operation });
        return;
      }
      if ((section === 'commands' || section === 'stream-commands') && request.method === 'POST') {
        const body = await readJson(request, { maxBytes: MAX_COMMAND_BYTES });
        const waitMs = integerParam(url.searchParams.get('waitMs'), 0, { maximum: 30000 });
        try {
          const started = performance.now();
          const command = await operationsService.command(id, body);
          runtimeMetrics.record('admission', performance.now()-started);
          const reply = await operationsService.commandReply(id, command, { waitMs, detail });
          // A clean compact receipt omits the default running state.
          const failedRead = reply.status === 'stopped' && ['TARGET_NOT_FOUND','AMBIGUOUS_TARGET'].includes(reply.reason);
          if ((reply.status === 'confirmed' && !reply.needsDecision || failedRead) && (reply.operationStatus ?? 'running') === 'running' && !body.payload?.pageIds &&
              !reply.manualLock && !reply.unresolvedActionCount && !reply.storageFailure && !reply.identityStatus?.warning) {
            try {
              const actions = command.envelope?.payload?.actions;
              const action = command.envelope?.kind === 'batch' && actions?.length === 1 ? actions[0] : null;
              if (!failedRead && command.status === 'pending' && !reply.pending && (['observe', 'select-tab', 'find', 'probe', 'plan','extract'].includes(command.envelope.kind) ||
                  action?.effect === false && ['navigate', 'new-tab', 'click', 'back', 'forward', 'reload'].includes(action.type))) {
                const payload = command.envelope.payload;
                await siteSkillHints(id, reply, ['observe','probe','find'].includes(command.envelope.kind) ? payload : payload?.observation, detail, payload, command);
              } else if (action?.type === 'read' && action.target?.role && action.target?.name && command.status === 'pending') {
                const { evidence, url, goal, driftContext } = await operationsService.siteSkillContext(id, reply.commandId,
                  {currentCommandId:reply.commandId, auto:true});
                if (driftContext) await trackApproach(id,driftContext,command,reply,siteSkills);
                if (!failedRead && evidence.scope === 'private') await siteSkills.learn(evidence, { verifyOnly: true }).catch(()=>{});
                if (url) {
                  const ctx = {goal,autoLearn:true,version:command.envelope.authorizationVersion};
                  const tracked = await trackApproach(id,ctx,command,reply,siteSkills);
                  const change = await siteSkills.evolve(evidence,{url,approach:tracked?.approach});
                  if (change.ruleId && (detail !== 'compact' || JSON.stringify(reply).length < 3790))
                    reply.learning = { ...change, ...(tracked?.approach && change.bound && {entrance:true,
                      ...(tracked.recheckedRead && {rechecked:true})}) };
                }
              }
            } catch { /* Optional hints never invalidate a committed browser receipt. */ }
          }
          if (waitMs && command.status === 'pending' && reply.status !== 'pending') {
            // Only the compact direct client drops ready maps. Recording is independent of this view.
            const omitMap = detail === 'compact' && url.searchParams.get('view') === 'direct' && directState(reply) === 'ready';
            const map = omitMap ? undefined : graph.current(id);
            if (map && map.commandId === reply.commandId) {
              const room = detail === 'compact' ? 3993 - JSON.stringify(reply).length : Infinity;
              const short = {commandId:map.commandId,state:map.state,next:map.next};
              if (JSON.stringify(map).length <= room) reply.map = map;
              else if (JSON.stringify(short).length <= room) reply.map = short;
            }
            runtimeMetrics.record('response', performance.now()-started);
          }
          sendJson(response, waitMs ? 200 : 202, { ok: true, command: reply });
        } catch (error) {
          if (!error.operationReceipt) throw error;
          sendJson(response, 200, { ok: true, command: error.operationReceipt });
        }
        return;
      }
      if (section === 'actions' && request.method === 'POST') {
        sendJson(response, 200, { ok: true, result: await operationsService.action(id, agentOperationBody(await readJson(request)), { detail }) });
        return;
      }
      if (section === 'events' && request.method === 'GET') {
        const after = integerParam(url.searchParams.get('after'), 0);
        const waitMs = integerParam(url.searchParams.get('waitMs'), 0, { maximum: 30000 });
        sendJson(response, 200, { ok: true, ...(await operationsService.events(id, { after, waitMs, detail })) });
        return;
      }
    }
    const siteSkillMatch = /^\/v1\/agent\/site-skills\/(list|learn|propose|replay|promote|rollback|review)$/u.exec(pathname);
    if (siteSkillMatch && request.method === 'POST') {
      const body = await readJson(request, { maxBytes: 4096 });
      if (typeof body.operationId !== 'string' || !body.operationId) throw new HttpError(400, 'OPERATION_REQUIRED', 'A valid operation ID is required');
      const action = siteSkillMatch[1];
      if (action==='review') {
        if (typeof body.commandId!=='string' || !body.commandId.trim() ||
            !['accepted','rejected'].includes(body.verdict) ||
            Object.keys(body).some(k=>!['operationId','commandId','verdict','path'].includes(k)))
          throw new HttpError(400,'INVALID_SITE_REVIEW','Supply only operationId, commandId and an accepted or rejected verdict.');
        if (body.path!==undefined) {
          const infer=body.path==='auto' && body.verdict==='accepted';
          const path=infer ? await operationsService.store.project(data=>inferReadPath(
            data.commands.filter(c=>c.operationId===body.operationId),body.commandId)) : body.path;
          if(infer && path?.length===1) {
            const [part]=await operationsService.reviewSitePath(body.operationId,path);
            const result=await siteSkills.review(part.evidence,{...part,verdict:'accepted'});
            sendJson(response,200,{ok:true,...result,path});
            return;
          }
          if (body.verdict!=='accepted' || !Array.isArray(path) || ![2,3].includes(path.length) ||
              path.at(-1)!==body.commandId || new Set(path).size!==path.length ||
              path.some(id=>typeof id!=='string' || !id.trim() || id.length>160))
            throw new HttpError(400,'INVALID_SITE_REVIEW','Accept two or three distinct ordered title reads ending with commandId.');
          const parts=await operationsService.reviewSitePath(body.operationId,path);
          sendJson(response,200,{ok:true,...await siteSkills.reviewChain(parts),...(infer && {path})});
          return;
        }
        const {evidence,url,goal,approach,metrics,observedAt}=await operationsService.siteSkillContext(body.operationId,body.commandId,
          {auto:true,review:true});
        const result=await siteSkills.review(evidence,{url,goal,approach,metrics,observedAt,verdict:body.verdict});
        sendJson(response,200,{ok:true,...result});
        return;
      }
      const requiresReceipt = ['learn', 'propose', 'replay'].includes(action);
      if (requiresReceipt && typeof body.commandId !== 'string') throw new HttpError(400, 'COMMAND_REQUIRED', 'The original read command ID is required');
      if (body.routeCommandIds !== undefined && action !== 'learn') throw new HttpError(400, 'INVALID_SITE_ROUTE', 'Only private learn accepts routeCommandIds');
      const proof = await operationsService.siteSkillContext(body.operationId, requiresReceipt ? body.commandId : null, { routeCommandIds: body.routeCommandIds });
      let result;
      if (action === 'list') {
        result = { rules: await siteSkills.list({ site: body.site, profileId: proof.profileId, includeCandidates: body.includeCandidates === true,
          includeLearned: proof.scope === 'private' && body.includeLearned === true }) };
      } else if (action === 'learn') {
        result = await siteSkills.learn(proof);
      } else if (action === 'propose') {
        result = { rule: await siteSkills.propose({ site: proof.site, scope: proof.scope, recipe: proof.recipe, evidence: proof, replacesRuleId: body.replacesRuleId }) };
      } else if (action === 'replay') {
        result = await siteSkills.replay({ ruleId: body.ruleId, evidence: proof });
        if (body.promoteOnVerified === true && proof.outcome === 'verified' && result.rule.status === 'candidate') {
          result.rule = await siteSkills.promote({ ruleId: body.ruleId, profileId: proof.profileId, scope: proof.scope });
        }
      } else if (action === 'rollback') {
        result = await siteSkills.rollback({ ruleId: body.ruleId, profileId: proof.profileId, scope: proof.scope });
      } else {
        result = { rule: await siteSkills.promote({ ruleId: body.ruleId, profileId: proof.profileId, scope: proof.scope }) };
      }
      sendJson(response, 200, { ok: true, ...result });
      return;
    }
    throw new HttpError(404, 'NOT_FOUND', 'Endpoint was not found');
  }
}
