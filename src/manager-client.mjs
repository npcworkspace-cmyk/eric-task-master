import { appendFile, mkdir, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_VERSION, DEFAULT_HOST, DEFAULT_PORT, VERSION } from './contracts.mjs';
import { cliError, parseIntegerOption, emit } from './lib/cli-io.mjs';

const CLI_PATH = fileURLToPath(new URL('./cli.mjs', import.meta.url));
// Only a successful challenge binds credentials to this exact health result.
// Keep the token out of JSON output, logs, config objects and later health checks.
const verifiedTokens = new WeakMap();

// Help, schema and rejected gestures need neither state discovery nor a Manager.
async function liveEndpoint(stateDir) {
  const { readStateEndpoint } = await import('./lib/state-directory.mjs');
  const endpoint = await readStateEndpoint(stateDir);
  if (!endpoint) return null;
  const { isProcessAlive } = await import('./lib/process-tree.mjs');
  return isProcessAlive(endpoint.pid) ? endpoint : null;
}

export async function settings(options = {}, { serving = false } = {}) {
  const host = options.host || process.env.ERIC_TASK_MASTER_HOST || DEFAULT_HOST;
  if (host !== DEFAULT_HOST) throw cliError('LOOPBACK_REQUIRED', `Manager must use ${DEFAULT_HOST}`);
  const { stateEnvironment, readDefaultStateLocation, defaultDataDirectory, projectStateEnvironment } =
    await import('./lib/state-directory.mjs');
  const explicitState = Boolean(options['state-dir'] || process.env.ERIC_TASK_MASTER_HOME);
  const shared = options.shared === true || !explicitState;
  const environment = stateEnvironment();
  const location = !explicitState ? await readDefaultStateLocation(environment) : null;
  const requestedStateDir = path.resolve(options['state-request'] || options['state-dir'] ||
    process.env.ERIC_TASK_MASTER_HOME || location?.stateDir || defaultDataDirectory());
  const projectEnvironment = !shared ? projectStateEnvironment(requestedStateDir, environment) : null;
  const projectLocation = projectEnvironment ? await readDefaultStateLocation(projectEnvironment) : null;
  const stateDir = projectLocation?.stateDir || path.resolve(options['state-dir'] ||
    process.env.ERIC_TASK_MASTER_HOME || location?.stateDir || defaultDataDirectory());
  const explicitPort = options.port !== undefined || process.env.ERIC_TASK_MASTER_PORT !== undefined;
  const autoPort = !shared && !explicitPort && !serving;
  let port = autoPort ? 0 : parseIntegerOption(
    options.port ?? process.env.ERIC_TASK_MASTER_PORT ?? location?.port ?? DEFAULT_PORT,
    { name: '--port', minimum: serving ? 0 : 1, maximum: 65_535 }
  );
  if (autoPort) port = (await liveEndpoint(stateDir))?.port ?? 0;
  return {
    host, port, stateDir, baseUrl: `http://${host}:${port}`,
    shared, autoPort, discoverDefault: shared && !explicitState, environment,
    identityDir: projectLocation?.identityDir || location?.identityDir || stateDir,
    requestedStateDir, projectEnvironment,
    stateDirAliases: options['state-alias'] ? [path.resolve(options['state-alias'])] :
      projectLocation?.identityDir !== undefined && projectLocation.identityDir !== stateDir ? [projectLocation.identityDir] : []
  };
}

