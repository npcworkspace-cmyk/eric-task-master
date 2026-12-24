import { randomUUID } from 'node:crypto';
import { sendToParent as send, sendCleanupWithAck } from './worker-channel.mjs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createOutputBudget } from '../lib/output-budget.mjs';
import { redactSensitiveText, redactSensitiveValue } from '../lib/redaction.mjs';
import { launchChromeProfile, registerBrowserSelectors } from './browser-engine.mjs';

const notWaiting = () => ({ accepted: false, waitId: null, reason: 'TASK_NOT_WAITING' });
let externalResume = notWaiting;
const durableRequests = new Map();
const operationControlListeners = new Set();

export async function acknowledgeOperationControl(message, { listeners = operationControlListeners, sendMessage = send } = {}) {
  try {
    if (!listeners.size && message.control?.action === 'cursor') throw Object.assign(new Error('Operations cursor handler is not ready'), { code: 'CURSOR_HANDLER_UNAVAILABLE' });
    const results = await Promise.all([...listeners].map((listener) => listener(message.control)));
    const result = results.find((value) => typeof value?.cursorEnabled === 'boolean') || results[0] || null;
    if (message.control?.action === 'cursor' && result?.cursorEnabled !== message.control.visible) throw Object.assign(new Error('Worker did not confirm the requested cursor preference'), { code: 'CURSOR_APPLY_UNCONFIRMED' });
    if (message.requestId) sendMessage({ type: 'operations-control-ack', requestId: message.requestId, accepted: true, result });
    return { accepted: true, result };
  } catch (error) {
    const failure = { code: error.code || 'CURSOR_APPLY_FAILED', message: redactSensitiveText(error.message || 'Control was not applied') };
    if (message.requestId) sendMessage({ type: 'operations-control-ack', requestId: message.requestId, accepted: false, error: failure });
    return { accepted: false, error: failure };
  }
}

export function acknowledgeOperationDurable(message) {
  const pending = durableRequests.get(message.requestId);
  if (!pending) return false;
  message.ok ? pending.resolve(message.value) : pending.reject(Object.assign(new Error(message.error?.message || 'Durable record rejected'), message.error));
  return true;
}

function durableRecord(type, payload, { sendMessage, signal, timeoutMs = 15000 }) {
  if (Buffer.byteLength(JSON.stringify(payload)) > 128 * 1024) return Promise.reject(Object.assign(new Error('Durable record exceeds 128 KiB'), { code: 'DURABLE_RECORD_TOO_LARGE' }));
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const finish = (error, value) => { clearTimeout(timer); signal.removeEventListener('abort', abort); durableRequests.delete(requestId); error ? reject(error) : resolve(value); };
    const abort = () => finish(signal.reason || new TaskStoppedError());
    const timer = setTimeout(() => finish(Object.assign(new Error('Persistence acknowledgement missing; external result must be reconciled'), { code: 'DURABLE_ACK_TIMEOUT' })), timeoutMs);
    durableRequests.set(requestId, { resolve: (value) => finish(null, value), reject: (error) => finish(error) });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return abort();
    sendMessage({ type: 'operations-durable', requestId, recordType: type, payload });
  });
}

class TaskStoppedError extends Error {
  constructor() {
    super('Task stopped');
    this.code = 'TASK_STOPPED';
  }
}


function safeJson(value, { maximumBytes = 1024 * 1024 } = {}) {
  if (value === undefined) return null;
  let encoded;
  try {
    encoded = JSON.stringify(redactSensitiveValue(value));
  } catch {
    return { warning: 'Task returned a non-serializable value; files and progress were preserved.' };
  }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maximumBytes) {
    return { warning: 'Task returned more than 1 MiB; persist large results under outputDir.' };
  }
  return JSON.parse(encoded);
}

