import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { normalizeBrowseOutcome } from './operations-outcome.mjs';
import { validateRowSpec, validateRowTool } from './structured-extract.mjs';
import { cleanInformationURL } from './agent-public-url.mjs';

// Shared by the Manager, worker and offline schema. Host/model integrations do
// not get a different action vocabulary or a different permission default.
export const MAX_BATCH_ACTIONS = 16;
export const MAX_COMMAND_BYTES = 128 * 1024;
export const MAX_CONTAINER_DELTA = 4000;
export const MAX_PASTE_BYTES = 64 * 1024;

// Only an explicit gesture form permits browse. Default effects and the
// ability to buffer a non-effect receipt are independent of that permission.
const optional = 'optional; omitted uses focused page/viewport';
const catalog = {
  navigate: { local:true, buffered:true, target:'none', gesture:'url' },
  back: { local:true, buffered:true, target:'none', gesture:'history' },
  forward: { local:true, buffered:true, target:'none', gesture:'history' },
  reload: { local:true, buffered:true, target:'none' },
  'new-tab': { local:true, buffered:true, target:'none', gesture:'url' },
  'close-tab': { local:true, buffered:true, target:'none' },
  click: { buffered:true, gesture:'ref' },
  hover: { local:true, buffered:true, gesture:'ref' },
  fill: { buffered:true, gesture:'value' },
  type: { buffered:true, target:optional, needsValue:true },
  key: { buffered:true, target:optional, gesture:'value' },
  select: { buffered:true, gesture:'value' },
  'set-checked': { needsValue:true },
  scroll: { local:true, buffered:true, target:optional, gesture:'scroll' },
  drag: { buffered:true, destination:'to: target object' },
  upload: { value:'absolute path or path array for user-authorized files' },
  'upload-chooser': {},
  'drop-files': {},
  'paste-image': {},
  'paste-content': { needsValue:true },
  download: { local:true, result:'Completed file saved in task artifacts; evidenceRef returned' },
  read: { local:true, gesture:'ref' },
  'read-selection': { local:true },
  locate: { local:true, gesture:'ref' },
  wait: { local:true, gesture:'wait' }
};
export const ACTION_TYPES = Object.freeze(Object.keys(catalog));
const definition = type => typeof type === 'string' && Object.hasOwn(catalog, type) ? catalog[type] : undefined;
export const gestureForm = type => definition(type)?.gesture;
export const defaultEffect = type => !definition(type)?.local;
export const isLocalReceipt = action => action?.effect === false && definition(action.type)?.buffered === true && !action.transport && !action.interaction;

export function actionCatalog() {
  return Object.fromEntries(ACTION_TYPES.map(type => {
    const { local, buffered, gesture, needsValue, target = 'required', ...help } = catalog[type];
    return [type, { defaultEffect: !local, target, ...help }];
  }));
}

export const needsTupleValue = type => gestureForm(type) === 'value' || definition(type)?.needsValue === true;
export const VERIFICATION_COMMANDS = Object.freeze(['verification-request', 'verification-status', 'verification-wait', 'verification-handback']);
export const AGENT_PAGE_COMMANDS = Object.freeze(['find', 'probe', 'plan', 'prepare', 'capture', 'viewport', 'extract', 'frames', 'network-start', 'network-read', 'network-wait', 'network-stop', ...VERIFICATION_COMMANDS]);
const READ_KINDS = new Set(['observe', 'wait', 'screenshot', 'tabs', 'select-tab', 'reconcile', ...AGENT_PAGE_COMMANDS]);
export const isReadCommand = kind => READ_KINDS.has(kind);
// "browse" is an input spelling normalized to a guarded batch before validation.
export const COMMAND_KINDS = Object.freeze([...READ_KINDS, 'batch', 'control']);
export function actionHasEffect(action) {
  return typeof action.effect === 'boolean' ? action.effect : defaultEffect(action.type);
}

export function isAgentContainerScroll(action) {
  return action?.type === 'scroll' && Boolean(action.target) && action.target.x === undefined && action.value !== undefined;
}

function guardedTarget(action) {
  const { target, expected, type, kind } = action;
  return actionHasEffect(action) && (kind === undefined || kind === type) && target && target.x === undefined &&
    (expected?.target || expected?.selector) && (
      ['value', 'text', 'includes', 'attribute', 'checked'].some(key => Object.hasOwn(expected, key)) ||
      (type === 'select' ? Object.hasOwn(expected, 'values') : expected.state === 'visible')
    );
}

