import { setTimeout as pause } from 'node:timers/promises';
import { cleanInformationURL } from './agent-public-url.mjs';
import { sameDocument } from './operations-actions.mjs';
import { canonical } from './operations-contracts.mjs';
import { candidatesFor, lookAhead, only, publicText, validateMapPlan } from './map-plan.mjs';
export { mapQueries, validateMapPlan } from './map-plan.mjs';

// The Manager supplies authentic full receipts and serializes each send
// against the previous command ID. A stopped run never retries a gesture.
function stop(code) {
  throw Object.assign(Error(code), { code });
}
class ChoiceRequired extends Error {
  constructor(choices) {
    super('AMBIGUOUS_TARGET');
    this.choices = choices;
  }
}
const sceneOf = reply => reply.result.observation || reply.result;
function samePage(before, after, gesture) {
  if (!sameDocument(before, after)) return false;
  const from = before.split(':')[0], to = after.split(':')[0];
  // FastBrowser advances its action epoch once per successful act(), without
  // changing the document nonce. A passive observation cannot do so.
  return from === to || gesture && Number.isSafeInteger(Number(from)) && Number(from) + 1 === Number(to);
}
const hasWarnings = value => value?.warning || value?.warnings?.length || value?.siteWarnings?.length ||
  value?.needsDecision || value?.humanOwned || value?.automationPaused || value?.revoked;

function checkReceipt(reply, source, gesture = false) {
  if (!reply?.commandId || reply.status !== 'confirmed' || !reply.result || reply.reason || reply.error ||
      reply.operationStatus && reply.operationStatus !== 'running' || reply.pending || reply.pauseReason || reply.manualLock ||
      reply.storageFailure || reply.verificationLock || reply.fullReceiptRequired || reply.unresolvedActionCount ||
      reply.unresolvedActions?.length || reply.result.delivery?.doNotReplay || reply.result.priorDelivery ||
      reply.result.actions?.some(a => a.status && a.status !== 'confirmed')) {
    stop(reply?.reason || 'RECEIPT_UNCONFIRMED');
  }
  const scene = sceneOf(reply);
  if (reply.identityStatus?.scope !== 'profile' || reply.identityStatus.warning || reply.identityStatus.verified === false ||
      source.operationId && reply.operationId !== source.operationId || source.taskId && reply.taskId !== source.taskId) {
    stop('IDENTITY_UNVERIFIED');
  }
  if (reply.url !== source.url || !cleanInformationURL(reply.url) || reply.result.newTabs?.length ||
      reply.result.omittedTabs || ['new-tab', 'page-changed'].includes(reply.result.transition)) stop('UNEXPECTED_NAVIGATION');
  if (!reply.pageId || !reply.pageVersion || reply.pageId !== source.pageId || !samePage(source.pageVersion, reply.pageVersion, gesture) ||
      scene.pageId && (scene.pageId !== reply.pageId || scene.pageVersion !== reply.pageVersion || scene.url !== reply.url)) {
    stop('STALE_OBSERVATION');
  }
  if (scene.accessBarrier || scene.restricted || reply.result.readiness?.state === 'blocked') stop('ACCESS_BARRIER');
  if (scene.blockerPanel || scene.blockers?.includes('dialog') || scene.stability?.state === 'blocked') stop('PAGE_BLOCKED');
  if (scene.loading || scene.stability && scene.stability.state !== 'stable') stop('PAGE_UNSTABLE');
  if ([reply, reply.result, scene].some(hasWarnings) || scene.diagnosticScope || reply.result.progress) stop('INSPECTION_REQUIRED');
}

function checkSearch(reply) {
  const scene = sceneOf(reply);
  const { search, matches } = scene;
  // Entry probes may contain fewer ordinary scene items. Only the probe
  // search window (probeContinuation) describes the candidate universe.
  if (!Array.isArray(matches) || scene.pageId !== reply.pageId || scene.partialSearch !== false ||
      search?.from !== 0 || !Number.isSafeInteger(search.total) || search.to !== search.total ||
      scene.probeContinuation || !scene.items && scene.continuation || !Array.isArray(scene.blockers)) {
    stop('INCOMPLETE_PROBE');
  }
  return matches;
}

function groupAt(reply, index) {
  const group = checkSearch(reply)[index];
  if (group?.queryIndex !== index) stop('INCOMPLETE_PROBE');
  return group;
}

function readEvidence(reply, before, step) {
  const action = reply.result.actions[0], proof = reply.readProof;
  const text = action?.text?.trim();
  if (proof?.outcome !== 'verified' || proof.actionId !== action?.actionId || !action.actionId ||
      proof.origin !== new URL(before.url).origin || proof.pageId !== before.pageId || proof.pageVersion !== before.pageVersion ||
      before.pageVersion !== reply.pageVersion || !publicText(text, 512) || action.textTruncated ||
      action.textContinuation || step.expect !== undefined && step.expect !== text) stop('READ_UNVERIFIED');
  return text;
}