function normalizeTaskError(error, { stopped = false, screenshot = null } = {}) {
  const payload = {
    code: stopped ? 'TASK_STOPPED' : String(error?.code || 'TASK_FAILED').slice(0, 100),
    message: redactSensitiveText(error?.message || (stopped ? 'Task stopped' : 'Task failed')).slice(0, 4_000),
    ...(error?.details === undefined ? {} : {
      details: safeJson(error.details, { maximumBytes: 64 * 1024 })
    }),
    ...(error?.nextAction === undefined ? {} : {
      nextAction: redactSensitiveText(String(error.nextAction)).slice(0, 2_000)
    }),
    ...(error?.cause ? {
      cause: {
        code: String(error.cause.code || 'ERROR').slice(0, 100),
        message: redactSensitiveText(error.cause.message || 'Underlying operation failed').slice(0, 2_000)
      }
    } : {}),
    ...(screenshot ? { screenshot } : {})
  };
  return payload;
}

function normalizeProgress(update = {}) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new TypeError('progress update must be an object');
  }
  const current = Number(update.current ?? 0);
  const total = update.total === undefined || update.total === null ? null : Number(update.total);
  if (!Number.isFinite(current) || current < 0) throw new TypeError('progress.current must be non-negative');
  if (total !== null && (!Number.isFinite(total) || total < 0)) {
    throw new TypeError('progress.total must be null or non-negative');
  }
  return {
    current,
    total,
    message: String(update.message ?? '').slice(0, 1_000),
    ...(typeof update.phase === 'string' ? { phase: update.phase.slice(0, 64) } : {})
  };
}

function closeContext(context, reportCleanup, timeoutMs = 10_000) {
  // No context handle is not cleanup proof: a failed launch can still have
  // started a Chrome child. Let the Manager contain the owned process tree.
  if (!context) return reportCleanup(false, { phase: 'close', reason: 'missing_context' });
  const startedAt = Date.now();
  let timer;
  const closing = Promise.resolve().then(() => context.close()).then(() => {
    clearTimeout(timer);
    return reportCleanup(true);
  }, (error) => {
    clearTimeout(timer);
    return reportCleanup(false, {
      phase: 'close', reason: 'error', elapsedMs: Date.now() - startedAt,
      error: normalizeTaskError(error)
    });
  });
  // The deadline starts containment; it must not discard a later real close.
  // Keep observing the one close operation, without retrying or delaying stop.
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(reportCleanup(false, {
      phase: 'close', reason: 'timeout', elapsedMs: Date.now() - startedAt
    })), timeoutMs);
  });
  return Promise.race([closing, deadline]);
}

async function captureSnapshot(context, outputDir, relativePath = 'failure.png', { budget, signal, targetPage } = {}) {
  const pages = (targetPage ? [targetPage] : context?.pages?.().slice().reverse() ?? [])
    .filter((page) => !page.isClosed?.());
  if (pages.length === 0) return null;
  const filePath = path.join(outputDir, relativePath);
  let releaseReservation;
  let written = false;
  let maximumBytes = Infinity;
  // Only observation is timed out. No page action is retried by this helper.
  const bounded = async (operation) => {
    if (signal?.aborted) throw new Error('Screenshot stopped');
    let timer;
    let abort;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          if (signal?.aborted) throw new Error('Screenshot stopped');
          return operation();
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Screenshot timed out')), 10_000);
          abort = () => reject(new Error('Screenshot stopped'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        })
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };
  try {
    if (budget) {
      const usage = await budget.assertWithinBudget();
      // Do not make the scanner exceed its entry limit merely by creating
      // the diagnostic directory and one image while the task is paused.
      if (usage.entries + 2 > budget.limits.maxEntries) return null;
      maximumBytes = budget.limits.diagnosticReserveBytes - usage.diagnosticBytes;
      if (usage.diagnosticFiles >= budget.limits.diagnosticReserveFiles || maximumBytes <= 0) return null;
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      releaseReservation = await budget.reserveDiagnostic(filePath);
    }
    for (const page of pages) {
      if (signal?.aborted) return null;
      let bytes;
      try {
        bytes = await bounded(() => page.screenshot({ fullPage: false, timeout: 10_000 }));
      } catch {
        let session;
        let expired = false;
        try {
          const captured = await bounded(async () => {
            session = await context.newCDPSession(page);
            if (expired || signal?.aborted) {
              void session.detach?.().catch(() => {});
              session = null;
              throw new Error('Screenshot stopped');
            }
            return session.send('Page.captureScreenshot', {
              format: 'png', fromSurface: true, captureBeyondViewport: false
            });
          });
          if (captured?.data && Buffer.byteLength(captured.data, 'base64') <= maximumBytes) {
            bytes = Buffer.from(captured.data, 'base64');
          }
        } catch {
          // Another live page may still be readable.
        } finally {
          expired = true;
          void session?.detach?.().catch(() => {});
        }
      }
      if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximumBytes || signal?.aborted) continue;
      await writeFile(filePath, bytes, { mode: 0o600, flag: budget ? 'wx' : 'w' });
      written = true;
      return relativePath;
    }
  } catch {
    // A missing screenshot is an unknown observation, never a resume decision.
  } finally {
    if (!written) releaseReservation?.();
  }
  return null;
}

