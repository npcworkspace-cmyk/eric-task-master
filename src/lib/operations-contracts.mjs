import { createHash } from 'node:crypto';
import { isReadCommand, sameDocument } from './operations-actions.mjs';
import { rowArtifact } from './structured-extract.mjs';

export const MODES = Object.freeze(['auto', 'batch', 'operations']);
export const scopeIncludes = (values, value) => Array.isArray(values) && (values.includes(value) || values.includes('*'));
export function opsError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const fingerprint = (value) => createHash('sha256').update(canonical(value)).digest('hex');

// One page is one durable checkpoint. A completed navigation alone, or text
// from a replaced document, must never advance the collection cursor.
export function verifiedPageRead(reply, url, rowSpec) {
  const rows = reply.result?.actions;
  if (!Array.isArray(rows) || rows.length !== 2) return false;
  const [navigation, read] = rows;
  const proof = reply.readProof;
  return reply.status === 'confirmed' && reply.url === url && !reply.needsDecision &&
    !reply.identityStatus?.warning && reply.identityStatus?.verified !== false &&
    !reply.result.observation?.accessBarrier && navigation?.status === 'confirmed' &&
    proof?.outcome === 'verified' && Boolean(read?.actionId && proof.pageId && proof.pageVersion) &&
    proof.actionId === read.actionId && proof.pageId === reply.pageId && sameDocument(proof.pageVersion, reply.pageVersion) &&
    (proof.urlHash === undefined || proof.urlHash === fingerprint(url)) &&
    proof.origin === new URL(url).origin && (rowSpec ?
      proof.urlHash === fingerprint(url) && rowArtifact(read?.artifact) && read.artifact.count === rowSpec.expectedRowsPerPage :
      typeof read?.text === 'string' && read.text.trim().length > 0);
}

export function selectMode({ modePolicy = 'auto', mode, skillMode, intent, manualLock = false } = {}) {
  for (const value of [modePolicy, mode, skillMode].filter((value) => value !== undefined)) {
    if (!MODES.includes(value)) throw opsError('INVALID_MODE', 'Mode must be auto, batch or operations');
  }
  if (mode && mode !== 'auto') return { mode, reason: 'task-intent', ...(manualLock ? { automationPaused: true } : {}) };
  const requested = skillMode && skillMode !== 'auto' ? skillMode :
    ['monitor', 'follow-up', 'waiting'].includes(intent) ? 'operations' : 'batch';
  if (modePolicy !== 'auto' && mode !== 'auto') return { mode: modePolicy, reason: 'profile-policy', ...(manualLock ? { automationPaused: true } : {}) };
  return { mode: requested, reason: skillMode && skillMode !== 'auto' ? 'skill-intent' : intent ? 'operational-intent' : 'script-default', ...(manualLock ? { automationPaused: true } : {}) };
}
const currentExpiry = (auth, now) => auth.scope === 'profile' && auth.expiresAt == null || Date.parse(auth.expiresAt) > now;

