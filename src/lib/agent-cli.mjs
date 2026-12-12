import { operationCommandLines } from './operations-stream.mjs';
import { operationsSchema } from './operations-schema.mjs';
import { redactSensitiveText } from './redaction.mjs';
import { collectLivePages, openLivePage } from './live-workflow.mjs';

export async function runAgentCli(group, action, args, options, {
  apiContext, cliError, requestJson, parseJsonInput, parseIntegerOption, emit, assertAllowedOptions, health
}) {
  if (group === 'ops' && ['schema', 'help'].includes(action)) {
    assertAllowedOptions(options, ['section']);
    return emit(operationsSchema({ section: options.section }), Boolean(options.json));
  }
  const isSites = group === 'sites';
  const isQueue = group === 'ops' && ['queue-create', 'queue-list', 'queue-get', 'queue-cancel'].includes(action);
  assertAllowedOptions(options, isSites || isQueue ? ['input'] : ['input', 'profile', 'name', 'goal', 'after', 'wait-ms', 'detail', 'command', 'timeout']);
  const context = await apiContext(options);
  if (!context.manager.capabilities?.includes('operations.durable')) {
    throw cliError('AGENT_RUNTIME_REQUIRED', 'Start this Agent build with a separate --state-dir; the running Manager does not support Agent operations.');
  }
  if (['open', 'handoff', 'collect', 'learn'].includes(action) && !context.manager.capabilities.includes('agent.live-workflow')) {
    throw cliError('LIVE_WORKFLOW_REQUIRED', 'This Manager does not support live workflows. Preserve active work and use a matching Manager.');
  }
  const detail = options.detail || 'compact';
  if (!['compact', 'full'].includes(detail)) throw cliError('INVALID_REPLY_DETAIL', '--detail must be compact or full');
  const request = (route, method = 'GET', body) => requestJson(context.config, route, {
    token: context.token, method, body, timeoutMs: 45000
  });
  const output = (data) => {
    const value = data.operation || data.command || data.result;
    const result = value && typeof value === 'object' && !Array.isArray(value) ? { ok: data.ok, ...value } : data;
    emit(result, Boolean(options.json));
    return result;
  };
  const id = args[0];
  if (isQueue) {
    if (!context.manager.capabilities.includes('agent.collection-queue')) throw cliError('AGENT_QUEUE_REQUIRED', 'Use a Manager that supports the Agent collection queue');
    const queueRoute = '/v1/agent/collection-queues';
    if (action === 'queue-create') return output(await request(queueRoute, 'POST', await parseJsonInput(options.input)));
    if (action === 'queue-list') return output(await request(queueRoute));
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(id)) throw cliError('QUEUE_ID_REQUIRED', 'Provide the exact queueId');
    return output(action === 'queue-cancel' ? await request(`${queueRoute}/${id}/cancel`, 'POST') : await request(`${queueRoute}/${id}`));
  }
  if (isSites) {
    if (!['list', 'learn', 'propose', 'replay', 'promote', 'rollback'].includes(action)) throw cliError('UNKNOWN_COMMAND', `Unknown Site Skill command: ${action}`);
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
  if (action === 'start' || action === 'open') {
    const body = await parseJsonInput(options.input);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw cliError('INVALID_INPUT', 'Operation input must be an object');
    if (options.profile && [body.profile, body.profileId, body.browserSelection?.profileId].some((value) => value != null && value !== options.profile)) {
      throw cliError('PROFILE_SELECTION_CONFLICT', '--profile and input must select the same explicit Profile');
    }
    const start = () => request(`${base}?detail=${detail}`, 'POST', {
      ...body, mode: 'operations', showCursor: false,
      ...(options.profile ? { profileId: options.profile } : {}),
      ...(options.goal ? { goal: options.goal } : {})
    });
    if (action === 'start') return output(await start());
    assertAllowedOptions(options, ['input', 'profile', 'goal', 'detail', 'wait-ms']);
    if (args.length !== 1 || body.initialUrl != null) throw cliError('INVALID_OPEN_URL', 'Provide exactly one URL to ops open');
    const waitMs = parseIntegerOption(options['wait-ms'] ?? 30000, { name: '--wait-ms', minimum: 0, maximum: 30000 });
    return output({ ok: true, result: await openLivePage({ url: id, body, start, request, detail, waitMs }) });
  }
  if (action === 'list') return output(await request(`${base}?detail=${detail}`));
  if (!id) throw cliError('OPERATION_REQUIRED', 'Use the operation ID returned by ops start');
  const route = `${base}/${encodeURIComponent(id)}`;
  const waitMs = parseIntegerOption(options['wait-ms'] ?? (['stream', 'command'].includes(action) ? 30000 : 0), {
    name: '--wait-ms', minimum: 0, maximum: 30000
  });
  const commandQuery = `waitMs=${waitMs}&detail=${detail}`;
  const send = (body) => request(`${route}/commands?${commandQuery}`, 'POST', body);
  if (action === 'collect') {
    assertAllowedOptions(options, ['input']);
    const plan = await parseJsonInput(options.input);
    const result = await collectLivePages({ id, plan, request });
    if (result.status === 'partial') {
      result.nextAction = 'Keep completed records. Inspect ops handoff and the original receipt. Do not rewrite or relaunch. If allowed, resolve the blocker live and verify a nonempty read on that tab before collecting remaining pages.';
    }
    return output({ ok: true, result });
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
  if (action === 'command') return output(await send(await parseJsonInput(options.input)));
  if (action === 'stream') {
    if (process.stdin.isTTY) throw cliError('STDIN_INPUT_REQUIRED', 'Pipe one JSON command per line to ops stream');
    const streamSessionId = context.manager.streamSessionId;
    // A replacement may only understand /commands. A separate route guarantees
    // it cannot silently ignore the generation check and dispatch this stream.
    const streamRoute = typeof streamSessionId === 'string' && /^[A-Za-z0-9_-]{32}$/u.test(streamSessionId)
      ? `${route}/stream-commands?${commandQuery}&streamSessionId=${streamSessionId}` : null;
    const sessionChanged = () => cliError('MANAGER_SESSION_CHANGED', 'Inspect the last receipt before continuing with a different Manager');
    const sendLine = async (body) => {
      if (streamRoute) {
        try { return await request(streamRoute, 'POST', body); }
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
      return send(body);
    };
    const writeError = async (error) => {
      await new Promise((resolve) => process.stdout.write(`${JSON.stringify({ ok: false, error: { code: error.code || 'AGENT_STREAM_FAILED', message: redactSensitiveText(error.message || 'Stream failed') } })}\n`, resolve));
      process.exitCode = 1;
    };
    try { for await (const line of operationCommandLines(process.stdin)) {
      if (!line.trim()) continue;
      try {
        let body;
        try { body = JSON.parse(line.replace(/^\uFEFF/u, '')); }
        catch { throw cliError('INVALID_JSON', 'Invalid command JSON'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw cliError('INVALID_COMMAND', 'Send one Agent command object per line');
        const reply = await sendLine(body);
        await new Promise((resolve, reject) => process.stdout.write(`${JSON.stringify({ ok: reply.ok, ...(reply.command || reply.result) })}\n`, (error) => error ? reject(error) : resolve()));
      } catch (error) {
        await writeError(error);
        if (!error.code || /^(?:MANAGER_|AGENT_STATE_|AUTH_REQUIRED|HTTP_5|ECONN|ETIMEDOUT)/u.test(error.code)) break;
      }
    } } catch (error) { await writeError(error); }
    return;
  }
  if (['ack', 'decide', 'reconcile', 'update', 'pause', 'resume', 'takeover', 'revoke', 'stop'].includes(action)) {
    return output(await request(`${route}/actions?detail=${detail}`, 'POST', { ...(await parseJsonInput(options.input)), action }));
  }
  throw cliError('UNKNOWN_COMMAND', `Unknown Agent operation: ${action}`);
}