function choiceFrom(reply, step, ref) {
  const group = groupAt(reply, 0);
  const selection = candidatesFor(step, group);
  const row = selection.rows?.find(row => row.ref === ref);
  if (!row) stop('STALE_CHOICE');
  return { ...row, disambiguated: true };
}

function guardMap({ control, role, label, disambiguated }) {
  return { kind: control.kind, role, label, ...(disambiguated && { disambiguated: true }) };
}

// The graph can veto a route, not authorize one. In particular an old
// learned row must never be promoted into a current browser reference.
function checkMap(current, reply, row) {
  if (!current) return;
  if (current.commandId !== reply.commandId) stop('STALE_MAP');
  if (current.blocker === 'uncertain' || current.next === 'read-back-no-replay') stop('READ_BACK_NO_REPLAY');
  if (current.blocker && current.blocker !== 'covered' || current.type === 'dialog' ||
      ['human-review', 'verify-account', 'inspect-tabs', 'inspect-dialog'].includes(current.next)) stop('MAP_BLOCKED');
  if (!row) return;
  const position = sceneOf(reply).items?.findIndex(item => item.ref === row.ref);
  const control = current.controls?.find(item => item.row === position);
  if (control && (control.disabled || control.readonly || control.obstructed ||
      row.control && control.kind !== row.control.kind)) stop('CONTROL_BLOCKED');
}

// A matched lesson may save a redundant probe on a new execute call, but
// only against a full, stable entry scene. It cannot supply a missing name,
// choose between peers, relax a pointer check or substitute the result.
function hintedCandidate(step, reply, hint) {
  const scene = sceneOf(reply);
  if (!hint || hint.verified !== false || hint.requiresVerification !== true ||
      !Number.isSafeInteger(hint.query) || !Number.isSafeInteger(hint.candidate) ||
      scene.stability?.state !== 'stable' || !scene.items || !scene.matches?.[hint.query] ||
      !((step.type === 'read' && hint.technique === 'read-exact-name') ||
        (step.type === 'click' && hint.technique === 'verify-changed-record'))) return;
  const group = groupAt(reply, hint.query);
  const { row } = candidatesFor(step, group);
  if (row && !row.disambiguated && group.count === 1 && group.candidates[hint.candidate] === row) return row;
}

