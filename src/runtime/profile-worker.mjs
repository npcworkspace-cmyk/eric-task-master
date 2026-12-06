import { randomUUID } from 'node:crypto';
import { PROFILE_LAUNCH_TIMEOUT_MS, PROFILE_OPEN_TIMEOUT_MS } from '../contracts.mjs';
import { createNativeChrome } from './native-chrome.mjs';
import { probeChromeProfileUsage } from '../lib/process-tree.mjs';
import { redactSensitiveText } from '../lib/redaction.mjs';
import { closeProxyAttempt, createProfileProxyRuntime, createProxyRetryState, receiveProxyAck } from './proxy-runtime.mjs';

let processCleanupConfirmed = true;
let activeCleanupAck = null;

function send(message) {
  if (!process.connected || typeof process.send !== 'function') return;
  try {
    process.send(message, undefined, undefined, () => {});
  } catch {
    // Parent exit is also observed through disconnect.
  }
}

function sendCleanupWithAck(message, timeoutMs = 2_000) {
  return new Promise((resolve) => {
    if (!process.connected || typeof process.send !== 'function') return resolve(false);
    const cleanupId = `cleanup_${randomUUID().replaceAll('-', '')}`;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeCleanupAck?.id === cleanupId) activeCleanupAck = null;
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    activeCleanupAck = { id: cleanupId, finish };
    try {
      process.send({ ...message, cleanupId }, undefined, undefined, (error) => {
        if (error) finish(false);
      });
    } catch {
      finish(false);
    }
  });
}

async function closeBrowser(browser, profile, probeProfile, timeoutMs = 10_000, closeOperation = () => browser.close()) {
  if (!browser) return await probeProfile(profile.userDataDir).catch(() => 'unknown') === 'inactive';
  let timer;
  try {
    return await Promise.race([
      closeOperation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('close timeout')), timeoutMs);
      })
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function runProfileWorker(profile, {
  openChrome = createNativeChrome,
  probeProfile = probeChromeProfileUsage,
  sendMessage = send,
  sendCleanup = sendCleanupWithAck,
  prepareProxy = createProfileProxyRuntime,
  proxyOptions = {},
  openTimeoutMs = PROFILE_OPEN_TIMEOUT_MS,
  signal
} = {}) {
  processCleanupConfirmed = false;
  let browser;
  let browserClosePromise;
  let proxyRuntime;
  let heartbeat;
  let stage = 'launch-native-chrome';
  const controller = new AbortController();
  const stop = () => controller.abort(signal?.reason);
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  const startupTimer = setTimeout(() => controller.abort(Object.assign(new Error('Profile did not open in time'),
    { code: 'PROFILE_OPEN_TIMEOUT' })), openTimeoutMs);
  startupTimer.unref?.();
  const sendHeartbeat = () => sendMessage({ type: 'heartbeat', stage, at: new Date().toISOString() });
  try {
    sendHeartbeat();
    heartbeat = setInterval(sendHeartbeat, 10_000);
    heartbeat.unref?.();
    const retryState = createProxyRetryState(profile);
    let forceNew = false;
    while (true) {
      if (controller.signal.aborted) throw controller.signal.reason;
      stage = 'launch-native-chrome';
      proxyRuntime = await prepareProxy(profile, { ...proxyOptions, forceNew, signal: controller.signal, sendMessage });
      retryState.note(proxyRuntime);
      if (controller.signal.aborted) throw controller.signal.reason;
      browser = await openChrome(profile, { signal: controller.signal,
        ...(proxyRuntime ? { proxyServer: proxyRuntime.server, initialUrl: proxyRuntime.initialUrl } : {}) });
      await browser.ready({ timeoutMs: PROFILE_LAUNCH_TIMEOUT_MS, signal: controller.signal });
      try {
        if (proxyRuntime) {
          stage = 'verify-profile-proxy';
          await proxyRuntime.verifyBrowser();
        }
        break;
      } catch (error) {
        if (!retryState.retry(error, proxyRuntime, controller.signal)) {
          const failure = retryState.failure(error, proxyRuntime, controller.signal);
          if (failure !== error) await proxyRuntime?.recordFailure?.(failure);
          if (controller.signal.aborted) throw controller.signal.reason;
          throw failure;
        }
        browserClosePromise ||= Promise.resolve().then(() => browser.close());
        await closeProxyAttempt(async () => await browserClosePromise === true, proxyRuntime, {
          timeoutMs: proxyOptions.attemptCloseTimeoutMs || 10_000
        });
        if (controller.signal.aborted) throw controller.signal.reason;
        browser = null;
        browserClosePromise = null;
        proxyRuntime = null;
        forceNew = true;
      }
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    clearTimeout(startupTimer);
    stage = 'ready';
    sendMessage({ type: 'ready', at: new Date().toISOString() });
    await browser.waitForClose(controller.signal);
    return { ok: true };
  } catch (error) {
    sendMessage({
      type: 'error',
      error: {
        code: redactSensitiveText(error?.code || 'PROFILE_OPEN_FAILED').slice(0, 128),
        message: redactSensitiveText(error?.message || 'Profile failed to open').slice(0, 4_000),
        details: {
          stage,
          ...(error?.cause ? { cause: {
            code: redactSensitiveText(error.cause?.code || error.cause?.name || 'ERROR').slice(0, 128),
            message: redactSensitiveText(error.cause?.message || error.cause).slice(0, 2_000)
          } } : {})
        }
      }
    });
    return { ok: false, error };
  } finally {
    clearInterval(heartbeat);
    clearTimeout(startupTimer);
    signal?.removeEventListener('abort', stop);
    const browserClosed = await closeBrowser(browser, profile, probeProfile, 10_000,
      () => browserClosePromise || browser.close());
    if (browserClosed) await proxyRuntime?.close().catch(() => {});
    const cleanupAcknowledged = await sendCleanup({
      type: 'closed', browserClosed, at: new Date().toISOString()
    });
    processCleanupConfirmed = browserClosed && cleanupAcknowledged;
  }
}

if (typeof process.send === 'function') {
  const controller = new AbortController();
  let started = false;
  process.on('message', (message) => {
    if (receiveProxyAck(message)) return;
    if (message?.type === 'open' && !started) {
      started = true;
      void runProfileWorker(message.profile, { signal: controller.signal }).finally(() => {
        if (processCleanupConfirmed) {
          if (process.connected) process.disconnect();
          const timer = setTimeout(() => process.exit(0), 25);
          timer.unref?.();
        }
      });
    }
    if (message?.type === 'close') controller.abort();
    if (message?.type === 'closed_ack' && activeCleanupAck?.id === message.cleanupId) {
      activeCleanupAck.finish(true);
    }
  });
  process.on('disconnect', () => controller.abort());
}