export async function requestJson(config, pathname, { method = 'GET', body, token, timeoutMs = 30_000, refreshAuth = true, healthNonce } = {}) {
  const { request: httpRequest } = await import('node:http');
  let response;
  let source;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    // Use the built-in loopback client directly. Keep sockets warm in a
    // stream, never follow a redirect or retry a failed write.
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const res = await new Promise((resolve, reject) => {
      const req = httpRequest(new URL(pathname, config.baseUrl), {
        method, signal,
        headers: {
          ...(healthNonce ? { 'X-Taskmaster-Nonce': healthNonce } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {})
        }
      }, resolve);
      req.once('error', reject);
      req.end(bytes);
    });
    response = { status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300 };
    source = '';
    res.setEncoding('utf8');
    for await (const chunk of res) source += chunk;
  } catch (error) {
    const cause = signal.aborted ? signal.reason : error;
    throw Object.assign(cliError('MANAGER_UNREACHABLE', `Manager request failed: ${cause.message}`), { cause });
  }
  let payload = {};
  try {
    payload = source ? JSON.parse(source) : {};
  } catch {
    throw cliError('INVALID_MANAGER_RESPONSE', `Manager returned invalid JSON (${response.status})`);
  }
  if (!response.ok) {
    if (refreshAuth && token && response.status === 401 && payload.error?.code === 'AUTH_REQUIRED') {
      const credentials = await readManagerCredentials(config).catch(() => null);
      if (credentials?.stateId && credentials.token !== token) {
        const current = await health(config);
        if (current.apiVersion === API_VERSION) {
          // AUTH_REQUIRED is returned before dispatch. Refresh once for a long
          // follow/request that began before an on-disk token rotation.
          return requestJson(config, pathname, {
            method, body, token: credentials.token, timeoutMs, refreshAuth: false
          });
        }
      }
    }
    const error = cliError(
      payload.error?.code || `HTTP_${response.status}`,
      payload.error?.message || `Manager returned ${response.status}`,
      payload.nextAction ?? payload.error?.nextAction ?? null
    );
    const details = payload.error?.details ?? payload.details;
    if (details !== undefined) error.details = details;
    error.statusCode = response.status;
    throw error;
  }
  return payload;
}

async function rawHealth(config, timeoutMs = 1_500, nonce = null, healthNonce) {
  if (config.projectEnvironment) {
    const { readDefaultStateLocation } = await import('./lib/state-directory.mjs');
    const location = await readDefaultStateLocation(config.projectEnvironment);
    if (location) {
      config.stateDir = location.stateDir;
      config.identityDir = location.identityDir;
    }
  }
  if (config.autoPort) {
    const endpoint = await liveEndpoint(config.stateDir);
    if (endpoint) {
      config.port = endpoint.port;
      config.baseUrl = endpoint.baseUrl;
    }
  }
  if (!config.port) throw cliError('MANAGER_UNREACHABLE', 'The project Manager has not published its endpoint');
  const result = await requestJson(config, '/v1/health' + (nonce ? '?nonce=' + encodeURIComponent(nonce) : ''), { timeoutMs, healthNonce });
  if (result.service !== 'eric-task-master') throw cliError('PORT_OCCUPIED', 'Manager port belongs to another service');
  return result;
}

async function readManagerCredentials(config) {
  const { readManagerConfig, managerStateId } = await import('./lib/manager-state.mjs');
  try {
    const value = await readManagerConfig(path.join(config.stateDir, 'config.json'));
    const physicalDir = path.dirname(await realpath(path.join(config.stateDir, 'config.json')));
    return {
      token: value.managerToken,
      stateId: managerStateId(value.stateInstanceId, config.identityDir || config.stateDir),
      stateDirectoryId: managerStateId(value.stateInstanceId, physicalDir),
      stateDirEffective: physicalDir
    };
  } catch {
    throw cliError('MANAGER_TOKEN_UNAVAILABLE', 'Manager local token is unavailable');
  }
}

async function readToken(config) {
  return (await readManagerCredentials(config)).token;
}

function managerStateMismatch(manager, config, credentials = null) {
  const error = cliError(
    'MANAGER_STATE_MISMATCH',
    'The running Manager does not own the current local state',
    manager?.stateChanged === true
      ? 'Run taskmaster manager start. An idle stale Manager will be replaced automatically; active work is never terminated automatically.'
      : 'This port belongs to a Manager with another state view. Check the OS user, --state-dir and --port; keep the existing Profiles and do not reinstall. Stop that exact Manager only after confirming it has no active work, then start from the intended state.'
  );
  error.manager = manager;
  error.details = {
    stateDir: path.resolve(config.stateDir), port: config.port,
    expectedStateId: credentials?.stateId ?? null,
    actualStateId: manager?.stateId ?? null,
    managerVersion: manager?.version ?? null,
    stateChanged: manager?.stateChanged === true,
    ...(manager?.stateDirectoryId ? {
      expectedDirectoryId: credentials?.stateDirectoryId ?? null,
      actualDirectoryId: manager.stateDirectoryId,
      stateDirEffective: credentials?.stateDirEffective ?? null
    } : {})
  };
  return error;
}

