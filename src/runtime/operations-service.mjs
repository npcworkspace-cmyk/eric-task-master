import path from 'node:path';
import { createHash } from 'node:crypto';
import { OperationsStore, operationId, safeOperationsValue } from '../lib/operations-store.mjs';
import { createRuntimeMetrics } from './runtime-metrics.mjs';
import { assertAuthorized, fingerprint, opsError, selectMode, validateAuthorization, operationAuthorization, verifiedPageRead } from '../lib/operations-contracts.mjs';
import { actionHasEffect, MAX_BATCH_ACTIONS, normalizeOperationsCommand, sameDocument, validateAgentActionShape, AGENT_PAGE_COMMANDS } from '../lib/operations-actions.mjs';
import { scheduleDue, validateSchedule } from '../lib/operations-scheduler.mjs';
import { dispatchHost } from '../lib/host-dispatch.mjs';
import { validateTransport } from './single-send-transport.mjs';
import { normalizeGoalPlan } from './agent-goal.mjs';
import { compactOperationsReply } from '../lib/operations-reply.mjs';
import { hashSiteSkillName, siteSkillReadTemplate, siteSkillRoute } from '../lib/agent-site-skills.mjs';
import { createApproachTracker, contiguousApproaches } from '../lib/agent-approach.mjs';
import { inferReadPath } from '../lib/agent-review-path.mjs';
import { cleanInformationURL } from '../lib/agent-public-url.mjs';

const READ_KINDS = new Set(['observe', 'wait', 'screenshot', 'tabs', 'select-tab', 'reconcile', ...AGENT_PAGE_COMMANDS]);
const POSSIBLE_WRITE = new Set(['click', 'fill', 'type', 'key', 'select', 'set-checked', 'drag', 'upload', 'upload-chooser', 'drop-files', 'paste-image', 'paste-content']);
const LOCAL_RECEIPT_ACTIONS = new Set(['click', 'hover', 'fill', 'type', 'key', 'select', 'scroll', 'drag', 'navigate', 'back', 'forward', 'reload', 'new-tab', 'close-tab']);
function localReceiptAction(record, actionId, kind) {
  const original = record?.envelope.kind === 'batch' && record.envelope.payload?.actions?.find((item) => item.actionId === actionId);
  if (!record?.delivered || !original || original.effect !== false || !LOCAL_RECEIPT_ACTIONS.has(original.type) || original.transport || original.interaction || kind !== (original.kind || original.type)) throw opsError('INVALID_LOCAL_RECEIPT', 'Local receipts require an originally reserved non-effect primitive', 409);
  return original;
}
const find = (data, id) => {
  const operation = data.operations.find((item) => item.id === id);
  if (!operation) throw opsError('OPERATION_NOT_FOUND', 'Operation was not found', 404);
  return operation;
};
const timestamp = (now) => new Date(now()).toISOString();
const socialKey = (accountId, resourceId, interaction, content) => fingerprint({ accountId, resourceId, replyToId: interaction.replyToId, content: content.trim() });
function validateBudgets(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((limit) => limit !== null && (!Number.isFinite(limit) || limit < 0))) throw opsError('INVALID_BUDGET', 'Budget limits must be nonnegative finite numbers or null');
  return structuredClone(value);
}
function documentEpoch(pageVersion) {
  const parts = typeof pageVersion === 'string' ? pageVersion.split(':') : [];
  return parts.length >= 3 ? parts.slice(1, -1).join(':') : null;
}

export function operationsReplyDetail(value = 'compact', command) {
  const detail = command?.payload?.detail ?? command?.payload?.observation?.detail ?? value ?? 'compact';
  if (!['compact', 'full'].includes(detail)) throw opsError('INVALID_REPLY_DETAIL', 'Reply detail must be compact or full');
  return detail;
}
const unresolved = (item) => item.effect !== false && ['initiated', 'unknown'].includes(item.status);
const unresolvedInfo = (item) => ({ actionId: item.actionId, commandId: item.commandId, kind: item.kind,
  accountId: item.accountId, resourceId: item.resourceId, status: item.status, authorizationVersion: item.authorizationVersion,
  pageId: item.pageId, pageVersion: item.pageVersion, expected: item.expected, evidenceRef: item.evidenceRef || null });
const commandReceiptInfo = (item) => ({ commandId: item.commandId, status: item.status,
  ...(Object.hasOwn(item, 'reply') ? { reply: item.reply } : {}), ...(Object.hasOwn(item, 'replyRef') ? { replyRef: item.replyRef } : {}) });
function operationInfo(operation) {
  return { id: operation.id, taskId: operation.taskId, status: operation.status, mode: operation.mode,
    ...(operation.mapManaged && {mapManaged:true}),
    ...(operation.direct && {direct:true}),
    ...(operation.profileDispatch ? { profileDispatch: operation.profileDispatch } : {}),
    browserSelection: operation.browserSelection ? { kind: operation.browserSelection.kind, profileId: operation.browserSelection.profileId, provider: operation.browserSelection.provider } : undefined,
    ...(operation.profileName ? { profileName: operation.profileName } : {}),
    cursorEnabled: operation.cursorEnabled ?? operation.mode === 'operations', cursorApplyState: operation.cursorApplyState || 'initial',
    cursorRequested: operation.cursorRequested ?? operation.cursorEnabled ?? operation.mode === 'operations',
    ...(operation.cursorApplyError ? { cursorApplyError: operation.cursorApplyError } : {}), manualLock: operation.manualLock,
    currentStep: operation.currentStep, pending: operation.pending, nextTrigger: operation.nextTrigger,
    ...(operation.verificationLock ? { verificationLock: operation.verificationLock } : {}),
    authorizationVersion: operation.authorization.version, authorizationScope: operation.authorization.scope, authorizationLimits: operation.authorization.limits,
    accountId: operation.authorization.accountId,
    authorizationExpiresAt: operation.authorization.expiresAt, authorizationRevokedAt: operation.authorization.revokedAt,
    pauseReason: operation.pauseReason || null, ...(operation.error ? { error: operation.error } : {}),
    budgets: operation.budgets, counters: operation.counters };
}
const taskInfo = (task) => task ? { id: task.id, state: task.state, waiting: task.waiting, error: task.error,
  ...(task.cleanup ? { cleanup: task.cleanup } : {}),
  ...(task.profileId ? { profileId: task.profileId } : {}), ...(task.profileName ? { profileName: task.profileName } : {}) } : null;
function compactWire(value, { id = value.operationId || value.id, commandId = value.commandId || value.command?.commandId, event = false, maxChars, direct } = {}) {
  try { return compactOperationsReply(value, { maxChars, direct }); }
  catch (error) {
    // Formatting is after execution/commit. Never turn a real receipt into an
    // ordinary rejected request that could encourage replay under a fresh ID.
    const command = value.command || value;
    const after = event ? Math.max(0, Number(value.sequence) - 1) : null;
    const pointer = event ? `/v1/operations/${encodeURIComponent(id)}/events?after=${after}&detail=full` :
      `/v1/operations/${encodeURIComponent(id)}?${commandId ? `commandId=${encodeURIComponent(commandId)}&` : ''}detail=full`;
    const identity = {}, missing = [];
    const small = (source, target, key, field = key) => {
      if (!Object.hasOwn(source, key)) return;
      const current = source[key];
      if (current === null || typeof current === 'boolean' || typeof current === 'number' && Number.isFinite(current) || typeof current === 'string' && current.length <= 256) target[key] = current;
      else if (current !== undefined) missing.push(field);
    };
    for (const key of ['profileName', 'authorizationVersion', 'authorizationScope', 'accountId', 'authorizationExpiresAt', 'authorizationRevokedAt']) small(value, identity, key);
    if (value.browserSelection) {
      const selected = {}; small(value.browserSelection, selected, 'kind', 'browserSelection.kind'); small(value.browserSelection, selected, 'profileId', 'browserSelection.profileId');
      if (Object.keys(selected).length) identity.browserSelection = selected;
    }
    if (value.task) {
      const selected = {}; small(value.task, selected, 'profileId', 'task.profileId'); small(value.task, selected, 'profileName', 'task.profileName');
      if (Object.keys(selected).length) identity.task = selected;
    }
    if (value.authorizationLimits !== undefined) {
      if (JSON.stringify(value.authorizationLimits).length <= 512) identity.authorizationLimits = value.authorizationLimits;
      else missing.push('authorizationLimits');
    }
    return { ...(error.compactReceipt || {}), ...(event ? { id: value.id, sequence: value.sequence, type: value.type, priority: value.priority, state: value.state, summary: value.summary } : {}),
      ...identity, ...(missing.length ? { missingContext: { fields: missing, fullReadRequired: true } } : {}),
      operationId: id, ...(commandId ? { commandId } : {}), status: command.reply?.status || command.status || value.status,
      ...(value.operationStatus || value.command ? { operationStatus: value.operationStatus || value.status } : {}),
      ...(value.pending !== undefined ? { pending: value.pending } : {}), ...(value.manualLock !== undefined ? { manualLock: value.manualLock } : {}),
      ...(value.pauseReason ? { pauseReason: value.pauseReason } : {}), ...(value.storageFailure ? { storageFailure: value.storageFailure } : {}),
      ...(value.reason ? { outcomeReason: value.reason } : {}),
      ...(value.unresolvedActions ? { unresolvedActions: value.unresolvedActions.map((item) => ({ actionId: item.actionId, commandId: item.commandId, status: item.status,
        authorizationVersion: item.authorizationVersion, pageId: item.pageId, pageVersion: item.pageVersion })) } : {}),
      needsDecision: true, reason: error.code === 'CONTEXT_INSUFFICIENT' ? 'OUTPUT_CONTEXT_INSUFFICIENT' : 'OUTPUT_FORMAT_FAILED', fullReceiptRequired: true,
      fullReceipt: { method: 'GET', path: pointer, command: event ? `ops events ${id} --after ${after} --detail full` : `ops get ${id}${commandId ? ` --command ${commandId}` : ''} --detail full` } };
  }
}
function receiptReadError(error, id, record, context = {}) {
  const code = typeof error.code === 'string' ? error.code : 'COMMAND_RECEIPT_READ_FAILED';
  const receipt = safeOperationsValue({ operationId: id, commandId: record.commandId, status: record.status,
    statusSource: context.statusSource || 'committed-command-metadata',
    ...(context.taskId ? { taskId: context.taskId } : {}), ...(context.status ? { operationStatus: context.status } : {}),
    ...(context.pending !== undefined ? { pending: context.pending } : {}), ...(context.manualLock !== undefined ? { manualLock: context.manualLock } : {}),
    ...(context.pauseReason ? { pauseReason: context.pauseReason } : {}),
    ...(context.unresolvedActions ? { unresolvedActions: context.unresolvedActions.map((item) => ({ actionId: item.actionId, commandId: item.commandId,
      status: item.status, authorizationVersion: item.authorizationVersion, pageId: item.pageId, pageVersion: item.pageVersion })), unresolvedActionCount: context.unresolvedActions.length } : {}),
    needsDecision: true, reason: 'COMMAND_RECEIPT_UNAVAILABLE', receiptUnavailable: true, evidenceAvailable: false,
    storageFailure: { code, message: 'Stored command evidence cannot currently be read; its absence is not proof that the command was not executed' },
    storageRecovery: { required: true, requiresOwnerRecovery: true, automationMayProceed: false, retryCommand: false,
      operationId: id, commandId: record.commandId, code, instruction: 'Retain the current state and recover its original evidence before further automation; do not submit the command again' } });
  // Preserve the original storage error code for read-only/full APIs. POST
  // presentation uses this bounded receipt without changing persisted truth.
  error.operationReceipt = receipt;
  error.details = { ...(error.details && typeof error.details === 'object' ? error.details : {}), operationReceipt: receipt };
  return error;
}

