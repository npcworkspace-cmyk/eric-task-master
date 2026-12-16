import { createHash, randomUUID } from 'node:crypto';
import { open, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createFastBrowser, fastError, boundedInteger, delay, validateFastCondition } from './fast-browser.mjs';
import { redactSensitiveText, redactSensitiveValue } from '../lib/redaction.mjs';
import { createSingleSendTransport, validateTransport } from './single-send-transport.mjs';
import { ACTION_TYPES, MAX_BATCH_ACTIONS, actionHasEffect, normalizeOperationsCommand, sameDocument, validateAgentActionShape, AGENT_PAGE_COMMANDS, VERIFICATION_COMMANDS } from '../lib/operations-actions.mjs';
import { fingerprint, scopeIncludes } from '../lib/operations-contracts.mjs';
import { createOperationsDiagnostics } from '../lib/operations-diagnostics.mjs';
import { createAgentPageTools } from './agent-page-tools.mjs';
import { createAgentNetwork } from './agent-network.mjs';
import { createAgentActionProof } from './agent-action-proof.mjs';
import { createAgentVerification } from './agent-verification.mjs';
import { createAgentFrameTools } from './agent-frame-tools.mjs';
import { armAgentActionEvidence } from './agent-action-events.mjs';
import { validateBeforeUnloadAction } from './agent-dialogs.mjs';
import { beginOutcome, proveOutcome, confirmOutcome } from './browse-outcome.mjs';
import { entrySearch, validateProbe } from './agent-probe.mjs';
import { assessPageStability, primeViewport } from './agent-stability.mjs';
import { normalizeGoalPlan, planGoal } from './agent-goal.mjs';
import { readSignals, settleSignals, validateFeedback, watchTabs } from './browse-feedback.mjs';

const leases = new WeakMap();
const KINDS = new Set(['observe', 'batch', 'wait', 'screenshot', 'tabs', 'select-tab', 'reconcile', 'control', ...AGENT_PAGE_COMMANDS]);

function list(value, name, maximum = 24) {
  if (!Array.isArray(value) || value.length > maximum) throw fastError('INVALID_COMMAND', `${name} must be an array of at most ${maximum} items`);
  return value;
}

// Internal reference paths must not consume the Agent's small wire budget and
// hide otherwise compact controls. Explicit caller budgets/full captures keep
// their existing meaning; multi-scene capture shares one bounded allowance.
function observationOptions(options = {}, maxChars, captureMaxChars = 24000) {
  return { ...(maxChars ? { maxChars } : {}),
    ...(options.detail !== 'full' && options.maxChars === undefined && options.captureMaxChars === undefined ? { captureMaxChars } : {}), ...options };
}

function matchesScene(before, scene, current) {
  // Scene URLs may already be redacted. Check actual addresses on both
  // sides first: two different URLs can produce the very same preview.
  return before.pageId === current.pageId && before.url === current.url &&
    sameDocument(before.pageVersion, current.pageVersion) &&
    (!scene?.pageId || scene.pageId === current.pageId && sameDocument(scene.pageVersion, current.pageVersion) &&
      (scene.url === current.url || scene.url === redactSensitiveText(current.url)));
}

function readReceipt({ pageId, pageVersion, url }) {
  return { pageId, pageVersion, origin: new URL(url).origin, urlHash: fingerprint(url) };
}

// Only unguarded, local reads can share a single renderer snapshot. New
// options and structured actions take the full per-step path by default.
function plainReads(payload) {
  return payload.actions.length > 1 && !payload.preconditions.length && !payload.stopConditions.length && !payload.verify.length &&
    Object.keys(payload).every(k => ['direct','browse','actions','preconditions','stopConditions','verify','timeoutMs','diagnostics'].includes(k)) &&
    payload.actions.every(a => a.type === 'read' && a.effect === false &&
      typeof a.target?.ref === 'string' && /^r[1-9]\d{0,15}$/u.test(a.target.ref) && Object.keys(a.target).length === 1 &&
      Object.keys(a).every(k => ['type','target','actionId','effect'].includes(k)));
}

// Match only standalone status lines, not ordinary text like "Loading dock".
function resultPending(text) {
  return typeof text !== 'string' || /^(?:(?:loading|updating|fetching|searching|processing)(?: (?:results?|data))?|please wait|(?:正在)?(?:加载|查询|搜索|更新|处理|读取)(?:数据|结果)?中?|请稍[候等]|[.…。])[.…。 \t]*$/imu.test(text.normalize('NFKC').trim());
}

function waitCondition(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fastError('INVALID_CONDITION', 'Wait needs a structured condition');
  if (payload.condition !== undefined) return payload.condition;
  const { timeoutMs, pollMs, watch, watchId, once, deadline, eventType, summary, priority, health, cancelWatch, type, ...condition } = payload;
  return condition;
}

function validateWait(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fastError('INVALID_CONDITION', 'Wait needs a structured condition');
  if (payload.type === 'download') {
    if (payload.watch || payload.condition !== undefined || Object.keys(waitCondition(payload)).length) throw fastError('INVALID_CONDITION', 'Download waits cannot silently ignore a DOM condition or start a DOM watcher');
    return;
  }
  if (payload.type !== undefined) throw fastError('INVALID_CONDITION', 'Unsupported wait type');
  validateFastCondition(waitCondition(payload));
}

export function validateFastCommand(command) {
  command = normalizeOperationsCommand(command);
  if (!command || command.schemaVersion !== 1 || typeof command.commandId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/u.test(command.commandId) || !KINDS.has(command.kind)) {
    throw fastError('INVALID_COMMAND', 'Expected a versioned, uniquely identified bounded command');
  }
  if (Buffer.byteLength(JSON.stringify(command)) > 128 * 1024) throw fastError('COMMAND_TOO_LARGE', 'Command exceeds 128 KiB');
  if (command.kind === 'batch') {
    const payload = command.payload || {};
    list(payload.preconditions, 'preconditions').forEach(validateFastCondition);
    list(payload.stopConditions ?? [], 'stopConditions').forEach(validateFastCondition);
    const actions = list(payload.actions, 'actions', MAX_BATCH_ACTIONS);
    if (payload.nextProbe !== undefined) {
      if (!payload.browse || payload.openProbe !== undefined || payload.observation !== undefined) {
        throw fastError('INVALID_COMMAND', 'nextProbe needs public browse and its unfiltered destination');
      }
      entrySearch(payload.nextProbe);
    }
    if (payload.openProbe !== undefined) {
      if (command.commandId !== 'open-page' || actions.length !== 1 || actions[0]?.type !== 'navigate' ||
          actions[0].effect !== false || payload.observation !== undefined || payload.browse || payload.outcome) {
        throw fastError('INVALID_COMMAND', 'openProbe is only for the initial page navigation');
      }
      entrySearch(payload.openProbe);
    }
    list(payload.verify, 'verify').forEach(validateFastCondition);
    if (!actions.length) throw fastError('INVALID_COMMAND', 'Batch needs at least one supported action');
    const seen = new Set();
    for (const action of actions) {
      if (!action || typeof action.actionId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/u.test(action.actionId) || seen.has(action.actionId) || !ACTION_TYPES.includes(action.type)) throw fastError('INVALID_ACTION', 'Actions require unique identifiers and supported primitive types');
      seen.add(action.actionId);
      if (action.preconditions !== undefined) list(action.preconditions, 'action preconditions').forEach(validateFastCondition);
      for (const field of ['guard', 'expected']) if (action[field] !== undefined) validateFastCondition(action[field]);
      if (action.type === 'wait') validateWait(action.value);
      validateAgentActionShape(action);
      if (action.type === 'read-selection' && (!action.target || action.target.x !== undefined || actionHasEffect(action))) {
        throw fastError('INVALID_TARGET', 'Read selection requires one exact DOM target and is read-only');
      }
      if (action.dialog?.type === 'beforeunload') {
        if (actions.length !== 1) throw fastError('INVALID_DIALOG_RULE', 'A native leave decision must be the sole action in its command');
        validateBeforeUnloadAction(action);
      } else if (action.dialog !== undefined && (!['click', 'key'].includes(action.type) || !action.target || !action.expected || !actionHasEffect(action))) {
        throw fastError('INVALID_DIALOG_RULE', 'A native dialog requires one authorized target action and a positive result check');
      }
      if (action.evidence !== undefined && ['read', 'read-selection', 'locate', 'wait', 'download'].includes(action.type)) {
        throw fastError('INVALID_ACTION_EVIDENCE', 'Arm evidence around a dispatching primitive; use its own receiver for standalone download');
      }
    }
    validateFeedback(payload);
    boundedInteger(payload.timeoutMs, 20000, 60000, 'timeoutMs');
  }
  if (command.kind === 'probe') validateProbe(command.payload);
  if (command.kind === 'extract' && command.payload?.publicOnly !== undefined &&
      (typeof command.payload.publicOnly !== 'boolean' || command.payload.publicOnly && command.payload.mode !== 'article')) {
    throw fastError('INVALID_COMMAND','publicOnly is a boolean for article extraction');
  }
  if (command.kind === 'plan') command.payload = normalizeGoalPlan(command.payload);
  if (command.kind === 'wait' && !command.payload.health && !command.payload.cancelWatch) validateWait(command.payload);
  if (command.kind === 'reconcile') list(command.payload.verify ?? [], 'verify').forEach(validateFastCondition);
  return command;
}

function sameAcknowledgementScene(first, second) {
  if (first === second) return true;
  // The final component is ordinary DOM mutation revision. Keep both the
  // browser epoch (which changes on dialogs/actions) and document identity:
  // unrelated live counters must not make a cancelled dialog unacknowledgeable.
  const context = (version) => typeof version === 'string' && version.split(':').length >= 3 ? version.split(':').slice(0, -1).join(':') : null;
  const a = context(first), b = context(second);
  return Boolean(a && b && a === b);
}

const localReceiptTypes = new Set(['click', 'hover', 'fill', 'type', 'key', 'select', 'scroll', 'drag', 'navigate', 'back', 'forward', 'reload', 'new-tab', 'close-tab']);

