import path from 'node:path';
import { createWorkerReceipts } from './worker-receipts.mjs';
import { OperationsStore, operationId, safeOperationsValue } from '../lib/operations-store.mjs';
import { createRuntimeMetrics } from './runtime-metrics.mjs';
import { assertAuthorized, fingerprint, opsError, selectMode, operationAuthorization } from '../lib/operations-contracts.mjs';
import { actionHasEffect, defaultEffect, MAX_BATCH_ACTIONS, MAX_COMMAND_BYTES, normalizeOperationsCommand, validateAgentActionShape, COMMAND_KINDS, isReadCommand } from '../lib/operations-actions.mjs';
import { validateTransport } from './single-send-transport.mjs';
import { normalizeGoalPlan } from './agent-goal.mjs';
import { compactOperationsReply } from '../lib/operations-reply.mjs';
import { createSiteEvidence } from './site-evidence.mjs';
import { cleanInformationURL } from '../lib/agent-public-url.mjs';
import { supportsWindowHandoff } from './handoff-window.mjs';

// Subscribe before taking the snapshot. A commit during the read resolves
// this same gate; there is no blind interval and no second registration read.
function createWaiters() {
  const groups = new Map();
  let waiting = 0;
  function notify(id) {
    if (!id) {
      for (const group of groups.values()) for (const wake of group) wake();
      return;
    }
    for (const wake of groups.get(id) ?? []) wake();
    for (const wake of groups.get(null) ?? []) wake();
  }
  async function until(id, waitMs, read, ready, once = false) {
    const deadline = Date.now() + waitMs;
    if (!waitMs) return read();
    const key = id || null;
    for (;;) {
      const group = groups.get(key) ?? new Set();
      groups.set(key, group);
      let wake, timer;
      const signal = new Promise(resolve => { wake = resolve; });
      group.add(wake);
      waiting++;
      try {
        const result = await read();
        const remaining = deadline - Date.now();
        if (ready(result) || remaining <= 0) return result;
        timer = setTimeout(wake, remaining);
        await signal;
      } finally {
        clearTimeout(timer);
        group.delete(wake);
        if (!group.size) groups.delete(key);
        waiting--;
      }
      if (once || Date.now() >= deadline) return read();
    }
  }
  return { notify, until, get size() { return waiting; } };
}

// The same guard runs before reservation and again immediately before the
// only IPC attempt. A durable reservation does not confer permission.
function assertDelivery(operation, body, time) {
  const dialogAcknowledgement = body.kind === 'control' && body.payload?.action === 'acknowledge-dialog';
  const inspectionBatch = operation.status === 'reconcile-required' && body.kind === 'batch' && !body.payload.actions.some(actionHasEffect);
  if (operation.status !== 'running' && !inspectionBatch && !(['reconcile-required', 'paused'].includes(operation.status) && (isReadCommand(body.kind) || dialogAcknowledgement))) throw opsError('OPERATION_NOT_RUNNING', `Operation is ${operation.status}`, 409);
  assertAuthorized(operation, { ...body, kind: body.kind === 'batch' ? undefined : body.kind }, time);
  if (operation.manualLock && !isReadCommand(body.kind) && body.kind !== 'control') throw opsError('MANUAL_TAKEOVER', 'Human owns this page; explicitly resume before automation', 409);
}

