import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_VERSION, DEFAULT_HOST, DEFAULT_PORT, VERSION } from './contracts.mjs';
import { runtimeLocation, runtimeDigest } from './lib/runtime-identity.mjs';
import { HttpError, readJson, sendJson, serveStatic } from './lib/http-utils.mjs';
import { JsonStore, JsonStoreConflictError } from './lib/json-store.mjs';
import { ManagerLock } from './lib/manager-lock.mjs';
import { managerOwnershipProof, managerRecoveryProof, managerStateId, readManagerConfig } from './lib/manager-state.mjs';
import { assertStateOutsideApplication, defaultDataDirectory, inspectStateDirectory } from './lib/state-directory.mjs';
import { assertRetainedProfileView } from './lib/state-upgrade.mjs';
import { OperationalJournal } from './lib/operational-journal.mjs';
import { ProfileStore, ProfileStoreError } from './lib/profile-store.mjs';
import { redactSensitiveText, redactSensitiveValue } from './lib/redaction.mjs';
import { createTaskService, TaskServiceError } from './runtime/task-service.mjs';
import { createOperationsService } from './runtime/operations-service.mjs';
import { createRuntimeMetrics } from './runtime/runtime-metrics.mjs';
import { collectionQueueFile, createAgentCollectionQueue } from './runtime/agent-collection-queue.mjs';
import { createVerificationNotifier } from './lib/desktop-notifications.mjs';
import { createAgentSiteSkills, matchingSiteSkillHints, siteSkillScene } from './lib/agent-site-skills.mjs';
import { createSiteOperationMap } from './lib/site-operation-map.mjs';
import { createMapService } from './runtime/map-service.mjs';
import { createApproachTracker } from './lib/agent-approach.mjs';
import { inferReadPath } from './lib/agent-review-path.mjs';
import { normalizeBitBrowserEndpoint, resolveBitBrowserConnection, testBitBrowserConnection } from './runtime/bitbrowser-agent.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export { defaultDataDirectory };

function secureEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseBearer(request) {
  const value = request.headers.authorization;
  if (typeof value !== 'string') return null;
  return /^Bearer\s+([^\s]+)$/iu.exec(value)?.[1] ?? null;
}

