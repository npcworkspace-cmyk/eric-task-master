import { JsonStore } from './json-store.mjs';

const STORE_VERSION = 1;
const ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/u;
const TOKEN_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
const OPERATION_STATES = new Set(['queued', 'running', 'succeeded', 'failed', 'outcome_unknown']);
const MAX_INTERNAL_METADATA_LENGTH = 512;

const RECORD_KEYS = new Set([
  'operationId',
  'profileId',
  'requesterId',
  'bundleFingerprint',
  'state',
  'stage',
  'startedAt',
  'completedAt',
  'counts',
  'verification',
  'loginSite',
  'error'
]);
const STORED_RECORD_KEYS = new Set([
  'operationId',
  'profileId',
  'internalRequesterId',
  'internalBundleFingerprint',
  'state',
  'stage',
  'createdAt',
  'updatedAt',
  'startedAt',
  'completedAt',
  'counts',
  'verification',
  'loginSite',
  'error'
]);
const COUNT_KEYS = new Set([
  'cookieCount',
  'localStorageCount',
  'sessionStorageCount',
  'indexedDbCount'
]);
const LOGIN_SITE_KEYS = new Set([
  'id',
  'origin',
  'scopeDomain',
  'host',
  'cookieState',
  'cookieCount',
  'sessionCookieCount',
  'persistentCookieCount',
  'expiredCookieCount',
  'expiringSoonCookieCount',
  'originCount',
  'localStorageCount',
  'sessionStorageCount',
  'indexedDbCount',
  'earliestExpiryAt',
  'latestExpiryAt',
  'coverage',
  'capturedAt',
  'updatedAt',
  'lastAppliedAt',
  'lastVerifiedAt',
  'verification'
]);
const LOGIN_SITE_COUNT_KEYS = new Set([
  'cookieCount',
  'sessionCookieCount',
  'persistentCookieCount',
  'expiredCookieCount',
  'expiringSoonCookieCount',
  'originCount',
  'localStorageCount',
  'sessionStorageCount',
  'indexedDbCount'
]);
const LOGIN_SITE_TIMESTAMP_KEYS = new Set([
  'earliestExpiryAt',
  'latestExpiryAt',
  'capturedAt',
  'updatedAt',
  'lastAppliedAt',
  'lastVerifiedAt'
]);
const LOGIN_COVERAGE = new Set([
  'cookies',
  'localStorage',
  'sessionStorage',
  'indexedDB'
]);

export class SessionImportOperationStoreError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'SessionImportOperationStoreError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function invalid(message) {
  throw new SessionImportOperationStoreError('INVALID_SESSION_IMPORT_OPERATION', message);
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertExactKeys(value, allowed, label) {
  if (!plainObject(value)) invalid(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(`${label}.${key} is not allowed`);
  }
}

function id(value, label) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    invalid(`${label} is invalid`);
  }
  return value;
}

function internalMetadata(value, label) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_INTERNAL_METADATA_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    invalid(`${label} is invalid`);
  }
  return value;
}

function token(value, label) {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
    invalid(`${label} is invalid`);
  }
  return value;
}

function timestamp(value, label, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || value.length > 64 || Number.isNaN(Date.parse(value))) {
    invalid(`${label} is invalid`);
  }
  return value;
}

function count(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(`${label} is invalid`);
  return value;
}

function normalizeCounts(value) {
  assertExactKeys(value, COUNT_KEYS, 'counts');
  const normalized = {};
  for (const [key, entry] of Object.entries(value)) normalized[key] = count(entry, `counts.${key}`);
  return normalized;
}

function shortString(value, label, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    invalid(`${label} is invalid`);
  }
  return value;
}