function goalLabel(goal) {
  return String(goal || '').replace(/[\p{Cc}]+/gu, ' ').trim().slice(0,160).replace(/[\uD800-\uDBFF]$/u,'');
}
export async function createOperationsService({ stateDir, taskService, profileStore, now = Date.now, tickMs = 500, hostDispatch = dispatchHost, storeOptions = {}, onBrowseReceipt, shortcutTarget, operationMap, runtimeMetrics = createRuntimeMetrics() }) {
  const mapCommits = new Map();
  const store = await new OperationsStore({ stateDir: path.join(stateDir, 'operations'), now, ...storeOptions,
    journalOptions:{ ...storeOptions.journalOptions, runtimeMetrics } }).init();
  await store.recover();
  let closed = false; let ticking = false; let tickFinished = Promise.resolve(); let finishTick = () => {};
  let timer, nextTimerAt = Infinity, ipcRetryAt = Infinity, wakeRevision = 0;
  let scheduledWake = { revision: 0, deadline: Infinity, retryIPC: false };
  const dispatching = new Set(); const redispatch = new Set(); const listeners = new Map();
  const poolStarts = new Set();
  const cancelPoolStarts = () => { for (const controller of poolStarts) controller.abort(); };
  store.onCapacity = async (paused) => {
    try { for (const operation of paused) await taskService.operationControl?.(operation.taskId, { action: 'pause', reason: 'OPERATIONS_STORAGE_LIMIT' }); }
    finally { if (!closed) await refreshWake().catch(() => {}); }
  };
  // Only wake the owning operation and unscoped event listeners. Shutdown
  // and fencing still wake every waiter, regardless of ownership.
  const notify = id => {
    for (const [listener, owner] of listeners) if (!id || !owner || owner === id) listener();
  };
  function addEvent(data, operation, value) {
    const dedupeKey = String(value.dedupeKey || `${value.type}:${value.commandId || ''}`);
    const previous = data.events.find((event) => event.operationId === operation.id && event.dedupeKey === dedupeKey && event.state !== 'handled');
    if (previous) return previous;
    data.eventSequence = (data.eventSequence || 0) + 1;
    const event = { ...safeOperationsValue(value), id: operationId('event'), sequence: data.eventSequence, operationId: operation.id, dedupeKey,
      type: value.type || 'decision', priority: value.priority || 'normal', createdAt: timestamp(now),
      expiresAt: value.expiresAt || operation.authorization.expiresAt, state: 'pending', attempts: 0,
      summary: String(value.summary || value.type || 'Decision required').slice(0, 2000), nextAttemptAt: now() };
    data.events.push(event); notify(operation.id); return event;
  }
  function checkBudget(operation, { host = false, admission = false } = {}) {
    const limits = operation.budgets;
    const counters = operation.counters;
    const exceeded = (admission && limits.maxRuns != null && counters.runs >= limits.maxRuns) ||
      (limits.maxDurationMs != null && now() - Date.parse(operation.createdAt) >= limits.maxDurationMs) ||
      (host && limits.maxHostCalls != null && counters.hostCalls >= limits.maxHostCalls) ||
      ['inputTokens', 'outputTokens', 'cost'].some((name) => limits[name] != null && (counters[name] == null || counters[name] >= limits[name]));
    if (exceeded) throw opsError('OPERATION_BUDGET_EXCEEDED', 'Operation budget reached or requested usage is unobservable', 409);
  }
  function pausedRejection(operation, error) {
    operation.status = 'paused'; operation.pauseReason = { code: error.code, message: error.message, at: timestamp(now) };
    return { operationRejected: { code: error.code, message: error.message, statusCode: error.statusCode || 409 }, taskId: operation.taskId };
  }
  async function rejectAfterPersistence(result) {
    if (!result?.operationRejected) return result;
    await taskService.operationControl?.(result.taskId, { action: 'pause', reason: result.operationRejected.code });
    throw opsError(result.operationRejected.code, result.operationRejected.message, result.operationRejected.statusCode);
  }
  async function get(id, { commandId = null, detail = 'full' } = {}) {
    operationsReplyDetail(detail);
    const compact = detail === 'compact';
    const data = await store.project((data) => {
      const operation = find(data, id), commands = data.commands.filter((item) => item.operationId === id);
      const actions = data.actions.filter((item) => item.operationId === id);
      const selected = commandId ? commands.filter((item) => item.commandId === commandId) : compact ? commands.filter((item) => item.commandId === operation.pending || item === commands.at(-1)) : commands;
      return { operation: compact ? operationInfo(operation) : operation, commands: compact && !commandId ? selected.map((item) => ({
        commandId: item.commandId, status: item.status, delivered: item.delivered, replyAvailable: Boolean(item.reply || item.replyRef),
        fullEvidence: `ops get ${id} --command ${item.commandId} --detail full`
      })) : commandId ? selected.map(commandReceiptInfo) : selected,
        actions: commandId || compact ? actions.filter(unresolved).map(unresolvedInfo) : actions,
        records: commandId || compact ? [] : data.records.filter((item) => item.operationId === id), storageFailure: data.storageFailure,
        completedActionCount: actions.filter((item) => !['initiated', 'unknown'].includes(item.status)).length,
        ...(commandId && !compact && operation.localExploration && { exploration: {
          directory:selected[0]?.envelope?.kind==='find' && selected[0].envelope.payload?.directory===true,
          clicks:commands.filter(c=>c.envelope?.payload?.actions?.some(a=>a.type==='click')).length,
          current:operation.currentStep===commandId && commands.at(-1)?.commandId===commandId,
          authorized:operation.authorization.scope==='profile' && operation.browserSelection.provider==='chrome' &&
            operation.authorization.version===1 && operation.authorization.origins.length===1 &&
            !operation.identity && !operation.verificationLock && !operation.authorization.revokedAt,
          origin:operation.authorization.origins[0], count:commands.length
        }}),
        otherCommandCount: commands.length - selected.length,
        businessRecordCount: data.records.filter((item) => item.operationId === id).length };
    });
    const operation = data.operation;
    if (!compact || commandId) {
      try { data.commands = await store.hydrateCommands(data.commands); }
      catch (error) {
        if (commandId && data.commands[0]) throw receiptReadError(error, id, data.commands[0], { ...operation, unresolvedActions: data.actions });
        throw error;
      }
    }
    const task = operation.taskId ? await taskService.get(operation.taskId).catch(() => null) : null;
    if (commandId) {
      const command = data.commands[0];
      if (!command) throw opsError('COMMAND_NOT_FOUND', 'Command was not found', 404);
      const result = { id, taskId: operation.taskId, ...(!compact ? { goal: operation.goal } : {}),
        ...(data.exploration && {exploration:data.exploration}),
        status: operation.status, mode: operation.mode, cursorEnabled: operation.cursorEnabled ?? operation.mode === 'operations',
        ...(compact ? { browserSelection: operation.browserSelection, authorizationScope: operation.authorizationScope, authorizationLimits: operation.authorizationLimits,
          ...(operation.profileName ? { profileName: operation.profileName } : {}) } : {}),
        cursorApplyState: operation.cursorApplyState || 'initial', cursorRequested: operation.cursorRequested ?? operation.cursorEnabled ?? operation.mode === 'operations', manualLock: operation.manualLock,
        authorizationVersion: compact ? operation.authorizationVersion : operation.authorization.version, accountId: compact ? operation.accountId : operation.authorization.accountId,
        ...(!compact ? { resourceIds: operation.authorization.resourceIds } : {}),
        pending: operation.pending, pauseReason: operation.pauseReason || null, storageFailure: data.storageFailure || null,
        task: taskInfo(task),
        command: { commandId: command.commandId, status: command.status, reply: command.reply || null },
        unresolvedActions: data.actions, ...(compact ? { unresolvedActionCount: data.actions.length } : {}),
        omitted: { completedActionCount: data.completedActionCount,
          otherCommandCount: data.otherCommandCount,
          businessRecordCount: data.businessRecordCount, fullEvidence: `ops get ${id} --detail full` } };
      return compact ? compactWire(result, { id, commandId, direct:operation.direct }) : result;
    }
    if (compact) return compactWire({ ...operation, task: taskInfo(task),
      storageFailure: data.storageFailure || null, unresolvedActions: data.actions, unresolvedActionCount: data.actions.length,
      commands: data.commands,
      omitted: { completedActionCount: data.completedActionCount, otherCommandCount: data.otherCommandCount, businessRecordCount: data.businessRecordCount, fullEvidence: `ops get ${id} --detail full` } }, { id });
    return { ...operation, task, storageFailure: data.storageFailure || null, actions: data.actions,
      commands: data.commands, records: data.records,
      hostCapability: operation.hostAdapter ? 'configured-adapter-unverified-native-host' : 'active-wait-only; session-ended/app-closed adapter-required' };
  }
  // Project only the decision metadata, never hydrate page contents or wake a Worker.
  async function handoff(id) {
    const snapshot = await store.project(data => {
      const counts = new Map(), last = new Map();
      for (const item of data.actions) if (unresolved(item)) counts.set(item.operationId, (counts.get(item.operationId) || 0) + 1);
      for (const item of data.commands) last.set(item.operationId, item);
      const all = id == null ? data.operations.filter(op => !['stopped', 'failed', 'revoked'].includes(op.status) || counts.has(op.id)) : [find(data, id)];
      const selected = all.slice(-24).reverse();
      return { omitted: all.length - selected.length, sessions: selected.map(op => {
        const latest = last.get(op.id);
        const blocked = data.storageFailure || op.authorization.revokedAt || Date.parse(op.authorization.expiresAt) <= now();
        return { id: op.id, taskId: op.taskId, profileId: op.browserSelection.profileId, provider: op.browserSelection.provider,
          ...(op.mapManaged && {mapManaged:true}),
          ...(op.profileDispatch ? { profileDispatch: op.profileDispatch } : {}),
          profileName: op.profileName, goal: (op.goal || '').slice(0, 160), status: op.status, updatedAt: op.updatedAt,
          lastCommandId: latest?.commandId ?? null, lastStatus: latest?.status ?? null, pending: op.pending,
          ...(op.authorization.scope === 'profile' && !op.mapManaged && { collectionBatch: true }),
          ...(op.collectionBlocked && { collectionBlocked: op.collectionBlocked }),
          unresolvedActionCount: counts.get(op.id) || 0, manualLock: op.manualLock, verificationRequired: Boolean(op.verificationLock),
          next: counts.has(op.id) || op.status === 'reconcile-required' ? 'reconcile' :
            blocked || op.verificationLock || op.manualLock || op.status !== 'running' ? 'inspect' : op.pending ? 'wait' :
            latest && latest.status !== 'confirmed' ? 'inspect-receipt' : 'observe' };
      }) };
    });
    await Promise.all(snapshot.sessions.map(async row => {
      const task = row.taskId && await taskService.get(row.taskId).catch(() => null);
      row.taskState = task?.state ?? 'unavailable';
      if (task?.cleanup) row.cleanup = task.cleanup;
      if (task?.error) row.taskError = task.error.code;
      if (['observe', 'wait'].includes(row.next) && (!task || ['error', 'stopped', 'finished'].includes(task.state))) row.next = 'inspect';
      if (row.next === 'observe' && task?.state === 'queued') row.next = 'wait';
    }));
    return snapshot;
  }
  async function start(body = {}, { detail = 'full', signal } = {}) {
    operationsReplyDetail(detail);
    if (closed) throw opsError('OPERATIONS_CLOSED', 'Operations service is closing', 503);
    if (body.commandLimit !== undefined && (!Number.isSafeInteger(body.commandLimit) || body.commandLimit < 1 || body.commandLimit > 100)) {
      throw opsError('INVALID_COMMAND', 'commandLimit must be an integer from 1 to 100');
    }
    const browserSelection = body.browserSelection;
    if (body.profilePool !== undefined) {
      if (body.profileId !== undefined || body.profile !== undefined || browserSelection !== undefined) {
        throw opsError('PROFILE_SELECTION_CONFLICT', 'Use either a fixed Profile or an authorized local Profile pool');
      }
      if (body.identity != null || body.authorization?.accountId != null || body.authorization?.scope != null && body.authorization.scope !== 'profile' ||
          body.siteSkillScope === 'public' || body.businessContext != null || body.businessKind != null && body.businessKind !== 'general' ||
          body.singleSendTransport || body.effectPolicy === 'prepared' || body.hostAdapter || body.schedule) {
        throw opsError('PROFILE_POOL_SCOPE', 'Use a fixed Profile for account-bound work, effects, scheduled jobs or public learning');
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
      poolStarts.add(controller);
      let reservation, result;
      try {
        reservation = await taskService.reserveProfilePool(body.profilePool, body.profileWaitMs, controller.signal);
        if (closed || controller.signal.aborted) throw opsError('PROFILE_POOL_CANCELLED', 'Profile selection cancelled', 409);
        result = await startOnProfile(body, detail, reservation.profile, reservation.profileDispatch);
        return result;
      } finally {
        poolStarts.delete(controller);
        signal?.removeEventListener('abort', cancel);
        reservation?.release(result?.taskId);
      }
    }
    if (body.profileWaitMs !== undefined) throw opsError('INVALID_PROFILE_POOL', 'profileWaitMs requires profilePool');
    if (browserSelection && browserSelection.kind !== 'profile') throw opsError('INVALID_BROWSER_SELECTION', 'Task Master uses its own Profiles; select profileId or use the saved default');
    if (new Set([body.profileId, body.profile, browserSelection?.profileId].filter((value) => value != null)).size > 1) {
      throw opsError('PROFILE_SELECTION_CONFLICT', 'Conflicting Profile selections; choose exactly one Profile');
    }
    const profileIdentifier = body.profileId || body.profile || browserSelection?.profileId;
    const profile = profileIdentifier ? await profileStore.get(profileIdentifier) : await profileStore.getDefault?.();
    if (!profile) throw opsError('DEFAULT_PROFILE_REQUIRED', 'Choose an existing Task Master Profile or set its default in the Dashboard', 409);
    return startOnProfile(body, detail, profile);
  }
  async function startOnProfile(body, detail, profile, profileDispatch) {
    if (body.localExploration === true && profile.bitProfileId) {
      throw opsError('LOCAL_EXPLORATION_REQUIRED', 'Information exploration requires a local Chrome Profile');
    }
    const authorization = operationAuthorization(body.authorization, profile.id, now());
    if (body.effectPolicy !== undefined && !['standard', 'prepared'].includes(body.effectPolicy)) {
      throw opsError('INVALID_EFFECT_POLICY', 'The effect policy is standard or prepared');
    }
    const siteSkillScope = body.siteSkillScope ?? 'private';
    if (body.mapManaged !== undefined && (body.mapManaged !== true || !operationMap || authorization.scope !== 'profile' ||
        authorization.origins.length !== 1 || !cleanInformationURL(authorization.origins[0]+'/',authorization.origins[0]) ||
        siteSkillScope !== 'private' || body.identity || body.singleSendTransport || body.effectPolicy === 'prepared' ||
        body.hostAdapter || body.schedule || body.localExploration || body.businessContext || body.businessKind && body.businessKind !== 'general')) {
      throw opsError('INVALID_MAP_SCOPE', 'Managed maps require one public origin and a general Profile');
    }
    if (body.autoLearn !== undefined && (typeof body.autoLearn !== 'boolean' ||
        body.autoLearn && (siteSkillScope !== 'private' || authorization.scope !== 'profile' || body.identity ||
          body.businessKind && body.businessKind !== 'general'))) {
      throw opsError('INVALID_AUTO_LEARN', 'Automatic learning is a boolean for private general Profile reads only');
    }
    if (!['private', 'public'].includes(siteSkillScope)) throw opsError('INVALID_SITE_SKILL_SCOPE', 'Site Skill scope must be public or private');
    if (siteSkillScope === 'public' && (authorization.origins.includes('*') ||
        authorization.allowedActions.some((type) => !['navigate', 'read', 'locate', 'wait', 'scroll', 'new-tab', 'close-tab', 'back', 'forward', 'reload'].includes(type)))) {
      throw opsError('PUBLIC_SITE_SKILL_REQUIRES_READ_ONLY', 'Public learning requires explicitly authorized origins and only read-only actions');
    }
    if (profile.bitProfileId && body.singleSendTransport) throw opsError('BIT_TRANSPORT_UNSUPPORTED', 'Browser-wide transport controls cannot be used on a shared BitBrowser Profile');
    authorization.id = operationId('auth'); authorization.version = 1; authorization.grantedAt = timestamp(now); authorization.revokedAt = null;
    const selected = selectMode({ modePolicy: profile.modePolicy || 'auto', mode: body.mode, skillMode: body.skillMode, intent: body.intent || 'waiting' });
    if (body.hostAdapter && (!path.isAbsolute(body.hostAdapter.executable || '') || !Array.isArray(body.hostAdapter.args))) throw opsError('INVALID_HOST_ADAPTER', 'Host adapter requires an explicit absolute executable and argument array');
    const budgets = validateBudgets(body.budgets);
    if (body.showCursor !== undefined && typeof body.showCursor !== 'boolean') throw opsError('INVALID_CURSOR_PREFERENCE', 'showCursor must be a boolean');
    if (body.showWindow !== undefined && (typeof body.showWindow !== 'boolean' || profile.bitProfileId)) {
      throw opsError('INVALID_WINDOW_PREFERENCE', 'showWindow is a boolean for local Chrome only; BitBrowser manages its own windows');
    }
    if (body.singleSendTransport !== undefined && typeof body.singleSendTransport !== 'boolean') throw opsError('INVALID_TRANSPORT_POLICY', 'singleSendTransport must be an explicit boolean');
    const operation = { id: operationId(), taskId: null, goal: String(body.goal || '').slice(0, 2000), businessKind: body.businessKind || 'general',
      ...(body.direct === true && { direct: true }),
      ...(body.autoLearn && { autoLearn:true }),
      ...(body.mapManaged && { mapManaged:true }),
      ...(body.localExploration===true && { localExploration:true }),
      browserSelection: { kind: 'profile', profileId: profile.id, provider: profile.bitProfileId ? 'bitbrowser' : 'chrome' },
      ...(profileDispatch ? { profileDispatch } : {}),
      ...(profile.name ? { profileName: profile.name } : {}), authorization, ...selected, siteSkillScope, modePolicy: profile.modePolicy || 'auto', manualLock: false,
      currentStep: null, completedActionIds: [], pending: null, nextTrigger: null, decisionSummary: '', status: 'running',
      budgets, counters: { runs: 0, hostCalls: 0, inputTokens: null, outputTokens: null, cost: null, retries: 0 },
      cursorEnabled: body.showCursor ?? selected.mode === 'operations', singleSendTransport: body.singleSendTransport === true,
      identity: body.identity || null, runtimeOptions: { effectPolicy: body.effectPolicy || 'standard', singleSendTransport: body.singleSendTransport === true, businessContext: body.businessContext, commandLimit: body.commandLimit, safetyConditions: body.safetyConditions, ...(body.showCursor === undefined ? {} : { showCursor: body.showCursor }) },
      schedule: validateSchedule(body.schedule), hostAdapter: body.hostAdapter || null, createdAt: timestamp(now), updatedAt: timestamp(now) };
    if (body.showWindow === true) operation.runtimeOptions.showWindow = true;
    if (shortcutTarget && operation.localExploration && operation.autoLearn && operation.goal.trim() &&
        typeof body.explorationStart==='string' && URL.canParse(body.explorationStart) &&
        authorization.origins.length===1 && authorization.origins[0]===new URL(body.explorationStart).origin) {
      const target=await shortcutTarget(profile.id,operation.goal,body.explorationStart).catch(()=>null);
      if (target) operation.runtimeOptions.shortcut=target;
    }
    await store.update((data) => { data.operations.push(operation); });
    try {
      const task = await taskService.createOperation({ profileId: profile.id, label: body.label || goalLabel(operation.goal) || 'Operations session',
        input: { ...operation.runtimeOptions, showCursor: operation.cursorEnabled, operationId: operation.id, businessKind: operation.businessKind, authorization, identity: operation.identity, browserSelection: operation.browserSelection, mode: operation.mode, initialUrl: body.initialUrl },
        mode: operation.mode, modeReason: operation.reason, outputBudget: body.outputBudget || {}, timeoutMs: body.timeoutMs ?? null });
      const stoppedDuringStart = await update((data) => {
        const current = find(data, operation.id); current.taskId = task.id;
        return ['stopped', 'revoked'].includes(current.status);
      });
      if (stoppedDuringStart) await taskService.stop(task.id);
      return get(operation.id, { detail });
    } catch (error) {
      await update((data) => { const item = find(data, operation.id); if (!['stopped', 'revoked'].includes(item.status)) item.status = 'failed'; item.error = { code: error.code, message: error.message }; });
      throw error;
    }
  }
  async function waitCommand(id, commandId, waitMs = 30000, { detail = 'full' } = {}) {
    operationsReplyDetail(detail);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw opsError('INVALID_COMMAND_WAIT', 'Command wait must be 0-30000 milliseconds');
    const deadline = Date.now() + waitMs;
    const read = () => store.project((data) => {
      const operation = find(data, id), command = store.findCommand(data, id, commandId);
      if (!command) throw opsError('COMMAND_NOT_FOUND', 'Command was not found', 404);
      return { taskId: operation.taskId, direct: operation.direct, status: operation.status, pending: operation.pending, pauseReason: operation.pauseReason || null,
        storageFailure: data.storageFailure || null, manualLock: operation.manualLock,
        command: commandReceiptInfo(command),
        unresolvedActions: data.actions.filter((item) => item.operationId === id && unresolved(item)).map(unresolvedInfo) };
    });
    let snapshot = await read();
    while (snapshot.command.status === 'pending' && !snapshot.command.reply && !snapshot.command.replyRef && !closed && Date.now() < deadline) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); listeners.delete(done); resolve(); };
        const timer = setTimeout(done, Math.max(1, deadline - Date.now()));
        listeners.set(done, id);
        // A result can commit between the read above and listener registration.
        void store.project(data => {
          const item = store.findCommand(data, id, commandId);
          return !item || item.status !== 'pending' || Boolean(item.reply || item.replyRef);
        }).then(replied => { if (replied || closed) done(); }, done);
      });
      snapshot = await read();
    }
    if (snapshot.command.status !== 'pending') await mapCommits.get(id);
    try { snapshot.command = await store.hydrateCommand(snapshot.command); }
    catch (error) { throw receiptReadError(error, id, snapshot.command, snapshot); }
    const result = { ...snapshot.command.reply, commandId, operationId: id, taskId: snapshot.taskId,
      status: snapshot.command.reply?.status || snapshot.command.status, operationStatus: snapshot.status,
      pending: snapshot.pending, unresolvedActions: snapshot.unresolvedActions, unresolvedActionCount: snapshot.unresolvedActions.length, pauseReason: snapshot.pauseReason,
      ...(snapshot.manualLock ? { manualLock: true } : {}), ...(snapshot.storageFailure ? { storageFailure: snapshot.storageFailure } : {}) };
    return detail === 'compact' ? compactWire(result, { id, commandId, direct: snapshot.direct }) : result;
  }
  async function commandReply(id, record, { waitMs = 0, detail = 'full' } = {}) {
    operationsReplyDetail(detail);
    try {
      if (detail === 'full' && !waitMs) return await store.hydrateCommand(record);
      const result = await waitCommand(id, record.commandId, waitMs, { detail });
      return record.status === 'pending' && !waitMs ? { ...result, delivered: record.delivered } : result;
    } catch (error) {
      return error.operationReceipt || receiptReadError(error, id, record, { statusSource: record.status === 'pending' ? 'last-known-reservation' : 'committed-command-metadata' }).operationReceipt;
    }
  }
  async function command(id, body = {}, internal = false) {
    if (closed) throw opsError('OPERATIONS_CLOSED', 'Operations service is closing', 503);
    if (body?.operationId !== undefined && body.operationId !== id)
      throw opsError('OPERATION_MISMATCH', 'Command belongs to a different operation', 409);
    const guard = body?.sessionGuard;
    if (guard !== undefined) {
      if (!guard || typeof guard.taskId !== 'string' || !(guard.after === null || typeof guard.after === 'string') ||
          guard.collection !== undefined && typeof guard.collection !== 'boolean') {
        throw opsError('INVALID_SESSION_GUARD', 'Provide a taskId and the previous command ID or null');
      }
      body = { ...body }; delete body.sessionGuard;
    }
    body = normalizeOperationsCommand(body);
    if (body?.kind === 'plan') body.payload = normalizeGoalPlan(body.payload);
    if (!body || typeof body !== 'object') throw opsError('INVALID_COMMAND', 'Command must be a JSON object');
    if (!/^[A-Za-z0-9._:-]{1,160}$/u.test(body.commandId || '')) throw opsError('INVALID_COMMAND_ID', 'A stable commandId is required');
    if (![...READ_KINDS, 'batch', 'control'].includes(body.kind) || Buffer.byteLength(JSON.stringify(body)) > 128 * 1024) throw opsError('INVALID_COMMAND', 'Unknown or oversized command');
    if (body.kind === 'batch' && (!Array.isArray(body.payload?.actions) || !body.payload.actions.length || body.payload.actions.length > MAX_BATCH_ACTIONS)) throw opsError('INVALID_BATCH', `Batch must contain 1-${MAX_BATCH_ACTIONS} actions`);
    for (const action of body.kind === 'batch' ? body.payload.actions : body.kind === 'prepare' ? [body.payload?.action] : []) {
      validateAgentActionShape(action);
      if (action?.type === 'drop-files' && (Array.isArray(action.value) ? action.value : [action.value]).some((file) => safeOperationsValue(file) !== file)) {
        throw opsError('DROP_FILE_PATH_PRIVATE', 'A selected file path cannot be persisted literally; use an explicitly approved safe local file path');
      }
      if (action?.type !== 'paste-content') continue;
      if (safeOperationsValue(action.value) !== action.value) throw opsError('PASTE_CONTENT_PRIVATE', 'Paste content may contain credentials; enter it manually instead');
    }
    const candidateTaskId = await store.project((data) => find(data, id).taskId);
    const candidateTask = candidateTaskId && typeof taskService.get === 'function' ? await taskService.get(candidateTaskId).catch(() => null) : null;
    const candidateWaiting = candidateTask?.state === 'waiting' && candidateTask.waiting?.reason === 'operations-command' && typeof candidateTask.waiting.id === 'string';
    // Fence the entire admission/recreation interval, including queued
    // workers. A ready callback or retry tick can arrive before reattachment.
    let immediateDelivery, previousReceiptContext, createdReservation = false, ownsDispatch = !dispatching.has(id);
    if (ownsDispatch) dispatching.add(id);
    try {
    const result = await update((data) => {
      const operation = find(data, id);
      if (body.payload?.collectPage) {
        if (body.kind !== 'batch' || !guard?.collection || operation.authorization.scope !== 'profile') {
          throw opsError('INVALID_COLLECTION_PAGE', 'Page reads require a guarded live Profile collection');
        }
        const resourceId = body.payload.actions[0].value;
        assertAuthorized(operation, { kind: 'read', resourceId, origin: new URL(resourceId).origin }, now());
      }
      if (operation.mapManaged && !internal) {
        const entry = body.payload?.actions?.[0];
        const opening = guard?.after === null && body.commandId === 'open-page' && body.kind === 'batch' &&
          body.payload.actions.length === 1 && entry.type === 'navigate' && entry.effect === false &&
          Object.keys(entry).every(k => ['type','effect','value','actionId'].includes(k)) &&
          Object.keys(body.payload).every(k => ['actions','openProbe'].includes(k) ||
            ['preconditions','stopConditions','verify'].includes(k) && body.payload[k].length === 0) &&
          cleanInformationURL(entry.value, operation.authorization.origins[0]);
        if (!opening && !['observe','probe','find','tabs','screenshot','extract'].includes(body.kind)) {
          throw opsError('MAP_PLAN_REQUIRED', 'Managed session: use ops execute or choose; inspect with ops map', 409);
        }
      }
      if (body.kind === 'batch') for (const action of body.payload.actions) {
        if (operation.profileDispatch && (actionHasEffect(action) || action.interaction || action.preflightId)) {
          throw opsError('PROFILE_POOL_REQUIRES_BROWSE', 'Pool sessions are for local browsing; use an explicit Profile for external effects', 403);
        }
        if (operation.runtimeOptions?.effectPolicy === 'prepared' && (POSSIBLE_WRITE.has(action.type) || actionHasEffect(action)) &&
            (!actionHasEffect(action) || typeof action.preflightId !== 'string' || !/^proof_[a-f0-9]{32}$/u.test(action.preflightId))) {
          throw opsError('ACTION_PREFLIGHT_REQUIRED', 'This operation requires a current effect rehearsal before dispatch', 409);
        }
        if (operation.siteSkillScope === 'public' && (actionHasEffect(action) ||
            !['navigate', 'read', 'locate', 'wait', 'scroll', 'new-tab', 'close-tab', 'back', 'forward', 'reload'].includes(action.type))) {
          throw opsError('PUBLIC_SITE_SKILL_REQUIRES_READ_ONLY', 'Public learning sessions cannot perform write actions', 403);
        }
        const writes = !['read', 'locate', 'wait'].includes(action.type) && action.effect !== false;
        if (action.transport && !operation.singleSendTransport) throw opsError('TRANSPORT_NOT_ENABLED', 'Explicit singleSendTransport is required for transport guards');
        if (operation.singleSendTransport && writes) {
          if (!['click', 'fill', 'select', 'key'].includes(action.type)) throw opsError('TRANSPORT_ACTION_UNSUPPORTED', 'Explicitly mark non-effect navigation/scroll; only known JSON UI submissions can be guarded');
          validateTransport(action.transport, { origins: operation.authorization.origins });
        } else if (action.transport) throw opsError('INVALID_TRANSPORT_GUARD', 'Transport guards belong only to external-effect actions');
      }
      const previous = data.commands.find((item) => item.operationId === id && item.commandId === body.commandId);
      const hash = fingerprint(body);
      if (previous) {
        if (previous.fingerprint !== hash) throw opsError('COMMAND_ID_CONFLICT', 'commandId is already reserved for a different payload', 409);
        previousReceiptContext = { taskId: operation.taskId, status: operation.status, pending: operation.pending, manualLock: operation.manualLock, pauseReason: operation.pauseReason,
          unresolvedActions: data.actions.filter((item) => item.operationId === id && unresolved(item)).map(unresolvedInfo) };
        return previous;
      }
      if ((body.kind === 'batch' || body.kind === 'plan') && body.payload.outcome) {
        const goal = body.payload.outcome;
        const prior = data.commands.find(c => c.operationId === id &&
          (c.envelope?.kind === 'plan' || c.envelope?.kind === 'batch' && c.envelope.payload?.browse === true) &&
          c.envelope.payload.outcome?.id === goal.id);
        const definition = ({ timeoutMs, ...contract }) => fingerprint(contract);
        if (prior && definition(prior.envelope.payload.outcome) !== definition(goal)) {
          throw opsError('OUTCOME_CONFLICT', 'The original outcome is fixed for this operation. Change the route, not the evidence.', 409);
        }
      }
      if ((body.kind === 'plan' || body.kind === 'batch' && body.payload.browse === true) &&
          (operation.authorization.scope !== 'profile' || operation.singleSendTransport || operation.runtimeOptions?.effectPolicy === 'prepared' ||
           operation.status === 'reconcile-required' || data.actions.some(item => item.operationId === id && unresolved(item)))) {
        throw opsError('BROWSE_SCOPE_REQUIRED', 'Use browse only in a general Profile with no pending external effect or strict policy', 409);
      }
      if (guard?.collection && operation.collectionBlocked) throw opsError('LIVE_READ_REQUIRED', 'Verify a live read at the failed URL in its original tab first', 409);
      // Never bind an interactive ref to a replacement Worker, even on resume.
      if (operation.direct && (operation.taskId !== candidateTaskId ||
          !candidateTask || ['error', 'stopped', 'finished'].includes(candidateTask.state))) {
        throw opsError('LIVE_SESSION_CHANGED', 'The original browser ended; inspect its receipt before starting another session', 409);
      }
      if (guard && (operation.taskId !== guard.taskId || operation.taskId !== candidateTaskId ||
          !candidateTask || ['error', 'stopped', 'finished'].includes(candidateTask.state) ||
          operation.status !== 'running' || operation.manualLock || operation.verificationLock ||
          data.actions.some(item => item.operationId === id && unresolved(item)) ||
          (data.commands.findLast(item => item.operationId === id)?.commandId ?? null) !== guard.after)) {
        throw opsError('LIVE_SESSION_CHANGED', 'Inspect the original session before continuing this sequence', 409);
      }
      const dialogAcknowledgement = body.kind === 'control' && body.payload?.action === 'acknowledge-dialog';
      const inspectionBatch = operation.status === 'reconcile-required' && body.kind === 'batch' && !body.payload.actions.some(actionHasEffect);
      if (operation.status !== 'running' && !inspectionBatch && !(['reconcile-required', 'paused'].includes(operation.status) && (READ_KINDS.has(body.kind) || dialogAcknowledgement))) throw opsError('OPERATION_NOT_RUNNING', `Operation is ${operation.status}`, 409);
      assertAuthorized(operation, { ...body, kind: body.kind === 'batch' ? undefined : body.kind }, now());
      if (operation.manualLock && !READ_KINDS.has(body.kind) && body.kind !== 'control') throw opsError('MANUAL_TAKEOVER', 'Human owns this page; explicitly resume before automation', 409);
      if (operation.pending) throw opsError('COMMAND_IN_PROGRESS', 'One command is already reserved; retrieve its result before issuing another', 409);
      if (body.kind === 'batch' && body.payload.actions.some(actionHasEffect) && data.actions.some((item) => item.operationId === id && item.effect !== false && ['initiated', 'unknown'].includes(item.status))) throw opsError('RECONCILIATION_REQUIRED', 'Read back uncertain external effects before another effect; observation and non-effect actions remain available', 409);
      if (!READ_KINDS.has(body.kind) || operation.status === 'running') {
        try { checkBudget(operation, { admission: true }); }
        catch (error) { return pausedRejection(operation, error); }
      }
      const envelope = { schemaVersion: 1, ...safeOperationsValue(body), operationId: id, authorizationVersion: operation.authorization.version };
      const delivered = ownsDispatch && candidateWaiting && operation.taskId === candidateTaskId;
      const record = { operationId: id, commandId: body.commandId, fingerprint: hash, envelope, status: 'pending', delivered, createdAt: timestamp(now),
        ...(operation.autoLearn === true && { autoLearn:true, learningTask:operation.taskId, previousStep:operation.currentStep }),
        ...(guard?.collection && { collection: true }) };
      createdReservation = true;
      data.commands.push(record); operation.pending = body.commandId; operation.counters.runs += 1; operation.updatedAt = timestamp(now);
      if (delivered) immediateDelivery = { commandId: body.commandId, taskId: candidateTaskId, waitId: candidateTask.waiting.id };
      return record;
    }, body.commandId);
    await rejectAfterPersistence(result);
    if (!createdReservation) {
      // A stable ID is a receipt lookup, never permission to restart a stopped
      // Profile. Only its existing, undelivered reservation may be handed off.
      if (ownsDispatch) { ownsDispatch = false; releaseDispatch(id); }
      if (result.status === 'pending' && result.delivered !== true) await deliver(id);
      try { return await store.hydrateCommand(result); }
      catch (error) { throw receiptReadError(error, id, result, previousReceiptContext); }
    }
    if (immediateDelivery) { await deliverReserved(id, immediateDelivery); return result; }
    const current = await store.project((data) => ({ operations: data.operations.filter((item) => item.id === id),
      actions: data.actions.filter((item) => item.operationId === id && item.effect !== false && ['initiated', 'unknown'].includes(item.status)) })); const operation = find(current, id);
    const oldTask = operation.taskId ? await taskService.get(operation.taskId).catch(() => null) : null;
    const admittedAlive = candidateTask && candidateTaskId === operation.taskId && !['stopped', 'error', 'finished'].includes(candidateTask.state);
    if (!admittedAlive && (!oldTask || ['stopped', 'error', 'finished'].includes(oldTask.state))) {
      if (guard || operation.direct) {
        await deliveryFailed(id, result.commandId, opsError('LIVE_SESSION_CHANGED', 'The original browser task ended'));
        throw opsError('LIVE_SESSION_CHANGED', 'The original browser task ended before dispatch', 409);
      }
      const task = await taskService.createOperation({ profileId: operation.browserSelection.profileId, label: goalLabel(operation.goal) || 'Recovered operations',
        input: { ...operation.runtimeOptions, browserSelection: operation.browserSelection, showCursor: operation.cursorEnabled ?? operation.mode === 'operations', operationId: id, businessKind: operation.businessKind, authorization: operation.authorization, identity: operation.identity, mode: operation.mode,
          reconcileRequired: current.actions.some((item) => item.operationId === id && item.effect !== false && ['initiated', 'unknown'].includes(item.status)),
          completedActionIds: operation.completedActionIds }, mode: operation.mode, modeReason: 'recovered-reconciliation' });
      const stoppedDuringRecreation = await update((data) => {
        const operation = find(data, id); operation.taskId = task.id;
        if (['stopped', 'revoked'].includes(operation.status)) {
          return { receipt: data.commands.find((item) => item.operationId === id && item.commandId === result.commandId) };
        }
        operation.cursorApplyState = 'initial'; operation.cursorRequested = operation.cursorEnabled ?? operation.mode === 'operations'; operation.cursorApplyError = null;
        return null;
      });
      if (stoppedDuringRecreation) {
        await taskService.stop(task.id);
        return stoppedDuringRecreation.receipt || result;
      }
    }
    if (ownsDispatch) { ownsDispatch = false; releaseDispatch(id); }
    await deliver(id); return result;
    } finally { if (ownsDispatch) releaseDispatch(id); }
  }
  function releaseDispatch(id) {
    dispatching.delete(id);
    if (redispatch.delete(id) && !closed) void deliver(id).catch(() => {});
  }
  async function deliveryFailed(id, commandId, error) {
    const pauseTask = await update((data) => {
      const operation = find(data, id), record = data.commands.find((item) => item.operationId === id && item.commandId === commandId);
      // A result can win an uncertain IPC acknowledgement race. Its committed
      // terminal truth must not be replaced with an artificial unknown.
      if (!record || record.status !== 'pending') return null;
      record.status = 'unknown'; record.updatedAt = timestamp(now);
      if (operation.pending === commandId) operation.pending = null;
      const terminal = ['stopped', 'revoked', 'failed'].includes(operation.status);
      if (!terminal) operation.status = 'reconcile-required';
      addEvent(data, operation, { type: 'disconnection', priority: 'safety', summary: error.message, dedupeKey: `delivery:${commandId}` });
      return terminal ? null : operation.taskId;
    }, commandId);
    if (pauseTask) await taskService.operationControl?.(pauseTask, { action: 'pause', reason: 'DELIVERY_UNCONFIRMED' });
    notify(id);
  }
  async function deliverReserved(id, reservation) {
    try {
      // A single durable transaction reserved both the command and its one IPC
      // attempt. Re-read authority after commit; never treat this as a grant.
      const data = await store.project((data) => ({ operations: data.operations.filter((item) => item.id === id),
        commands: [store.findCommand(data, id, reservation.commandId)] }));
      const operation = find(data, id), record = data.commands[0], envelope = record?.envelope;
      const dialogAcknowledgement = envelope?.kind === 'control' && envelope.payload?.action === 'acknowledge-dialog';
      const inspectionBatch = operation.status === 'reconcile-required' && envelope?.kind === 'batch' && !envelope.payload.actions.some(actionHasEffect);
      if (!record || record.status !== 'pending' || record.delivered !== true || operation.pending !== reservation.commandId || operation.taskId !== reservation.taskId) throw opsError('COMMAND_NOT_RESERVED', 'The reserved handoff is no longer current', 409);
      if (operation.status !== 'running' && !inspectionBatch && !(['reconcile-required', 'paused'].includes(operation.status) && (READ_KINDS.has(envelope.kind) || dialogAcknowledgement))) throw opsError('OPERATION_NOT_RUNNING', `Operation is ${operation.status}`, 409);
      assertAuthorized(operation, { ...envelope, kind: envelope.kind === 'batch' ? undefined : envelope.kind }, now());
      if (operation.manualLock && !READ_KINDS.has(envelope.kind) && envelope.kind !== 'control') throw opsError('MANUAL_TAKEOVER', 'Human owns this page; explicitly resume before automation', 409);
      await taskService.resume(reservation.taskId, envelope, { waitId: reservation.waitId });
    } catch (error) {
      await deliveryFailed(id, reservation.commandId, error);
    }
  }
  async function deliver(id) {
    if (closed) return;
    if (dispatching.has(id)) { redispatch.add(id); return; }
    dispatching.add(id);
    try {
      const data = await store.project((data) => {
        const operation = data.operations.find((item) => item.id === id);
        return { operations: operation ? [operation] : [],
          commands: operation ? data.commands.filter((item) => item.operationId === id && item.commandId === operation.pending && !item.delivered) : [] };
      }); const operation = find(data, id);
      const record = data.commands.find((item) => item.operationId === id && item.commandId === operation.pending && !item.delivered);
      if (!record || !['running', 'paused', 'reconcile-required'].includes(operation.status)) return;
      assertAuthorized(operation, { ...record.envelope, kind: record.envelope.kind === 'batch' ? undefined : record.envelope.kind }, now());
      const task = await taskService.get(operation.taskId);
      if (closed) return;
      if (['error', 'finished', 'stopped'].includes(task.state)) {
        // Only an undelivered reservation has a provable non-dispatch. A
        // delivered command still belongs to its original reconciliation path.
        await update(current => {
          const op = find(current, id);
          const reserved = current.commands.find(c => c.operationId === id && c.commandId === record.commandId);
          if (op.taskId !== task.id || op.pending !== record.commandId || reserved?.status !== 'pending' ||
              reserved.delivered || reserved.reply || reserved.replyRef) return;
          const reason = 'WORKER_ENDED_BEFORE_DISPATCH';
          reserved.status = 'stopped';
          reserved.reply = { commandId: reserved.commandId, status: 'stopped', reason, needsDecision: true,
            result: { code: reason, details: { dispatched: false, taskState: task.state,
              ...(/^[A-Z][A-Z0-9_]{0,79}$/u.test(task.error?.code || '') && { cause: task.error.code }) } } };
          reserved.updatedAt = op.updatedAt = timestamp(now);
          op.pending = null;
          addEvent(current, op, { type: 'disconnection', priority: 'high', summary: 'Worker ended before command delivery',
            dedupeKey: `undelivered:${reserved.commandId}` });
        }, record.commandId);
        notify(id);
        return;
      }
      if (task.state !== 'waiting' || task.waiting?.reason !== 'operations-command') return;
      // Reservation is durable before IPC; failure is unknown, never automatically resent.
      const reserved = await update(current => {
        const op = find(current, id);
        const item = current.commands.find(c => c.operationId === id && c.commandId === record.commandId);
        if (op.taskId !== task.id || op.pending !== record.commandId || item?.status !== 'pending' || item.delivered) return false;
        item.delivered = true;
        return true;
      }, record.commandId);
      if (reserved) await deliverReserved(id, { commandId: record.commandId, taskId: task.id, waitId: task.waiting.id });
    } finally {
      releaseDispatch(id);
    }
  }
  async function durable(taskId, type, payload) {
    let browseContext, mapEvent, owner;
    const started = performance.now();
    const apply = (data) => {
      const operation = data.operations.find((item) => item.taskId === taskId);
      if (!operation) throw opsError('OPERATION_NOT_FOUND', 'Worker is not bound to an operation', 404);
      owner = operation.id;
      const record = store.findCommand(data, operation.id, payload?.commandId);
      if (type === 'authorize' || type === 'action' && payload.status === 'initiated') {
        try { checkBudget(operation); }
        catch (error) { return pausedRejection(operation, error); }
      }
      if (type === 'authorize') {
        if (payload.localReceipt === true) localReceiptAction(record, payload.actionId, payload.kind);
        const readOnlyControl = payload.kind === 'control' && payload.effect === false && !payload.actionId && record?.envelope.kind === 'control' && record.envelope.payload?.action === 'acknowledge-dialog';
        const background = payload.backgroundRead === true && payload.effect === false && READ_KINDS.has(payload.kind) && ['observe', 'wait'].includes(record?.envelope.kind) && record.status === 'confirmed' && !payload.actionId && payload.proposed === undefined && payload.primitive === undefined;
        const preparation = payload.effect === false && record?.envelope.kind === 'batch' && record.envelope.payload.actions.some((item) => item.actionId === payload.actionId && !actionHasEffect(item));
        if (!record || record.status !== 'pending' && !background) throw opsError('COMMAND_NOT_RESERVED', 'Command has no active durable reservation', 409);
        if (record.envelope.payload?.collectPage && (operation.status !== 'running' || operation.manualLock || operation.verificationLock)) {
          throw opsError('LIVE_SESSION_CHANGED', 'Collection interrupted; inspect the current session', 409);
        }
        if (operation.status !== 'running' && (background || !(READ_KINDS.has(payload.kind) || readOnlyControl || preparation && operation.status === 'reconcile-required') || !['paused', 'reconcile-required'].includes(operation.status))) throw opsError('OPERATION_NOT_RUNNING', 'Operation is paused or requires reconciliation', 409);
        const authorization = assertAuthorized(operation, payload, now());
        if (operation.manualLock && !(READ_KINDS.has(payload.kind) || readOnlyControl)) throw opsError('MANUAL_TAKEOVER', 'Manual takeover prevents automated effects', 409);
        if (!(READ_KINDS.has(payload.kind) || readOnlyControl || preparation) && payload.primitive !== 'navigate' && (!payload.accountId || !payload.resourceId || !payload.origin)) throw opsError('IDENTITY_EVIDENCE_REQUIRED', 'An effect needs account/resource/origin context', 403);
        if (READ_KINDS.has(payload.kind) || readOnlyControl) return { authorization, mode: operation.mode, operationId: operation.id, takeover: operation.manualLock };
        if (payload.kind === 'social.reply') {
          const original = record.envelope.payload?.actions?.find((item) => item.actionId === payload.actionId);
          const interaction = original?.interaction;
          if (!interaction || !['platform', 'communityId', 'postId', 'conversationId', 'replyToId'].every((key) => typeof interaction[key] === 'string' && interaction[key])) throw opsError('SOCIAL_CONTEXT_REQUIRED', 'Reply requires a stable platform/community/post/conversation/inbound-object identity', 403);
          if (interaction.postId !== payload.resourceId || payload.observedReplyToId !== interaction.replyToId) throw opsError('SOCIAL_OBJECT_MISMATCH', 'Reply target requires current page evidence for the approved inbound object', 403);
          const text = original.expected?.text;
          if (typeof text !== 'string' || !text.trim()) throw opsError('SOCIAL_CONTENT_REQUIRED', 'Reply result must verify its approved exact content', 403);
          const key = socialKey(authorization.accountId, payload.resourceId, interaction, text);
          if (data.actions.some((item) => item.socialInteractionKey === key && ['initiated', 'unknown', 'confirmed'].includes(item.status))) throw opsError('SOCIAL_INTERACTION_DUPLICATE', 'This account already initiated or confirmed the same reply to this inbound object', 409);
        }
        const previous = data.actions.find((item) => item.operationId === operation.id && item.actionId === payload.actionId);
        if (previous && (previous.localReceipt || payload.localReceipt === true || ['initiated', 'confirmed', 'unknown'].includes(previous.status)) || payload.localReceipt === true && operation.completedActionIds.includes(payload.actionId)) throw opsError('ACTION_ALREADY_INITIATED', 'Read back and reconcile this action; do not replay', 409);
        const limits = authorization.limits || {};
        if (payload.kind === 'ads.adjust') {
          if (limits.fields && !limits.fields.includes(payload.field)) throw opsError('FIELD_NOT_AUTHORIZED', 'Field is outside authorized changes', 403);
          if (limits.currency && payload.currency !== limits.currency) throw opsError('CURRENCY_MISMATCH', 'Observed currency must match authorization', 403);
          if (limits.budgetType && payload.budgetType !== limits.budgetType) throw opsError('BUDGET_TYPE_MISMATCH', 'Observed budget basis must match authorization', 403);
          if (limits.min != null && Number(payload.proposed) < limits.min || limits.max != null && Number(payload.proposed) > limits.max) throw opsError('ADJUSTMENT_LIMIT', 'Proposed value is outside authorized bounds', 403);
          if (limits.maxChange != null && (!Number.isFinite(Number(payload.before)) || !Number.isFinite(Number(payload.proposed)) || Math.abs(Number(payload.proposed) - Number(payload.before)) > limits.maxChange)) throw opsError('ADJUSTMENT_LIMIT', 'Per-change adjustment limit exceeded', 403);
          if (limits.maxDataAgeMs != null && (!Number.isFinite(Date.parse(payload.dataAsOf)) || now() - Date.parse(payload.dataAsOf) > limits.maxDataAgeMs)) throw opsError('DATA_TOO_OLD', 'Current measurement period is missing or stale', 403);
        }
        if (['delete', 'ownership', 'dns', 'mail-routing'].includes(payload.kind) && limits.destructive !== true) throw opsError('DESTRUCTIVE_NOT_AUTHORIZED', 'This configuration requires explicit destructive permission', 403);
        const confirmed = data.actions.filter((item) => item.operationId === operation.id && item.effect !== false && ['initiated', 'confirmed', 'unknown'].includes(item.status));
        const recent = confirmed.filter((item) => now() - Date.parse(item.startedAt || item.createdAt) < 86400000);
        if (payload.kind === 'ads.adjust' && limits.maxCumulativeChange != null && confirmed.filter((item) => item.kind === 'ads.adjust').reduce((sum, item) => sum + Math.abs(Number(item.proposed) - Number(item.before)), 0) + Math.abs(Number(payload.proposed) - Number(payload.before)) > limits.maxCumulativeChange) throw opsError('CUMULATIVE_LIMIT', 'Cumulative adjustment limit exceeded', 403);
        if (payload.effect !== false) {
          if (limits.maxPerMinute != null && confirmed.filter((item) => now() - Date.parse(item.startedAt || item.createdAt) < 60000).length >= limits.maxPerMinute) throw opsError('FREQUENCY_LIMIT', 'Authorized action frequency exceeded', 403);
          if (limits.dailyMax != null && recent.length >= limits.dailyMax) throw opsError('DAILY_LIMIT', 'Daily action limit reached', 403);
          if (limits.cooldownMs && confirmed.some((item) => now() - Date.parse(item.startedAt || item.createdAt) < limits.cooldownMs)) throw opsError('ACTION_COOLDOWN', 'Authorized action cooldown has not elapsed', 403);
        }
        return { authorization, mode: operation.mode, operationId: operation.id, takeover: operation.manualLock };
      }
      if (type === 'action') {
        if (!record) throw opsError('COMMAND_NOT_RESERVED', 'Action command was not reserved', 409);
        if (!payload.actionId || !['prepared', 'initiated', 'confirmed', 'unknown', 'failed'].includes(payload.status)) throw opsError('INVALID_ACTION_RECORD', 'Action needs id and valid status');
        let action = data.actions.find((item) => item.operationId === operation.id && item.actionId === payload.actionId);
        if (!action) {
          if (payload.status !== 'prepared') throw opsError('INVALID_ACTION_TRANSITION', 'Action must be prepared before initiation', 409);
          const original = record.envelope.payload?.actions?.find((item) => item.actionId === payload.actionId);
          if (!original) throw opsError('ACTION_NOT_RESERVED', 'Action must belong to the original reserved group', 409);
          action = { ...safeOperationsValue(payload), expected: original.expected || null, effect: original.effect !== false, interaction: original.interaction || null, transport: original.transport || null,
            operationId: operation.id, authorizationVersion: operation.authorization.version, createdAt: timestamp(now) };
          if (action.kind === 'social.reply') action.socialInteractionKey = socialKey(action.accountId, action.resourceId, original.interaction, original.expected.text);
          data.actions.push(action);
        } else {
          const next = { prepared: ['initiated', 'failed'], initiated: ['confirmed', 'unknown', 'failed'], unknown: [], confirmed: [], failed: [] }[action.status];
          if (!next?.includes(payload.status)) throw opsError('INVALID_ACTION_TRANSITION', 'Action transition or replay rejected', 409);
          if (payload.status === 'initiated') {
            assertAuthorized(operation, payload, now());
            if (operation.status !== 'running' && !(operation.status === 'reconcile-required' && action.effect === false) || operation.manualLock) throw opsError('MANUAL_TAKEOVER', 'Operation is not authorized for automated effects', 409);
            if (action.socialInteractionKey && data.actions.some((item) => item !== action && item.socialInteractionKey === action.socialInteractionKey && ['initiated', 'confirmed', 'unknown'].includes(item.status))) throw opsError('SOCIAL_INTERACTION_DUPLICATE', 'The same reply target and content were already initiated', 409);
          }
          Object.assign(action, safeOperationsValue(payload), { operationId: operation.id, expected: action.expected, interaction: action.interaction, effect: action.effect, socialInteractionKey: action.socialInteractionKey,
            kind: action.kind, accountId: action.accountId, resourceId: action.resourceId, proposed: action.proposed, before: action.before, businessKey: action.businessKey, transport: action.transport, transportForward: action.transportForward,
            ...(action.transport ? { pageId: action.pageId, pageVersion: action.pageVersion } : {}) });
        }
        action.updatedAt = timestamp(now);
        if (action.status === 'initiated') action.startedAt = timestamp(now);
        if (action.status === 'confirmed') { action.confirmedAt = timestamp(now); operation.completedActionIds.push(action.actionId); }
        if (action.status === 'unknown') addEvent(data, operation, { type: 'write-result-unknown', priority: 'safety', dedupeKey: `unknown:${action.actionId}`, summary: 'External effect needs readback reconciliation', actionId: action.actionId });
        return action;
      }
      if (type === 'verification') {
        if (!record || record.status !== 'pending' || !record.delivered ||
            typeof payload.requestId !== 'string' || !/^verification_[a-f0-9-]+$/u.test(payload.requestId) ||
            typeof payload.pageId !== 'string' || typeof payload.origin !== 'string') {
          throw opsError('VERIFICATION_RECEIPT_INVALID', 'Verification requires the reserved current Agent command');
        }
        assertAuthorized(operation, { origin: payload.origin, authorizationVersion: payload.authorizationVersion }, now());
        if (payload.phase === 'requested' && record.envelope.kind === 'verification-request') {
          if (operation.status !== 'running' || operation.manualLock || operation.verificationLock) {
            throw opsError('VERIFICATION_ALREADY_LOCKED', 'This operation is already locked or not running');
          }
          operation.verificationLock = { requestId: payload.requestId, pageId: payload.pageId, origin: payload.origin, at: timestamp(now) };
          operation.manualLock = true;
          operation.status = 'paused';
          operation.pauseReason = 'human-verification';
          addEvent(data, operation, { type: 'verification.requested', dedupeKey: payload.requestId,
            priority: 'high', summary: 'Human verification is required; automated effects are locked' });
        } else if (payload.phase === 'handback' && ['verification-wait', 'verification-handback'].includes(record.envelope.kind)) {
          const lock = operation.verificationLock;
          const proof = payload.receipt;
          if (operation.status !== 'paused' || !lock || lock.requestId !== payload.requestId || lock.pageId !== payload.pageId ||
              lock.origin !== payload.origin || proof?.requestId !== lock.requestId || proof?.pageId !== lock.pageId ||
              proof?.origin !== lock.origin || !['verified-observation', 'verified-handback', 'human-confirmed'].includes(proof?.method)) {
            throw opsError('VERIFICATION_HANDOFF_MISMATCH', 'Handback did not verify the original locked task boundary');
          }
          operation.verificationLock = null;
          operation.manualLock = false;
          operation.status = data.actions.some((item) => item.operationId === operation.id && unresolved(item)) ? 'reconcile-required' : 'running';
          operation.pauseReason = operation.status === 'running' ? null : 'unverified-effect';
          addEvent(data, operation, { type: 'verification.completed', dedupeKey: `${payload.requestId}:done`,
            summary: 'Verification handback was acknowledged; a fresh observation is required before input', payload: safeOperationsValue(proof) });
        } else throw opsError('VERIFICATION_RECEIPT_INVALID', 'Verification receipt does not match its reserved command');
        operation.updatedAt = timestamp(now);
        return { acknowledged: true };
      }
      if (type === 'event') return addEvent(data, operation, payload);
      if (type === 'transport-forward') {
        if (!operation.singleSendTransport || operation.browserSelection?.kind !== 'profile' || operation.status !== 'running' || operation.manualLock || !record || record.status !== 'pending') throw opsError('TRANSPORT_NOT_AUTHORIZED', 'Single-send forwarding requires the live explicitly opted-in owned operation', 409);
        checkBudget(operation);
        const original = record.envelope.payload?.actions?.find((item) => item.actionId === payload.actionId);
        const action = data.actions.find((item) => item.operationId === operation.id && item.actionId === payload.actionId && item.commandId === payload.commandId);
        if (!original || original.effect === false || !action || action.status !== 'initiated' || action.transportForward) throw opsError('TRANSPORT_FORWARD_ALREADY_CONSUMED', 'Forwarding requires the original durably initiated action and an unused budget', 409);
        const guard = validateTransport(original.transport, { origins: operation.authorization.origins });
        assertAuthorized(operation, { ...payload, kind: action.kind }, now());
        if (payload.accountId !== action.accountId || payload.resourceId !== action.resourceId || payload.pageId !== action.pageId || payload.pageId !== record.envelope.pageId || action.kind !== (original.kind || original.type) ||
            !documentEpoch(action.pageVersion) || documentEpoch(action.pageVersion) !== documentEpoch(record.envelope.pageVersion) || documentEpoch(action.pageVersion) !== documentEpoch(payload.pageVersion) ||
            payload.url !== guard.url || payload.origin !== new URL(guard.url).origin || payload.method !== 'POST' || payload.bodySha256 !== guard.bodySha256 || !Number.isSafeInteger(payload.bodyBytes) || payload.bodyBytes < 2 || payload.bodyBytes > guard.maxBodyBytes || action.authorizationVersion !== operation.authorization.version) throw opsError('TRANSPORT_BINDING_MISMATCH', 'Forward metadata does not match original page/account/resource/body authorization', 403);
        action.transportForward = { at: timestamp(now), url: guard.url, method: 'POST', bodySha256: payload.bodySha256, bodyBytes: payload.bodyBytes, pageId: payload.pageId, pageVersion: payload.pageVersion, authorizationVersion: operation.authorization.version };
        return { acknowledged: true, authorization: operation.authorization, transportForward: action.transportForward };
      }
      if (type === 'dialog-acknowledgement') {
        if (!record || record.status !== 'pending' || record.envelope.kind !== 'control' || record.envelope.payload?.action !== 'acknowledge-dialog' ||
            typeof payload.reason !== 'string' || !payload.reason.trim() || record.envelope.payload.reason !== payload.reason ||
            record.envelope.pageId !== payload.pageId || record.envelope.pageVersion !== payload.pageVersion || !payload.pageId || !payload.pageVersion) throw opsError('INVALID_DIALOG_ACKNOWLEDGEMENT', 'Explicit acknowledgement needs the reserved fresh page identity/version and decision reason', 409);
        if (!payload.accountId || !payload.resourceId || !payload.origin) throw opsError('IDENTITY_EVIDENCE_REQUIRED', 'Dialog acknowledgement requires actual protected account/resource/origin evidence', 403);
        assertAuthorized(operation, { ...payload, kind: 'control', authorizationVersion: record.envelope.authorizationVersion }, now());
        const unsettled = data.actions.filter((action) => action.operationId === operation.id && ['prepared', 'initiated', 'unknown'].includes(action.status));
        if (unsettled.some((action) => action.effect !== false && action.status !== 'prepared')) throw opsError('RECONCILIATION_REQUIRED', 'A dialog acknowledgement cannot clear unresolved external effects', 409);
        const abandonedActionIds = [];
        for (const action of unsettled) {
          if (action.effect !== false) continue;
          const originalCommand = data.commands.find((command) => command.operationId === operation.id && command.commandId === action.commandId)?.envelope;
          if (originalCommand?.pageId !== payload.pageId || action.accountId !== payload.accountId || action.resourceId !== payload.resourceId ||
              !documentEpoch(originalCommand.pageVersion) || documentEpoch(originalCommand.pageVersion) !== documentEpoch(payload.pageVersion)) continue;
          action.status = 'failed'; action.updatedAt = timestamp(now); action.verification = { state: 'abandoned', reason: payload.reason, acknowledgementCommandId: record.commandId }; abandonedActionIds.push(action.actionId);
        }
        const remainingUnresolvedActionIds = data.actions.filter((action) => action.operationId === operation.id && ['initiated', 'unknown'].includes(action.status)).map((action) => action.actionId);
        const acknowledgement = { acknowledged: true, operationId: operation.id, commandId: record.commandId, pageId: payload.pageId, pageVersion: payload.pageVersion,
          accountId: payload.accountId, resourceId: payload.resourceId, origin: payload.origin, reason: payload.reason, abandonedActionIds, remainingUnresolvedActionIds,
          localUncertaintyCleared: remainingUnresolvedActionIds.length === 0, requiresReconciliation: remainingUnresolvedActionIds.length > 0, createdAt: timestamp(now) };
        record.dialogAcknowledgement = acknowledgement;
        data.records.push({ kind: 'dialog-acknowledgement', status: 'confirmed', ...acknowledgement });
        return acknowledgement;
      }
      if (type === 'reconciliation') {
        if (!record || record.envelope.kind !== 'reconcile' || payload.result?.matched !== true || !Array.isArray(payload.actionIds) || !payload.actionIds.length || !Array.isArray(payload.result.verification) || !payload.result.verification.length) throw opsError('RECONCILIATION_EVIDENCE_REQUIRED', 'Reconciliation requires a reserved browser readback command');
        const identity = payload.result.identity;
        const outcome = payload.result.outcome || 'applied';
        if (!['applied', 'not-applied'].includes(outcome)) throw opsError('INVALID_RECONCILIATION_OUTCOME', 'Readback outcome must be applied or not-applied');
        const declared = record.envelope.payload;
        if (outcome !== (declared.outcome || 'applied') || (payload.result.reason || '') !== (typeof declared.reason === 'string' ? declared.reason.trim() : '')) throw opsError('RECONCILIATION_DECISION_MISMATCH', 'Readback outcome/reason must match the Agent reserved reconciliation decision');
        if (!Array.isArray(declared.verify) || fingerprint(payload.result.verification) !== fingerprint(declared.verify)) throw opsError('RECONCILIATION_EXPECTATION_MISMATCH', 'Readback checks differ from the Agent reserved conditions');
        const explained = typeof payload.result.reason === 'string' && payload.result.reason.trim().length > 0 && payload.result.reason.length <= 2000;
        if (outcome === 'not-applied' && !explained) throw opsError('RECONCILIATION_REASON_REQUIRED', 'A confirmed not-applied result requires the Agent reason and actual task-specific readback');
        let origin; try { origin = new URL(payload.result.url).origin; } catch { throw opsError('RECONCILIATION_SCOPE_REQUIRED', 'Readback requires current URL and observed account/resource identity', 403); }
        if (!identity?.accountId || !identity.resourceId) throw opsError('RECONCILIATION_SCOPE_REQUIRED', 'Readback requires observed account/resource identity', 403);
        assertAuthorized(operation, { ...identity, origin, authorizationVersion: record.envelope.authorizationVersion }, now());
        const reservedIds = record.envelope.payload?.actionIds || [];
        if (fingerprint([...new Set(payload.actionIds)].sort()) !== fingerprint([...new Set(reservedIds)].sort())) throw opsError('RECONCILIATION_ACTION_MISMATCH', 'Readback action IDs differ from the reserved command', 409);
        if (data.actions.some((item) => item.operationId === operation.id && item.effect !== false && ['initiated', 'unknown'].includes(item.status) && !payload.actionIds.includes(item.actionId))) throw opsError('RECONCILIATION_INCOMPLETE', 'Read back all pending external effects before clearing uncertainty', 409);
        for (const id of payload.actionIds) {
          const item = data.actions.find((entry) => entry.operationId === operation.id && entry.actionId === id);
          if (!item || !['initiated', 'unknown', 'confirmed'].includes(item.status)) throw opsError('ACTION_NOT_UNCERTAIN', 'Reconciliation must identify initiated actions', 409);
          const original = data.commands.find((entry) => entry.operationId === operation.id && entry.commandId === item.commandId)?.envelope.payload?.actions?.find((entry) => entry.actionId === id);
          const expected = original?.expected || item.expected;
          let declaredReadOnlyNavigation = false;
          if (original?.type === 'navigate' && (original.kind === undefined || original.kind === 'navigate') && item.kind === 'navigate' && original.effect === false && item.effect === false &&
              typeof original.value === 'string' && original.value === original.expected?.url) {
            try { declaredReadOnlyNavigation = ['http:', 'https:'].includes(new URL(original.value).protocol); } catch { /* malformed declarations receive no navigation exception */ }
          }
          const profileReadback = operation.authorization.scope === 'profile';
          if (item.accountId && item.accountId !== identity.accountId || !declaredReadOnlyNavigation && item.resourceId && item.resourceId !== identity.resourceId && (!profileReadback || !explained)) throw opsError('RECONCILIATION_RESOURCE_MISMATCH', 'Readback identifies a different account/resource; a Profile-scoped alternate result page requires the Agent explanation', 403);
          if (declaredReadOnlyNavigation && (item.accountId !== identity.accountId || payload.result.url !== original.expected.url)) throw opsError('RECONCILIATION_DESTINATION_MISMATCH', 'Read-only navigation must read back the same account at its exact originally declared destination URL', 409);
          if (outcome === 'not-applied') {
            if (!['initiated', 'unknown'].includes(item.status)) throw opsError('ACTION_NOT_UNCERTAIN', 'A confirmed action cannot be downgraded to not-applied', 409);
            if (operation.authorization.scope !== 'profile') {
              const before = item.beforeTarget && item.before !== null ? { target: item.beforeTarget, text: String(item.before) } : null;
              if (!before || !payload.result.verification.some((condition) => fingerprint(condition) === fingerprint(before))) throw opsError('RECONCILIATION_EXPECTATION_MISMATCH', 'Strict not-applied readback must verify the original recorded before-value', 409);
            }
          } else if ((item.effect !== false || declaredReadOnlyNavigation) && (!expected || !payload.result.verification.some((condition) => fingerprint(condition) === fingerprint(expected)))) {
            if (!profileReadback || !explained) throw opsError('RECONCILIATION_EXPECTATION_MISMATCH', 'Read back the original result; alternative evidence for a general browser action requires the Agent explanation', 409);
          }
          if (declaredReadOnlyNavigation) item.destinationReadback = { accountId: identity.accountId, resourceId: identity.resourceId, url: payload.result.url, verifiedAt: timestamp(now) };
          item.status = outcome === 'not-applied' ? 'failed' : 'confirmed'; item.verification = safeOperationsValue(payload.result); item.updatedAt = timestamp(now);
        }
        if (operation.status === 'reconcile-required' && !data.actions.some((item) => item.operationId === operation.id && item.effect !== false && ['initiated', 'unknown'].includes(item.status))) operation.status = 'running';
        return { reconciled: payload.actionIds };
      }
      if (type === 'command-result') {
        if (!record) throw opsError('COMMAND_NOT_RESERVED', 'Result has no reserved command', 409);
        // A lost delivery ACK may leave an empty unknown reservation. Only
        // that original delivery can fill it; a persisted reply (even unknown)
        // is evidence, never a new slot for a second result or local actions.
        const late = record.status === 'unknown' && record.delivered === true;
        if ((record.status !== 'pending' && !late) || Object.hasOwn(record, 'reply') || Object.hasOwn(record, 'replyRef')) {
          throw opsError('COMMAND_RESULT_SEALED', 'Command result is closed; inspect the original command without resubmitting it', 409);
        }
        if (onBrowseReceipt && !late && record.delivered && !record.collection && record.envelope?.payload?.browse === true &&
            operation.siteSkillScope === 'private' && operation.authorization.scope === 'profile' &&
            operation.status === 'running' && operation.pending === record.commandId &&
            !operation.manualLock && !operation.verificationLock && !data.storageFailure &&
            record.envelope.authorizationVersion === operation.authorization.version) {
          browseContext = { profileId: operation.browserSelection.profileId,
            ...(operation.autoLearn && !operation.identity && !operation.storageFailure && {goal:operation.goal}) };
        }
        if (payload.localActions !== undefined) {
          if (!Array.isArray(payload.localActions) || payload.localActions.length > MAX_BATCH_ACTIONS) throw opsError('INVALID_LOCAL_RECEIPT', 'Local receipt batch exceeds its bound', 409);
          const seen = new Set();
          const receipts = payload.localActions.map((receipt) => {
            const original = localReceiptAction(record, receipt?.actionId, receipt?.kind);
            if (seen.has(receipt.actionId) || receipt.commandId !== record.commandId || receipt.operationId !== operation.id || receipt.effect !== false || !['confirmed', 'failed'].includes(receipt.status) ||
                receipt.authorizationVersion !== record.envelope.authorizationVersion || receipt.accountId !== operation.authorization.accountId ||
                typeof receipt.pageId !== 'string' || !receipt.pageId || typeof receipt.pageVersion !== 'string' || !receipt.pageVersion ||
                typeof receipt.origin !== 'string' || !receipt.origin || receipt.transport || receipt.interaction ||
                data.actions.some((item) => item.operationId === operation.id && item.actionId === receipt.actionId) || operation.completedActionIds.includes(receipt.actionId)) throw opsError('INVALID_LOCAL_RECEIPT', 'Local receipt does not match its reserved command and action context', 409);
            seen.add(receipt.actionId);
            return { ...safeOperationsValue(receipt), operationId: operation.id, commandId: record.commandId, authorizationVersion: record.envelope.authorizationVersion,
              kind: original.kind || original.type, effect: false, localReceipt: true, expected: original.expected || null, beforeTarget: original.beforeTarget || null,
              before: original.before ?? null, interaction: null, transport: null, createdAt: timestamp(now), updatedAt: timestamp(now),
              ...(receipt.status === 'confirmed' ? { confirmedAt: timestamp(now) } : {}) };
          });
          data.actions.push(...receipts);
          if (browseContext && receipts.length === 1) browseContext.receipt = receipts[0];
          operation.completedActionIds.push(...receipts.filter((receipt) => receipt.status === 'confirmed').map((receipt) => receipt.actionId));
        }
        const { localActions: _localActions, ...publicPayload } = payload;
        record.status = ['confirmed', 'stopped', 'failed', 'unknown'].includes(payload.status) ? payload.status : 'unknown'; record.reply = safeOperationsValue(publicPayload); record.updatedAt = timestamp(now);
        if (operation.pending === record.commandId) operation.pending = null;
        // A new plan key or a passive observation isn't evidence of recovery.
        // Keep the brake on this operation only. Live actions remain available.
        const actions = record.envelope?.payload?.actions;
        const singleRead = record.envelope?.kind === 'batch' && actions?.length === 1 && actions[0].type === 'read';
        const ok = record.status === 'confirmed' && !payload.needsDecision && !payload.identityStatus?.warning &&
          payload.identityStatus?.verified !== false && !payload.result?.observation?.accessBarrier;
        const blocked = operation.collectionBlocked;
        const read = record.reply.result?.actions?.[0], proof = record.reply.readProof;
        const verified = singleRead && (record.collection || blocked) && ok &&
          (!record.collection || record.envelope.payload.preconditions?.[0]?.url === payload.url &&
            record.envelope.pageId === payload.pageId && sameDocument(record.envelope.pageVersion, payload.pageVersion)) &&
          typeof read?.text === 'string' && read.text.trim().length > 0 &&
          proof?.outcome === 'verified' && proof.actionId === actions[0].actionId && proof.actionId === read.actionId &&
          proof.pageId && proof.pageId === payload.pageId && proof.pageVersion && sameDocument(proof.pageVersion, payload.pageVersion) &&
          URL.canParse(payload.url) && proof.origin === new URL(payload.url).origin && proof.urlHash === fingerprint(payload.url);
        if (record.collection && (!ok || singleRead && !verified ||
            record.envelope.payload.collectPage && !verifiedPageRead(record.reply, actions[0].value))) {
          operation.collectionBlocked = { commandId: record.commandId, reason: payload.reason || 'COLLECTION_READ_UNVERIFIED',
            next: 'observe-and-verify-live-read', ...(payload.pageId && { pageId: payload.pageId }) };
        } else if (blocked && !record.collection && verified && !late && record.delivered && operation.status === 'running' &&
            !operation.manualLock && !operation.verificationLock && !data.storageFailure && !operation.storageFailure &&
            record.envelope.authorizationVersion === operation.authorization.version && (!blocked.pageId || blocked.pageId === payload.pageId)) {
          // Resolve the original target from its reservation, not the redirect
          // destination. A fresh document or a repaired selector is allowed.
          const failed = store.findCommand(data, operation.id, blocked.commandId)?.envelope?.payload;
          const target = failed?.actions?.[0]?.type === 'navigate' ? failed.actions[0].value : failed?.preconditions?.[0]?.url;
          if (target && target === payload.url) delete operation.collectionBlocked;
        }
        if (operationMap && !late && record.delivered && !record.collection && operation.status === 'running' &&
            operation.authorization.scope === 'profile' && !operation.manualLock && !operation.verificationLock &&
            !data.storageFailure && !operation.storageFailure && record.envelope.authorizationVersion === operation.authorization.version) {
          mapEvent = {operationId:operation.id,profileId:operation.browserSelection.profileId,
            mapManaged:operation.mapManaged === true,
            ...(operation.direct === true && record.autoLearn === true && record.learningTask === operation.taskId &&
              record.previousStep === operation.currentStep && { direct:true, previousStep:record.previousStep }),
            scope:operation.siteSkillScope,command:record.envelope,reply:record.reply,receipt:browseContext?.receipt,
            autoLearn:operation.autoLearn === true && !operation.identity && operation.siteSkillScope === 'private',goal:operation.goal};
        }
        operation.currentStep = payload.commandId;
        if (payload.needsDecision) addEvent(data, operation, { type: payload.reason || 'decision', dedupeKey: `decision:${record.commandId}`, summary: payload.reason || 'Main Agent decision required', payload: payload.result });
        return record;
      }
      if (type === 'business-record') { const item = { ...safeOperationsValue(payload), operationId: operation.id, createdAt: timestamp(now) }; data.records.push(item); return item; }
      throw opsError('INVALID_DURABLE_TYPE', 'Unknown durable record type');
    };
    let result;
    if (type === 'authorize') {
      // Quiet watcher/guardian checks read the current revision without rewriting
      // the growing ledger. The initiated journal still revalidates before effects.
      result = apply(await store.readAuthorizationContext(taskId, payload?.commandId, payload));
      if (result?.operationRejected) result = await update((data) => {
        const operation = data.operations.find((item) => item.taskId === taskId);
        if (!operation) throw opsError('OPERATION_NOT_FOUND', 'Worker is not bound to an operation', 404);
        try { checkBudget(operation); }
        catch (error) { return pausedRejection(operation, error); }
        return apply(data);
      });
      else result = safeOperationsValue(result);
    } else if (type === 'command-result' && operationMap) {
      // Publish only committed full receipts (before compact presentation). A
      // rapid poll must not overtake its map update, even on a spill to disk.
      const commit = update(data => {
        const value = apply(data);
        if (mapEvent) mapCommits.set(owner, commit);
        return value;
      }, payload.commandId).then(async value => {
        if (mapEvent) {
          try { await operationMap.record(mapEvent); } catch { /* fail closed on missing head */ }
        }
        return value;
      });
      try { result = await commit; }
      finally { if (mapCommits.get(owner) === commit) mapCommits.delete(owner); }
    } else result = await update(apply, type === 'command-result' || type === 'action' ? payload.commandId : undefined);
    // Publish only from a committed transaction, never from a command request
    // or receipt lookup. Advice cannot invalidate or retry the original result.
    if (browseContext) {
      try { onBrowseReceipt(browseContext, result); } catch { /* Optional private advice. */ }
    }
    if (type === 'command-result') {
      runtimeMetrics.record('receipt',performance.now()-started);
      runtimeMetrics.record('action',payload.result?.elapsedMs);
    }
    if (type === 'command-result' || type === 'event' || type === 'verification') notify(owner);
    return rejectAfterPersistence(result);
  }
  async function events(id, { after = 0, waitMs = 0, detail = 'full' } = {}) {
    operationsReplyDetail(detail);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw opsError('INVALID_EVENT_CURSOR', 'Event cursor/wait is invalid');
    const read = () => store.project((data) => {
      const operation = id ? find(data, id) : null, all = data.events.filter((item) => !id || item.operationId === id);
      const selected = all.filter((item) => item.sequence > after).slice(0, 200);
      return { events: selected, nextCursor: selected.at(-1)?.sequence || after, pending: all.filter((item) => item.state !== 'handled').length,
        ...(operation ? { operationStatus: operation.status } : {}) };
    });
    let result = await read();
    const ready = value => closed || value.events.length || (id && value.operationStatus !== 'running');
    if (!ready(result) && waitMs) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); listeners.delete(done); resolve(); };
        const timer = setTimeout(done, waitMs);
        listeners.set(done, id);
        void read().then(current => { if (ready(current)) done(); }, done);
      });
      result = await read();
    }
    if (detail !== 'compact') return result;
    const selected = []; let size = 0;
    for (const event of result.events) {
      const value = compactWire(event, { id, event: true, maxChars: 64000 });
      const length = JSON.stringify(value).length;
      // Never cut a safety payload. A large first event remains whole; later
      // events stay behind the returned cursor and can be read on the next page.
      if (selected.length && size + length > 10000) break;
      selected.push(value); size += length;
    }
    return { ...result, events: selected, nextCursor: selected.at(-1)?.sequence || after,
      ...(selected.length < result.events.length ? { omitted: { eventsAfterPage: result.events.length - selected.length, fullEvidence: `ops events ${id} --after ${selected.at(-1)?.sequence || after} --detail full` } } : {}) };
  }
  async function action(id, body = {}, { detail = 'full' } = {}) {
    operationsReplyDetail(detail);
    if (body.action === 'ack') {
      const event = await update((data) => {
      const operation = find(data, id); assertAuthorized(operation, {}, now());
      const event = data.events.find((item) => item.operationId === id && item.id === body.eventId);
      if (!event || Date.parse(event.expiresAt) <= now()) throw opsError('EVENT_EXPIRED_OR_MISSING', 'Event cannot be acknowledged', 409);
      if (event.state === 'pending') { event.state = 'delivered'; event.deliveredAt = timestamp(now); }
      if (event.state !== 'handled') { event.state = 'received'; event.receivedAt = timestamp(now); }
      return event;
      });
      return detail === 'compact' ? compactWire(event, { id, event: true, maxChars: 64000 }) : event;
    }
    if (body.action === 'decide') {
      await store.update((data) => {
        const operation = find(data, id); assertAuthorized(operation, { authorizationVersion: body.authorizationVersion }, now());
        const event = data.events.find((item) => item.operationId === id && item.id === body.eventId);
        if (!event || event.state !== 'received' || Date.parse(event.expiresAt) <= now()) throw opsError('EVENT_NOT_RECEIVED', 'Decision needs a received, unexpired event', 409);
        if (typeof body.summary !== 'string' || !body.summary.trim()) throw opsError('DECISION_REQUIRED', 'Main Agent decision summary is required');
        event.state = 'handled'; event.handledAt = timestamp(now); operation.decisionSummary = body.summary.slice(0, 2000);
      });
      if (body.command) {
        try { const record = await command(id, body.command); return detail === 'compact' ? commandReply(id, record, { detail }) : record; }
        catch (error) {
          await store.update((data) => { const event = data.events.find((item) => item.operationId === id && item.id === body.eventId); if (event) { event.state = 'received'; delete event.handledAt; event.decisionError = { code: error.code, message: error.message }; } });
          throw error;
        }
      }
      if (body.stop) return action(id, { action: 'stop' }, { detail });
      return get(id, { detail });
    }
    if (body.action === 'reconcile') {
      const record = await command(id, { ...body.command, commandId: body.commandId || body.command?.commandId, kind: 'reconcile', payload: body.payload || body.command?.payload });
      return detail === 'compact' ? commandReply(id, record, { detail }) : record;
    }
    if (body.action === 'update') {
      if (body.showWindow !== undefined) throw opsError('WINDOW_POLICY_IMMUTABLE', 'Window visibility is selected only at operation start');
      if (body.singleSendTransport !== undefined) throw opsError('TRANSPORT_POLICY_IMMUTABLE', 'Transport context policy is selected at operation start, not changed on a running browser');
      if (body.showCursor !== undefined && typeof body.showCursor !== 'boolean') throw opsError('INVALID_CURSOR_PREFERENCE', 'showCursor must be a boolean');
      let cursorTaskId;
      await update((data) => { const operation = find(data, id); if (body.schedule !== undefined) operation.schedule = validateSchedule(body.schedule); if (body.budgets) operation.budgets = validateBudgets(body.budgets);
        if (body.showCursor !== undefined) {
          if (operation.cursorApplyState === 'pending') throw opsError('CURSOR_UPDATE_PENDING', 'A cursor preference update is awaiting Worker confirmation', 409);
          operation.cursorApplyState = 'pending'; operation.cursorRequested = body.showCursor; cursorTaskId = operation.taskId;
        }
      });
      if (body.showCursor !== undefined) {
        try {
          const result = await taskService.operationControl?.(cursorTaskId, { action: 'cursor', visible: body.showCursor });
          if (result?.applied !== true || result.cursorEnabled !== body.showCursor) throw opsError('CURSOR_APPLY_UNCONFIRMED', 'Worker did not confirm applying this display preference; no business action was retried', 409);
          await store.update((data) => { const operation = find(data, id); operation.runtimeOptions ||= {}; operation.runtimeOptions.showCursor = body.showCursor; operation.cursorEnabled = body.showCursor; operation.cursorApplyState = 'applied'; operation.cursorApplyError = null; });
        } catch (error) {
          await store.update((data) => { const operation = find(data, id); operation.cursorApplyState = 'unconfirmed'; operation.cursorApplyError = error.code || 'CURSOR_APPLY_UNCONFIRMED'; });
          throw error;
        }
      }
      return get(id, { detail });
    }
    if (!['pause', 'resume', 'takeover', 'revoke', 'stop'].includes(body.action)) throw opsError('INVALID_OPERATION_ACTION', 'Unknown operation action');
    let taskId; let resumedMode; let externalBrowser;
    if (body.action === 'resume') {
      const snapshot = await store.project((data) => ({ taskId: find(data, id).taskId, direct: find(data, id).direct, unresolved: data.actions.some((item) => item.operationId === id && unresolved(item)) }));
      if (snapshot.unresolved) throw opsError('RECONCILIATION_REQUIRED', 'Resolve uncertain effects before resuming', 409);
      const task = snapshot.taskId ? await taskService.get(snapshot.taskId).catch(() => null) : null;
      if (snapshot.direct && (!task || ['stopped', 'finished', 'error'].includes(task.state))) throw opsError('LIVE_SESSION_CHANGED', 'The original browser ended; inspect its receipt before starting another session', 409);
      if (task && !['waiting', 'stopped', 'finished', 'error'].includes(task.state)) throw opsError('COMMAND_IN_PROGRESS', 'Wait for the interrupted command to settle before explicit resume', 409);
    }
    await update((data) => {
      const operation = find(data, id); taskId = operation.taskId; externalBrowser = operation.browserSelection?.provider === 'bitbrowser';
      if (body.action === 'resume') {
        assertAuthorized(operation, {}, now());
        if (operation.verificationLock) throw opsError('VERIFICATION_LOCKED', 'Use the original scoped verification handback or stop the operation', 409);
        if (data.actions.some((item) => item.operationId === id && item.effect !== false && ['initiated', 'unknown'].includes(item.status))) throw opsError('RECONCILIATION_REQUIRED', 'Resolve uncertain effects before resuming', 409);
        const selected = selectMode({ modePolicy: operation.modePolicy, mode: body.mode || operation.mode });
        resumedMode = selected.mode;
        operation.cursorEnabled = operation.runtimeOptions?.showCursor ?? selected.mode === 'operations';
        operation.mode = selected.mode; operation.reason = 'explicit-resume'; operation.manualLock = false; operation.status = 'running'; operation.pending = null;
      } else {
        operation.status = body.action === 'revoke' ? 'revoked' : body.action === 'stop' ? 'stopped' : 'paused';
        if (body.action === 'takeover') operation.manualLock = true;
        if (body.action === 'revoke') { operation.authorization.revokedAt = timestamp(now); operation.authorization.version += 1; }
        for (const record of data.commands.filter((item) => item.operationId === id && item.status === 'pending')) record.status = record.delivered ? 'unknown' : 'stopped';
        operation.pending = null;
      }
      operation.updatedAt = timestamp(now);
    });
    notify(id);
    let cleanup;
    if (['stop', 'revoke'].includes(body.action)) {
      operationMap?.forget(id);
      // A simultaneous start may have persisted the operation but not yet
      // attached the new Worker. Only that Worker can confirm cleanup.
      if (!taskId && externalBrowser) cleanup = { status: 'unconfirmed', code: 'TASK_CLEANUP_UNCONFIRMED' };
      if (taskId) {
        try {
          const stopped = await taskService.stop(taskId);
          if (externalBrowser) cleanup = stopped?.cleanup || { status: 'unconfirmed', code: 'TASK_CLEANUP_UNCONFIRMED' };
        } catch (error) {
          if (!externalBrowser || !['TASK_PROCESS_STILL_ALIVE', 'TASK_CLEANUP_UNCONFIRMED', 'TASK_NOT_FOUND'].includes(error?.code)) throw error;
          cleanup = { status: 'unconfirmed', code: error.code };
        }
      }
    } else {
      await taskService.operationControl?.(taskId, { action: body.action, ...(body.action === 'resume' ? { mode: resumedMode } : {}) });
      if (body.action === 'resume') await command(id, { commandId: operationId('resume'), kind: 'control', payload: { action: 'resume', mode: resumedMode } }, true);
      if (body.action === 'resume') {
        const operation = await store.project((data) => { const operation = find(data, id); return { taskId: operation.taskId, cursorEnabled: operation.cursorEnabled }; });
        // A recreated Worker receives this preference in its startup config.
        // Do not send a duplicate cursor control before its handler is ready.
        if (operation.taskId === taskId) await taskService.operationControl?.(operation.taskId, { action: 'cursor', visible: operation.cursorEnabled });
      }
    }
    const result = await get(id, { detail });
    return cleanup ? { ...result, cleanup } : result;
  }
  function operationDeadline(operation, time) {
    if (operation.status !== 'running') return Infinity;
    const { authorization, budgets, counters, schedule } = operation;
    if (authorization.revokedAt ||
        !operation.pending && budgets.maxRuns != null && counters.runs >= budgets.maxRuns ||
        ['inputTokens', 'outputTokens', 'cost'].some((name) => budgets[name] != null && (counters[name] == null || counters[name] >= budgets[name]))) return time;
    const expiry = Date.parse(authorization.expiresAt);
    const duration = budgets.maxDurationMs == null ? NaN : Date.parse(operation.createdAt) + budgets.maxDurationMs;
    const next = Date.parse(schedule?.nextAt);
    const until = schedule?.expiresAt ? Date.parse(schedule.expiresAt) : Infinity;
    return Math.min(Number.isFinite(expiry) ? expiry : Infinity, Number.isFinite(duration) ? duration : Infinity,
      Number.isFinite(next) && Math.max(next, time) < until ? next : Infinity);
  }
  function undeliveredOperations(data, time) {
    const pending = new Map();
    for (const operation of data.operations) {
      if (operation.pending && ['running', 'paused', 'reconcile-required'].includes(operation.status) &&
          !operation.authorization.revokedAt && !(Date.parse(operation.authorization.expiresAt) <= time)) pending.set(operation.id, operation.pending);
    }
    if (!pending.size) return new Set();
    return new Set(data.commands.filter((item) => item.status === 'pending' && !item.delivered && pending.get(item.operationId) === item.commandId).map((item) => item.operationId));
  }
  function wakePlan(data, time = now(), undelivered = undeliveredOperations(data, time)) {
    const hosts = new Set();
    let deadline = Infinity;
    for (const operation of data.operations) {
      deadline = Math.min(deadline, operationDeadline(operation, time));
      if (operation.hostAdapter && operation.status === 'running') hosts.add(operation.id);
    }
    if (hosts.size) for (const event of data.events) {
      if (hosts.has(event.operationId) && event.state === 'pending' && event.attempts < 5 && Number.isFinite(event.nextAttemptAt) &&
          Math.max(event.nextAttemptAt, time) < Date.parse(event.expiresAt)) deadline = Math.min(deadline, event.nextAttemptAt);
    }
    return { revision: ++wakeRevision, deadline, retryIPC: undelivered.size > 0 };
  }
  function cancelWake() { clearTimeout(timer); timer = undefined; nextTimerAt = Infinity; }
  function armWake(notBefore = -Infinity) {
    if (closed || ticking) return;
    const time = now();
    ipcRetryAt = scheduledWake.retryIPC ? (Number.isFinite(ipcRetryAt) ? ipcRetryAt : time + tickMs) : Infinity;
    const at = Math.max(notBefore, Math.min(scheduledWake.deadline, ipcRetryAt));
    if (at === nextTimerAt) return;
    cancelWake();
    if (!Number.isFinite(at)) return;
    nextTimerAt = at;
    timer = setTimeout(() => { cancelWake(); void tick().catch(() => {}); }, Math.min(2147483647, Math.max(1, Math.ceil(at - time))));
    timer.unref?.();
  }
  function adoptWake(plan) {
    if (closed || plan.revision < scheduledWake.revision) return;
    scheduledWake = plan;
    armWake();
  }
  const refreshWake = async () => adoptWake(await store.project((data) => wakePlan(data)));
  // Plan from the existing transaction draft, but only arm after it commits.
  // No extra journal read or periodic owner check on the command hot path.
  async function update(change, activeCommandId) {
    let plan;
    const result = await store.update((data) => {
      const value = change(data);
      plan = wakePlan(data);
      return value;
    // An explicit command only appends actions or advances unsettled ones.
    // Reconciliation and other general updates deliberately omit the ID.
    }, { activeCommandId, shareConfirmedActions: typeof activeCommandId === 'string' });
    adoptWake(plan);
    return result;
  }
  async function tick() {
    if (closed) return;
    if (ticking) return tickFinished;
    ticking = true;
    cancelWake();
    if (ipcRetryAt <= now()) ipcRetryAt = Infinity;
    tickFinished = new Promise((resolve) => { finishTick = resolve; });
    let retryAfter = -Infinity;
    try {
      const pausedTasks = new Set();
      const requiresUpdate = await store.project((data) => { const time = now(); return data.operations.some((operation) => operationDeadline(operation, time) <= time); });
      if (requiresUpdate) await update((data) => {
        for (const operation of data.operations) {
          if (operation.status !== 'running') continue;
          try { assertAuthorized(operation, {}, now()); checkBudget(operation, { admission: !operation.pending }); }
          catch (error) { pausedRejection(operation, error); pausedTasks.add(operation.taskId); addEvent(data, operation, { type: error.code, priority: 'safety', summary: error.message, dedupeKey: error.code }); continue; }
          const due = scheduleDue(operation.schedule, now());
          if (due) {
            operation.schedule = due.next; operation.schedulerDriftMs = due.driftMs;
            if (due.fire) {
              const event = addEvent(data, operation, { type: 'scheduled', dedupeKey: 'schedule:inspection', summary: 'Scheduled inspection requires main Agent decision' });
              event.coalescedTriggers = (event.coalescedTriggers || 0) + 1; event.lastTriggerAt = timestamp(now);
            }
          }
        }
      });
      for (const taskId of pausedTasks) await taskService.operationControl?.(taskId, { action: 'pause', reason: 'OPERATION_BUDGET_OR_AUTHORIZATION' });
      if (closed) return;
      const snapshot = await store.project((data) => {
        const time = now(); const undelivered = undeliveredOperations(data, time);
        return { plan: wakePlan(data, time, undelivered), operations: data.operations.filter((operation) => undelivered.has(operation.id) || operation.hostAdapter && operation.status === 'running').map((operation) => ({
          id: operation.id, taskId: operation.taskId, status: operation.status, pending: undelivered.has(operation.id), hostAdapter: operation.hostAdapter,
          event: operation.hostAdapter && operation.status === 'running' ? data.events.find((item) => item.operationId === operation.id && item.state === 'pending' && item.nextAttemptAt <= time && item.attempts < 5 && Date.parse(item.expiresAt) > time) : null
        })) };
      });
      adoptWake(snapshot.plan);
      for (const operation of snapshot.operations) {
        if (closed) return;
        if (operation.pending) await deliver(operation.id);
        if (!operation.hostAdapter || operation.status !== 'running') continue;
        const event = operation.event;
        if (!event) continue;
        const reservation = await update((data) => {
          const live = find(data, operation.id); const item = data.events.find((entry) => entry.id === event.id); const time = now();
          if (closed || live.status !== 'running' || item?.state !== 'pending' || item.attempts >= 5 || item.nextAttemptAt > time || !(Date.parse(item.expiresAt) > time)) return null;
          try { assertAuthorized(live, {}, time); checkBudget(live, { host: true }); }
          catch (error) { return pausedRejection(live, error); }
          live.counters.hostCalls += 1; item.attempts += 1; item.nextAttemptAt = time + Math.min(60000, 1000 * 2 ** item.attempts);
          return { reserved: true };
        });
        if (reservation?.operationRejected) { await taskService.operationControl?.(operation.taskId, { action: 'pause', reason: reservation.operationRejected.code }); continue; }
        if (closed || !reservation?.reserved) continue;
        try {
          const receipt = await hostDispatch(operation.hostAdapter, event);
          await update((data) => {
            const item = data.events.find((entry) => entry.id === event.id); if (item.state !== 'pending') return;
            item.state = 'delivered'; item.deliveryId = receipt.deliveryId; item.deliveredAt = timestamp(now);
            if (receipt.received === true) { item.state = 'received'; item.receivedAt = timestamp(now); }
            const live = find(data, operation.id);
            for (const name of ['inputTokens', 'outputTokens', 'cost']) if (Number.isFinite(receipt.usage?.[name]) && receipt.usage[name] >= 0) live.counters[name] = (live.counters[name] || 0) + receipt.usage[name];
          });
        } catch { /* durable pending event retains same ID for bounded retry */ }
      }
    } catch (error) {
      retryAfter = now() + tickMs;
      throw error;
    } finally { ticking = false; finishTick(); armWake(retryAfter); }
  }
  await refreshWake();
  taskService.setOperationDurableHandler?.(durable);
  taskService.setBitRecoveryHandler?.(async (id, taskId, profileId, { probe = false } = {}) => {
    // Fence this exact abandoned operation before releasing its window lease.
    // A late command, takeover or uncertain write must win over the reaper.
    const safe = data => {
      const op = data.operations.find(item => item.id === id);
      return !closed && !data.storageFailure && op?.taskId === taskId &&
        op.browserSelection?.provider === 'bitbrowser' && op.browserSelection.profileId === profileId &&
        ['running', 'failed', 'stopped', 'revoked'].includes(op.status) && !op.manualLock && !op.verificationLock &&
        !op.pending && !data.commands.some(item => item.operationId === id && item.status === 'pending') &&
        !data.actions.some(item => item.operationId === id && unresolved(item));
    };
    if (probe) return store.project(safe);
    return update(data => {
      if (!safe(data)) return false;
      const op = find(data, id);
      if (op.status === 'running') {
        op.status = 'failed';
        op.error = { code: 'TASK_WORKER_EXITED', message: 'The original Worker exited. No commands were replayed.' };
        op.updatedAt = timestamp(now);
      }
      return true;
    });
  });
  taskService.setOperationReadyHandler?.(async (taskId) => {
    if (closed) return;
    const id = await store.project((data) => data.operations.find((item) => item.taskId === taskId && item.pending)?.id || null);
    if (id) await deliver(id);
  });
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
        if (first < 0 || last <= first || operation.authorization.scope !== 'profile' || operation.siteSkillScope === 'public' ||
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
        record: commandId ? store.findCommand(data, id, commandId) : null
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

  return { start, get, handoff, command, mapCommand:(id,body)=>command(id,body,true), waitCommand, commandReply, replyDetail: operationsReplyDetail, events, action, durable, tick, store, siteSkillContext, reviewSitePath, repairPrefix, confirmedArrival,
    performanceSnapshot: async () => ({ capacity:await store.capacity(), ...runtimeMetrics.snapshot(),
      waiting:listeners.size, dispatching:dispatching.size, comparisonCache:store.comparisonCacheStats() }),
    list: async ({ detail = 'full' } = {}) => { operationsReplyDetail(detail); return store.project((data) => data.operations.map((operation) => detail === 'compact' ? {
      ...operationInfo(operation), unresolvedActionCount: data.actions.filter((item) => item.operationId === operation.id && unresolved(item)).length,
      fullEvidence: `ops get ${operation.id} --detail full`
    } : operation)); },
    stopAll: async () => {
      cancelPoolStarts();
      const ids = await store.project((data) => data.operations.filter((item) => !['stopped', 'revoked', 'failed'].includes(item.status)).map((item) => item.id));
      const results = await Promise.allSettled(ids.map((id) => action(id, { action: 'stop' }, { detail: 'compact' })));
      const stopped = results.filter((item) => item.status === 'fulfilled' && item.value.cleanup?.status !== 'unconfirmed').length;
      return { scope: 'operations-only', stopped, failed: results.length - stopped };
    },
    close: async () => { closed = true; cancelPoolStarts(); taskService.setOperationReadyHandler?.(null); cancelWake(); notify(); await tickFinished; },
    assertUnchanged: () => store.assertUnchanged(), fence: () => { closed = true; cancelPoolStarts(); taskService.setOperationReadyHandler?.(null); cancelWake(); store.fence(); notify(); } };
}
