import { opsError } from './operations-contracts.mjs';
import { isSensitiveKey, redactSensitiveText } from './redaction.mjs';

// A path contains public display strings, not browser commands. Never lower
// arbitrary input into selectors, keys, references, conditions or scripts.
const fields = {
  read: ['expect'], click: ['expect'], fill: ['value'], select: ['value'], autocomplete: ['value', 'option']
};
const privateText = /\b(?:log ?(?:in|out)|sign ?(?:up|in|out)|password|pin|passcode|passphrase|otp|totp|captcha|authenticate|authorization|verification|verify|secret|api ?key|token|session|cookie|bearer|credential|email|e mail|phone|card|billing|payment|address|account|username|private|redacted)\b|密码|验证码|密钥|登录|账号|账户|邮箱|手机|支付|卡号|身份证/iu;
const consequential = /\b(?:yes|ok|agree|accept|reject|allow|authorize|approve|consent|confirm|order|cart|checkout|pay|purchase|buy|book|donate|register|subscribe|unsubscribe|save|send|submit|publish|post|share|upload|download|install|create|add|update|edit|invite|follow|like|join|cancel|reset|remove|delete|discard|clear|transfer|commit|apply changes)\b|同意|接受|拒绝|确认|允许|授权|提交|保存|发送|发布|购买|付款|下单|注册|订阅|上传|下载|删除|创建|新增|重置|关注|点赞/iu;
const words = text => text.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ');
export const publicControlLabel = text => publicText(text) && !consequential.test(words(text));

export function publicText(text, limit = 80) {
  if (typeof text !== 'string' || text.length > limit || !text || text.trim() !== text) return false;
  const plain = text.normalize('NFKC');
  return /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} .,:!?&+'’()%_-]*$/u.test(plain) &&
    !/[…\p{Cc}\p{Cf}]/u.test(text) &&
    !/(?:\d[ -]?){6}|[a-z0-9_-]{28,}|(?:javascript|data|file|https?|vbscript):|(?:alert|eval|confirm|prompt|fetch|function)\s*\(/iu.test(plain) &&
    !isSensitiveKey(plain) && redactSensitiveText(plain) === plain &&
    // Common public event headings, not an arbitrary "session <value>".
    (!privateText.test(words(plain)) || /^session (?:summary|schedule|times?|agenda|details|title|duration|overview|start|end)$/iu.test(plain));
}

export const only = (object, keys) => object !== null && typeof object === 'object' &&
  Object.getPrototypeOf(object) === Object.prototype && Object.keys(object).every(key => keys.includes(key));

export function validateMapPlan(plan) {
  const reject = message => { throw opsError('INVALID_MAP_PLAN', message); };
  if (!only(plan, ['steps', 'publicLocal']) || plan.publicLocal !== undefined && plan.publicLocal !== true ||
      !Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > 12) {
    reject('Use 1–12 steps; declare publicLocal:true for inspected, reversible public controls only.');
  }
  const normalized = structuredClone(plan);
  for (const [index,step] of normalized.steps.entries()) {
    for (const key of ['target','context','expect','option','value']) {
      if (step?.[key] !== undefined && !publicText(step[key],key === 'value' ? 128 : 80))
        reject('Step '+(index+1)+' '+key+' must be a short public label or value, not sensitive text or a selector');
    }
    if (typeof step?.type !== 'string' || !Object.hasOwn(fields, step.type) ||
        !only(step, ['type', 'target', 'context', ...fields[step.type]]) ||
        !step.target ||
        step.type === 'click' && (!step.expect || step.expect === step.target) ||
        ['fill', 'autocomplete', 'select'].includes(step.type) && !step.value ||
        step.type === 'autocomplete' && (!step.option || step.option === step.target)) {
      reject('Use exact, short public names. Fill/select require value; autocomplete requires value and option; click requires new visible text in expect.');
    }
    if (step.type !== 'read' && (plan.publicLocal !== true || consequential.test(words(step.target)) ||
        step.context && consequential.test(words(step.context)) || step.option && consequential.test(words(step.option)))) {
      reject('Only explicitly declared local interactions are supported. No submissions, consent or business actions.');
    }
    if (step.type === 'autocomplete' && step.option === step.value) {
      // A full name is a valid search request, but a prefilled input with
      // the same value cannot prove a selection. Search by a public prefix
      // and still insist on the exact option, list ownership and value change.
      const parts = [...new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(step.option)];
      const prefix = parts.slice(0,Math.min(3,parts.length-1)).map(p=>p.segment).join('').trim();
      if (!publicText(prefix) || prefix === step.option)
        reject('Use a shorter public autocomplete value distinct from the exact option');
      step.value = prefix;
    }
  }
  return normalized;
}

export function lookAhead(steps, index, first = []) {
  return [...new Set([...first, ...steps.slice(index).map(step => step.target)])].slice(0, 6);
}

export function mapQueries(plan) {
  return lookAhead(validateMapPlan(plan).steps, 0);
}

// Probe labels are ranked previews. A rank, alias or partial name cannot
// replace exact identity, the native kind check or a live result readback.
function allowed(step, row) {
  if (row.pointer || row.disabled || row.readonly || row.control?.disabled || row.control?.readonly ||
      row.private || row.sensitive || row.warning ||
      row.nameExact === false || row.region === 'dialog' || !/^r[0-9]+$/u.test(row.ref)) return false;
  const { kind, multiple } = row.control || {};
  switch (step.type) {
    case 'read': return !['textbox', 'searchbox', 'combobox'].includes(row.role) && !['submit', 'reset'].includes(kind);
    case 'fill':
    case 'autocomplete':
      return ['text', 'search'].includes(kind) && ['textbox', 'searchbox', 'combobox'].includes(row.role) &&
        (step.type === 'fill' || row.role === 'combobox' || row.control.autocomplete);
    case 'select': return kind === 'select' && !multiple && row.role === 'combobox';
    case 'click': return ['button', 'tab'].includes(kind) && ['button', 'tab'].includes(row.role);
    case 'option': return kind === 'option' && row.role === 'option';
    default: return false;
  }
}

export function candidatesFor(step, group) {
  if (!Array.isArray(group?.candidates) || group.truncated || !Number.isSafeInteger(group.count) ||
      group.count < group.candidates.length) return { reason: 'INCOMPLETE_PROBE' };
  const exact = group.candidates.filter(item => item?.match === 'exact' && item.label === step.target &&
    (!step.context || item.context === step.context));
  const rows = exact.filter(row => allowed(step, row));
  if (!rows.length) return { reason: exact.length ? 'CONTROL_BLOCKED' : step.context ? 'CONTEXT_NOT_FOUND' : 'TARGET_NOT_FOUND' };
  const complete = group.count === group.candidates.length;
  if (rows.length === 1) {
    if (!group.ambiguous && group.recommended === rows[0].ref) return { row: rows[0] };
    if (complete && exact.length === 1) {
      if (step.type === 'read') return { row: rows[0] };
      if (group.ambiguous && step.context) return { row: { ...rows[0], disambiguated: true } };
    }
  }
  if (!complete) return { reason: 'INCOMPLETE_PROBE' };
  if (rows.length < 2 || new Set(rows.map(r => r.ref)).size !== rows.length) return { reason: 'TARGET_UNCERTAIN' };
  const choices = rows.map(({ ref, label, role, context, region }) => ({
    ref, name: label, ...(publicText(role, 36) && { role }), ...(publicText(context) && { context }),
    ...(publicText(region, 24) && { region })
  }));
  return { reason: 'AMBIGUOUS_TARGET', choices, rows };
}
