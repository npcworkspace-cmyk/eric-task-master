import { redactSensitiveText } from './redaction.mjs';

// Observation and post-action verification use the same evidence. Only the
// caller can establish that a change followed a particular dispatch.
export const sameOutcomePage = (sample, state) => !!sample && !!state.pageId && sample.pageId === state.pageId &&
  sample.url === state.url && !!sample.document && sample.document === state.pageVersion?.split(':')[1];
export const matchesOutcome = (sample, goal) => !sample?.reason && Array.isArray(sample?.checks) &&
  sample.checks.length === goal.checks.length &&
  goal.checks.every(({text}, i) => sample.checks[i]?.matched === true && sample.checks[i].text === text);

function invalid() {
  throw Object.assign(new Error('Use a single-tab browse outcome with a stable id, HTTP(S) origin and 1–4 unique public CSS/text checks.'),
    { code: 'INVALID_OUTCOME', statusCode: 400 });
}

const validString = (value, max) => typeof value === 'string' && value.trim() && value.length <= max &&
  !value.includes('[REDACTED]') && redactSensitiveText(value) === value;
const only = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k));

// Keep the contract deliberately smaller than action conditions. A URL, an
// absence or an input echo is not positive evidence of the requested content.
export function normalizeBrowseOutcome(payload) {
  const o = payload.outcome;
  if (payload.browse !== true || !Array.isArray(payload.actions) || !payload.actions.length ||
      payload.actions.some(a => a.pageId !== undefined || a.type === 'new-tab') ||
      !only(o, ['id', 'origin', 'mode', 'scope', 'checks', 'timeoutMs']) ||
      !validString(o.id, 80) || !/^[\w.:-]+$/u.test(o.id) ||
      !validString(o.origin, 256) || !/^https?:\/\//u.test(o.origin) || !URL.canParse(o.origin) || new URL(o.origin).origin !== o.origin ||
      o.mode !== undefined && !['change', 'state'].includes(o.mode) ||
      !Array.isArray(o.checks) || !o.checks.length || o.checks.length > 4 ||
      o.timeoutMs !== undefined && (!Number.isInteger(o.timeoutMs) || o.timeoutMs < 100 || o.timeoutMs > 5000)) invalid();
  const selector = value => validString(value, 192) && !/^(?:html|body|\*)$|[,:\\]|(?:password|passwd|secret|token|credential|data-private)/iu.test(value.trim());
  if (o.scope !== undefined && !selector(o.scope)) invalid();
  const checks = o.checks.map(c => {
    if (!only(c, ['selector', 'text']) || !selector(c.selector) || !validString(c.text, 160)) invalid();
    return { selector: c.selector.trim(), text: c.text.trim().replace(/\s+/gu, ' ') };
  });
  if (new Set(checks.map(c => c.selector)).size !== checks.length) invalid();
  return { id: o.id, origin: o.origin, mode: o.mode ?? 'change', ...(o.scope && { scope: o.scope.trim() }),
    checks, timeoutMs: o.timeoutMs ?? 1500 };
}