export async function health(config, timeoutMs = 1_500) {
  const { randomUUID, timingSafeEqual } = await import('node:crypto');
  const nonce = randomUUID();
  const result = await rawHealth(config, timeoutMs, null, nonce);
  const proof = result.ownerProof;
  delete result.ownerProof;
  if (config.discoverDefault && typeof result.stateId === 'string') {
    const { chooseDefaultState } = await import('./lib/state-directory.mjs');
    try {
      const selected = await chooseDefaultState({ environment: config.environment, manager: result });
      config.stateDir = selected.stateDir;
      config.identityDir = selected.identityDir;
      config.stateDirAliases = selected.identityDir === selected.stateDir ? [] : [selected.identityDir];
    } catch (error) {
      if (error.code !== 'MANAGER_STATE_MISMATCH') throw error;
      throw managerStateMismatch(result, config);
    }
  }
  let mismatch = result.stateChanged === true;
  let credentials = null;
  if (typeof result.stateId === 'string') {
    if (result.stateDirectoryId && typeof result.stateDirLogical === 'string' && path.isAbsolute(result.stateDirLogical)) {
      config.identityDir = path.resolve(result.stateDirLogical);
    }
    credentials = await readManagerCredentials(config);
    mismatch ||= credentials.stateId !== result.stateId;
    if (result.stateDirectoryId) {
      mismatch ||= credentials.stateDirectoryId !== result.stateDirectoryId;
      if (result.stateChanged !== true &&
          credentials.stateDirEffective.toLowerCase() !== result.stateDirEffective?.toLowerCase()) mismatch = true;
      if (!mismatch || result.stateChanged === true) {
        if (!result.capabilities?.includes('manager.owner-proof')) {
          throw cliError('MANAGER_OWNER_UNVERIFIED', 'Manager cannot prove ownership of the advertised state location');
        }
        // Older Managers accept only the query form of the challenge.
        const proven = proof === undefined ? await rawHealth(config, timeoutMs, nonce) : { ownerProof: proof };
        const { managerOwnershipProof } = await import('./lib/manager-state.mjs');
        const expected = managerOwnershipProof(credentials.token, result, nonce);
        const supplied = typeof proven.ownerProof === 'string' ? proven.ownerProof : '';
        if (!expected || supplied.length !== expected.length ||
            !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
          throw cliError('MANAGER_OWNER_UNVERIFIED', 'Manager state ownership proof did not match; no credentials were sent');
        }
      }
    }
  }
  if (mismatch) throw managerStateMismatch(result, config, credentials);
  if (credentials && result.stateDirectoryId) verifiedTokens.set(result, credentials.token);
  return result;
}

async function prepareStateForStart(config, { upgrade = false } = {}) {
  if (config.discoverDefault) {
    const { chooseDefaultState } = await import('./lib/state-directory.mjs');
    const selected = await chooseDefaultState({ environment: config.environment });
    config.stateDir = selected.stateDir;
    config.identityDir = selected.identityDir;
    config.stateDirAliases = selected.identityDir === selected.stateDir ? [] : [selected.identityDir];
  }
  if (config.autoPort) {
    config.port = 0;
    config.baseUrl = 'http://' + config.host + ':0';
  }
  if (upgrade) {
    const { consolidateLegacySharedState } = await import('./lib/state-upgrade.mjs');
    await consolidateLegacySharedState(config);
  }
}

