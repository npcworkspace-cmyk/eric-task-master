import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID
} from 'node:crypto';
import { chmod, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const VAULT_FILE = '.taskmaster-login-state.vault';
const VAULT_VERSION = 3;
const READABLE_VAULT_VERSIONS = new Set([1, 2, VAULT_VERSION]);
const EXPIRING_SOON_MS = 7 * 24 * 60 * 60_000;
const PROFILE_ID = /^profile_[a-f0-9]{32}$/u;
const SESSION_IMPORT_OWNER = /^session-import:[a-zA-Z0-9._:-]{1,128}$/u;
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const BUNDLE_FINGERPRINT = /^[a-f0-9]{64}$/u;

function clone(value) {
  return structuredClone(value);
}

function keyFromSecret(secret) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new TypeError('login-state vault secret must contain at least 32 characters');
  }
  return createHash('sha256').update(secret, 'utf8').digest();
}

function siteId(scopeDomain) {
  return `login_${createHash('sha256').update(scopeDomain).digest('hex').slice(0, 24)}`;
}

function validProfile(profile) {
  return Boolean(
    profile && PROFILE_ID.test(profile.id || '') && typeof profile.userDataDir === 'string'
  );
}

function validOrigin(value) {
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== value) {
    throw new TypeError('login-state origin must be an HTTP(S) origin');
  }
  return parsed.origin;
}

function expirationSeconds(cookie) {
  const value = cookie?.expirationDate ?? cookie?.expires;
  return Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}

function persistentExpirationSeconds(cookie) {
  return cookie?.session === true ? null : expirationSeconds(cookie);
}

function coverage(items) {
  return [...new Set(items.filter((item) => typeof item === 'string'))].slice(0, 16);
}

function originSnapshot(record, origin) {
  const rawSnapshots = Array.isArray(record.originSnapshots)
    ? record.originSnapshots
    : record.originSnapshots && typeof record.originSnapshots === 'object'
      ? Object.entries(record.originSnapshots).map(([snapshotOrigin, snapshot]) => ({
          ...snapshot,
          origin: snapshot?.origin || snapshotOrigin
        }))
      : [{
          origin: record.origin,
          sourceUrl: record.sourceUrl,
          localStorage: record.localStorage,
          sessionStorage: record.sessionStorage,
          indexedDB: record.indexedDB,
          coverage: record.coverage,
          capturedAt: record.capturedAt,
          updatedAt: record.updatedAt
        }];
  const snapshots = new Map();
  for (const snapshot of rawSnapshots) {
    let snapshotOrigin;
    try {
      snapshotOrigin = validOrigin(snapshot?.origin);
    } catch {
      continue;
    }
    snapshots.set(snapshotOrigin, {
      origin: snapshotOrigin,
      sourceUrl: snapshotOrigin,
      localStorage: Array.isArray(snapshot.localStorage) ? snapshot.localStorage : [],
      sessionStorage: Array.isArray(snapshot.sessionStorage) ? snapshot.sessionStorage : [],
      indexedDB: Array.isArray(snapshot.indexedDB) ? snapshot.indexedDB : [],
      coverage: coverage(Array.isArray(snapshot.coverage) ? snapshot.coverage : []),
      capturedAt: snapshot.capturedAt || record.capturedAt,
      updatedAt: snapshot.updatedAt || record.updatedAt
    });
  }
  return origin === undefined ? [...snapshots.values()] : snapshots.get(origin) || null;
}

function normalizeRecord(record) {
  const origin = validOrigin(record.origin);
  const hostname = new URL(origin).hostname.toLowerCase();
  const scopeDomain = String(record.scopeDomain || hostname).replace(/^\./, '').toLowerCase();
  if (!scopeDomain || (hostname !== scopeDomain && !hostname.endsWith(`.${scopeDomain}`))) {
    throw new TypeError('login-state scope must contain its origin');
  }
  const snapshots = originSnapshot(record);
  return {
    id: record.id,
    origin,
    scopeDomain,
    sourceUrl: origin,
    cookies: Array.isArray(record.cookies) ? record.cookies : [],
    originSnapshots: snapshots,
    coverage: coverage(snapshots.flatMap((snapshot) => snapshot.coverage)),
    capturedAt: record.capturedAt,
    updatedAt: record.updatedAt,
    lastAppliedAt: record.lastAppliedAt || null,
    lastVerifiedAt: record.lastVerifiedAt || null,
    verification: record.verification || 'unverified'
  };
}

