import { ACTION_TYPES, MAX_BATCH_ACTIONS, MAX_CONTAINER_DELTA, gestureForm, needsTupleValue, validateChangedRead } from './operations-actions.mjs';
import { directState, directView } from './direct-view.mjs';
export { canStream } from './direct-view.mjs';
import { opsError } from './operations-contracts.mjs';
import { redactSensitiveText } from './redaction.mjs';

export const directHelp = {
  see: ['taskmaster see OP_ID [REF | find TEXT | probe TERM ... (1-6) | links | frames | tabs | --image | --input JSON]',
    'taskmaster see OP_ID receipt COMMAND_ID  (saved evidence only, no browser action)',
    'Use id, state and items. Optional hints group gestures, not priority or consent.'],
  do: ['taskmaster do OP_ID click|hover|locate|read REF | fill|select|key REF VALUE',
    `  read REF ... (1-${MAX_BATCH_ACTIONS}) | scroll Y | scroll REF Y [X] | wait text TEXT | wait visible|actionable REF`,
    '  navigate URL | new-tab URL | back | forward | reload | select-tab PAGE_ID | read-selection REF',
    '  --input JSON_OR_@FILE_OR_- | --stream (one JSON request per line; wait for each reply)',
    'do OP_ID --stream: send first (no opening receipt). Only open URL --stream sends an opening receipt.',
    `Local group (1-${MAX_BATCH_ACTIONS}): [["fill",1,"Bath"],["click",2],["read",3,"changed"]]`,
    'A final changed read compares stable text across one click/key. Not proof of submission.',
    'Known pages: {"key":"sample","pages":[{"url":"https://your-site.example/","selector":"main"}]}',
    'Structured rows: ["extract",SPEC] previews; {key,pages:[URL],extract:SPEC} saves JSONL. See ops schema.',
    'Advanced: [ACTION,OPTIONS] is one regular batch action, never a local shortcut for a write.',
    'Use full commands for explicit guards, IDs and cross-page work. Inspect on a stop; never replay.',
    'Actions: ' + ACTION_TYPES.join(', ')]
};

// A short gesture declares the same intent as "browse": inspected, local
// interaction only. Never reinterpret a structured write as a local click.
function invalid() {
  throw opsError('INVALID_GESTURE', 'Use taskmaster do --help for short actions. Keep guarded actions separate.');
}
function reference(value) {
  if (Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || !/^r?[1-9]\d{0,15}$/u.test(value)) invalid();
  return value.startsWith('r') ? value : 'r' + value;
}
function safeText(value, limit) {
  return typeof value === 'string' && value.trim() && value.length <= limit && redactSensitiveText(value) === value;
}
function delta(value, limit) {
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) value = Number(value);
  if (!Number.isFinite(value) || Math.abs(value) > limit) invalid();
  return value;
}
function gesture(tuple) {
  if (!Array.isArray(tuple)) invalid();
  const [type, ref, value] = tuple;
  const form = gestureForm(type);
  if (form === 'history' && tuple.length === 1) return { type };
  if (form === 'url' && tuple.length === 2 && safeText(ref, 4096)) {
    const url = URL.parse(ref);
    if (!url || !/^https?:$/u.test(url.protocol) || url.username || url.password) invalid();
    return { type, value: url.href };
  }
  if (form === 'scroll') {
    if (tuple.length === 2) return { type, value: { y: delta(ref, 10000) } };
    if (tuple.length === 3 || tuple.length === 4) return { type, target: { ref: reference(ref) },
      value: { y: delta(value, MAX_CONTAINER_DELTA), x: delta(tuple.length === 4 ? tuple[3] : 0, MAX_CONTAINER_DELTA) } };
  }
  if (form === 'wait' && tuple.length === 3) {
    if (ref === 'text' && safeText(value, 256)) return { type, value: { target: { text: value }, state: 'visible' } };
    if (['visible','actionable'].includes(ref)) return { type, value: { target: { ref: reference(value) }, state: ref } };
  }
  if (tuple.length === 3 && type === 'read' && value === 'changed') return { type, target: { ref: reference(ref) }, changed: true };
  if (tuple.length === 2 && form === 'ref') return { type, target: { ref: reference(ref) } };
  if (tuple.length === 3 && form === 'value' && typeof value === 'string' &&
      (type !== 'key' || value) && redactSensitiveText(value) === value) {
    return { type, target: { ref: reference(ref) }, value };
  }
  invalid();
}

