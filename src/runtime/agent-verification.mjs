import { randomUUID } from 'node:crypto';
import { sameDocument } from '../lib/operations-actions.mjs';

const MAX_AGE_MS = 20 * 60_000;
const MAX_WAIT_MS = 30_000;
const MAX_WAITERS = 16;
const READY_SAMPLE_INTERVAL_MS = 1500;
const roles = new Set([
  'alert', 'alertdialog', 'button', 'checkbox', 'dialog', 'heading', 'link',
  'main', 'region', 'status', 'textbox'
]);

function problem(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

function duration(value, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw problem('INVALID_VERIFICATION_TIMEOUT', 'Verification timeout is out of bounds.', 400);
  }
  return value;
}

function exactTarget(value) {
  if (!value || !roles.has(value.role) || typeof value.name !== 'string' ||
      !value.name.trim() || value.name.length > 160 || /[\p{Cc}\p{Cf}]/u.test(value.name) ||
      Object.keys(value).some((key) => !['role', 'name'].includes(key))) {
    throw problem('INVALID_VERIFICATION_PREDICATE', 'Use a bounded exact role and accessible name for each read-only control.', 400);
  }
  return { role: value.role, name: value.name };
}

function normalizePredicate(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !['challenge', 'expected'].includes(key))) {
    throw problem('INVALID_VERIFICATION_PREDICATE', 'Provide only the challenge and expected controls.', 400);
  }
  const challenge = exactTarget(value.challenge);
  const expected = exactTarget(value.expected);
  if (challenge.role === expected.role && challenge.name === expected.name) {
    throw problem('INVALID_VERIFICATION_PREDICATE', 'Challenge and expected controls must be distinct.', 400);
  }
  return { challenge, expected };
}

function binding(value) {
  let parsed;
  try { parsed = new URL(value?.url); } catch { /* An observation without a real origin does not bind a request. */ }
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      typeof value.pageId !== 'string' || !value.pageId || value.pageId.length > 128 ||
      typeof value.pageVersion !== 'string' || !value.pageVersion || value.pageVersion.length > 256) {
    throw problem('VERIFICATION_DOCUMENT_REQUIRED', 'Verification requires an authorized HTTP page and its document identity.', 400);
  }
  return { pageId: value.pageId, pageVersion: value.pageVersion, origin: parsed.origin };
}

function matchingBinding(expected, actual) {
  return expected.pageId === actual.pageId && expected.origin === actual.origin &&
    sameDocument(expected.pageVersion, actual.pageVersion);
}

