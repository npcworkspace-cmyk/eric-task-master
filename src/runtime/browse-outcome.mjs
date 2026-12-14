import { delay, fastError } from './fast-browser.mjs';

const bound = (sample, state) => sample.pageId === state.pageId && sample.url === state.url &&
  sample.document === state.pageVersion?.split(':')[1];

function stop(goal, code, detail, dispatched) {
  throw fastError(code, 'Check the current object and result before deciding the next step', {
    outcome: { id: goal.id, verified: false, ...detail }, dispatched, next: 'inspect-current-scene'
  });
}

export async function beginOutcome(goal, browser, state) {
  if (new URL(state.url).origin !== goal.origin) stop(goal, 'OUTCOME_SCOPE_CHANGED', { reason: 'wrong-origin' }, false);
  const before = await browser.readOutcome(goal, state.url);
  if (!bound(before, state)) stop(goal, 'OUTCOME_SCOPE_CHANGED', { reason: 'document-changed' }, false);
  if (before.reason === 'invalid-selector') stop(goal, 'INVALID_OUTCOME', { reason: before.reason }, false);
  if (goal.mode === 'change') {
    const last = before.checks?.at(-1);
    if (last?.matched) stop(goal, 'OUTCOME_ALREADY_MET', { reason: 'result-existed' }, false);
    if (before.reason !== 'missing-scope' && !['missing', 'hidden', 'different'].includes(last?.reason)) {
      stop(goal, 'OUTCOME_BASELINE_UNCLEAR', { reason: before.reason || last?.reason }, false);
    }
  }
}

const matched = (checks, goal) => checks?.length === goal.checks.length &&
  checks.every((row, i) => row.matched === true && row.text === goal.checks[i].text);

export async function confirmOutcome(goal, browser, proof, state) {
  const observed = { ...proof, document: proof.pageVersion.split(':')[1] };
  if (!bound(observed, state)) stop(goal, 'OUTCOME_SCOPE_CHANGED', { reason: 'page-changed' }, true);
  const final = await browser.readOutcome(goal, state.url);
  if (!bound(final, state) || !matched(final.checks, goal)) {
    stop(goal, 'OUTCOME_UNVERIFIED', { reason: 'result-changed-before-receipt' }, true);
  }
  proof.samples++;
  proof.pageVersion = state.pageVersion;
}

export async function proveOutcome(goal, browser, initial, { remaining, signal, allowed, onMatch }) {
  const until = performance.now() + Math.min(remaining(), goal.timeoutMs);
  let detail, match;
  for (;;) {
    remaining();
    if (performance.now() >= until) stop(goal, 'OUTCOME_UNVERIFIED', detail, true);
    try {
      const state = await browser.meta();
      if (state.pageId !== initial.pageId || new URL(state.url).origin !== goal.origin || !allowed(state.url)) {
        stop(goal, 'OUTCOME_SCOPE_CHANGED', { reason: 'page-or-origin-changed' }, true);
      }
      if (performance.now() >= until) stop(goal, 'OUTCOME_UNVERIFIED', detail, true);
      const sample = await browser.readOutcome(goal, state.url);
      if (performance.now() >= until) stop(goal, 'OUTCOME_UNVERIFIED', detail, true);
      if (bound(sample, state)) {
        const checks = sample.checks;
        if (matched(checks, goal)) {
          if (match && bound(match, state) && performance.now() - match.at >= 40) {
            return { id: goal.id, mode: goal.mode, verified: true, checks, samples: 2,
              ...(goal.mode === 'change' && { resultMatchedBefore: false }), pageId: state.pageId, pageVersion: state.pageVersion, url: state.url };
          }
          match = { ...sample, at: performance.now() };
          onMatch?.(state);
          onMatch = null;
          detail = { reason: 'not-stable' };
        } else {
          match = null;
          detail = sample.reason ? { reason: sample.reason } : { checks: checks.map(row => row.matched ? { matched: true } : row) };
        }
      } else { match = null; detail = { reason: 'document-changed' }; }
    } catch (error) {
      if (error.code !== 'OBSERVATION_UNAVAILABLE') throw error;
      match = null;
      detail = { reason: 'document-changing' };
    }
    if (performance.now() >= until) stop(goal, 'OUTCOME_UNVERIFIED', detail, true);
    await delay(Math.max(1, Math.min(match ? 55 : 80, until - performance.now())), signal);
  }
}
