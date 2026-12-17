import { randomUUID } from 'node:crypto';
import { fingerprint } from '../lib/operations-contracts.mjs';
import { actionHasEffect, sameDocument, validateAgentActionShape } from '../lib/operations-actions.mjs';
import { loadDropFiles } from './agent-file-drop.mjs';

const kinds = new Set(['click', 'fill', 'type', 'key', 'select', 'set-checked', 'paste-image', 'paste-content', 'drop-files']);
const fail = (code, message) => Object.assign(new Error(message), { code });

function approvedShape(action) {
  if (!action || !kinds.has(action.type) || !actionHasEffect(action) || !action.target ||
      action.target.x !== undefined || !action.expected) {
    throw fail('PREFLIGHT_ACTION_REQUIRED', 'Preflight binds one explicit effect, a DOM target, and a positive result check');
  }
  validateAgentActionShape(action);
  // Lifecycle identifiers are allocated by the Agent/Manager at submission.
  // All business behavior, including value, expected result and target, is
  // covered. The digest is never returned or written to a receipt.
  const { actionId, preflightId, effect, ...rest } = action;
  return fingerprint({ ...rest, effect: true });
}

function requireCurrent(approved, fresh) {
  if (approved.pageId !== fresh.pageId || !sameDocument(approved.pageVersion, fresh.pageVersion) ||
      approved.url !== fresh.url || approved.resourceId !== fresh.resourceId ||
      approved.accountId !== fresh.accountId || approved.authorizationVersion !== fresh.authorizationVersion) {
    throw fail('PREFLIGHT_STALE', 'The approved page, record, or permission changed; prepare the action again');
  }
}

export function createAgentActionProof({ now = Date.now } = {}) {
  const pending = new Map();
  return {
    async prepare({ action, guards, context, pin, verify, refresh, checkExpected }) {
      const digest = approvedShape(action);
      if (!Array.isArray(guards) || guards.length < 1 || guards.length > 8) {
        throw fail('PREFLIGHT_GUARDS_REQUIRED', 'Provide one to eight exact conditions proving the intended row or control');
      }
      if (!await verify(guards)) throw fail('PREFLIGHT_GUARD_CHANGED', 'The target identity conditions did not match');
      if (checkExpected && await checkExpected(action.expected) === true) {
        requireCurrent(context, await refresh());
        if (!await verify(guards)) throw fail('PREFLIGHT_GUARD_CHANGED', 'The target identity changed while checking the existing result');
        return { preflightId: null, pageId: context.pageId, pageVersion: context.pageVersion,
          matchedGuards: guards.length, dispatched: false, outcome: 'already-satisfied' };
      }
      const target = await pin(action.target);
      const dropSignature = action.type === 'drop-files' ? (await loadDropFiles(action.value, { payload: false })).signature : undefined;
      requireCurrent(context, await refresh());
      if (!await verify(guards)) throw fail('PREFLIGHT_GUARD_CHANGED', 'The target changed while it was being bound');
      const id = `proof_${randomUUID().replaceAll('-', '')}`;
      const at = now(), expiresAt = at + 30_000;
      for (const [key, item] of pending) if (item.expiresAt <= at) pending.delete(key);
      while (pending.size >= 16) pending.delete(pending.keys().next().value);
      pending.set(id, { digest, target, context: {...context}, guards: structuredClone(guards), expiresAt, dropSignature });
      return { preflightId: id, expiry: new Date(expiresAt).toISOString(), pageId: context.pageId,
        pageVersion: context.pageVersion, matchedGuards: guards.length, dispatched: false };
    },
    async consume({ action, context, verify }) {
      const id = action.preflightId;
      const entry = pending.get(id);
      if (!entry || entry.expiresAt <= now()) {
        pending.delete(id);
        throw fail('PREFLIGHT_EXPIRED', 'Preflight is missing, expired, or already consumed');
      }
      // Even a rejected use invalidates this review. Never silently re-arm.
      pending.delete(id);
      if (approvedShape(action) !== entry.digest) throw fail('PREFLIGHT_ACTION_CHANGED', 'The proposed effect differs from the rehearsed action');
      requireCurrent(entry.context, context);
      if (!await verify(entry.guards)) throw fail('PREFLIGHT_GUARD_CHANGED', 'The intended target changed; nothing was dispatched');
      if (entry.dropSignature && entry.dropSignature !== (await loadDropFiles(action.value, { payload: false })).signature) {
        throw fail('DROP_FILE_CHANGED', 'Selected file contents differ from the rehearsed files; nothing was dispatched');
      }
      const recheck = fresh => {
        if (now() >= entry.expiresAt) throw fail('PREFLIGHT_EXPIRED', 'Preflight expired before dispatch');
        requireCurrent(entry.context, fresh);
      };
      recheck(context);
      return { target: entry.target, guards: entry.guards, context: {...entry.context},
        ...(entry.dropSignature ? { dropSignature: entry.dropSignature } : {}), recheck };
    },
    clear() { pending.clear(); }
  };
}