export function validateAuthorization(value, now = Date.now()) {
  if (!value || typeof value !== 'object' || !value.accountId || !Array.isArray(value.resourceIds) ||
      !value.resourceIds.length || !Array.isArray(value.origins) || !value.origins.length ||
      !Array.isArray(value.allowedActions) || !value.allowedActions.length ||
      !currentExpiry(value, now)) {
    throw opsError('INVALID_AUTHORIZATION', 'Invalid account/resource/origin/action scope or expiry; strict identity requires a future expiry');
  }
  for (const origin of value.origins) {
    if (origin === '*' && value.scope === 'profile') continue;
    const url = typeof origin === 'string' && URL.parse(origin);
    if (!url || url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) throw opsError('INVALID_AUTHORIZATION', 'Authorization origins must be exact HTTP URL origins');
  }
  if (typeof value.accountId !== 'string' || [...value.resourceIds, ...value.allowedActions].some((item) => typeof item !== 'string' || !item.trim() || item.length > 256)) throw opsError('INVALID_AUTHORIZATION', 'Account, resources and actions must be nonempty identifiers');
  if (value.limits) {
    for (const field of ['dailyMax', 'cooldownMs', 'maxPerMinute', 'maxChange', 'maxCumulativeChange', 'maxDataAgeMs']) if (value.limits[field] != null && (!Number.isFinite(value.limits[field]) || value.limits[field] < 0)) throw opsError('INVALID_AUTHORIZATION_LIMIT', `${field} must be a nonnegative finite number`);
    if (value.limits.fields && (!Array.isArray(value.limits.fields) || value.limits.fields.some((field) => typeof field !== 'string'))) throw opsError('INVALID_AUTHORIZATION_LIMIT', 'Allowed fields must be a list');
  }
  return structuredClone(value);
}
export function operationAuthorization(value, profileId, now = Date.now()) {
  if (value != null && (typeof value !== 'object' || Array.isArray(value))) throw opsError('INVALID_AUTHORIZATION', 'Optional authorization must be a JSON object');
  if (value?.scope === 'identity' || value?.accountId && value.scope !== 'profile') return validateAuthorization({ ...value, scope: 'identity' }, now);
  return validateAuthorization({
    resourceIds: ['*'], origins: ['*'], allowedActions: ['*'],
    expiresAt: null, ...value, scope: 'profile', accountId: `profile:${profileId}`
  }, now);
}
export function assertAuthorized(operation, request = {}, now = Date.now()) {
  const auth = operation.authorization;
  if (auth.revokedAt || !currentExpiry(auth, now)) throw opsError('AUTHORIZATION_INACTIVE', 'Authorization expired or was revoked', 403);
  if (request.authorizationVersion !== undefined && request.authorizationVersion !== auth.version) throw opsError('AUTHORIZATION_CHANGED', 'Refresh authorization before continuing', 409);
  if (request.accountId && request.accountId !== auth.accountId) throw opsError('ACCOUNT_MISMATCH', 'Account is outside authorization', 403);
  if (request.resourceId && !scopeIncludes(auth.resourceIds, request.resourceId)) throw opsError('RESOURCE_NOT_AUTHORIZED', 'Resource is outside authorization', 403);
  if (request.origin && !scopeIncludes(auth.origins, request.origin)) throw opsError('ORIGIN_NOT_AUTHORIZED', 'Origin is outside authorization', 403);
  if (request.kind && request.kind !== 'control' && !isReadCommand(request.kind) &&
      !scopeIncludes(auth.allowedActions, request.kind)) throw opsError('ACTION_NOT_AUTHORIZED', `Action ${request.kind} is outside authorization`, 403);
  return auth;
}

// Historical keys must remain comparable across operations and upgrades.
export function replyKey(action, original) {
  if (action.kind !== 'social.reply') return;
  const interaction = original?.interaction;
  if (!interaction || !['platform', 'communityId', 'postId', 'conversationId', 'replyToId'].every(key => typeof interaction[key] === 'string' && interaction[key])) {
    throw opsError('SOCIAL_CONTEXT_REQUIRED', 'Reply requires an inbound object identity', 403);
  }
  const text = original.expected?.text;
  if (typeof text !== 'string' || !text.trim()) throw opsError('SOCIAL_CONTENT_REQUIRED', 'Verify the approved exact reply', 403);
  return fingerprint({accountId:action.accountId, resourceId:action.resourceId, replyToId:interaction.replyToId, content:text.trim()});
}

const committed = item => ['initiated', 'confirmed', 'unknown'].includes(item.status);
export function assertUniqueReply(actions, key) {
  if (key && actions.some(item => item.socialInteractionKey === key && committed(item))) {
    throw opsError('SOCIAL_INTERACTION_DUPLICATE', 'The same reply target and content were already initiated', 409);
  }
}

const amount = value => typeof value === 'number' ? value :
  typeof value === 'string' && value.trim() ? Number(value) : NaN;
function adjustment(value) {
  const delta = Math.abs(amount(value.proposed) - amount(value.before));
  if (!Number.isFinite(delta)) throw opsError('ADJUSTMENT_LIMIT', 'A bounded change requires finite current and proposed values', 403);
  return delta;
}