function normalizeLoginSite(value) {
  assertExactKeys(value, LOGIN_SITE_KEYS, 'loginSite');
  const normalized = {};
  for (const [key, entry] of Object.entries(value)) {
    if (LOGIN_SITE_COUNT_KEYS.has(key)) {
      normalized[key] = count(entry, `loginSite.${key}`);
    } else if (LOGIN_SITE_TIMESTAMP_KEYS.has(key)) {
      normalized[key] = timestamp(entry, `loginSite.${key}`, { nullable: true });
    } else if (key === 'origin') {
      let parsed;
      try {
        parsed = new URL(entry);
      } catch {
        invalid('loginSite.origin is invalid');
      }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== entry) {
        invalid('loginSite.origin is invalid');
      }
      normalized.origin = entry;
    } else if (key === 'coverage') {
      if (
        !Array.isArray(entry) ||
        entry.length > LOGIN_COVERAGE.size ||
        entry.some((item) => !LOGIN_COVERAGE.has(item)) ||
        new Set(entry).size !== entry.length
      ) {
        invalid('loginSite.coverage is invalid');
      }
      normalized.coverage = [...entry];
    } else if (key === 'id') {
      normalized.id = id(entry, 'loginSite.id');
    } else if (key === 'scopeDomain' || key === 'host') {
      normalized[key] = shortString(entry, `loginSite.${key}`, 253);
    } else {
      normalized[key] = token(entry, `loginSite.${key}`);
    }
  }
  return normalized;
}

function normalizeError(value) {
  assertExactKeys(value, new Set(['code', 'retryable']), 'error');
  if (typeof value.code !== 'string' || !ERROR_CODE_PATTERN.test(value.code)) {
    invalid('error.code is invalid');
  }
  if ('retryable' in value && typeof value.retryable !== 'boolean') {
    invalid('error.retryable is invalid');
  }
  return {
    code: value.code,
    ...('retryable' in value ? { retryable: value.retryable } : {})
  };
}

function normalizePatch(value) {
  assertExactKeys(value, RECORD_KEYS, 'operation');
  const normalized = {
    operationId: id(value.operationId, 'operationId'),
    profileId: id(value.profileId, 'profileId'),
    internalRequesterId: internalMetadata(value.requesterId, 'requesterId'),
    internalBundleFingerprint: internalMetadata(value.bundleFingerprint, 'bundleFingerprint')
  };
  if ('state' in value) {
    normalized.state = token(value.state, 'state');
    if (!OPERATION_STATES.has(normalized.state)) invalid('state is not supported');
  }
  if ('stage' in value) normalized.stage = token(value.stage, 'stage');
  for (const key of ['startedAt', 'completedAt']) {
    if (key in value) normalized[key] = timestamp(value[key], key, { nullable: true });
  }
  if ('counts' in value) normalized.counts = value.counts === null ? null : normalizeCounts(value.counts);
  if ('verification' in value) {
    normalized.verification = value.verification === null
      ? null
      : token(value.verification, 'verification');
  }
  if ('loginSite' in value) {
    normalized.loginSite = value.loginSite === null ? null : normalizeLoginSite(value.loginSite);
  }
  if ('error' in value) normalized.error = value.error === null ? null : normalizeError(value.error);
  return normalized;
}

function publicRecord(record) {
  return structuredClone(Object.fromEntries([
    ['operationId', record.operationId],
    ['profileId', record.profileId],
    ['state', record.state],
    ['stage', record.stage],
    ['createdAt', record.createdAt],
    ['updatedAt', record.updatedAt],
    ['startedAt', record.startedAt],
    ['completedAt', record.completedAt],
    ['counts', record.counts],
    ['verification', record.verification],
    ['loginSite', record.loginSite],
    ['error', record.error]
  ].filter(([, value]) => value !== undefined)));
}

function validateStoredRecord(record) {
  assertExactKeys(record, STORED_RECORD_KEYS, 'stored operation');
  const normalized = normalizePatch({
    operationId: record.operationId,
    profileId: record.profileId,
    requesterId: record.internalRequesterId,
    bundleFingerprint: record.internalBundleFingerprint,
    ...Object.fromEntries([
      ['state', record.state],
      ['stage', record.stage],
      ['startedAt', record.startedAt],
      ['completedAt', record.completedAt],
      ['counts', record.counts],
      ['verification', record.verification],
      ['loginSite', record.loginSite],
      ['error', record.error]
    ].filter(([, value]) => value !== undefined))
  });
  if (!normalized.state || !normalized.stage) invalid('stored operation state and stage are required');
  timestamp(record.createdAt, 'createdAt');
  timestamp(record.updatedAt, 'updatedAt');
}