// Per Agent session. The caller owns the human lock and supplies authorized,
// read-only browser operations; a callback is never accepted from the client.
export function createAgentVerification({ now = Date.now, timeoutMs = MAX_AGE_MS, checkTimeoutMs = 5000, windowHandoff = false } = {}) {
  duration(timeoutMs, MAX_AGE_MS);
  duration(checkTimeoutMs, MAX_WAIT_MS);
  let active = null;
  let revision = 0;
  let receipt = null;
  let deadlineTimer = null;
  let checking = false;
  let checkController = null;
  let closed = false;
  const waiters = new Set();

  function view() {
    const state = closed ? 'closed' : active?.state ?? (receipt ? 'ready' : 'idle');
    return {
      state, revision, locked: closed || Boolean(active), ready: state === 'ready',
      requestId: active?.requestId ?? receipt?.requestId ?? null,
      pageId: active?.binding.pageId ?? receipt?.pageId ?? null,
      origin: active?.binding.origin ?? receipt?.origin ?? null,
      requestedAt: active?.requestedAt ?? receipt?.requestedAt ?? null,
      deadlineAt: active?.deadlineAt ?? receipt?.deadlineAt ?? null,
      predicateArmed: Boolean(active?.predicate),
      receipt: !closed && receipt ? { ...receipt } : null
    };
  }

  function notify() {
    revision += 1;
    for (const settle of waiters) settle(view());
  }

  function expire() {
    if (!active || active.state !== 'waiting' || now() < active.deadlineAt) return;
    active.state = 'timed-out';
    active.firstReadyAt = null;
    clearTimeout(deadlineTimer);
    notify();
  }

  function armDeadline() {
    const remaining = Math.max(1, active.deadlineAt - now());
    deadlineTimer = setTimeout(() => {
      expire();
      if (!closed && active?.state === 'waiting') armDeadline();
    }, remaining);
    deadlineTimer.unref?.();
  }

  function status() {
    expire();
    return view();
  }

  function request(page, { predicate, timeoutMs: maxAge = timeoutMs } = {}) {
    if (closed) throw problem('VERIFICATION_CLOSED', 'This verification session has closed.');
    const expected = binding(page);
    const instructions = normalizePredicate(predicate);
    duration(maxAge, MAX_AGE_MS);
    expire();
    if (active) {
      if (!matchingBinding(active.binding, expected) || JSON.stringify(instructions) !== JSON.stringify(active.predicate)) {
        throw problem('VERIFICATION_ALREADY_PENDING', 'An existing verification owns this page; it cannot be rebound.');
      }
      return view();
    }
    const requestedAt = now();
    active = {
      requestId: 'verification_' + randomUUID(), state: 'waiting', binding: expected,
      predicate: instructions, requestedAt, deadlineAt: requestedAt + maxAge,
      observedChallenge: false, firstReadyAt: null
    };
    receipt = null;
    armDeadline();
    notify();
    return view();
  }

  async function verify(expected, snapshot, check, target) {
    const controller = new AbortController();
    checkController = controller;
    const {promise: cancelled, reject} = Promise.withResolvers();
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {once:true});
    const timer = setTimeout(() => controller.abort(problem('VERIFICATION_CHECK_TIMEOUT',
      'The read-only verification check timed out.')), checkTimeoutMs);
    const matches = async () => {
      controller.signal.throwIfAborted();
      const actual = binding(await snapshot(controller.signal));
      controller.signal.throwIfAborted();
      if (!(windowHandoff ? expected.binding.pageId === actual.pageId && expected.binding.origin === actual.origin
        : matchingBinding(expected.binding, actual))) {
        throw problem('VERIFICATION_CONTEXT_CHANGED', 'The original page, document, or origin is no longer selected.');
      }
      return actual;
    };
    try {
      return await Promise.race([
        (async () => {
          const before = await matches();
          const sample = target || windowHandoff ? await check(structuredClone(target), controller.signal) : null;
          const page = await matches();
          if (!matchingBinding(before, page)) throw problem('VERIFICATION_CONTEXT_CHANGED', 'The document changed during readback.');
          if ((target || windowHandoff) && (typeof sample?.challengeGone !== 'boolean' || typeof sample?.expectedPresent !== 'boolean')) {
            throw problem('VERIFICATION_CHECK_UNAVAILABLE', 'A positive read-only verification sample is unavailable.');
          }
          return { sample, page };
        })(),
        cancelled
      ]);
    } finally {
      clearTimeout(timer);
      checkController = null;
      controller.abort();
    }
  }

  async function attempt({ requestId, snapshot, check, manualConfirmed, expectedControl, beforeRelease } = {}, automatic) {
    expire();
    if (closed) throw problem('VERIFICATION_CLOSED', 'This verification session has closed.');
    if (!active && receipt?.requestId === requestId) return view();
    const expected = active;
    if (!expected || expected.requestId !== requestId) {
      throw problem('VERIFICATION_REQUEST_CHANGED', 'Use the current verification request ID.');
    }
    if (automatic && (windowHandoff || expected.state === 'timed-out' || !expected.predicate)) return view();
    if ((windowHandoff || !expected.predicate) && manualConfirmed !== true) {
      throw problem('VERIFICATION_HUMAN_CONFIRMATION_REQUIRED', 'A trusted human must confirm the handback.');
    }
    const target = expected.predicate || (windowHandoff ? { expected: exactTarget(expectedControl) } : null);
    if (typeof snapshot !== 'function' || (target && typeof check !== 'function')) {
      throw problem('VERIFICATION_CHECK_UNAVAILABLE', 'Authorized verification reads are not available.');
    }
    if (checking) throw problem('VERIFICATION_CHECK_BUSY', 'A verification check is already running.');
    checking = true;
    try {
      const { sample, page } = await verify(expected, snapshot, check, target);
      expire();
      if (closed || active !== expected) throw problem('VERIFICATION_REQUEST_CHANGED', 'The verification request changed.');
      if (automatic && expected.state === 'timed-out') return view();
      const ready = !sample || (sample.challengeGone === true && sample.expectedPresent === true);
      if (automatic) {
        if (!sample.challengeGone) expected.observedChallenge = true;
        if (!ready || !expected.observedChallenge) {
          expected.firstReadyAt = null;
          return view();
        }
        expected.firstReadyAt ??= now();
        if (now() - expected.firstReadyAt < READY_SAMPLE_INTERVAL_MS) return view();
      } else if (!ready) {
        throw problem('VERIFICATION_NOT_CLEARED', 'The challenge is still visible or the expected control is missing.');
      }
      if (windowHandoff) {
        if (typeof beforeRelease !== 'function') throw problem('VERIFICATION_CHECK_UNAVAILABLE', 'Window recapture is required.');
        await beforeRelease();
        if (closed || active !== expected || !matchingBinding(page, binding(await snapshot()))) {
          throw problem('VERIFICATION_CONTEXT_CHANGED', 'The page changed while retaking control.');
        }
      }
      receipt = {
        requestId: expected.requestId, ...page, requestedAt: expected.requestedAt,
        deadlineAt: expected.deadlineAt, completedAt: now(), timedOut: expected.state === 'timed-out',
        method: automatic ? 'verified-observation' : (sample ? 'verified-handback' : 'human-confirmed'),
        requiresObservation: true
      };
      clearTimeout(deadlineTimer);
      active = null;
      notify();
      return view();
    } catch (error) {
      expected.firstReadyAt = null;
      if (typeof error?.code === 'string' && error.code.startsWith('VERIFICATION_')) throw error;
      throw problem('VERIFICATION_CHECK_UNAVAILABLE', 'A positive read-only verification sample is unavailable.');
    } finally {
      checking = false;
    }
  }

  function wait({ after, timeoutMs: waitMs = 25000, signal } = {}) {
    duration(waitMs, MAX_WAIT_MS);
    const current = status();
    if (after !== undefined && (!Number.isSafeInteger(after) || after < 0 || after > revision)) {
      throw problem('INVALID_VERIFICATION_REVISION', 'The verification revision is not valid.', 400);
    }
    signal?.throwIfAborted();
    if (current.state !== 'waiting' || (after !== undefined && after < revision)) return Promise.resolve(current);
    if (waiters.size >= MAX_WAITERS) throw problem('VERIFICATION_WAIT_LIMIT', 'Too many clients are waiting for verification.', 429);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(status()), waitMs);
      const abort = () => settle(null, signal.reason);
      const settle = (value, error) => {
        clearTimeout(timer);
        waiters.delete(settle);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      waiters.add(settle);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  return {
    request, status, wait,
    probe: (options) => attempt(options, true),
    handback: (options) => attempt(options, false),
    close() {
      if (closed) return;
      closed = true;
      checkController?.abort(problem('VERIFICATION_CLOSED', 'This verification session has closed.'));
      clearTimeout(deadlineTimer);
      notify();
    }
  };
}