function runtimeRecord(record) {
  const normalized = normalizeRecord(record);
  return {
    ...normalized,
    sessionStorage: normalized.originSnapshots.flatMap((snapshot) => (
      snapshot.sessionStorage.map((entry) => ({ ...entry, origin: snapshot.origin }))
    ))
  };
}

function validImportOwner(ownerId) {
  if (typeof ownerId !== 'string' || !SESSION_IMPORT_OWNER.test(ownerId)) {
    throw new TypeError('login-state import owner is invalid');
  }
  return ownerId;
}

function validOperationId(operationId) {
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) {
    throw new TypeError('login-state import operation id is invalid');
  }
  return operationId.toLowerCase();
}

function validRequesterId(requesterId) {
  if (
    typeof requesterId !== 'string' || requesterId.length < 1 || requesterId.length > 256 ||
    /[\u0000-\u001f\u007f]/u.test(requesterId)
  ) {
    throw new TypeError('login-state import requester is invalid');
  }
  return requesterId;
}

function validBundleFingerprint(bundleFingerprint) {
  if (typeof bundleFingerprint !== 'string' || !BUNDLE_FINGERPRINT.test(bundleFingerprint)) {
    throw new TypeError('login-state import bundle fingerprint is invalid');
  }
  return bundleFingerprint;
}

function publicImportSummary(bundle) {
  const entries = (name) => Array.isArray(bundle?.[name]) ? bundle[name].length : 0;
  return {
    cookieCount: entries('cookies'),
    localStorageCount: entries('localStorage'),
    sessionStorageCount: entries('sessionStorage'),
    indexedDbCount: entries('indexedDB')
  };
}

function normalizePublicImportSummary(summary) {
  const normalized = {};
  for (const key of ['cookieCount', 'localStorageCount', 'sessionStorageCount', 'indexedDbCount']) {
    const value = Number(summary?.[key] ?? 0);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError('login-state import public summary is invalid');
    }
    normalized[key] = value;
  }
  return normalized;
}

function normalizeOperationMetadata(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('login-state import operation metadata is invalid');
  }
  return {
    operationId: validOperationId(value.operationId),
    requesterId: validRequesterId(value.requesterId),
    bundleFingerprint: validBundleFingerprint(value.bundleFingerprint),
    publicSummary: normalizePublicImportSummary(value.publicSummary)
  };
}

function requestedOperationMetadata(options, bundle) {
  const values = [options?.operationId, options?.requesterId, options?.bundleFingerprint];
  if (values.every((value) => value === undefined)) return null;
  if (values.some((value) => value === undefined)) {
    throw new TypeError('login-state import operation metadata must be complete');
  }
  return normalizeOperationMetadata({
    operationId: options.operationId,
    requesterId: options.requesterId,
    bundleFingerprint: options.bundleFingerprint,
    publicSummary: publicImportSummary(bundle)
  });
}

function normalizePendingImport(pendingImport) {
  if (pendingImport === undefined || pendingImport === null) return null;
  if (!pendingImport || typeof pendingImport !== 'object' || Array.isArray(pendingImport)) {
    throw new TypeError('login-state import journal is invalid');
  }
  const ownerId = validImportOwner(pendingImport.ownerId);
  if (typeof pendingImport.targetSiteId !== 'string' || !pendingImport.targetSiteId) {
    throw new TypeError('login-state import journal target is invalid');
  }
  if (!Number.isSafeInteger(pendingImport.previousIndex) || pendingImport.previousIndex < -1) {
    throw new TypeError('login-state import journal index is invalid');
  }
  if (typeof pendingImport.preparedAt !== 'string' || Number.isNaN(Date.parse(pendingImport.preparedAt))) {
    throw new TypeError('login-state import journal timestamp is invalid');
  }
  const operation = normalizeOperationMetadata(pendingImport.operation);
  return {
    ownerId,
    preparedAt: pendingImport.preparedAt,
    targetSiteId: pendingImport.targetSiteId,
    previousIndex: pendingImport.previousIndex,
    previousSite: pendingImport.previousSite ? normalizeRecord(pendingImport.previousSite) : null,
    operation
  };
}