function validateDatabase(database) {
  assertExactKeys(database, new Set(['version', 'operations']), 'operation store');
  if (database.version !== STORE_VERSION || !Array.isArray(database.operations)) {
    invalid('operation store format is unsupported');
  }
  const operationIds = new Set();
  for (const record of database.operations) {
    validateStoredRecord(record);
    if (operationIds.has(record.operationId)) invalid('operation store contains a duplicate operationId');
    operationIds.add(record.operationId);
  }
  return database;
}

export class SessionImportOperationStore {
  #store;
  #now;

  constructor({ filePath, now = Date.now } = {}) {
    if (!filePath) throw new TypeError('filePath is required');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.#store = new JsonStore(filePath, () => ({ version: STORE_VERSION, operations: [] }));
    this.#now = now;
  }

  get filePath() {
    return this.#store.filePath;
  }

  async init() {
    await this.#store.init();
    validateDatabase(await this.#store.read());
  }

  async list({ profileId } = {}) {
    await this.init();
    if (profileId !== undefined) id(profileId, 'profileId');
    return (await this.#store.read()).operations
      .filter((record) => profileId === undefined || record.profileId === profileId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(publicRecord);
  }

  async inspectInternal({ profileId } = {}) {
    await this.init();
    if (profileId !== undefined) id(profileId, 'profileId');
    return structuredClone((await this.#store.read()).operations
      .filter((record) => profileId === undefined || record.profileId === profileId));
  }

  async get(operationId) {
    await this.init();
    id(operationId, 'operationId');
    const record = (await this.#store.read()).operations
      .find((entry) => entry.operationId === operationId);
    return record ? publicRecord(record) : null;
  }

  async authorize({ operationId, profileId, requesterId, bundleFingerprint }) {
    await this.init();
    id(operationId, 'operationId');
    id(profileId, 'profileId');
    internalMetadata(requesterId, 'requesterId');
    if (bundleFingerprint !== undefined) {
      internalMetadata(bundleFingerprint, 'bundleFingerprint');
    }
    const record = (await this.#store.read()).operations
      .find((entry) => entry.operationId === operationId);
    const authorized = Boolean(
      record &&
      record.profileId === profileId &&
      record.internalRequesterId === requesterId
    );
    return {
      found: Boolean(record),
      authorized,
      sameBundle: bundleFingerprint === undefined
        ? null
        : authorized && record.internalBundleFingerprint === bundleFingerprint,
      record: authorized ? publicRecord(record) : null
    };
  }

  async upsert(value) {
    const patch = normalizePatch(value);
    let result;
    await this.init();
    await this.#store.update((database) => {
      validateDatabase(database);
      const index = database.operations.findIndex((entry) => entry.operationId === patch.operationId);
      const existing = index === -1 ? null : database.operations[index];
      if (existing && existing.profileId !== patch.profileId) {
        throw new SessionImportOperationStoreError(
          'SESSION_IMPORT_OPERATION_CONFLICT',
          'operationId is already bound to another Profile',
          409
        );
      }
      if (existing && existing.internalRequesterId !== patch.internalRequesterId) {
        throw new SessionImportOperationStoreError(
          'SESSION_IMPORT_OPERATION_ACCESS_DENIED',
          'Session import operation is owned by another requester',
          403
        );
      }
      if (existing && existing.internalBundleFingerprint !== patch.internalBundleFingerprint) {
        throw new SessionImportOperationStoreError(
          'SESSION_IMPORT_OPERATION_CONFLICT',
          'operationId is already bound to another import bundle',
          409
        );
      }
      if (!existing && (!patch.state || !patch.stage)) {
        invalid('state and stage are required when creating an operation');
      }

      const updatedAt = new Date(this.#now()).toISOString();
      const next = existing
        ? { ...existing, ...patch, createdAt: existing.createdAt, updatedAt }
        : { ...patch, createdAt: updatedAt, updatedAt };
      validateStoredRecord(next);
      if (index === -1) database.operations.push(next);
      else database.operations[index] = next;
      result = publicRecord(next);
    });
    return result;
  }
}