async function rememberSharedState(config, manager) {
  if (!config.shared || manager.scope === 'project') return;
  const { runtimeLocation } = await import('./lib/runtime-identity.mjs');
  const { readDefaultStateLocation, rememberDefaultStateLocation } = await import('./lib/state-directory.mjs');
  // Legacy Managers have no ownership proof. Validate the retained credentials
  // against a read-only protected request before recording a shared location.
  if (!manager.stateDirectoryId) {
    await requestJson(config, '/v1/status', { token: await readToken(config) });
  }
  // A client that reused a different Manager is not its launcher.
  let launcher;
  const root = path.resolve(path.dirname(CLI_PATH), '..');
  const bin = process.platform === 'win32' ? 'taskmaster.cmd' : 'taskmaster';
  if (manager.runtimeLocation === runtimeLocation) {
    const source = path.join(root, 'bin', bin);
    const bundled = path.join(path.dirname(root), 'bin', bin);
    const candidate = path.basename(root) === 'app' && path.dirname(process.execPath) === path.join(path.dirname(root), 'runtime')
      ? bundled : source;
    launcher = await realpath(candidate).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
  } else {
    launcher = (await readDefaultStateLocation(config.environment))?.launcher;
  }
  const credentials = await readManagerCredentials(config);
  await rememberDefaultStateLocation({
    stateDir: credentials.stateDirEffective, identityDir: config.identityDir || config.stateDir,
    port: config.port, ...(launcher ? { launcher } : {})
  }, config.environment);
}

async function waitForManager(config, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  let delay = 25;
  while (Date.now() < deadline) {
    try {
      const current = await health(config);
      if (current.apiVersion !== API_VERSION) {
        throw cliError('MANAGER_API_INCOMPATIBLE', `Manager API ${current.apiVersion} is incompatible with ${API_VERSION}`);
      }
      return current;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(200, delay + 25);
    }
  }
  throw cliError('MANAGER_START_TIMEOUT', lastError?.message || 'Manager did not start');
}

