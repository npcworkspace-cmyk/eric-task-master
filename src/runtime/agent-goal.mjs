import { setTimeout as pause } from 'node:timers/promises';
import { normalizeBrowseOutcome } from '../lib/operations-outcome.mjs';
import { checkContext, entrySearch } from './agent-probe.mjs';

function reject(code) {
  throw Object.assign(new Error('Check the goal and current page before planning'), { code, statusCode: 400 });
}

export function normalizeGoalPlan(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) reject('INVALID_COMMAND');
  const { outcome, routeScope, context, ...probe } = payload;
  entrySearch(probe);
  checkContext(context);
  // An explicit boundary may narrow the route lookup, never the goal proof.
  // Reuse probe's unique-root check; do not retry against the whole page.
  if (routeScope !== undefined && (typeof routeScope !== 'string' ||
      !routeScope.trim() || routeScope.length > 2048)) reject('INVALID_COMMAND');
  // The outcome validator expects one single-page operation. This read
  // descriptor is for validation only; it is never returned or dispatched.
  return { ...probe, ...(context && { context:context.trim() }), ...(routeScope && { routeScope:routeScope.trim() }),
    outcome: normalizeBrowseOutcome({ browse: true, actions: [{ type: 'read' }], outcome }) };
}

const canonical = value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');

function suggestion(scene, queries, contextKey) {
  if (scene.accessBarrier) return { next: 'stop', accessBarrier: scene.accessBarrier };
  if (scene.blockerPanel || scene.blockers?.includes('dialog')) return { next: 'inspect-blocker' };
  if (scene.loading) return { next: 'wait' };
  if (scene.warning || scene.partialSearch !== false || scene.continuation ||
      scene.search?.from !== 0 || scene.search.to !== scene.search.total || scene.matches?.length !== queries.length) {
    return { next: 'probe', ...(scene.continuation && { continuation: scene.continuation }) };
  }
  // Queries are ranked by the Agent, not by DOM position. Never upgrade an
  // alias, an unresolved duplicate or a clipped preview to an exact target.
  for (const [queryIndex, query] of queries.entries()) {
    const group = scene.matches[queryIndex];
    if (group.queryIndex !== queryIndex || group.ambiguous || !group.recommended) continue;
    const row = group.candidates.find(c => c.ref === group.recommended);
    if (!row?.role || row.pointer || row.match !== 'exact' || !row.label ||
        contextKey && (!row.context || canonical(row.context) !== contextKey) ||
        row.label.includes('[REDACTED]') || canonical(row.label) !== canonical(query)) continue;
    const { ref, role, label, region, context } = row;
    return { next: 'inspect-candidate', candidate: { queryIndex, ref, role, label, region, ...(context && { context }) } };
  }
  if (scene.matches.some(group => group.ambiguous)) {
    const contextHints = [];
    for (const group of scene.matches) if (group.ambiguous) {
      for (const {role,region,match,pointer,anchors} of group.candidates) {
        if (match !== 'exact' || !role || pointer || !anchors || contextHints.length >= 4) continue;
        const { context, sibling } = anchors;
        if (context || sibling) contextHints.push({queryIndex:group.queryIndex,role,region,context,sibling});
      }
    }
    return { next:'disambiguate', ...(contextHints.length && { contextHints }) };
  }
  // A unique offscreen hit needs a viewport change, not a guessed click.
  // Do not treat covered, clipped, partial or ambiguous targets as scroll hints.
  if (!scene.blockers?.length) {
    for (const [queryIndex, group] of scene.matches.entries()) {
      const row = group.candidates[0];
      if (group.queryIndex !== queryIndex || group.count !== 1 || group.candidates.length !== 1 ||
          row.pointer !== 'offscreen' || !row.ref || row.match !== 'exact' || !row.label ||
          contextKey && (!row.context || canonical(row.context) !== contextKey) ||
          !['tab','button','link'].includes(row.role) || row.label.includes('[REDACTED]') ||
          canonical(row.label) !== canonical(queries[queryIndex])) continue;
      return { next:'scroll-into-view', scrollTarget:{ ref:row.ref, queryIndex, label:row.label, role:row.role } };
    }
  }
  if (scene.blockers?.length || scene.matches.some(group => group.candidates.some(row => row.pointer))) {
    return { next: 'inspect-blocker' };
  }
  return { next: 'probe' };
}

