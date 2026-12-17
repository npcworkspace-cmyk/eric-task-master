import { fingerprint } from './operations-contracts.mjs';

// Entry scenes can omit ordinary rows. Only the query window establishes
// whether every matching candidate was considered.
export function completeSearch(scene) {
  const search = scene?.search;
  return Array.isArray(scene?.matches) && Array.isArray(scene.blockers) && scene.partialSearch === false &&
    search?.from === 0 && Number.isSafeInteger(search.total) && search.total >= 0 && search.to === search.total &&
    !scene.probeContinuation && (Array.isArray(scene.items) || scene.items == null && !scene.continuation);
}

export function completeGroup(group) {
  return Array.isArray(group?.candidates) && !group.truncated && group.count === group.candidates.length;
}

export function restricted(item) {
  return item.private || item.dataPrivate || item.sensitive || Object.hasOwn(item, 'data-private') ||
    ['password', 'file', 'email', 'hidden'].includes(item.control?.kind) ||
    [item.name, item.text, item.value].some(v => typeof v === 'string' && /redacted/iu.test(v));
}

export function verifiedRead(reply, actionId) {
  const { readProof: proof, url, pageId, pageVersion } = reply;
  return !!actionId && proof?.outcome === 'verified' && proof.actionId === actionId &&
    proof.origin === new URL(url).origin && proof.pageId === pageId && proof.pageVersion === pageVersion &&
    (proof.urlHash === undefined || proof.urlHash === fingerprint(url));
}