export function createFastSession(runtime) {
  const { context, page, input = {}, signal, outputDir, durable: persist = async () => { throw fastError('DURABILITY_UNAVAILABLE', 'Manager persistence acknowledgement is required'); } } = runtime;
  const operationId = input.operationId;
  let mode = input.mode || 'operations';
  let cursorExplicit = typeof input.showCursor === 'boolean';
  let cursorEnabled = cursorExplicit ? input.showCursor : mode === 'operations';
  let humanOwned = Boolean(input.takeover);
  let freshObservation = false;
  let activeCommand = null;
  const measureRequested = (stage, run) => activeCommand?.command.payload?.diagnostics === true
    ? activeCommand.trace.measure(stage, run) : run();
  // Only read retries, only after an explicit browsing action. Never wrap
  // act(), authority, durable receipts or external effects in this loop.
  const transitionRead = async read => {
    for (;;) {
      try { return await read(); }
      catch (error) {
        if (error.code !== 'OBSERVATION_UNAVAILABLE' || !activeCommand?.readDeadline || humanOwned || browser.unsafe ||
            ['INVALID_SELECTOR', 'DOM_TYPE_ERROR', 'DOM_RANGE_ERROR'].includes(error.details?.cause)) throw error;
        // A router can commit after a slow first read. Budget from the first
        // actual failure, shared by metadata and scene, not from the click.
        const now = performance.now();
        activeCommand.readStarted ??= now;
        // A committed navigation can still be waiting for its first HTML
        // chunk. After short polls, wait once on the browser event instead
        // of repeatedly querying the empty document or sending another click.
        const pendingRoot = error.details?.cause === 'DOCUMENT_NOT_READY';
        const readUntil = Math.min(activeCommand.readDeadline, activeCommand.readStarted + (pendingRoot ? 1800 : 650));
        const wait = [45, 90, 160, 250, 380, 520][activeCommand.readRetries];
        if (pendingRoot && activeCommand.readRetries === 6 && browser.page?.waitForLoadState) {
          const timeout = Math.floor(Math.min(2000, activeCommand.readDeadline - now - 100, activeCommand.readStarted + 3700 - now));
          if (timeout < 100) throw error;
          activeCommand.readRetries++;
          const stop = activeCommand.controller.signal;
          let cancel;
          try {
            check();
            await Promise.race([
              browser.page.waitForLoadState('domcontentloaded', { timeout }).catch(() => {}),
              new Promise(resolve => { cancel = resolve; stop.addEventListener('abort', cancel, {once:true}); })
            ]);
          } finally { if (cancel) stop.removeEventListener('abort', cancel); }
          check();
          if (humanOwned || browser.unsafe) throw error;
          continue;
        }
        if (!wait || (!pendingRoot && activeCommand.readRetries >= 4) || now + wait >= readUntil) throw error;
        activeCommand.readRetries++;
        await delay(wait, activeCommand.controller.signal);
        check();
      }
    }
  };
  const readPageMetadata = () => transitionRead(() => measureRequested('page-check', () => browser.meta()));
  const durable = (type, payload) => activeCommand?.trace
    ? activeCommand.trace.measure(type === 'authorize' ? 'authority' : `durable:${type}`, () => persist(type, payload), { actionId: payload?.actionId })
    : persist(type, payload);
  let disposed = false;
  let terminal = false;
  let commandResultUnknown = null;
  let authority = input.authorization || {};
  let writeUnknown = Boolean(input.reconcileRequired);
  let lastReadCommand = null;
  let lastObservation = null;
  let unreadablePage = null;
  // Per-worker only: no extra IPC, no form data retained, no authority change.
  const misses = new Map();
  const progressKey = (state, step) => fingerprint([state.pageId, state.url,
    state.pageVersion?.split(':').slice(1, -1).join(':') || state.pageVersion, step]);
  const trackAttempt = (state, step) => {
    const key = progressKey(state, step);
    const count = misses.get(key)?.count || 0;
    if (count >= 2) throw fastError('NO_PROGRESS', 'Two attempts made no progress. Change the route or target, handle the blocker, or report it. Do not repeat.', { attempts: count });
    activeCommand.attempt = key;
    activeCommand.attemptPage = state.pageId;
  };
  const recordMiss = () => {
    const key = activeCommand.attempt;
    if (!key) return;
    const count = (misses.get(key)?.count || 0) + 1;
    misses.set(key, { count, pageId: activeCommand.attemptPage });
    if (misses.size > 32) misses.delete(misses.keys().next().value);
    return { attempts: count, remaining: Math.max(0, 2 - count), next: count >= 2 ? 'change-route-or-stop' : 'inspect-before-retry' };
  };
  let startupNavigationAvailable = !humanOwned;
  const attempted = new Set(input.completedActionIds || []);
  const watches = new Map();
  const eventKeys = new Map();
  const pendingEvents = new Set();
  const abortController = new AbortController();
  const publish = async (event) => {
    if (disposed) return;
    const dedupeKey = event.dedupeKey || `${event.type}:${operationId}`;
    const old = eventKeys.get(dedupeKey);
    if (old && Date.now() - old < 1000 && event.priority !== 'high') return;
    eventKeys.set(dedupeKey, Date.now());
    while (eventKeys.size > 128) eventKeys.delete(eventKeys.keys().next().value);
    const promise = durable('event', { operationId, ...event, dedupeKey });
    pendingEvents.add(promise);
    try { await promise; } finally { pendingEvents.delete(promise); }
  };
  const network = createAgentNetwork();
  const actionProofs = createAgentActionProof();
  const verification = createAgentVerification();
  const frameTools = createAgentFrameTools({ getOrigins: () => {
    const exact = Array.isArray(authority.origins) ? authority.origins.filter((origin) => origin !== '*') : [];
    if (authority.origins?.includes('*')) {
      try { const url = new URL(browser.page.url()); if (['http:', 'https:'].includes(url.protocol)) exact.push(url.origin); }
      catch { /* No network origin has been authorized for this view. */ }
    }
    return exact;
  } });
  const pageTools = createAgentPageTools({ frameTools });
  const browser = runtime.browserAdapter || createFastBrowser({ page, context, signal, outputDir, pageTools, frameTools, showCursor: cursorEnabled, onEvent: publish });
  let transport = null;
  const transportReady = input.singleSendTransport === true ? Promise.resolve().then(async () => {
    if (!runtime.singleSendPolicyReady || input.browserSelection?.kind !== 'profile') throw fastError('TRANSPORT_CONTEXT_UNSUPPORTED', 'Single-send transport requires the explicitly selected owned context with service workers blocked');
    transport = await createSingleSendTransport({ context, signal, onBlocked: publish, authorizeForward: async (binding, metadata) => {
      check();
      if (activeCommand?.command.commandId !== binding.commandId || humanOwned) throw fastError('TRANSPORT_STOPPED', 'Original action no longer owns the page');
      const scope = await protectedScope(binding.command);
      const ack = await durable('transport-forward', { operationId, commandId: binding.commandId, actionId: binding.actionId, authorizationVersion: binding.command.authorizationVersion,
        ...scope.identity, origin: new URL(scope.state.url).origin, pageId: scope.state.pageId, pageVersion: scope.state.pageVersion, ...metadata });
      check();
      if (!ack?.acknowledged || humanOwned) throw fastError('TRANSPORT_STOPPED', 'Current forwarding authorization was not confirmed');
    } });
  }) : Promise.resolve();
  transportReady.catch(() => {});
  const abort = () => { terminal = true; activeCommand?.controller.abort(signal?.reason || fastError('TASK_STOPPED', 'Stopped')); abortController.abort(); transport?.pause(true); void browser.pauseCursor?.(true); };
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  const check = () => {
    if (signal?.aborted || terminal || disposed) throw signal?.reason || fastError('TASK_STOPPED', 'Session stopped');
    if (activeCommand?.controller.signal.aborted) throw activeCommand.controller.signal.reason || fastError('TASK_STOPPED', 'Command stopped');
  };
  const proofContext = (scope) => ({
    ...scope.state, accountId: scope.identity?.accountId, resourceId: scope.identity?.resourceId, authorizationVersion: authority.version
  });
  const conditions = async (values, expected, ensure = check) => {
    ensure();
    for (const condition of values) {
      ensure();
      const matched = await browser.condition(condition);
      ensure();
      if (matched !== expected) return false;
    }
    return true;
  };
  const assertPage = async (command, { version = false } = {}) => {
    check();
    const state = await readPageMetadata();
    if (command.pageId && command.pageId !== state.pageId) throw fastError('STALE_OBSERVATION', 'Selected page identity changed');
    const observedVersion = command.pageVersion || lastObservation?.pageVersion;
    if (version && (!sameDocument(observedVersion, state.pageVersion) || !command.pageId && lastObservation?.pageId !== state.pageId)) throw fastError('STALE_OBSERVATION', 'Selected document changed; observe the current page before acting');
    if (browser.unsafe) throw fastError(browser.unsafe, 'Unexpected page state; inspect and reconcile before continuing');
    return state;
  };
  const refreshAuthority = async (command, details = {}) => {
    check();
    const approval = await durable('authorize', { operationId, commandId: command.commandId, authorizationVersion: command.authorizationVersion, kind: command.kind === 'batch' ? 'observe' : command.kind, effect: false, ...details });
    authority = approval.authorization || approval;
    if (authority.revokedAt || (authority.scope !== 'profile' || authority.expiresAt != null) && (!Number.isFinite(Date.parse(authority.expiresAt)) || Date.parse(authority.expiresAt) <= Date.now())) throw fastError('AUTHORIZATION_EXPIRED', 'Authorization is revoked or expired');
    if (command.authorizationVersion !== authority.version) throw fastError('AUTHORIZATION_CHANGED', 'Authorization version changed');
    if (command.payload?.direct && command.payload.browse && (approval.takeover || approval.automationPaused)) {
      throw fastError('MANUAL_TAKEOVER', 'Human owns this page');
    }
    if (activeCommand?.readScene) {
      if (authority.scope !== 'profile' || authority.accountId !== activeCommand.readScene.accountId) throw fastError('ACCOUNT_CHANGED', 'Profile changed during the read');
      if (!scopeIncludes(authority.allowedActions, 'read')) throw fastError('ACTION_NOT_ALLOWED', 'Read is outside authorization');
    }
    if (details.origin && !scopeIncludes(authority.origins, details.origin)) throw fastError('ORIGIN_OUT_OF_SCOPE', 'Page origin is outside authorization');
    check();
    return authority;
  };
  const protectedScope = async (command, { bootstrap = false, backgroundRead = false, readOnly = false, selectedPage, version = false } = {}) => {
    const state = selectedPage ? await assertPage(selectedPage, { version }) : await readPageMetadata();
    const background = backgroundRead ? { backgroundRead: true } : {};
    // A failed navigation can commit Chromium's own error document. Never
    // expose its contents or permit actions on it. A new explicit observation
    // can bootstrap exactly one authorized, read-only navigation away.
    if (state.url === 'chrome-error://chromewebdata/' && bootstrap && authority.scope === 'profile') {
      const { actions, preconditions, stopConditions } = command.payload || {};
      const next = actions?.[0];
      if (command.kind !== 'observe' && !(command.kind === 'batch' && actions?.length === 1 &&
          next?.type === 'navigate' && next.effect === false && !next.guard && !next.beforeTarget &&
          !next.preconditions?.length && !preconditions?.length && !stopConditions?.length &&
          !next.interaction && !next.preflightId && !next.transport && !next.target)) {
        throw fastError('ORIGIN_OUT_OF_SCOPE', 'Browser error page requires a fresh observation and a new navigation');
      }
      await refreshAuthority(command, background);
      if (authority.scope !== 'profile') throw fastError('ORIGIN_OUT_OF_SCOPE', 'Cannot bootstrap this scope');
      return { state: { pageId: state.pageId, pageVersion: state.pageVersion, url: 'about:blank', title: '', navigationError: true }, identity: null, bootstrap: true };
    }
    if (state.url === 'about:blank' && bootstrap) {
      await refreshAuthority(command, background);
      return { state: { pageId: state.pageId, pageVersion: state.pageVersion, url: 'about:blank', title: '' }, identity: null, bootstrap: true };
    }
    let origin;
    try { const url = new URL(state.url); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(); origin = url.origin; }
    catch { throw fastError('ORIGIN_OUT_OF_SCOPE', 'Page has no authorized HTTP(S) origin'); }
    // Check origin with current Manager authority before reading business identity or content.
    await refreshAuthority(command, { origin, ...background });
    let identity, identityStatus;
    if (authority.scope === 'profile') {
      identity = { accountId: authority.accountId, resourceId: state.url };
      identityStatus = { scope: 'profile', websiteAccountVerified: false };
      if (!scopeIncludes(authority.resourceIds, identity.resourceId)) throw fastError('RESOURCE_OUT_OF_SCOPE', 'Page URL is outside the configured resource scope');
    } else {
      try {
        identity = await browser.identity(input.identity, { timeoutMs: readOnly ? 0 : 5000 });
        if (!identity?.accountId || !identity.resourceId) throw fastError('IDENTITY_UNVERIFIED', 'Actual account/resource identity is not ready');
        if (identity.accountId !== authority.accountId) throw fastError('ACCOUNT_CHANGED', 'Page account is outside authorization');
        if (!scopeIncludes(authority.resourceIds, identity.resourceId)) throw fastError('RESOURCE_OUT_OF_SCOPE', 'Page resource is outside authorization');
        if (command.payload?.resourceId && command.payload.resourceId !== identity.resourceId) throw fastError('RESOURCE_OUT_OF_SCOPE', 'Requested resource does not match actual page evidence');
        identityStatus = { scope: 'identity', verified: true };
      } catch (error) {
        if (!readOnly) throw error;
        // Inspection is how an Agent discovers account menus and diagnoses an
        // outdated selector. A missing identity must not hide that very page.
        return { state, identity: null, identityStatus: { scope: 'identity', verified: false, reason: error.code || 'IDENTITY_UNVERIFIED', details: error.details || null }, bootstrap: false };
      }
      // Strict identity was read from the browser across an asynchronous gap;
      // revalidate it. Profile identity above is derived synchronously from the
      // authority just returned, so repeating that same RPC adds no new check.
      await refreshAuthority(command, { origin, ...identity, ...background });
    }
    for (const [name, eventType, code] of [['loginExpired', 'login.expired', 'LOGIN_EXPIRED'], ['permissionChanged', 'permission.changed', 'PERMISSION_CHANGED']]) {
      if (input.safetyConditions?.[name] && await browser.condition(input.safetyConditions[name])) {
        await publish({ type: eventType, dedupeKey: `safety:${eventType}:${operationId}`, summary: 'Configured page safety condition requires main Agent review', priority: 'high' });
        if (!readOnly) throw fastError(code, 'Configured page safety condition prevents effects; inspect the current page');
        identityStatus.warning = code;
      }
    }
    return { state, identity, identityStatus, bootstrap: false };
  };
  const authorize = async (command, action, identity, url, localReceipt = false) => {
    check();
    const approval = await durable('authorize', {
      operationId, commandId: command.commandId, actionId: action.actionId,
      authorizationVersion: command.authorizationVersion,
      kind: action.kind || action.type, primitive: action.type, effect: actionHasEffect(action),
      ...(localReceipt ? { localReceipt: true } : {}),
      accountId: identity?.accountId || authority.accountId,
      resourceId: identity?.resourceId || null,
      origin: new URL(['navigate', 'new-tab'].includes(action.type) && action.value ? action.value : url).origin,
      proposed: action.proposed ?? action.value, before: action.before,
      businessKey: action.businessKey, currency: action.currency, budgetType: action.budgetType,
      field: action.field, dataAsOf: action.dataAsOf, dataRange: action.dataRange, attribution: action.attribution,
      interaction: action.interaction, observedReplyToId: action.observedReplyToId
    });
    authority = approval.authorization || approval;
    if (approval.takeover || approval.automationPaused || humanOwned) throw fastError('MANUAL_TAKEOVER', 'Human owns this page');
    if (authority.revokedAt || (authority.expiresAt && Date.parse(authority.expiresAt) <= Date.now())) throw fastError('AUTHORIZATION_EXPIRED', 'Authorization is revoked or expired');
    if (command.authorizationVersion !== authority.version) throw fastError('AUTHORIZATION_CHANGED', 'Authorization version changed');
    if (identity && authority.accountId !== identity.accountId) throw fastError('ACCOUNT_CHANGED', 'Page account does not match authorization');
    if (identity?.resourceId && !scopeIncludes(authority.resourceIds, identity.resourceId)) throw fastError('RESOURCE_OUT_OF_SCOPE', 'Page resource is outside authorization');
    const origin = new URL(['navigate', 'new-tab'].includes(action.type) && action.value ? action.value : url).origin;
    if (!scopeIncludes(authority.origins, origin)) throw fastError('ORIGIN_OUT_OF_SCOPE', 'Target origin is outside authorization');
    if (!scopeIncludes(authority.allowedActions, action.kind || action.type)) throw fastError('ACTION_NOT_ALLOWED', 'Action is outside authorization');
    check();
    return authority;
  };
  const waitFor = async (payload, commandSignal = activeCommand?.controller.signal || abortController.signal, groupDeadlineAt = Infinity) => {
    const timeoutMs = boundedInteger(payload.timeoutMs, 5000, 60000, 'timeoutMs');
    const pollMs = boundedInteger(payload.pollMs, 200, 2000, 'pollMs', 25);
    const started = performance.now(), deadlineAt = Math.min(started + timeoutMs, groupDeadlineAt);
    const remaining = () => {
      check();
      if (commandSignal?.aborted) throw commandSignal.reason || fastError('TASK_STOPPED', 'Wait stopped');
      const left = deadlineAt - performance.now();
      if (left <= 0) throw fastError('CONDITION_TIMEOUT', 'Local condition did not become true before its deadline');
      return Math.ceil(left);
    };
    if (payload.type === 'download') {
      const download = await browser.page.waitForEvent('download', { timeout: remaining() });
      remaining();
      const failure = await download.failure();
      remaining();
      if (failure) throw fastError('DOWNLOAD_FAILED', 'Download failed');
      return { matched: true, type: 'download', suggestedFilename: download.suggestedFilename(), elapsedMs: Math.round(performance.now() - started) };
    }
    for (;;) {
      remaining();
      let source;
      try {
        if (activeCommand) source = (await protectedScope(activeCommand.command, { readOnly: true })).state;
        remaining();
        if (browser.unsafe) throw fastError(browser.unsafe, 'Unexpected page state during wait');
        const matched = await browser.condition(waitCondition(payload));
        remaining();
        if (matched) return { matched: true, elapsedMs: Math.round(performance.now() - started) };
      } catch (error) {
        if (error.code !== 'OBSERVATION_UNAVAILABLE' && !/execution context was destroyed|cannot find context/iu.test(error.message || '')) throw error;
      }
      const ms = Math.min(pollMs, remaining());
      if (browser.waitForChange && source) await browser.waitForChange(source, ms, commandSignal);
      else await delay(ms, commandSignal);
    }
  };
  const startWatch = async (payload) => {
    if (watches.size >= 8) throw fastError('WATCH_LIMIT', 'At most eight local watchers per session');
    const watchId = payload.watchId || `watch_${randomUUID().slice(0, 12)}`;
    if (watches.has(watchId)) throw fastError('WATCH_EXISTS', 'Watcher already exists');
    const pollMs = boundedInteger(payload.pollMs, 1000, 30000, 'pollMs', 100);
    const controller = new AbortController();
    const sourceCommand = activeCommand.command;
    const watcher = { controller, lastCheckAt: null, checks: 0, healthy: true, matched: false, pageId: null };
    watches.set(watchId, watcher);
    watcher.done = (async () => {
      let lastEpoch;
      let unavailableSince = null;
      while (!controller.signal.aborted && !disposed && !terminal) {
        try {
          if (payload.deadline && Date.now() >= Date.parse(payload.deadline)) {
            await publish({ type: 'watch.deadline', dedupeKey: `deadline:${watchId}`, summary: 'Watcher deadline reached', priority: 'high', payload: { watchId } });
            break;
          }
          const { state } = await protectedScope(sourceCommand, { backgroundRead: true });
          const currentEpoch = state.pageVersion.split(':').slice(1, -1).join(':');
          if (lastEpoch && currentEpoch !== lastEpoch) await publish({ type: 'watch.rebound', dedupeKey: `rebound:${watchId}:${currentEpoch}`, summary: 'Watcher rebound after navigation', payload: { watchId } });
          lastEpoch = currentEpoch;
          watcher.pageId = state.pageId; watcher.lastCheckAt = new Date().toISOString(); watcher.checks += 1; watcher.healthy = true;
          const matched = await browser.condition(waitCondition(payload));
          unavailableSince = null;
          if (matched && !watcher.matched) await publish({ type: payload.eventType || 'watch.changed', dedupeKey: `${watchId}:${state.pageVersion}`, summary: payload.summary || 'Defined page condition matched', priority: payload.priority || 'normal', payload: { watchId, pageId: state.pageId, pageVersion: state.pageVersion } });
          watcher.matched = matched;
          if (matched && payload.once) break;
        } catch (error) {
          if (controller.signal.aborted || disposed || terminal) break;
          watcher.healthy = false;
          const transient = error.code === 'OBSERVATION_UNAVAILABLE' || /execution context was destroyed|cannot find context|navigation/iu.test(error.message || '');
          if (transient) {
            unavailableSince ??= Date.now();
            if (Date.now() - unavailableSince < 5000) { try { await delay(Math.min(pollMs, 250), controller.signal); } catch { break; } continue; }
          }
          await publish({ type: error.code === 'BROWSER_DISCONNECTED' ? 'browser.disconnected' : 'watch.failed', dedupeKey: `watch-failed:${watchId}`, summary: error.code || 'OBSERVATION_UNAVAILABLE', priority: 'high', payload: { watchId } });
          break;
        }
        try { await delay(pollMs, controller.signal); } catch { break; }
      }
    })();
    // Only active watches consume slots. Matching once, timing out and
    // losing authority are all terminal, even without explicit cancellation.
    watcher.done.catch(() => { watcher.healthy = false; }).finally(() => {
      if (watches.get(watchId) === watcher) watches.delete(watchId);
    });
    return { watchId, healthy: true, pollMs };
  };
  const control = ({ action, mode: nextMode } = {}) => {
    if (action === 'resume' && verification.status().locked) throw fastError('VERIFICATION_LOCKED', 'Complete the scoped verification handback first');
    actionProofs.clear();
    misses.clear();
    unreadablePage = null;
    if (['stop', 'takeover', 'pause'].includes(action)) void network.stop().catch(() => {});
    if (action === 'stop') { terminal = true; activeCommand?.controller.abort(fastError('TASK_STOPPED', 'Session stopped')); abortController.abort(); transport?.pause(true); void browser.pauseCursor?.(true); }
    if (action === 'takeover' || action === 'pause') {
      humanOwned = true; activeCommand?.controller.abort(fastError('MANUAL_TAKEOVER', 'Human took over or paused the page'));
      transport?.pause(true);
      void browser.pauseCursor?.(true);
      for (const watcher of watches.values()) watcher.controller.abort();
    } else if (action === 'resume') { humanOwned = false; transport?.pause(false); mode = nextMode || mode; if (!cursorExplicit) { cursorEnabled = mode === 'operations'; void browser.setCursorEnabled?.(cursorEnabled); } void browser.pauseCursor?.(false); }
    freshObservation = false;
    lastObservation = null;
    startupNavigationAvailable = false;
    browser.invalidate();
    return { mode, automationPaused: humanOwned, cursorEnabled, requiresObservation: true };
  };
  const handleControl = (value = {}) => {
    if (value.action === 'cursor') {
      if (typeof value.visible !== 'boolean') throw fastError('INVALID_COMMAND', 'Cursor visibility must be boolean');
      cursorExplicit = true; cursorEnabled = value.visible;
      return Promise.resolve(browser.setCursorEnabled?.(cursorEnabled)).then(() => ({ mode, automationPaused: humanOwned, cursorEnabled }));
    }
    return control(value);
  };
  const unsubscribe = runtime.onControl?.(handleControl);
  let lastSafetyIssue = null;
  let guardianUnavailableSince = null;
  const guardian = (async () => {
    while (!disposed && !terminal && !abortController.signal.aborted) {
      try { await delay(1000, abortController.signal); } catch { break; }
      if (disposed || terminal || activeCommand || !freshObservation || humanOwned || !input.identity || !lastReadCommand) continue;
      let issue = null;
      try {
        const { state } = await protectedScope(lastReadCommand, { bootstrap: true, backgroundRead: true });
        if (state.url === 'about:blank') continue;
        if (input.safetyConditions?.loginExpired && await browser.condition(input.safetyConditions.loginExpired)) issue = 'login.expired';
        else if (input.safetyConditions?.permissionChanged && await browser.condition(input.safetyConditions.permissionChanged)) issue = 'permission.changed';
        else {
          const identity = await browser.identity(input.identity);
          if (identity.accountId !== authority.accountId || identity.resourceId && !authority.resourceIds?.includes(identity.resourceId)) issue = 'identity.changed';
        }
        guardianUnavailableSince = null;
      } catch (error) {
        if (error.code === 'OBSERVATION_UNAVAILABLE' || /execution context was destroyed|cannot find context|navigation/iu.test(error.message || '')) {
          guardianUnavailableSince ??= Date.now();
          if (Date.now() - guardianUnavailableSince < 5000) continue;
        }
        issue = error.code === 'LOGIN_EXPIRED' ? 'login.expired' : error.code === 'PERMISSION_CHANGED' ? 'permission.changed' : error.code === 'BROWSER_DISCONNECTED' ? 'browser.disconnected' : 'watch.failed';
      }
      if (issue && issue !== lastSafetyIssue) {
        freshObservation = false;
        await publish({ type: issue, dedupeKey: `safety:${issue}:${operationId}`, summary: 'Current browser context needs main Agent review', priority: 'high' });
      }
      lastSafetyIssue = issue;
    }
  })();
  guardian.catch(() => { freshObservation = false; });

  async function batch(command) {
    const payload = command.payload;
    const started = performance.now();
    const timeoutMs = boundedInteger(payload.timeoutMs, 20000, 60000, 'timeoutMs');
    const deadlineAt = started + timeoutMs;
    const remaining = (cap = Infinity) => {
      check();
      const left = deadlineAt - performance.now();
      if (left <= 0) throw fastError('CONDITION_TIMEOUT', 'Action group exceeded its bounded duration');
      return Math.min(cap, Math.ceil(left));
    };
    const within = async operation => { remaining(); const value = await operation(); remaining(); return value; };
    if (humanOwned) throw fastError('MANUAL_TAKEOVER', 'Human owns this page');
    if (payload.browse === true && (authority.scope !== 'profile' || writeUnknown || input.effectPolicy === 'prepared' || transport)) {
      throw fastError('BROWSE_SCOPE_REQUIRED', 'Use browse only in a general Profile with no pending external effect or strict policy');
    }
    if (writeUnknown && payload.actions.some(actionHasEffect)) throw fastError('RECONCILE_REQUIRED', 'A previous effect is unresolved; inspect/read back before another effect');
    const [first] = payload.actions;
    const collectPage = payload.collectPage === true;
    const openingNavigation = startupNavigationAvailable && authority.scope === 'profile' && (payload.actions.length === 1 || collectPage) &&
      ['navigate', 'new-tab'].includes(first.type) && !actionHasEffect(first) && !humanOwned;
    if (payload.openProbe && !openingNavigation) throw fastError('INVALID_COMMAND', 'openProbe requires an initial Profile navigation');
    if (collectPage && (authority.scope !== 'profile' || writeUnknown || verification.status().locked)) {
      throw fastError('LIVE_SESSION_CHANGED', 'Inspect the original Profile before continuing collection');
    }
    const leavingUnreadable = !freshObservation && unreadablePage && authority.scope === 'profile' &&
      !writeUnknown && !transport && input.effectPolicy !== 'prepared' && !verification.status().locked &&
      payload.actions.length === 1 && !payload.preconditions.length && !payload.stopConditions.length && !payload.verify.length &&
      first.type === 'navigate' && first.effect === false &&
      Object.keys(first).every(key => ['actionId', 'type', 'value', 'effect'].includes(key));
    if (!freshObservation && !openingNavigation && !leavingUnreadable) throw fastError('OBSERVATION_REQUIRED', 'Read the current page before target-based actions; a general session can open its first URL directly');
    startupNavigationAvailable = false;
    const initialScope = await within(() => protectedScope(command, { bootstrap: true, readOnly: !payload.actions.some(actionHasEffect),
      selectedPage: command, version: freshObservation }));
    if (leavingUnreadable && (authority.scope !== 'profile' || initialScope.state.pageId !== unreadablePage.pageId ||
        initialScope.state.url !== unreadablePage.url || !sameDocument(initialScope.state.pageVersion, unreadablePage.pageVersion))) {
      throw fastError('STALE_OBSERVATION', 'The unreadable document changed; inspect again');
    }
    unreadablePage = null;
    if (initialScope.bootstrap && authority.scope !== 'profile' && (payload.actions.length !== 1 || payload.actions[0].type !== 'navigate')) throw fastError('BOOTSTRAP_NAVIGATION_REQUIRED', 'A strict-identity session starts with one authorized navigation before account-bound effects');
    const results = [];
    const expectedMatched = new Set();
    // Only a compact, explicitly local action list is tied to one scene.
    // Guarded writes and explicit multi-page commands retain their contracts.
    const direct = payload.direct === true && payload.browse === true;
    if (direct && lastObservation && !matchesScene(lastObservation, null, initialScope.state)) {
      throw fastError('SCENE_CHANGED', 'The current address or document changed since observation. Inspect before acting.');
    }
    if (direct) activeCommand.steps = results;
    const originalTabs = direct && payload.actions.length > 1 ? new Set(context.pages()) : null;
    const beforeExpected = new Map();
    let beforeGroup = null;
    let groupSampled = false;
    const sample = async (predicates) => {
      let unknown = false;
      for (const predicate of predicates) {
        try {
          const observed = await within(() => browser.condition(predicate));
          if (observed === false) return false;
          if (observed !== true) unknown = true;
        } catch (error) {
          if (!['TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET', 'OBSERVATION_UNAVAILABLE', 'STALE_OBSERVATION'].includes(error.code)) throw error;
          unknown = true;
        }
      }
      return unknown ? null : true;
    };
    const verifyExpected = async (action) => {
      if (action.expected === undefined) return;
      // A late async transition needs more readback time, not a second action.
      const readbackMs = remaining(action.effect === false ? 16000 : 5000);
      await within(() => activeCommand.trace.measure('verification', () => waitFor({ condition: action.expected, timeoutMs: readbackMs }, undefined, deadlineAt), { actionId: action.actionId, actionType: action.type }));
      expectedMatched.add(action.actionId);
    };
    const pending = [];
    activeCommand.pending = pending;
    if (!await conditions(payload.preconditions, true, remaining)) throw fastError('PRECONDITION_FAILED', 'Batch precondition no longer holds');
    let routeKey, previousResult;
    // Do not compare the final read with a later, already-updated observation.
    // Keep the original document and tabs pinned through receipt handoff.
    if (direct && payload.actions.at(-1)?.type === 'read') {
      activeCommand.readScene = { state:initialScope.state, accountId:authority.accountId, tabs:originalTabs ?? new Set(context.pages()) };
    }
    // The baseline and candidate stay in this Worker, never in the action log.
    const sampleResult = async target => {
      if (!scopeIncludes(authority.allowedActions, 'read')) throw fastError('ACTION_NOT_ALLOWED', 'Read is outside authorization');
      const text = await within(() => browser.sampleResult(target, remaining(500)));
      const state = await within(() => assertPage(command));
      if (humanOwned || !matchesScene(initialScope.state, null, state) ||
          context.pages().some(tab => !originalTabs.has(tab))) {
        throw fastError('SCENE_CHANGED', 'Inspect the new scene without repeating the gesture');
      }
      return { text: resultPending(text) ? null : text, state };
    };
    const readChanged = async target => {
      const until = performance.now() + remaining(3500);
      let candidate, since;
      while (performance.now() < until) {
        const { text, state } = await sampleResult(target);
        const now = performance.now();
        if (now >= until) break;
        if (candidate !== text) { candidate = text; since = now; }
        const changed = text && text !== previousResult;
        const quiet = 120 - (now - since);
        if (changed && quiet <= 0) return { text, state };
        await browser.waitForChange(state, Math.min(changed ? quiet : 125, until - now), activeCommand.controller.signal, target.ref);
      }
      throw fastError('CHANGE_UNVERIFIED', 'No stable changed text. Inspect the page without repeating the gesture.');
    };
    if (payload.outcome) {
      const route = payload.actions.map(({ type, target, value }) => ({ type, target, value }));
      trackAttempt(initialScope.state, ['outcome', payload.outcome.id, route]);
      routeKey = activeCommand.attempt;
      activeCommand.attempt = null;
      if (initialScope.identityStatus?.warning) throw fastError(initialScope.identityStatus.warning, 'Inspect the current warning before verification');
      await within(() => beginOutcome(payload.outcome, browser, initialScope.state));
    }
    for (const [index, action] of payload.actions.entries()) {
      if (activeCommand.delivery) (activeCommand.priorActionIds ??= []).push(activeCommand.delivery.actionId);
      activeCommand.delivery = null;
      activeCommand.readDeadline = null;
      remaining();
      if (action.pageId && action.pageId !== (await within(() => browser.meta())).pageId) {
        await within(() => browser.selectTab(action.pageId, { authorization: authority, identity: input.identity }));
      }
      // Before an explicit tab change or page precondition, the first step is
      // already on the freshly authorized batch scene. Keep the separate live
      // read/document checks and effect authorization below.
      const scope = index === 0 && !action.pageId && !payload.preconditions.length ? initialScope
        : await within(() => protectedScope(command, { bootstrap: true, readOnly: !actionHasEffect(action),
          selectedPage: { ...command, pageId: action.pageId } }));
      const state = scope.state;
      if (direct && (scope.identityStatus?.warning || scope.identityStatus?.verified === false ||
          index > 0 && (!matchesScene(initialScope.state, null, state) ||
            context.pages().some(tab => !originalTabs.has(tab))))) {
        throw fastError('SCENE_CHANGED', 'Inspect the new page or tab before continuing this group');
      }
      if (collectPage && (scope.identityStatus?.warning || scope.identityStatus?.verified === false)) {
        throw fastError(scope.identityStatus.warning || 'IDENTITY_UNVERIFIED', 'Inspect the original Profile before continuing collection');
      }
      if (collectPage && index && !matchesScene(activeCommand.destination, null, state)) {
        throw fastError('COLLECTION_DESTINATION_CHANGED', 'Page changed between navigation and read');
      }
      if (payload.outcome && (state.pageId !== initialScope.state.pageId || new URL(state.url).origin !== payload.outcome.origin)) {
        throw fastError('OUTCOME_SCOPE_CHANGED', 'The next step is outside the outcome page');
      }
      activeCommand.attempt = null;
      if (!actionHasEffect(action) && ['click', 'fill', 'select', 'key', 'hover', 'type'].includes(action.type)) {
        trackAttempt(state, [action.type, action.target, action.value, action.expected]);
      }
      for (const target of [action.target, action.to]) if (target?.frameUrl !== undefined) {
        let origin;
        try {
          const url = new URL(target.frameUrl);
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || target.x !== undefined) throw new Error();
          origin = url.origin;
        } catch { throw fastError('INVALID_TARGET', 'Frame targets require an exact authorized HTTP(S) frame URL and a DOM locator'); }
        if (!scopeIncludes(authority.origins, origin)) throw fastError('ORIGIN_OUT_OF_SCOPE', 'Frame is outside operation authorization');
      }
      if (payload.nextProbe && action.type === 'click') {
        const signal = activeCommand.controller.signal;
        const assessment = await within(() => assessPageStability(browser.page, {
          phase:'before-click', budgetMs:remaining(), expectedUrl:state.url, signal
        }));
        if (['loading','changing'].includes(assessment.state)) {
          throw fastError('TARGET_NOT_ACTIONABLE', 'Page still changing; inspect before clicking',
            { stability:assessment, next:'inspect-current-page', dispatched:false });
        }
      }
      if (action.preconditions && !await conditions(action.preconditions, true, remaining)) throw fastError('PRECONDITION_FAILED', 'Action precondition no longer holds');
      for (const condition of payload.stopConditions || []) if (await within(() => browser.condition(condition))) throw fastError('STOP_CONDITION', 'Configured stop condition matched');
      if (['read', 'read-selection', 'locate'].includes(action.type)) {
        if (!scopeIncludes(authority.allowedActions, action.type)) throw fastError('ACTION_NOT_ALLOWED', 'Read action is outside authorization');
        if (!index && direct && browser.readRefs && authority.scope === 'profile' && !scope.bootstrap &&
            !input.identity && !input.safetyConditions && plainReads(payload)) {
          const { texts, pageVersion } = await within(() => browser.readRefs(payload.actions.map(a => a.target.ref), state));
          const receipt = readReceipt({ ...state, pageVersion });
          for (const [i, { actionId }] of payload.actions.entries()) {
            if (typeof texts[i] !== 'string') throw fastError('STALE_OBSERVATION', 'Observed target or record changed; observe again');
            results.push({ actionId, text: texts[i], readProof: { ...receipt, actionId, outcome: 'verified' } });
          }
          break;
        }
        const checkReadDocument = async () => {
          const actual = await within(() => assertPage({ ...command, pageId: action.pageId }));
          if (actual.pageId !== scope.state.pageId || !sameDocument(actual.pageVersion, scope.state.pageVersion) ||
              collectPage && !matchesScene(activeCommand.destination, null, actual) ||
              actual.url !== scope.state.url) {
            throw fastError('STALE_OBSERVATION', 'Document changed during the read; observe the current page again');
          }
        };
        await checkReadDocument();
        // A chain can contain several unrelated reads. Scope their proof to
        // each result; a single command-level receipt would only prove the last.
        const stepRead = direct && payload.actions.length > 1 && !collectPage;
        const proof = action.type === 'read' && (payload.actions.length === 1 || collectPage || stepRead) && !scope.bootstrap &&
          !action.target?.frameUrl && !action.target?.frameId && !action.target?.deepRef
          ? { actionId: action.actionId, ...readReceipt(scope.state) }
          : null;
        let text;
        try {
          const publicHeading=proof && !stepRead && payload.browse && authority.scope==='profile' && !input.identity &&
            !scope.identityStatus?.warning && !humanOwned && !browser.unsafe && action.target?.role==='heading';
          if (action.changed) {
            const result = await readChanged(action.target);
            text = result.text;
            activeCommand.readScene.confirm = async () => (await sampleResult(action.target)).text === text;
            if (proof) proof.pageVersion = result.state.pageVersion;
          } else text = await within(() => action.type === 'read-selection' ? browser.readSelection(action.target) :
            browser.read(action.target,publicHeading ? {publicURL:scope.state.url} : undefined));
        } catch (error) {
          if (proof && !stepRead && ['TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET'].includes(error.code)) {
            await checkReadDocument();
            activeCommand.readProof = { ...proof, outcome: 'failed', reason: error.code };
          }
          throw error;
        }
        await checkReadDocument();
        const readProof = proof && { ...proof, outcome: 'verified' };
        if (readProof && !stepRead) activeCommand.readProof = readProof;
        await verifyExpected(action);
        results.push({ actionId: action.actionId, text, ...(action.changed && { changed: true }), ...(stepRead && readProof && { readProof }),
          ...(expectedMatched.has(action.actionId) ? { expectedMatched: true } : {}) });
        continue;
      }
      if (action.type === 'wait') {
        const waitTimeoutMs = boundedInteger(action.value.timeoutMs, 5000, 60000, 'timeoutMs');
        const result = await within(() => waitFor({ ...action.value, timeoutMs: Math.min(waitTimeoutMs, remaining(60000)) }, undefined, deadlineAt));
        await verifyExpected(action);
        results.push({ actionId: action.actionId, ...result, ...(expectedMatched.has(action.actionId) ? { expectedMatched: true } : {}) });
        continue;
      }
      if (attempted.has(action.actionId)) throw fastError('ACTION_ALREADY_ATTEMPTED', 'Action identifier has already been initiated; reconcile rather than retry');
      if (action.type === 'drop-files' && !scopeIncludes(authority.allowedActions, action.type)) throw fastError('ACTION_NOT_ALLOWED', 'File drop is outside authorization');
      const prepared = action.preflightId ? await within(() => actionProofs.consume({
        action, context: proofContext(scope), verify: (guards) => conditions(guards, true, remaining)
      })) : null;
      const dispatchAction = prepared ? { ...action, target: prepared.target } : action;
      const resolveMs = action.effect === false && action.expected ? 10000 : 5000;
      await within(() => activeCommand.trace.measure('target-resolution', () => browser.validateAction?.(dispatchAction, remaining(resolveMs), { browse: payload.browse === true, direct }), { actionId: action.actionId, actionType: action.type }));
      const identity = scope.identity;
      if (action.guard && !await within(() => browser.condition(action.guard))) throw fastError('RESOURCE_CHANGED', 'Current resource no longer matches the approved before-value');
      if (action.beforeTarget && String(await within(() => browser.read(action.beforeTarget))).trim() !== String(action.before)) throw fastError('RESOURCE_CHANGED', 'Before-value readback differs from the approved change');
      for (const [field, spec] of Object.entries(scope.bootstrap || !actionHasEffect(action) ? {} : input.businessContext || {})) {
        const actual = String(await within(() => browser.read({ selector: spec.selector }))).trim();
        if (spec.expected !== undefined && actual !== String(spec.expected)) throw fastError('BUSINESS_CONTEXT_CHANGED', `Page ${field} changed`);
        if (action[field] !== undefined && actual !== String(action[field])) throw fastError('BUSINESS_CONTEXT_CHANGED', `Action ${field} differs from page evidence`);
      }
      if (action.interaction) {
        const interaction = action.interaction;
        if (interaction.replyToId === interaction.postId && interaction.postId === identity?.resourceId) action.observedReplyToId = identity.resourceId;
        else {
          const evidence = interaction.replyToEvidence;
          if (!evidence?.target || !evidence.expectedId || evidence.expectedId !== interaction.replyToId) throw fastError('INTERACTION_EVIDENCE_REQUIRED', 'A new reply target requires explicit observed identity evidence');
          action.observedReplyToId = await within(() => browser.readIdentifier(evidence.target, evidence.attribute));
          if (action.observedReplyToId !== interaction.replyToId) throw fastError('INTERACTION_TARGET_CHANGED', 'Observed reply target differs from the approved conversation object');
        }
      }
      if (payload.actions[index + 1]?.changed) {
        previousResult = (await sampleResult(payload.actions[index + 1].target)).text;
        if (previousResult === null) throw fastError('BASELINE_UNAVAILABLE', 'Inspect a visible, idle result before acting');
      }
      const beforeAction = await within(readPageMetadata);
      if (direct && beforeAction.url !== state.url) throw fastError('SCENE_CHANGED', 'Address changed during target validation; inspect before acting');
      if (!sameDocument(beforeAction.pageVersion, state.pageVersion) || beforeAction.pageId !== state.pageId) throw fastError('STALE_OBSERVATION', 'Document changed during safety checks; observe again');
      if (action.transport && !transport) throw fastError('TRANSPORT_NOT_ENABLED', 'This operation did not explicitly enable single-send transport');
      const guarded = transport && action.effect !== false;
      if (guarded) {
        if (!['click', 'fill', 'select', 'key'].includes(action.type)) throw fastError('TRANSPORT_ACTION_UNSUPPORTED', 'Only known JSON UI submissions can use a forward guard');
        validateTransport(action.transport, { pageUrl: state.url, origins: authority.origins });
      }
      let localReceipt = action.effect === false && localReceiptTypes.has(action.type) && !action.transport && !action.interaction;
      const record = {
        actionId: action.actionId, commandId: command.commandId, operationId,
        authorizationVersion: command.authorizationVersion, accountId: identity?.accountId || authority.accountId,
        pageId: beforeAction.pageId, pageVersion: beforeAction.pageVersion,
        resourceId: identity?.resourceId || null, businessKey: action.businessKey,
        transport: action.transport || null,
        expected: action.expected || null, expectedIdentity: identity, beforeTarget: action.beforeTarget || null, interaction: action.interaction ? { ...action.interaction, observedReplyToId: action.observedReplyToId } : null,
        ...(prepared ? { preflightReceiptId: action.preflightId } : {}),
        kind: action.kind || action.type, before: action.before ?? null,
        proposed: action.type === 'drop-files' ? '[file paths omitted]' : action.type === 'paste-content' ? '[input omitted]' : action.proposed ?? (action.type === 'fill' ? '[input omitted]' : action.value) ?? null,
        reason: action.reason || '', effect: actionHasEffect(action), status: 'prepared', startedAt: new Date().toISOString()
      };
      if (localReceipt) record.origin = new URL(['navigate', 'new-tab'].includes(action.type) && action.value ? action.value : state.url).origin;
      // Keep buffered evidence well below the 128 KiB result channel. The
      // estimate reserves duplicated expected/readback fields and scene data;
      // oversized local preparation uses the original durable path before act.
      if (localReceipt) localReceipt = Buffer.byteLength(JSON.stringify(activeCommand.localActions)) + 3 * Buffer.byteLength(JSON.stringify(record)) + 2048 <= 32 * 1024;
      if (!localReceipt) { await within(() => authorize(command, action, identity, state.url)); await within(() => durable('action', record)); }
      remaining();
      // Authorization is re-read after the first ACK, immediately before the irreversible boundary.
      await within(() => authorize(command, action, identity, state.url, localReceipt));
      // Require proof on the same tab itself, not a related panel, before
      // considering the slow-frame path. Never infer a tab from a name.
      const expected = action.expected;
      const tabCheck = payload.outcome?.checks.at(-1);
      const tabText = expected?.attribute === 'aria-selected' && expected.equals === 'true' &&
        Object.keys(expected).length === 3 && action.target?.selector === expected.selector &&
        !payload.outcome?.scope && payload.actions.length === 1 &&
        tabCheck?.selector === expected.selector + '[aria-selected="true"]' ? tabCheck.text : undefined;
      const buttonCandidate = payload.browse === true && action.type === 'click' && !record.effect &&
        input.browserSelection?.kind === 'profile' && input.browserSelection.provider === 'chrome' && context?.pages?.().length > 1 &&
        typeof expected?.selector === 'string' && (tabText || (Object.keys(expected).length === 2 &&
        typeof expected.text === 'string' && expected.text.trim()));
      if ((record.effect && action.expected) || buttonCandidate) beforeExpected.set(action.actionId, await sample([action.expected]));
      if (record.effect && !groupSampled && payload.verify.length) {
        beforeGroup = await sample(payload.verify);
        groupSampled = true;
      }
      if (!localReceipt) { remaining(); await durable('action', { ...record, status: 'initiated' }); }
      attempted.add(action.actionId);
      if (record.effect) pending.push(record);
      let witness, tabs;
      try {
        remaining();
        if (guarded) await within(() => transport.arm({ page: browser.page, pageId: beforeAction.pageId, url: state.url, command, commandId: command.commandId, actionId: action.actionId, guard: action.transport }));
        if (prepared) {
          prepared.recheck(proofContext(await within(() => protectedScope(command))));
          if (!await conditions(prepared.guards, true, remaining)) throw fastError('PREFLIGHT_GUARD_CHANGED', 'The intended record changed before dispatch');
        }
        if (action.evidence) {
          const origins = authority.origins?.includes('*')
            ? [new URL(state.url === 'about:blank' ? action.value : state.url).origin]
            : authority.origins;
          if ((action.target?.deepRef && !action.target.frameId && !action.target.frameUrl) && action.evidence.type === 'response') {
            throw fastError('ACTION_EVIDENCE_FRAME_REQUIRED', 'A deep target needs its exact inspected frame to associate response evidence');
          }
          const frame = action.target?.frameId || action.target?.frameUrl ? frameTools.resolveFrame(browser.page, action.target) : undefined;
          witness = armAgentActionEvidence(browser.page, action.evidence, { origins, frame, timeoutMs: remaining(10000), signal: activeCommand.controller.signal });
        }
        // An occluded Chrome window can spend several seconds just waiting
        // for compositor frames. Use spare group time, never repeat a gesture.
        const localWait = action.effect === false && !action.evidence && !action.dialog && !guarded &&
          (action.type === 'navigate' || payload.browse === true && ['back', 'forward', 'new-tab'].includes(action.type) ||
           action.expected && ['drag', 'click'].includes(action.type));
        const tail = payload.browse === true && index === payload.actions.length - 1 &&
          (action.type === 'click' || action.type === 'key' && action.value === 'Enter');
        const hint = tail && payload.readiness;
        const query = hint?.input ? payload.actions.findLast(a => a.type === 'fill')?.value : undefined;
        const allowed = address => {
          try {
            const url = new URL(address);
            return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
              scopeIncludes(authority.origins, url.origin) && scopeIncludes(authority.resourceIds, address);
          } catch { return false; }
        };
        const follow = tail && payload.followTab && new URL(payload.followTab).href;
        if (follow && !allowed(follow)) throw fastError('ORIGIN_OUT_OF_SCOPE', 'New tab outside operation scope');
        const baseline = hint ? await within(() => readSignals(browser.page, hint, state.url, query)) : null;
        if (baseline?.reason === 'invalid-signal') throw fastError('INVALID_COMMAND', 'Invalid readiness selector');
        if (tail && browser.tabId) tabs = watchTabs(browser.page, context, browser.tabId);
        const dispatchMs = localWait ? Math.min(18000, Math.max(1, remaining() - 500)) : remaining(10000);
        remaining();
        let actionResult = await activeCommand.trace.measure('browser-action', () => browser.act(dispatchAction, dispatchMs, {
          ...beforeAction, deadlineAt, signal: activeCommand.controller.signal, browse: payload.browse === true, direct,
          localVerifiedButton: Boolean(buttonCandidate && beforeExpected.get(action.actionId) === false),
          tabText,
          browseTail: payload.browse === true && index === payload.actions.length - 1 && !payload.verify.length,
          ...(prepared?.dropSignature ? { dropSignature: prepared.dropSignature } : {})
        }), { actionId: action.actionId, actionType: action.type });
        if ((payload.browse === true || openingNavigation && !transport && input.effectPolicy !== 'prepared') && !record.effect) {
          activeCommand.delivery = { actionId: action.actionId, actionType: action.type, dispatched: true, doNotReplay: true };
          activeCommand.readDeadline = deadlineAt - 100;
          activeCommand.readStarted = null;
          activeCommand.readRetries = 0;
        }
        // A successful gesture can return after the caller's deadline. Keep
        // its delivery even when we must stop before verification.
        remaining();
        if (witness) {
          const { evidence, popup, download } = await within(() => witness.awaitEvidence());
          const artifact = popup ? await within(() => browser.adoptActionPopup(popup, new URL(action.evidence.url).href)) :
            download ? await within(() => browser.saveActionDownload(download)) : {};
          record.eventEvidence = { ...evidence, ...artifact };
          actionResult = { ...actionResult, eventEvidence: record.eventEvidence };
        }
        if (guarded) record.transportResult = await within(() => transport.finish(action.actionId, remaining(10000)));
        remaining();
        if (browser.unsafe) throw fastError(browser.unsafe, 'Unexpected dialog interrupted the action group');
        let after;
        if (tail && !action.expected && !payload.verify.length && !payload.outcome) {
          // Give asynchronous routers a bounded chance to commit. Never issue a
          // second gesture or label a DOM change as business success.
          const until = Math.min(deadlineAt - 150, performance.now() + 600);
          const unchanged = () => state.pageId === after.pageId && state.url === after.url &&
            state.title === after.title && sameDocument(state.pageVersion, after.pageVersion);
          const wait = (from, ms, ref) => browser.waitForChange
            ? browser.waitForChange(from, ms, activeCommand.controller.signal, ref)
            : delay(Math.min(65, ms), activeCommand.controller.signal);
          let controlChanged = false, from = direct && !follow ? beforeAction : null;
          for (;;) {
            after = await within(readPageMetadata);
            if (!unchanged() || controlChanged || tabs?.changed() || hint || performance.now() >= until) break;
            // Catch a toggle already delivered during the gesture as well as
            // a deferred one. Other mutations do not certify a transition.
            controlChanged = await wait(from || after, Math.max(1, until - performance.now()), direct && !follow && action.target?.ref);
            from = null;
          }
          activeCommand.transition = unchanged() ? 'same-document' : 'page-changed';
          // Some SPA routers clear the title and push the new URL before
          // replacing the old article. Do not return that intermediate scene.
          if (!hint && !tabs?.changed() && state.title && !after.title && state.url !== after.url &&
              sameDocument(state.pageVersion, after.pageVersion)) {
            const untilTitle = Math.min(deadlineAt - 150, performance.now() + 1600);
            const pending = () => !after.title && after.pageId === state.pageId &&
              state.url !== after.url && sameDocument(state.pageVersion, after.pageVersion);
            while (pending() && performance.now() < untilTitle) {
              if (!allowed(after.url) || humanOwned || browser.unsafe) break;
              await wait(after, Math.max(1, untilTitle - performance.now()));
              after = await within(readPageMetadata);
            }
            if (pending()) throw fastError('OBSERVATION_UNAVAILABLE', 'Router has not replaced the previous page', {cause:'ROUTE_NOT_READY'});
          }
          if (unchanged() && state.pageVersion?.split(':').length >= 3 &&
              state.pageVersion.split(':').at(-1) === after.pageVersion.split(':').at(-1)) {
            activeCommand.noChange = true;
          }
        } else after = await within(readPageMetadata);
        const expectedUrl = action.expected?.url;
        const filterRoute = payload.browse === true && action.type === 'select' &&
          (payload.outcome || action.expected?.value !== undefined || action.expected?.values !== undefined) &&
          new URL(state.url).origin === new URL(after.url).origin && new URL(state.url).pathname === new URL(after.url).pathname;
        if (after.url !== state.url && after.url !== expectedUrl && !filterRoute && !['navigate', 'back', 'forward', 'reload', 'new-tab', 'close-tab', 'click', 'key'].includes(action.type)) throw fastError('UNEXPECTED_NAVIGATION', 'Navigation was not declared by the main Agent');
        let afterScope = await within(() => protectedScope(command, { bootstrap: true, readOnly: !record.effect }));
        if (collectPage) {
          // Bind the read to the actual post-goto document, not a redirect,
          // replacement with the same address, or a previously selected tab.
          if (after.url !== first.value || after.pageId !== beforeAction.pageId || !matchesScene(after, null, afterScope.state) ||
              afterScope.identityStatus?.warning || afterScope.identityStatus?.verified === false) {
            throw fastError('COLLECTION_DESTINATION_CHANGED', 'Inspect the original page before continuing collection');
          }
          activeCommand.destination = after;
        }
        if (scope.bootstrap && afterScope.identity) { record.accountId = afterScope.identity.accountId; record.resourceId = afterScope.identity.resourceId; record.expectedIdentity = afterScope.identity; }
        await verifyExpected(action);
        if (tail && !tabs?.changed() && !action.expected && !payload.verify.length && !payload.outcome && browser.page?.evaluate) {
          const read = async () => {
            // Do not inspect a new address until the operation has authorized it.
            const next = await within(readPageMetadata);
            if (!allowed(next.url) || next.pageId !== afterScope.state.pageId) throw fastError('OUTCOME_SCOPE_CHANGED', 'Destination changed while waiting');
            if (humanOwned || browser.unsafe) throw fastError('OBSERVATION_UNAVAILABLE', 'Review the interruption before proceeding');
            return next;
          };
          const feedback = await within(() => settleSignals({
            page: browser.page, rules: hint, query, baseline, source: state, current: afterScope.state,
            read, deadlineAt, signal: activeCommand.controller.signal, check, sameDocument
          }));
          if (feedback) {
            activeCommand.feedback = feedback;
            if (feedback.state !== 'unchanged') activeCommand.noChange = false;
            afterScope = await within(() => protectedScope(command, { readOnly: true }));
            if (afterScope.state.url !== state.url || !sameDocument(state.pageVersion, afterScope.state.pageVersion)) activeCommand.transition = 'page-changed';
          }
        }
        if (tabs?.changed() || follow) {
          const info = await within(() => tabs.inspect(allowed, follow));
          activeCommand.newTabs = info.rows;
          activeCommand.omittedTabs = info.omitted;
          if (info.rows.length || info.omitted) {
            activeCommand.noChange = false;
            activeCommand.transition = 'new-tab';
          }
          if (follow) {
            if (!info.follow || humanOwned || browser.unsafe) throw fastError('POPUP_UNVERIFIED', 'Inspect the new tabs without repeating the gesture');
            await within(() => browser.selectTab(info.follow, { authorization: authority, identity: input.identity }));
            afterScope = await within(() => protectedScope(command, { readOnly: true }));
            if (afterScope.state.pageId !== info.follow || afterScope.state.url !== follow) throw fastError('POPUP_UNVERIFIED', 'New tab redirected before observation');
            info.rows[0].selected = true;
          }
        }
        if (record.effect && authority.scope !== 'profile' && action.type !== 'navigate') {
          const afterIdentity = await within(() => browser.identity(input.identity));
          if (afterIdentity.accountId !== identity.accountId || afterIdentity.resourceId !== identity.resourceId) throw fastError('ACCOUNT_CHANGED', 'Page identity changed after an action');
        }
        if (!record.effect) {
          const receipt = { ...record, status: 'confirmed', confirmedAt: new Date().toISOString(), verification: { condition: action.expected || null, matched: action.expected ? true : null, method: 'browser-action-completed' } };
          if (localReceipt) activeCommand.localActions.push({ ...receipt, after: { pageId: afterScope.state.pageId, pageVersion: afterScope.state.pageVersion, url: afterScope.state.url, ...afterScope.identity } });
          else await durable('action', receipt);
        }
        results.push({ actionId: action.actionId, status: record.effect ? 'initiated' : 'confirmed', ...(actionResult ? { result: actionResult } : {}), ...(expectedMatched.has(action.actionId) ? { expectedMatched: true } : {}) });
        // A successful corrective gesture on this page can expose the old
        // target. A read or work on another tab must not reset its budget.
        if (activeCommand.noChange) activeCommand.progress = recordMiss();
        else if (!payload.outcome && index === payload.actions.length - 1) {
          for (const [key, miss] of misses) if (miss.pageId === state.pageId) misses.delete(key);
        }
        activeCommand.attempt = null;
      } catch (error) {
        transport?.disarm(action.actionId);
        const cause = error.code || (['navigate', 'back', 'forward', 'reload', 'new-tab'].includes(action.type) ? 'NAVIGATION_FAILED' : 'ACTION_FAILED');
        const details = { actionId: action.actionId, actionType: action.type, phase: error.details?.phase || activeCommand.trace.summary().phase || 'browser-action', cause, message: error.message, ...error.details };
        // Native logs can be much longer than a compact receipt. Preserve the
        // actionable hint without claiming that dispatch did or did not occur.
        if (payload.browse && action.type === 'click' && error.name === 'TimeoutError' &&
            /intercepts pointer events/u.test(error.message || '')) {
          Object.assign(details, { pointer: 'covered', next: 'inspect-blocker', doNotReplay: true });
        }
        if (record.effect) { writeUnknown = true; throw fastError('WRITE_RESULT_UNKNOWN', 'Effect result is uncertain; inspect/read back before another effect', details); }
        if (activeCommand.delivery) details.dispatched = true;
        const failed = { ...record, status: 'failed', verification: { code: cause, details } };
        if (localReceipt) activeCommand.localActions.push(failed);
        else await durable('action', failed).catch(() => {});
        throw fastError(cause, error.message, details);
      } finally { witness?.dispose(); tabs?.dispose(); }
    }
    if (!await conditions(payload.verify, true, remaining)) {
      writeUnknown = pending.length > 0;
      throw fastError(pending.length ? 'WRITE_RESULT_UNKNOWN' : 'RESULT_UNVERIFIED', 'Final result was not positively verified');
    }
    let outcome;
    if (payload.outcome) {
      activeCommand.attempt = routeKey;
      activeCommand.attemptPage = initialScope.state.pageId;
      outcome = await within(() => proveOutcome(payload.outcome, browser, initialScope.state,
        { remaining, signal: activeCommand.controller.signal, allowed: url => scopeIncludes(authority.resourceIds, url),
          onMatch: payload.nextProbe ? state => {
            if (!humanOwned && !browser.unsafe && authority.scope === 'profile') {
              activeCommand.viewportSeed = primeViewport(browser.page, state);
            }
          } : undefined }));
    }
    const groupMatched = payload.verify.length > 0;
    const effects = payload.actions.filter(actionHasEffect);
    const groupTransition = groupMatched && groupSampled && beforeGroup === false;
    const transitioned = (id) => expectedMatched.has(id) && beforeExpected.get(id) === false;
    const alreadySatisfied = (id) => expectedMatched.has(id) && beforeExpected.get(id) === true;
    // Dispatch and proof completed in budget. Required receipt writes still
    // finish: a late successful confirmation ACK must not undo verified truth.
    for (const record of [...pending]) {
      const verified = transitioned(record.actionId) || (effects.length === 1 && groupTransition);
      try { await durable('action', { ...record, status: 'confirmed', confirmedAt: new Date().toISOString(), verification: { conditions: payload.verify,
        ...(expectedMatched.has(record.actionId) ? { actionExpected: record.expected, expectedMatched: true } : {}),
        ...(beforeExpected.has(record.actionId) ? { matchedBeforeAction: beforeExpected.get(record.actionId) } : {}),
        matched: verified ? true : null, businessResultVerified: verified, method: verified ? 'readback' :
          alreadySatisfied(record.actionId) || (effects.length === 1 && beforeGroup === true) ? 'already-satisfied' : 'browser-action-completed' } }); }
      catch { writeUnknown = true; throw fastError('WRITE_RESULT_UNKNOWN', 'Completion acknowledgement was lost; reconcile persisted state'); }
      pending.splice(pending.indexOf(record), 1);
    }
    if (payload.businessRecord) await durable('business-record', { ...payload.businessRecord, operationId });
    pending.length = 0;
    const effectsMatched = effects.length > 0 && effects.every(action => transitioned(action.actionId));
    const existing = effects.filter(action => alreadySatisfied(action.actionId)).length;
    return { actions: results.map((value) => value.status === 'initiated' ? { ...value, status: 'confirmed' } : value),
      ...(direct && { completed: results.length, total: payload.actions.length }),
      ...(outcome && { outcome }),
      verification: { matched: outcome || groupMatched || expectedMatched.size ? true : null,
        businessResultVerified: !payload.browse && (effectsMatched || (effects.length === 1 ? groupTransition : effects.length === 0 && groupMatched)),
        ...(groupSampled ? { groupMatchedBeforeAction: beforeGroup } : {}),
        ...(existing ? { alreadySatisfiedActions: existing } : {}),
        ...(groupMatched ? { groupMatched: true } : {}), ...(expectedMatched.size ? { actionExpectedMatched: expectedMatched.size } : {}) }, elapsedMs: Math.round(performance.now() - started) };
  }

  async function execute(raw) {
    if (commandResultUnknown) throw fastError('COMMAND_RESULT_UNKNOWN', 'Inspect the original stored command before starting more work', { commandId: commandResultUnknown });
    const command = validateFastCommand(raw);
    if (command.operationId !== operationId) throw fastError('OPERATION_MISMATCH', 'Command belongs to another operation');
    if (activeCommand) throw fastError('PAGE_BUSY', 'A command already owns this page');
    const leasePage = browser.page || page;
    const owner = leases.get(leasePage);
    if (owner && owner !== api) throw fastError('PAGE_BUSY', 'Another executor owns this page');
    leases.set(leasePage, api);
    const localActions = [];
    const trace = createOperationsDiagnostics();
    const receiptTimingRef = outputDir && command.payload?.diagnostics === true ? `operations-receipt-timing-${randomUUID()}.json` : null;
    activeCommand = { command, controller: new AbortController(), localActions, trace };
    browser.setStageRecorder?.((entry) => trace.mark(entry.stage, entry.event, entry));
    const saveDiagnostics = async (reason) => {
      const summary = { ...trace.summary(), reason, recordedThrough: 'pre-result-commit' };
      if (!outputDir) return summary;
      const evidenceRef = `operations-diagnostic-${randomUUID()}.json`;
      try {
        await writeFile(path.join(outputDir, evidenceRef), JSON.stringify({ commandId: command.commandId, reason, ...trace.snapshot() }), { flag: 'wx', mode: 0o600 });
        return { ...summary, evidenceRef, ...(receiptTimingRef ? { receiptTimingRef } : {}) };
      } catch { return { ...summary, evidenceUnavailable: true }; }
    };
    const saveReceiptTiming = async (recordedThrough) => {
      if (!reply?.diagnostics?.receiptTimingRef) return;
      // The published receipt is already immutable. Finish this opt-in file
      // within the command lifecycle, without another Manager transaction.
      const target = path.join(outputDir, receiptTimingRef);
      const temporary = `${target}.partial`;
      let created = false;
      try {
        const handle = await open(temporary, 'wx', 0o600);
        created = true;
        try { await handle.writeFile(JSON.stringify(trace.snapshot(recordedThrough))); }
        finally { await handle.close(); }
        await rename(temporary, target);
      } catch { if (created) await unlink(temporary).catch(() => {}); }
    };
    let reply, publicSource;
    const publicArticle = command.kind === 'extract' && command.payload?.publicOnly === true;
    try {
      await transportReady;
      check();
      let result;
      const payload = command.payload || {};
      if (command.kind === 'observe') {
        const scope = await protectedScope(command, { bootstrap: true, readOnly: true });
        if (scope.bootstrap) result = { ...scope.state, bootstrap: true, items: [], total: 0, omitted: { before: 0, after: 0, textCharacters: 0 } };
        else if (payload.pageIds) {
          list(payload.pageIds, 'pageIds', 4);
          if (authority.scope !== 'profile') throw fastError('MULTI_TAB_SCOPE_REQUIRED', 'Concurrent tab inspection uses a Profile-scoped session; strict identity reads select one scoped page');
          for (const pageId of payload.pageIds) {
            const tab = browser.tabs().find((item) => item.pageId === pageId);
            if (!tab || !scopeIncludes(authority.origins, new URL(tab.url).origin) || !scopeIncludes(authority.resourceIds, tab.url)) throw fastError('ORIGIN_OUT_OF_SCOPE', 'A requested tab is outside this operation scope', { pageId });
          }
          result = await browser.observePages(payload.pageIds, payload);
        }
        else if (payload.scopes) {
          list(payload.scopes, 'scopes', 4);
          result = await Promise.all(payload.scopes.map((scope) => browser.observe(observationOptions({ ...payload, scopes: undefined, scope }, undefined, Math.floor(24000 / payload.scopes.length)))));
        } else {
          activeCommand.readingPage = scope.state;
          activeCommand.probe = progressKey(scope.state, ['observe', scope.state.pageVersion, payload.scope, payload.ref, payload.offset, payload.fields]);
          result = await trace.measure('observation', () => browser.observe(observationOptions(payload)));
          activeCommand.readingPage = null;
        }
        const after = await protectedScope(command, { bootstrap: true, readOnly: true });
        if (!matchesScene(scope.state, result, after.state)) throw fastError('STALE_OBSERVATION', 'Document changed during observation');
        freshObservation = true;
        startupNavigationAvailable = false;
        lastObservation = after.state;
        lastReadCommand = command;
        if (payload.requestDecision) await publish({ type: 'decision.required', dedupeKey: `review:${command.commandId}`, summary: String(payload.requestDecision.summary || 'Main Agent review required').slice(0, 500), priority: 'normal', payload: { commandId: command.commandId, businessKind: input.businessKind, context: payload.requestDecision.context || null } });
      } else if (command.kind === 'batch') {
        result = await batch(command);
        if (activeCommand.steps) result.completed = activeCommand.steps.length;
        if (activeCommand.feedback) result.readiness = activeCommand.feedback;
        if (activeCommand.newTabs) result.newTabs = activeCommand.newTabs;
        if (activeCommand.omittedTabs) result.omittedTabs = activeCommand.omittedTabs;
        if (activeCommand.transition) result.transition = activeCommand.transition;
        if (activeCommand.progress) result.progress = { ...activeCommand.progress, reason: 'no-visible-transition' };
        result.observation = await transitionRead(async () => {
          const scope = await protectedScope(command, { bootstrap: true, readOnly: true });
          if (scope.bootstrap) {
            lastObservation = await readPageMetadata();
            return { ...scope.state, items: [], total: 0, bootstrap: true };
          }
          const prediction = payload.openProbe ?? payload.nextProbe;
          const seed = activeCommand.viewportSeed;
          activeCommand.viewportSeed = null;
          const stability = prediction && await assessPageStability(browser.page, {
            phase:payload.openProbe || result.transition === 'page-changed' ? 'after-navigation' : 'observe',
            seed:seed && matchesScene(seed.state, null, scope.state) && seed.state.pageVersion === scope.state.pageVersion ? seed : undefined,
            signal:activeCommand.controller.signal, expectedUrl:scope.state.url
          });
          if (prediction) {
            check();
            const current = await readPageMetadata();
            if (!matchesScene(scope.state, null, current)) throw fastError('OBSERVATION_UNAVAILABLE','Page changed during settling');
          }
          const readOnly = activeCommand.steps && payload.actions.every(a => a.type === 'read' || a.type === 'locate');
          const metadataOnly = !prediction && !payload.observation && (payload.collectPage || readOnly);
          const scene = await trace.measure('observation', () => metadataOnly && browser.collectMeta
            ? browser.collectMeta()
            : browser.observe(observationOptions(payload.observation, 6000), prediction ? entrySearch(prediction) : undefined));
          if (stability) {
            scene.stability = stability;
            if (stability.state !== 'stable' || scene.accessBarrier || scene.blockers?.includes('dialog')) {
              for (const group of scene.matches) delete group.recommended;
            }
          }
          const current = await readPageMetadata();
          if (activeCommand.delivery && !matchesScene(scope.state, scene, current)) throw fastError('OBSERVATION_UNAVAILABLE', 'Page changed while observing the destination');
          lastObservation = current;
          return scene;
        });
        freshObservation = true;
      }
      else if (command.kind === 'wait') {
        await protectedScope(command, { readOnly: true });
        if (payload.cancelWatch) { const watcher = watches.get(payload.cancelWatch); watcher?.controller.abort(); await watcher?.done; watches.delete(payload.cancelWatch); result = { cancelled: Boolean(watcher) }; }
        else if (payload.health) result = { watches: [...watches].map(([watchId, { checks, healthy, lastCheckAt }]) => ({ watchId, checks, healthy, lastCheckAt })), browser: browser.metrics?.() || null };
        else if (payload.watch) result = await startWatch(payload);
        else result = await waitFor(payload);
      } else if (command.kind === 'tabs') {
        await protectedScope(command, { bootstrap: true, readOnly: true });
        result = await browser.inspectTabs({ authorization: authority, identity: input.identity });
      }
      else if (command.kind === 'select-tab') {
        await refreshAuthority(command);
        const guard = { authorization: authority, identity: input.identity };
        const previous = browser.tabId(browser.page);
        const selected = await browser.selectTab(payload.pageId || payload, guard);
        try {
          const scope = await protectedScope(command, { bootstrap: true, readOnly: true });
          if (scope.identityStatus?.verified === false) throw fastError('IDENTITY_UNVERIFIED', 'Cannot inspect an unverified tab');
          if (!matchesScene(selected, null, scope.state)) throw fastError('STALE_OBSERVATION', 'Selected tab changed before observation');
          result = scope.bootstrap ? scope.state : await browser.observe(observationOptions(payload.observation, 6000));
          const current = await browser.meta();
          if (!matchesScene(selected, result, current)) throw fastError('STALE_OBSERVATION', 'Selected tab changed during observation');
          freshObservation = true; lastObservation = current;
        } catch (error) {
          if (previous !== selected.pageId) await browser.selectTab(previous, guard).catch(() => {});
          throw error;
        }
      }
      else if (command.kind === 'control') {
        if (payload.action === 'acknowledge-dialog') {
          if (!command.pageId || !command.pageVersion || typeof payload.reason !== 'string' || !payload.reason.trim() || payload.reason.length > 2000) throw fastError('INVALID_DIALOG_ACKNOWLEDGEMENT', 'Fresh page identity/version and an explicit decision reason are required');
          const before = await browser.meta();
          if (before.pageId !== command.pageId || !sameAcknowledgementScene(before.pageVersion, command.pageVersion)) throw fastError('STALE_OBSERVATION', 'Observe this interruption again before acknowledging it');
          if (browser.unsafe !== 'UNEXPECTED_DIALOG') throw fastError('DIALOG_ACKNOWLEDGEMENT_NOT_APPLICABLE', 'Only the current unexpected-dialog interruption can be acknowledged');
          const token = browser.unsafeToken;
          const scope = await protectedScope(command);
          // Manager binds the receipt to the exact scene reserved by the Agent.
          // The live scene was checked above; unrelated revisions may differ.
          const acknowledgement = await durable('dialog-acknowledgement', { operationId, commandId: command.commandId, pageId: command.pageId, pageVersion: command.pageVersion, reason: payload.reason.trim(), ...scope.identity, origin: new URL(scope.state.url).origin });
          if (acknowledgement?.acknowledged !== true) throw fastError('DIALOG_ACKNOWLEDGEMENT_UNCONFIRMED', 'Manager did not confirm this interruption acknowledgement');
          const after = await browser.meta();
          if (!sameAcknowledgementScene(after.pageVersion, before.pageVersion) || browser.unsafeToken !== token) throw fastError('STALE_OBSERVATION', 'Page or interruption changed while acknowledgement was being persisted');
          if (browser.clearUnsafe(token) === false) throw fastError('DIALOG_ACKNOWLEDGEMENT_NOT_APPLICABLE', 'Interruption changed before acknowledgement');
          if (acknowledgement.localUncertaintyCleared === true) writeUnknown = false;
          else if (acknowledgement.remainingUnresolvedActionIds?.length) writeUnknown = true;
          freshObservation = false;
          result = { acknowledged: true, requiresObservation: true, automationPaused: humanOwned, pageId: before.pageId, pageVersion: after.pageVersion };
        } else result = await handleControl(payload);
      }
      else if (VERIFICATION_COMMANDS.includes(command.kind)) {
        const verifyRecord = (phase, state) => durable('verification', {
          operationId, commandId: command.commandId, authorizationVersion: command.authorizationVersion,
          phase, requestId: state.requestId, pageId: state.pageId, origin: state.origin, receipt: state.receipt
        });
        const snapshot = async () => (await protectedScope(command, { readOnly: true })).state;
        const checkPage = async (predicate) => {
          if (!predicate) return {};
          const sample = async ({ role, name }) => {
            const locator = browser.page.getByRole(role, { name, exact: true });
            const count = await locator.count();
            if (count > 1) throw fastError('AMBIGUOUS_TARGET', 'Verification control did not uniquely identify one element');
            return count === 1 && await locator.isVisible();
          };
          const challenge = await sample(predicate.challenge);
          const expected = await sample(predicate.expected);
          return { challengeGone: !challenge, expectedPresent: expected };
        };
        if (command.kind === 'verification-request') {
          const state = await snapshot();
          result = verification.request(state, payload);
          humanOwned = true; freshObservation = false; lastObservation = null;
          actionProofs.clear(); browser.invalidate(); transport?.pause(true);
          await network.stop();
          void browser.pauseCursor?.(true);
          for (const watch of watches.values()) watch.controller.abort();
          await verifyRecord('requested', result);
        } else if (command.kind === 'verification-status') {
          result = verification.status();
        } else if (command.kind === 'verification-handback') {
          result = await verification.handback({ requestId: payload.requestId, snapshot, check: checkPage,
            manualConfirmed: payload.userConfirmed === true && typeof payload.reason === 'string' && payload.reason.trim().length >= 4 });
          if (result.ready) { await verifyRecord('handback', result); control({ action: 'resume' }); }
        } else {
          const until = Date.now() + boundedInteger(payload.timeoutMs, 10000, 19000, 'timeoutMs');
          do {
            check();
            result = verification.status();
            if (!result.locked || result.state === 'timed-out') break;
            if (result.predicateArmed) {
              result = await verification.probe({ requestId: payload.requestId, snapshot, check: checkPage });
              if (result.ready) { await verifyRecord('handback', result); control({ action: 'resume' }); break; }
            }
            if (Date.now() < until) await delay(Math.min(1500, until - Date.now()), activeCommand.controller.signal);
          } while (Date.now() < until);
        }
      }
      else if (AGENT_PAGE_COMMANDS.includes(command.kind)) {
        const scope = await protectedScope(command, { readOnly: true });
        if (scope.identityStatus?.scope === 'identity' && !scope.identityStatus.verified) {
          throw fastError('IDENTITY_UNVERIFIED', 'Confirm the exact account and resource before using extended page tools');
        }
        const before = scope.state;
        const target = browser.page;
        if (command.kind === 'prepare') {
          if (humanOwned || writeUnknown) throw fastError('PREFLIGHT_PAUSED', 'Cannot prepare effects while the page is paused or requires reconciliation');
          const action = payload.action;
          const guards = list(payload.guards, 'guards', 8);
          guards.forEach(validateFastCondition);
          validateFastCondition(action?.expected);
          if (!scopeIncludes(authority.allowedActions, action.kind || action.type)) throw fastError('ACTION_NOT_ALLOWED', 'Prepared action is outside authorization');
          result = await actionProofs.prepare({ action, guards, context: proofContext(await protectedScope(command)),
            pin: browser.pinTarget, verify: (parts) => conditions(parts, true), refresh: async () => proofContext(await protectedScope(command)),
            checkExpected: (expected) => browser.condition(expected) });
          lastObservation = await browser.meta(); freshObservation = true;
        }
        else if (command.kind === 'plan') {
          if (authority.scope !== 'profile' || humanOwned || writeUnknown || input.effectPolicy === 'prepared' ||
              transport || scope.identityStatus?.warning || browser.unsafe || !scopeIncludes(authority.allowedActions,'read')) {
            throw fastError('BROWSE_SCOPE_REQUIRED', 'Planning needs a healthy general Profile with read access');
          }
          const signal = activeCommand.controller.signal;
          const until = performance.now() + payload.outcome.timeoutMs;
          for (let attempt = 0; ; attempt++) {
            const stability = await assessPageStability(target, {phase:'plan',budgetMs:until-performance.now(),signal,expectedUrl:before.url});
            check();
            const current = await readPageMetadata();
            if (!matchesScene(before,null,current) || command.pageId && command.pageId !== current.pageId ||
                command.pageVersion && command.pageVersion !== current.pageVersion) {
              throw fastError('STALE_OBSERVATION','Document changed during planning');
            }
            try {
              result = await trace.measure('observation', () => planGoal(payload,browser,current,{
                stability, signal, deadline:until, allowed:url => scopeIncludes(authority.resourceIds,url)
              }));
              result.stability = stability;
              break;
            } catch (error) {
              // One fresh read for an unpinned plan during same-document hydration.
              // Never carry over a candidate, evidence sample or a gesture.
              if (error.code !== 'STALE_OBSERVATION' || attempt || command.pageVersion ||
                  performance.now() + 150 >= until) throw error;
              const fresh = await protectedScope(command, { readOnly:true });
              if (!matchesScene(current,null,fresh.state) || fresh.state.pageVersion === current.pageVersion ||
                  authority.scope !== 'profile' || !scopeIncludes(authority.allowedActions,'read') ||
                  humanOwned || writeUnknown || browser.unsafe || fresh.identityStatus?.warning) throw error;
              activeCommand.readRetries = 1;
            }
          }
        }
        else if (command.kind === 'probe') {
          activeCommand.probe = progressKey(before, ['probe', before.pageVersion, payload]);
          result = await trace.measure('observation', () => browser.probe(payload));
        }
        else if (command.kind === 'find') {
          const { role, exact = false, scope: searchScope, within: searchWithin } = payload;
          // Empty optional CLI field on a role-only read. Never weaken an
          // explicit exact query or open an unbounded, filterless search.
          const query = role && !exact && payload.query === '' ? undefined : payload.query;
          if ((!role && !query) || (role !== undefined && (typeof role !== 'string' || !/^[a-z][a-z-]{0,35}$/u.test(role))) ||
              (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 256)) || typeof exact !== 'boolean') {
            throw fastError('INVALID_COMMAND', 'Find requires a semantic role or bounded text query');
          }
          if (searchScope !== undefined && (typeof searchScope !== 'string' || !searchScope.trim() || searchScope.length > 2048 || searchWithin !== undefined)) {
            throw fastError('INVALID_COMMAND', 'Find accepts one bounded CSS scope or exact container');
          }
          const offset = boundedInteger(payload.offset, 0, Number.MAX_SAFE_INTEGER, 'offset', 0);
          const directory = payload.directory === true;
          if (directory && (role !== 'link' || query || exact || searchWithin || searchScope)) {
            throw fastError('INVALID_COMMAND','Directory is an unscoped link inventory');
          }
          const maxItems = directory ? 180 : boundedInteger(payload.maxItems, 24, 24, 'maxItems');
          const q = query?.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ');
          trackAttempt(before, ['find', role, q, exact, searchScope, searchWithin, offset]);
          activeCommand.probe = fingerprint(['failed-read', activeCommand.attempt, before.pageVersion]);
          let container;
          if (searchWithin !== undefined) {
            validateFastCondition({ target: searchWithin, state: 'visible' });
            if (searchWithin.frameId || searchWithin.frameUrl || searchWithin.deepRef) {
              throw fastError('INVALID_TARGET', 'Use frame inspection to scope deep-frame searches');
            }
            container = await browser.pinTarget(searchWithin);
          }
          const shortcut=directory && !offset && input.shortcut && authority.scope==='profile' &&
            !input.identity && !scope.identityStatus?.warning && !humanOwned && !browser.unsafe &&
            createHash('sha256').update(before.url).digest('hex')===input.shortcut.pageHash && input.shortcut.destinationHash;
          result = await browser.observe({ ...(container ? { ref: container.ref } : { scope: searchScope }),
            maxItems, maxChars: 36000, maxTextChars: 512, offset }, { role, query: q, exact, directory,
              ...(shortcut && {shortcutEvidence:true,shortcutDestination:shortcut}) });
          if (container) result.containerRef = container.ref;
          if (!result.items.length) {
            result.progress = recordMiss();
            if (result.continuation) result.progress.next = 'continue-search';
          } else misses.delete(activeCommand.attempt);
          activeCommand.attempt = null;
          freshObservation = true; lastObservation = before;
        }
        else if (command.kind === 'extract' && payload.mode === 'pdf') {
          if (!outputDir || !pageTools.pdf) throw fastError('PDF_UNAVAILABLE', 'Managed PDF output is unavailable');
          const bytes = await pageTools.pdf(target, payload);
          const evidenceRef = `document-${randomUUID()}.pdf`;
          await writeFile(path.join(outputDir, evidenceRef), bytes, { flag: 'wx', mode: 0o600 });
          result = { evidenceRef, mimeType: 'application/pdf', bytes: bytes.length };
        }
        else if (publicArticle) {
          publicSource = before;
          if (authority.scope === 'profile' && !scope.identityStatus?.warning && !humanOwned && !browser.unsafe &&
              await browser.publicArticleAllowed?.(before.url)) {
            const locked=command.pageVersion && command.pageId && !payload.offset && payload.selector==='body';
            if(locked)
              await pageTools.waitForBody?.(target,before.url);
            check();
            if(!humanOwned && !browser.unsafe && (!locked || await browser.publicArticleAllowed?.(before.url)))
              result = await pageTools.extract(target,payload);
          }
        }
        else if (command.kind === 'extract') result = await pageTools.extract(target, payload);
        else if (command.kind === 'capture') {
          if (!outputDir) throw fastError('EVIDENCE_UNAVAILABLE', 'Capture requires a task evidence directory');
          activeCommand.probe = progressKey(before, ['capture', before.pageVersion, payload.target, payload.clip, payload.frameId]);
          const takeCapture = () => pageTools.capture(target, payload);
          const { data, ...geometry } = await measureRequested('screenshot', () => browser.withoutCursor ? browser.withoutCursor(takeCapture) : takeCapture());
          const capturedPage = await protectedScope(command, { readOnly: true });
          if (before.pageId !== capturedPage.state.pageId || !sameDocument(before.pageVersion, capturedPage.state.pageVersion)) {
            throw fastError('STALE_OBSERVATION', 'Document changed during capture; inspect the new scene');
          }
          const evidenceRef = `capture-${randomUUID()}.jpg`;
          await measureRequested('artifact-write', () => writeFile(path.join(outputDir, evidenceRef), Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 }));
          result = { ...geometry, evidenceRef };
          freshObservation = true; lastObservation = before;
        } else if (command.kind === 'viewport') {
          if (humanOwned) throw fastError('MANUAL_TAKEOVER', 'Viewport cannot change while the user owns this page');
          result = await pageTools.viewport(target, payload);
          freshObservation = false;
        } else if (command.kind === 'frames') {
          result = payload.inspect || payload.frameId || payload.frameUrl || payload.shadowOnly
            ? await frameTools.inspect(target, payload)
            : { frames: frameTools.frames(target) };
        } else if (command.kind === 'network-start') result = await network.start(target, { ...payload, allowedOrigins: authority.origins });
        else if (command.kind === 'network-read') result = network.read(target, payload);
        else if (command.kind === 'network-wait') {
          const { type, route, field, equals } = payload;
          if (!['json', 'sse', 'websocket', 'http-status', 'console-error', 'uncaught-exception'].includes(type) ||
              (route !== undefined && (typeof route !== 'string' || !/^[a-f0-9]{12}$/u.test(route))) ||
              (field !== undefined && (typeof field !== 'string' || !/^[\w-]{1,64}$/u.test(field))) ||
              (field === undefined) !== (equals === undefined) ||
              (equals !== undefined && equals !== null && (!['string', 'number', 'boolean'].includes(typeof equals) ||
                (typeof equals === 'string' && equals.length > 160)))) {
            throw fastError('INVALID_COMMAND', 'Wait for one typed passive network event and an optional projected scalar value');
          }
          let cursor = boundedInteger(payload.after, 0, Number.MAX_SAFE_INTEGER, 'after', 0);
          const until = Date.now() + boundedInteger(payload.timeoutMs, 5000, 20000, 'timeoutMs');
          for (;;) {
            check();
            const view = network.read(target, { after: cursor });
            const match = view.rows.find((row) => row.type === type && (!route || row.route === route) &&
              (field === undefined || (Object.hasOwn(row.data || {}, field) && row.data[field] === equals)));
            if (match) { result = { observed: true, match, next: match.sequence, dropped: view.dropped }; break; }
            cursor = view.next;
            if (!view.active || Date.now() >= until) {
              result = { observed: false, next: cursor, dropped: view.dropped, sourceActive: view.active };
              break;
            }
            await delay(Math.min(100, until - Date.now()), activeCommand.controller.signal);
          }
        }
        else { await network.stop(); result = { active: false }; }
        const after = await browser.meta();
        if (command.kind === 'probe' || command.kind === 'plan') {
          if (!matchesScene(before, result, after)) throw fastError('STALE_OBSERVATION', 'Document changed during probe');
          lastObservation = after;
          freshObservation = true;
          startupNavigationAvailable = false;
        }
        if (before.pageId !== after.pageId || !sameDocument(before.pageVersion, after.pageVersion) ||
            new URL(before.url).origin !== new URL(after.url).origin) {
          if (command.kind === 'network-start') await network.stop();
          throw fastError('STALE_OBSERVATION', 'The selected page changed during the page tool command');
        }
      }
      else if (command.kind === 'screenshot') {
        await protectedScope(command, { bootstrap: true, readOnly: true });
        if (!outputDir) throw fastError('EVIDENCE_UNAVAILABLE', 'Screenshot requires a task evidence directory');
        const beforeCapture = await readPageMetadata();
        const fileName = `observation-${randomUUID()}.png`;
        const capture = () => pageTools.capture(browser.page, { target: payload.target, clip: payload.clip }, { evidencePng: true });
        const { data, mimeType } = await measureRequested('screenshot', () => browser.withoutCursor ? browser.withoutCursor(capture) : capture());
        const { state: afterCapture } = await protectedScope(command, { readOnly: true });
        if (beforeCapture.pageId !== afterCapture.pageId || !sameDocument(beforeCapture.pageVersion, afterCapture.pageVersion)) throw fastError('STALE_OBSERVATION', 'Document changed during screenshot; inspect the new scene');
        await measureRequested('artifact-write', () => writeFile(path.join(outputDir, fileName), Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 }));
        freshObservation = true; lastObservation = afterCapture; startupNavigationAvailable = false;
        result = { evidenceRef: fileName, mimeType, privacy: 'Marked private controls and embedded frames are masked; other visible data remains in the selected region' };
      } else if (command.kind === 'reconcile') {
        if (payload.refresh || payload.url) {
          const current = await browser.meta();
          const target = new URL(payload.url || current.url);
          if (!['http:', 'https:'].includes(target.protocol)) throw fastError('ORIGIN_OUT_OF_SCOPE', 'Reconciliation navigation requires an authorized HTTP(S) origin');
          await refreshAuthority(command, { origin: target.origin });
          if (payload.refresh || target.href !== current.url) await browser.refresh(target.href);
        }
        const scope = await protectedScope(command);
        if (!Array.isArray(payload.verify) || !payload.verify.length || !await conditions(payload.verify, true)) throw fastError('RECONCILE_UNRESOLVED', 'Current resource does not confirm the proposed result');
        const afterScope = await protectedScope(command);
        if (JSON.stringify(afterScope.identity) !== JSON.stringify(scope.identity)) throw fastError('ACCOUNT_CHANGED', 'Reconciliation identity changed during readback');
        result = { matched: true, outcome: payload.outcome || 'applied', reason: typeof payload.reason === 'string' ? payload.reason.trim() : '', verification: payload.verify, identity: afterScope.identity, url: afterScope.state.url, observation: await browser.observe({ scope: payload.scope }) };
        await durable('reconciliation', { operationId, commandId: command.commandId, actionIds: payload.actionIds || [], result });
        writeUnknown = false; freshObservation = true; lastObservation = await browser.meta();
      }
      const readScene = activeCommand.readScene;
      if (readScene?.confirm && !await readScene.confirm()) {
        throw fastError('CHANGE_UNVERIFIED', 'Result changed again. Inspect the page without repeating the gesture.');
      }
      const finalScope = command.kind === 'control' ? {} : await protectedScope(command, { bootstrap: true, readOnly: true });
      if (readScene && (humanOwned || browser.unsafe || finalScope.identityStatus?.warning ||
          finalScope.identityStatus?.verified === false || !matchesScene(readScene.state, result.observation, finalScope.state) ||
          context.pages().some(tab => !readScene.tabs.has(tab)))) {
        throw fastError('SCENE_CHANGED', 'The read scene changed before handoff; inspect without repeating prior gestures.');
      }
      if (command.kind === 'observe' && !matchesScene(lastObservation, result, finalScope.state)) {
        throw fastError('STALE_OBSERVATION', 'Document changed before observation handoff');
      }
      if (activeCommand.destination && (humanOwned || browser.unsafe || finalScope.identityStatus?.warning ||
          !matchesScene(activeCommand.destination, result.observation, finalScope.state))) {
        throw fastError('COLLECTION_DESTINATION_CHANGED', 'The read document changed before handoff');
      }
      if (publicArticle && (!result || finalScope.identityStatus?.warning || humanOwned || browser.unsafe ||
          finalScope.state.pageId !== publicSource.pageId || !sameDocument(finalScope.state.pageVersion,publicSource.pageVersion) ||
          finalScope.state.url !== publicSource.url || !await browser.publicArticleAllowed?.(publicSource.url))) {
        result = {mode:'article',restricted:true,records:[]};
      }
      if (command.kind === 'plan' && (humanOwned || browser.unsafe || finalScope.identityStatus?.warning ||
          !matchesScene(lastObservation, result, finalScope.state) || result.pageVersion !== finalScope.state.pageVersion)) {
        throw fastError('STALE_OBSERVATION', 'Plan invalidated before handoff; inspect the current document');
      }
      if (command.kind === 'batch' && (payload.browse || activeCommand.delivery) && !matchesScene(lastObservation, result.observation, finalScope.state)) {
        throw fastError('OBSERVATION_UNAVAILABLE', 'Destination changed before the observation could be returned');
      }
      if (command.kind === 'batch' && payload.followTab && finalScope.state.url !== new URL(payload.followTab).href) {
        throw fastError('POPUP_UNVERIFIED', 'New tab changed during observation');
      }
      if (command.kind === 'batch' && result.outcome) {
        if (finalScope.identityStatus?.warning || browser.unsafe || humanOwned) throw fastError('OUTCOME_SCOPE_CHANGED', 'Inspect the current warning');
        await confirmOutcome(payload.outcome, browser, result.outcome, finalScope.state);
        check();
        misses.delete(activeCommand.attempt);
        activeCommand.attempt = null;
      }
      reply = { commandId: command.commandId, status: 'confirmed', ...finalScope.state, ...(finalScope.identityStatus ? { identityStatus: finalScope.identityStatus } : {}), result, evidenceRef: result?.evidenceRef || null, needsDecision: false, reason: null };
      if (publicArticle && result.restricted) delete reply.title;
      if (command.commandId === 'open-page' || command.kind === 'tabs') {
        const version = context?.engineVersion ?? runtime.browser?.version?.();
        if (typeof version === 'string' && /^\d{2,3}(?:\.\d+){1,3}$/u.test(version)) reply.engineVersion = version;
      }
      if (activeCommand.probe) misses.delete(activeCommand.probe);
      if (payload.diagnostics === true) reply.diagnostics = await saveDiagnostics('requested');
    } catch (error) {
      if (activeCommand.pending?.length) {
        writeUnknown = true;
        for (const record of activeCommand.pending) await durable('action', { ...record, status: 'unknown', verification: { code: error.details?.cause || error.code || 'GROUP_INTERRUPTED', details: error.details || null } }).catch(() => {});
        error = fastError('WRITE_RESULT_UNKNOWN', 'An external-effect group was interrupted; inspect/read back before another effect', { cause: error.code || 'GROUP_INTERRUPTED', ...error.details, pendingActionIds: activeCommand.pending.map((record) => record.actionId) });
      }
      activeCommand.readDeadline = null;
      // A guarded click can time out mid-navigation. Do not block its
      // no-replay receipt on reads from a pending or unapproved document.
      const pendingLink = error.details?.deliveryUncertain === true && command.payload?.browse === true &&
        command.payload.actions?.some(a => a.guardLink === true && a.type === 'click' && a.actionId === error.details.actionId);
      let meta = {};
      if (!pendingLink) try {
        const current = await browser.meta();
        meta = { pageId: current.pageId, pageVersion: current.pageVersion };
      } catch { /* do not expose URL/title from an unauthorized page */ }
      const unknown = error.code === 'WRITE_RESULT_UNKNOWN';
      const progress = ['TARGET_NOT_ACTIONABLE', 'TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET', 'ACTION_FAILED', 'CONDITION_TIMEOUT', 'CONTEXT_INSUFFICIENT', 'OUTCOME_UNVERIFIED'].includes(error.code) && recordMiss();
      reply = { commandId: command.commandId, status: unknown ? 'unknown' : 'stopped', ...meta, result: { code: error.code || 'EXECUTION_FAILED', message: error.message, ...(error.details ? { details: error.details } : {}) }, evidenceRef: null, needsDecision: true, reason: error.code || 'EXECUTION_FAILED' };
      if (progress) reply.result.progress = progress;
      if (activeCommand.steps) {
        reply.result.completed = activeCommand.steps.length;
        reply.result.total = command.payload.actions.length;
        if (activeCommand.steps.length) reply.result.doNotReplay = true;
      }
      const candidates = reply.result.details?.scopeCandidates;
      if (candidates) {
        delete reply.result.details.scopeCandidates;
        delete reply.result.details.next;
      }
      if (!unknown && activeCommand.delivery) {
        reply.result.delivery = { ...activeCommand.delivery, next: 'inspect-current-page' };
        if (progress && progress.remaining > 0) progress.next = 'inspect-current-page';
      } else if (!unknown && reply.result.details?.deliveryUncertain) {
        reply.result.delivery = { actionId:reply.result.details.actionId, actionType:'click',
          doNotReplay:true, next:'inspect-current-page', uncertain:true };
        if (progress) progress.next = 'inspect-current-page';
      }
      if (!unknown && activeCommand.priorActionIds) {
        reply.result.priorDelivery = { actionIds: activeCommand.priorActionIds, doNotReplay: true };
      }
      if (command.payload.browse && reply.result.details?.outcome) {
        reply.result.details.dispatched = Boolean(activeCommand.delivery || activeCommand.priorActionIds);
      }
      // Advise, never lock inspection: a mask or a loading page may recover
      // without a DOM mutation. Keep the actual error and all safety gates.
      if (['OBSERVATION_UNAVAILABLE', 'CAPTURE_MASK_UNAVAILABLE'].includes(error.code) &&
          activeCommand.probe) {
        activeCommand.attempt = activeCommand.probe;
        activeCommand.attemptPage = meta.pageId;
        reply.result.progress = recordMiss();
        if (reply.result.progress.remaining > 0) reply.result.progress.next =
          error.code === 'CAPTURE_MASK_UNAVAILABLE' ? 'use-semantic-read' : 'narrow-scope-or-change-route';
      }
      freshObservation = false;
      unreadablePage = null;
      // Return a fresh diagnostic scene in the same round trip when its origin
      // is still readable. No action is retried and an unknown effect stays locked.
      if (!pendingLink) try {
        const scope = await protectedScope(command, { bootstrap: true, readOnly: true });
        const reading = activeCommand.readingPage;
        if (reading && error.code === 'OBSERVATION_UNAVAILABLE' && !scope.bootstrap && authority.scope === 'profile' &&
            !humanOwned && !browser.unsafe && !writeUnknown && !transport && input.effectPolicy !== 'prepared' &&
            !verification.status().locked && scope.state.pageId === reading.pageId && scope.state.url === reading.url &&
            sameDocument(scope.state.pageVersion, reading.pageVersion)) {
          startupNavigationAvailable = false;
          unreadablePage = reading;
          reply.result.recovery = 'navigate-only';
        }
        const narrow = error.code === 'OBSERVATION_UNAVAILABLE' && !scope.bootstrap &&
          (command.kind === 'find' || command.kind === 'observe' && !command.payload.scope && !command.payload.ref ||
           activeCommand.delivery && !command.payload.observation?.scope && !command.payload.observation?.ref);
        const diagnostic = scope.bootstrap || command.kind === 'plan' || publicArticle ? null :
          await browser.observe(observationOptions(narrow ? { scope: 'main', maxItems: 12 } : {}, 4000));
        const current = await browser.meta();
        if (!matchesScene(scope.state, diagnostic, current)) throw fastError('STALE_OBSERVATION', 'Diagnostic document changed');
        reply.pageId = current.pageId;
        reply.pageVersion = current.pageVersion;
        if (candidates?.length && reply.result.details.pageId === current.pageId &&
            sameDocument(reply.result.details.pageVersion, current.pageVersion) && !scope.identityStatus?.warning &&
            scope.identityStatus?.verified !== false) {
          reply.result.details.scopeCandidates = candidates;
          reply.result.details.next = 'inspect-scope-candidate';
        }
        if (diagnostic) reply.observation = narrow ? { ...diagnostic, diagnosticScope: 'main' } : diagnostic;
        if (scope.identityStatus) reply.identityStatus = scope.identityStatus;
        lastObservation = current; freshObservation = !humanOwned && command.kind !== 'plan' && !publicArticle;
        unreadablePage = null;
        delete reply.result.recovery;
      } catch { /* revoked/out-of-scope contexts do not expose page contents */ }
      await publish({ type: unknown ? 'action.unknown' : 'decision.required', dedupeKey: `decision:${command.commandId}`, summary: reply.reason, priority: 'high', payload: { commandId: command.commandId, reason: reply.reason } }).catch(() => {});
      if (!pendingLink) reply.diagnostics = await saveDiagnostics(reply.reason);
    } finally {
      if (reply && activeCommand.readRetries) reply.result.readRetries = activeCommand.readRetries;
      if (reply && activeCommand.readProof) reply.readProof = activeCommand.readProof;
      browser.setStageRecorder?.(null);
      activeCommand = null;
      if (leases.get(leasePage) === api) leases.delete(leasePage);
    }
    const safe = redactSensitiveValue(reply);
    try { await trace.measure('result-commit', () => durable('command-result', localActions.length ? { ...safe, localActions: redactSensitiveValue(localActions) } : safe)); }
    catch {
      commandResultUnknown = command.commandId; writeUnknown = true; terminal = true;
      if (receiptTimingRef) await saveReceiptTiming('result-commit-unacknowledged');
      throw fastError('COMMAND_RESULT_UNKNOWN', 'Command result persistence was not acknowledged; inspect the original stored command without resubmitting it', { commandId: command.commandId });
    }
    if (receiptTimingRef) await saveReceiptTiming('result-commit-ack');
    return safe;
  }
  const api = {
    execute, control: handleControl,
    ready: () => transportReady,
    get mode() { return mode; },
    get automationPaused() { return humanOwned; },
    get cursorEnabled() { return cursorEnabled; },
    get unresolved() { return writeUnknown; },
    async dispose() {
      disposed = true; activeCommand?.controller.abort(); abortController.abort();
      await transportReady.catch(() => {}); await transport?.dispose();
      actionProofs.clear(); verification.close();
      await Promise.allSettled([pageTools.dispose(), network.stop(), frameTools.dispose()]);
      for (const watcher of watches.values()) watcher.controller.abort();
      await Promise.allSettled([...watches.values()].map((watcher) => watcher.done));
      await guardian.catch(() => {});
      await Promise.allSettled([...pendingEvents]);
      watches.clear(); eventKeys.clear();
      signal?.removeEventListener('abort', abort); if (typeof unsubscribe === 'function') unsubscribe();
      await browser.dispose();
      if (leases.get(page) === api) leases.delete(page);
    }
  };
  return api;
}