export function validateAgentTableAction(action) {
  const invalid = (code, message) => { throw Object.assign(new Error(message), { code, statusCode: 400 }); };
  if (isAgentContainerScroll(action)) {
    const { value } = action;
    if ((action.kind !== undefined && action.kind !== 'scroll') || !value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length ||
        Object.keys(value).some(key => !['x', 'y'].includes(key) || !Number.isFinite(value[key]) || Math.abs(value[key]) > MAX_CONTAINER_DELTA)) {
      invalid('INVALID_CONTAINER_SCROLL', `A targeted scroll uses finite x/y deltas of at most ${MAX_CONTAINER_DELTA} CSS pixels`);
    }
  }
  if (action?.type !== 'select' || action.strategy === undefined) return;
  const { value } = action;
  if (action.strategy !== 'portal' || typeof value !== 'string' || !value.trim() || value.length > 256 || !guardedTarget(action)) {
    invalid('INVALID_PORTAL_SELECT', 'Portal select requires an exact trigger, one exact option name, and a positive DOM readback');
  }
}

export function validatePasteContent(action) {
  if (action.type !== 'paste-content') return;
  const { value, format } = action;
  if (typeof value !== 'string' || !value.length || Buffer.byteLength(value) > MAX_PASTE_BYTES ||
      format !== undefined && !['text', 'tsv', 'html'].includes(format) || !guardedTarget(action)) {
    throw Object.assign(new Error('Paste requires text, TSV or permitted HTML up to 64 KiB, an exact editor, and a positive DOM result'), { code: 'INVALID_PASTE_CONTENT', statusCode: 400 });
  }
}

export const MAX_DROP_FILES = 4;
export const MAX_DROP_BYTES = 8 * 1024 * 1024;

