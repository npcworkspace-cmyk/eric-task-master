import path from 'node:path';
import { PROFILE_ACTION_TIMEOUT_MS, TERMINAL_TASK_STATES } from './contracts.mjs';
import { assertAllowedOptions, cliError, parseJsonInput, parseIntegerOption, parseOutputBudgetOptions, emit } from './lib/cli-io.mjs';
import { apiContext, requestJson } from './manager-client.mjs';

export function runTaskCli(command, args, options, json) {
  if (command === 'run') {
    assertAllowedOptions(options, ['detach', 'input', 'label', 'max-bytes', 'max-entries', 'max-files', 'profile', 'request-key', 'timeout', 'show-window']);
    return runCommand(args, options, json);
  }
  if (command === 'follow') {
    assertAllowedOptions(options, ['after', 'wait-ms']);
    return followTask(args[0], options, json);
  }
  if (command === 'status') {
    assertAllowedOptions(options);
    return statusCommand(args[0], options, json);
  }
  if (command === 'stop' || command === 'resume' || command === 'delete') {
    assertAllowedOptions(options, command === 'resume' ? ['value', 'probe'] : []);
    return taskAction(command, args[0], options, json);
  }
  if (command === 'files') {
    assertAllowedOptions(options, ['limit', 'max-bytes', 'offset', 'read']);
    return filesCommand(args[0], options, json);
  }
  if (command === 'profiles') {
    const action = args.shift() || 'list';
    assertAllowedOptions(options, action === 'create' || action === 'rename' ? ['name'] : []);
    return profileCommand(action, args, options, json);
  }
  throw cliError('UNKNOWN_COMMAND', 'Unknown command: ' + command);
}

async function followTask(taskId, options, json, existingContext = null) {
  if (!taskId) throw cliError('TASK_ID_REQUIRED', 'follow requires TASK_ID');
  let after = parseIntegerOption(options.after ?? 0, {
    name: '--after', minimum: 0, maximum: Number.MAX_SAFE_INTEGER
  });
  const waitMs = options['wait-ms'] === undefined ? null : parseIntegerOption(options['wait-ms'], {
    name: '--wait-ms', minimum: 0, maximum: 60_000
  });
  const context = existingContext || await apiContext(options);
  const deadline = waitMs === null ? Infinity : Date.now() + waitMs;
  let lastState = null;
  let historyWarningEmitted = false;
  const returnSnapshot = () => {
    emit({ ok: true, task: lastState, state: lastState.state, attention: null, after }, json);
    return lastState;
  };
  while (true) {
    const previousAfter = after;
    let result;
    try {
      result = await requestJson(
        context.config,
        `/v1/tasks/${encodeURIComponent(taskId)}/events?after=${after}&limit=500`,
        {
          token: context.token,
          timeoutMs: lastState && waitMs !== null ? Math.max(1, Math.min(30_000, deadline - Date.now())) : 30_000
        }
      );
    } catch (error) {
      if (lastState && waitMs !== null && Date.now() >= deadline && error.cause?.name === 'TimeoutError') return returnSnapshot();
      throw error;
    }
    if (result.truncated && !historyWarningEmitted) {
      emit(json
        ? {
            ok: true,
            taskId,
            warning: {
              code: 'TASK_EVENT_HISTORY_TRUNCATED',
              message: 'Older task events are no longer available; current state and remaining events are complete.'
            }
          }
        : {
            type: 'warning',
            code: 'TASK_EVENT_HISTORY_TRUNCATED',
            message: 'Older task events are no longer available; current state and remaining events are complete.'
          }, json);
      historyWarningEmitted = true;
    }
    let attention = null;
    for (const event of result.events) {
      after = Math.max(after, event.sequence);
      if (event.type === 'task.event' && event.data?.type === 'verification.probe') {
        if (result.task.state !== 'waiting' || result.task.waiting?.id !== event.data.waitId ||
            result.task.waiting?.probeId !== event.data.probeId || result.task.waiting?.automaticPaused) continue;
        attention = event.data;
      }
      if (event.type === 'task.event' && event.data?.type === 'verification.paused') {
        if (result.task.state !== 'waiting' || result.task.waiting?.id !== event.data.waitId ||
            !result.task.waiting?.automaticPaused) continue;
        attention = { ...event.data, needsAgentDecision: false, manualResumeRequired: true };
      }
      emit(json ? { ok: true, taskId, event } : event, json);
    }
    if (Number.isSafeInteger(result.nextAfter)) after = Math.max(after, result.nextAfter);
    lastState = result.task;
    const hasMore = Number.isSafeInteger(lastState.eventSequence)
      ? after < lastState.eventSequence
      : result.events.length === 500;
    if (hasMore && after <= previousAfter) {
      throw cliError('INVALID_EVENT_RESPONSE', 'Manager did not advance the task event cursor');
    }
    if (TERMINAL_TASK_STATES.has(lastState.state) && !hasMore) break;
    if (lastState.state === 'waiting' && lastState.waiting?.automaticPaused && !hasMore) {
      attention ||= { type: 'verification.paused', ...lastState.waiting, needsAgentDecision: false, manualResumeRequired: true };
    }
    if (waitMs !== null && lastState.state === 'waiting' && !hasMore) {
      attention ||= { type: 'task.waiting', ...lastState.waiting };
    }
    if (attention) {
      emit(json ? { ok: true, task: lastState, state: lastState.state, attention, after } : { task: lastState, state: lastState.state, attention, after }, json);
      return lastState;
    }
    if (Date.now() >= deadline) return returnSnapshot();
    if (hasMore) continue;
    const remainingWaitMs = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, remainingWaitMs)));
    // The final wait completes this call even if the OS timer wakes a little early.
    if (remainingWaitMs <= 500 || Date.now() >= deadline) return returnSnapshot();
  }
  emit(json ? { ok: true, task: lastState, state: lastState.state, after } : { task: lastState, state: lastState.state, after }, json);
  if (lastState.state === 'error' || lastState.state === 'stopped') process.exitCode = 1;
  return lastState;
}

