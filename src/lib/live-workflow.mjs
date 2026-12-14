import { fingerprint, opsError, scopeIncludes } from './operations-contracts.mjs';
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

// The CLI only sequences existing page primitives. The Manager remains the
// authority for each receipt, the live Profile and every pause or takeover.
export async function collectLivePages({ id, plan, request }) {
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
  const sessionGuard = { taskId: session.taskId, after: session.lastCommandId, collection: true };
  const step = async (commandId, payload, page) => {
    result.commandId = commandId;
    const { command } = await request(`${route}/commands?waitMs=30000&detail=full`, 'POST', {
      commandId, kind: 'batch', payload, sessionGuard,
      ...(page ? { pageId: page.pageId, pageVersion: page.pageVersion } : {})
    });
    if (command.status !== 'confirmed' || command.operationStatus !== 'running' || command.needsDecision ||
        command.unresolvedActionCount || command.manualLock || command.storageFailure || command.identityStatus?.warning) {
      result.needsDecision = true;
      result.reason = command.reason || command.identityStatus?.warning || (command.operationStatus !== 'running' ? command.operationStatus : command.status);
      return null;
    }
    sessionGuard.after = commandId;
    return command;
  };
  for (const [index, { url, selector }] of pages.entries()) {
    result.nextIndex = index;
    const navId = `${prefix}-${index}-open`, readId = `${prefix}-${index}-read`;
    try {
      const nav = await step(navId, { actions: [{ type: 'navigate', value: url, effect: false, expected: { url } }] });
      if (!nav) return result;
      if (nav.url !== url) return { ...result, reason: 'COLLECTION_DESTINATION_CHANGED', needsDecision: true };
      const read = await step(readId, { preconditions: [{ url }], actions: [{ type: 'read', target: { selector } }] }, nav);
      if (!read) return result;
      const text = read.result?.actions?.[0]?.text;
      if (read.url !== url || read.pageId !== nav.pageId || typeof text !== 'string' || !text.trim()) {
        return { ...result, reason: 'COLLECTION_READ_UNVERIFIED', needsDecision: true };
      }
      result.records.push({ index, commandId: readId, text: text.slice(0, 512), truncated: text.length > 512 || Boolean(read.result.actions[0].textContinuation) });
    } catch (error) {
      return { ...result, reason: error.code || 'COLLECTION_RECEIPT_UNAVAILABLE', needsDecision: true };
    }
  }
  return { ...result, status: 'completed', nextIndex: null };
}