export function isDropFilePath(value) {
  if (typeof value !== 'string' || value.length > 1024 || !path.isAbsolute(value) || /[\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (process.platform !== 'win32') return !value.startsWith('//') && !value.split('/').some((part) => part === '.' || part === '..');
  if (!/^[A-Za-z]:[\\/](?![\\/])/u.test(value)) return false;
  return !value.slice(3).split(/[\\/]/u).some((part) => !part || /[<>:"|?*]|[ .]$/u.test(part) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(part));
}

export function dropFilePaths(value) {
  const paths = Array.isArray(value) ? value : [value];
  if (!paths.length || paths.length > MAX_DROP_FILES || !paths.every(isDropFilePath)) return null;
  const normalized = paths.map(p => process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p));
  return new Set(normalized).size === paths.length ? paths : null;
}

export function validateDropFilesAction(action) {
  if (action?.type !== 'drop-files') return;
  const { target, value } = action;
  if (!dropFilePaths(value) ||
      !guardedTarget(action) || target.frameId || target.frameUrl || target.deepRef) {
    throw Object.assign(new Error('File drop requires up to four authorized absolute local file paths, one exact top-page target, and a positive DOM result'), { code: 'INVALID_FILE_DROP', statusCode: 400 });
  }
}

// Static input rules are shared by Manager admission and Worker dispatch.
// Live page, Profile and authority checks remain with each caller.
export function validateAgentActionShape(action) {
  // Manager-only effect reservations can omit a primitive. They never
  // grant a browser gesture: Worker dispatch still requires ACTION_TYPES.
  if (action?.type === undefined) return;
  if (!definition(action.type)) throw Object.assign(new Error('Unknown action type'), { code: 'INVALID_ACTION', statusCode: 400 });
  if (action.type === 'key' && (typeof action.value !== 'string' || !action.value.length)) {
    throw Object.assign(new Error('Use {type:"key", target:{...}, value:"Escape"}; key names belong in value.'), { code: 'INVALID_ACTION', statusCode: 400 });
  }
  if (action.type === 'scroll' || action.type === 'select') return validateAgentTableAction(action);
  if (action.type === 'drop-files') return validateDropFilesAction(action);
  if (action.type === 'paste-content') return validatePasteContent(action);
}

export function sameDocument(first, second) {
  if (first === second) return true;
  const documentPart = (version) => typeof version === 'string' && version.split(':').length >= 3 ? version.split(':').slice(1, -1).join(':') : null;
  const a = documentPart(first), b = documentPart(second);
  return Boolean(a && b && a === b);
}

export function normalizeOperationsCommand(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const supplied = Object.hasOwn(value, 'commandId');
  if (supplied && (typeof value.commandId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(value.commandId))) {
    throw Object.assign(new Error('Supply a stable commandId or omit the field.'), { code: 'INVALID_COMMAND_ID', statusCode: 400 });
  }
  const commandId = supplied ? value.commandId : `cmd_${randomUUID().replaceAll('-', '')}`;
  const command = { ...value, schemaVersion: value.schemaVersion ?? 1, commandId, payload: { ...value.payload } };
  if (command.kind === 'extract') validateRowTool(command.payload);
  // Only the Agent can declare a public browsing intent. Never guess from link
  // text, a site lesson or the task goal. Keep ordinary batch defaults intact.
  const browsing = command.kind === 'browse';
  if (browsing) {
    command.kind = 'batch';
    command.payload.browse = true;
  }
  if (command.kind === 'batch') {
    if (command.payload.browse === true && command.payload.businessRecord !== undefined) {
      throw Object.assign(new Error('Browsing commands cannot record business results.'), { code: 'INVALID_BROWSE_ACTION', statusCode: 400 });
    }
    const prefix = createHash('sha256').update(commandId).digest('hex').slice(0, 24);
    command.payload.preconditions ??= [];
    command.payload.stopConditions ??= [];
    command.payload.verify ??= [];
    if (Array.isArray(command.payload.actions)) command.payload.actions = command.payload.actions.map((action, index) => {
      if (command.payload.browse === true) {
        if (!gestureForm(action?.type) ||
            (!browsing || action.effect !== undefined) && action.effect !== false || action.kind !== undefined && action.kind !== action.type ||
            ['preflightId', 'dialog', 'interaction', 'transport', 'evidence', 'businessKey', 'proposed', 'strategy'].some(key => action[key] !== undefined) ||
            action.target?.x !== undefined || action.type === 'key' && !action.target) {
          throw Object.assign(new Error('Browsing requires local page actions only. Keep submissions and guarded actions in a regular batch.'), { code: 'INVALID_BROWSE_ACTION', statusCode: 400 });
        }
      }
      return { ...action, actionId: action.actionId || `action_${prefix}_${index + 1}`, effect: command.payload.browse === true ? false : actionHasEffect(action) };
    });
    if (Array.isArray(command.payload.actions)) validateChangedRead(command.payload);
    if (command.payload.outcome !== undefined) command.payload.outcome = normalizeBrowseOutcome(command.payload);
    if (command.payload.collectPage !== undefined) {
      const { collectPage, actions, rowSpec } = command.payload;
      const [nav, read] = Array.isArray(actions) ? actions : [];
      const url = typeof nav?.value === 'string' && nav.value.length <= 4096 && URL.parse(nav.value);
      if (rowSpec !== undefined) validateRowSpec(rowSpec);
      if (collectPage !== true || actions?.length !== 2 || nav?.type !== 'navigate' || read?.type !== 'read' ||
          !url || !/^https?:$/u.test(url.protocol) || url.username || url.password || url.href !== nav.value ||
          typeof read.target?.selector !== 'string' || !read.target.selector.trim() ||
          read.target.selector.length > 512 || Object.keys(read.target).length !== 1 ||
          rowSpec && (read.target.selector !== rowSpec.rows || !cleanInformationURL(url.href)) ||
          actions.some(a => a.effect || Object.keys(a).some(k => !['actionId', 'type', 'effect', a === nav ? 'value' : 'target'].includes(k))) ||
          Object.keys(command.payload).some(k => !['collectPage', 'actions', 'rowSpec'].includes(k) &&
            !(['preconditions', 'stopConditions', 'verify'].includes(k) && command.payload[k]?.length === 0))) {
        throw Object.assign(new Error('Collect one explicit URL and one selector per batch.'), { code: 'INVALID_COLLECTION_PAGE', statusCode: 400 });
      }
    }
    if (command.payload.rowSpec !== undefined && command.payload.collectPage !== true) throw Object.assign(
      Error('Row extraction requires a guarded collection page'), { code: 'INVALID_COLLECTION_PAGE', statusCode: 400 });
  }
  return command;
}

// A delta is meaningful only when sampled in the same command before the
// specified gesture. Reject malformed pairs before any earlier step runs.
export function validateChangedRead({ actions, direct, browse }) {
  const refOnly = target => typeof target?.ref === 'string' && /^r[1-9]\d{0,15}$/u.test(target.ref) &&
    Object.keys(target).length === 1;
  for (const [i, step] of actions.entries()) {
    if (step?.changed === undefined) continue;
    const trigger = actions[i - 1];
    if (direct !== true || browse !== true || step.changed !== true || step.type !== 'read' ||
        i !== actions.length - 1 || !refOnly(step.target) || !['click','key'].includes(trigger?.type) ||
        !refOnly(trigger.target) || step.pageId !== undefined || trigger.pageId !== undefined) {
      throw Object.assign(new Error('End a direct group with click/key REF then read REF changed.'), {
        code: 'INVALID_CHANGED_READ', statusCode: 400
      });
    }
  }
}
