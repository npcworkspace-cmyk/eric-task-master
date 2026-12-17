import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export function defaultWorkerFactory(workerPath) {
  return fork(workerPath, [], {
    // The manager may be embedded in an --eval/--input-type process. The
    // worker always has its own .mjs entry point and must not inherit it.
    execArgv: [],
    detached: process.platform !== 'win32',
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
    // Free .mjs tasks run in this process. Local API connection details are
    // delivered by IPC only for a trusted built-in BitBrowser operation.
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !['ERIC_TASK_MASTER_BITBROWSER_URL', 'ERIC_TASK_MASTER_BITBROWSER_KEY'].includes(key.toUpperCase())))
  });
}

export function waitFor(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })
  ]).finally(() => clearTimeout(timer));
}

export function send(child, message) {
  return new Promise((resolve) => {
    if (!child?.connected) return resolve(false);
    const timer = setTimeout(() => resolve(false), 1_000);
    timer.unref?.();
    const finish = (accepted) => { clearTimeout(timer); resolve(accepted); };
    try {
      child.send(message, undefined, undefined, (error) => finish(!error));
    } catch {
      finish(false);
    }
  });
}

export function sendToParent(message) {
  if (!process.connected) return;
  try {
    process.send(message, undefined, undefined, () => {});
  } catch {
    // Parent process exit is also observed through disconnect.
  }
}

// Correlate acknowledgements by kind and ID; even overlapping cleanups cannot
// resolve each other's promises. A disconnected channel is not proof of closure.
export function sendCleanupWithAck(message, timeoutMs = 2_000, channel = process) {
  return new Promise(resolve => {
    if (!channel.connected || !channel.send) return resolve(false);
    const cleanupId = `cleanup_${randomUUID().replaceAll('-', '')}`;
    const receive = reply => {
      if (reply?.type === `${message.type}_ack` && reply.cleanupId === cleanupId) finish(true);
    };
    const disconnected = () => finish(false);
    const finish = accepted => {
      clearTimeout(timer);
      channel.off('message', receive);
      channel.off('disconnect', disconnected);
      resolve(accepted);
    };
    const timer = setTimeout(disconnected, timeoutMs);
    timer.unref?.();
    channel.on('message', receive);
    channel.once('disconnect', disconnected);
    try {
      channel.send({ ...message, cleanupId }, undefined, undefined, error => {
        if (error) finish(false);
      });
    } catch {
      finish(false);
    }
  });
}

export function leaseIdentity({ ownerId, nonce, generation }) {
  return { ownerId, nonce, generation };
}

export async function settleWorker(entry) {
  clearInterval(entry.watchdog);
  await entry.terminationPromise?.catch(() => {});
  await waitFor(entry.cleanupPromise, 500);
  await entry.renewTail.catch(() => {});
  await entry.cleanupTail.catch(() => {});
}

export function workerLifecycle({ terminateTree, processAlive, profileUsageProbe, fenced, write }) {
  async function confirm(entry) {
    if (fenced() || !entry.generation) return false;
    if (entry.cleanupConfirmed) return true;
    entry.cleanupTail = entry.cleanupTail.catch(() => {}).then(async () => {
      if (fenced()) return false;
      entry.cleanupConfirmed ||= await write('confirmLeaseCleanup', entry.profileId, leaseIdentity(entry));
      return entry.cleanupConfirmed;
    });
    return entry.cleanupTail;
  }

  async function quarantine(entry) {
    if (fenced() || !entry.generation) return false;
    if (entry.cleanupErrorMarked) return true;
    await entry.cleanupTail.catch(() => {});
    if (fenced()) return false;
    entry.cleanupErrorMarked = await write('markLeaseError', entry.profileId, leaseIdentity(entry)).catch(() => false);
    return entry.cleanupErrorMarked;
  }

  async function terminate(entry, onInactive) {
    if (entry.terminationPromise) return entry.terminationPromise;
    // Publish this barrier before termination can synchronously emit exit.
    const attempt = Promise.resolve().then(async () => {
      const pid = entry.child.pid;
      if (await terminateTree(pid, { graceMs: 3_000 }).catch(() => false) !== true || processAlive(pid)) return false;
      // Only the Worker died. Its local binding directory says nothing about BitBrowser.
      if (entry.externalBrowser) return true;
      const usage = await profileUsageProbe(entry.userDataDir).catch(() => 'unknown');
      entry.treeTerminated = !processAlive(pid) && usage === 'inactive';
      if (entry.treeTerminated && !fenced()) await onInactive?.();
      return entry.treeTerminated;
    });
    entry.terminationPromise = attempt;
    let terminated = false;
    try {
      terminated = await attempt;
      return terminated;
    } finally {
      if (!terminated && entry.terminationPromise === attempt) {
        entry.terminationPromise = null;
      }
    }
  }
  return { confirm, quarantine, terminate };
}