// This read-only path never calls beginOutcome/proveOutcome: their error
// semantics assume an attempted dispatch. A change goal is immutable; the
// best evidence available before its action is that the result already exists.
export async function planGoal(payload, browser, before, { signal, allowed, stability, deadline = Infinity } = {}) {
  const { outcome: goal, routeScope, ...probe } = normalizeGoalPlan(payload);
  const { pageId, pageVersion, url } = before;
  const document = pageVersion?.split(':')[1];
  const guard = snapshot => {
    signal?.throwIfAborted();
    if (!pageId || !document || snapshot.pageId !== pageId || snapshot.url !== url ||
        new URL(url).origin !== goal.origin || allowed && !allowed(url)) reject('OUTCOME_SCOPE_CHANGED');
    if (snapshot.pageVersion !== pageVersion) reject('STALE_OBSERVATION');
  };
  guard(before);
  const proof = { id: goal.id, mode: goal.mode, verified: false };
  const base = { pageId, pageVersion, url, proof };
  if (stability?.state === 'blocked') return { ...base, next: 'inspect-blocker' };
  if (stability && stability.state !== 'stable') return { ...base, next: 'wait' };
  const until = Math.min(deadline, performance.now() + goal.timeoutMs);
  const read = async () => {
    signal?.throwIfAborted();
    const sample = await browser.readOutcome(goal, url);
    if (sample.pageId !== pageId || sample.url !== url || sample.document !== document) reject('OUTCOME_SCOPE_CHANGED');
    if (sample.reason === 'invalid-selector') reject('INVALID_OUTCOME');
    guard(await browser.meta());
    return sample;
  };
  const matches = sample => !sample.reason && sample.checks?.length === goal.checks.length &&
    sample.checks.every((row, i) => row.matched === true && row.text === goal.checks[i].text);
  const inspect = async () => {
    const scene = await browser.probe({ ...probe, ...(routeScope && { scope:routeScope }), includeBlockers: true, maxItems: 2 }, { plan:true });
    guard(scene);
    guard(await browser.meta());
    return scene;
  };
  const first = await read();
  if (performance.now() >= until) return { ...base, next: 'wait' };
  // Metadata alone is not a denial. On the one title recognized by the
  // browser's barrier diagnostic, check the real page even on a text match.
  const checked = before.title?.trim() === 'Access Denied' ? await inspect() : null;
  if (checked?.accessBarrier) return { ...base, next: 'stop', accessBarrier: checked.accessBarrier };
  if (matches(first)) {
    await pause(55, undefined, { signal });
    for (let i = 0; i < 2; i++) {
      if (performance.now() >= until || !matches(await read()) || performance.now() >= until) return { ...base, next: 'wait' };
    }
    const verified = goal.mode === 'state';
    return { ...base, next: verified ? 'done' : 'existing',
      proof: { ...proof, verified, existing: true, samples: 3, checks: first.checks.map(({ text }) => ({ matched: true, text })) } };
  }
  // Do not propose a gesture that beginOutcome would refuse, including
  // a pre-existing final check on a different or unidentified object.
  if (first.reason !== 'missing-scope' && (first.reason || first.checks?.length !== goal.checks.length ||
      first.checks.some(row => !row.matched && !['missing', 'hidden', 'different'].includes(row.reason)) ||
      goal.mode === 'change' && first.checks.at(-1).matched)) {
    return { ...base, next: 'inspect-goal' };
  }
  return { ...base, ...suggestion(checked || await inspect(), probe.queries, checkContext(probe.context)) };
}
