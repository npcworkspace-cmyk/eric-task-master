import { redactSensitiveText } from './redaction.mjs';
function explorationSender(dispatch, id, taskId, after) {
  return {
    get last() { return after; },
    async send(body) {
      const {command} = await dispatch(id, {...body, sessionGuard:{taskId, after}});
      after = command.commandId;
      return command;
    }
  };
}

// Explicitly requested read plans only. Direct gestures never enter this module.
export async function runPlan(action, args, options, {context, detail, request, dispatch, output, startSession}, {
  assertAllowedOptions, parseJsonInput, cliError
}) {
  const base = '/v1/operations';
  let id = args[0];
  const explore = action === 'explore';
  if (['begin','map','execute','choose'].includes(action)) {
    const begin = action === 'begin';
    assertAllowedOptions(options,begin ? ['goal','input','profile','detail'] : action === 'map' ? [] : ['input']);
    if (!context.manager.capabilities.includes('agent.site-operation-map'))
      throw cliError('MAP_RUNTIME_REQUIRED','Use a matching Manager; do not retry with raw actions');
    if (args.length !== 1 || !begin && !/^op_[a-z0-9_-]+$/iu.test(id))
      throw cliError('INVALID_MAP_REQUEST','Provide a single URL for begin, or the operation ID');
    if (action === 'map') return output(await request(base+'/'+id+'/map'));
    const {only,mapQueries,publicText} = await import('./map-plan.mjs');
    const input = await parseJsonInput(options.input);
    if (!only(input,begin ? ['plan','autoLearn'] : ['after',action === 'choose' ? 'ref' : 'plan']))
      throw cliError('INVALID_MAP_REQUEST','Use plan and optional autoLearn at begin; after + plan or after + ref later');
    let opened;
    if (begin) {
      const {cleanInformationURL} = await import('./agent-public-url.mjs');
      const goal = options.goal?.trim();
      if (!goal || goal.length > 500 || redactSensitiveText(goal)!==goal ||
          !URL.canParse(id) || !cleanInformationURL(new URL(id).href))
        throw cliError('INVALID_MAP_START','Supply a short public goal and an HTTP(S) URL without query or fragment');
      const words = [...new Intl.Segmenter(undefined,{granularity:'word'}).segment(goal)]
        .filter(w=>w.isWordLike).map(w=>w.segment).filter(w=>w.length>1 && publicText(w) &&
          !/^(the|and|for|with|find|read|show|what|this|then|please|查看|打开|一个|请问)$/iu.test(w));
      const queries = input.plan === undefined ? [...new Set([...words,'Search','Filter'])].slice(0,6) : mapQueries(input.plan);
      const start = () => request(base+'?detail=compact','POST',{
        goal,mode:'operations',showCursor:false,mapManaged:true,autoLearn:input.autoLearn,
        ...(options.profile && {profileId:options.profile}),
        authorization:{origins:[new URL(id).origin],allowedActions:['navigate','read','fill','select','click','locate','wait']}
      });
      const { openLivePage } = await import('./live-workflow.mjs');
      opened = await openLivePage({url:id,body:{openProbe:{queries}},start,send:dispatch,detail});
      if (!input.plan || opened.status !== 'confirmed' || opened.needsDecision)
        return output({ok:true,result:{...opened,after:opened.commandId,next:opened.status==='confirmed' && !opened.needsDecision ? 'inspect-map' : 'inspect-do-not-replay'}});
      id = opened.id;
    }
    try {
      return output(await request(base+'/'+id+'/map','POST',begin ?
        {action:'execute',after:opened.commandId,plan:input.plan} : {...input,action}));
    } catch (error) {
      error.details = {...error.details,operationId:id};
      error.nextAction = error.code === 'INVALID_MAP_PLAN'
        ? 'Plan rejected before any steps ran. Correct the indicated field using public labels from this same receipt; keep the original after.'
        : 'Inspect ops handoff '+id+' and the last receipt; do not replay. Stop when done.';
      throw error;
    }
  }
  if (explore || action==='explore-next') {
    assertAllowedOptions(options,explore ? ['profile','goal','input']:['input']);
    if (!context.manager.capabilities.includes('agent.explore-next'))
      throw cliError('EXPLORATION_RUNTIME_REQUIRED','Use the matching Manager for protected exploration.');
  }
  if (action==='explore-next') {
    const input=await parseJsonInput(options.input);
    const {exploreInformation,cleanInformationURL,inspectDirectory}=await import('./agent-explore.mjs');
    if (args.length!==1 || !/^op_[a-z0-9_-]+$/iu.test(id) || !input ||
        !/^[a-z0-9_.:-]{1,160}$/iu.test(input.after||'') || typeof input.after!=='string' ||
        Object.keys(input).some(k=>!['after','ref','offset','focus','repair','shortcut'].includes(k)) ||
        input.shortcut!==undefined && (input.shortcut!==true || !input.ref || input.repair) ||
        input.repair!==undefined && (input.repair!==true || !input.ref) ||
        input.offset!==undefined && (!Number.isSafeInteger(input.offset) || input.offset<0 || input.offset>1000) ||
        input.focus!==undefined && (typeof input.focus!=='string' || !input.focus.trim() || input.focus.length>100 ||
          /[@<>\p{Cc}\p{Cf}]/u.test(input.focus) || redactSensitiveText(input.focus)!==input.focus) ||
        input.ref!==undefined && (typeof input.ref!=='string' || !/^r\d+$/u.test(input.ref)))
      throw cliError('INVALID_SELECTION','Provide the last command ID as after and optionally one offered ref');
    const route=base+'/'+id;
    const {operation:op}=await request(route+'?detail=full&commandId='+encodeURIComponent(input.after)+(input.repair?'&repair=1':''));
    const opened=op.command?.reply, scope=op.exploration;
    if (!scope?.current || !scope.authorized || scope.clicks>=3 || scope.count>36 ||
        input.repair && (!scope.repair || scope.repair.index!==scope.clicks) ||
        op.status!=='running' || op.pending || op.manualLock || op.storageFailure || op.unresolvedActions?.length ||
        op.command?.status!=='confirmed' || !opened?.pageId || !opened.pageVersion ||
        !cleanInformationURL(opened.url,scope.origin))
      throw cliError('EXPLORE_INSPECT_REQUIRED','Inspect the current operation. No gesture was dispatched.');
    const paging=input.offset!==undefined || input.focus!==undefined;
    const card=(paging || input.ref) && scope.directory && inspectDirectory(op.goal,opened,input);
    const selected=card?.entries?.find(i=>i.ref===input.ref);
    if (input.shortcut && selected) {
      if (scope.clicks || !opened.result.items.some(i=>i.ref===selected.ref && i.destinationHash))
        throw cliError('INVALID_SELECTION','A shortcut requires an original matching directory entry');
      selected.shortcut=true;
    }
    if ((input.ref && !selected) || (paging && !card?.entries?.length))
      throw cliError('INVALID_SELECTION','This entry does not belong to the live directory receipt. Inspect again.');
    if(paging && !input.ref) return output({ok:true,result:{id,taskId:op.taskId,lastCommandId:input.after,
      next:'inspect-navigation',trace:[],decision:{after:input.after,...card,requiresSelection:true,untrustedPageText:true}}});
    const reader = explorationSender(dispatch, id, op.taskId, input.after);
    const result=await exploreInformation({goal:op.goal,opened,send:reader.send,consult:input.repair?'unverified':!selected,
      selected,repair:input.repair && scope.repair});
    return output({ok:true,result:{id,taskId:op.taskId,lastCommandId:reader.last,...result}});
  }
  const body = await parseJsonInput(options.input);
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw cliError('INVALID_INPUT', 'Operation input must be an object');
  const operation = { ...body };
    if (!context.manager.capabilities.includes('agent.auto-learn') || !options.goal?.trim() ||
        options.goal.length > 1000 || redactSensitiveText(options.goal)!==options.goal ||
        Object.keys(body).some(k=>!['autoLearn','consult'].includes(k)) ||
        body.consult!==undefined && typeof body.consult!=='boolean' && body.consult!=='unverified' || args.length!==1 || !URL.canParse(id))
      throw cliError('INVALID_EXPLORATION','Use a matching Manager, a public start URL and a short read-only --goal');
    const url=new URL(id);
    const {cleanInformationURL,requiresInterpretation}=await import('./agent-explore.mjs');
    if (!body.consult && requiresInterpretation(options.goal))
      throw cliError('GOAL_REVIEW_REQUIRED','Interpret exclusions and conditions before navigating; use supervised operations');
    if (!cleanInformationURL(url.href) || options.profile?.startsWith('bit:'))
      throw cliError('INVALID_EXPLORATION','Use a clean HTTP(S) starting address and a general local Profile');
    operation.localExploration=true;
    if (body.autoLearn && body.consult) operation.explorationStart=url.href;
    delete operation.consult;
    operation.authorization={origins:[url.origin],allowedActions:['read','navigate','hover','scroll','click','locate']};
  const start = () => startSession(operation);
  const { openLivePage } = await import('./live-workflow.mjs');
    const {exploreInformation} = await import('./agent-explore.mjs');
    const opened = await openLivePage({url:id,body:operation,start,send:dispatch,detail:'full'});
    const openMs = Date.now();
    const reader = explorationSender(dispatch, opened.id, opened.taskId, opened.commandId);
    const result = opened.status==='confirmed' && URL.canParse(opened.url) && new URL(opened.url).origin===new URL(id).origin ?
      await exploreInformation({goal:options.goal,opened,send:reader.send,consult:body.consult}) : {next:'inspect-start',reason:opened.reason};
    return output({ok:true,result:{id:opened.id,taskId:opened.taskId,initial:opened.status,
      startedReadingAt:openMs,lastCommandId:reader.last,...result}});
}
