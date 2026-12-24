import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from './redaction.mjs';
import { cleanInformationURL } from './agent-public-url.mjs';

const pageList = input => input && !input.kind && Object.hasOwn(input, 'pages');

// All CLI command paths assign a receipt ID before dispatch. An older Manager
// needs a fresh process check on each stream line, never a retry on replacement.
function commandSender({ context, request, health, cliError, direct }) {
  const { manager } = context;
  const { streamSessionId } = manager;
  const bound = typeof streamSessionId === 'string' && /^[A-Za-z0-9_-]{32}$/u.test(streamSessionId);
  const sessionChanged = () => cliError('MANAGER_SESSION_CHANGED', 'Inspect the last receipt before continuing with a different Manager');
  return async (id, body, { stream = false, waitMs = 30000, detail = 'full' } = {}) => {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw cliError('INVALID_COMMAND', 'Send one Agent command object');
    if (body.operationId !== undefined && body.operationId !== id)
      throw cliError('OPERATION_MISMATCH','The supplied operationId differs from OP_ID. No command was sent.');
    if (Array.isArray(body.payload?.actions) && body.payload.actions.some(a => a?.changed) && !manager.capabilities.includes('agent.changed-read'))
      throw cliError('AGENT_RUNTIME_REQUIRED','This Manager cannot verify changed reads. No gesture was sent.');
    const commandId = Object.hasOwn(body, 'commandId') ? body.commandId : 'cmd_' + randomUUID().replaceAll('-', '');
    if (typeof commandId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(commandId))
      throw cliError('INVALID_COMMAND_ID','Supply a stable commandId or omit the field.');
    if (stream && !bound) {
      const current = await health(context.config);
      if (!current || current.stateChanged || current.stateId !== manager.stateId ||
          current.stateDirectoryId !== manager.stateDirectoryId || current.pid !== manager.pid) throw sessionChanged();
    }
    const route = '/v1/operations/' + encodeURIComponent(id);
    // Presentation only: older Managers can ignore this without changing the command or retrying.
    const query = `waitMs=${waitMs}&detail=${detail}` + (direct && detail === 'compact' ? '&view=direct' : '');
    const path = stream && bound ? `${route}/stream-commands?${query}&streamSessionId=${streamSessionId}` : `${route}/commands?${query}`;
    try {
      const response = await request(path, 'POST', { ...body, commandId });
      const command = response?.command ?? response?.result;
      if (!command || command.commandId !== commandId || command.operationId !== undefined && command.operationId !== id)
        throw cliError('INVALID_MANAGER_RESPONSE', 'No matching command receipt returned');
      return { ok:response.ok, command };
    } catch (error) {
      if (stream && bound && error.statusCode === 404 && ['NOT_FOUND','HTTP_404'].includes(error.code)) throw sessionChanged();
      if (!error.statusCode || error.statusCode >= 500) {
        error.details = { ...error.details, operationId:id, commandId, doNotReplay:true };
        error.nextAction = 'Inspect taskmaster see ' + id + ' receipt ' + commandId + ' before continuing. Never replay an uncertain action.';
      }
      throw error;
    }
  };
}

// Compile a gesture once, before resolving the Manager or touching a Profile.
async function gesture(action, args, options, { assertAllowedOptions, parseJsonInput, cliError }) {
  const { directSee, directCommand } = await import('./direct-command.mjs');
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
  const { image, stream, ...flags } = options;
  if (action === 'open') return { action: stream ? 'open-stream' : 'open', options: flags };
  if (action === 'close') return { action: 'stop', options: flags };
  if (action === 'see' && rest[0] === 'receipt') {
    if (rest.length !== 2 || !/^[a-z0-9._:-]{1,160}$/iu.test(rest[1]) || options.image !== undefined || options.input !== undefined)
      throw cliError('INVALID_OBSERVATION','Use taskmaster see OP_ID receipt COMMAND_ID');
    return { action: 'get', options: { ...flags, detail: 'full', command: rest[1] } };
  }
  if (action === 'see') return { action: 'command', options: flags,
    body: directSee(rest, options, await parseJsonInput(options.input)) };
  if (stream) return { action: 'stream', options: flags };
  const input = rest.length ? rest : await parseJsonInput(options.input);
  return pageList(input) ? { action: 'collect', options: flags, body: input }
    : { action: 'command', options: flags, body: directCommand(input) };
}