async function startupError({ startupLog, code = null, signal = null, cause = null }) {
  const logSource = await readFile(startupLog, 'utf8').catch(() => '');
  const logTail = logSource.trim().slice(-8_000);
  let managerCode = null;
  for (const line of logSource.split(/\r?\n/u).reverse()) {
    try {
      const record = JSON.parse(line);
      if (typeof record?.error?.code === 'string') {
        managerCode = record.error.code;
        break;
      }
    } catch {
      // Startup markers are intentionally not JSON records.
    }
  }
  const exitReason = cause?.message || (signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`);
  const error = cliError(
    'MANAGER_START_FAILED',
    `Manager exited before it became ready: ${exitReason}${logTail ? `\n${logTail}` : ''}`,
    `Inspect ${startupLog}, fix the reported startup error, then retry.`
  );
  error.managerCode = managerCode;
  error.details = {
    startupLog,
    exitCode: code,
    signal,
    ...(managerCode ? { managerCode } : {}),
    ...(logTail ? { logTail } : {})
  };
  return error;
}

async function startupLock(config) {
  const { ManagerLock } = await import('./lib/manager-lock.mjs');
  return new ManagerLock(config.projectEnvironment.locatorFile + '.startup.lock');
}

async function existingManager(config) {
  try { return await health(config); }
  catch (error) { if (error.code !== 'MANAGER_UNREACHABLE') throw error; }
}

// Both foreground and background starts arbitrate the same physical project.
// Foreground must release the bootstrap lock on ready, not at process exit.
async function bootstrapManager(config, start, reuse, wait = waitForManager) {
  if (!config.projectEnvironment) return start();
  const lock = await startupLock(config);
  try { await lock.acquire(); }
  catch (error) {
    if (!['MANAGER_ALREADY_RUNNING', 'MANAGER_LOCK_BUSY'].includes(error.code)) throw error;
    return reuse(await wait(config));
  }
  try {
    const current = await existingManager(config);
    return current ? reuse(current) : await start(() => lock.release());
  } finally { await lock.release(); }
}

export function startBackgroundManager(config, options = {}) {
  return bootstrapManager(config, () => spawnBackgroundManager(config, options), current => current, options.waitForReady);
}

async function spawnBackgroundManager(config, {
  spawnProcess,
  waitForReady = waitForManager,
  executable = process.execPath,
  cliPath = CLI_PATH
} = {}) {
  const { randomUUID } = await import('node:crypto');
  spawnProcess ??= (await import('node:child_process')).spawn;
  const cleanEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'NODE_OPTIONS')
  );
  cleanEnvironment.NODE_OPTIONS = '';
  const startupDirectory = path.join(config.stateDir, 'logs');
  const startupLog = path.join(
    startupDirectory,
    `manager-startup-${process.pid}-${randomUUID()}.log`
  );
  await mkdir(startupDirectory, { recursive: true, mode: 0o700 });
  const logHandle = await open(startupLog, 'a', 0o600);
  await logHandle.chmod(0o600).catch(() => {});
  await logHandle.appendFile(`\n[${new Date().toISOString()}] starting Manager\n`, 'utf8');
  let child;
  try {
    child = spawnProcess(executable, [
      cliPath,
      'serve',
      '--host', config.host,
      '--port', String(config.port),
      '--state-dir', config.stateDir,
      ...(config.shared ? ['--shared'] : []),
      ...(config.stateDirAliases?.[0] ? ['--state-alias', config.stateDirAliases[0]] : []),
      ...(config.projectEnvironment ? ['--state-request', config.requestedStateDir] : []),
      '--json'
    ], {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      windowsHide: true,
      env: cleanEnvironment
    });
  } catch (cause) {
    await logHandle.close();
    await appendFile(startupLog, `${cause?.stack || cause}\n`, { mode: 0o600 }).catch(() => {});
    throw await startupError({ startupLog, cause });
  }
  const earlyExit = new Promise((resolve, reject) => {
    let settled = false;
    child.once('error', async (cause) => {
      if (settled) return;
      settled = true;
      await appendFile(startupLog, `${cause?.stack || cause}\n`, { mode: 0o600 }).catch(() => {});
      reject(await startupError({ startupLog, cause }));
    });
    child.once('exit', async (code, signal) => {
      if (settled) return;
      settled = true;
      const error = await startupError({ startupLog, code, signal });
      if (error.managerCode === 'MANAGER_ALREADY_RUNNING' || error.managerCode === 'MANAGER_LOCK_BUSY') {
        resolve({ kind: 'contended' });
      } else {
        reject(error);
      }
    });
  });
  const readiness = Promise.resolve().then(() => waitForReady(config));
  const readyOrFailed = Promise.race([
    readiness.then((value) => ({ kind: 'ready', value })),
    earlyExit
  ]);
  // Observe early rejection while descriptor cleanup yields; the await below still propagates it.
  readyOrFailed.catch(() => {});
  await logHandle.close();
  child.unref();
  try {
    const outcome = await readyOrFailed;
    if (outcome.kind === 'ready') return outcome.value;
    // This child lost the state lock to a sibling auto-start. It is not a
    // startup failure: wait for the winning Manager on the same loopback port.
    return await readiness;
  } catch (error) {
    if (error?.code === 'MANAGER_START_FAILED') throw error;
    const logSource = await readFile(startupLog, 'utf8').catch(() => '');
    const logTail = logSource.trim().slice(-8_000);
    error.nextAction ||= `Inspect ${startupLog}, stop any stuck Manager process, then retry.`;
    error.details = {
      ...(error.details && typeof error.details === 'object' ? error.details : {}),
      startupLog,
      ...(logTail ? { logTail } : {})
    };
    throw error;
  }
}

async function waitForManagerStop(config, timeoutMs, managerPid, diagnose = false) {
  const { isProcessAlive } = await import('./lib/process-tree.mjs');
  const deadline = Date.now() + timeoutMs;
  let lastObservation = null;
  while (Date.now() < deadline) {
    if (managerPid && !isProcessAlive(managerPid)) return true;
    try {
      const { state, pid } = await (diagnose ? health : rawHealth)(config, 500);
      lastObservation = { state, pid };
    } catch (error) {
      if (!diagnose && error.code !== 'MANAGER_UNREACHABLE') throw error;
      if (error.code === 'MANAGER_UNREACHABLE' && !managerPid) return true;
      lastObservation = { error: error.code };
    }
    await new Promise(resolve => setTimeout(resolve, lastObservation.error === 'MANAGER_UNREACHABLE' ? 50 : 200));
  }
  if (!diagnose) return false;
  const error = cliError('MANAGER_STOP_TIMEOUT', 'Manager did not stop in time');
  error.details = { pid: managerPid, processAlive: managerPid ? isProcessAlive(managerPid) : null, lastObservation };
  throw error;
}

async function recoverChangedManager(config, mismatch, startManager, { force = false } = {}) {
  const { managerRecoveryProof } = await import('./lib/manager-state.mjs');
  const current = mismatch.manager;
  if (!current?.capabilities?.includes('manager.state-recovery') ||
      current.stateChanged !== true || typeof current.recoveryNonce !== 'string') throw mismatch;
  const { token } = await readManagerCredentials(config);
  const proof = managerRecoveryProof(token, current.stateId, current.recoveryNonce, { force });
  if (!proof) throw mismatch;
  try {
    await requestJson(config, '/v1/manager/recover', {
      method: 'POST',
      body: { force, proof },
      timeoutMs: force ? 90_000 : 30_000
    });
  } catch (error) {
    if (error.code === 'RECOVERY_PROOF_REQUIRED' || error.code === 'MANAGER_STATE_CURRENT') {
      // Another local client may already have recovered it, or a brief config
      // rewrite may have completed. Recheck identity without sending a token.
      const settled = await health(config).catch(() => null);
      if (settled?.apiVersion === API_VERSION) return settled;
      mismatch.nextAction = 'Another state directory owns this loopback port. Use its matching --state-dir/--port or stop that Manager explicitly.';
      throw mismatch;
    }
    if (error.code === 'MANAGER_BUSY') {
      error.nextAction = 'The stale Manager still has active work or an open Profile. Run taskmaster manager recover to contain that work explicitly, then reload the current state.';
    }
    throw error;
  }
  if (!(await waitForManagerStop(config, 20_000, current.pid))) {
    throw cliError(
      'MANAGER_RECOVERY_TIMEOUT',
      'The stale Manager accepted recovery but did not stop in time',
      'Close the stale Manager process, then run taskmaster manager start again.'
    );
  }
  return startManager(config);
}

async function sameRuntime(current) {
  if (current.version !== VERSION) return false;
  if (!current.runtimeLocation) return true;
  const { matchesRuntime } = await import('./lib/runtime-identity.mjs');
  return matchesRuntime(current);
}

export async function ensureManager(config, { startManager = startBackgroundManager, maintainVersion = false } = {}) {
  const remember = async manager => {
    await rememberSharedState(config, manager);
    return manager;
  };
  let current;
  try { current = await existingManager(config); }
  catch (error) {
    if (error.code !== 'MANAGER_STATE_MISMATCH') throw error;
    return remember(await recoverChangedManager(config, error, startManager));
  }
  if (current) {
    if (current.apiVersion !== API_VERSION) {
      throw cliError(
        'MANAGER_API_INCOMPATIBLE',
        `Running Manager API ${current.apiVersion} is incompatible with ${API_VERSION}`,
        'Finish or stop the existing work, stop the Manager with its compatible CLI, then run manager start.'
      );
    }
    if (!maintainVersion || await sameRuntime(current)) return remember(current);
    const token = await upgradePermit(config, current);
    await requestJson(config, '/v1/manager/stop', { method: 'POST', body: { onlyIfIdle: true }, token });
    if (!(await waitForManagerStop(config, 20_000, current.pid))) {
      throw cliError(
        'MANAGER_VERSION_MISMATCH',
        `Manager ${current.version || 'unknown'} did not stop for the CLI ${VERSION} upgrade`,
        'Stop the old Manager manually, then run the command again.'
      );
    }
  }
  await prepareStateForStart(config, { upgrade: maintainVersion });
  return remember(await startManager(config));
}

// Deployment can reject a busy or newer Manager before installing dependencies.
// No implicit startup; ensureManager repeats the check and stops only when idle.
export async function checkUpgradeReady(options, expected) {
  const config = await settings(options);
  const current = await health(config);
  if (typeof current.stateId !== 'string' || !current.stateId || typeof current.stateDirectoryId !== 'string' ||
      !current.stateDirectoryId || current.pid !== expected.pid || current.stateId !== expected.stateId ||
      current.stateDirectoryId !== expected.stateDirectoryId || current.version !== expected.version) {
    throw cliError('MANAGER_OWNER_UNVERIFIED', 'Manager changed during deployment preflight');
  }
  await upgradePermit(config, current);
}

async function upgradePermit(config, current) {
  const runningVersion = String(current.version || '').split('.').map(Number);
  const installedVersion = VERSION.split('.').map(Number);
  if (runningVersion.length !== 3 || !runningVersion.every(Number.isSafeInteger)) {
    throw cliError('MANAGER_VERSION_UNVERIFIED', 'Manager version cannot be compared safely for an explicit upgrade');
  }
  if (runningVersion.some((part, index) => part !== installedVersion[index])) {
    const index = runningVersion.findIndex((part, offset) => part !== installedVersion[offset]);
    if (runningVersion[index] > installedVersion[index]) {
      throw cliError('MANAGER_DOWNGRADE_REFUSED', 'An older Agent CLI cannot downgrade the shared Manager');
    }
  }
  if (!current.capabilities?.includes('manager.idle-stop')) {
    throw cliError(
      'MANAGER_CAPABILITY_UNAVAILABLE',
      `Manager ${current.version || 'unknown'} cannot guard an idle version replacement`,
      'Keep using the compatible running Manager. To update, finish the existing work, close its Profiles, explicitly run taskmaster manager stop, then taskmaster manager start.'
    );
  }

  const token = await readToken(config);
  const status = await requestJson(config, '/v1/status', { token });
  const activeTasks = Number(status.tasks?.running || 0) + Number(status.tasks?.queued || 0);
  if (activeTasks > 0) {
    throw cliError(
      'MANAGER_VERSION_MISMATCH',
      `Manager ${current.version || 'unknown'} has ${activeTasks} active task(s) and cannot be replaced by CLI ${VERSION}`,
      'Let the active tasks finish or stop them, then run taskmaster manager start --upgrade.'
    );
  }
  const { profiles } = await requestJson(config, '/v1/profiles', { token });
  if (!Array.isArray(profiles)) {
    throw cliError('INVALID_MANAGER_RESPONSE', 'Manager did not return its Profiles for version maintenance');
  }
  const occupiedProfiles = profiles.filter((profile) => profile.lease || ['opening', 'open', 'closing'].includes(profile.state));
  if (occupiedProfiles.length) {
    throw cliError(
      'MANAGER_VERSION_MISMATCH',
      `Manager ${current.version || 'unknown'} has ${occupiedProfiles.length} occupied Profile(s) and cannot be replaced by CLI ${VERSION}`,
      'Close the occupied Profiles, then run taskmaster manager start --upgrade. Existing task and Profile controls remain available.'
    );
  }
  return token;
}

export async function apiContext(options) {
  const config = await settings(options);
  const manager = await ensureManager(config);
  return { config, token: verifiedTokens.get(manager) ?? await readToken(config), manager };
}

export async function serveCommand(config, json, { onReady = async () => {} } = {}) {
  const { startManager } = await import('./manager.mjs');
  const { writeStateEndpoint, rememberDefaultStateLocation } = await import('./lib/state-directory.mjs');
  const manager = await startManager({
    host: config.host, port: config.port, dataDir: config.stateDir,
    identityDir: config.stateDirAliases[0] || config.identityDir,
    scope: config.shared ? 'shared' : 'project', stateDirAliases: config.stateDirAliases
  });
  try {
    await writeStateEndpoint(manager.stateLocation.stateDirEffective, {
      pid: process.pid, version: VERSION, baseUrl: manager.baseUrl
    });
    if (config.projectEnvironment) {
      await rememberDefaultStateLocation({
        stateDir: manager.stateLocation.stateDirEffective,
        identityDir: manager.stateLocation.stateDirLogical,
        port: manager.address.port
      }, config.projectEnvironment);
    }
    await onReady();
  } catch (error) {
    await manager.stop();
    throw error;
  }
  emit({ ok: true, event: 'manager-ready', version: VERSION, pid: process.pid, baseUrl: manager.baseUrl }, json);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await manager.stop();
    } catch {
      // Keep the foreground Manager alive so a later stop can retry cleanup.
      stopping = false;
    }
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  while (!manager.stopped) await new Promise((resolve) => setTimeout(resolve, 200));
  // Retain the last endpoint for diagnostics. Discovery checks its live PID;
  // deleting it after releasing the lifetime lock could erase a successor's endpoint.
}

export async function managerCommand(action, options, json) {
  const config = await settings(options);
  if (action === 'foreground') {
    const reuse = manager => emit({ ok: true, manager, reused: true }, json);
    const current = await existingManager(config);
    if (current) return reuse(current);
    await prepareStateForStart(config);
    return bootstrapManager(config, onReady => serveCommand(config, json, { onReady }), reuse);
  }
  if (action === 'start' || action === 'status') {
    const manager = action === 'start' ? await ensureManager(config, { maintainVersion: options.upgrade === true }) : await health(config);
    return emit({ ok: true, manager }, json);
  }
  if (action === 'recover') {
    let current;
    try { current = await health(config); } catch (error) {
      if (error.code !== 'MANAGER_STATE_MISMATCH') throw error;
      current = error.manager;
    }
    if (current.apiVersion !== API_VERSION) {
      throw cliError('MANAGER_API_INCOMPATIBLE', `Manager API ${current.apiVersion} is incompatible with ${API_VERSION}`);
    }
    const credentials = typeof current.stateId === 'string' ? await readManagerCredentials(config) : null;
    if (current.stateChanged !== true) {
      if (typeof current.stateId === 'string') {
        if (credentials.stateId !== current.stateId) throw managerStateMismatch(current, config, credentials);
      } else {
        // Older Managers cannot advertise or recover credential drift. Verify
        // their protected API before claiming that no recovery is needed.
        try {
          await requestJson(config, '/v1/status', { token: await readToken(config) });
        } catch (error) {
          if (error.code !== 'AUTH_REQUIRED') throw error;
          throw cliError(
            'LEGACY_MANAGER_RESTART_REQUIRED',
            'The older Manager has stale local credentials and cannot recover them while running',
            'Close the old Task Master Manager and its task windows, or restart the computer, then rerun the installer and taskmaster manager start. Keep the existing state directory.'
          );
        }
      }
      emit({ ok: true, manager: current, recovered: false }, json);
      return;
    }
    const recovered = await recoverChangedManager(
      config,
      managerStateMismatch(current, config, credentials),
      startBackgroundManager,
      { force: true }
    );
    emit({ ok: true, manager: recovered, recovered: true }, json);
    return;
  }
  if (action === 'stop') {
    const current = await existingManager(config);
    if (current) {
      const token = verifiedTokens.get(current) ?? await readToken(config);
      await requestJson(config, '/v1/manager/stop', {
        method: 'POST', body: options['if-idle'] === true ? { onlyIfIdle: true } : {}, token
      });
      await waitForManagerStop(config, 20000, Number.isSafeInteger(current.pid) && current.pid > 0 ? current.pid : null, true);
    }
    return emit({ ok: true, state: 'stopped' }, json);
  }
  throw cliError('UNKNOWN_COMMAND', `Unknown manager command: ${action}`);
}
