import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from './redaction.mjs';
import { canStream, directCommand, directReceipt, directSee } from './direct-command.mjs';

const pageList = input => input && !input.kind && Object.hasOwn(input, 'pages');

export async function runAgentCli(group, action, args, options, {
  apiContext, cliError, requestJson, parseJsonInput, parseIntegerOption, emit, assertAllowedOptions, health
}) {
  const direct = group === 'direct';
  let directBody;
  if (direct) {
    const allowed = { open: ['profile','input','stream','goal'], do: ['input','stream'],
      see: ['image','input'], close: [] };
    assertAllowedOptions(options, ['detail', ...allowed[action]]);
    for (const key of ['profile','state-dir','input']) {
      if (Object.hasOwn(options, key) && (typeof options[key] !== 'string' || !options[key].trim()))
        throw cliError('INVALID_ARGUMENT', 'Provide a nonempty value for --' + key);
    }
    const rest = args.slice(1);
    if (action !== 'open' && !/^op_[a-z0-9_-]+$/iu.test(args[0] || ''))
      throw cliError('OPERATION_REQUIRED', 'Copy the session id returned by open');
    if (options.stream !== undefined && options.stream !== true ||
        ['open','close'].includes(action) && args.length !== 1 ||
        action === 'do' && Number(!!options.stream) + Number(options.input !== undefined) + Number(!!rest.length) !== 1)
      throw cliError('INVALID_ARGUMENT', 'Use one gesture, --input JSON, or --stream. Open and close each take one argument.');
    if (action === 'see' && rest[0] === 'receipt') {
      if (rest.length !== 2 || !/^[a-z0-9._:-]{1,160}$/iu.test(rest[1]) || options.image !== undefined || options.input !== undefined)
        throw cliError('INVALID_OBSERVATION','Use taskmaster see OP_ID receipt COMMAND_ID');
      action = 'get';
      options = { ...options, detail:'full', command:rest[1] };
    } else if (action === 'see') directBody = directSee(rest, options, await parseJsonInput(options.input));
    if (action === 'do' && !options.stream) {
      const input = rest.length ? rest : await parseJsonInput(options.input);
      if (pageList(input)) { action = 'collect'; directBody = input; }
      else directBody = directCommand(input);
    }
    action = ({ open: options.stream ? 'open-stream' : 'open', do: options.stream ? 'stream' : 'command',
      see: 'command', close: 'stop' })[action] ?? action;
    group = 'ops';
    const { image, stream, ...common } = options;
    options = common;
  }
  if (group === 'ops' && ['schema', 'help'].includes(action)) {
    assertAllowedOptions(options, ['section']);
    const { operationsSchema } = await import('./operations-schema.mjs');
    return emit(operationsSchema({ section: options.section }), Boolean(options.json));
  }
  const isSites = group === 'sites';
  const performanceReport = group === 'ops' && action === 'performance';
  if (performanceReport) {
    assertAllowedOptions(options, []);
    if (args.length) throw cliError('INVALID_ARGUMENT', 'ops performance reports the current Manager, not a single operation');
  }
  const isQueue = group === 'ops' && ['queue-create', 'queue-list', 'queue-get', 'queue-cancel'].includes(action);
  assertAllowedOptions(options, isSites || isQueue ? ['input'] : ['input', 'profile', 'name', 'goal', 'after', 'wait-ms', 'detail', 'command', 'timeout']);
  const openStream = group === 'ops' && action === 'open-stream';
  if (openStream && (process.stdin.isTTY || options.input === '-')) {
    throw cliError('STDIN_INPUT_REQUIRED', 'Pipe one command per line; use an inline object or @file for opening options');
  }
  const context = await apiContext(options);
  if (direct && !context.manager.capabilities?.includes('agent.direct'))
    throw cliError('AGENT_RUNTIME_REQUIRED', 'Direct gestures need the matching Manager. Preserve existing sessions; do not replay.');
  if (!context.manager.capabilities?.includes('operations.durable')) {
    throw cliError('AGENT_RUNTIME_REQUIRED', 'Start this Agent build with a separate --state-dir; the running Manager does not support Agent operations.');
  }
  if (['open', 'open-stream', 'handoff', 'collect', 'learn'].includes(action) && !context.manager.capabilities.includes('agent.live-workflow')) {
    throw cliError('LIVE_WORKFLOW_REQUIRED', 'This Manager does not support live workflows. Preserve active work and use a matching Manager.');
  }
  const detail = options.detail || 'compact';
  if (!['compact', 'full'].includes(detail)) throw cliError('INVALID_REPLY_DETAIL', '--detail must be compact or full');
  const request = (route, method = 'GET', body) => requestJson(context.config, route, {
    token: context.token, method, body, timeoutMs: 45000
  });
  let id = args[0];
  const present = receipt => direct ? directReceipt(receipt, detail, id, action === 'stop') : receipt;
  const output = (data) => {
    const value = data.operation || data.command || data.result;
    const result = value && typeof value === 'object' && !Array.isArray(value) ? { ok: data.ok, ...value } : data;
    emit(present(result), direct || Boolean(options.json));
    return result;
  };
  if (performanceReport) {
    if (!context.manager.capabilities.includes('agent.performance')) throw cliError('PERFORMANCE_UNAVAILABLE', 'Use a Manager with runtime performance reporting');
    return output(await request('/v1/agent/performance'));
  }
  const lineReply = value => new Promise((resolve, reject) =>
    process.stdout.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve()));
  if (isQueue) {
    if (!context.manager.capabilities.includes('agent.collection-queue')) throw cliError('AGENT_QUEUE_REQUIRED', 'Use a Manager that supports the Agent collection queue');
    const queueRoute = '/v1/agent/collection-queues';
    if (action === 'queue-create') return output(await request(queueRoute, 'POST', await parseJsonInput(options.input)));
    if (action === 'queue-list') return output(await request(queueRoute));
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(id)) throw cliError('QUEUE_ID_REQUIRED', 'Provide the exact queueId');
    return output(action === 'queue-cancel' ? await request(`${queueRoute}/${id}/cancel`, 'POST') : await request(`${queueRoute}/${id}`));
  }
  if (isSites) {
    if (!['list', 'learn', 'propose', 'replay', 'promote', 'rollback','review'].includes(action)) throw cliError('UNKNOWN_COMMAND', `Unknown Site Skill command: ${action}`);
    return output(await request(`/v1/agent/site-skills/${action}`, 'POST', await parseJsonInput(options.input)));
  }
  if (action === 'bind-bit') {
    if (typeof id !== 'string' || !/^(?:bit:)?[A-Za-z0-9_-]{1,96}$/u.test(id)) {
      throw cliError('BIT_PROFILE_REQUIRED', 'Provide the exact BitBrowser Profile ID');
    }
    const bitProfileId = id.replace(/^bit:/u, '');
    return output(await request('/v1/profiles', 'POST', { bitProfileId, name: options.name || `Bit ${bitProfileId.slice(0, 76)}` }));
  }
  const base = '/v1/operations';
  if (action === 'handoff') {
    assertAllowedOptions(options, []);
    return output(await request(`/v1/agent/handoff${id ? '?id=' + encodeURIComponent(id) : ''}`));
  }
  const explore = action === 'explore';
  if (!isSites && ['begin','map','execute','choose'].includes(action)) {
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
      opened = await openLivePage({url:id,body:{openProbe:{queries}},start,request,detail,waitMs:30000});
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
    let last=input.after;
    const send=async command=>{
      const {command:reply}=await request(route+'/commands?detail=full&waitMs=30000','POST',
        {...command,sessionGuard:{taskId:op.taskId,after:last}});
      last=reply.commandId;
      return reply;
    };
    const result=await exploreInformation({goal:op.goal,opened,send,consult:input.repair?'unverified':!selected,
      selected,repair:input.repair && scope.repair});
    return output({ok:true,result:{id,taskId:op.taskId,lastCommandId:last,...result}});
  }
  if (action === 'start' || action === 'open' || openStream || explore) {
    const { openLivePage } = await import('./live-workflow.mjs');
    const body = await parseJsonInput(options.input);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw cliError('INVALID_INPUT', 'Operation input must be an object');
    if ((body.profilePool !== undefined || body.profileWaitMs !== undefined) && !context.manager.capabilities.includes('agent.profile-pool')) {
      throw cliError('PROFILE_POOL_RUNTIME_REQUIRED', 'Use a matching Manager for local Profile pools; no default Profile was selected.');
    }
    if (options.profile && [body.profile, body.profileId, body.browserSelection?.profileId].some((value) => value != null && value !== options.profile)) {
      throw cliError('PROFILE_SELECTION_CONFLICT', '--profile and input must select the same explicit Profile');
    }
    const {openProbe, ...operation} = body;
    if (direct) {
      if ([body.profile, body.profileId, body.browserSelection?.profileId].some(value =>
        value !== undefined && (typeof value !== 'string' || !value.trim())) ||
        body.browserSelection !== undefined && !body.browserSelection?.profileId)
        throw cliError('INVALID_BROWSER_SELECTION', 'Specify a nonempty Profile or omit the selection to use the default');
      if (operation.mapManaged || operation.localExploration)
        throw cliError('INVALID_INPUT', 'Open a general session without managed planning or exploration flags');
      operation.direct = true;
    }
    if (explore) {
      assertAllowedOptions(options,['profile','goal','input']);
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
    }
    if (body.autoLearn !== undefined && !context.manager.capabilities.includes('agent.auto-learn')) {
      throw cliError('AUTO_LEARN_UNAVAILABLE', 'Use a matching Manager for private automatic learning');
    }
    if (openProbe !== undefined && (action === 'start' || !context.manager.capabilities.includes('agent.open-probe'))) {
      throw cliError('OPEN_PROBE_UNAVAILABLE', 'Use open or open-stream with a matching Manager; no Profile was started.');
    }
    const start = () => request(`${base}?detail=${detail}`, 'POST', {
      ...operation, mode: 'operations', showCursor: false,
      ...(options.profile ? { profileId: options.profile } : {}),
      ...(options.goal ? { goal: options.goal } : {})
    });
    if (action === 'start') return output(await start());
    if (explore) {
      const {exploreInformation} = await import('./agent-explore.mjs');
      const opened = await openLivePage({url:id,body:operation,start,request,detail:'full',waitMs:30000});
      const openMs = Date.now();
      let last = opened.commandId;
      const send = async command => {
        const data = await request(`${base}/${opened.id}/commands?detail=full&waitMs=30000`, 'POST',
          {...command,sessionGuard:{taskId:opened.taskId,after:last}});
        last = data.command.commandId;
        return data.command;
      };
      const result = opened.status==='confirmed' && URL.canParse(opened.url) && new URL(opened.url).origin===new URL(id).origin ?
        await exploreInformation({goal:options.goal,opened,send,consult:body.consult}) : {next:'inspect-start',reason:opened.reason};
      return output({ok:true,result:{id:opened.id,taskId:opened.taskId,initial:opened.status,
        startedReadingAt:openMs,lastCommandId:last,...result}});
    }
    assertAllowedOptions(options, ['input', 'profile', 'goal', 'detail', 'wait-ms']);
    if (args.length !== 1 || body.initialUrl != null) throw cliError('INVALID_OPEN_URL', 'Provide exactly one URL to ops open');
    const waitMs = parseIntegerOption(options['wait-ms'] ?? 30000, { name: '--wait-ms', minimum: 0, maximum: 30000 });
    const opened = await openLivePage({ url: id, body, start, request, detail, waitMs });
    if (!openStream) return output({ ok: true, result: opened });
    await lineReply(present({ ok:true, ...opened }));
    if (opened.status !== 'confirmed' || opened.needsDecision || !opened.id || direct && !canStream(opened)) return;
    id = opened.id;
  }
  if (action === 'list') return output(await request(`${base}?detail=${detail}`));
  if (!id) throw cliError('OPERATION_REQUIRED', 'Use the operation ID returned by ops start');
  const route = `${base}/${encodeURIComponent(id)}`;
  const waitMs = parseIntegerOption(options['wait-ms'] ?? (['stream', 'open-stream', 'command'].includes(action) ? 30000 : 0), {
    name: '--wait-ms', minimum: 0, maximum: 30000
  });
  const commandQuery = `waitMs=${waitMs}&detail=${detail}`;
  // The receipt must be addressable even if the response is lost after dispatch.
  const dispatch = async (path, body) => {
    if (body?.operationId !== undefined && body.operationId !== id)
      throw cliError('OPERATION_MISMATCH','The supplied operationId differs from OP_ID. No command was sent.');
    if (Array.isArray(body?.payload?.actions) && body.payload.actions.some(a => a?.changed) && !context.manager.capabilities.includes('agent.changed-read'))
      throw cliError('AGENT_RUNTIME_REQUIRED','This Manager cannot verify changed reads. No gesture was sent.');
    if (!direct) return request(path, 'POST', body);
    const commandId = body.commandId ?? 'cmd_' + randomUUID().replaceAll('-', '');
    if (typeof commandId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(commandId))
      throw cliError('INVALID_COMMAND_ID','Supply a stable commandId or omit the field.');
    try {
      const response = await request(path, 'POST', { ...body, commandId });
      if (!response?.command && !response?.result) throw cliError('INVALID_MANAGER_RESPONSE', 'No receipt returned');
      return response;
    } catch (error) {
      if (!error.statusCode || error.statusCode >= 500) {
        error.details = { ...error.details, operationId:id, commandId, doNotReplay:true };
        error.nextAction = 'Inspect taskmaster see ' + id + ' receipt ' + commandId + ' before continuing. Never replay an uncertain action.';
      }
      throw error;
    }
  };
  const send = (body) => dispatch(`${route}/commands?${commandQuery}`, body);
  const collect = async (plan, send) => {
    const { collectLivePages } = await import('./live-workflow.mjs');
    const result = await collectLivePages({ id, plan, request, send });
    if (result.status === 'partial') {
      result.nextAction = 'Keep completed records. Inspect ops handoff and the original receipt. Do not rewrite or relaunch. If allowed, resolve the blocker live and verify a nonempty read on that tab before collecting remaining pages.';
    }
    return result;
  };
  if (action === 'collect') {
    assertAllowedOptions(options, direct ? ['input','detail'] : ['input']);
    const plan = directBody ?? await parseJsonInput(options.input);
    return output({ ok:true, result: await collect(plan, direct ? body => dispatch(route + '/commands?waitMs=30000&detail=full', body) : undefined) });
  }
  if (action === 'get') return output(await request(`${route}?detail=${detail}${options.command ? `&commandId=${encodeURIComponent(options.command)}` : ''}`));
  if (action === 'events' || action === 'listen') {
    const after = parseIntegerOption(options.after ?? 0, { name: '--after', minimum: 0 });
    const deadline = Date.now() + parseIntegerOption(options.timeout ?? 30000, { name: '--timeout', minimum: 1, maximum: 43200000 });
    let cursor = after;
    for (;;) {
      const wait = action === 'events' ? waitMs : Math.min(30000, Math.max(0, deadline - Date.now()));
      const data = await request(`${route}/events?after=${cursor}&waitMs=${wait}&detail=${detail}`);
      if (action === 'events' || data.events?.length || data.operationStatus && data.operationStatus !== 'running') return output(data);
      if (Date.now() >= deadline) return output({ ...data, timedOut: true });
      cursor = data.nextCursor ?? cursor;
    }
  }
  if (action === 'command') return output(await send(directBody ?? await parseJsonInput(options.input)));
  if (action === 'stream' || openStream) {
    const { operationCommandLines } = await import('./operations-stream.mjs');
    if (process.stdin.isTTY) throw cliError('STDIN_INPUT_REQUIRED', 'Pipe one JSON command per line to ops stream');
    const streamSessionId = context.manager.streamSessionId;
    // A replacement may only understand /commands. A separate route guarantees
    // it cannot silently ignore the generation check and dispatch this stream.
    const boundStream = typeof streamSessionId === 'string' && /^[A-Za-z0-9_-]{32}$/u.test(streamSessionId);
    const sessionChanged = () => cliError('MANAGER_SESSION_CHANGED', 'Inspect the last receipt before continuing with a different Manager');
    const sendLine = async (body, full = false) => {
      const query = full ? 'waitMs=30000&detail=full' : commandQuery;
      if (boundStream) {
        try { return await dispatch(`${route}/stream-commands?${query}&streamSessionId=${streamSessionId}`, body); }
        catch (error) {
          if (error.statusCode === 404 && ['NOT_FOUND', 'HTTP_404'].includes(error.code)) throw sessionChanged();
          throw error;
        }
      }
      const manager = await health(context.config);
      if (!manager || manager.stateChanged || manager.stateId !== context.manager.stateId ||
          manager.stateDirectoryId !== context.manager.stateDirectoryId || manager.pid !== context.manager.pid) {
        throw sessionChanged();
      }
      return dispatch(route + '/commands?' + query, body);
    };
    const writeError = async (error) => {
      const receipt = direct && error.details?.doNotReplay ? {
        operationId: id, commandId: error.details.commandId, doNotReplay: true, nextAction:error.nextAction
      } : {};
      await lineReply(present({ ok: false, ...receipt, error: { code: error.code || 'AGENT_STREAM_FAILED', message: redactSensitiveText(error.message || 'Stream failed') } }));
      process.exitCode = 1;
    };
    try { for await (const line of operationCommandLines(process.stdin)) {
      if (!line.trim()) continue;
      try {
        let body;
        try { body = JSON.parse(line.replace(/^\uFEFF/u, '')); }
        catch { throw cliError('INVALID_JSON', 'Invalid command JSON'); }
        if (direct && pageList(body)) {
          const result = await collect(body, command => sendLine(command, true));
          await lineReply(present({ok:true,...result}));
          if (!canStream(result)) break;
          continue;
        }
        if (direct) body = directCommand(body);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw cliError('INVALID_COMMAND', 'Send one Agent command object per line');
        const reply = await sendLine(body);
        const receipt = reply.command || reply.result;
        await lineReply(present({ok:reply.ok, ...receipt}));
        if (direct ? !reply.ok || !canStream(receipt) :
            openStream && (!reply.ok || receipt?.status !== 'confirmed' || receipt.needsDecision)) break;
      } catch (error) {
        await writeError(error);
        if (direct || openStream || !error.code || /^(?:MANAGER_|AGENT_STATE_|AUTH_REQUIRED|HTTP_5|ECONN|ETIMEDOUT)/u.test(error.code)) break;
      }
    } } catch (error) { await writeError(error); }
    return;
  }
  if (['ack', 'decide', 'reconcile', 'update', 'pause', 'resume', 'takeover', 'revoke', 'stop'].includes(action)) {
    return output(await request(`${route}/actions?detail=${detail}`, 'POST', { ...(await parseJsonInput(options.input)), action }));
  }
  throw cliError('UNKNOWN_COMMAND', `Unknown Agent operation: ${action}`);
}