async function runCommand(args, options, json) {
  const moduleArg = args[0];
  if (!moduleArg) throw cliError('TASK_MODULE_REQUIRED', 'run requires JOB.mjs');
  const modulePath = path.resolve(moduleArg);
  const timeoutMs = options.timeout === undefined
    ? undefined
    : parseIntegerOption(options.timeout, {
        name: '--timeout', minimum: 1_000, maximum: 30 * 24 * 60 * 60_000
      });
  const outputBudget = parseOutputBudgetOptions(options);
  if (options['show-window'] !== undefined && options['show-window'] !== true) {
    throw cliError('INVALID_WINDOW_PREFERENCE', 'Use --show-window without a value for a visible script task');
  }
  const requestKey = options['request-key'];
  if (requestKey !== undefined && (typeof requestKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(requestKey))) {
    throw cliError('INVALID_REQUEST_KEY', '--request-key requires 1-160 letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit');
  }
  const body = {
    modulePath,
    ...(options['show-window'] === true && { showWindow: true }),
    ...(options.profile ? { profileId: options.profile } : {}),
    ...(options.label ? { label: options.label } : {}),
    input: await parseJsonInput(options.input),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(outputBudget === undefined ? {} : { outputBudget }),
    ...(requestKey === undefined ? {} : { requestKey })
  };
  const context = await apiContext(options);
  if (requestKey !== undefined && !context.manager.capabilities?.includes('task.request-key')) {
    throw cliError(
      'MANAGER_CAPABILITY_UNAVAILABLE',
      `Manager ${context.manager.version || 'unknown'} does not support --request-key`,
      'Finish the existing work and close its Profiles, then run taskmaster manager start --upgrade to update the Manager. Task controls remain available.'
    );
  }
  const created = await requestJson(context.config, '/v1/tasks', {
    method: 'POST',
    body,
    token: context.token,
    timeoutMs: 60_000
  });
  emit(json ? created : created.task, json);
  if (options.detach === true || options.detach === 'true') return created.task;
  return followTask(created.task.id, options, json, context);
}