function normalizeLastImport(lastImport) {
  if (lastImport === undefined || lastImport === null) return null;
  if (!lastImport || typeof lastImport !== 'object' || Array.isArray(lastImport)) {
    throw new TypeError('login-state import settlement is invalid');
  }
  const ownerId = validImportOwner(lastImport.ownerId);
  if (!['committed', 'rolled_back'].includes(lastImport.outcome)) {
    throw new TypeError('login-state import settlement outcome is invalid');
  }
  if (typeof lastImport.settledAt !== 'string' || Number.isNaN(Date.parse(lastImport.settledAt))) {
    throw new TypeError('login-state import settlement timestamp is invalid');
  }
  return {
    ownerId,
    outcome: lastImport.outcome,
    settledAt: lastImport.settledAt,
    targetSiteId: typeof lastImport.targetSiteId === 'string' && lastImport.targetSiteId
      ? lastImport.targetSiteId
      : null,
    operation: normalizeOperationMetadata(lastImport.operation)
  };
}

function upsertedSiteState(sites, bundle, verification, nowMs) {
  const origin = validOrigin(bundle?.origin);
  const hostname = new URL(origin).hostname.toLowerCase();
  const scopeDomain = String(bundle.scopeDomain || hostname).replace(/^\./, '').toLowerCase();
  if (!scopeDomain || (hostname !== scopeDomain && !hostname.endsWith(`.${scopeDomain}`))) {
    throw new TypeError('login-state scope must contain its origin');
  }
  const protocol = new URL(origin).protocol;
  const id = siteId(`${protocol}//${scopeDomain}`);
  const index = sites.findIndex((site) => (
    site.id === id || (
      site.scopeDomain === scopeDomain && new URL(site.origin).protocol === protocol
    )
  ));
  const existing = index === -1 ? null : sites[index];
  const now = new Date(nowMs).toISOString();
  const snapshots = existing ? originSnapshot(existing) : [];
  const snapshotIndex = snapshots.findIndex((snapshot) => snapshot.origin === origin);
  const existingSnapshot = snapshotIndex === -1 ? null : snapshots[snapshotIndex];
  const snapshot = {
    origin,
    sourceUrl: origin,
    localStorage: clone(bundle.localStorage || []),
    sessionStorage: clone(bundle.sessionStorage || []),
    indexedDB: clone(bundle.indexedDB || []),
    coverage: coverage(Array.isArray(bundle.coverage) ? bundle.coverage : []),
    capturedAt: existingSnapshot?.capturedAt || now,
    updatedAt: now
  };
  if (snapshotIndex === -1) snapshots.push(snapshot);
  else snapshots[snapshotIndex] = snapshot;
  const record = {
    id,
    origin,
    scopeDomain,
    sourceUrl: origin,
    cookies: clone(bundle.cookies || []),
    originSnapshots: snapshots,
    coverage: coverage(snapshots.flatMap((item) => item.coverage)),
    capturedAt: existing?.capturedAt || now,
    updatedAt: now,
    lastAppliedAt: now,
    lastVerifiedAt: verification === 'verified' ? now : existing?.lastVerifiedAt || null,
    verification
  };
  return {
    record,
    sites: [...sites.filter((site) => !(
      site.id === id || (
        site.scopeDomain === scopeDomain && new URL(site.origin).protocol === protocol
      )
    )), record]
  };
}

function pendingImportError() {
  return Object.assign(
    new Error('Profile login-state import is pending durable settlement'),
    { code: 'LOGIN_STATE_IMPORT_PENDING' }
  );
}

function requireNoPendingImport(vault) {
  if (vault.pendingImport) throw pendingImportError();
}

function sitesBeforePendingImport(vault) {
  if (!vault.pendingImport) return vault.sites;
  const sites = vault.sites.filter((site) => site.id !== vault.pendingImport.targetSiteId);
  if (!vault.pendingImport.previousSite) return sites;
  const index = Math.min(vault.pendingImport.previousIndex, sites.length);
  sites.splice(Math.max(0, index), 0, vault.pendingImport.previousSite);
  return sites;
}