export async function runFastSession(runtime) {
  const commandLimit = boundedInteger(runtime.input.commandLimit, 1, 100, 'commandLimit');
  const session = createFastSession(runtime);
  let completedBatches = 0;
  try {
    await session.ready();
    await runtime.durable('event', { operationId: runtime.input.operationId, type: 'session.ready', dedupeKey: `ready:${runtime.input.operationId}`, summary: 'Persistent browser session ready', priority: 'normal' });
    while (!runtime.signal.aborted) {
      const command = await runtime.wait({ reason: 'operations-command', data: { operationId: runtime.input.operationId, mode: session.mode, requiresReconciliation: session.unresolved } });
      if (!command) continue;
      if (command.kind === 'control' && command.payload?.action === 'stop') return { status: 'stopped' };
      let result;
      try { result = await session.execute(command); }
      catch (error) {
        if (error.code === 'COMMAND_RESULT_UNKNOWN') throw error;
        await runtime.durable('command-result', { commandId: command.commandId, status: 'stopped', needsDecision: true, reason: error.code || 'EXECUTION_FAILED', result: { code: error.code || 'EXECUTION_FAILED', message: error.message } });
        continue;
      }
      // execute already committed its receipt. No loop bookkeeping failure
      // can be reported as another outcome for that command.
      if (command.kind === 'batch' && result.status === 'confirmed') completedBatches += 1;
      if (session.mode === 'batch' && completedBatches >= commandLimit) return { status: 'finished', completedBatches };
    }
  } finally { await session.dispose(); }
  return { status: 'stopped' };
}