async function taskAction(action, taskId, options, json) {
  if (!taskId) throw cliError('TASK_ID_REQUIRED', `${action} requires TASK_ID`);
  if (options.probe !== undefined &&
      (typeof options.probe !== 'string' || !options.probe.trim() || options.probe.length > 160)) {
    throw cliError('INVALID_PROBE_ID', '--probe requires a non-empty probe ID');
  }
  const context = await apiContext(options);
  let result;
  if (action === 'delete') {
    result = await requestJson(context.config, `/v1/tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE', token: context.token, timeoutMs: 30_000
    });
  } else {
    result = await requestJson(context.config, `/v1/tasks/${encodeURIComponent(taskId)}/actions`, {
      method: 'POST',
      body: {
        action,
        ...(action === 'resume' && options.probe !== undefined ? { probeId: options.probe } : {}),
        ...(action === 'resume' && options.value !== undefined
          ? { value: await parseJsonInput(options.value, 'resume value') }
          : {})
      },
      token: context.token,
      timeoutMs: 30_000
    });
  }
  emit(result, json);
  return result;
}

async function statusCommand(taskId, options, json) {
  const context = await apiContext(options);
  const pathname = taskId ? `/v1/tasks/${encodeURIComponent(taskId)}` : '/v1/status';
  const result = await requestJson(context.config, pathname, { token: context.token });
  emit(result, json);
  return result;
}

async function profileCommand(action, args, options, json) {
  const context = await apiContext(options);
  if (action === 'list') {
    const result = await requestJson(context.config, '/v1/profiles', { token: context.token });
    emit(result, json);
    return result;
  }
  if (action === 'create') {
    const name = options.name || args[0];
    if (!name) throw cliError('PROFILE_NAME_REQUIRED', 'profiles create requires NAME');
    const result = await requestJson(context.config, '/v1/profiles', {
      method: 'POST', body: { name }, token: context.token
    });
    emit(result, json);
    return result;
  }
  const identifier = args[0];
  if (!identifier) throw cliError('PROFILE_REQUIRED', `profiles ${action} requires NAME_OR_ID`);
  let result;
  if (action === 'default' || action === 'rename') {
    const body = action === 'default'
      ? { isDefault: true }
      : { name: options.name || args[1] };
    if (action === 'rename' && !body.name) throw cliError('PROFILE_NAME_REQUIRED', 'profiles rename requires --name');
    result = await requestJson(context.config, `/v1/profiles/${encodeURIComponent(identifier)}`, {
      method: 'PATCH', body, token: context.token
    });
  } else if (action === 'delete') {
    result = await requestJson(context.config, `/v1/profiles/${encodeURIComponent(identifier)}`, {
      method: 'DELETE', token: context.token, timeoutMs: 30_000
    });
  } else if (action === 'open' || action === 'close') {
    result = await requestJson(context.config, `/v1/profiles/${encodeURIComponent(identifier)}/actions`, {
      method: 'POST', body: { action }, token: context.token,
      timeoutMs: action === 'open' ? PROFILE_ACTION_TIMEOUT_MS : 45_000
    });
  } else {
    throw cliError('UNKNOWN_COMMAND', `Unknown profiles command: ${action}`);
  }
  emit(result, json);
  return result;
}

async function filesCommand(taskId, options, json) {
  if (!taskId) throw cliError('TASK_ID_REQUIRED', 'files requires TASK_ID');
  const offset = parseIntegerOption(options.offset ?? 0, {
    name: '--offset', minimum: 0, maximum: Number.MAX_SAFE_INTEGER
  });
  const maxBytes = parseIntegerOption(options['max-bytes'] ?? 262144, {
    name: '--max-bytes', minimum: 1, maximum: 4 * 1024 * 1024
  });
  const limit = parseIntegerOption(options.limit ?? 10_000, {
    name: '--limit', minimum: 1, maximum: 10_000
  });
  const context = await apiContext(options);
  if (options.read && !json) {
    let currentOffset = offset;
    let result;
    do {
      result = await requestJson(
        context.config,
        `/v1/tasks/${encodeURIComponent(taskId)}/artifacts?path=${encodeURIComponent(options.read)}&offset=${currentOffset}&maxBytes=${maxBytes}`,
        { token: context.token }
      );
      process.stdout.write(Buffer.from(result.artifact.data, 'base64'));
      if (!result.artifact.eof && result.artifact.nextOffset <= currentOffset) {
        throw cliError('INVALID_ARTIFACT_RESPONSE', 'Manager did not advance the artifact read offset');
      }
      currentOffset = result.artifact.nextOffset;
    } while (!result.artifact.eof);
    return result;
  }

  const query = options.read
    ? `?path=${encodeURIComponent(options.read)}&offset=${offset}&maxBytes=${maxBytes}`
    : `?offset=${offset}&limit=${limit}`;
  const result = await requestJson(
    context.config,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifacts${query}`,
    { token: context.token }
  );
  if (options.read) {
    emit(result, json);
  } else {
    emit(result.truncated && result.nextOffset !== null
      ? {
          ...result,
          nextAction: `Run taskmaster files ${taskId} --offset ${result.nextOffset} to read the next page.`
        }
      : result, json);
  }
  return result;
}