function metadata(record, nowMs) {
  const normalized = normalizeRecord(record);
  const cookies = normalized.cookies;
  const snapshots = normalized.originSnapshots;
  const expirations = cookies.map(persistentExpirationSeconds).filter((value) => value !== null);
  const nowSeconds = nowMs / 1_000;
  const expiredCookieCount = expirations.filter((value) => value <= nowSeconds).length;
  const expiringSoonCookieCount = expirations.filter((value) => (
    value > nowSeconds && value * 1_000 <= nowMs + EXPIRING_SOON_MS
  )).length;
  const futureExpirations = expirations.filter((value) => value > nowSeconds).sort((a, b) => a - b);
  const sessionCookieCount = cookies.filter((cookie) => (
    persistentExpirationSeconds(cookie) === null
  )).length;
  let cookieState = 'current';
  if (cookies.length === 0) cookieState = 'empty';
  else if (expiredCookieCount === cookies.length) cookieState = 'expired';
  else if (expiredCookieCount > 0) cookieState = 'partially_expired';
  else if (expiringSoonCookieCount > 0) cookieState = 'expiring_soon';
  else if (sessionCookieCount === cookies.length) cookieState = 'session_only';

  return {
    id: normalized.id,
    origin: normalized.origin,
    scopeDomain: normalized.scopeDomain,
    host: normalized.scopeDomain,
    capturedAt: normalized.capturedAt,
    updatedAt: normalized.updatedAt,
    lastAppliedAt: normalized.lastAppliedAt,
    lastVerifiedAt: normalized.lastVerifiedAt,
    verification: normalized.verification,
    cookieState,
    cookieCount: cookies.length,
    sessionCookieCount,
    persistentCookieCount: cookies.length - sessionCookieCount,
    expiredCookieCount,
    expiringSoonCookieCount,
    earliestExpiryAt: futureExpirations.length
      ? new Date(futureExpirations[0] * 1_000).toISOString()
      : null,
    latestExpiryAt: futureExpirations.length
      ? new Date(futureExpirations.at(-1) * 1_000).toISOString()
      : null,
    originCount: snapshots.length,
    localStorageCount: snapshots.reduce((total, snapshot) => total + snapshot.localStorage.length, 0),
    sessionStorageCount: snapshots.reduce((total, snapshot) => total + snapshot.sessionStorage.length, 0),
    indexedDbCount: snapshots.reduce((total, snapshot) => total + snapshot.indexedDB.length, 0),
    coverage: normalized.coverage
  };
}

export class LoginStateVault {
  #key;
  #now;
  #tails = new Map();

  constructor({ secret, now = () => Date.now() } = {}) {
    this.#key = keyFromSecret(secret);
    this.#now = now;
  }

  async list(profile) {
    const vault = await this.#read(profile);
    const sites = sitesBeforePendingImport(vault);
    return sites.map((record) => metadata(record, this.#now()));
  }

  async summary(profile) {
    const sites = await this.list(profile);
    return {
      siteCount: sites.length,
      expiredSiteCount: sites.filter((site) => site.cookieState === 'expired').length,
      attentionSiteCount: sites.filter((site) => (
        ['expired', 'partially_expired', 'expiring_soon'].includes(site.cookieState)
        || site.verification === 'failed'
      )).length,
      lastUpdatedAt: sites.map((site) => site.updatedAt).filter(Boolean).sort().at(-1) || null
    };
  }

  async restore(profile) {
    const vault = await this.#read(profile);
    requireNoPendingImport(vault);
    return clone(vault.sites.map(runtimeRecord));
  }

  async snapshot(profile) {
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      const sites = sitesBeforePendingImport(vault);
      return clone(sites);
    });
  }