export function acknowledgeTaskWorkerResume(message, sendMessage = send) {
  const result = externalResume(message.value ?? null, {
    waitId: message.waitId, probeId: message.probeId
  });
  sendMessage({
    type: 'resume_ack', requestId: message.requestId, ...result,
    ...(message.probeId === undefined ? {} : { probeId: message.probeId })
  });
  return result.accepted;
}

// One consumable slot, no queue. Only the registered operation can fill it.
// Register before advertising: the Manager may already hold a reserved command.
export function nextOperationCommand(operationId, slot, signal, sendMessage, channel = process) {
  return new Promise((resolve, reject) => {
    const clear = () => {
      channel.off('message', receive);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => { clear(); reject(signal.reason || new TaskStoppedError()); };
    const receive = message => {
      if (message?.type !== 'operations-command' || message.slot !== slot) return;
      const command = message.command;
      if (!operationId || command?.operationId !== operationId || !command.commandId) return;
      clear();
      sendMessage({ type: 'operations-accepted', slot, commandId: command.commandId });
      resolve(command);
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    channel.on('message', receive);
    sendMessage({ type: 'operations-ready', slot });
  });
}

export async function runTaskWorker(config, {
  loadPlaywright = () => import('playwright'),
  loadBitBrowser = () => import('./bitbrowser-agent.mjs'),
  sendMessage = send,
  sendCleanup = sendCleanupWithAck,
  onCleanupConfirmed = () => {},
  pendingLaunchCleanupMs = 10_000,
  verificationProbeIntervalMs = 5 * 60_000,
  verificationPauseAfterMs = 20 * 60_000,
  heartbeatIntervalMs = 10_000,
  signal
} = {}) {
  const controller = new AbortController();
  const stop = () => {
    if (!controller.signal.aborted) controller.abort(new TaskStoppedError());
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });

  let context;
  let handoffWindow;
  let launchPromise;
  let bitBrowserLaunchAttempted = false;
  let artifactsDir;
  let cleanupPromise;
  let cleanupTimer;
  let cleanupFailedReported = false;
  let cleanupSucceededReported = false;
  let heartbeat;
  let timeout;
  let timeoutStartedAt = null;
  let timeoutRemainingMs = Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : null;
  let stopBudget = () => {};
  const startedAt = new Date().toISOString();

  const assertActive = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
  };
  const bitBrowserDisconnected = () => {
    if (!controller.signal.aborted) controller.abort(Object.assign(new Error('BitBrowser disconnected; checking cleanup of the owned window'), { code: 'BITBROWSER_DISCONNECTED' }));
  };
  // Every asynchronous startup phase observes cancellation immediately. A
  // browser handle arriving after cancellation is still ours to close.
  const abortable = (operation) => new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      reject(controller.signal.reason);
    };
    if (controller.signal.aborted) return abort();
    controller.signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      assertActive();
      return operation();
    }).then((value) => {
      controller.signal.removeEventListener('abort', abort);
      if (settled || controller.signal.aborted) {
        abort();
        return;
      }
      settled = true;
      resolve(value);
    }, (error) => {
      controller.signal.removeEventListener('abort', abort);
      if (settled) return;
      settled = true;
      reject(error);
    });
  });

  const reportCleanup = async (browserClosed, details, launchFailed = false) => {
    if (browserClosed ? cleanupSucceededReported : cleanupFailedReported || cleanupSucceededReported) return;
    if (browserClosed) cleanupSucceededReported = true;
    else cleanupFailedReported = true;
    // The launch may settle after cancellation. Keep its scratch space
    // until the handle is closed or startup has definitively failed.
    if (artifactsDir && (browserClosed || launchFailed)) {
      await rm(artifactsDir, { recursive: true, force: true }).catch(() => {});
    }
    const acknowledged = await sendCleanup({
      type: 'cleanup', browserClosed, at: new Date().toISOString(),
      ...(details ? { details } : {})
    });
    if (browserClosed && acknowledged) onCleanupConfirmed();
  };
  const closeAndReport = (ownedContext) => {
    cleanupPromise ||= closeContext(ownedContext, async (browserClosed, details) => {
      clearTimeout(cleanupTimer);
      await reportCleanup(browserClosed, details);
    });
    return cleanupPromise;
  };

  const armTimeout = () => {
    if (timeoutRemainingMs === null || controller.signal.aborted) return;
    timeoutStartedAt = Date.now();
    timeout = setTimeout(() => {
      const error = Object.assign(new Error(`Task exceeded ${config.timeoutMs}ms`), { code: 'TASK_TIMEOUT' });
      if (!controller.signal.aborted) controller.abort(error);
    }, timeoutRemainingMs);
    timeout.unref?.();
  };

  const live = config.builtin === 'fast-operations';
  const execute = async (playwright, outputBudget) => {
    const page = context.pages()[0] || await abortable(() => context.newPage());
    const runtime = {
      playwright, browser: context.browser?.() || null, context, page,
      input: config.input ?? {}, outputDir: config.outputDir, signal: controller.signal
    };
    if (live) {
      const { runFastSession } = await abortable(() => import('./fast-session.mjs'));
      let slot = 0;
      return abortable(() => runFastSession({
        ...runtime,
        handoffWindow,
        nextCommand: () => nextOperationCommand(runtime.input.operationId, ++slot, runtime.signal, sendMessage),
        durable: (type, payload) => durableRecord(type, payload, { sendMessage, signal: runtime.signal }),
        onControl: listener => {
          operationControlListeners.add(listener);
          return () => operationControlListeners.delete(listener);
        },
        singleSendPolicyReady: runtime.input.singleSendTransport === true
      }));
    }
    return runScript(runtime, outputBudget);
  };

  async function runScript(runtime, outputBudget) {
    const { page } = runtime;
    let activeWait = null;
    const pauseTimeout = () => {
      if (timeoutRemainingMs === null || timeoutStartedAt === null) return;
      timeoutRemainingMs = Math.max(1, timeoutRemainingMs - (Date.now() - timeoutStartedAt));
      timeoutStartedAt = null;
      clearTimeout(timeout);
      timeout = null;
    };

    const resumeWait = (value = null, { waitId, probeId } = {}) => {
      if (!activeWait) return notWaiting();
      const rejected = (reason) => ({ accepted: false, waitId: activeWait.id, reason });
      if (waitId !== undefined && activeWait.id !== waitId) return rejected('TASK_WAIT_MISMATCH');
      if (probeId !== undefined && activeWait.automaticPaused) return rejected('TASK_VERIFICATION_PAUSED');
      if (probeId !== undefined && activeWait.probeId !== probeId) return rejected('TASK_PROBE_MISMATCH');
      const waiter = activeWait;
      activeWait = null;
      waiter.resolve(value);
      return { accepted: true, waitId: waiter.id };
    };
    externalResume = resumeWait;

    const abortWait = () => {
      if (!activeWait) return;
      const waiter = activeWait;
      activeWait = null;
      waiter.reject(controller.signal.reason instanceof Error ? controller.signal.reason : new TaskStoppedError());
    };
    controller.signal.addEventListener('abort', abortWait, { once: true });

    const progress = async (update) => {
      if (controller.signal.aborted) throw controller.signal.reason;
      const value = normalizeProgress(update);
      await outputBudget.assertWithinBudget({ allowCached: true });
      assertActive();
      sendMessage({ type: 'progress', progress: value, at: new Date().toISOString() });
      return value;
    };

    const emit = async (value) => {
      if (controller.signal.aborted) throw controller.signal.reason;
      const event = safeJson(value, { maximumBytes: 64 * 1024 });
      sendMessage({ type: 'event', event, at: new Date().toISOString() });
      return event;
    };

    const waitForResume = async ({ reason = 'waiting', resumeAfterMs = null, data = null, page: targetPage = page } = {}) => {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (activeWait) throw Object.assign(new Error('Task already has an active wait'), { code: 'TASK_ALREADY_WAITING' });
      if (resumeAfterMs !== null && (!Number.isSafeInteger(resumeAfterMs) || resumeAfterMs < 0)) {
        throw new TypeError('resumeAfterMs must be null or a non-negative integer');
      }
      const verification = String(reason).trim().toLowerCase() === 'verification';
      if (verification && resumeAfterMs !== null) {
        throw new TypeError('verification waits use the Manager probe schedule and cannot set resumeAfterMs');
      }
      const waiting = {
        id: `wait_${randomUUID().replaceAll('-', '')}`,
        reason: String(reason).slice(0, 1_000),
        data: safeJson(data, { maximumBytes: 64 * 1024 }),
        startedAt: new Date().toISOString(),
        ...(verification ? {
          kind: 'verification',
          probeIntervalMs: verificationProbeIntervalMs,
          maximumProbes: 4,
          nextProbeAt: new Date(Date.now() + verificationProbeIntervalMs).toISOString(),
          automaticPaused: false,
          pauseAfterMs: verificationPauseAfterMs,
          pauseAt: new Date(Date.now() + verificationPauseAfterMs).toISOString()
        } : {}),
        ...(resumeAfterMs === null ? {} : {
          resumeAfterMs,
          resumeAt: new Date(Date.now() + resumeAfterMs).toISOString()
        })
      };
      let timer;
      let pauseTimer;
      const probeTimers = [];
      const probeStartedAt = Date.now();
      const waitController = new AbortController();
      const abortCapture = () => waitController.abort();
      controller.signal.addEventListener('abort', abortCapture, { once: true });
      const scheduleProbes = () => {
        for (let probeCount = 1; probeCount <= 4; probeCount += 1) {
          const probeTimer = setTimeout(async () => {
            if (!activeWait || activeWait.id !== waiting.id || activeWait.automaticPaused || controller.signal.aborted) return;
            const probeId = `probe_${randomUUID().replaceAll('-', '')}`;
            const screenshot = await captureSnapshot(context, config.outputDir,
              `screenshots/${probeStartedAt}-${waiting.id}-${probeCount}.png`,
              { budget: outputBudget, signal: waitController.signal, targetPage });
            if (!activeWait || activeWait.id !== waiting.id || controller.signal.aborted) return;
            // The Agent can only match an observation it has actually received.
            // Keep the previous published ID valid while a new capture is pending.
            activeWait.probeId = probeId;
            const automaticPaused = activeWait.automaticPaused;
            sendMessage({
              type: 'event',
              event: {
                type: 'verification.probe',
                waitId: waiting.id,
                probeId,
                probe: probeCount,
                maximumProbes: 4,
                screenshot,
                screenshotPath: screenshot ? path.join(config.outputDir, screenshot) : null,
                needsAgentDecision: !automaticPaused,
                automaticPaused,
                automaticProbesComplete: automaticPaused || probeCount === 4,
                nextProbeAt: automaticPaused || probeCount === 4 ? null :
                  new Date(probeStartedAt + (probeCount + 1) * verificationProbeIntervalMs).toISOString()
              },
              at: new Date().toISOString()
            });
          }, Math.max(0, probeStartedAt + probeCount * verificationProbeIntervalMs - Date.now()));
          probeTimer.unref?.();
          probeTimers.push(probeTimer);
        }
        // The deadline does not wait for screenshots or Agent decisions. Chrome
        // stays available for a later explicit manual resume or stop.
        pauseTimer = setTimeout(() => {
          if (!activeWait || activeWait.id !== waiting.id || controller.signal.aborted) return;
          activeWait.automaticPaused = true;
          sendMessage({
            type: 'event',
            event: {
              type: 'verification.paused', waitId: waiting.id,
              automaticPaused: true, pausedAt: new Date().toISOString(),
              reason: 'verification_wait_timeout', nextProbeAt: null,
              automaticProbesComplete: true, needsAgentDecision: false
            },
            at: new Date().toISOString()
          });
        }, verificationPauseAfterMs);
        pauseTimer.unref?.();
      };
      try {
        const resumed = new Promise((resolve, reject) => {
          activeWait = { id: waiting.id, resolve, reject, automaticPaused: false };
        });
        if (verification) {
          pauseTimeout();
          scheduleProbes();
        }
        if (resumeAfterMs !== null) timer = setTimeout(() => resumeWait(null), resumeAfterMs);
        sendMessage({ type: 'waiting', waiting });
        const value = await resumed;
        if (controller.signal.aborted) throw controller.signal.reason;
        sendMessage({ type: 'resumed', waitId: waiting.id, at: new Date().toISOString() });
        if (verification) armTimeout();
        return value;
      } finally {
        clearTimeout(timer);
        clearTimeout(pauseTimer);
        for (const probeTimer of probeTimers) clearTimeout(probeTimer);
        waitController.abort();
        controller.signal.removeEventListener('abort', abortCapture);
        if (activeWait?.id === waiting.id) activeWait = null;
      }
    };

    try {
      const url = pathToFileURL(config.modulePath);
      url.searchParams.set('task', config.taskId);
      const task = await abortable(() => import(url.href));
      const run = typeof task.run === 'function' ? task.run : task.default;
      if (typeof run !== 'function') {
        throw Object.assign(new TypeError('Task module must export function run(runtime) or a default function'), {
          code: 'TASK_MODULE_INVALID'
        });
      }
      return await abortable(() => run({ ...runtime, progress, emit, wait: waitForResume }));
    } finally {
      controller.signal.removeEventListener('abort', abortWait);
      externalResume = notWaiting;
    }
  }

  try {
    armTimeout();
    await abortable(() => mkdir(config.outputDir, { recursive: true, mode: 0o700 }));
    const outputBudget = await abortable(() => createOutputBudget({ root: config.outputDir, limits: config.outputBudget }));
    await abortable(() => outputBudget.assertWithinBudget());
    stopBudget = outputBudget.startPeriodic((error) => {
      if (!controller.signal.aborted) controller.abort(error);
    });

    sendMessage({ type: 'state', state: 'running', at: startedAt });
    heartbeat = setInterval(() => sendMessage({ type: 'heartbeat', at: new Date().toISOString() }), heartbeatIntervalMs);
    heartbeat.unref?.();
    sendMessage({ type: 'heartbeat', at: new Date().toISOString() });
    const playwright = await abortable(loadPlaywright);
    // Some portable hosts can write the task directory but not OS temp.
    // Allocate before opening a vendor window; never expose scratch as output.
    artifactsDir = await mkdtemp(path.join(path.dirname(config.outputDir), '.browser-'));
    const handoff = live && config.input?.windowMode === 'handoff' && !config.profile.bitProfileId
      ? await import('./handoff-window.mjs') : null;
    context = await abortable(() => {
      launchPromise = config.profile.bitProfileId ? (async () => {
        if (!live) throw Object.assign(new Error('BitBrowser is Agent-operations only'), { code: 'BIT_AGENT_ONLY' });
        const { openBitBrowserTask } = await loadBitBrowser();
        assertActive();
        bitBrowserLaunchAttempted = true;
        const handle = await openBitBrowserTask(playwright, {
          profileId: config.profile.bitProfileId, artifactsDir,
          baseUrl: config.bitBrowser?.baseUrl,
          apiKey: config.bitBrowser?.apiKey
        });
        // CDP attachment does not inherit engines registered before its default
        // context exists. Register on this worker's Playwright after attaching.
        try {
          await registerBrowserSelectors(playwright);
        } catch {
          const bitBrowserTabCleanupConfirmed = await handle.context.close().then(() => true, () => false);
          throw Object.assign(new Error('Could not register exact target selectors for the attached BitBrowser window'),
            { code: 'BITBROWSER_SELECTOR_SETUP_FAILED', bitBrowserTabCleanupConfirmed });
        }
        return handle.context;
      })() : launchChromeProfile(playwright, config.profile, {
        artifactsDir,
        headless: !(live ? config.input?.showWindow === true : config.showWindow === true),
        ...(handoff && handoff.handoffChromeOptions(config.profile.userDataDir)),
        ...(live && config.input?.singleSendTransport === true && { serviceWorkers: 'block' })
      });
      return launchPromise;
    });
    if (handoff) handoffWindow = await abortable(() => handoff.bindHandoffWindow(context));
    if (config.profile.bitProfileId) {
      context.on?.('disconnected', bitBrowserDisconnected);
      if (context.isConnected?.() === false) bitBrowserDisconnected();
    }
    assertActive();
    const result = await execute(playwright, outputBudget);
    await abortable(() => outputBudget.assertWithinBudget());
    assertActive();
    const normalized = safeJson(result);
    sendMessage({ type: 'result', result: normalized, at: new Date().toISOString() });
    sendMessage({ type: 'state', state: 'finished', at: new Date().toISOString() });
    return { state: 'finished', result: normalized };
  } catch (error) {
    const stopped = error instanceof TaskStoppedError || error?.code === 'TASK_STOPPED';
    const screenshot = controller.signal.aborted ? null : await captureSnapshot(context, config.outputDir);
    const payload = normalizeTaskError(error, { stopped, screenshot });
    sendMessage({ type: 'error', state: stopped ? 'stopped' : 'error', error: payload, at: new Date().toISOString() });
    sendMessage({ type: 'state', state: stopped ? 'stopped' : 'error', at: new Date().toISOString() });
    return { state: stopped ? 'stopped' : 'error', error: payload };
  } finally {
    stopBudget();
    clearInterval(heartbeat);
    clearTimeout(timeout);
    signal?.removeEventListener('abort', stop);
    operationControlListeners.clear();
    if (config.profile?.bitProfileId) context?.off?.('disconnected', bitBrowserDisconnected);
    if (!controller.signal.aborted) controller.abort(new TaskStoppedError());
    if (context) {
      await closeAndReport(context);
    } else if (!launchPromise) {
      // Cancellation happened before this runtime could start Chrome.
      await reportCleanup(true);
    } else {
      // Do not turn an unresolved launch into a failed close. Stop task code
      // immediately, keep the Worker attached, and close the eventual handle.
      // The bounded deadline still hands an unresponsive launch to the Manager.
      cleanupTimer = setTimeout(() => {
        void reportCleanup(false).catch(() => {});
      }, pendingLaunchCleanupMs);
      cleanupTimer.unref?.();
      void launchPromise.then(closeAndReport, async (error) => {
        clearTimeout(cleanupTimer);
        const bitBrowser = Boolean(config.profile?.bitProfileId);
        const confirmed = bitBrowser && (!bitBrowserLaunchAttempted || error?.bitBrowserTabCleanupConfirmed === true);
        await reportCleanup(confirmed, bitBrowser && !confirmed ? {
          phase: 'launch', reason: 'owned_window_cleanup_unconfirmed', error: normalizeTaskError(error)
        } : undefined, true);
      }).catch(() => {});
    }
  }
}

if (typeof process.send === 'function') {
  const controller = new AbortController();
  let started = false;
  let exitRequested = false;
  const finishAfterCleanup = () => {
    if (exitRequested) return;
    exitRequested = true;
    if (process.connected) process.disconnect();
    setTimeout(() => process.exit(0), 25);
  };
  process.on('message', (message) => {
    if (message?.type === 'start' && !started) {
      started = true;
      // This callback also handles cleanup completed by a late launch handle
      // after task execution has already returned its stopped/timeout result.
      void runTaskWorker(message.config, {
        signal: controller.signal, onCleanupConfirmed: finishAfterCleanup
      });
      return;
    }
    if (message?.type === 'stop') controller.abort(new TaskStoppedError());
    if (message?.type === 'resume') acknowledgeTaskWorkerResume(message);
    if (message?.type === 'operations-durable-ack') acknowledgeOperationDurable(message);
    if (message?.type === 'operations-control') {
      void acknowledgeOperationControl(message);
    }
  });
  process.on('disconnect', () => controller.abort(new TaskStoppedError()));
}