export async function runMapPlan({ plan, initial, send, choice, startIndex = 0, map }) {
  const { steps } = validateMapPlan(plan);
  let latest = initial, index = startIndex, attempted = false;
  let predictions = [];
  const verified = [];
  const finish = (status, details) => ({
    status, verified: status === 'verified', nextIndex: index, after: latest?.commandId,
    steps: verified, ...details, ...(map && { map: map() })
  });
  const seen = new Set([initial?.commandId]);
  const issue = async (kind, payload) => {
    if (seen.size > 48) stop('MAP_COMMAND_LIMIT');
    const before = latest;
    const { pageId, pageVersion } = before;
    const reply = await send({ kind, payload, pageId, pageVersion });
    if (!reply?.commandId || seen.has(reply.commandId)) stop('RECEIPT_UNCONFIRMED');
    seen.add(reply.commandId);
    latest = reply;
    checkReceipt(reply, before, kind === 'browse' && payload.actions[0].type !== 'read');
    checkMap(map?.(), reply);
    return reply;
  };
  const probe = async queries => {
    const result = await issue('probe', { queries, includeBlockers: true, maxItems: 4 });
    predictions = queries;
    return result;
  };
  const locate = async step => {
    const resume = index === startIndex && choice;
    const prior = latest;
    const queries = lookAhead(steps, index);
    let found;
    if (!resume && !predictions.length) {
      const hinted = hintedCandidate(step, latest, map?.()?.hint);
      if (hinted) return hinted;
    }
    if (!resume && predictions[0] === step.target) {
      found = candidatesFor(step, groupAt(latest, 0));
    }
    if (!found || found.reason === 'INCOMPLETE_PROBE' || found.reason === 'TARGET_NOT_FOUND') {
      await probe(queries);
      if (resume && latest.pageVersion !== prior.pageVersion) stop('STALE_CHOICE');
      found = candidatesFor(step, groupAt(latest, 0));
    }
    if (resume) {
      const pinned = choiceFrom(prior, step, choice.ref);
      const live = choiceFrom(latest, step, choice.ref);
      if (canonical(pinned) !== canonical(live)) stop('STALE_CHOICE');
      return live;
    }
    if (found.choices) throw new ChoiceRequired(found.choices);
    if (!found.row) stop(found.reason);
    return found.row;
  };

  const browse = async (action, queries, extra = {}) => {
    const before = latest;
    const read = action.type === 'read';
    checkMap(map?.(), before, extra.row);
    if (!read) action.guardMap = guardMap(extra.row);
    const expected = action.expected;
    if (!read) attempted = true;
    const reply = await issue('browse', {
      preconditions: [{ url: initial.url, target: action.target, state: read ? 'visible' : 'actionable' }, ...(extra.guards || [])],
      ...(extra.change && { stopConditions: [expected] }),
      actions: [action], ...(expected && { verify: [expected] }),
      nextProbe: { queries }, timeoutMs: 6000
    });
    predictions = queries;
    const { actions, verification, observation } = reply.result;
    if (observation?.stability?.state !== 'stable') stop('PAGE_UNSTABLE');
    checkSearch(reply);
    if (actions?.length !== 1 || !actions[0]?.actionId) stop('RECEIPT_UNCONFIRMED');
    if (read) return readEvidence(reply, before, steps[index]);
    if (actions[0].status !== 'confirmed' || actions[0].expectedMatched !== true || verification?.matched !== true ||
        verification.groupMatched !== true || verification.businessResultVerified !== false) stop('RESULT_UNVERIFIED');
  };

  try {
    checkReceipt(initial, initial);
    checkMap(map?.(), initial);
    if (!Number.isSafeInteger(index) || index < 0 || index >= steps.length || index && !choice ||
        choice !== undefined && (!only(choice, ['ref', 'after']) || choice.after !== initial.commandId ||
          !/^r[0-9]+$/u.test(choice.ref))) stop('STALE_CHOICE');
    if (choice) choiceFrom(initial, steps[index], choice.ref);
    // begin without a plan predicts words from the goal. An entry receipt
    // carries query indexes, not the terms: reuse only an actual exact hit.
    const scene = sceneOf(initial);
    if (!choice && initial.commandId === 'open-page' && scene.stability?.state === 'stable' && scene.matches &&
        groupAt(initial, 0).candidates.some(r => r.match === 'exact' && r.label === steps[index].target)) {
      predictions = [steps[index].target];
    }
    for (; index < steps.length; index++) {
      attempted = false;
      const step = steps[index];
      const row = await locate(step);
      const target = { ref: row.ref };
      const next = lookAhead(steps, index + 1);
      if (!next.length) next.push(step.target);
      const record = { index, type: step.type };
      if (step.type === 'read') {
        record.text = await browse({ type: 'read', target }, next, { row });
      } else if (step.type === 'click') {
        const expected = { target: { text: step.expect }, text: step.expect, state: 'visible', url: initial.url };
        if (next.length < 6 && !next.includes(step.expect)) next.push(step.expect);
        await browse({ type: 'click', target, expected }, next, { row, change: true });
      } else {
        const autocomplete = step.type === 'autocomplete';
        const expected = { target, value: step.value, state: 'visible', url: initial.url };
        const value = step.type === 'select' ? { value: step.value } : step.value;
        const queries = autocomplete ? lookAhead(steps, index + 1, [step.target, step.option]) : next;
        await browse({ type: step.type === 'select' ? 'select' : 'fill', target, value, expected }, queries, { row });
        if (autocomplete) {
          record.fillCommandId = latest.commandId;
          const optionStep = { type: 'option', target: step.option };
          let offered = candidatesFor(optionStep, groupAt(latest, 1));
          if (offered.reason === 'TARGET_NOT_FOUND') {
            const condition = { target: { role: 'option', name: step.option }, state: 'visible', url: initial.url };
            if ((await issue('wait', { condition, timeoutMs: 1500, pollMs: 60 })).result.matched !== true) stop('OPTION_NOT_FOUND');
            offered = candidatesFor(optionStep, groupAt(await probe(queries), 1));
          }
          if (!offered.row) stop('OPTION_UNVERIFIED');
          const version = latest.pageVersion;
          await pause(40);
          await probe(queries);
          const input = groupAt(latest, 0).candidates.find(item => item.ref === row.ref);
          const option = candidatesFor(optionStep, groupAt(latest, 1)).row;
          if (latest.pageVersion !== version || !input || !candidateStillMatches(step, input, row) ||
              !option || offered.row.ref !== option.ref || !input.control.controls?.includes(option.ref) ||
              !option.control.dependsOn?.includes(input.ref)) stop('OPTION_UNVERIFIED');
          const selected = { ...expected, value: step.option };
          await browse({ type: 'click', target: { ref: option.ref }, expected: selected }, next, {
            row: option, guards: [expected, { target: { ref: option.ref }, text: step.option }], change: true
          });
        }
      }
      verified.push({ ...record, commandId: latest.commandId, verified: true });
    }
    return finish('verified');
  } catch (error) {
    // Only a locally bound candidate set can create a resume token. A
    // transport error with a similarly named field is not a fresh probe.
    if (error instanceof ChoiceRequired && !attempted) {
      return finish('choice-required', { reason: 'AMBIGUOUS_TARGET', choices: error.choices });
    }
    const reason = typeof error?.code === 'string' && /^[A-Z_0-9]{1,72}$/u.test(error.code) ? error.code : 'RECEIPT_UNAVAILABLE';
    return finish('stopped', { reason, ...(attempted || reason === 'READ_BACK_NO_REPLAY' ||
      latest?.status === 'unknown' || latest?.result?.delivery?.doNotReplay ? { doNotReplay: true } : {}) });
  }
}

function candidateStillMatches(step, input, prior) {
  return input.match === 'exact' && input.label === step.target && input.role === prior.role &&
    !input.pointer && input.context === prior.context && input.control?.kind === prior.control.kind &&
    input.control.expanded !== false;
}