const find = (data, id) => {
  const operation = data.operations.find((item) => item.id === id);
  if (!operation) throw opsError('OPERATION_NOT_FOUND', 'Operation was not found', 404);
  return operation;
};
const timestamp = (now) => new Date(now()).toISOString();
const requiresOriginalWorker = operation => operation.direct || operation.runtimeOptions?.windowMode === 'handoff';
function assertSessionOnly(body) {
  if (body.schedule != null || body.hostAdapter != null) {
    throw opsError('AGENT_SESSION_ONLY', 'Agent mode does not schedule unattended jobs or start external hosts');
  }
}
function validateBudgets(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((limit) => limit !== null && (!Number.isFinite(limit) || limit < 0))) throw opsError('INVALID_BUDGET', 'Budget limits must be nonnegative finite numbers or null');
  return structuredClone(value);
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
const commandReceiptInfo = (item) => item.archiveRef ? item : ({ commandId: item.commandId, status: item.status,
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
    currentStep: operation.currentStep, pending: operation.pending,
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
export async function createOperationsService({ stateDir, taskService, profileStore, now = Date.now, tickMs = 500, storeOptions = {}, onBrowseReceipt, shortcutTarget, operationMap, runtimeMetrics = createRuntimeMetrics() }) {
  const mapCommits = new Map();
  const store = await new OperationsStore({ stateDir: path.join(stateDir, 'operations'), now, ...storeOptions,
    journalOptions:{ ...storeOptions.journalOptions, runtimeMetrics } }).init();
  await store.recover();
  let closed = false; let ticking = false; let tickFinished = Promise.resolve(); let finishTick = () => {};
  let timer, nextTimerAt = Infinity, ipcRetryAt = Infinity, wakeRevision = 0;
  let scheduledWake = { revision: 0, deadline: Infinity, retryIPC: false };
  const dispatching = new Set(), redispatch = new Set();
  const listeners = createWaiters();
  const poolStarts = new Set();
  const cancelPoolStarts = () => { for (const controller of poolStarts) controller.abort(); };
  store.onCapacity = async (paused) => {
    try { for (const operation of paused) await taskService.operationControl?.(operation.taskId, { action: 'pause', reason: 'OPERATIONS_STORAGE_LIMIT' }); }
    finally { if (!closed) await refreshWake().catch(() => {}); }
  };
  const { notify } = listeners;
  function addEvent(data, operation, value) {
    const dedupeKey = String(value.dedupeKey || `${value.type}:${value.commandId || ''}`);
    const previous = data.events.find((event) => event.operationId === operation.id && event.dedupeKey === dedupeKey && event.state !== 'handled');
    if (previous) return previous;
    data.eventSequence = (data.eventSequence || 0) + 1;
    const event = { ...safeOperationsValue(value), id: operationId('event'), sequence: data.eventSequence, operationId: operation.id, dedupeKey,
      type: value.type || 'decision', priority: value.priority || 'normal', createdAt: timestamp(now),
      expiresAt: value.expiresAt || operation.authorization.expiresAt, state: 'pending',
      summary: String(value.summary || value.type || 'Decision required').slice(0, 2000) };
    data.events.push(event); notify(operation.id); return event;
  }
  function checkBudget(operation, { admission = false } = {}) {
    const limits = operation.budgets;
    const counters = operation.counters;
    const exceeded = (admission && limits.maxRuns != null && counters.runs >= limits.maxRuns) ||
      (limits.maxDurationMs != null && now() - Date.parse(operation.createdAt) >= limits.maxDurationMs) ||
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
      const latestUnknown = compact && !commandId ? commands.findLast(item => item.status === 'unknown') : null;
      const matched = commandId && store.findCommand(data, id, commandId);
      const selected = commandId ? (matched ? [matched] : []) : compact ?
        commands.filter((item) => item.commandId === operation.pending || item === latestUnknown || item === commands.at(-1)) : commands;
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
        otherCommandCount: Math.max(0, commands.length - selected.filter(item => !item.archiveRef).length),
        archivedHistory: store.hasArchivedHistory(id),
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
    return { ...operation, task, storageFailure: data.storageFailure || null,
      ...(data.archivedHistory && { archivedHistory:true }), actions: data.actions,
      commands: data.commands, records: data.records };
  }
  function unresolvedCounts(data) {
    const counts = new Map();
    for (const item of data.actions) if (unresolved(item)) counts.set(item.operationId, (counts.get(item.operationId) || 0) + 1);
    return counts;
  }
  function unresolvedFor(data, id) {
    return data.actions.filter(item => item.operationId === id && unresolved(item)).map(unresolvedInfo);
  }
  // Project only the decision metadata, never hydrate page contents or wake a Worker.
  async function handoff(id) {
    const snapshot = await store.project(data => {
      const counts = new Map(), unresolvedCommand = new Map();
      const last = new Map(), confirmed = new Map(), unknown = new Map();
      for (const action of data.actions) if (unresolved(action)) {
        counts.set(action.operationId, (counts.get(action.operationId) || 0) + 1);
        if (action.commandId) unresolvedCommand.set(action.operationId, action.commandId);
      }
      for (const item of data.commands) {
        last.set(item.operationId, item);
        if (item.status === 'confirmed') confirmed.set(item.operationId, item.commandId);
        else if (item.status === 'unknown') unknown.set(item.operationId, item.commandId);
      }
      const all = id == null ? data.operations.filter(op => !['stopped', 'failed', 'revoked'].includes(op.status) || counts.has(op.id) || unknown.has(op.id)) : [find(data, id)];
      const selected = all.slice(-24).reverse();
      return { omitted: all.length - selected.length, sessions: selected.map(op => {
        const latest = last.get(op.id);
        const blocked = data.storageFailure || op.authorization.revokedAt || Date.parse(op.authorization.expiresAt) <= now();
        return { id: op.id, taskId: op.taskId, profileId: op.browserSelection.profileId, provider: op.browserSelection.provider,
          ...(op.mapManaged && {mapManaged:true}),
          ...(op.profileDispatch ? { profileDispatch: op.profileDispatch } : {}),
          profileName: op.profileName, goal: (op.goal || '').slice(0, 160), status: op.status, updatedAt: op.updatedAt,
          lastCommandId: latest?.commandId ?? null, lastStatus: latest?.status ?? null, pending: op.pending,
          lastConfirmedCommandId: confirmed.get(op.id) ?? null,
          ...(op.authorization.scope === 'profile' && !op.mapManaged && { collectionBatch: true }),
          ...(op.collectionBlocked && { collectionBlocked: op.collectionBlocked }),
          unresolvedActionCount: counts.get(op.id) || 0, manualLock: op.manualLock, verificationRequired: Boolean(op.verificationLock),
          checkpointBlocked: Boolean(blocked || op.verificationLock || op.manualLock || op.collectionBlocked),
          checkpointUnresolvedCommandId: unresolvedCommand.get(op.id) ?? unknown.get(op.id),
          next: counts.has(op.id) || op.status === 'reconcile-required' ? 'reconcile' :
            blocked || op.verificationLock || op.manualLock || op.status !== 'running' ? 'inspect' : op.pending ? 'wait' :
            latest && latest.status !== 'confirmed' ? 'inspect-receipt' : 'observe' };
      }) };
    });
    await Promise.all(snapshot.sessions.map(async row => {
      const blocked = row.checkpointBlocked;
      const unresolvedCommandId = row.checkpointUnresolvedCommandId;
      delete row.checkpointBlocked;
      delete row.checkpointUnresolvedCommandId;
      const task = row.taskId && await taskService.get(row.taskId).catch(() => null);
      row.taskState = task?.state ?? 'unavailable';
      if (task?.cleanup) row.cleanup = task.cleanup;
      if (task?.error) row.taskError = task.error.code;
      const ended = task && ['error', 'stopped', 'finished'].includes(task.state);
      if (['observe', 'wait'].includes(row.next) && (!task || ended)) row.next = 'inspect';
      if (row.next === 'observe' && task?.state === 'queued') row.next = 'wait';
      if (!task || ended || unresolvedCommandId || ['wait', 'reconcile', 'inspect-receipt'].includes(row.next)) {
        const reconcile = row.next === 'reconcile' || ended && row.lastStatus === 'unknown';
        row.checkpoint = {
          commandId: unresolvedCommandId || row.pending || row.lastCommandId,
          next: reconcile ? 'reconcile' : unresolvedCommandId || row.pending || row.lastStatus && row.lastStatus !== 'confirmed' ? 'inspect-receipt' :
            row.cleanup?.status === 'unconfirmed' ? 'verify-cleanup' :
            ended && !blocked && row.status !== 'revoked' ? 'fresh-observation' : row.next
        };
      }
    }));
    return snapshot;
  }
  async function start(body = {}, { detail = 'full', signal } = {}) {
    operationsReplyDetail(detail);
    if (closed) throw opsError('OPERATIONS_CLOSED', 'Operations service is closing', 503);
    assertSessionOnly(body);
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
          body.singleSendTransport || body.effectPolicy === 'prepared') {
        throw opsError('PROFILE_POOL_SCOPE', 'Use a fixed Profile for account-bound work, effects or public learning');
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
    const selectors = [body.profileId, body.profile, browserSelection?.profileId].filter(value => value !== undefined);
    if (selectors.some(value => typeof value !== 'string' || !value.trim()) ||
        browserSelection !== undefined && (browserSelection?.kind !== 'profile' || browserSelection.profileId === undefined)) {
      throw opsError('INVALID_BROWSER_SELECTION', 'Specify a nonempty Profile or omit the selection to use the default');
    }
    if (new Set(selectors).size > 1) {
      throw opsError('PROFILE_SELECTION_CONFLICT', 'Conflicting Profile selections; choose exactly one Profile');
    }
    const profile = selectors.length ? await profileStore.get(selectors[0]) : await profileStore.getDefault?.();
    if (!profile) throw opsError('DEFAULT_PROFILE_REQUIRED', 'Choose an existing Task Master Profile or set its default in the Dashboard', 409);
    if (!selectors.length && !profile.bitProfileId && body.direct === true && body.allowTemporary === true &&
        !body.authorization && !body.identity && !body.businessContext && !body.initialUrl && !body.autoLearn &&
        (!body.businessKind || body.businessKind === 'general') && (!body.siteSkillScope || body.siteSkillScope === 'private') &&
        !body.effectPolicy && !body.singleSendTransport && !body.localExploration && !body.mapManaged) {
      const reserved = await taskService.reserveInteractiveDefault?.(profile.id);
      if (reserved) {
        let taskId;
        try {
          return await startOnProfile(body, detail, reserved.profile,
            reserved.profile.temporary ? { temporary: true, reason: 'default-profile-busy', signedIn: false } : undefined,
            id => { taskId = id; });
        } finally { await reserved.release(taskId); }
      }
    }
    return startOnProfile(body, detail, profile);
  }
  async function startOnProfile(body, detail, profile, profileDispatch, created) {
    if (profile.temporary && !profileDispatch?.temporary) {
      throw opsError('TEMPORARY_PROFILE_RESERVED', 'Temporary Profiles belong only to their original browser session', 409);
    }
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
        body.localExploration || body.businessContext || body.businessKind && body.businessKind !== 'general')) {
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
    const budgets = validateBudgets(body.budgets);
    if (body.showCursor !== undefined && typeof body.showCursor !== 'boolean') throw opsError('INVALID_CURSOR_PREFERENCE', 'showCursor must be a boolean');
    if (body.showWindow !== undefined && (typeof body.showWindow !== 'boolean' || profile.bitProfileId)) {
      throw opsError('INVALID_WINDOW_PREFERENCE', 'showWindow is a boolean for local Chrome only; BitBrowser manages its own windows');
    }
    if (body.windowMode !== undefined && (body.windowMode !== 'handoff' || body.showWindow !== undefined)) {
      throw opsError('INVALID_WINDOW_PREFERENCE', 'Use windowMode: handoff instead of showWindow');
    }
    if (body.windowMode === 'handoff' && (!supportsWindowHandoff(process.platform) || profile.bitProfileId ||
        body.mapManaged || body.singleSendTransport || body.localExploration || body.takeover)) {
      throw opsError('HANDOFF_WINDOW_UNSUPPORTED', 'Window handoff is for Windows or macOS local Chrome live sessions only');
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
      currentStep: null, completedActionIds: [], pending: null, decisionSummary: '', status: 'running',
      budgets, counters: { runs: 0, inputTokens: null, outputTokens: null, cost: null },
      cursorEnabled: body.showCursor ?? selected.mode === 'operations', singleSendTransport: body.singleSendTransport === true,
      identity: body.identity || null, runtimeOptions: { effectPolicy: body.effectPolicy || 'standard', singleSendTransport: body.singleSendTransport === true, businessContext: body.businessContext, commandLimit: body.commandLimit, safetyConditions: body.safetyConditions, ...(body.showCursor === undefined ? {} : { showCursor: body.showCursor }) },
      createdAt: timestamp(now), updatedAt: timestamp(now) };
    if (body.showWindow === true) operation.runtimeOptions.showWindow = true;
    if (body.windowMode === 'handoff') operation.runtimeOptions.windowMode = 'handoff';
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
        mode: operation.mode, modeReason: operation.reason, outputBudget: body.outputBudget || {}, timeoutMs: body.timeoutMs ?? null }, profileDispatch?.temporary === true);
      created?.(task.id);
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
    const read = () => store.project((data) => {
      const operation = find(data, id), command = store.findCommand(data, id, commandId);
      if (!command) throw opsError('COMMAND_NOT_FOUND', 'Command was not found', 404);
      return { taskId: operation.taskId, direct: operation.direct, status: operation.status, pending: operation.pending, pauseReason: operation.pauseReason || null,
        storageFailure: data.storageFailure || null, manualLock: operation.manualLock,
        command: commandReceiptInfo(command),
        unresolvedActions: unresolvedFor(data, id) };
    });
    const snapshot = await listeners.until(id, waitMs, read, ({ command }) =>
      closed || command.status !== 'pending' || command.reply || command.replyRef);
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
  async function currentWorker(taskId) {
    if (!taskId || !taskService.get) return null;
    try { return await taskService.get(taskId, { internal: true }); }
    catch (error) {
      if (error.code === 'TASK_NOT_FOUND') return null;
      throw error;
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
    if (!COMMAND_KINDS.includes(body.kind) || Buffer.byteLength(JSON.stringify(body)) > MAX_COMMAND_BYTES) throw opsError('INVALID_COMMAND', 'Unknown or oversized command');
    if (body.kind === 'batch' && (!Array.isArray(body.payload?.actions) || !body.payload.actions.length || body.payload.actions.length > MAX_BATCH_ACTIONS)) throw opsError('INVALID_BATCH', `Batch must contain 1-${MAX_BATCH_ACTIONS} actions`);
    for (const action of body.kind === 'batch' ? body.payload.actions : body.kind === 'prepare' ? [body.payload?.action] : []) {
      validateAgentActionShape(action);
      if (action?.type === 'drop-files' && (Array.isArray(action.value) ? action.value : [action.value]).some((file) => safeOperationsValue(file) !== file)) {
        throw opsError('DROP_FILE_PATH_PRIVATE', 'A selected file path cannot be persisted literally; use an explicitly approved safe local file path');
      }
      if (action?.type !== 'paste-content') continue;
      if (safeOperationsValue(action.value) !== action.value) throw opsError('PASTE_CONTENT_PRIVATE', 'Paste content may contain credentials; enter it manually instead');
    }
    const hash = fingerprint(body);
    // Receipts are reads. Repeat the same check under the transaction lock
    // in case a concurrent request reserved this ID after our snapshot.
    function existing(data, operation, previous) {
      if ((body.payload.rowSpec || body.kind === 'extract' && ['rows-preview', 'rows-finalize'].includes(body.payload.mode)) &&
          (operation.authorization.scope !== 'profile' || operation.identity || operation.mapManaged ||
          operation.browserSelection.provider !== 'chrome' ||
          body.kind === 'extract' && body.payload.mode === 'rows-finalize' && !guard?.collection)) {
        throw opsError('ROW_EXTRACTION_SCOPE', 'Structured extraction requires an ordinary local Chrome session', 409);
      }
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
      if (operation.profileDispatch?.temporary && body.kind === 'prepare') {
        throw opsError('TEMPORARY_PROFILE_BROWSE_ONLY', 'Use an explicit Profile for an external effect', 403);
      }
      if (body.kind === 'batch') for (const action of body.payload.actions) {
        if (operation.profileDispatch && (actionHasEffect(action) || action.interaction || action.preflightId)) {
          throw opsError('PROFILE_POOL_REQUIRES_BROWSE', 'Pool sessions are for local browsing; use an explicit Profile for external effects', 403);
        }
        if (operation.runtimeOptions?.effectPolicy === 'prepared' && (defaultEffect(action.type) || action.effect === true) &&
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
      if (!previous) return;
      if (previous.fingerprint !== hash)
        throw opsError('COMMAND_ID_CONFLICT', 'commandId is already reserved for a different payload', 409);
      return { record: previous, context: {
        taskId: operation.taskId, status: operation.status, pending: operation.pending,
        manualLock: operation.manualLock, pauseReason: operation.pauseReason,
        unresolvedActions: unresolvedFor(data, id)
      } };
    }
    async function receipt({ record, context }) {
      if (record.status === 'pending' && !record.delivered) await deliver(id);
      try { return await store.hydrateCommand(record); }
      catch (error) { throw receiptReadError(error, id, record, context); }
    }
    const { candidateTaskId, prior } = await store.project(data => {
      const operation = find(data, id);
      const record = store.findCommand(data, id, body.commandId);
      return { candidateTaskId: operation.taskId, prior: record && existing(data, operation, record) };
    });
    if (prior) return receipt(prior);
    const candidateTask = await currentWorker(candidateTaskId);
    // Fence the entire admission/recreation interval, including queued
    // workers. A ready callback or retry tick can arrive before reattachment.
    let immediateDelivery, duplicate, ownsDispatch = !dispatching.has(id);
    if (ownsDispatch) dispatching.add(id);
    try {
      const result = await update((data) => {
        const operation = find(data, id);
        duplicate = existing(data, operation, store.findCommand(data, id, body.commandId));
        if (duplicate) return duplicate.record;
        if (body.kind === 'control' && body.payload?.action !== 'acknowledge-dialog' && !(internal && body.payload?.action === 'resume')) {
          throw opsError('INVALID_OPERATION_ACTION', 'Use the session controls to pause, resume or stop the browser');
        }
        if (candidateTask?.channelUnavailable && operation.taskId === candidateTaskId) {
          throw opsError('OPERATION_CHANNEL_UNAVAILABLE', 'Check the original receipt or close this session; no new command was queued', 409);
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
        if (requiresOriginalWorker(operation) && (operation.taskId !== candidateTaskId ||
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
        assertDelivery(operation, body, now());
        if (operation.pending) throw opsError('COMMAND_IN_PROGRESS', 'One command is already reserved; retrieve its result before issuing another', 409);
        if (body.kind === 'batch' && body.payload.actions.some(item => store.hasArchivedAction(id, item.actionId))) {
          throw opsError('ACTION_ALREADY_INITIATED', 'Action has an archived receipt; inspect it instead of replaying', 409);
        }
        if (body.kind === 'batch' && body.payload.actions.some(actionHasEffect) && data.actions.some((item) => item.operationId === id && item.effect !== false && ['initiated', 'unknown'].includes(item.status))) throw opsError('RECONCILIATION_REQUIRED', 'Read back uncertain external effects before another effect; observation and non-effect actions remain available', 409);
        if (!isReadCommand(body.kind) || operation.status === 'running') {
          try { checkBudget(operation, { admission: true }); }
          catch (error) { return pausedRejection(operation, error); }
        }
        const envelope = { schemaVersion: 1, ...safeOperationsValue(body), operationId: id, authorizationVersion: operation.authorization.version };
        const delivered = ownsDispatch && !!candidateTask?.commandSlot && operation.taskId === candidateTaskId;
        const record = { operationId: id, commandId: body.commandId, fingerprint: hash, envelope, status: 'pending', delivered, createdAt: timestamp(now),
          ...(operation.autoLearn === true && { autoLearn:true, learningTask:operation.taskId, previousStep:operation.currentStep }),
          ...(guard?.collection && { collection: true }) };
        data.commands.push(record); operation.pending = body.commandId; operation.counters.runs += 1; operation.updatedAt = timestamp(now);
        if (delivered) immediateDelivery = { commandId: body.commandId, taskId: candidateTaskId, slot: candidateTask.commandSlot };
        return record;
      }, body.commandId);
      await rejectAfterPersistence(result);
      if (duplicate) {
        if (ownsDispatch) { ownsDispatch = false; releaseDispatch(id); }
        return receipt({record: result, context: duplicate.context});
      }
      if (immediateDelivery) { await deliverReserved(id, immediateDelivery); return result; }
      const current = await store.project((data) => ({ operations: data.operations.filter((item) => item.id === id),
        actions: data.actions.filter((item) => item.operationId === id && item.effect !== false && ['initiated', 'unknown'].includes(item.status)) })); const operation = find(current, id);
      const oldTask = await currentWorker(operation.taskId);
      const admittedAlive = candidateTask && candidateTaskId === operation.taskId && !['stopped', 'error', 'finished'].includes(candidateTask.state);
      if (!admittedAlive && (!oldTask || ['stopped', 'error', 'finished'].includes(oldTask.state))) {
        if (guard || requiresOriginalWorker(operation)) {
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
  async function deliveryFailed(id, commandId, error, endedTaskId) {
    const pauseTask = await update((data) => {
      const operation = find(data, id), record = data.commands.find((item) => item.operationId === id && item.commandId === commandId);
      // A result can win an uncertain IPC acknowledgement race. Its committed
      // terminal truth must not be replaced with an artificial unknown.
      if (!record || record.status !== 'pending' || record.reply || record.replyRef) return null;
      if (endedTaskId && (operation.taskId !== endedTaskId || operation.pending !== commandId || !record.delivered)) return null;
      record.status = 'unknown'; record.updatedAt = timestamp(now);
      if (operation.pending === commandId) operation.pending = null;
      const terminal = ['stopped', 'revoked', 'failed'].includes(operation.status);
      if (!terminal) operation.status = 'reconcile-required';
      addEvent(data, operation, { type: 'disconnection', priority: 'safety', summary: error.message, dedupeKey: `delivery:${commandId}` });
      return terminal || endedTaskId ? null : operation.taskId;
    }, commandId);
    if (pauseTask) await taskService.operationControl?.(pauseTask, { action: 'pause', reason: 'DELIVERY_UNCONFIRMED' });
    notify(id);
  }
  async function deliverReserved(id, reservation) {
    try {
      // A single durable transaction reserved both the command and its one IPC
      // attempt. Re-read authority after commit; never treat this as a grant.
      const envelope = await store.project(data => {
        const operation = find(data, id), record = store.findCommand(data, id, reservation.commandId);
        if (!record || record.status !== 'pending' || record.delivered !== true ||
            operation.pending !== reservation.commandId || operation.taskId !== reservation.taskId)
          throw opsError('COMMAND_NOT_RESERVED', 'The reserved handoff is no longer current', 409);
        assertDelivery(operation, record.envelope, now());
        return record.envelope;
      });
      await taskService.sendOperation(reservation.taskId, envelope, reservation.slot);
    } catch (error) {
      await deliveryFailed(id, reservation.commandId, error);
    }
  }
  async function deliver(id) {
    if (closed) return;
    if (dispatching.has(id)) { redispatch.add(id); return; }
    dispatching.add(id);
    try {
      const {operation, record} = await store.project(data => {
        const operation = find(data, id);
        const record = operation.pending && store.findCommand(data, id, operation.pending);
        return record && !record.delivered ? {operation, record} : {};
      });
      if (!record || !['running', 'paused', 'reconcile-required'].includes(operation.status)) return;
      assertAuthorized(operation, { ...record.envelope, kind: record.envelope.kind === 'batch' ? undefined : record.envelope.kind }, now());
      const task = await currentWorker(operation.taskId) ?? { id:operation.taskId, state:'error', error:{ code:'TASK_NOT_FOUND' } };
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
      if (!task.commandSlot) return;
      // Reservation is durable before IPC; failure is unknown, never automatically resent.
      const reserved = await update(current => {
        const op = find(current, id);
        const item = current.commands.find(c => c.operationId === id && c.commandId === record.commandId);
        if (op.taskId !== task.id || op.pending !== record.commandId || item?.status !== 'pending' || item.delivered) return false;
        item.delivered = true;
        return true;
      }, record.commandId);
      if (reserved) await deliverReserved(id, { commandId: record.commandId, taskId: task.id, slot: task.commandSlot });
    } finally {
      releaseDispatch(id);
    }
  }
  const durable = createWorkerReceipts({
    store, update, now, timestamp, addEvent, notify, unresolved, checkBudget, pausedRejection,
    rejectAfterPersistence, operationMap, onBrowseReceipt, runtimeMetrics, mapCommits
  });
  async function events(id, { after = 0, waitMs = 0, detail = 'full' } = {}) {
    operationsReplyDetail(detail);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw opsError('INVALID_EVENT_CURSOR', 'Event cursor/wait is invalid');
    const read = () => store.project((data) => {
      const operation = id ? find(data, id) : null, all = data.events.filter((item) => !id || item.operationId === id);
      const selected = all.filter((item) => item.sequence > after).slice(0, 200);
      return { events: selected, nextCursor: selected.at(-1)?.sequence || after, pending: all.filter((item) => item.state !== 'handled').length,
        ...(operation ? { operationStatus: operation.status } : {}) };
    });
    const result = await listeners.until(id, waitMs, read, value =>
      closed || value.events.length || (id && value.operationStatus !== 'running'), true);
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
    assertSessionOnly(body);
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
      const record = await command(id, { ...body.command, ...(Object.hasOwn(body, 'commandId') && {commandId: body.commandId}),
        kind: 'reconcile', payload: body.payload || body.command?.payload });
      return detail === 'compact' ? commandReply(id, record, { detail }) : record;
    }
    if (body.action === 'update') {
      if (body.showWindow !== undefined || body.windowMode !== undefined) throw opsError('WINDOW_POLICY_IMMUTABLE', 'Window visibility is selected only at operation start');
      if (body.singleSendTransport !== undefined) throw opsError('TRANSPORT_POLICY_IMMUTABLE', 'Transport context policy is selected at operation start, not changed on a running browser');
      if (body.showCursor !== undefined && typeof body.showCursor !== 'boolean') throw opsError('INVALID_CURSOR_PREFERENCE', 'showCursor must be a boolean');
      let cursorTaskId;
      await update((data) => {
        const operation = find(data, id);
        if (body.budgets) operation.budgets = validateBudgets(body.budgets);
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
      const snapshot = await store.project((data) => {
        const current = find(data, id);
        return { taskId: current.taskId, originalWorker: requiresOriginalWorker(current),
          unresolved: data.actions.some((item) => item.operationId === id && unresolved(item)) };
      });
      if (snapshot.unresolved) throw opsError('RECONCILIATION_REQUIRED', 'Resolve uncertain effects before resuming', 409);
      const task = await currentWorker(snapshot.taskId);
      if (task?.channelUnavailable) throw opsError('OPERATION_CHANNEL_UNAVAILABLE', 'Check the original receipt or close this session', 409);
      if (snapshot.originalWorker && (!task || ['stopped', 'finished', 'error'].includes(task.state))) throw opsError('LIVE_SESSION_CHANGED', 'The original browser ended; inspect its receipt before starting another session', 409);
      if (task && !task.commandSlot && !['stopped', 'finished', 'error'].includes(task.state)) throw opsError('COMMAND_IN_PROGRESS', 'Wait for the interrupted command to settle before explicit resume', 409);
    }
    await update((data) => {
      const operation = find(data, id); taskId = operation.taskId; externalBrowser = operation.browserSelection?.provider === 'bitbrowser';
      if (body.action === 'resume') {
        assertAuthorized(operation, {}, now());
        if (operation.verificationLock) throw opsError('VERIFICATION_LOCKED', 'Use the original scoped verification handback or stop the operation', 409);
        if (operation.pending) throw opsError('COMMAND_IN_PROGRESS', 'Inspect the pending command before resuming', 409);
        if (data.actions.some((item) => item.operationId === id && item.effect !== false && ['initiated', 'unknown'].includes(item.status))) throw opsError('RECONCILIATION_REQUIRED', 'Resolve uncertain effects before resuming', 409);
        checkBudget(operation, { admission: true });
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
    } else if (body.action === 'resume') {
      // Resume has a receipt. Only interruption signals bypass the command slot.
      await command(id, { commandId: operationId('resume'), kind: 'control', payload: { action: 'resume', mode: resumedMode } }, true);
      const operation = await store.project(data => {
        const op = find(data, id);
        return { taskId: op.taskId, cursorEnabled: op.cursorEnabled, status: op.status };
      });
      // A replacement Worker receives this setting on startup.
      if (operation.taskId === taskId && operation.status === 'running') {
        await taskService.operationControl?.(taskId, { action: 'cursor', visible: operation.cursorEnabled, mode: resumedMode });
      }
    } else await taskService.operationControl?.(taskId, { action: body.action });
    const result = await get(id, { detail });
    return cleanup ? { ...result, cleanup } : result;
  }
  function operationDeadline(operation, time) {
    if (operation.status !== 'running') return Infinity;
    const { authorization, budgets, counters } = operation;
    if (authorization.revokedAt ||
        !operation.pending && budgets.maxRuns != null && counters.runs >= budgets.maxRuns ||
        ['inputTokens', 'outputTokens', 'cost'].some((name) => budgets[name] != null && (counters[name] == null || counters[name] >= budgets[name]))) return time;
    const expiry = Date.parse(authorization.expiresAt);
    const duration = budgets.maxDurationMs == null ? NaN : Date.parse(operation.createdAt) + budgets.maxDurationMs;
    return Math.min(Number.isFinite(expiry) ? expiry : Infinity, Number.isFinite(duration) ? duration : Infinity);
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
    // Only authorization, budget and an existing IPC reservation can wake a
    // session. Retired scheduling fields in historical records are inert.
    let deadline = Infinity;
    for (const operation of data.operations) {
      deadline = Math.min(deadline, operationDeadline(operation, time));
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
          catch (error) {
            pausedRejection(operation, error);
            pausedTasks.add(operation.taskId);
            addEvent(data, operation, { type: error.code, priority: 'safety', summary: error.message, dedupeKey: error.code });
          }
        }
      });
      for (const taskId of pausedTasks) await taskService.operationControl?.(taskId, { action: 'pause', reason: 'OPERATION_BUDGET_OR_AUTHORIZATION' });
      if (closed) return;
      const snapshot = await store.project((data) => {
        const time = now(); const undelivered = undeliveredOperations(data, time);
        return { plan: wakePlan(data, time, undelivered), ids: [...undelivered] };
      });
      adoptWake(snapshot.plan);
      for (const id of snapshot.ids) {
        if (closed) return;
        await deliver(id);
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
  taskService.setOperationSignalHandler?.(async (taskId, signal) => {
    if (closed) return;
    const pending = await store.project(data => {
      const op = data.operations.find(item => item.taskId === taskId && item.pending);
      return op && { id: op.id, commandId: op.pending, delivered: store.findCommand(data, op.id, op.pending)?.delivered };
    });
    if (!pending || closed) return;
    if (!pending.delivered) return deliver(pending.id);
    if (signal === 'ended') await deliveryFailed(pending.id, pending.commandId,
      opsError('TASK_WORKER_EXITED', 'Worker exited after dispatch without a receipt. Check the original command; do not replay.'), taskId);
  });


  return { start, get, handoff, command, mapCommand:(id,body)=>command(id,body,true), waitCommand, commandReply, replyDetail: operationsReplyDetail, events, action, durable, tick, store, ...createSiteEvidence(store, find, unresolved),
    performanceSnapshot: async () => ({ capacity:await store.capacity(), ...runtimeMetrics.snapshot(),
      waiting:listeners.size, dispatching:dispatching.size, comparisonCache:store.comparisonCacheStats() }),
    list({ detail = 'full' } = {}) {
      operationsReplyDetail(detail);
      return store.project(data => {
        if (detail === 'full') return data.operations;
        const counts = unresolvedCounts(data);
        return data.operations.map(operation => ({
          ...operationInfo(operation), unresolvedActionCount: counts.get(operation.id) ?? 0,
          fullEvidence: 'ops get ' + operation.id + ' --detail full'
        }));
      });
    },
    stopAll: async () => {
      cancelPoolStarts();
      const ids = await store.project((data) => data.operations.filter((item) => !['stopped', 'revoked', 'failed'].includes(item.status)).map((item) => item.id));
      const results = await Promise.allSettled(ids.map((id) => action(id, { action: 'stop' }, { detail: 'compact' })));
      const stopped = results.filter((item) => item.status === 'fulfilled' && item.value.cleanup?.status !== 'unconfirmed').length;
      return { scope: 'operations-only', stopped, failed: results.length - stopped };
    },
    close: async () => { closed = true; cancelPoolStarts(); taskService.setOperationSignalHandler?.(null); cancelWake(); notify(); await tickFinished; },
    assertUnchanged: () => store.assertUnchanged(), fence: () => { closed = true; cancelPoolStarts(); taskService.setOperationSignalHandler?.(null); cancelWake(); store.fence(); notify(); } };
}