function observation([mode, ...args]) {
  if (mode === undefined && !args.length) return {kind:'observe', payload:{}};
  if (!args.length && ['tabs','frames'].includes(mode)) return {kind:mode, payload:{}};
  if (mode === 'links' && !args.length) return { kind:'find', payload:{ role:'link', directory:true } };
  if (mode === 'find' && args.length === 1 && safeText(args[0], 256)) return {kind:'find', payload:{query:args[0]}};
  if (mode === 'probe' && args.length && args.length <= 6 && args.every(q => safeText(q, 128))) {
    return {kind:'probe', payload:{queries:args}};
  }
  if (!args.length) return {kind:'observe', payload:{ref:reference(mode)}};
  invalid();
}

export function directCommand(input) {
  if (Array.isArray(input)) {
    const [type, params] = input;
    if (type === 'see') return observation(input.slice(1));
    if (type === 'extract' && input.length === 2 && params && typeof params === 'object' && !Array.isArray(params)) {
      return { kind:'extract', payload:{ mode:'rows-preview', spec:params } };
    }
    if (type === 'select-tab' && input.length === 2 && typeof params === 'string' && /^page_[\w-]{1,64}$/u.test(params)) {
      return {kind:type, payload:{pageId:params}};
    }
    // One typed action is shorthand for a *regular* batch. Never infer local
    // intent for an object or let options override the verb or effect policy.
    if (ACTION_TYPES.includes(type) && input.length === 2 && params && typeof params === 'object' && !Array.isArray(params)) {
      if (!Object.keys(params).length || ['type','kind','effect','changed','payload','actions','commandId'].some(k => Object.hasOwn(params,k))) invalid();
      if (type === 'close-tab' && (typeof params.pageId !== 'string' || !/^page_[\w-]{1,64}$/u.test(params.pageId))) invalid();
      if (needsTupleValue(type) && (!params.target || params.value === undefined)) invalid();
      return {kind:'batch', payload:{actions:[{type,...params}]}};
    }
    if (type === 'reload' && input.length === 1) return {kind:'batch',payload:{actions:[{type}]}};
    if (type === 'read-selection' && input.length === 2)
      return {kind:'batch',payload:{actions:[{type,target:{ref:reference(params)}}]}};
    const steps = type === 'read' && input.length > 2 ? input.slice(1).map(ref => ['read', ref]) :
      Array.isArray(input[0]) ? input : [input];
    if (steps.length > MAX_BATCH_ACTIONS) invalid();
    const actions = steps.map(gesture);
    validateChangedRead({ actions, direct:true, browse:true });
    return { kind: 'browse', payload: { direct: true, actions } };
  }
  if (!input || typeof input.kind !== 'string' || !input.kind) invalid();
  return input;
}

export function directSee(args, options, input) {
  if (Number(Boolean(args.length)) + Number(options.image !== undefined) +
      Number(options.input !== undefined) > 1 || options.image !== undefined && options.image !== true ||
      !input || typeof input !== 'object' || Array.isArray(input)) {
    throw opsError('INVALID_OBSERVATION', directHelp.see[0]);
  }
  if (args.length) return directCommand(['see', ...args]);
  return { kind: options.image ? 'capture' : 'observe', payload: input };
}

// Keep evidence, blocker, truncation and recovery fields. Advisory graph
// summaries are available via ops map; don't pay for them on every gesture.
export function directReceipt(reply, detail, sessionId, closing = false) {
  if (detail === 'full') return reply;
  const state = directState(reply, closing);
  const id = reply.id ?? reply.operationId ?? sessionId;
  if (state === 'closed') {
    const { ok, status, taskId, cleanup = reply.task?.cleanup } = reply;
    return { ok, id, state, items:[], status, taskId, cleanup };
  }
  const receipt = { ...reply, id, state, items: [] };
  if (state === 'uncertain') {
    receipt.doNotReplay = true;
    const pending = reply.commands?.find(c => c.status === 'unknown' || c.status === 'pending');
    if (pending) receipt.commandId ??= pending.commandId;
  }
  if (state === 'ready') {
    delete receipt.map;
    delete receipt.mode;
  }
  const scene = reply.result?.observation ?? reply.observation ?? reply.result;
  if (Array.isArray(scene?.items)) {
    const { items, ...metadata } = scene;
    receipt.items = items;
    if (scene === reply.result?.observation) receipt.result = { ...reply.result, observation: metadata };
    else if (scene === reply.observation) receipt.observation = metadata;
    else receipt.result = metadata;
  }
  return directView(receipt, state);
}
