import { createHash } from 'node:crypto';
import { AGENT_PAGE_COMMANDS, sameDocument } from './operations-actions.mjs';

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
export function verifiedPageRead(reply, url) {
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
    proof.origin === new URL(url).origin && typeof read?.text === 'string' && read.text.trim().length > 0;
}

export function selectMode({ modePolicy = 'auto', mode, skillMode, intent, manualLock = false } = {}) {
  for (const value of [modePolicy, mode, skillMode].filter((value) => value !== undefined)) {
    if (!MODES.includes(value)) throw opsError('INVALID_MODE', 'Mode must be auto, batch or operations');
  }
  if (mode && mode !== 'auto') return { mode, reason: 'task-intent', ...(manualLock ? { automationPaused: true } : {}) };
  const requested = mode && mode !== 'auto' ? mode : skillMode && skillMode !== 'auto' ? skillMode :
    ['monitor', 'follow-up', 'waiting'].includes(intent) ? 'operations' : 'batch';
  if (modePolicy !== 'auto' && mode !== 'auto') return { mode: modePolicy, reason: 'profile-policy', ...(manualLock ? { automationPaused: true } : {}) };
  return { mode: requested, reason: skillMode && skillMode !== 'auto' ? 'skill-intent' : intent ? 'operational-intent' : 'script-default', ...(manualLock ? { automationPaused: true } : {}) };
}
export function validateAuthorization(value, now = Date.now()) {
  const requiresExpiry = value?.scope !== 'profile' || value?.expiresAt != null;
  if (!value || typeof value !== 'object' || !value.accountId || !Array.isArray(value.resourceIds) ||
      !value.resourceIds.length || !Array.isArray(value.origins) || !value.origins.length ||
      !Array.isArray(value.allowedActions) || !value.allowedActions.length ||
      requiresExpiry && (!Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= now)) {
    throw opsError('INVALID_AUTHORIZATION', 'Invalid account/resource/origin/action scope or expiry; strict identity requires a future expiry');
  }
  for (const origin of value.origins) {
    if (origin === '*' && value.scope === 'profile') continue;
    let valid = false; try { valid = new URL(origin).origin === origin && ['http:', 'https:'].includes(new URL(origin).protocol); } catch { /* invalid explicit origin */ }
    if (!valid) throw opsError('INVALID_AUTHORIZATION', 'Authorization origins must be exact HTTP URL origins');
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
    scope: 'profile', accountId: `profile:${profileId}`, resourceIds: ['*'], origins: ['*'], allowedActions: ['*'],
    expiresAt: null, ...value, scope: 'profile', accountId: `profile:${profileId}`
  }, now);
}
export function assertAuthorized(operation, request = {}, now = Date.now()) {
  const auth = operation.authorization;
  if (auth.revokedAt || Date.parse(auth.expiresAt) <= now) throw opsError('AUTHORIZATION_INACTIVE', 'Authorization expired or was revoked', 403);
  if (request.authorizationVersion !== undefined && request.authorizationVersion !== auth.version) throw opsError('AUTHORIZATION_CHANGED', 'Refresh authorization before continuing', 409);
  if (request.accountId && request.accountId !== auth.accountId) throw opsError('ACCOUNT_MISMATCH', 'Account is outside authorization', 403);
  if (request.resourceId && !scopeIncludes(auth.resourceIds, request.resourceId)) throw opsError('RESOURCE_NOT_AUTHORIZED', 'Resource is outside authorization', 403);
  if (request.origin && !scopeIncludes(auth.origins, request.origin)) throw opsError('ORIGIN_NOT_AUTHORIZED', 'Origin is outside authorization', 403);
  if (request.kind && !['observe', 'wait', 'tabs', 'select-tab', 'screenshot', 'reconcile', 'control', ...AGENT_PAGE_COMMANDS].includes(request.kind) &&
      !scopeIncludes(auth.allowedActions, request.kind)) throw opsError('ACTION_NOT_AUTHORIZED', `Action ${request.kind} is outside authorization`, 403);
  return auth;
}