export async function runAgentCli(group, action, args, options, tools) {
  const { apiContext, cliError, requestJson, parseJsonInput, parseIntegerOption, emit, assertAllowedOptions, health } = tools;
  const direct = group === 'direct';
  let directBody;
  if (direct) {
    ({action, options, body: directBody} = await gesture(action, args, options, tools));
    group = 'ops';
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
  const { directReceipt, canStream, directCommand } = direct || action === 'stream' || openStream
    ? await import('./direct-command.mjs') : {};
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
  const lineReply = async raw => {
    const receipt = present(raw);
    await new Promise((resolve, reject) =>
      process.stdout.write(JSON.stringify(receipt) + '\n', error => error ? reject(error) : resolve()));
    // Raw output (ops or --detail full) has the same gate as compact output.
    return raw.ok === true && (direct && detail === 'compact' ? receipt.state === 'ready' : canStream(raw));
  };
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
  const dispatch = commandSender({context, request, health, cliError, direct});
  if (action === 'handoff') {
    assertAllowedOptions(options, []);
    return output(await request(`/v1/agent/handoff${id ? '?id=' + encodeURIComponent(id) : ''}`));
  }
  function startSession(operation) {
    return request(base + '?detail=' + detail, 'POST', {
      mode: 'operations', showCursor: false, ...operation,
      ...(options.profile ? { profileId: options.profile } : {}),
      ...(options.goal ? { goal: options.goal } : {})
    });
  }
  if (!direct && ['begin', 'map', 'execute', 'choose', 'explore', 'explore-next'].includes(action)) {
    const { runPlan } = await import('./plan-cli.mjs');
    return runPlan(action, args, options, { context, detail, request, dispatch, output, startSession }, tools);
  }
  if (action === 'start' || action === 'open' || openStream) {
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
      // The short open/see/do/close contract is always a live session.
      // Only the advanced ops interface accepts finite-session preferences.
      Object.assign(operation, { direct:true, mode:'operations', showCursor:false, allowTemporary:cleanInformationURL(id) });
    }
    if (body.autoLearn !== undefined && !context.manager.capabilities.includes('agent.auto-learn')) {
      throw cliError('AUTO_LEARN_UNAVAILABLE', 'Use a matching Manager for private automatic learning');
    }
    if (openProbe !== undefined && (action === 'start' || !context.manager.capabilities.includes('agent.open-probe'))) {
      throw cliError('OPEN_PROBE_UNAVAILABLE', 'Use open or open-stream with a matching Manager; no Profile was started.');
    }
    const start = () => startSession(operation);
    if (action === 'start') return output(await start());
    const { openLivePage } = await import('./live-workflow.mjs');
    assertAllowedOptions(options, ['input', 'profile', 'goal', 'detail', 'wait-ms']);
    if (args.length !== 1 || body.initialUrl != null) throw cliError('INVALID_OPEN_URL', 'Provide exactly one URL to ops open');
    const waitMs = parseIntegerOption(options['wait-ms'] ?? 30000, { name: '--wait-ms', minimum: 0, maximum: 30000 });
    const opened = await openLivePage({ url: id, body, start, send:dispatch, detail, waitMs });
    if (!openStream) return output({ ok: true, result: opened });
    if (!await lineReply({ ok:true, ...opened }) || !opened.id) return;
    id = opened.id;
  }
  if (action === 'list') return output(await request(`${base}?detail=${detail}`));
  if (!id) throw cliError('OPERATION_REQUIRED', 'Use the operation ID returned by ops start');
  const route = `${base}/${encodeURIComponent(id)}`;
  const waitMs = parseIntegerOption(options['wait-ms'] ?? (['stream', 'open-stream', 'command'].includes(action) ? 30000 : 0), {
    name: '--wait-ms', minimum: 0, maximum: 30000
  });
  const stream = action === 'stream' || openStream;
  const collect = async plan => {
    const { collectLivePages, extractLiveRows } = await import('./live-workflow.mjs');
    if (plan && Object.hasOwn(plan, 'extract')) {
      if (!context.manager.capabilities.includes('agent.structured-extract'))
        throw cliError('ROW_EXTRACTION_UNAVAILABLE', 'Use a Manager with native structured extraction; no pages were opened.');
      return extractLiveRows({ id, plan, request, send: body => dispatch(id, body, {stream}) });
    }
    const result = await collectLivePages({ id, plan, request, send: body => dispatch(id, body, {stream}) });
    if (result.status === 'partial') {
      result.nextAction = 'Keep completed records. Inspect ops handoff and the original receipt. Do not rewrite or relaunch. If allowed, resolve the blocker live and verify a nonempty read on that tab before collecting remaining pages.';
    }
    return result;
  };
  if (action === 'collect') {
    assertAllowedOptions(options, direct ? ['input','detail'] : ['input']);
    const plan = directBody ?? await parseJsonInput(options.input);
    return output({ ok:true, result: await collect(plan) });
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
  if (action === 'command') {
    const body = directBody ?? await parseJsonInput(options.input);
    return output(await dispatch(id, body, {detail, waitMs}));
  }
  if (stream) {
    const { operationCommandLines } = await import('./operations-stream.mjs');
    if (process.stdin.isTTY) throw cliError('STDIN_INPUT_REQUIRED', 'Pipe one JSON command per line to ops stream');
    const writeError = async error => {
      const receipt = error.details?.doNotReplay ? {
        operationId:id, commandId:error.details.commandId, doNotReplay:true, nextAction:error.nextAction
      } : {};
      await lineReply({ok:false, ...receipt, error:{code:error.code || 'AGENT_STREAM_FAILED',
        message:redactSensitiveText(error.message || 'Stream failed')}});
      process.exitCode = 1;
    };
    let inspectOnly = false;
    try {
      for await (const line of operationCommandLines(process.stdin)) {
        if (!line.trim()) continue;
        let input;
        try { input = JSON.parse(line.replace(/^\uFEFF/u, '')); }
        catch {
          await writeError(cliError('INVALID_JSON', 'Invalid command JSON'));
          if (direct || openStream || inspectOnly) break;
          continue; // No command was dispatched for this malformed ops line.
        }
        // After a definitive rejection ops stream permits one diagnostic read.
        // Never drain the queue after a stop receipt or an uncertain dispatch.
        if (inspectOnly && input?.kind !== 'observe') break;
        try {
          let receipt;
          if (direct && pageList(input)) {
            receipt = {ok:true, ...await collect(input)};
          } else {
            const body = direct ? directCommand(input) : input;
            const {ok, command} = await dispatch(id, body, {stream, detail, waitMs});
            receipt = {ok, ...command};
          }
          if (!await lineReply(receipt) || inspectOnly) break;
        } catch (error) {
          await writeError(error);
          if (direct || openStream || inspectOnly || error.details?.doNotReplay ||
              error.statusCode !== 409 || error.code !== 'RECONCILIATION_REQUIRED') break;
          inspectOnly = true;
        }
      }
    } catch (error) { await writeError(error); }
    return;
  }
  if (['ack', 'decide', 'reconcile', 'update', 'pause', 'resume', 'takeover', 'revoke', 'stop'].includes(action)) {
    return output(await request(`${route}/actions?detail=${detail}`, 'POST', { ...(await parseJsonInput(options.input)), action }));
  }
  throw cliError('UNKNOWN_COMMAND', `Unknown Agent operation: ${action}`);
}