function checkAdjustment(request, limits, time) {
  if (limits.fields && !limits.fields.includes(request.field)) throw opsError('FIELD_NOT_AUTHORIZED', 'Field is outside authorized changes', 403);
  if (limits.currency && request.currency !== limits.currency) throw opsError('CURRENCY_MISMATCH', 'Observed currency must match authorization', 403);
  if (limits.budgetType && request.budgetType !== limits.budgetType) throw opsError('BUDGET_TYPE_MISMATCH', 'Observed budget basis must match authorization', 403);
  const proposed = amount(request.proposed);
  if (!Number.isFinite(proposed) || limits.min != null && proposed < limits.min || limits.max != null && proposed > limits.max ||
      limits.maxChange != null && adjustment(request) > limits.maxChange) {
    throw opsError('ADJUSTMENT_LIMIT', 'Proposed value is outside authorized bounds', 403);
  }
  if (limits.maxDataAgeMs != null && !(time - Date.parse(request.dataAsOf) <= limits.maxDataAgeMs)) {
    throw opsError('DATA_TOO_OLD', 'Current measurement period is missing or stale', 403);
  }
}

export function assertActionLimits(operation, record, request, actions, time) {
  const {kind, actionId, effect, localReceipt} = request;
  const limits = operation.authorization.limits || {};
  const previous = actions.find(item => item.operationId === operation.id && item.actionId === actionId);
  if (previous && (previous.localReceipt || localReceipt === true || committed(previous)) ||
      localReceipt === true && operation.completedActionIds.includes(actionId)) {
    throw opsError('ACTION_ALREADY_INITIATED', 'Read back and reconcile this action; do not replay', 409);
  }
  if (kind === 'social.reply') {
    const original = record.envelope.payload?.actions?.find(item => item.actionId === actionId);
    const key = replyKey({...request, accountId:operation.authorization.accountId}, original);
    if (original.interaction.postId !== request.resourceId || request.observedReplyToId !== original.interaction.replyToId) {
      throw opsError('SOCIAL_OBJECT_MISMATCH', 'Reply target requires current page evidence for the approved inbound object', 403);
    }
    assertUniqueReply(actions, key);
  }
  if (kind === 'ads.adjust') checkAdjustment(request, limits, time);
  if (['delete', 'ownership', 'dns', 'mail-routing'].includes(kind) && limits.destructive !== true) {
    throw opsError('DESTRUCTIVE_NOT_AUTHORIZED', 'This configuration requires explicit destructive permission', 403);
  }
  const cumulative = kind === 'ads.adjust' && limits.maxCumulativeChange != null;
  const timed = effect !== false && (limits.maxPerMinute != null || limits.dailyMax != null || limits.cooldownMs);
  if (!cumulative && !timed) return;
  let minute = 0, day = 0, cooling = false, total = cumulative ? adjustment(request) : 0;
  for (const item of actions) {
    if (item.operationId !== operation.id || item.effect === false || !committed(item)) continue;
    if (cumulative && item.kind === kind) total += adjustment(item);
    if (!timed) continue;
    const age = time - Date.parse(item.startedAt || item.createdAt);
    if (age < 60_000) minute++;
    if (age < 86_400_000) day++;
    if (limits.cooldownMs && age < limits.cooldownMs) cooling = true;
  }
  if (cumulative && total > limits.maxCumulativeChange) throw opsError('CUMULATIVE_LIMIT', 'Cumulative adjustment limit exceeded', 403);
  if (timed && limits.maxPerMinute != null && minute >= limits.maxPerMinute) throw opsError('FREQUENCY_LIMIT', 'Authorized action frequency exceeded', 403);
  if (timed && limits.dailyMax != null && day >= limits.dailyMax) throw opsError('DAILY_LIMIT', 'Daily action limit reached', 403);
  if (cooling) throw opsError('ACTION_COOLDOWN', 'Authorized action cooldown has not elapsed', 403);
}
