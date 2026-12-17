import { opsError } from './operations-contracts.mjs';
import { completeGroup, restricted } from './map-evidence.mjs';
import { publicText, publicControlLabel } from './public-labels.mjs';
export { publicText, publicControlLabel };

// A path contains public display strings, not browser commands. Never lower
// arbitrary input into selectors, keys, references, conditions or scripts.
const fields = {
  read: ['expect'], click: ['expect'], fill: ['value'], select: ['value'], autocomplete: ['value', 'option']
};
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
    if (step.type !== 'read' && (plan.publicLocal !== true || !publicControlLabel(step.target) ||
        step.context && !publicControlLabel(step.context) || step.option && !publicControlLabel(step.option))) {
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
      restricted(row) || row.warning ||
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
  if (!completeGroup(group)) return { reason: 'INCOMPLETE_PROBE' };
  const exact = group.candidates.filter(item => item?.match === 'exact' && item.label === step.target &&
    (!step.context || item.context === step.context));
  const rows = exact.filter(row => allowed(step, row));
  if (!rows.length) return { reason: exact.length ? 'CONTROL_BLOCKED' : step.context ? 'CONTEXT_NOT_FOUND' : 'TARGET_NOT_FOUND' };
  if (exact.length === 1) {
    const [row] = rows;
    if (step.type === 'read' || !group.ambiguous && group.recommended === row.ref) return { row };
    if (group.ambiguous && step.context) return { row: { ...row, disambiguated: true } };
  }
  if (rows.length < 2 || new Set(rows.map(r => r.ref)).size !== rows.length) return { reason: 'TARGET_UNCERTAIN' };
  const choices = rows.map(({ ref, label, role, context, region }) => ({
    ref, name: label, ...(publicText(role, 36) && { role }), ...(publicText(context) && { context }),
    ...(publicText(region, 24) && { region })
  }));
  return { reason: 'AMBIGUOUS_TARGET', choices, rows };
}
