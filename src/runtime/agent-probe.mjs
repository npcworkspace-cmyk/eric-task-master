import { redactSensitiveText } from '../lib/redaction.mjs';

// Probe is a read-only, single-window advisory search. Never turn an alias
// into an exact selector, or promote these ranked previews as read evidence.
const aliases = [
  ['search', 'find', '搜索', '查找', '搜尋'],
  ['filter', 'filters', 'refine', '筛选', '过滤', '篩選'],
  ['sort', 'sort by', '排序'],
  ['close', 'dismiss', '关闭', '關閉'],
  ['next', 'next page', '下一页', '下一頁'],
  ['previous', 'previous page', '上一页', '上一頁']
];
const regions = new Set(['main', 'navigation', 'banner', 'contentinfo', 'dialog', 'form', 'search', 'article', 'table', 'code']);
const fields = new Set(['queries', 'regions', 'context', 'scope', 'includeBlockers', 'offset', 'maxItems', 'diagnostics']);

const normalized = s => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
export function checkContext(value) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value.trim() || value.length > 80 ||
      /[<>@\p{Cc}\p{Cf}]|\[redacted\]/iu.test(value.normalize('NFKC')) || value.includes('…') || redactSensitiveText(value) !== value ||
      redactSensitiveText(normalized(value)) !== normalized(value)) {
    throw Object.assign(Error('Context must be one short, public, exact heading or sibling tab label'), { code:'INVALID_COMMAND', statusCode:400 });
  }
  return normalized(value);
}

export function validateProbe(payload) {
  const invalid = message => { throw Object.assign(Error(message), { code: 'INVALID_COMMAND', statusCode: 400 }); };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(k => !fields.has(k))) invalid('Unknown probe fields');
  const { queries, regions: preferred = [], includeBlockers = false, scope, offset = 0, maxItems = 3 } = payload;
  checkContext(payload.context);
  if (!Array.isArray(queries) || !queries.length || queries.length > 6 ||
      !queries.every(q => typeof q === 'string' && q.trim() && q.length <= 128)) invalid('Probe requires 1–6 queries of 1–128 characters');
  if (!Array.isArray(preferred) || preferred.length > 4 || preferred.some(r => !regions.has(r))) invalid('Use at most four recognized regions');
  if (typeof includeBlockers !== 'boolean' || payload.diagnostics !== undefined && typeof payload.diagnostics !== 'boolean') invalid('Probe flags must be booleans');
  if (scope !== undefined && (typeof scope !== 'string' || !scope.trim() || scope.length > 2048)) invalid('Probe scope must be one bounded CSS selector');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 4) invalid('Use nonnegative offset and maxItems 1–4');
  return payload;
}

export function probeSearch(payload) {
  validateProbe(payload);
  const terms = payload.queries.map(query => {
    const text = normalized(query);
    return { text, aliases: aliases.find(group => group.includes(text)) || [] };
  });
  return { terms, preferred: payload.regions || [], includeBlockers: payload.includeBlockers === true,
    ...(payload.context && { context:normalized(payload.context) }) };
}

// On entry or after a gesture there is no inherited offset or trusted scope. Keep
// this strictly advisory, bounded, and separate from ordinary observations.
export function entrySearch(options) {
  const search = probeSearch(options);
  if (Object.keys(options).some(k => !['queries','regions'].includes(k))) {
    throw Object.assign(Error('A predictive probe accepts queries and optional regions only'), {code:'INVALID_COMMAND', statusCode:400});
  }
  return { ...search, includeBlockers:true, entry:true };
}
