import { fingerprint, opsError, scopeIncludes, verifiedPageRead } from './operations-contracts.mjs';
import { sameDocument } from './operations-actions.mjs';
import { redactSensitiveText } from './redaction.mjs';
import { entrySearch } from '../runtime/agent-probe.mjs';

function pageUrl(value) {
  let url;
  try { if (typeof value === 'string' && value.length <= 4096) url = new URL(value); } catch { /* invalid below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      redactSensitiveText(url.href) !== url.href) {
    throw opsError('INVALID_OPEN_URL', 'Use an HTTP(S) page URL without credentials or secrets');
  }
  return url;
}

export async function openLivePage({ url, body, start, request, detail, waitMs }) {
  const page = pageUrl(url);
  if (body.openProbe !== undefined) entrySearch(body.openProbe);
  const scope = body.authorization;
  if (scope?.scope === 'identity' || (scope?.accountId && scope.scope !== 'profile')) {
    throw opsError('STRICT_BOOTSTRAP_REQUIRED', 'Use ops start and observe for an identity-scoped session');
  }
  if (scope?.origins && !scopeIncludes(scope.origins, page.origin) ||
      scope?.allowedActions && !scopeIncludes(scope.allowedActions, 'navigate') ||
      scope?.resourceIds && !scopeIncludes(scope.resourceIds, page.href)) {
    throw opsError('OPEN_OUT_OF_SCOPE', 'The first page is outside the supplied authorization');
  }
  const { operation } = await start();
  const id = operation.id || operation.operationId;
  const commandId = 'open-page';
  try {
    const { command } = await request(`/v1/operations/${id}/commands?waitMs=${waitMs}&detail=${detail}`, 'POST', {
      commandId, sessionGuard: { taskId: operation.taskId, after: null }, kind: 'batch',
      payload: { actions: [{ type: 'navigate', effect: false, value: page.href }],
        ...(body.openProbe !== undefined && {openProbe:body.openProbe}) }
    });
    return { ...command, id, taskId: operation.taskId, profileName: operation.profileName,
      ...(operation.profileDispatch ? { profileDispatch: operation.profileDispatch } : {}),
      browserSelection: operation.browserSelection, mode: operation.mode, commandId };
  } catch (error) {
    error.details = { ...error.details, operationId: id, taskId: operation.taskId, commandId };
    error.nextAction = `Inspect ops handoff ${id} before continuing. Stop this session when done.`;
    throw error;
  }
}

// Foreground and scheduled collection share one guarded command per page.
// The transport only delivers the command; it never decides what to commit.
export function createPageReader({ operationId, taskId, after = null, send }) {
  if (!taskId) throw opsError('INVALID_SESSION_GUARD', 'A collection requires a bound task', 409);
  const issue = async (commandId, payload, page, final = false) => {
    const reply = await send({
      commandId, kind: 'batch', payload, sessionGuard: { taskId, after, collection: true },
      ...(page && { pageId: page.pageId, pageVersion: page.pageVersion })
    });
    if (reply?.commandId !== commandId || (reply.taskId !== undefined && reply.taskId !== taskId) ||
        (reply.operationId !== undefined && reply.operationId !== operationId)) {
      throw opsError('COLLECTION_RECEIPT_MISMATCH', 'Inspect the original collection command', 409);
    }
    // A scheduled operation can reach its exact run cap after committing
    // the last read. Never resume it or accept a different pause reason.
    const atCap = final && reply.operationStatus === 'paused' && reply.pauseReason?.code === 'OPERATION_BUDGET_EXCEEDED';
    const blocked = reply.storageFailure && 'STORAGE_FAILURE' || reply.manualLock && 'MANUAL_TAKEOVER' ||
      reply.unresolvedActionCount && 'RECONCILIATION_REQUIRED' || reply.result?.observation?.accessBarrier && 'ACCESS_BARRIER' ||
      reply.identityStatus?.warning || reply.identityStatus?.verified === false && 'IDENTITY_UNVERIFIED' ||
      reply.needsDecision && 'DECISION_REQUIRED';
    if (blocked || reply.status !== 'confirmed' || (reply.operationStatus !== 'running' && !atCap)) {
      const reason = reply.reason || reply.identityStatus?.reason || blocked || reply.pauseReason?.code ||
        (reply.operationStatus !== 'running' ? reply.operationStatus : reply.status);
      throw opsError(reason || 'COLLECTION_READ_FAILED', 'Inspect the original operation receipt', 409);
    }
    after = commandId;
    return reply;
  };
  return async ({ url, selector }, commandId, { legacyNavigationId, final = false } = {}) => {
    const navigate = { type: 'navigate', value: url, effect: false };
    const read = { type: 'read', target: { selector } };
    let row;
    if (!legacyNavigationId) {
      const reply = await issue(commandId, { collectPage: true, actions: [navigate, read] }, null, final);
      if (verifiedPageRead(reply, url)) row = reply.result.actions[1];
    } else {
      // Only older Managers and strict identity sessions use two commands.
      const nav = await issue(legacyNavigationId, { actions: [{ ...navigate, expected: { url } }] });
      if (nav.url !== url) throw opsError('COLLECTION_DESTINATION_CHANGED', 'Navigation changed the destination', 409);
      const reply = await issue(commandId, { preconditions: [{ url }], actions: [read] }, nav);
      const readback = reply.result?.actions?.[0], proof = reply.readProof;
      // Old Managers may omit readProof. Never accept a contradictory one.
      if (reply.url === url && reply.pageId === nav.pageId && nav.pageVersion && sameDocument(reply.pageVersion, nav.pageVersion) &&
          (!proof || proof.outcome === 'verified' && proof.pageId === nav.pageId && proof.actionId === readback?.actionId &&
            sameDocument(proof.pageVersion, nav.pageVersion) && proof.origin === new URL(url).origin &&
            (proof.urlHash === undefined || proof.urlHash === fingerprint(url)))) row = readback;
    }
    if (typeof row?.text !== 'string' || !row.text.trim()) throw opsError('COLLECTION_READ_UNVERIFIED', 'No verified text; inspect the original receipt', 409);
    return { commandId, text: row.text.slice(0, 512), truncated: row.text.length > 512 || Boolean(row.textContinuation) };
  };
}

export async function collectLivePages({ id, plan, request, send }) {
  if (!Array.isArray(plan?.pages) || !plan.pages.length || plan.pages.length > 40 ||
      Object.keys(plan).some(key => !['pages', 'key'].includes(key)) ||
      typeof plan.key !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(plan.key)) {
    throw opsError('INVALID_COLLECTION_PLAN', 'Supply a stable key and 1–40 explicit read-only pages');
  }
  const pages = plan.pages.map(page => {
    if (typeof page?.selector !== 'string' || !page.selector.trim() || page.selector.length > 512 ||
        Object.keys(page).some(key => !['url', 'selector'].includes(key))) {
      throw opsError('INVALID_COLLECTION_PAGE', 'Each page needs only url and selector');
    }
    return { url: pageUrl(page.url).href, selector: page.selector };
  });
  const route = `/v1/operations/${encodeURIComponent(id)}`;
  const prefix = `collect-${plan.key}-${fingerprint(pages).slice(0, 20)}`;
  const result = { operationId: id, key: plan.key, status: 'partial', total: pages.length, records: [] };
  const { result: { sessions: [session] } } = await request('/v1/agent/handoff?id=' + encodeURIComponent(id));
  if (session.next !== 'observe' || session.collectionBlocked) return {
    ...result, reason: session.next !== 'observe' ? session.next : 'LIVE_READ_REQUIRED', nextIndex: 0, needsDecision: true,
    ...(session.collectionBlocked && { recovery: session.collectionBlocked })
  };
  const readPage = createPageReader({ operationId: id, taskId: session.taskId, after: session.lastCommandId,
    send: async body => {
      result.commandId = body.commandId;
      const { command } = send ? await send(body) : await request(`${route}/commands?waitMs=30000&detail=full`, 'POST', body);
      return command;
    } });
  for (const [index, page] of pages.entries()) {
    result.nextIndex = index;
    try {
      const legacyNavigationId = session.collectionBatch === true ? undefined : `${prefix}-${index}-open`;
      const record = await readPage(page, `${prefix}-${index}-read`, { legacyNavigationId });
      result.records.push({ index, ...record });
    } catch (error) {
      return { ...result, reason: error.code || 'COLLECTION_RECEIPT_UNAVAILABLE', needsDecision: true,
        ...(error.details?.doNotReplay && {doNotReplay:true}) };
    }
  }
  return { ...result, status: 'completed', nextIndex: null };
}
