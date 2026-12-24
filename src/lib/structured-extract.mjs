import { redactSensitiveText } from './redaction.mjs';

export const ROW_BYTES = 1024 * 1024;
export const DATASET_BYTES = 8 * ROW_BYTES;
export const ROW_PAGES = 60;
const artifactPattern = /^rows-[a-f0-9]{64}\.jsonl$/u;
const fieldName = name => /^[a-z][a-z0-9_]{0,31}$/iu.test(name) &&
  !/^(?:constructor|prototype)$|password|passcode|token|cookie|credential|authorization|secret|otp/iu.test(name);
const css = value => typeof value === 'string' && value.length <= 512 && value.trim() && redactSensitiveText(value) === value;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validKeys = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const invalid = () => Object.assign(Error('Use bounded row/field selectors, supported attributes, a unique field and an expected row count'), {
  code: 'INVALID_ROW_EXTRACTION', statusCode: 400
});

export function validateRowSpec(spec) {
  if (!validKeys(spec, ['rows', 'fields', 'uniqueBy', 'expectedRowsPerPage']) || !css(spec.rows) || !object(spec.fields) ||
      !Object.hasOwn(spec.fields, spec.uniqueBy) || !Number.isSafeInteger(spec.expectedRowsPerPage) ||
      spec.expectedRowsPerPage < 1 || spec.expectedRowsPerPage > 500) throw invalid();
  const fields = Object.entries(spec.fields);
  if (!fields.length || fields.length > 12 || fields.some(([name, field]) => !fieldName(name) ||
      !(css(field) || validKeys(field, ['selector', 'attribute']) && css(field.selector) && ['title', 'href'].includes(field.attribute)))) {
    throw invalid();
  }
  return spec;
}

export function rowArtifact(value, maxBytes = ROW_BYTES) {
  return object(value) && typeof value.file === 'string' && artifactPattern.test(value.file) &&
    Number.isSafeInteger(value.count) && value.count > 0 && value.count <= ROW_PAGES * 500 &&
    Number.isSafeInteger(value.bytes) && value.bytes > 0 && value.bytes <= maxBytes;
}

export function validateRowTool(payload) {
  if (payload?.mode === 'rows-preview') {
    if (!validKeys(payload, ['mode', 'spec'])) throw invalid();
    validateRowSpec(payload.spec);
  } else if (payload?.mode === 'rows-finalize') {
    if (!validKeys(payload, ['mode', 'spec', 'parts']) || !Array.isArray(payload.parts) ||
        !payload.parts.length || payload.parts.length > ROW_PAGES ||
        payload.parts.some(part => !validKeys(part, ['file', 'count', 'bytes']) || !rowArtifact(part))) throw invalid();
    validateRowSpec(payload.spec);
    if (payload.parts.some(part => part.count !== payload.spec.expectedRowsPerPage)) throw invalid();
  }
}
