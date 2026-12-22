import { MAX_EVENTS, taskEvents, eventPage } from './task-events.mjs';
import { createTaskScheduler } from './task-scheduler.mjs';
import { defaultWorkerFactory, send, waitFor, leaseIdentity, workerLifecycle, settleWorker } from './worker-channel.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskServiceError, isTerminalTask, publicProfile, publicTask } from '../contracts.mjs';
import { JsonStore } from '../lib/json-store.mjs';
import { isProcessAlive, probeChromeProfileUsage, terminateProcessTree } from '../lib/process-tree.mjs';
import { cleanManagedPath } from '../lib/space-cleanup.mjs';
import { redactSensitiveText, redactSensitiveValue } from '../lib/redaction.mjs';
import { createProfileRuntime } from './profile-runtime.mjs';
import { bitWindowInactive, normalizeBitBrowserEndpoint } from './bitbrowser-agent.mjs';
import { selectMode } from '../lib/operations-contracts.mjs';

export { TaskServiceError };

const TASK_WORKER = fileURLToPath(new URL('./task-worker.mjs', import.meta.url));
const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TASK_ID = /^task_[a-f0-9]{32}$/u;
const MAX_MODULE_BYTES = 16 * 1024 * 1024;
const LEASE_TTL_MS = 45_000;
const HEARTBEAT_TIMEOUT_MS = 35_000;
const BITBROWSER_STARTUP_TIMEOUT_MS = 120_000;
const CLEANUP_PERSIST_BATCH = 64;