  async replace(profile, records) {
    if (!Array.isArray(records)) throw new TypeError('login-state snapshot must be an array');
    const snapshot = clone(records);
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      requireNoPendingImport(vault);
      const sites = snapshot.map(normalizeRecord);
      const keys = new Set();
      for (const site of sites) {
        const key = `${new URL(site.origin).protocol}//${site.scopeDomain}`;
        if (keys.has(key)) throw new TypeError('login-state snapshot contains duplicate sites');
        keys.add(key);
      }
      await this.#write(profile, {
        version: VAULT_VERSION,
        sites,
        pendingImport: null,
        lastImport: vault.lastImport
      });
      return sites.map((record) => metadata(record, this.#now()));
    });
  }

  async upsert(profile, bundle, { verification = 'unverified' } = {}) {
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      requireNoPendingImport(vault);
      const { sites, record } = upsertedSiteState(vault.sites, bundle, verification, this.#now());
      vault.sites = sites;
      await this.#write(profile, vault);
      return metadata(record, this.#now());
    });
  }

  async prepareImport(profile, ownerId, bundle, {
    verification = 'unverified',
    operationId,
    requesterId,
    bundleFingerprint
  } = {}) {
    validImportOwner(ownerId);
    const operation = requestedOperationMetadata(
      { operationId, requesterId, bundleFingerprint },
      bundle
    );
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      requireNoPendingImport(vault);
      const { sites, record } = upsertedSiteState(vault.sites, bundle, verification, this.#now());
      const previousIndex = vault.sites.findIndex((site) => site.id === record.id);
      const previousSite = previousIndex === -1 ? null : clone(vault.sites[previousIndex]);
      const preparedAt = new Date(this.#now()).toISOString();
      await this.#write(profile, {
        version: VAULT_VERSION,
        sites,
        pendingImport: {
          ownerId,
          preparedAt,
          targetSiteId: record.id,
          previousIndex,
          previousSite,
          operation
        },
        lastImport: vault.lastImport
      });
      return metadata(record, this.#now());
    });
  }

  async inspectImportJournal(profile) {
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      const pendingImport = vault.pendingImport
        ? {
            ownerId: vault.pendingImport.ownerId,
            preparedAt: vault.pendingImport.preparedAt,
            targetSiteId: vault.pendingImport.targetSiteId,
            ...(vault.pendingImport.operation || {})
          }
        : null;
      const lastImport = vault.lastImport
        ? {
            ownerId: vault.lastImport.ownerId,
            outcome: vault.lastImport.outcome,
            settledAt: vault.lastImport.settledAt,
            targetSiteId: vault.lastImport.targetSiteId,
            ...(vault.lastImport.operation || {})
          }
        : null;
      return clone({ pendingImport, lastImport });
    });
  }

  async readPreparedImport(profile, ownerId) {
    validImportOwner(ownerId);
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      if (!vault.pendingImport || vault.pendingImport.ownerId !== ownerId) {
        throw Object.assign(
          new Error('Profile login-state import journal is missing or belongs to another import'),
          { code: 'LOGIN_STATE_IMPORT_JOURNAL_MISMATCH' }
        );
      }
      const record = vault.sites.find((site) => site.id === vault.pendingImport.targetSiteId);
      if (!record) {
        throw Object.assign(
          new Error('Profile login-state import payload is missing'),
          { code: 'LOGIN_STATE_IMPORT_PAYLOAD_MISSING' }
        );
      }
      const snapshot = originSnapshot(record, record.origin);
      if (!snapshot) {
        throw Object.assign(
          new Error('Profile login-state import origin snapshot is missing'),
          { code: 'LOGIN_STATE_IMPORT_PAYLOAD_MISSING' }
        );
      }
      return clone({
        origin: record.origin,
        scopeDomain: record.scopeDomain,
        cookies: record.cookies,
        localStorage: snapshot.localStorage,
        sessionStorage: snapshot.sessionStorage,
        indexedDB: snapshot.indexedDB,
        coverage: snapshot.coverage,
        source: {
          extensionId: vault.pendingImport.operation?.requesterId || 'login-state-vault',
          tabUrl: record.origin
        }
      });
    });
  }

  async settleImport(profile, ownerId, outcome) {
    validImportOwner(ownerId);
    if (!['committed', 'rolled_back'].includes(outcome)) {
      throw new TypeError('login-state import outcome is invalid');
    }
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      if (!vault.pendingImport) {
        if (vault.lastImport?.ownerId === ownerId && vault.lastImport.outcome === outcome) {
          return { ownerId, outcome, alreadySettled: true };
        }
        throw Object.assign(
          new Error('Profile login-state import journal is missing or belongs to another import'),
          { code: 'LOGIN_STATE_IMPORT_JOURNAL_MISMATCH' }
        );
      }
      if (vault.pendingImport.ownerId !== ownerId) {
        throw Object.assign(
          new Error('Profile login-state import journal belongs to another import'),
          { code: 'LOGIN_STATE_IMPORT_JOURNAL_MISMATCH' }
        );
      }
      const sites = outcome === 'committed'
        ? vault.sites
        : sitesBeforePendingImport(vault);
      const settledAt = new Date(this.#now()).toISOString();
      await this.#write(profile, {
        version: VAULT_VERSION,
        sites,
        pendingImport: null,
        lastImport: {
          ownerId,
          outcome,
          settledAt,
          targetSiteId: vault.pendingImport.targetSiteId,
          operation: vault.pendingImport.operation
        }
      });
      return {
        ownerId,
        outcome,
        alreadySettled: false,
        targetSiteId: vault.pendingImport.targetSiteId,
        ...(vault.pendingImport.operation || {})
      };
    });
  }

  async markApplied(profile, ids) {
    const selected = new Set(Array.isArray(ids) ? ids : []);
    if (selected.size === 0) return;
    await this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      requireNoPendingImport(vault);
      const now = new Date(this.#now()).toISOString();
      let changed = false;
      for (const site of vault.sites) {
        if (!selected.has(site.id)) continue;
        site.lastAppliedAt = now;
        changed = true;
      }
      if (changed) await this.#write(profile, vault);
    });
  }

  async remove(profile, id) {
    return this.#enqueue(profile, async () => {
      const vault = await this.#read(profile);
      requireNoPendingImport(vault);
      const index = vault.sites.findIndex((site) => site.id === id);
      if (index === -1) return false;
      vault.sites.splice(index, 1);
      await this.#write(profile, vault);
      return true;
    });
  }

  #path(profile) {
    if (!validProfile(profile)) throw new TypeError('A valid persistent Profile is required');
    return join(profile.userDataDir, VAULT_FILE);
  }

  #enqueue(profile, operation) {
    const filePath = this.#path(profile);
    const previous = this.#tails.get(filePath) || Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.catch(() => {});
    this.#tails.set(filePath, tail);
    return result.finally(() => {
      if (this.#tails.get(filePath) === tail) this.#tails.delete(filePath);
    });
  }

  async #read(profile) {
    const filePath = this.#path(profile);
    let envelope;
    try {
      envelope = JSON.parse(await readFile(filePath, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { version: VAULT_VERSION, sites: [], pendingImport: null, lastImport: null };
      }
      throw new Error('Profile login-state vault could not be read', { cause: error });
    }
    try {
      if (!READABLE_VAULT_VERSIONS.has(envelope.version) || envelope.algorithm !== 'aes-256-gcm') {
        throw new Error('unsupported vault format');
      }
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.#key,
        Buffer.from(envelope.iv, 'base64url')
      );
      decipher.setAAD(Buffer.from(profile.id, 'utf8'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
        decipher.final()
      ]);
      const vault = JSON.parse(plaintext.toString('utf8'));
      if (!READABLE_VAULT_VERSIONS.has(vault.version) || !Array.isArray(vault.sites)) {
        throw new Error('invalid vault');
      }
      return {
        version: VAULT_VERSION,
        sites: vault.sites.map(normalizeRecord),
        pendingImport: normalizePendingImport(vault.pendingImport),
        lastImport: normalizeLastImport(vault.lastImport)
      };
    } catch (error) {
      throw new Error('Profile login-state vault authentication failed', { cause: error });
    }
  }

  async #write(profile, vault) {
    const filePath = this.#path(profile);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(Buffer.from(profile.id, 'utf8'));
    const plaintext = Buffer.from(JSON.stringify(vault), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope = {
      version: VAULT_VERSION,
      algorithm: 'aes-256-gcm',
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      ciphertext: ciphertext.toString('base64url')
    };
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(envelope)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporaryPath, filePath);
      await chmod(filePath, 0o600);
    } catch (error) {
      await handle?.close().catch(() => {});
      await rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    }
  }
}
