import { publicControlLabel, publicText } from './public-labels.mjs';
import { DATASET_BYTES, ROW_PAGES, rowArtifact } from './structured-extract.mjs';

// One affordance per displayed ref, never a plan, supplied value or permission.
// A role alone cannot distinguish a submit button or a custom dropdown.
function hint(item) {
  const { role, kind } = item;
  if (item.disabled || item.readonly || item.readOnly || item.pointer || item.hidden || item.visible === false) return 'blocked';
  if (item.invalid || item.multiple || item.warning || item.warnings?.length || item.error || item.ambiguous || item.region === 'dialog' ||
      item.nameExact === false || item.nameRange || item.valueRange || item.textRange ||
      item.nameContinuation || item.valueContinuation || item.textContinuation) return;
  if (!kind && !item.editable && (role === 'heading' || role === 'status' || item.tag === 'output') &&
      publicText(item.text || item.name)) return 'read';
  if (!publicControlLabel(item.name) || [item.text, item.description, item.context].some(s => s && !publicControlLabel(s)) ||
      /\b(?:cvv|cvc|ssn|iban|security code|one.time code)\b|安全码|动态码|信用卡|银行卡|电话|口令/iu.test(item.name.normalize('NFKC'))) return;
  if (kind === 'button' && ['button', 'tab'].includes(role) ||
      role === 'link' && item.sameOriginLink === true && !kind) return 'click';
  if (kind === 'select' && role === 'combobox') return 'select';
  if (item.editable && ['text', 'search', 'textarea'].includes(kind) &&
      ['textbox', 'searchbox', 'combobox'].includes(role)) return 'fill';
}

// One gate for the CLI, hints and stream. "ready" never claims a business outcome.
export function directState(reply, closing = false) {
  const { result, status } = reply;
  // scopes/pageIds return separate scenes. A stop in any one must gate
  // the whole stream; never merge their (possibly overlapping) refs.
  const parts = [reply, reply.observation];
  for (const scene of Array.isArray(result) ? result : [result]) parts.push(scene, scene?.observation);
  if (['unknown','pending','reconcile-required'].includes(status) || reply.pending || reply.unresolvedActions?.length ||
      closing && reply.commands?.some(c => c.status === 'unknown' || c.status === 'pending') ||
      reply.unresolvedActionCount || result?.priorDelivery || result?.delivery?.doNotReplay ||
      parts.some(p => p?.doNotReplay)) return 'uncertain';
  if (reply.ok === false || reply.fullReceiptRequired || reply.pauseReason || reply.verificationLock ||
      reply.identityStatus?.warning || reply.identityStatus?.verified === false || reply.manualLock || reply.storageFailure ||
      parts.some(p => p && (p.needsDecision || p.error || p.warning || p.warnings?.length ||
        p.humanOwned || p.automationPaused || p.verificationHandoff?.locked || p.revoked))) return 'blocked';
  if (closing) {
    const { task } = reply;
    if ([reply.cleanup, task?.cleanup].some(c => c && !['confirmed','not-required'].includes(c.status))) return 'uncertain';
    return status === 'stopped' && (!task || task.state === 'stopped' &&
      (!task.error || task.error.code === 'TASK_STOPPED')) ? 'closed' : 'blocked';
  }
  const advisory = reply.readOnlyProbe === true && result?.search && Array.isArray(result.matches);
  if (status !== 'confirmed' && !(status === 'completed' && (Array.isArray(reply.records) ||
      rowArtifact(reply, DATASET_BYTES) && Number.isSafeInteger(reply.pages) && reply.pages > 0 && reply.pages <= ROW_PAGES)) ||
      reply.operationStatus && reply.operationStatus !== 'running' ||
      parts.some(p => p && (p.accessBarrier || p.unreadable || p.restricted || p.blockerPanel ||
        p.readiness?.state === 'blocked' || p.blockers?.includes('dialog') || p.newTabs?.length || p.omittedTabs || p.progress ||
        p.partialSearch || p.ambiguous || p.matches?.some?.(m =>
          (m.ambiguous || m.truncated) && !(advisory && p === result && m.ambiguous && !m.recommended &&
            !m.candidates?.some(c => ['covered', 'inert'].includes(c.pointer)) &&
            !p.blockers?.some(b => ['covered', 'inert'].includes(b))))))) return 'blocked';
  if (parts.some(p => p && (p.loading || p.stability && p.stability.state !== 'stable' ||
      p.readiness && !['ready','empty'].includes(p.readiness.state)))) return 'waiting';
  return 'ready';
}
export const canStream = reply => directState(reply) === 'ready';

// Keep all original facts, including omissions.
// Only fixed ASCII keys and canonical refs may spend remaining compact space.
export function directView(reply, state = directState(reply)) {
  const result = reply.result, scene = result?.observation ?? result;
  const items = reply.items ?? scene?.items;
  if (!Array.isArray(items) || !items.length || !scene || reply.hints || state !== 'ready' ||
      reply.reason || result.reason || scene.reason ||
      !reply.pageId || !reply.pageVersion || scene.pageId && scene.pageId !== reply.pageId ||
      scene.pageVersion && scene.pageVersion !== reply.pageVersion) return reply;
  // A stream adds "ok":true, outside the receipt.
  let room = Math.min(384, 4000 - JSON.stringify(reply).length - (reply.ok === undefined ? 10 : 0)) - ',"hints":{}'.length;
  if (room < 13) return reply;
  const names = new Map(), refs = new Map();
  const labels = items.map(item => {
    const label = typeof item?.name === 'string' && item.role + ':' + item.name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
    if (label) names.set(label, names.has(label));
    if (item?.ref) refs.set(item.ref, refs.has(item.ref));
    return label;
  });
  const hints = {};
  let count = 0;
  for (const [i, item] of items.entries()) {
    const ref = item?.ref;
    if (typeof ref !== 'string' || !/^r[1-9]\d{0,15}$/u.test(ref) || refs.get(ref) || reply.siteWarnings?.some(w => w.ref === ref) ||
        item.private || item.sensitive || item.dataPrivate || [item.name, item.text, item.value].some(s => /redacted/iu.test(s))) continue;
    const key = hint(item);
    if (!key || key !== 'blocked' && names.get(labels[i])) continue;
    const cost = ref.length + 2 + (hints[key] ? 1 : key.length + 5 + Number(count > 0));
    if (cost > room) continue;
    (hints[key] ??= []).push(ref);
    room -= cost;
    count++;
  }
  return count ? { ...reply, hints } : reply;
}