function bitBindingProof(profile, connection) {
  const { ownerId, pid, generation, nonce } = profile.lease;
  return createHash('sha256').update(JSON.stringify([
    normalizeBitBrowserEndpoint(connection.endpoint), profile.bitProfileId, ownerId, pid, generation, nonce
  ])).digest('hex');
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

function clone(value) {
  return structuredClone(value);
}


function normalizeLabel(value, modulePath) {
  const fallback = path.basename(modulePath, path.extname(modulePath));
  const label = String(value ?? fallback).trim();
  if (!label || label.length > 160 || /[\u0000-\u001f\u007f]/u.test(label)) {
    throw new TaskServiceError('INVALID_TASK_LABEL', 'Task label must contain 1-160 visible characters');
  }
  return label;
}

function normalizeError(error, fallbackCode = 'TASK_FAILED') {
  const normalized = {
    code: String(error?.code || fallbackCode).replace(/[^A-Z0-9_]/giu, '_').slice(0, 100),
    message: redactSensitiveText(error?.message || 'Task failed').slice(0, 4_000),
    ...(error?.details === undefined ? {} : {
      details: boundedErrorValue(error.details)
    }),
    ...(error?.nextAction === undefined ? {} : {
      nextAction: redactSensitiveText(String(error.nextAction)).slice(0, 2_000)
    }),
    ...(error?.cause ? {
      cause: {
        code: String(error.cause.code || 'ERROR').replace(/[^A-Z0-9_]/giu, '_').slice(0, 100),
        message: redactSensitiveText(error.cause.message || 'Underlying operation failed').slice(0, 2_000)
      }
    } : {})
  };
  return normalized;
}

function boundedErrorValue(value) {
  const redacted = redactSensitiveValue(value, { maxDepth: 8, maxItems: 200 });
  try {
    if (Buffer.byteLength(JSON.stringify(redacted)) <= 64 * 1024) return redacted;
  } catch {
    // Fall through to a bounded diagnostic below.
  }
  return { warning: 'Error details exceeded 64 KiB and were omitted.' };
}

function jsonClone(value, field = 'value') {
  try {
    return JSON.parse(JSON.stringify(value ?? {}));
  } catch {
    throw new TaskServiceError('INVALID_JSON_VALUE', `${field} must be JSON serializable`);
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function taskRootPath(root, taskId) {
  if (!TASK_ID.test(taskId)) throw new TaskServiceError('TASK_NOT_FOUND', 'Task was not found', 404);
  const candidate = path.resolve(root, taskId);
  const relative = path.relative(path.resolve(root), candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new TaskServiceError('TASK_PATH_INVALID', 'Task path is invalid', 500);
  }
  return candidate;
}

export function createTaskService({
  stateDir,
  profileStore,
  workerFactory = defaultWorkerFactory,
  profileWorkerFactory = defaultWorkerFactory,
  terminateTree = terminateProcessTree,
  processAlive = isProcessAlive,
  profileUsageProbe = probeChromeProfileUsage,
  now = Date.now,
  maxConcurrentTasks = 8,
  heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
  leaseTtlMs = LEASE_TTL_MS,
  reaperIntervalMs = 5_000,
  stopWaitMs = 12_000,
  terminationWaitMs = 3_000,
  resumeWaitMs = 5_000,
  progressFlushMs = 1_000,
  verificationNotifier = null,
  runtimeMetrics,
  getBitBrowserConnection = () => ({ endpoint: process.env.ERIC_TASK_MASTER_BITBROWSER_URL, apiKey: process.env.ERIC_TASK_MASTER_BITBROWSER_KEY })
} = {}) {
  if (!stateDir || !profileStore) throw new TypeError('stateDir and profileStore are required');
  if (!Number.isInteger(maxConcurrentTasks) || maxConcurrentTasks < 1 || maxConcurrentTasks > 64) {
    throw new TypeError('maxConcurrentTasks must be an integer from 1 to 64');
  }
  if (!Number.isInteger(reaperIntervalMs) || reaperIntervalMs < 10) {
    throw new TypeError('reaperIntervalMs must be an integer of at least 10');
  }
  if (!Number.isInteger(stopWaitMs) || stopWaitMs < 10 || !Number.isInteger(terminationWaitMs) || terminationWaitMs < 10) {
    throw new TypeError('stopWaitMs and terminationWaitMs must be integers of at least 10');
  }

  const root = path.resolve(stateDir);
  const store = new JsonStore(path.join(root, 'tasks.json'), { version: 1, tasks: [], tombstones: [] });
  const tasks = new Map();
  // Only bound the diagnostic tail of sessions created here. Restored tasks
  // retain their original history, including during restart recovery.
  const liveTasks = new WeakSet();
  const children = new Map();
  const tombstones = new Map();
  const tombstoneCleanup = new Map();
  const cleaningTasks = new Set();
  let cleanupPromise = null;
  let cleanupStatus = null;
  let mutationTail = Promise.resolve();
  let closing = false;
  let abandoningState = false;
  let stateFailure = null;
  let stateLoaded = false;
  const activeOperations = new Set();
  let closePromise = null;
  let reaper = null;
  let bitStartup = null;
  let operationDurableHandler = null;
  let operationSignalHandler = null;
  function signalOperation(taskId, signal) {
    const handler = operationSignalHandler;
    if (handler && !abandoningState) background(Promise.resolve().then(() => handler(taskId, signal)));
  }
  let bitRecoveryHandler = null;
  let checkingBitLeases = false;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });

  function fenceState(error = new TaskServiceError('MANAGER_STATE_CHANGED', 'Manager state changed; recover the Manager before continuing', 409)) {
    stateFailure ||= error;
    scheduler.cancel(stateFailure);
    store.fence();
    rawProfileStore.fence?.();
    closing = true;
    abandoningState = true;
    clearInterval(reaper);
    history.close();
    for (const entry of children.values()) {
      clearInterval(entry.watchdog);
      entry.delivery?.resolve(false);
    }
    verificationNotifier?.close();
    profileRuntime?.beginStateRecovery?.();
    return stateFailure;
  }

  function observeFailure(error) {
    if (['STATE_STORE_EXTERNALLY_MODIFIED', 'MANAGER_STATE_CHANGED'].includes(error?.code)) fenceState(error);
    return error;
  }

  const rawProfileStore = profileStore;
  async function checkState() {
    if (stateFailure) throw stateFailure;
    if (!stateLoaded) return;
    try {
      await Promise.all([store.assertUnchanged(), rawProfileStore.assertUnchanged?.()]);
      if (stateFailure) throw stateFailure;
    } catch (error) {
      throw observeFailure(error);
    }
  }

  // A tasks.json replacement must fence Profile writes too, and vice versa.
  // Check at each store boundary, including renewals outside mutationTail.
  profileStore = new Proxy(rawProfileStore, {
    get(target, property) {
      const value = target[property];
      if (typeof value !== 'function') return value;
      return async (...args) => {
        await checkState();
        try { return await track(() => {
          if (stateFailure) throw stateFailure;
          return value.apply(target, args);
        }); }
        catch (error) { throw observeFailure(error); }
      };
    }
  });

  function track(operation) {
    let result;
    try { result = Promise.resolve(operation()); }
    catch (error) { result = Promise.reject(error); }
    activeOperations.add(result);
    result.then(() => activeOperations.delete(result), () => activeOperations.delete(result));
    return result;
  }

  function background(promise) {
    void promise.catch(observeFailure);
  }

  const serialize = (operation, { allowFenced = false } = {}) => {
    const queued = performance.now();
    const guarded = async () => {
      runtimeMetrics?.record('taskQueue', performance.now() - queued);
      if (!allowFenced) await checkState();
      try { return await operation(); }
      catch (error) { throw observeFailure(error); }
    };
    const result = mutationTail.then(guarded, guarded);
    mutationTail = result.catch(() => {});
    return result;
  };

  const persist = async () => {
    const start = performance.now();
    try {
      await checkState();
      await store.replace({
        version: 1,
        // A restarted Manager cannot resume a module; never store its input.
        tasks: Array.from(tasks.values(), task => task.input === null ? task : { ...task, input: null }),
        tombstones: [...tombstones.values()]
      }, { compact: true, returnValue: false });
    } catch (error) { throw observeFailure(error); }
    finally { runtimeMetrics?.record('snapshot', performance.now() - start); }
  };

  const history = taskEvents({ now, liveTasks, serialize, persist, progressFlushMs, background });
  const { append: appendEvent, finish } = history;

  function observeNotification(task) {
    try { verificationNotifier?.observeTask(task); } catch { /* Notifications never gate task state. */ }
  }

  const findTask = (id) => {
    const task = tasks.get(id);
    if (!task) throw new TaskServiceError('TASK_NOT_FOUND', `Task ${id} was not found`, 404);
    return task;
  };

  const scheduler = createTaskScheduler({
    children, profileStore, maxConcurrentTasks, serialize, ready, background,
    closing: () => closing, bitStarting: () => Boolean(bitStartup), fail: failQueuedTask,
    async launch(task, profile) {
      try { await launchTask(task, profile); }
      catch (error) {
        if (abandoningState) throw error;
        await failQueuedTask(task, normalizeError(error, 'TASK_START_FAILED'));
      }
    }
  });

  const profileRuntime = createProfileRuntime({
    profileStore,
    workerFactory: profileWorkerFactory,
    terminateTree,
    processAlive,
    leaseTtlMs,
    heartbeatTimeoutMs,
    onProfileAvailable: scheduler.request
  });

  async function initialize() {
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await store.init();
      const data = await store.read();
      stateLoaded = true;
      for (const record of Array.isArray(data.tombstones) ? data.tombstones : []) {
        if (!record || !TASK_ID.test(record.id || '') || typeof record.profileId !== 'string') continue;
        tombstones.set(record.id, {
          id: record.id,
          profileId: record.profileId,
          deletedAt: record.deletedAt || nowIso(now)
        });
      }
      for (const record of Array.isArray(data.tasks) ? data.tasks : []) {
        if (!record || !TASK_ID.test(record.id || '')) continue;
        if (tombstones.has(record.id)) continue;
        record.outputDir = path.join(taskRootPath(root, record.id), 'output');
        record.events = Array.isArray(record.events) ? record.events.slice(-MAX_EVENTS) : [];
        record.eventSequence = Number.isSafeInteger(record.eventSequence)
          ? record.eventSequence
          : record.events.at(-1)?.sequence ?? 0;
        if (!isTerminalTask(record)) {
          // A persisted numeric PID is not an owned process handle. It may
          // have been reused after a crash, so a new Manager must never kill
          // it. The Profile lease stays quarantined unless prior cleanup proof
          // exists in ProfileStore.
          finish(record, 'error', {
            code: 'MANAGER_RESTARTED',
            message: 'Manager restarted while this task was running; partial output was preserved.'
          });
          const profile = await profileStore.get(record.profileId).catch(() => null);
          if (profile?.bitProfileId || record.cleanup) {
            const ownLease = profile?.lease?.taskId === record.id ? profile.lease : null;
            if (ownLease) record.cleanup = ownLease.cleanupConfirmedAt ? { status: 'confirmed' } : unconfirmedCleanup();
            else if (record.startedAt || record.cleanup?.status === 'pending') record.cleanup = unconfirmedCleanup();
          }
          if (profile?.lease?.taskId === record.id) {
            await profileStore.markLeaseError(profile.id, profile.lease).catch(() => {});
          }
        }
        await disposeStagedModule(record);
        delete record.workerPid;
        delete record.lease;
        tasks.set(record.id, record);
      }
      await profileStore.recoverExpiredLeases();
      for (const profile of await profileStore.list()) {
        if (profile.temporary) await removeTemporaryProfile(profile.id);
      }
      await persist();
      for (const id of tombstones.keys()) background(track(() => cleanupTombstone(id)));
      reaper = setInterval(() => {
        for (const [taskId, entry] of children) {
          if (!entry.finalized && !processAlive(entry.child.pid)) {
            void finalizeTask(taskId, entry, entry.child.exitCode, entry.child.signalCode).catch(() => {});
          } else if (!entry.finalized && entry.stopRequested && !entry.pendingStops) {
            void containTaskWorker(taskId, entry, {
              code: 'TASK_TERMINATION_RETRY',
              message: 'Retrying termination of the owned task process tree.'
            }).catch(() => {});
          }
        }
        background(profileStore.recoverExpiredLeases().then((recovered) => {
          if (recovered.length) background(serialize(async () => {
            for (const id of recovered) await removeTemporaryProfile(id);
          }));
          if (recovered.length || scheduler.queued) scheduler.request();
          if (!closing && bitRecoveryHandler && !checkingBitLeases) background(track(recheckBitLeases));
          for (const id of tombstones.keys()) background(track(() => cleanupTombstone(id)));
        }));
      }, reaperIntervalMs);
      reaper.unref?.();
      readyResolve();
    } catch (error) {
      readyReject(error);
    }
  }
  void initialize();

  async function recheckBitLeases() {
    if (![...tasks.values()].some(t => t.bitReadyProof && t.state === 'error' && t.cleanup?.status === 'unconfirmed')) return;
    checkingBitLeases = true;
    try {
      for (const profile of await profileStore.list()) {
        if (closing) return;
        const { bitProfileId, lease } = profile;
        if (!bitProfileId || profile.state !== 'error' || !lease || lease.identityUntrusted ||
            !(Date.parse(lease.expiresAt) <= now()) || children.has(lease.taskId) || processAlive(lease.pid)) continue;
        const task = tasks.get(lease.taskId);
        if (task?.builtin !== 'fast-operations' || !task.operationId || !task.bitReadyProof ||
            task.profileId !== profile.id || task.state !== 'error' || task.cleanup?.status !== 'unconfirmed') continue;
        const connection = await getBitBrowserConnection();
        if (task.bitReadyProof !== bitBindingProof(profile, connection)) continue;
        if (!await bitRecoveryHandler(task.operationId, task.id, profile.id, { probe: true })) continue;
        // Keep network waits off the scheduler lock. Never open or close a
        // window here. Missing or ambiguous evidence leaves the lease fenced.
        if (!await bitWindowInactive({ ...connection, profileId: bitProfileId })) continue;
        if (closing || tasks.get(task.id) !== task || processAlive(lease.pid) ||
            task.bitReadyProof !== bitBindingProof(profile, await getBitBrowserConnection())) continue;
        if (!await bitRecoveryHandler(task.operationId, task.id, profile.id)) continue;
        await serialize(async () => {
          if (closing || tasks.get(task.id) !== task || children.has(task.id) ||
              task.bitReadyProof !== bitBindingProof(profile, await getBitBrowserConnection()) ||
              !await profileStore.releaseInactiveBitLease(profile)) return;
          task.cleanup = { status: 'confirmed', method: 'bitbrowser-inactive' };
          if (task.error?.code === 'TASK_CLEANUP_UNCONFIRMED') {
            task.error = { code: 'TASK_WORKER_EXITED', message: 'Worker exited. BitBrowser closure was verified later; no work was replayed.' };
          }
          appendEvent(task, 'task.cleanup-recovered', task.cleanup);
          await persist();
          scheduler.request();
        });
      }
    } finally { checkingBitLeases = false; }
  }

  async function readModule(sourcePath) {
    const resolved = path.resolve(sourcePath);
    if (path.extname(resolved).toLowerCase() !== '.mjs') {
      throw new TaskServiceError('TASK_MODULE_INVALID', 'Task module must use the .mjs extension');
    }
    const stats = await lstat(resolved).catch(() => null);
    if (!stats?.isFile() || stats.isSymbolicLink() || stats.size < 1 || stats.size > MAX_MODULE_BYTES) {
      throw new TaskServiceError('TASK_MODULE_INVALID', `Expected a regular .mjs file of 1-${MAX_MODULE_BYTES} bytes`);
    }
    const bytes = await readFile(resolved);
    if (!bytes.length || bytes.length > MAX_MODULE_BYTES) {
      throw new TaskServiceError('INVALID_MODULE', 'Task module size changed during admission', 400);
    }
    return { bytes, moduleName: path.basename(resolved), moduleSha256: createHash('sha256').update(bytes).digest('hex') };
  }

  async function stageModule(source, taskRoot) {
    const destination = path.join(taskRoot, 'task.mjs');
    await checkState();
    await writeFile(destination, source.bytes, { mode: 0o600, flag: 'wx' });

    // Make the bundled Playwright package resolvable for a copied one-file
    // task. Scripts do not need this link when they use runtime.playwright.
    const bundledModules = path.join(PROJECT_ROOT, 'node_modules');
    const taskModules = path.join(taskRoot, 'node_modules');
    if (!existsSync(path.join(bundledModules, 'playwright'))) {
      throw new TaskServiceError(
        'PLAYWRIGHT_RUNTIME_UNAVAILABLE',
        'The bundled Playwright runtime is not installed',
        500
      );
    }
    try {
      await checkState();
      await symlink(
        bundledModules,
        taskModules,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch (error) {
      throw new TaskServiceError(
        'TASK_MODULE_STAGE_FAILED',
        `Could not expose Playwright to the disposable task: ${error.message}`,
        500
      );
    }
    return { modulePath: destination, moduleName: source.moduleName, moduleSha256: source.moduleSha256 };
  }

  async function removeModuleLink(modulePath) {
    await checkState();
    if (!modulePath) return;
    const taskModules = path.join(path.dirname(modulePath), 'node_modules');
    const stats = await lstat(taskModules).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!stats) return;
    if (!stats.isSymbolicLink()) {
      throw new TaskServiceError(
        'TASK_MODULE_LINK_INVALID',
        'Disposable task node_modules is not a managed link',
        500
      );
    }
    await checkState();
    await unlink(taskModules);
  }

  async function disposeStagedModule(task) {
    if (!task) return;
    if (task.modulePath) {
      await checkState();
      const expected = path.join(taskRootPath(root, task.id), 'task.mjs');
      const modulePath = path.resolve(task.modulePath);
      if (modulePath === expected) {
        await rm(modulePath, { force: true }).catch(() => {});
        await removeModuleLink(modulePath).catch(() => {});
      }
    }
    task.modulePath = null;
    task.input = null;
  }

  async function cleanupTombstone(id) {
    await checkState();
    if (!tombstones.has(id) || children.has(id)) return false;
    if (tombstoneCleanup.has(id)) return tombstoneCleanup.get(id);
    const attempt = (async () => {
      const record = tombstones.get(id);
      if (!record || children.has(id)) return false;
      const profile = await profileStore.get(record.profileId).catch(() => null);
      if (profile?.lease?.taskId === id) return false;

      const taskRoot = taskRootPath(root, id);
      const modulePath = path.join(taskRoot, 'task.mjs');
      await checkState();
      await removeModuleLink(modulePath);
      await checkState();
      await rm(modulePath, { force: true });
      await checkState();
      await rm(taskRoot, { recursive: true, force: true });
      return serialize(async () => {
        if (children.has(id)) return false;
        const current = tombstones.get(id);
        if (!current) return true;
        const currentProfile = await profileStore.get(current.profileId).catch(() => null);
        if (currentProfile?.lease?.taskId === id) return false;
        tombstones.delete(id);
        await persist();
        return true;
      });
    })();
    tombstoneCleanup.set(id, attempt);
    try {
      return await attempt;
    } finally {
      if (tombstoneCleanup.get(id) === attempt) tombstoneCleanup.delete(id);
    }
  }

  function releaseBitStartup(entry) {
    if (bitStartup !== entry) return false;
    bitStartup = null;
    return true;
  }

  const lifecycle = workerLifecycle({
    terminateTree, processAlive, profileUsageProbe, fenced: () => abandoningState,
    write: (method, ...args) => profileStore[method](...args)
  });
  const browserCleanupProven = (entry) => entry.browserClosed === true || (!entry.externalBrowser && entry.treeTerminated === true);
  function unconfirmedCleanup() { return { status: 'unconfirmed', code: 'TASK_CLEANUP_UNCONFIRMED' }; }
  function taskView(task) {
    const cleanup = task.cleanup?.status === 'pending' ? null : task.cleanup;
    const view = publicTask(task);
    const entry = children.get(task.id);
    if (task.state === 'running' && liveTasks.has(task) && entry?.lastSlot) {
      view.progress = { ...view.progress, message: entry.commandSlot ? 'Waiting for command' : 'Executing command' };
    }
    return { ...view, ...(cleanup ? { cleanup: { ...cleanup } } : {}) };
  }

  function terminateOwnedTask(entry, { recordCleanup = true } = {}) {
    return lifecycle.terminate(entry, recordCleanup ? () => lifecycle.confirm(entry).catch(observeFailure) : null);
  }

  async function removeTemporaryProfile(id) {
    if (abandoningState) return;
    try {
      const profile = await profileStore.get(id);
      if (profile.id === id && profile.temporary && profile.state === 'idle' && !profile.lease) {
        await checkState();
        await profileStore.remove(id);
      }
    } catch { /* Keep unproven cleanup fenced; restart can retry safely. */ }
  }

  async function failQueuedTask(task, error) {
    finish(task, 'error', error);
    if (task.temporaryProfile) await removeTemporaryProfile(task.profileId);
    await disposeStagedModule(task);
    await persist();
  }

  async function launchTask(task, profile) {
    await checkState();
    const connection = profile.bitProfileId && task.builtin === 'fast-operations' ? await getBitBrowserConnection() : null;
    if (closing) return;
    const child = workerFactory(TASK_WORKER, 'task');
    if (!child || !Number.isSafeInteger(child.pid) || child.pid <= 0) {
      throw new TaskServiceError('TASK_WORKER_START_FAILED', 'Task worker could not start', 500);
    }
    const ownerId = `task:${task.id}`;
    const nonce = randomUUID();
    let resolveExit;
    let resolveCleanup;
    const entry = {
      child,
      userDataDir: profile.userDataDir,
      temporaryProfile: task.temporaryProfile === true,
      externalBrowser: Boolean(profile.bitProfileId),
      profileId: profile.id,
      ownerId,
      nonce,
      generation: null,
      lastHeartbeatAt: Date.now(),
      stopRequested: false,
      pendingStops: 0,
      terminalState: null,
      browserClosed: null,
      treeTerminated: false,
      cleanupTail: Promise.resolve(),
      terminationPromise: null,
      containmentPromise: null,
      finalized: false,
      finalizePromise: null,
      renewTail: Promise.resolve(),
      exitPromise: new Promise((resolve) => { resolveExit = resolve; }),
      cleanupPromise: new Promise((resolve) => { resolveCleanup = resolve; }),
      resolveCleanup
    };
    children.set(task.id, entry);
    if (entry.externalBrowser) bitStartup = entry;

    // Task code is unrestricted and may accidentally print cookies or tokens.
    // Drain process output to prevent pipe backpressure, but never persist its
    // body. Diagnostics must use structured progress/emit/error or artifacts.
    child.stdout?.resume();
    child.stderr?.resume();
    child.on('message', (message) => void handleWorkerMessage(task.id, entry, message).catch((error) => {
      observeFailure(error);
      if (abandoningState) return;
      void containTaskWorker(task.id, entry, {
        code: 'TASK_STATE_UPDATE_FAILED', message: 'Task state could not be recorded; stopping this worker.'
      }).catch(() => {});
    }));
    child.once('error', (error) => {
      void recordWorkerEvent(task.id, 'worker.error', normalizeError(error, 'TASK_WORKER_ERROR')).catch(() => {});
    });
    child.once('exit', (code, signal) => {
      resolveExit(true);
      entry.exited = true;
      entry.delivery?.resolve(false);
      if (liveTasks.has(task)) signalOperation(task.id, 'ended');
      const resume = entry.resume;
      if (resume) {
        resume.ack.resolve({ accepted: false, reason: 'TASK_WORKER_EXITED' });
        if (!resume.observed) resume.resumed.resolve(false);
      }
      entry.control?.resolve({ accepted: false, error: { code: 'TASK_WORKER_EXITED' } });
      if (!abandoningState) void finalizeTask(task.id, entry, code, signal).catch(() => {});
    });

    try {
      const leased = await profileStore.acquireLease(profile.id, {
        ownerId,
        kind: 'task',
        taskId: task.id,
        pid: child.pid,
        nonce,
        ttlMs: leaseTtlMs
      });
      entry.generation = leased.lease.generation;
      if (connection?.endpoint) entry.bitBindingProof = bitBindingProof(leased, connection);
      await checkState();
      if (closing) throw stateFailure || new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
      task.state = 'running';
      task.progress = { ...task.progress, message: task.builtin ? 'Opening browser' : 'Running' };
      task.startedAt ||= nowIso(now);
      task.heartbeatAt = nowIso(now);
      task.workerPid = child.pid;
      task.error = null;
      if (entry.externalBrowser) task.cleanup = { status: 'pending' };
      appendEvent(task, 'task.started', { pid: child.pid });
      await persist();
      await checkState();
      const accepted = await send(child, {
        type: 'start',
        config: {
          taskId: task.id,
          profile: leased,
          modulePath: task.modulePath,
          builtin: task.builtin,
          ...(task.showWindow === true && { showWindow: true }),
          input: clone(task.input),
          outputDir: task.outputDir,
          outputBudget: task.outputBudget,
          timeoutMs: task.timeoutMs,
          ...(connection ? { bitBrowser: { baseUrl: connection.endpoint, apiKey: connection.apiKey } } : {})
        }
      });
      if (!accepted) throw new TaskServiceError('TASK_WORKER_START_FAILED', 'Task worker did not accept startup', 500);
      task.input = null;
      if (abandoningState) return;
      const startupDeadline = Date.now() + BITBROWSER_STARTUP_TIMEOUT_MS;
      entry.watchdog = setInterval(() => {
        if (entry.finalized) return;
        if (bitStartup === entry && !closing && !entry.stopRequested && Date.now() >= startupDeadline) {
          void containTaskWorker(task.id, entry, {
            code: 'BITBROWSER_STARTUP_TIMEOUT',
            message: 'BitBrowser did not finish starting in time; containing its Worker.'
          }).catch(() => {});
        } else if (Date.now() - entry.lastHeartbeatAt > heartbeatTimeoutMs) {
          void failUnresponsiveTask(task.id, entry).catch(() => {});
        }
      }, Math.min(5_000, Math.max(1_000, Math.floor(heartbeatTimeoutMs / 3))));
      entry.watchdog.unref?.();
    } catch (error) {
      if (abandoningState) throw error;
      entry.stopRequested = true;
      entry.terminalState = 'error';
      await send(child, { type: 'stop' });
      const terminated = await terminateOwnedTask(entry);
      if (!terminated) await lifecycle.quarantine(entry);
      throw error;
    }
  }

  async function recordWorkerEvent(taskId, type, data) {
    await serialize(async () => {
      const task = tasks.get(taskId);
      if (!task) return;
      appendEvent(task, type, data);
      await persist();
    });
  }

  async function handleWorkerMessage(taskId, entry, message) {
    if (children.get(taskId) !== entry || entry.finalized) return;
    if (message?.type === 'cleanup') {
      entry.browserClosed = message.browserClosed === true;
      entry.resolveCleanup(true);
      if (entry.browserClosed && !abandoningState) await lifecycle.confirm(entry).catch(() => false);
      if (typeof message.cleanupId === 'string') {
        await send(entry.child, { type: 'cleanup_ack', cleanupId: message.cleanupId });
      }
      if (!entry.browserClosed && !abandoningState) await containTaskWorker(taskId, entry, {
        code: 'TASK_BROWSER_CLOSE_FAILED',
        message: 'Browser cleanup failed; Manager is terminating the owned process tree.',
        details: message.details
      });
      return;
    }
    if (abandoningState) return;
    if (message?.type === 'operations-control-ack' || message?.type === 'resume_ack') {
      const pending = message.type === 'resume_ack' ? entry.resume?.ack : entry.control;
      if (pending && pending.requestId === message.requestId) pending.resolve(message);
      return;
    }
    if (message?.type === 'operations-durable') {
      try {
        if (!tasks.get(taskId)?.builtin || !operationDurableHandler) throw new TaskServiceError('OPERATIONS_UNAVAILABLE', 'Durable operations handler is unavailable', 409);
        const value = await operationDurableHandler(taskId, message.recordType, message.payload);
        if (message.recordType === 'authorize' || message.recordType === 'transport-forward' ||
            message.recordType === 'action' && message.payload?.status === 'initiated') {
          await checkState();
          if (closing || entry.stopRequested || entry.exited || entry.finalized || children.get(taskId) !== entry) {
            throw new TaskServiceError('TASK_STOPPED', 'Worker no longer owns this command', 409);
          }
        }
        if (message.recordType === 'event' && message.payload?.type === 'session.ready' && value?.type === 'session.ready') {
          entry.sessionReady = true;
        }
        // The Worker only needs confirmation of the result commit, not its own receipt.
        await send(entry.child, { type: 'operations-durable-ack', requestId: message.requestId, ok: true,
          ...(message.recordType !== 'command-result' && { value }) });
      } catch (error) {
        await send(entry.child, { type: 'operations-durable-ack', requestId: message.requestId, ok: false, error: normalizeError(error) });
      }
      return;
    }
    if (message?.type === 'operations-accepted') {
      const pending = entry.delivery;
      if (pending && pending.slot === message.slot && pending.commandId === message.commandId) pending.resolve(true);
      return;
    }
    if (message?.type === 'operations-ready') {
      // Readiness belongs to this Worker only, never to a restored task.
      // Only the first ready slot changes durable task state.
      const ready = await serialize(async () => {
        const task = tasks.get(taskId);
        if (!liveTasks.has(task) || children.get(taskId) !== entry || !entry.sessionReady ||
            closing || entry.stopRequested || entry.exited || entry.finalized || task.state !== 'running' ||
            !Number.isSafeInteger(message.slot) || message.slot !== (entry.lastSlot ?? 0) + 1 || entry.commandSlot) return false;
        if (!entry.lastSlot) {
          if (entry.externalBrowser) {
            if (bitStartup !== entry || !entry.bitBindingProof) return false;
            task.bitReadyProof = entry.bitBindingProof;
          }
          appendEvent(task, 'operations.ready');
          await persist();
        }
        entry.lastSlot = entry.commandSlot = message.slot;
        return true;
      });
      if (!ready || closing || entry.stopRequested || entry.finalized || children.get(taskId) !== entry) return;
      if (bitStartup === entry && processAlive(entry.child.pid) && releaseBitStartup(entry)) scheduler.request();
      // Never run operation-store work under the task mutation lock.
      signalOperation(taskId, 'ready');
      return;
    }
    if (message?.type === 'resumed' && entry.resume && !entry.stopRequested &&
        entry.resume.waitId === message.waitId) entry.resume.observed = true;
    await serialize(async () => {
      const task = tasks.get(taskId);
      if (!task || children.get(taskId) !== entry || entry.finalized) return;
      const timestamp = nowIso(now);
      if (message?.type === 'heartbeat') {
        entry.lastHeartbeatAt = Date.now();
        task.heartbeatAt = timestamp;
        entry.renewTail = entry.renewTail.then(async () => {
          if (abandoningState || entry.finalized || !entry.generation) return;
          const renewed = await profileStore.renewLease(entry.profileId, {
            ownerId: entry.ownerId,
            nonce: entry.nonce,
            generation: entry.generation,
            ttlMs: leaseTtlMs
          });
          if (!renewed) throw new Error('Profile lease was lost');
        }).catch((error) => {
          observeFailure(error);
          if (!abandoningState) background(failUnresponsiveTask(taskId, entry));
        });
        // Liveness is cheap in-memory state; lease renewal persists separately.
        return;
      } else if (message?.type === 'progress') {
        return history.progress(task, message.progress);
      } else if (message?.type === 'waiting') {
        if (entry.stopRequested) return;
        task.state = 'waiting';
        task.waiting = redactSensitiveValue(jsonClone(message.waiting, 'waiting'));
        appendEvent(task, 'task.waiting', task.waiting);
      } else if (message?.type === 'resumed') {
        if (entry.stopRequested || task.state !== 'waiting' || task.waiting?.id !== message.waitId) return;
        task.state = 'running';
        task.waiting = null;
        appendEvent(task, 'task.resumed', { waitId: message.waitId ?? null });
      } else if (message?.type === 'event') {
        history.report(task, message.event);
      } else if (message?.type === 'result') {
        task.result = redactSensitiveValue(message.result);
        appendEvent(task, 'task.result', task.result);
      } else if (message?.type === 'error') {
        entry.terminalState = message.state === 'stopped' ? 'stopped' : 'error';
        task.error = normalizeError(message.error, entry.terminalState === 'stopped' ? 'TASK_STOPPED' : 'TASK_FAILED');
        if (message.error?.screenshot) task.failureScreenshot = message.error.screenshot;
        appendEvent(task, `task.${entry.terminalState}`, task.error);
      } else {
        // Worker state and cleanup belong to the entry until finalizeTask.
        // They do not change the public task snapshot on their own.
        if (message?.type === 'state' && ['finished', 'stopped', 'error'].includes(message.state)) {
          entry.terminalState = message.state;
        }
        return;
      }
      observeNotification(task);
      await persist();
      if (message?.type === 'resumed' && entry.resume?.waitId === message.waitId) {
        entry.resume?.resumed.resolve(true);
      }
    });
  }

  async function containTaskWorker(taskId, entry, {
    code = 'TASK_TERMINATION_REQUIRED',
    message = 'Manager is terminating the owned task process tree.',
    details
  } = {}) {
    if (abandoningState) return false;
    if (entry.finalized) return true;
    if (entry.containmentPromise) return entry.containmentPromise;
    const attempt = (async () => {
      const admitted = await serialize(async () => {
        // A renewal failure can arrive while finalization owns mutationTail.
        // Recheck here so a queued callback cannot revive a completed task.
        if (entry.finalized || children.get(taskId) !== entry) return false;
        if (code === 'TASK_TERMINATION_RETRY' && entry.pendingStops) return false;
        if (code === 'BITBROWSER_STARTUP_TIMEOUT' && bitStartup !== entry) return false;
        entry.stopRequested = true;
        entry.terminalState = 'error';
        const task = tasks.get(taskId);
        if (!task) return true; // Deleted task: still contain its live Worker.
        task.state = 'stopping';
        task.error = normalizeError({ code, message, ...(details ? { details } : {}) });
        observeNotification(task);
        appendEvent(task, 'task.stopping', task.error);
        await persist();
        return true;
      });
      if (!admitted) return entry.finalized === true;

      await send(entry.child, { type: 'stop' });
      const graceMs = code === 'BITBROWSER_STARTUP_TIMEOUT' ? stopWaitMs : 1_000;
      if (!(await waitFor(entry.exitPromise, graceMs)) && processAlive(entry.child.pid)) {
        const terminated = await terminateOwnedTask(entry);
        if (terminated) await waitFor(entry.exitPromise, 3_000);
      }

      if (processAlive(entry.child.pid)) {
        await lifecycle.quarantine(entry);
        await serialize(async () => {
          if (entry.finalized || children.get(taskId) !== entry) return;
          const task = tasks.get(taskId);
          if (!task) return;
          task.state = 'stopping';
          task.error = {
            code: 'TASK_PROCESS_STILL_ALIVE',
            message: 'Task process tree could not be terminated; Profile lease was retained.'
          };
          appendEvent(task, 'task.cleanup_failed', task.error);
          await persist();
        });
        return false;
      }

      if (!entry.finalized) {
        await finalizeTask(taskId, entry, entry.child.exitCode, entry.child.signalCode);
      }
      return entry.finalized === true && browserCleanupProven(entry);
    })();
    entry.containmentPromise = attempt;
    try {
      return await attempt;
    } finally {
      if (!entry.finalized && entry.containmentPromise === attempt) entry.containmentPromise = null;
    }
  }

  async function failUnresponsiveTask(taskId, entry) {
    if (entry.finalized) return;
    await containTaskWorker(taskId, entry, {
      code: 'TASK_HEARTBEAT_TIMEOUT',
      message: 'Task worker stopped responding; Manager is terminating it.'
    });
  }

  async function finalizeTask(taskId, entry, exitCode, exitSignal) {
    if (entry.finalizePromise) return entry.finalizePromise;
    const attempt = serialize(async () => {
      if (entry.finalized) return true;
      await settleWorker(entry);
      if (processAlive(entry.child.pid)) return false;

      const cleanupConfirmed = browserCleanupProven(entry);
      let released = !entry.generation;
      if (entry.generation && cleanupConfirmed && await lifecycle.confirm(entry).catch(() => false)) {
        released = await profileStore.releaseLease(
          entry.profileId,
          leaseIdentity(entry)
        ).catch(() => false);
      }
      if (entry.generation && !released) await lifecycle.quarantine(entry);
      if (entry.temporaryProfile && cleanupConfirmed && released) await removeTemporaryProfile(entry.profileId);

      entry.finalized = true;
      releaseBitStartup(entry);
      const task = tasks.get(taskId);
      if (!task) {
        children.delete(taskId);
        setImmediate(() => background(track(() => cleanupTombstone(taskId))));
        scheduler.request();
        return true;
      }
      children.delete(taskId);
      delete task.workerPid;
      verificationNotifier?.remove(taskId);
      if (entry.externalBrowser) task.cleanup = !entry.generation ? { status: 'not-required' }
        : cleanupConfirmed && released ? { status: 'confirmed' } : unconfirmedCleanup();
      if (!cleanupConfirmed || !released) {
        finish(task, 'error', {
          code: 'TASK_CLEANUP_UNCONFIRMED',
          message: 'Task process exited without confirmed browser cleanup; Profile lease was retained.'
        });
      } else if (entry.terminalState === 'finished') {
        finish(task, 'finished');
      } else if (entry.terminalState !== 'error' && (entry.stopRequested || entry.terminalState === 'stopped')) {
        finish(task, 'stopped', task.error || { code: 'TASK_STOPPED', message: 'Task stopped' });
      } else {
        finish(task, 'error', task.error || {
          code: 'TASK_WORKER_EXITED',
          message: `Task worker exited unexpectedly (${exitSignal || (exitCode ?? 'unknown')}).`
        });
      }
      // The disposable code snapshot is never an asset. Results and output
      // files remain readable until the task itself is deleted.
      await disposeStagedModule(task);
      await persist();
      scheduler.request();
      return true;
    });
    entry.finalizePromise = attempt;
    try {
      return await attempt;
    } finally {
      if (!entry.finalized && entry.finalizePromise === attempt) entry.finalizePromise = null;
    }
  }

  async function reserveInteractiveDefault(expectedId) {
    await ready;
    return serialize(async () => {
      if (closing) throw new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
      await profileStore.recoverExpiredLeases();
      let profile = await profileStore.getDefault();
      if (profile?.id !== expectedId || profile.state === 'error' ||
          profile.state === 'deleting' || scheduler.reason(profile.id) === 'delete') return null;
      if (profile.lease || scheduler.occupied(profile.id) || scheduler.reason(profile.id)) {
        if ((await profileStore.list()).filter(item => item.temporary).length >= maxConcurrentTasks) {
          throw new TaskServiceError('TEMPORARY_PROFILE_LIMIT', 'Too many temporary Profiles; close an existing browser session', 409);
        }
        await checkState();
        profile = await profileStore.create({ name: 'Temporary Chrome ' + randomUUID() }, { temporary: true });
      }
      scheduler.claim(profile.id, 'interactive-start');
      return { profile, release(taskId) {
        if (!taskId && profile.temporary) return serialize(async () => {
          await removeTemporaryProfile(profile.id);
          scheduler.release(profile.id);
        });
        scheduler.transfer(profile.id, taskId).catch(observeFailure);
      } };
    });
  }

  async function create(body = {}, { builtin = false, temporaryProfile = false } = {}) {
    await ready;
    if (closing) throw new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new TaskServiceError('INVALID_TASK', 'Task request must be an object');
    }
    const allowed = new Set(['modulePath', 'profileId', 'label', 'input', 'timeoutMs', 'outputBudget', 'requestKey', 'mode', 'skillMode', 'modeReason', 'showWindow']);
    if (body.showWindow !== undefined && (builtin || typeof body.showWindow !== 'boolean')) {
      throw new TaskServiceError('INVALID_WINDOW_PREFERENCE', 'showWindow must be a boolean for script tasks');
    }
    const unknown = Object.keys(body).filter((key) => !allowed.has(key));
    if (unknown.length) throw new TaskServiceError('INVALID_TASK', `Unsupported fields: ${unknown.join(', ')}`);
    if (builtin && (body.modulePath !== undefined || body.requestKey !== undefined)) {
      throw new TaskServiceError('INVALID_TASK', 'Built-in sessions do not stage script modules');
    }
    if (!builtin && (typeof body.modulePath !== 'string' || !body.modulePath)) {
      throw new TaskServiceError('TASK_MODULE_REQUIRED', 'modulePath is required');
    }
    if (body.requestKey !== undefined && (typeof body.requestKey !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(body.requestKey))) {
      throw new TaskServiceError('INVALID_REQUEST_KEY', 'requestKey must contain 1-160 letters, digits, dots, underscores, colons or hyphens');
    }
    if (body.timeoutMs !== undefined && body.timeoutMs !== null && (
      !Number.isSafeInteger(body.timeoutMs) || body.timeoutMs < 1_000 || body.timeoutMs > 30 * 24 * 60 * 60_000
    )) {
      throw new TaskServiceError('INVALID_TASK_TIMEOUT', 'timeoutMs must be 1000-2592000000 or null');
    }

    return serialize(async () => {
      if (closing) throw new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
      const label = normalizeLabel(body.label, builtin ? 'fast-session.mjs' : body.modulePath);
      const input = jsonClone(body.input ?? {}, 'input');
      const outputBudget = jsonClone(body.outputBudget ?? {}, 'outputBudget');
      const source = builtin ? null : await readModule(body.modulePath);
      let requestKeyHash;
      let requestFingerprint;
      if (body.requestKey !== undefined) {
        requestKeyHash = createHash('sha256').update(body.requestKey).digest('hex');
        requestFingerprint = createHash('sha256').update(canonicalJson(jsonClone({
          moduleSha256: source.moduleSha256, profileId: body.profileId ?? null, input,
          ...(body.showWindow === true && { showWindow: true }),
          label, timeoutMs: body.timeoutMs ?? null,
          outputBudget, mode: body.mode ?? null, skillMode: body.skillMode ?? null
        }))).digest('hex');
        const previous = [...tasks.values()].find((task) => task.requestKeyHash === requestKeyHash);
        if (previous) {
          if (previous.requestFingerprint !== requestFingerprint) {
            throw new TaskServiceError('TASK_REQUEST_CONFLICT', 'requestKey already belongs to a different task request', 409);
          }
          return publicTask(previous);
        }
      }
      await profileStore.recoverExpiredLeases();
      const profile = body.profileId
        ? await profileStore.get(body.profileId)
        : await profileStore.getDefault();
      if (builtin && body.input?.browserSelection?.profileId && profile?.id !== body.input.browserSelection.profileId) {
        throw new TaskServiceError('PROFILE_NOT_FOUND', 'The bound Profile no longer exists; names cannot replace it', 404);
      }
      if (!profile) {
        throw new TaskServiceError(
          'DEFAULT_PROFILE_REQUIRED',
          'Create a Chrome Profile and set it as default before running a task',
          409
        );
      }
      if (Boolean(profile.temporary) !== temporaryProfile) {
        throw new TaskServiceError('TEMPORARY_PROFILE_RESERVED', 'Temporary Profiles belong only to their original browser session', 409);
      }
      const mode = selectMode({ modePolicy: profile.modePolicy || 'auto', mode: body.mode ?? (builtin ? undefined : 'batch'), skillMode: body.skillMode });
      if (profile.bitProfileId && !builtin) throw new TaskServiceError('BIT_AGENT_ONLY', 'Use ops start with this BitBrowser Profile; ordinary scripts do not receive a shared BitBrowser context', 409);
      if (profile.bitProfileId && profile.state !== 'error' && (profile.lease || scheduler.occupied(profile.id))) {
        throw new TaskServiceError('BIT_PROFILE_BUSY', 'This BitBrowser Profile already belongs to another active task', 409);
      }
      if (!builtin && mode.mode !== 'batch') throw new TaskServiceError('MODE_REQUIRES_OPERATIONS', 'Use ops start for operations mode; ordinary scripts run in batch mode', 409);
      if (scheduler.reason(profile.id) === 'delete' || profile.state === 'deleting') {
        throw new TaskServiceError('PROFILE_DELETING', 'Profile is being deleted', 409);
      }
      if (profile.state === 'error') {
        throw new TaskServiceError(
          'PROFILE_CLEANUP_UNCONFIRMED',
          'Profile cleanup is not confirmed; it cannot accept a new task',
          409
        );
      }
      const id = `task_${randomUUID().replaceAll('-', '')}`;
      const taskRoot = taskRootPath(root, id);
      const outputDir = path.join(taskRoot, 'output');
      await checkState();
      await mkdir(outputDir, { recursive: true, mode: 0o700 });
      // Built-in Workers import the installed runtime, not a disposable script.
      let staged;
      try {
        staged = builtin ? { moduleName: 'fast-session.mjs', modulePath: null }
          : await stageModule(source, taskRoot);
      } catch (error) {
        if (!abandoningState) {
          await checkState();
          await rm(taskRoot, { recursive: true, force: true }).catch(() => {});
        }
        throw error;
      }
      const timestamp = nowIso(now);
      const task = {
        id,
        label,
        profileId: profile.id,
        profileName: profile.name,
        ...(temporaryProfile && { temporaryProfile: true }),
        ...(profile.bitProfileId ? { cleanup: { status: 'not-required' } } : {}),
        mode: mode.mode,
        modeReason: body.modeReason || mode.reason,
        ...(builtin ? { builtin: 'fast-operations', operationId: body.input?.operationId || null, cursorEnabled: body.input?.showCursor ?? mode.mode === 'operations' } : {}),
        ...staged,
        ...(requestKeyHash ? { requestKeyHash, requestFingerprint } : {}),
        input,
        ...(body.showWindow === true && { showWindow: true }),
        timeoutMs: body.timeoutMs ?? null,
        outputBudget,
        outputDir,
        state: 'queued',
        progress: { current: 0, total: null, message: 'Queued' },
        waiting: null,
        result: null,
        error: null,
        eventSequence: 0,
        events: [],
        createdAt: timestamp,
        updatedAt: timestamp,
        startedAt: null,
        finishedAt: null,
        heartbeatAt: null
      };
      if (builtin) liveTasks.add(task);
      appendEvent(task, 'task.created', { moduleName: task.moduleName, profileId: profile.id });
      tasks.set(id, task);
      await persist();
      scheduler.submit(task);
      return publicTask(task);
    });
  }

  async function list() {
    await ready;
    await mutationTail;
    return [...tasks.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(taskView);
  }

  async function get(id, { internal = false } = {}) {
    await ready;
    await mutationTail;
    const view = taskView(findTask(id));
    if (internal && view.state === 'running') {
      const entry = children.get(id);
      if (entry?.exited || entry?.deliveryUnconfirmed && !entry.commandSlot) view.channelUnavailable = true;
      else if (entry && !closing && !entry.stopRequested && !entry.finalized) view.commandSlot = entry.commandSlot;
    }
    return view;
  }

  // The operation journal already committed this single delivery attempt.
  // Consume the Worker slot before IPC, including on timeout or lost ACK.
  async function sendOperation(id, command, slot) {
    const { entry, sent } = await serialize(() => {
      const task = findTask(id);
      const current = children.get(id);
      if (!liveTasks.has(task) || !current || closing || current.stopRequested || current.exited || current.finalized ||
          task.state !== 'running' || !slot || current.commandSlot !== slot || current.delivery ||
          !task.operationId || command?.operationId !== task.operationId || !command.commandId) {
        throw new TaskServiceError('OPERATION_SLOT_CHANGED', 'The original command slot is no longer available', 409);
      }
      current.commandSlot = null;
      current.deliveryUnconfirmed = false;
      current.delivery = { slot, commandId: command.commandId, ...Promise.withResolvers() };
      // Order the send with stop, but never hold the mutation lock for an ACK.
      return { entry: current, sent: send(current.child, { type: 'operations-command', command, slot }) };
    });
    try {
      if (!await sent || !await waitFor(entry.delivery.promise, resumeWaitMs)) {
        entry.deliveryUnconfirmed = true;
        throw new TaskServiceError('OPERATION_DELIVERY_UNCONFIRMED', 'Check the original command receipt before continuing', 409);
      }
    } finally { entry.delivery = null; }
  }

  async function events(id, { after = 0, limit = 200 } = {}) {
    await ready;
    await mutationTail;
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1_000) {
      throw new TaskServiceError('INVALID_EVENT_CURSOR', 'after and limit are invalid');
    }
    const task = findTask(id);
    return { task: taskView(task), ...eventPage(task, after, limit) };
  }

  async function resume(id, value = null, { probeId, waitId } = {}) {
    await ready;
    for (const reference of [probeId, waitId]) {
      if (reference !== undefined && (typeof reference !== 'string' || !reference.trim() || reference.length > 160)) {
        throw new TaskServiceError('INVALID_TASK_RESUME', 'Resume waitId and probeId must be non-empty strings');
      }
    }
    const target = await serialize(async () => {
      const task = findTask(id);
      if (task.state !== 'waiting') {
        throw new TaskServiceError(
          'TASK_NOT_WAITING',
          `Task cannot resume from state ${task.state}`,
          409
        );
      }
      if (waitId !== undefined && waitId !== task.waiting?.id) {
        throw new TaskServiceError('TASK_WAIT_MISMATCH', 'The task is no longer in that wait', 409);
      }
      if (probeId !== undefined && probeId !== task.waiting?.probeId) {
        throw new TaskServiceError('TASK_PROBE_MISMATCH', 'The verification probe is no longer current', 409);
      }
      if (probeId !== undefined && task.waiting?.automaticPaused) {
        throw new TaskServiceError('TASK_VERIFICATION_PAUSED', 'Verification waiting reached 20 minutes; resume manually without --probe', 409);
      }
      const current = children.get(id);
      if (!current) throw new TaskServiceError('TASK_NOT_RUNNING', 'Waiting task has no live worker', 409);
      if (current.resume) throw new TaskServiceError('TASK_RESUME_PENDING', 'A resume request is already awaiting the Worker response', 409);
      appendEvent(task, 'task.resume_requested', {
        waitId: task.waiting?.id,
        ...(probeId === undefined ? {} : { probeId })
      });
      await persist();
      const requestId = randomUUID();
      const ack = { requestId, ...Promise.withResolvers() };
      const resumed = Promise.withResolvers();
      current.resume = { waitId: task.waiting?.id, ack, resumed };
      return { entry: current, waitId: task.waiting?.id, requestId, ack: ack.promise, resumed: resumed.promise };
    });
    const deadline = Date.now() + resumeWaitMs;
    try {
      const delivered = await waitFor(send(target.entry.child, {
        type: 'resume', requestId: target.requestId, waitId: target.waitId,
        ...(probeId === undefined ? {} : { probeId }), value: jsonClone(value, 'resume value')
      }), Math.max(1, deadline - Date.now()));
      if (!delivered) throw new TaskServiceError('TASK_RESUME_FAILED', 'Worker did not receive the resume request', 409);
      const ack = await waitFor(target.ack, Math.max(1, deadline - Date.now()));
      if (!ack) throw new TaskServiceError('TASK_RESUME_UNCONFIRMED', 'Worker did not confirm the resume request; inspect current task state before retrying', 409);
      if (ack.accepted !== true) {
        throw new TaskServiceError(ack.reason || 'TASK_RESUME_REJECTED', 'Worker rejected the resume request; task state was preserved', 409);
      }
      if (!(await waitFor(target.resumed, Math.max(1, deadline - Date.now())))) {
        throw new TaskServiceError('TASK_RESUME_UNCONFIRMED', 'Worker accepted resume but has not confirmed running; inspect current task state', 409);
      }
      return get(id);
    } finally {
      target.entry.resume = null;
    }
  }

  async function stopWorker(id, entry) {
    if (entry.finalized) return true;
    await send(entry.child, { type: 'stop' });
    await waitFor(entry.exitPromise, stopWaitMs);
    if (processAlive(entry.child.pid)) {
      await terminateOwnedTask(entry);
      await waitFor(entry.exitPromise, terminationWaitMs);
    }
    if (processAlive(entry.child.pid)) {
      await lifecycle.quarantine(entry);
      return false;
    }
    if (!entry.finalized) await finalizeTask(id, entry, entry.child.exitCode, entry.child.signalCode);
    return true;
  }

  async function stop(id) {
    await ready;
    const marked = await serialize(async () => {
      const task = findTask(id);
      if (isTerminalTask(task) && !children.has(id)) return { task, entry: null };
      if (task.state === 'queued') {
        scheduler.remove(id);
        finish(task, 'stopped', { code: 'TASK_STOPPED', message: 'Task stopped before it started' });
        if (task.temporaryProfile) await removeTemporaryProfile(task.profileId);
        await disposeStagedModule(task);
        await persist();
        scheduler.request();
        return { task, entry: null };
      }
      const entry = children.get(id);
      if (!entry) {
        finish(task, 'error', { code: 'TASK_WORKER_MISSING', message: 'Task worker is missing; partial output was preserved.' });
        const profile = await profileStore.get(task.profileId).catch(() => null);
        if (profile?.bitProfileId || task.cleanup) task.cleanup = unconfirmedCleanup();
        if (profile?.lease?.taskId === task.id) {
          await profileStore.markLeaseError(profile.id, profile.lease).catch(() => {});
        }
        await persist();
        return { task, entry: null };
      }
      entry.stopRequested = true;
      task.state = 'stopping';
      verificationNotifier?.remove(task.id);
      appendEvent(task, 'task.stopping');
      await persist();
      entry.pendingStops += 1;
      return { task, entry };
    });
    if (!marked.entry) return taskView(marked.task);
    try {
      if (!await stopWorker(id, marked.entry)) {
        throw new TaskServiceError(
          'TASK_PROCESS_STILL_ALIVE',
          'Task process tree could not be terminated; Profile lease was retained',
          409
        );
      }
      if (!marked.entry.finalized) {
        throw new TaskServiceError(
          'TASK_CLEANUP_UNCONFIRMED',
          'Task cleanup could not be confirmed; Profile lease was retained',
          409
        );
      }
      return get(id);
    } finally { marked.entry.pendingStops -= 1; }
  }

  async function deleteTask(id) {
    await ready;
    const retired = await serialize(async () => {
      if (cleaningTasks.has(id)) {
        throw new TaskServiceError('TASK_CLEANUP_ACTIVE', 'Task files are being cleaned; retry after cleanup', 409);
      }
      const task = tasks.get(id);
      if (!task) return { entry: children.get(id) ?? null };
      const entry = children.get(id) ?? null;
      if (entry) entry.stopRequested = true;
      tasks.delete(id);
      scheduler.remove(id);
      history.forget(task);
      verificationNotifier?.remove(id);
      tombstones.set(id, {
        id,
        profileId: task.profileId,
        deletedAt: nowIso(now)
      });
      if (!entry && task.temporaryProfile) await removeTemporaryProfile(task.profileId);
      await persist();
      return { entry };
    });

    // Public deletion is unconditional. Cleanup remains conservative: an
    // unconfirmed Worker/Chrome keeps the Profile fenced and the private
    // tombstone is retried by the reaper until process death is proven.
    if (retired.entry) await stopWorker(id, retired.entry);
    scheduler.request();
    await cleanupTombstone(id).catch(() => false);
    return { deleted: true, id };
  }

  async function listArtifacts(id, { offset = 0, limit = 10_000 } = {}) {
    await ready;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TaskServiceError('INVALID_ARTIFACT_OFFSET', 'Artifact offset must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new TaskServiceError('INVALID_ARTIFACT_LIMIT', 'Artifact limit must be an integer from 1 to 10000');
    }
    const task = findTask(id);
    const outputRoot = path.resolve(task.outputDir);
    const files = [];
    const pending = [outputRoot];
    let seen = 0;
    while (pending.length && files.length <= limit) {
      const directory = pending.pop();
      const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
        if (error?.code === 'ENOENT') return [];
        throw error;
      });
      entries.sort((left, right) => left.name.localeCompare(right.name));
      const directories = [];
      for (const entry of entries) {
        const candidate = path.join(directory, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          directories.push(candidate);
        } else if (entry.isFile() && !entry.isSymbolicLink()) {
          if (seen >= offset && files.length <= limit) {
            const stats = await lstat(candidate);
            files.push({
              path: path.relative(outputRoot, candidate).split(path.sep).join('/'),
              size: stats.size,
              updatedAt: stats.mtime.toISOString()
            });
          }
          seen += 1;
          if (files.length > limit) break;
        }
      }
      for (let index = directories.length - 1; index >= 0; index -= 1) {
        pending.push(directories[index]);
      }
    }
    const truncated = files.length > limit;
    if (truncated) files.pop();
    return {
      artifacts: files,
      offset,
      count: files.length,
      truncated,
      nextOffset: truncated ? offset + files.length : null
    };
  }

  async function readArtifact(id, relativePath, { offset = 0, maxBytes = 256 * 1024 } = {}) {
    await ready;
    const task = findTask(id);
    if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0')) {
      throw new TaskServiceError('INVALID_ARTIFACT_PATH', 'Artifact path is invalid');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4 * 1024 * 1024) {
      throw new TaskServiceError('INVALID_ARTIFACT_RANGE', 'Artifact range is invalid');
    }
    const rootPath = path.resolve(task.outputDir);
    const candidate = path.resolve(rootPath, relativePath);
    const relative = path.relative(rootPath, candidate);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new TaskServiceError('INVALID_ARTIFACT_PATH', 'Artifact path escapes the task output directory');
    }
    const stats = await lstat(candidate).catch(() => null);
    if (!stats?.isFile() || stats.isSymbolicLink()) {
      throw new TaskServiceError('ARTIFACT_NOT_FOUND', 'Artifact was not found', 404);
    }
    const length = Math.max(0, Math.min(maxBytes, stats.size - offset));
    const buffer = Buffer.alloc(length);
    const handle = await open(candidate, 'r');
    try {
      if (length) await handle.read(buffer, 0, length, offset);
    } finally {
      await handle.close();
    }
    return {
      path: relative.split(path.sep).join('/'),
      offset,
      size: stats.size,
      nextOffset: offset + length,
      eof: offset + length >= stats.size,
      encoding: 'base64',
      data: buffer.toString('base64')
    };
  }

  async function listProfiles() {
    await ready;
    const snapshot = await profileStore.snapshot();
    return snapshot.profiles.map((profile) => publicProfile(profile, snapshot.defaultProfileId));
  }

  async function createProfile(body) {
    await ready;
    if (closing) throw new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
    return serialize(async () => {
      if (closing) throw new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
      const profile = await profileStore.create(body);
      const snapshot = await profileStore.snapshot();
      return publicProfile(profile, snapshot.defaultProfileId);
    });
  }

  async function updateProfile(identifier, patch) {
    await ready;
    return serialize(async () => {
      const current = await profileStore.get(identifier);
      if (scheduler.reason(current.id) === 'delete') throw new TaskServiceError('PROFILE_DELETING', 'Profile is being deleted', 409);
      if (scheduler.reason(current.id) === 'pool') throw new TaskServiceError('PROFILE_OPERATION_ACTIVE', 'Profile selection is in progress', 409);
      const profile = await profileStore.update(current.id, patch);
      const snapshot = await profileStore.snapshot();
      return publicProfile(profile, snapshot.defaultProfileId);
    });
  }

  async function profileAction(identifier, action) {
    await ready;
    const profile = await serialize(async () => {
      if (closing && action === 'open') throw new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
      const current = await profileStore.get(identifier).catch(error => {
        if (action === 'delete' && error.code === 'PROFILE_NOT_FOUND') return null;
        throw error;
      });
      if (!current) return null;
      if (current.temporary) throw new TaskServiceError('TEMPORARY_PROFILE_RESERVED', 'Close the original browser session instead', 409);
      if (current.bitProfileId && action !== 'delete') {
        throw new TaskServiceError('BIT_AGENT_ONLY', action === 'open'
          ? 'Open this BitBrowser Profile only through an Agent operation'
          : 'Stop your operation; Eric does not close a shared BitBrowser window', 409);
      }
      scheduler.claim(current.id, action);
      return current;
    });
    if (!profile) return { deleted: true, id: String(identifier) };
    try {
      await checkState();
      if (action === 'open') return await profileRuntime.openProfile(profile.id);
      if (action === 'close') return await profileRuntime.closeProfile(profile.id);
      const relatedTasks = [...tasks.values()].filter((task) => (
        task.profileId === profile.id && (!isTerminalTask(task) || children.has(task.id))
      ));
      for (const task of relatedTasks) await stop(task.id);
      let current = await profileStore.get(profile.id);
      if (current.lease?.kind === 'manual') {
        await profileRuntime.closeProfile(profile.id);
        current = await profileStore.get(profile.id);
      }
      if (current.lease) {
        throw new TaskServiceError(
          'PROFILE_CLEANUP_UNCONFIRMED',
          'Profile cleanup is not confirmed; its data and lease were retained',
          409
        );
      }
      const removed = await serialize(() => profileStore.remove(profile.id));
      return { deleted: true, profile: publicProfile(removed) };
    } finally {
      scheduler.release(profile.id);
    }
  }

  async function cleanup(options = {}) {
    await ready;
    const allowed = ['browser-cache', 'temporary-files', 'task-output'];
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some((key) => !['categories', 'preview'].includes(key))) {
      throw new TaskServiceError('INVALID_CLEANUP_OPTIONS', 'Cleanup accepts only categories and preview');
    }
    const { categories = allowed.slice(0, 2), preview = true } = options;
    if (!Array.isArray(categories) || categories.length > 3 ||
        categories.some((id) => !allowed.includes(id)) || new Set(categories).size !== categories.length ||
        typeof preview !== 'boolean') {
      throw new TaskServiceError('INVALID_CLEANUP_OPTIONS', 'Select known cleanup categories and a boolean preview');
    }
    if (closing) throw new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503);
    if (cleanupPromise) throw new TaskServiceError('CLEANUP_BUSY', 'Another space cleanup is active; retry shortly', 409);

    const operation = {
      id: `cleanup_${randomUUID().replaceAll('-', '')}`, state: 'running', preview,
      categories: [...categories], phase: categories.includes('browser-cache') ? 'profiles' : 'tasks',
      current: 0, total: 0, files: 0, bytes: 0, skipped: 0, failed: 0,
      startedAt: nowIso(now), finishedAt: null
    };
    cleanupStatus = operation;
    const attempt = (async () => {
      const result = {
        operationId: operation.id, preview, bytes: 0, files: 0, skipped: [], failed: [],
        categories: categories.map((id) => ({ id, bytes: 0, files: 0 }))
      };
      let pendingMetadata = 0;
      const flushMetadata = async () => {
        if (!pendingMetadata) return;
        await persist();
        pendingMetadata = 0;
      };
      const publishProgress = () => Object.assign(operation, {
        bytes: result.bytes, files: result.files,
        skipped: result.skipped.length, failed: result.failed.length
      });
      const clean = async (categoryId, subject, rootPath, relativePath, linkOnly = false) => {
        await checkState();
        const parent = await lstat(path.dirname(rootPath)).catch(() => null);
        if (!parent?.isDirectory() || parent.isSymbolicLink()) {
          const issue = { path: relativePath, reason: 'MANAGED_DIRECTORY_UNSAFE' };
          result.failed.push({ ...subject, ...issue });
          publishProgress();
          return { bytes: 0, files: 0, skipped: [], failed: [issue] };
        }
        if (categoryId === 'temporary-files' && !linkOnly) {
          const staged = await lstat(path.join(rootPath, relativePath)).catch(() => null);
          if (staged && !staged.isFile() && !staged.isSymbolicLink()) {
            const issue = { path: relativePath, reason: 'STAGED_MODULE_NOT_FILE' };
            result.failed.push({ ...subject, ...issue });
            publishProgress();
            return { bytes: 0, files: 0, skipped: [], failed: [issue] };
          }
        }
        await checkState();
        const value = await cleanManagedPath({ root: rootPath, relativePath, preview, linkOnly }).catch((error) => ({
          bytes: 0, files: 0, skipped: [],
          failed: [{ path: relativePath, reason: error.code || 'CLEANUP_IO_ERROR' }]
        }));
        const category = result.categories.find((item) => item.id === categoryId);
        category.bytes += value.bytes;
        category.files += value.files;
        result.bytes += value.bytes;
        result.files += value.files;
        for (const key of ['skipped', 'failed']) {
          result[key].push(...value[key].map((item) => ({ ...subject, ...item })));
        }
        publishProgress();
        return value;
      };
      try {
        const taskCandidates = categories.some((id) => ['temporary-files', 'task-output'].includes(id))
          ? [...tasks.values()] : [];
        const profileCandidates = categories.includes('browser-cache') ? await profileStore.list() : [];
        operation.total = profileCandidates.length + taskCandidates.length;
        if (categories.includes('browser-cache')) {
          for (const candidate of profileCandidates) {
            const subject = { kind: 'profile', id: candidate.id, name: candidate.name };
            const profile = await serialize(async () => {
              const current = await profileStore.get(candidate.id).catch(() => null);
              if (!current || current.state !== 'idle' || current.lease ||
                  scheduler.occupied(candidate.id) || scheduler.reason(candidate.id)) return null;
              scheduler.claim(candidate.id, 'cleanup');
              return current;
            });
            if (!profile) {
              result.skipped.push({ ...subject, reason: 'PROFILE_BUSY' });
              operation.current += 1;
              publishProgress();
              continue;
            }
            try {
              const usage = await profileUsageProbe(profile.userDataDir).catch(() => 'unknown');
              if (usage !== 'inactive') {
                result.skipped.push({ ...subject, reason: usage === 'active' ? 'BROWSER_OPEN' : 'BROWSER_USAGE_UNKNOWN' });
                continue;
              }
              // Only disposable Chrome caches. Never sweep *Cache*, site storage,
              // extension data, cookies, preferences, or the userDataDir itself.
              for (const cache of ['Cache', 'Code Cache', 'GPUCache']) {
                await clean('browser-cache', subject, profile.userDataDir, `Default/${cache}`);
              }
            } finally {
              scheduler.release(profile.id);
              operation.current += 1;
              publishProgress();
            }
          }
        }
        if (categories.includes('temporary-files') || categories.includes('task-output')) {
          operation.phase = 'tasks';
          for (const candidate of taskCandidates) {
            const subject = { kind: 'task', id: candidate.id, name: candidate.label };
            const task = await serialize(async () => {
              const current = tasks.get(candidate.id);
              const profile = current ? await profileStore.get(current.profileId).catch(() => null) : null;
              if (!current || !isTerminalTask(current) || children.has(current.id) ||
                  profile?.lease?.taskId === current.id) return null;
              cleaningTasks.add(current.id);
              return current;
            });
            if (!task) {
              result.skipped.push({ ...subject, reason: 'TASK_ACTIVE_OR_CLEANUP_UNCONFIRMED' });
              operation.current += 1;
              publishProgress();
              continue;
            }
            try {
              const taskRoot = taskRootPath(root, task.id);
              if (categories.includes('temporary-files')) {
                await clean('temporary-files', subject, taskRoot, 'task.mjs');
                await clean('temporary-files', subject, taskRoot, 'node_modules', true);
              }
              if (categories.includes('task-output')) {
                const value = await clean('task-output', subject, taskRoot, 'output');
                if (!preview) await serialize(async () => {
                  if (tasks.get(task.id) !== task) return;
                  const cleared = !value.failed.length && !value.skipped.length;
                  // Recheck the directory on every request, but do not rewrite the
                  // whole history or repeat an event for unchanged empty output.
                  if (cleared && task.outputClearedAt && !value.files && !value.bytes) return;
                  task.outputClearedAt = cleared ? nowIso(now) : null;
                  appendEvent(task, 'task.output_cleaned', {
                    bytes: value.bytes, files: value.files,
                    skipped: value.skipped.length, failed: value.failed.length
                  });
                  pendingMetadata += 1;
                  if (pendingMetadata >= CLEANUP_PERSIST_BATCH) await flushMetadata();
                });
              }
            } finally {
              cleaningTasks.delete(task.id);
              operation.current += 1;
              publishProgress();
            }
          }
        }
        await serialize(flushMetadata);
        operation.phase = 'done';
        operation.state = 'finished';
        return result;
      } catch (error) {
        // Preserve completed work even if a later item fails. A fenced store
        // rejects this flush too, so external state can never be overwritten.
        await serialize(flushMetadata).catch(() => {});
        operation.state = 'error';
        operation.error = { code: normalizeError(error).code };
        throw error;
      } finally {
        publishProgress();
        operation.finishedAt = nowIso(now);
      }
    })();
    cleanupPromise = attempt;
    try {
      return await attempt;
    } finally {
      cleanupPromise = null;
    }
  }

  async function status() {
    await ready;
    await mutationTail;
    let running = 0;
    for (const task of tasks.values()) if (!isTerminalTask(task) && task.state !== 'queued') running++;
    return {
      state: closing ? 'stopping' : 'ready',
      tasks: {
        total: tasks.size, running, queued: scheduler.queued,
        ...(scheduler.waiting ? { profilePoolWaiting: scheduler.waiting } : {})
      },
      profiles: (await listProfiles()).length,
      cleanup: clone(cleanupStatus)
    };
  }

  async function prepareIdleStop({ stateRecovery = false } = {}) {
    await ready;
    if (stateRecovery && !(await waitFor(mutationTail.then(() => true), stopWaitMs))) {
      throw new TaskServiceError('MANAGER_BUSY', 'A Manager state operation has not settled; retry recovery shortly', 409);
    }
    await serialize(async () => {
      // A replaced profiles.json cannot be read through the stale store. During
      // state recovery, rely only on processes owned by this Manager and its
      // in-memory task set. The replacement Manager will validate the new disk
      // state after this process exits.
      const profiles = stateRecovery ? [] : await profileStore.list();
      if (children.size || scheduler.active || cleanupPromise ||
          (stateRecovery && (activeOperations.size > 0 || tombstoneCleanup.size > 0)) ||
          (stateRecovery && profileRuntime.activeCount() > 0) ||
          profiles.some((profile) => profile.lease || !['idle'].includes(profile.state))) {
        throw new TaskServiceError('MANAGER_BUSY', 'Manager has active tasks, Profiles or cleanup; maintenance was not started', 409);
      }
      closing = true;
    }, { allowFenced: stateRecovery });
  }

  async function assertStateUnchanged() {
    await ready;
    await checkState();
    return true;
  }

  async function containForStateRecovery() {
    await ready;
    fenceState();
    // Stop admitting lifecycle work before taking the process snapshot. The
    // bounded drain includes calls already beyond mutationTail (open/delete/
    // cleanup) and store renewals, so a late launch cannot escape containment.
    const settled = await waitFor(Promise.allSettled([
      mutationTail, ...activeOperations, ...tombstoneCleanup.values(),
      ...(cleanupPromise ? [cleanupPromise] : [])
    ]).then(() => true), stopWaitMs);
    const targets = [...children.values()];
    const taskContainment = Promise.all(targets.map(async (entry) => {
      entry.stopRequested = true;
      clearInterval(entry.watchdog);
      await send(entry.child, { type: 'stop' });
      await waitFor(entry.exitPromise, stopWaitMs);
      if (processAlive(entry.child.pid)) {
        await waitFor(terminateOwnedTask(entry, { recordCleanup: false }), terminationWaitMs);
        await waitFor(entry.exitPromise, terminationWaitMs);
      }
    }));
    const [taskResult, manualResult] = await Promise.allSettled([
      taskContainment, profileRuntime.containAllWithoutState()
    ]);
    if (!settled || taskResult.status === 'rejected' || manualResult.status === 'rejected') {
      throw new TaskServiceError('MANAGER_RECOVERY_CONTAINMENT_FAILED',
        !settled ? 'An in-flight Manager operation has not settled; recovery was stopped'
          : (taskResult.reason?.message || manualResult.reason?.message), 409);
    }
    const verification = await Promise.all(targets.map(async (entry) => {
      if (processAlive(entry.child.pid)) {
        return false;
      }
      // A BitBrowser binding directory is only local bookkeeping, not proof
      // that the external Profile window is closed.
      if (entry.externalBrowser) return browserCleanupProven(entry);
      const observed = await waitFor(profileUsageProbe(entry.userDataDir)
        .then((value) => ({ value })).catch(() => ({ value: 'unknown' })), terminationWaitMs);
      const usage = observed ? observed.value : 'unknown';
      return usage === false || usage === 'inactive';
    }));
    const uncontained = targets.filter((_entry, index) => !verification[index]);
    if (uncontained.length) {
      throw new TaskServiceError(
        'MANAGER_RECOVERY_CONTAINMENT_FAILED',
        `${uncontained.length} task process(es) could not be contained; Manager recovery was stopped`,
        409
      );
    }
    return { tasks: targets.length, profiles: manualResult.value.profiles };
  }

  async function close({ abandonState = false } = {}) {
    if (closePromise) return closePromise;
    closing = true;
    scheduler.cancel(new TaskServiceError('MANAGER_STOPPING', 'Manager is stopping', 503));
    try {
      closePromise = (async () => {
        clearInterval(reaper);
        history.close();
        verificationNotifier?.close();
        await ready.catch(() => {});
        if (abandonState) {
          fenceState();
          if (!(await waitFor(Promise.allSettled([mutationTail, ...activeOperations,
            ...(cleanupPromise ? [cleanupPromise] : [])]).then(() => true), stopWaitMs))) {
            throw new TaskServiceError('MANAGER_RECOVERY_CONTAINMENT_FAILED', 'Manager lifecycle work is still settling', 409);
          }
          return;
        }
        await cleanupPromise?.catch(() => {});
        const activeIds = [...new Set([...children.keys(), ...[...tasks.values()]
          .filter(task => task.temporaryProfile && task.state === 'queued').map(task => task.id)])];
        const taskResults = await Promise.allSettled(activeIds.map(async (id) => {
          if (!tombstones.has(id)) return stop(id);
          await deleteTask(id);
          const entry = children.get(id);
          if (entry && processAlive(entry.child.pid)) {
            throw new TaskServiceError(
              'TASK_PROCESS_STILL_ALIVE',
              'Deleted task process tree is still alive; Manager shutdown was stopped',
              409
            );
          }
          return true;
        }));
        let profileFailure = null;
        try {
          await profileRuntime.closeAll();
        } catch (error) {
          profileFailure = error;
        }
        await mutationTail;
        await serialize(history.flush);
        await Promise.allSettled([...tombstones.keys()].map((id) => cleanupTombstone(id)));
        const taskFailure = taskResults.find((result) => result.status === 'rejected');
        if (taskFailure || profileFailure) {
          throw new TaskServiceError(
            'MANAGER_CLEANUP_FAILED',
            taskFailure?.reason?.message || profileFailure?.message || 'Manager cleanup failed',
            500
          );
        }
      })();
      return await closePromise;
    } catch (error) {
      closePromise = null;
      throw error;
    }
  }

  async function operationControl(id, control) {
    if (control.action !== 'cursor') {
      const entry = await serialize(async () => {
        const task = tasks.get(id);
        if (!task?.builtin) return null;
        task.modeReason = control.action === 'takeover' ? 'manual-takeover' : control.action;
        appendEvent(task, 'operations.control', control);
        await persist();
        return children.get(id);
      });
      return entry ? send(entry.child, { type: 'operations-control', control }) : false;
    }

    // OperationsService owns pending/applied state. The task only records the
    // confirmed display setting and the audit event, never a second state machine.
    const entry = await serialize(() => {
      const task = findTask(id);
      if (!liveTasks.has(task)) throw new TaskServiceError('OPERATIONS_UNAVAILABLE', 'Cursor tracking requires a controlled operation', 409);
      const entry = children.get(id);
      if (entry?.control) throw new TaskServiceError('CURSOR_UPDATE_PENDING', 'A cursor update is awaiting Worker confirmation', 409);
      if (!entry || entry.stopRequested || entry.exited) throw new TaskServiceError('CURSOR_APPLY_UNCONFIRMED', 'No active Worker for this cursor setting', 409);
      entry.control = { requestId: randomUUID(), ...Promise.withResolvers() };
      return entry;
    });
    try {
      const { requestId, promise } = entry.control;
      const sent = await send(entry.child, { type: 'operations-control', requestId, control });
      const ack = sent && await waitFor(promise, resumeWaitMs);
      const applied = ack?.accepted === true && ack.result?.cursorEnabled === control.visible;
      await serialize(async () => {
        const task = findTask(id);
        if (applied) {
          if (control.mode) { task.mode = control.mode; task.modeReason = 'explicit-resume'; }
          task.cursorEnabled = control.visible;
          appendEvent(task, 'operations.cursor_applied', { visible: control.visible });
        } else {
          appendEvent(task, 'operations.cursor_unconfirmed', { requested: control.visible, code: 'CURSOR_APPLY_UNCONFIRMED' });
        }
        await persist();
      });
      if (!applied) throw new TaskServiceError('CURSOR_APPLY_UNCONFIRMED', 'Worker did not confirm the cursor setting; retry only this display setting', 409);
      return { applied, cursorEnabled: control.visible };
    } finally { entry.control = null; }
  }

  // Admission belongs to serialize: never insert an async preflight ahead of
  // a mutation, which would reorder a create/open racing idle maintenance.
  const mutate = action => (...args) => track(() => action(...args));
  const inspect = action => async (...args) => {
    await assertStateUnchanged();
    return action(...args);
  };
  return Object.freeze({
    reserveProfilePool: scheduler.reserveProfilePool,
    sendOperation: mutate(sendOperation),
    reserveInteractiveDefault: mutate(reserveInteractiveDefault),
    createOperation: mutate((body, temporaryProfile) => create(body, { builtin: true, temporaryProfile })),
    setOperationDurableHandler: (handler) => { operationDurableHandler = handler; },
    setBitRecoveryHandler: (handler) => { bitRecoveryHandler = handler; },
    setOperationSignalHandler: (handler) => { operationSignalHandler = handler; },
    operationControl: mutate(operationControl),
    status: inspect(status),
    list: inspect(list),
    get: inspect(get),
    events: inspect(events),
    listArtifacts: inspect(listArtifacts),
    readArtifact: inspect(readArtifact),
    listProfiles: inspect(listProfiles),
    create: mutate(create),
    resume: mutate(resume),
    stop: mutate(stop),
    deleteTask: mutate(deleteTask),
    createProfile: mutate(createProfile),
    updateProfile: mutate(updateProfile),
    openProfile: mutate(id => profileAction(id, 'open')),
    closeProfile: mutate(id => profileAction(id, 'close')),
    deleteProfile: mutate(id => profileAction(id, 'delete')),
    cleanup: mutate(cleanup),
    prepareIdleStop,
    beginStateRecovery: () => { fenceState(); },
    assertStateUnchanged,
    containForStateRecovery,
    close
  });
}
