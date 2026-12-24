import { safeOperationsValue } from '../lib/operations-store.mjs';
import { assertAuthorized, assertActionLimits, assertUniqueReply, replyKey, fingerprint, opsError, verifiedPageRead } from '../lib/operations-contracts.mjs';
import { actionHasEffect, MAX_BATCH_ACTIONS, sameDocument, isLocalReceipt, isReadCommand } from '../lib/operations-actions.mjs';
import { validateTransport } from './single-send-transport.mjs';

function localReceiptAction(record, actionId, kind) {
  const original = record?.envelope.kind === 'batch' && record.envelope.payload?.actions?.find((item) => item.actionId === actionId);
  if (!record?.delivered || !isLocalReceipt(original) || kind !== (original.kind || original.type)) throw opsError('INVALID_LOCAL_RECEIPT', 'Local receipts require an originally reserved non-effect primitive', 409);
  return original;
}
function documentEpoch(pageVersion) {
  const parts = typeof pageVersion === 'string' ? pageVersion.split(':') : [];
  return parts.length >= 3 ? parts.slice(1, -1).join(':') : null;
}

// One reserved command, one transaction. Handlers can describe post-commit
// work, but never send browser commands, forward traffic or publish hints.
export function createWorkerReceipts({ store, update, now, timestamp, addEvent, notify, unresolved,
  checkBudget, pausedRejection, rejectAfterPersistence, operationMap, onBrowseReceipt, runtimeMetrics, mapCommits }) {
  const transitions = {
    'authorize'(data, operation, record, payload) {
      if (payload.localReceipt === true) localReceiptAction(record, payload.actionId, payload.kind);
      const readOnlyControl = payload.kind === 'control' && payload.effect === false && !payload.actionId && record?.envelope.kind === 'control' && record.envelope.payload?.action === 'acknowledge-dialog';
      const background = payload.backgroundRead === true && payload.effect === false && isReadCommand(payload.kind) && ['observe', 'wait'].includes(record?.envelope.kind) && record.status === 'confirmed' && !payload.actionId && payload.proposed === undefined && payload.primitive === undefined;
      const preparation = payload.effect === false && record?.envelope.kind === 'batch' && record.envelope.payload.actions.some((item) => item.actionId === payload.actionId && !actionHasEffect(item));
      if (!record || record.status !== 'pending' && !background) throw opsError('COMMAND_NOT_RESERVED', 'Command has no active durable reservation', 409);
      if ((record.envelope.payload?.collectPage || record.envelope.kind === 'extract' &&
          ['rows-preview', 'rows-finalize'].includes(record.envelope.payload.mode)) &&
          (operation.status !== 'running' || operation.manualLock || operation.verificationLock)) {
        throw opsError('LIVE_SESSION_CHANGED', 'Collection interrupted; inspect the current session', 409);
      }
      if (operation.status !== 'running' && (background || !(isReadCommand(payload.kind) || readOnlyControl || preparation && operation.status === 'reconcile-required') || !['paused', 'reconcile-required'].includes(operation.status))) throw opsError('OPERATION_NOT_RUNNING', 'Operation is paused or requires reconciliation', 409);
      const authorization = assertAuthorized(operation, payload, now());
      if (operation.manualLock && !(isReadCommand(payload.kind) || readOnlyControl)) throw opsError('MANUAL_TAKEOVER', 'Manual takeover prevents automated effects', 409);
      if (!(isReadCommand(payload.kind) || readOnlyControl || preparation) && payload.primitive !== 'navigate' && (!payload.accountId || !payload.resourceId || !payload.origin)) throw opsError('IDENTITY_EVIDENCE_REQUIRED', 'An effect needs account/resource/origin context', 403);
      if (!isReadCommand(payload.kind) && !readOnlyControl) assertActionLimits(operation, record, payload, data.actions, now());
      return { authorization, mode: operation.mode, operationId: operation.id, takeover: operation.manualLock };
    },
    'action'(data, operation, record, payload) {
      if (!record) throw opsError('COMMAND_NOT_RESERVED', 'Action command was not reserved', 409);
      if (!payload.actionId || !['prepared', 'initiated', 'confirmed', 'unknown', 'failed'].includes(payload.status)) throw opsError('INVALID_ACTION_RECORD', 'Action needs id and valid status');
      let action = data.actions.find((item) => item.operationId === operation.id && item.actionId === payload.actionId);
      if (!action) {
        if (payload.status !== 'prepared') throw opsError('INVALID_ACTION_TRANSITION', 'Action must be prepared before initiation', 409);
        const original = record.envelope.payload?.actions?.find((item) => item.actionId === payload.actionId);
        if (!original) throw opsError('ACTION_NOT_RESERVED', 'Action must belong to the original reserved group', 409);
        action = { ...safeOperationsValue(payload), expected: original.expected || null, effect: original.effect !== false, interaction: original.interaction || null, transport: original.transport || null,
          operationId: operation.id, authorizationVersion: operation.authorization.version, createdAt: timestamp(now) };
        const key = replyKey(action, original);
        if (key) action.socialInteractionKey = key;
        data.actions.push(action);
      } else {
        const next = { prepared: ['initiated', 'failed'], initiated: ['confirmed', 'unknown', 'failed'], unknown: [], confirmed: [], failed: [] }[action.status];
        if (!next?.includes(payload.status)) throw opsError('INVALID_ACTION_TRANSITION', 'Action transition or replay rejected', 409);
        if (payload.status === 'initiated') {
          assertAuthorized(operation, payload, now());
          if (operation.status !== 'running' && !(operation.status === 'reconcile-required' && action.effect === false) || operation.manualLock) throw opsError('MANUAL_TAKEOVER', 'Operation is not authorized for automated effects', 409);
          assertUniqueReply(data.actions, action.socialInteractionKey);
        }
        Object.assign(action, safeOperationsValue(payload), { operationId: operation.id, expected: action.expected, interaction: action.interaction, effect: action.effect, socialInteractionKey: action.socialInteractionKey,
          kind: action.kind, accountId: action.accountId, resourceId: action.resourceId, proposed: action.proposed, before: action.before, businessKey: action.businessKey, transport: action.transport, transportForward: action.transportForward,
          ...(action.transport ? { pageId: action.pageId, pageVersion: action.pageVersion } : {}) });
      }
      action.updatedAt = timestamp(now);
      if (action.status === 'initiated') action.startedAt = timestamp(now);
      if (action.status === 'confirmed') { action.confirmedAt = timestamp(now); operation.completedActionIds.push(action.actionId); }
      if (action.status === 'unknown') addEvent(data, operation, { type: 'write-result-unknown', priority: 'safety', dedupeKey: `unknown:${action.actionId}`, summary: 'External effect needs readback reconciliation', actionId: action.actionId });
      return action;
    },
    'verification'(data, operation, record, payload) {
      if (!record || record.status !== 'pending' || !record.delivered ||
          typeof payload.requestId !== 'string' || !/^verification_[a-f0-9-]+$/u.test(payload.requestId) ||
          typeof payload.pageId !== 'string' || typeof payload.origin !== 'string') {
        throw opsError('VERIFICATION_RECEIPT_INVALID', 'Verification requires the reserved current Agent command');
      }
      assertAuthorized(operation, { origin: payload.origin, authorizationVersion: payload.authorizationVersion }, now());
      const handoff = operation.runtimeOptions?.windowMode === 'handoff';
      if (payload.phase === 'requested' && (record.envelope.kind === 'verification-request' ||
          handoff && ['batch', 'observe', 'probe', 'find'].includes(record.envelope.kind))) {
        if (operation.status !== 'running' || operation.manualLock || operation.verificationLock) {
          throw opsError('VERIFICATION_ALREADY_LOCKED', 'This operation is already locked or not running');
        }
        operation.verificationLock = { requestId: payload.requestId, pageId: payload.pageId, origin: payload.origin, at: timestamp(now) };
        operation.manualLock = true;
        operation.status = 'paused';
        operation.pauseReason = 'human-verification';
        addEvent(data, operation, { type: 'verification.requested', dedupeKey: payload.requestId,
          priority: 'high', summary: 'Human verification is required; automated effects are locked' });
      } else if (payload.phase === 'handback' && ['verification-wait', 'verification-handback'].includes(record.envelope.kind)) {
        const lock = operation.verificationLock;
        const proof = payload.receipt;
        if (operation.status !== 'paused' || !lock || lock.requestId !== payload.requestId || lock.pageId !== payload.pageId ||
            lock.origin !== payload.origin || proof?.requestId !== lock.requestId || proof?.pageId !== lock.pageId ||
            proof?.origin !== lock.origin || !(handoff ? record.envelope.kind === 'verification-handback' &&
              record.envelope.payload.userConfirmed === true && proof?.method === 'verified-handback' :
              ['verified-observation', 'verified-handback', 'human-confirmed'].includes(proof?.method))) {
          throw opsError('VERIFICATION_HANDOFF_MISMATCH', 'Handback did not verify the original locked task boundary');
        }
        operation.verificationLock = null;
        operation.manualLock = false;
        operation.status = data.actions.some((item) => item.operationId === operation.id && unresolved(item)) ? 'reconcile-required' : 'running';
        operation.pauseReason = operation.status === 'running' ? null : 'unverified-effect';
        addEvent(data, operation, { type: 'verification.completed', dedupeKey: `${payload.requestId}:done`,
          summary: 'Verification handback was acknowledged; a fresh observation is required before input', payload: safeOperationsValue(proof) });
      } else throw opsError('VERIFICATION_RECEIPT_INVALID', 'Verification receipt does not match its reserved command');
      operation.updatedAt = timestamp(now);
      return { acknowledged: true };
    },
    'transport-forward'(data, operation, record, payload) {
      if (!operation.singleSendTransport || operation.browserSelection?.kind !== 'profile' || operation.status !== 'running' || operation.manualLock || !record || record.status !== 'pending') throw opsError('TRANSPORT_NOT_AUTHORIZED', 'Single-send forwarding requires the live explicitly opted-in owned operation', 409);
      checkBudget(operation);
      const original = record.envelope.payload?.actions?.find((item) => item.actionId === payload.actionId);
      const action = data.actions.find((item) => item.operationId === operation.id && item.actionId === payload.actionId && item.commandId === payload.commandId);
      if (!original || original.effect === false || !action || action.status !== 'initiated' || action.transportForward) throw opsError('TRANSPORT_FORWARD_ALREADY_CONSUMED', 'Forwarding requires the original durably initiated action and an unused budget', 409);
      const guard = validateTransport(original.transport, { origins: operation.authorization.origins });
      assertAuthorized(operation, { ...payload, kind: action.kind }, now());
      if (payload.accountId !== action.accountId || payload.resourceId !== action.resourceId || payload.pageId !== action.pageId || payload.pageId !== record.envelope.pageId || action.kind !== (original.kind || original.type) ||
          !documentEpoch(action.pageVersion) || documentEpoch(action.pageVersion) !== documentEpoch(record.envelope.pageVersion) || documentEpoch(action.pageVersion) !== documentEpoch(payload.pageVersion) ||
          payload.url !== guard.url || payload.origin !== new URL(guard.url).origin || payload.method !== 'POST' || payload.bodySha256 !== guard.bodySha256 || !Number.isSafeInteger(payload.bodyBytes) || payload.bodyBytes < 2 || payload.bodyBytes > guard.maxBodyBytes || action.authorizationVersion !== operation.authorization.version) throw opsError('TRANSPORT_BINDING_MISMATCH', 'Forward metadata does not match original page/account/resource/body authorization', 403);
      action.transportForward = { at: timestamp(now), url: guard.url, method: 'POST', bodySha256: payload.bodySha256, bodyBytes: payload.bodyBytes, pageId: payload.pageId, pageVersion: payload.pageVersion, authorizationVersion: operation.authorization.version };
      return { acknowledged: true, authorization: operation.authorization, transportForward: action.transportForward };
    },
    'dialog-acknowledgement'(data, operation, record, payload) {
      if (!record || record.status !== 'pending' || record.envelope.kind !== 'control' || record.envelope.payload?.action !== 'acknowledge-dialog' ||
          typeof payload.reason !== 'string' || !payload.reason.trim() || record.envelope.payload.reason !== payload.reason ||
          record.envelope.pageId !== payload.pageId || record.envelope.pageVersion !== payload.pageVersion || !payload.pageId || !payload.pageVersion) throw opsError('INVALID_DIALOG_ACKNOWLEDGEMENT', 'Explicit acknowledgement needs the reserved fresh page identity/version and decision reason', 409);
      if (!payload.accountId || !payload.resourceId || !payload.origin) throw opsError('IDENTITY_EVIDENCE_REQUIRED', 'Dialog acknowledgement requires actual protected account/resource/origin evidence', 403);
      assertAuthorized(operation, { ...payload, kind: 'control', authorizationVersion: record.envelope.authorizationVersion }, now());
      const unsettled = data.actions.filter((action) => action.operationId === operation.id && ['prepared', 'initiated', 'unknown'].includes(action.status));
      if (unsettled.some((action) => action.effect !== false && action.status !== 'prepared')) throw opsError('RECONCILIATION_REQUIRED', 'A dialog acknowledgement cannot clear unresolved external effects', 409);
      const abandonedActionIds = [];
      for (const action of unsettled) {
        if (action.effect !== false) continue;
        const originalCommand = data.commands.find((command) => command.operationId === operation.id && command.commandId === action.commandId)?.envelope;
        if (originalCommand?.pageId !== payload.pageId || action.accountId !== payload.accountId || action.resourceId !== payload.resourceId ||
            !documentEpoch(originalCommand.pageVersion) || documentEpoch(originalCommand.pageVersion) !== documentEpoch(payload.pageVersion)) continue;
        action.status = 'failed'; action.updatedAt = timestamp(now); action.verification = { state: 'abandoned', reason: payload.reason, acknowledgementCommandId: record.commandId }; abandonedActionIds.push(action.actionId);
      }
      const remainingUnresolvedActionIds = data.actions.filter((action) => action.operationId === operation.id && ['initiated', 'unknown'].includes(action.status)).map((action) => action.actionId);
      const acknowledgement = { acknowledged: true, operationId: operation.id, commandId: record.commandId, pageId: payload.pageId, pageVersion: payload.pageVersion,
        accountId: payload.accountId, resourceId: payload.resourceId, origin: payload.origin, reason: payload.reason, abandonedActionIds, remainingUnresolvedActionIds,
        localUncertaintyCleared: remainingUnresolvedActionIds.length === 0, requiresReconciliation: remainingUnresolvedActionIds.length > 0, createdAt: timestamp(now) };
      record.dialogAcknowledgement = acknowledgement;
      data.records.push({ kind: 'dialog-acknowledgement', status: 'confirmed', ...acknowledgement });
      return acknowledgement;
    },
    'reconciliation'(data, operation, record, payload) {
      if (!record || record.envelope.kind !== 'reconcile' || payload.result?.matched !== true || !Array.isArray(payload.actionIds) || !payload.actionIds.length || !Array.isArray(payload.result.verification) || !payload.result.verification.length) throw opsError('RECONCILIATION_EVIDENCE_REQUIRED', 'Reconciliation requires a reserved browser readback command');
      const identity = payload.result.identity;
      const outcome = payload.result.outcome || 'applied';
      if (!['applied', 'not-applied'].includes(outcome)) throw opsError('INVALID_RECONCILIATION_OUTCOME', 'Readback outcome must be applied or not-applied');
      const declared = record.envelope.payload;
      if (outcome !== (declared.outcome || 'applied') || (payload.result.reason || '') !== (typeof declared.reason === 'string' ? declared.reason.trim() : '')) throw opsError('RECONCILIATION_DECISION_MISMATCH', 'Readback outcome/reason must match the Agent reserved reconciliation decision');
      if (!Array.isArray(declared.verify) || fingerprint(payload.result.verification) !== fingerprint(declared.verify)) throw opsError('RECONCILIATION_EXPECTATION_MISMATCH', 'Readback checks differ from the Agent reserved conditions');
      const explained = typeof payload.result.reason === 'string' && payload.result.reason.trim().length > 0 && payload.result.reason.length <= 2000;
      if (outcome === 'not-applied' && !explained) throw opsError('RECONCILIATION_REASON_REQUIRED', 'A confirmed not-applied result requires the Agent reason and actual task-specific readback');
      let origin; try { origin = new URL(payload.result.url).origin; } catch { throw opsError('RECONCILIATION_SCOPE_REQUIRED', 'Readback requires current URL and observed account/resource identity', 403); }
      if (!identity?.accountId || !identity.resourceId) throw opsError('RECONCILIATION_SCOPE_REQUIRED', 'Readback requires observed account/resource identity', 403);
      assertAuthorized(operation, { ...identity, origin, authorizationVersion: record.envelope.authorizationVersion }, now());
      const reservedIds = record.envelope.payload?.actionIds || [];
      if (fingerprint([...new Set(payload.actionIds)].sort()) !== fingerprint([...new Set(reservedIds)].sort())) throw opsError('RECONCILIATION_ACTION_MISMATCH', 'Readback action IDs differ from the reserved command', 409);
      if (data.actions.some((item) => item.operationId === operation.id && item.effect !== false && ['initiated', 'unknown'].includes(item.status) && !payload.actionIds.includes(item.actionId))) throw opsError('RECONCILIATION_INCOMPLETE', 'Read back all pending external effects before clearing uncertainty', 409);
      for (const id of payload.actionIds) {
        const item = data.actions.find((entry) => entry.operationId === operation.id && entry.actionId === id);
        if (!item || !['initiated', 'unknown', 'confirmed'].includes(item.status)) throw opsError('ACTION_NOT_UNCERTAIN', 'Reconciliation must identify initiated actions', 409);
        const original = data.commands.find((entry) => entry.operationId === operation.id && entry.commandId === item.commandId)?.envelope.payload?.actions?.find((entry) => entry.actionId === id);
        const expected = original?.expected || item.expected;
        let declaredReadOnlyNavigation = false;
        if (original?.type === 'navigate' && (original.kind === undefined || original.kind === 'navigate') && item.kind === 'navigate' && original.effect === false && item.effect === false &&
            typeof original.value === 'string' && original.value === original.expected?.url) {
          try { declaredReadOnlyNavigation = ['http:', 'https:'].includes(new URL(original.value).protocol); } catch { /* malformed declarations receive no navigation exception */ }
        }
        const profileReadback = operation.authorization.scope === 'profile';
        if (item.accountId && item.accountId !== identity.accountId || !declaredReadOnlyNavigation && item.resourceId && item.resourceId !== identity.resourceId && (!profileReadback || !explained)) throw opsError('RECONCILIATION_RESOURCE_MISMATCH', 'Readback identifies a different account/resource; a Profile-scoped alternate result page requires the Agent explanation', 403);
        if (declaredReadOnlyNavigation && (item.accountId !== identity.accountId || payload.result.url !== original.expected.url)) throw opsError('RECONCILIATION_DESTINATION_MISMATCH', 'Read-only navigation must read back the same account at its exact originally declared destination URL', 409);
        if (outcome === 'not-applied') {
          if (!['initiated', 'unknown'].includes(item.status)) throw opsError('ACTION_NOT_UNCERTAIN', 'A confirmed action cannot be downgraded to not-applied', 409);
          if (operation.authorization.scope !== 'profile') {
            const before = item.beforeTarget && item.before !== null ? { target: item.beforeTarget, text: String(item.before) } : null;
            if (!before || !payload.result.verification.some((condition) => fingerprint(condition) === fingerprint(before))) throw opsError('RECONCILIATION_EXPECTATION_MISMATCH', 'Strict not-applied readback must verify the original recorded before-value', 409);
          }
        } else if ((item.effect !== false || declaredReadOnlyNavigation) && (!expected || !payload.result.verification.some((condition) => fingerprint(condition) === fingerprint(expected)))) {
          if (!profileReadback || !explained) throw opsError('RECONCILIATION_EXPECTATION_MISMATCH', 'Read back the original result; alternative evidence for a general browser action requires the Agent explanation', 409);
        }
        if (declaredReadOnlyNavigation) item.destinationReadback = { accountId: identity.accountId, resourceId: identity.resourceId, url: payload.result.url, verifiedAt: timestamp(now) };
        item.status = outcome === 'not-applied' ? 'failed' : 'confirmed'; item.verification = safeOperationsValue(payload.result); item.updatedAt = timestamp(now);
      }
      if (operation.status === 'reconcile-required' && !data.actions.some((item) => item.operationId === operation.id && item.effect !== false && ['initiated', 'unknown'].includes(item.status))) operation.status = 'running';
      return { reconciled: payload.actionIds };
    },
    'command-result'(data, operation, record, payload, effects) {
      if (!record) throw opsError('COMMAND_NOT_RESERVED', 'Result has no reserved command', 409);
      // A lost delivery ACK may leave an empty unknown reservation. Only
      // that original delivery can fill it; a persisted reply (even unknown)
      // is evidence, never a new slot for a second result or local actions.
      const late = record.status === 'unknown' && record.delivered === true;
      if ((record.status !== 'pending' && !late) || Object.hasOwn(record, 'reply') || Object.hasOwn(record, 'replyRef')) {
        throw opsError('COMMAND_RESULT_SEALED', 'Command result is closed; inspect the original command without resubmitting it', 409);
      }
      if (onBrowseReceipt && !late && record.delivered && !record.collection && record.envelope?.payload?.browse === true &&
          operation.siteSkillScope === 'private' && operation.authorization.scope === 'profile' &&
          operation.status === 'running' && operation.pending === record.commandId &&
          !operation.manualLock && !operation.verificationLock && !data.storageFailure &&
          record.envelope.authorizationVersion === operation.authorization.version) {
        effects.browse = { profileId: operation.browserSelection.profileId,
          ...(operation.autoLearn && !operation.identity && !operation.storageFailure && {goal:operation.goal}) };
      }
      if (payload.localActions !== undefined) {
        if (!Array.isArray(payload.localActions) || payload.localActions.length > MAX_BATCH_ACTIONS) throw opsError('INVALID_LOCAL_RECEIPT', 'Local receipt batch exceeds its bound', 409);
        const seen = new Set();
        for (const item of data.actions) if (item.operationId === operation.id) seen.add(item.actionId);
        for (const id of operation.completedActionIds) seen.add(id);
        const receipts = payload.localActions.map((receipt) => {
          const original = localReceiptAction(record, receipt?.actionId, receipt?.kind);
          if (seen.has(receipt.actionId) || store.hasArchivedAction(operation.id, receipt.actionId) || receipt.commandId !== record.commandId || receipt.operationId !== operation.id || receipt.effect !== false || !['confirmed', 'failed'].includes(receipt.status) ||
              receipt.authorizationVersion !== record.envelope.authorizationVersion || receipt.accountId !== operation.authorization.accountId ||
              typeof receipt.pageId !== 'string' || !receipt.pageId || typeof receipt.pageVersion !== 'string' || !receipt.pageVersion ||
              typeof receipt.origin !== 'string' || !receipt.origin || receipt.transport || receipt.interaction) throw opsError('INVALID_LOCAL_RECEIPT', 'Local receipt does not match its reserved command and action context', 409);
          seen.add(receipt.actionId);
          return { ...safeOperationsValue(receipt), operationId: operation.id, commandId: record.commandId, authorizationVersion: record.envelope.authorizationVersion,
            kind: original.kind || original.type, effect: false, localReceipt: true, expected: original.expected || null, beforeTarget: original.beforeTarget || null,
            before: original.before ?? null, interaction: null, transport: null, createdAt: timestamp(now), updatedAt: timestamp(now),
            ...(receipt.status === 'confirmed' ? { confirmedAt: timestamp(now) } : {}) };
        });
        data.actions.push(...receipts);
        if (effects.browse && receipts.length === 1) effects.browse.receipt = receipts[0];
        operation.completedActionIds.push(...receipts.filter((receipt) => receipt.status === 'confirmed').map((receipt) => receipt.actionId));
      }
      const { localActions: _localActions, ...publicPayload } = payload;
      record.status = ['confirmed', 'stopped', 'failed', 'unknown'].includes(payload.status) ? payload.status : 'unknown'; record.reply = safeOperationsValue(publicPayload); record.updatedAt = timestamp(now);
      if (!late && record.status === 'confirmed' && operation.pending === record.commandId &&
          operation.status === 'running' && record.envelope.kind === 'control' && record.envelope.payload.action === 'resume') {
        delete operation.pauseReason;
      }
      if (operation.pending === record.commandId) operation.pending = null;
      // A new plan key or a passive observation isn't evidence of recovery.
      // Keep the brake on this operation only. Live actions remain available.
      const actions = record.envelope?.payload?.actions;
      const singleRead = record.envelope?.kind === 'batch' && actions?.length === 1 && actions[0].type === 'read';
      const ok = record.status === 'confirmed' && !payload.needsDecision && !payload.identityStatus?.warning &&
        payload.identityStatus?.verified !== false && !payload.result?.observation?.accessBarrier;
      const blocked = operation.collectionBlocked;
      const read = record.reply.result?.actions?.[0], proof = record.reply.readProof;
      const verified = singleRead && (record.collection || blocked) && ok &&
        (!record.collection || record.envelope.payload.preconditions?.[0]?.url === payload.url &&
          record.envelope.pageId === payload.pageId && sameDocument(record.envelope.pageVersion, payload.pageVersion)) &&
        typeof read?.text === 'string' && read.text.trim().length > 0 &&
        proof?.outcome === 'verified' && proof.actionId === actions[0].actionId && proof.actionId === read.actionId &&
        proof.pageId && proof.pageId === payload.pageId && proof.pageVersion && sameDocument(proof.pageVersion, payload.pageVersion) &&
        URL.canParse(payload.url) && proof.origin === new URL(payload.url).origin && proof.urlHash === fingerprint(payload.url);
      if (record.collection && (!ok || singleRead && !verified ||
          record.envelope.payload.collectPage && !verifiedPageRead(record.reply, actions[0].value, record.envelope.payload.rowSpec))) {
        operation.collectionBlocked = { commandId: record.commandId, reason: payload.reason || 'COLLECTION_READ_UNVERIFIED',
          next: 'observe-and-verify-live-read', ...(payload.pageId && { pageId: payload.pageId }) };
      } else if (blocked && !record.collection && verified && !late && record.delivered && operation.status === 'running' &&
          !operation.manualLock && !operation.verificationLock && !data.storageFailure && !operation.storageFailure &&
          record.envelope.authorizationVersion === operation.authorization.version && (!blocked.pageId || blocked.pageId === payload.pageId)) {
        // Resolve the original target from its reservation, not the redirect
        // destination. A fresh document or a repaired selector is allowed.
        const failed = store.findCommand(data, operation.id, blocked.commandId)?.envelope?.payload;
        const target = failed?.actions?.[0]?.type === 'navigate' ? failed.actions[0].value : failed?.preconditions?.[0]?.url;
        if (target && target === payload.url) delete operation.collectionBlocked;
      }
      if (operationMap && !late && record.delivered && !record.collection && operation.status === 'running' &&
          operation.authorization.scope === 'profile' && !operation.manualLock && !operation.verificationLock &&
          !data.storageFailure && !operation.storageFailure && record.envelope.authorizationVersion === operation.authorization.version) {
        effects.map = {operationId:operation.id,profileId:operation.browserSelection.profileId,
          mapManaged:operation.mapManaged === true,
          ...(operation.direct === true && record.autoLearn === true && record.learningTask === operation.taskId &&
            record.previousStep === operation.currentStep && { direct:true, previousStep:record.previousStep }),
          scope:operation.siteSkillScope,command:record.envelope,reply:record.reply,receipt:effects.browse?.receipt,
          autoLearn:operation.autoLearn === true && !operation.identity && operation.siteSkillScope === 'private',goal:operation.goal};
      }
      operation.currentStep = payload.commandId;
      if (payload.needsDecision) addEvent(data, operation, { type: payload.reason || 'decision', dedupeKey: `decision:${record.commandId}`, summary: payload.reason || 'Main Agent decision required', payload: payload.result });
      return record;
    },
    event: (data, operation, record, payload) => addEvent(data, operation, payload),
    'business-record'(data, operation, record, payload) {
      const item = { ...safeOperationsValue(payload), operationId: operation.id, createdAt: timestamp(now) };
      data.records.push(item);
      return item;
    }
  };

  return async function durable(taskId, type, payload) {
    if (typeof type !== 'string' || !Object.hasOwn(transitions, type))
      throw opsError('INVALID_DURABLE_TYPE', 'Unknown durable record type');
    const effects = {};
    let owner;
    const started = performance.now();
    const apply = (data) => {
      const operation = data.operations.find((item) => item.taskId === taskId);
      if (!operation) throw opsError('OPERATION_NOT_FOUND', 'Worker is not bound to an operation', 404);
      owner = operation.id;
      const record = store.findCommand(data, operation.id, payload?.commandId, { hotOnly:true });
      if (['authorize', 'action'].includes(type) && payload?.actionId && store.hasArchivedAction(operation.id, payload.actionId)) {
        throw opsError('ACTION_ALREADY_INITIATED', 'Action has an archived receipt; inspect it instead of replaying', 409);
      }
      if (type === 'authorize' || type === 'action' && payload.status === 'initiated') {
        try { checkBudget(operation); }
        catch (error) { return pausedRejection(operation, error); }
      }
      return transitions[type](data, operation, record, payload, effects);
    };
    let result;
    if (type === 'authorize') {
      // Quiet watcher/guardian checks read the current revision without rewriting
      // the growing ledger. The initiated journal still revalidates before effects.
      result = apply(await store.readAuthorizationContext(taskId, payload?.commandId, payload));
      if (result?.operationRejected) result = await update(apply);
      else result = safeOperationsValue(result);
    } else if (type === 'command-result' && operationMap) {
      // Publish only committed full receipts (before compact presentation). A
      // rapid poll must not overtake its map update, even on a spill to disk.
      const commit = update(data => {
        const value = apply(data);
        if (effects.map) mapCommits.set(owner, commit);
        return value;
      }, payload.commandId).then(async value => {
        if (effects.map) {
          try { await operationMap.record(effects.map); } catch { /* fail closed on missing head */ }
        }
        return value;
      });
      try { result = await commit; }
      finally { if (mapCommits.get(owner) === commit) mapCommits.delete(owner); }
    } else result = await update(apply, type === 'command-result' || type === 'action' ? payload.commandId : undefined);
    // Publish only from a committed transaction, never from a command request
    // or receipt lookup. Advice cannot invalidate or retry the original result.
    if (effects.browse) {
      try { onBrowseReceipt(effects.browse, result); } catch { /* Optional private advice. */ }
    }
    if (type === 'command-result') {
      runtimeMetrics.record('receipt',performance.now()-started);
      runtimeMetrics.record('action',payload.result?.elapsedMs);
    }
    if (type === 'command-result' || type === 'event' || type === 'verification') notify(owner);
    return rejectAfterPersistence(result);
  };
}