function requestHostIsLoopback(request) {
  try {
    const hostname = new URL(`http://${request.headers.host}`).hostname;
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch {
    return false;
  }
}

function dashboardSameOrigin(request, origin) {
  const requestOrigin = request.headers.origin;
  if (typeof requestOrigin === 'string') return requestOrigin === origin;
  const referer = request.headers.referer;
  if (typeof referer === 'string') {
    try {
      return new URL(referer).origin === origin;
    } catch {
      return false;
    }
  }
  return request.method === 'GET' && request.headers['sec-fetch-site'] === 'same-origin';
}

function errorPayload(error, requestId) {
  const known = error instanceof HttpError || error instanceof TaskServiceError ||
    error instanceof ProfileStoreError || error instanceof JsonStoreConflictError ||
    (typeof error?.code === 'string' && Number.isInteger(error?.statusCode));
  const statusCode = known ? error.statusCode ?? 400 : 500;
  const code = known ? error.code : 'INTERNAL_ERROR';
  const message = known ? error.message : 'Internal Manager error';
  return {
    statusCode,
    body: {
      ok: false,
      requestId,
      error: {
        code: redactSensitiveText(String(code)).slice(0, 100),
        message: redactSensitiveText(String(message)).slice(0, 4_000),
        ...(error?.details === undefined ? {} : { details: redactSensitiveValue(error.details) })
      },
      ...(error?.nextAction
        ? { nextAction: redactSensitiveText(String(error.nextAction)).slice(0, 2_000) }
        : {})
    }
  };
}

function integerParam(value, fallback, { minimum = 0, maximum = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new HttpError(400, 'INVALID_PARAMETER', 'Numeric query parameter is invalid');
  }
  return parsed;
}

function stateChangedError() {
  const error = new HttpError(
    409,
    'MANAGER_STATE_CHANGED',
    'Manager state changed on disk after this process started; the request was not executed'
  );
  error.nextAction = 'Retry the command. An idle stale Manager is replaced automatically; if it owns active work, run taskmaster manager recover to contain it explicitly.';
  return error;
}

function publicBitBrowserSettings(config) {
  const { endpoint, source, apiKey } = resolveBitBrowserConnection(config.bitBrowserEndpoint);
  return { ok: true, endpoint, source, keyConfigured: Boolean(apiKey) };
}

export async function createManager({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  dataDir = defaultDataDirectory(),
  identityDir = dataDir,
  scope = 'project',
  stateDirAliases = [],
  dashboardDir = path.resolve(MODULE_DIR, '..', 'dashboard'),
  taskServiceFactory = createTaskService,
  profileProcessAlive,
  taskServiceOptions = {}
} = {}) {
  if (host !== DEFAULT_HOST) throw new TypeError(`Manager must bind to ${DEFAULT_HOST}`);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new TypeError('port is invalid');
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedIdentityDir = path.resolve(identityDir);
  if (!['shared', 'project'].includes(scope)) throw new TypeError('Manager scope must be shared or project');
  await assertStateOutsideApplication(resolvedDataDir);
  const runtimeHash = await runtimeDigest();
  await mkdir(resolvedDataDir, { recursive: true, mode: 0o700 });
  const managerLock = new ManagerLock(path.join(resolvedDataDir, '.manager.lock'));
  await managerLock.acquire();

  let server;
  let taskService;
  let operationsService;
  let collectionQueue;
  let stopped = false;
  let stopping = false;
  let stopPromise;
  let address;
  const journal = new OperationalJournal({ stateDir: resolvedDataDir });
  const verificationNotifier = createVerificationNotifier({
    onError: (error) => {
      void journal.append({ level: 'warn', event: 'notification.failed',
        code: 'DESKTOP_NOTIFICATION_FAILED', message: error.message }).catch(() => {});
    }
  });
  try {
    const configPath = path.join(resolvedDataDir, 'config.json');
    const configStore = new JsonStore(configPath, () => ({
      version: 3,
      managerToken: randomBytes(32).toString('base64url'),
      stateInstanceId: randomBytes(24).toString('base64url'),
      createdAt: new Date().toISOString()
    }));
    await configStore.init();
    let config = await configStore.read();
    if (typeof config.managerToken !== 'string' || config.managerToken.length < 32 ||
        typeof config.stateInstanceId !== 'string' || config.stateInstanceId.length < 16) {
      config = await configStore.update((draft) => {
        draft.version = 3;
        if (typeof draft.managerToken !== 'string' || draft.managerToken.length < 32) {
          draft.managerToken = randomBytes(32).toString('base64url');
        }
        if (typeof draft.stateInstanceId !== 'string' || draft.stateInstanceId.length < 16) {
          draft.stateInstanceId = randomBytes(24).toString('base64url');
        }
      });
    }
    const physicalState = await inspectStateDirectory(resolvedDataDir);
    const effectiveDataDir = physicalState.stateDir;
    const aliases = [...new Set([
      resolvedDataDir, resolvedIdentityDir, ...stateDirAliases,
      ...(Array.isArray(config.stateDirAliases) ? config.stateDirAliases : [])
    ].filter((alias) => typeof alias === 'string' && path.isAbsolute(alias) && path.resolve(alias) !== effectiveDataDir))];
    if (aliases.length > 16) throw new TypeError('Too many state directory aliases');
    await assertRetainedProfileView(effectiveDataDir, aliases);
    if (aliases.length && JSON.stringify(config.stateDirAliases) !== JSON.stringify(aliases)) {
      config = await configStore.update((draft) => { draft.stateDirAliases = aliases; });
    }
    const stateInstanceId = config.stateInstanceId;
    const stateId = managerStateId(stateInstanceId, resolvedIdentityDir);
    const stateDirectoryId = managerStateId(stateInstanceId, effectiveDataDir);
    const stateLocation = Object.freeze({
      stateId, stateDirectoryId, stateDirEffective: effectiveDataDir,
      stateDirLogical: resolvedIdentityDir, scope, pid: process.pid
    });
    const recoveryNonce = randomBytes(24).toString('base64url');
    const streamSessionId = randomBytes(24).toString('base64url');
    let stateConflict = false;

    const profileStore = new ProfileStore({
      filePath: path.join(effectiveDataDir, 'profiles.json'),
      profilesRoot: path.join(effectiveDataDir, 'profiles'),
      pathAliases: aliases.map((alias) => path.join(alias, 'profiles')),
      ...(profileProcessAlive ? { processAlive: profileProcessAlive } : {})
    });
    await profileStore.init();
    const runtimeMetrics = createRuntimeMetrics();
    taskService = await taskServiceFactory({
      runtimeMetrics,
      stateDir: path.join(effectiveDataDir, 'tasks'),
      profileStore,
      verificationNotifier,
      getBitBrowserConnection: async () => resolveBitBrowserConnection((await readCurrentConfig()).bitBrowserEndpoint),
      ...taskServiceOptions
    });
    let agentInitialization;
    function startAgentService() {
      agentInitialization ??= Promise.allSettled([siteSkills.warnings.load(),siteSkills.techniques.load(),siteSkills.mapLessons.load()]).then(() => createOperationsService({
        stateDir: effectiveDataDir, taskService, profileStore, runtimeMetrics, shortcutTarget:siteSkills.shortcutTarget,
        operationMap:{record:graph.record,forget:maps.forget},
        onBrowseReceipt(context,command) {
          siteSkills.warnings.record(context,command);
          if (command.autoLearn && context.goal) siteSkills.techniques.record(context,command);
        }
      }))
        .then((value) => { operationsService = value; return value; });
      return agentInitialization;
    }
    let collectionInitialization;
    function startCollectionQueue() {
      collectionInitialization ??= startAgentService()
        .then((operations) => createAgentCollectionQueue({ stateDir: effectiveDataDir, operations, profileStore, assertCurrentState, runtimeMetrics,
          onError: (error) => { void journal.append({ level: 'warn', event: 'agent.collection_queue_error', code: error?.code || 'COLLECTION_QUEUE_ERROR' }).catch(() => {}); } }))
        .then((value) => { collectionQueue = value; return value; });
      return collectionInitialization;
    }
    const siteSkills = createAgentSiteSkills(path.join(effectiveDataDir, 'agent-site-skills.json'));
    const graph = createSiteOperationMap({siteSkills});
    const maps = createMapService(graph);
    const publicLearningProfiles = new Set((process.env.ERIC_TASK_MASTER_PUBLIC_TEST_PROFILES || '').split(',').map((value) => value.trim()).filter(Boolean));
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

    function markStateConflict() {
      stateConflict = true;
      collectionQueue?.fence({ abandonState: true });
      operationsService?.fence();
      taskService.beginStateRecovery?.();
    }

    async function readCurrentConfig({ requireSameInstance = true } = {}) {
      let current;
      try {
        current = await readManagerConfig(configPath);
      } catch {
        if (requireSameInstance) markStateConflict();
        throw stateChangedError();
      }
      if (requireSameInstance && current.stateInstanceId !== stateInstanceId) {
        markStateConflict();
        throw stateChangedError();
      }
      return current;
    }

    async function assertCurrentState() {
      if (stateConflict) throw stateChangedError();
      const current = await readCurrentConfig();
      try {
        await taskService.assertStateUnchanged?.();
      } catch (error) {
        if (!(error instanceof JsonStoreConflictError)) throw error;
        void journal.append({ level: 'warn', event: 'manager.state_conflict', message: error.message }).catch(() => {});
        markStateConflict();
        throw stateChangedError();
      }
      return current;
    }

    const handle = async (request, response) => {
      const started = Date.now();
      const requestId = `req_${randomBytes(12).toString('hex')}`;
      let pathname = '/';
      try {
        if (!requestHostIsLoopback(request)) throw new HttpError(403, 'LOOPBACK_REQUIRED', 'Loopback Host is required');
        const base = address ? `http://${host}:${address.port}` : `http://${host}:${port}`;
        const url = new URL(request.url || '/', base);
        pathname = url.pathname;

        if (request.method === 'GET' && pathname === '/v1/health') {
          let stateChanged = false;
          const nonce = url.searchParams.get('nonce') ?? request.headers['x-taskmaster-nonce'];
          let checkedConfig;
          try {
            checkedConfig = await assertCurrentState();
          } catch (error) {
            if (error?.code !== 'MANAGER_STATE_CHANGED') throw error;
            stateChanged = true;
          }
          sendJson(response, 200, {
            ok: true,
            service: 'eric-task-master',
            version: VERSION,
            runtimeLocation, runtimeHash,
            apiVersion: API_VERSION,
            capabilities: ['task.request-key', 'manager.idle-stop', 'manager.state-recovery',
              'manager.state-location', 'manager.owner-proof', 'verification.notifications',
              'operations.durable', 'operations.stream', 'agent.live-workflow', 'agent.bitbrowser', 'agent.site-skills', 'agent.collection-queue', 'agent.profile-pool', 'agent.open-probe', 'agent.performance', 'agent.auto-learn', 'agent.explore-next','agent.site-operation-map','agent.direct','agent.changed-read'],
            state: stopping ? 'stopping' : 'ready',
            ...stateLocation,
            stateChanged,
            streamSessionId,
            ...(nonce !== undefined ? {
              ownerProof: managerOwnershipProof((checkedConfig ?? await readCurrentConfig({ requireSameInstance: false })).managerToken,
                stateLocation, nonce)
            } : {}),
            ...(stateChanged ? { recoveryNonce } : {})
          });
          return;
        }
        if (request.method === 'GET' && (pathname === '/dashboard' || pathname === '/dashboard/')) {
          await serveStatic(response, dashboardDir, 'index.html');
          return;
        }
        if (request.method === 'GET' && pathname.startsWith('/dashboard/')) {
          await serveStatic(response, dashboardDir, pathname.slice('/dashboard/'.length));
          return;
        }

        if (request.method === 'POST' && pathname === '/v1/manager/recover') {
          let changed = false;
          try {
            await assertCurrentState();
          } catch (error) {
            if (error?.code !== 'MANAGER_STATE_CHANGED') throw error;
            changed = true;
          }
          if (!changed) {
            // This is a no-op and reveals only what public health already does.
            // A transient config rewrite may have finished since CLI read health.
            throw new HttpError(409, 'MANAGER_STATE_CURRENT', 'Manager already owns the current on-disk state');
          }
          const body = await readJson(request);
          if (body.force !== undefined && typeof body.force !== 'boolean') {
            throw new HttpError(400, 'INVALID_RECOVERY_REQUEST', 'force must be a boolean');
          }
          const force = body.force === true;
          const currentConfig = await readCurrentConfig({ requireSameInstance: false });
          const expectedProof = managerRecoveryProof(
            currentConfig.managerToken,
            stateId,
            recoveryNonce,
            { force }
          );
          if (!secureEqual(body.proof, expectedProof)) {
            throw new HttpError(401, 'RECOVERY_PROOF_REQUIRED', 'A valid local state recovery proof is required');
          }
          const contained = force
            ? await taskService.containForStateRecovery()
            : (await taskService.prepareIdleStop({ stateRecovery: true }), { tasks: 0, profiles: 0 });
          sendJson(response, 202, { ok: true, state: 'stopping', contained });
          setImmediate(() => {
            void stop({ abandonState: true }).catch((error) => journal.append({
              level: 'error',
              event: 'manager.recovery_stop_failed',
              code: error?.code || 'MANAGER_RECOVERY_FAILED',
              message: redactSensitiveText(error?.message || 'Manager recovery failed'),
              state: 'stopping'
            }).catch(() => {}));
          });
          return;
        }

        const currentConfig = await assertCurrentState();
        const authenticated = secureEqual(parseBearer(request), currentConfig.managerToken) || dashboardSameOrigin(request, base);
        if (!authenticated) throw new HttpError(401, 'AUTH_REQUIRED', 'Local Manager authorization is required');
        const managerStopRequest = request.method === 'POST' && pathname === '/v1/manager/stop';
        if (
          stopping && !(request.method === 'GET' && pathname.startsWith('/v1/')) &&
          !managerStopRequest
        ) {
          throw new HttpError(503, 'MANAGER_STOPPING', 'Manager is stopping');
        }

        if (request.method === 'GET' && pathname === '/v1/status') {
          sendJson(response, 200, { ok: true, ...(await taskService.status()) });
          return;
        }
        if (pathname === '/v1/integrations/bitbrowser' && request.method === 'GET') {
          sendJson(response, 200, publicBitBrowserSettings(currentConfig));
          return;
        }
        if (request.method === 'POST' && (pathname === '/v1/integrations/bitbrowser' || pathname === '/v1/integrations/bitbrowser/test')) {
          const body = await readJson(request, { maxBytes: 1024 });
          if (Object.keys(body).some((key) => key !== 'endpoint')) {
            throw new HttpError(400, 'INVALID_BITBROWSER_SETTINGS', 'The request may contain only the BitBrowser endpoint');
          }
          if (pathname.endsWith('/test')) {
            const endpoint = body.endpoint === undefined ? currentConfig.bitBrowserEndpoint : normalizeBitBrowserEndpoint(body.endpoint);
            await testBitBrowserConnection(resolveBitBrowserConnection(endpoint));
            sendJson(response, 200, { ok: true, connected: true });
          } else {
            const endpoint = normalizeBitBrowserEndpoint(body.endpoint);
            const saved = await configStore.update((draft) => { draft.bitBrowserEndpoint = endpoint; });
            sendJson(response, 200, publicBitBrowserSettings(saved));
          }
          return;
        }
        if (request.method === 'POST' && pathname === '/v1/cleanup') {
          const result = await taskService.cleanup(await readJson(request));
          if (!result.preview) await journal.append({
            level: 'info', event: 'space.cleaned',
            message: `files=${result.files} bytes=${result.bytes} skipped=${result.skipped.length} failed=${result.failed.length}`
          }).catch(() => {});
          sendJson(response, 200, { ok: true, ...result });
          return;
        }
        const operationMatch = /^\/v1\/operations\/([^/]+)(?:\/(commands|stream-commands|events|actions|map))?$/u.exec(pathname);
        if (pathname === '/v1/operations' || pathname.startsWith('/v1/operations/') || pathname.startsWith('/v1/agent/')) {
          if (!secureEqual(parseBearer(request), currentConfig.managerToken)) throw new HttpError(401, 'AUTH_REQUIRED', 'Agent CLI authorization is required');
          if (operationMatch?.[2] === 'stream-commands' && request.method === 'POST' && url.searchParams.get('streamSessionId') !== streamSessionId) {
            throw new HttpError(409, 'MANAGER_SESSION_CHANGED', 'Inspect the last receipt before continuing with a different Manager');
          }
          try {
            await (await startAgentService()).assertUnchanged();
          } catch (error) {
            if (error instanceof JsonStoreConflictError) {
              operationsService?.fence();
              void journal.append({ level: 'warn', event: 'agent.state_conflict', message: error.message }).catch(() => {});
              throw new HttpError(409, 'AGENT_STATE_CHANGED', 'The Agent operation ledger has changed; retain receipts and restart the isolated Manager before doing more Agent work');
            }
            throw error;
          }
        }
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
          if (stopping) throw new HttpError(503, 'MANAGER_STOPPING', 'The Manager is stopping');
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
            const body = await readJson(request, { maxBytes: 128 * 1024 });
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
                const map = graph.current(id);
                if (map?.commandId === reply.commandId) {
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
        if (request.method === 'GET' && pathname === '/v1/tasks') {
          sendJson(response, 200, { ok: true, tasks: await taskService.list() });
          return;
        }
        if (request.method === 'POST' && pathname === '/v1/tasks') {
          sendJson(response, 201, { ok: true, task: await taskService.create(await readJson(request, { maxBytes: 8 * 1024 * 1024 })) });
          return;
        }
        if (request.method === 'GET' && pathname === '/v1/profiles') {
          sendJson(response, 200, { ok: true, profiles: await taskService.listProfiles() });
          return;
        }
        if (request.method === 'POST' && pathname === '/v1/profiles') {
          sendJson(response, 201, { ok: true, profile: await taskService.createProfile(await readJson(request)) });
          return;
        }
        if (request.method === 'POST' && pathname === '/v1/manager/stop') {
          const options = await readJson(request);
          if (options.onlyIfIdle === true) await taskService.prepareIdleStop();
          sendJson(response, 202, { ok: true, state: 'stopping' });
          setImmediate(() => {
            void stop().catch((error) => journal.append({
              level: 'error',
              event: 'manager.stop_failed',
              code: error?.code || 'MANAGER_CLEANUP_FAILED',
              message: redactSensitiveText(error?.message || 'Manager cleanup failed'),
              state: 'stopping'
            }).catch(() => {}));
          });
          return;
        }

        const taskMatch = /^\/v1\/tasks\/([^/]+)$/u.exec(pathname);
        const taskActions = /^\/v1\/tasks\/([^/]+)\/actions$/u.exec(pathname);
        const taskEvents = /^\/v1\/tasks\/([^/]+)\/events$/u.exec(pathname);
        const taskArtifacts = /^\/v1\/tasks\/([^/]+)\/artifacts$/u.exec(pathname);
        const profileMatch = /^\/v1\/profiles\/([^/]+)$/u.exec(pathname);
        const profileActions = /^\/v1\/profiles\/([^/]+)\/actions$/u.exec(pathname);

        if (taskMatch && request.method === 'GET') {
          sendJson(response, 200, { ok: true, task: await taskService.get(decodeURIComponent(taskMatch[1])) });
          return;
        }
        if (taskMatch && request.method === 'DELETE') {
          sendJson(response, 200, { ok: true, ...(await taskService.deleteTask(decodeURIComponent(taskMatch[1]))) });
          return;
        }
        if (taskActions && request.method === 'POST') {
          const taskId = decodeURIComponent(taskActions[1]);
          const body = await readJson(request);
          if (body.action === 'stop') {
            sendJson(response, 200, { ok: true, task: await taskService.stop(taskId) });
            return;
          }
          if (body.action === 'resume') {
            sendJson(response, 200, {
              ok: true,
              task: await taskService.resume(taskId, body.value ?? null, {
                ...(body.probeId === undefined ? {} : { probeId: body.probeId }),
                ...(body.waitId === undefined ? {} : { waitId: body.waitId })
              })
            });
            return;
          }
          throw new HttpError(400, 'INVALID_TASK_ACTION', 'Task action must be stop or resume');
        }
        if (taskEvents && request.method === 'GET') {
          sendJson(response, 200, {
            ok: true,
            ...(await taskService.events(decodeURIComponent(taskEvents[1]), {
              after: integerParam(url.searchParams.get('after'), 0),
              limit: integerParam(url.searchParams.get('limit'), 200, { minimum: 1, maximum: 1_000 })
            }))
          });
          return;
        }
        if (taskArtifacts && request.method === 'GET') {
          const taskId = decodeURIComponent(taskArtifacts[1]);
          const requestedPath = url.searchParams.get('path');
          if (requestedPath) {
            sendJson(response, 200, {
              ok: true,
              artifact: await taskService.readArtifact(taskId, requestedPath, {
                offset: integerParam(url.searchParams.get('offset'), 0),
                maxBytes: integerParam(url.searchParams.get('maxBytes'), 256 * 1024, {
                  minimum: 1,
                  maximum: 4 * 1024 * 1024
                })
              })
            });
          } else {
            sendJson(response, 200, {
              ok: true,
              ...(await taskService.listArtifacts(taskId, {
                offset: integerParam(url.searchParams.get('offset'), 0),
                limit: integerParam(url.searchParams.get('limit'), 10_000, {
                  minimum: 1,
                  maximum: 10_000
                })
              }))
            });
          }
          return;
        }
        if (profileMatch && request.method === 'PATCH') {
          sendJson(response, 200, {
            ok: true,
            profile: await taskService.updateProfile(
              decodeURIComponent(profileMatch[1]),
              await readJson(request)
            )
          });
          return;
        }
        if (profileMatch && request.method === 'DELETE') {
          sendJson(response, 200, {
            ok: true,
            ...(await taskService.deleteProfile(decodeURIComponent(profileMatch[1])))
          });
          return;
        }
        if (profileActions && request.method === 'POST') {
          const identifier = decodeURIComponent(profileActions[1]);
          const body = await readJson(request);
          if (body.action === 'open') {
            sendJson(response, 200, { ok: true, ...(await taskService.openProfile(identifier)) });
            return;
          }
          if (body.action === 'close') {
            sendJson(response, 200, { ok: true, ...(await taskService.closeProfile(identifier)) });
            return;
          }
          throw new HttpError(400, 'INVALID_PROFILE_ACTION', 'Profile action must be open or close');
        }
        throw new HttpError(404, 'NOT_FOUND', 'Endpoint was not found');
      } catch (error) {
        const failure = errorPayload(error, requestId);
        sendJson(response, failure.statusCode, failure.body);
        await journal.append({
          level: failure.statusCode >= 500 ? 'error' : 'warn',
          event: 'request.failed',
          requestId,
          method: request.method,
          pathname,
          statusCode: failure.statusCode,
          code: failure.body.error.code,
          durationMs: Date.now() - started
        }).catch(() => {});
      }
    };

    server = http.createServer((request, response) => void handle(request, response));
    server.on('clientError', (_error, socket) => socket.destroy());

    async function start() {
      if (address) return address;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      address = server.address();
      try {
        await access(collectionQueueFile(effectiveDataDir));
        await startCollectionQueue();
      } catch (error) {
        if (error.code !== 'ENOENT') void journal.append({ level: 'warn', event: 'agent.collection_queue_restore_failed', code: error?.code || 'COLLECTION_QUEUE_ERROR' }).catch(() => {});
      }
      await journal.append({
        level: 'info',
        event: 'manager.started',
        version: VERSION,
        pid: process.pid,
        port: address.port,
        state: 'ready'
      }).catch(() => {});
      return address;
    }

    async function stop({ abandonState = false } = {}) {
      if (stopPromise) return stopPromise;
      const attempt = (async () => {
        stopping = true;
        await collectionInitialization?.catch(() => null);
        await collectionQueue?.close({ abandonState });
        await agentInitialization?.catch(() => null);
        await operationsService?.close();
        await taskService.close({ abandonState });
        await Promise.all([siteSkills.warnings.flush(),siteSkills.techniques.flush(),siteSkills.mapLessons.flush()]);
        verificationNotifier.close();
        if (address) {
          await new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
            // All task/Profile cleanup has completed. Incomplete or pooled
            // client connections must not keep the stopped Manager alive.
            server.closeAllConnections();
          });
        }
        address = null;
        stopped = true;
        await managerLock.release();
      })();
      stopPromise = attempt;
      try {
        return await attempt;
      } catch (error) {
        if (stopPromise === attempt) stopPromise = null;
        throw error;
      }
    }

    return Object.freeze({
      start,
      stop,
      get baseUrl() { return address ? `http://${host}:${address.port}` : null; },
      get address() { return address; },
      get stopped() { return stopped; },
      taskService,
      profileStore,
      get operationsService() { return operationsService; },
      stateLocation
    });
  } catch (error) {
    verificationNotifier.close();
    await operationsService?.close().catch(() => {});
    await taskService?.close?.().catch(() => {});
    await managerLock.release().catch(() => {});
    throw error;
  }
}

export async function startManager(options = {}) {
  const manager = await createManager(options);
  await manager.start();
  return manager;
}
