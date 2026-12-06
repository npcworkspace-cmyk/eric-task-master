import { randomUUID } from 'node:crypto';
import { writeCleanupReceipt } from '../lib/cleanup-receipt.mjs';
import { redactSensitiveText } from '../lib/redaction.mjs';
import { toPlaywrightCookie } from './login-state-runtime.mjs';
import { SESSION_IMPORT_DEADLINES } from './session-import-deadlines.mjs';

class SessionImportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionImportError';
    this.code = code;
  }
}

function safeSend(message) {
  if (typeof process.send !== 'function' || !process.connected) return;
  try {
    process.send(message, undefined, undefined, () => {});
  } catch {
    // The parent owns process-exit handling.
  }
}

function sameSite(value) {
  const normalized = String(value || '').toLowerCase();
  if (normalized === 'strict') return 'Strict';
  if (normalized === 'lax') return 'Lax';
  if (normalized === 'none' || normalized === 'no_restriction') return 'None';
  return undefined;
}

function partitionKey(cookie) {
  return typeof cookie?.partitionKey === 'string'
    ? cookie.partitionKey
    : cookie?.partitionKey?.topLevelSite;
}

function partitionHasCrossSiteAncestor(cookie) {
  if (typeof cookie?.partitionKey?.hasCrossSiteAncestor === 'boolean') {
    return cookie.partitionKey.hasCrossSiteAncestor;
  }
  if (typeof cookie?._crHasCrossSiteAncestor === 'boolean') {
    return cookie._crHasCrossSiteAncestor;
  }
  return partitionKey(cookie) ? true : null;
}

function normalizedDomain(value) {
  return String(value || '').replace(/^\./, '').toLowerCase();
}

function validPartitionKey(cookie) {
  const key = partitionKey(cookie);
  if (!key) return true;
  try {
    const partition = new URL(key);
    return ['http:', 'https:'].includes(partition.protocol)
      && partition.origin === key
      && !partition.username
      && !partition.password
      && (
        cookie?.partitionKey?.hasCrossSiteAncestor === undefined ||
        typeof cookie.partitionKey.hasCrossSiteAncestor === 'boolean'
      );
  } catch {
    return false;
  }
}

function cookieDomainMatchesScope(cookie, origin, scopeDomain) {
  const domain = normalizedDomain(cookie.domain);
  if (!domain || (domain !== scopeDomain && !domain.endsWith(`.${scopeDomain}`))) return false;
  return origin.protocol === 'https:' || !cookie.secure;
}

function cookieIdentity(cookie, origin) {
  const url = cookie.url ? new URL(cookie.url) : null;
  const domain = String(cookie.domain || url?.hostname || origin.hostname).toLowerCase();
  const path = String(cookie.path || url?.pathname || '/');
  const key = partitionKey(cookie) || '';
  const hasCrossSiteAncestor = key ? partitionHasCrossSiteAncestor(cookie) : null;
  return JSON.stringify([
    cookie.name,
    domain,
    path,
    key,
    hasCrossSiteAncestor === null ? '' : hasCrossSiteAncestor
  ]);
}

function transfersIndexedDB(bundle) {
  return Array.isArray(bundle?.coverage) && bundle.coverage.some((item) => (
    item === 'indexedDB' || item === 'indexedDB_partial'
  ));
}

function validateBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') throw new TypeError('Session bundle is required');
  const origin = new URL(bundle.origin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== bundle.origin) {
    throw new TypeError('Session origin must be an HTTP or HTTPS origin');
  }
  const hostname = origin.hostname.toLowerCase();
  const inferredScope = Array.isArray(bundle.cookies)
    ? bundle.cookies
      .map((cookie) => normalizedDomain(cookie?.domain))
      .filter((domain) => domain && (hostname === domain || hostname.endsWith(`.${domain}`)))
      .sort((left, right) => left.split('.').length - right.split('.').length)[0]
    : null;
  const scopeDomain = normalizedDomain(bundle.scopeDomain || inferredScope || origin.hostname);
  if (!scopeDomain || (hostname !== scopeDomain && !hostname.endsWith(`.${scopeDomain}`))) {
    throw new TypeError('Session scope must contain the selected origin');
  }
  bundle.scopeDomain = scopeDomain;
  if (!Array.isArray(bundle.cookies) || !Array.isArray(bundle.localStorage)) {
    throw new TypeError('Session bundle cookies and localStorage must be arrays');
  }
  bundle.sessionStorage ||= [];
  bundle.indexedDB ||= [];
  if (!Array.isArray(bundle.sessionStorage) || !Array.isArray(bundle.indexedDB)) {
    throw new TypeError('Session bundle sessionStorage and indexedDB must be arrays');
  }
  if (Array.isArray(bundle.coverage) && bundle.coverage.includes('indexedDB_partial')) {
    throw new SessionImportError(
      'SESSION_IMPORT_INDEXEDDB_PARTIAL',
      'Session import requires a complete IndexedDB snapshot before any browser state is changed'
    );
  }
  const cookieKeys = new Set();
  for (const cookie of bundle.cookies) {
    if (typeof cookie?.name !== 'string' || typeof cookie?.value !== 'string') {
      throw new TypeError('Every cookie must contain string name and value fields');
    }
    const domain = String(cookie.domain || origin.hostname).replace(/^\./, '').toLowerCase();
    if (domain !== scopeDomain && !domain.endsWith(`.${scopeDomain}`)) {
      throw new TypeError('Session bundle contains a cookie outside the selected site scope');
    }
    if (cookie.path !== undefined && (typeof cookie.path !== 'string' || !cookie.path.startsWith('/'))) {
      throw new TypeError('Every cookie path must start with /');
    }
    if (!validPartitionKey(cookie)) {
      throw new TypeError('Session bundle contains an invalid cookie partition key');
    }
    const key = cookieIdentity({
      ...cookie,
      domain: cookie.domain || origin.hostname,
      path: cookie.path || '/'
    }, origin);
    if (cookieKeys.has(key)) throw new TypeError('Session bundle contains duplicate cookies');
    cookieKeys.add(key);
  }
  const localStorageKeys = new Set();
  for (const entry of bundle.localStorage) {
    if (typeof entry?.name !== 'string' || typeof entry?.value !== 'string') {
      throw new TypeError('Every localStorage entry must contain string name and value fields');
    }
    if (localStorageKeys.has(entry.name)) {
      throw new TypeError('Session bundle contains duplicate localStorage keys');
    }
    localStorageKeys.add(entry.name);
  }
  const sessionStorageKeys = new Set();
  for (const entry of bundle.sessionStorage) {
    if (typeof entry?.name !== 'string' || typeof entry?.value !== 'string') {
      throw new TypeError('Every sessionStorage entry must contain string name and value fields');
    }
    if (sessionStorageKeys.has(entry.name)) {
      throw new TypeError('Session bundle contains duplicate sessionStorage keys');
    }
    sessionStorageKeys.add(entry.name);
  }
  if (bundle.source?.tabUrl && new URL(bundle.source.tabUrl).origin !== origin.origin) {
    throw new TypeError('Session source URL must match the selected origin');
  }
  return origin;
}

function toRollbackCookie(cookie, origin) {
  return toPlaywrightCookie({
    ...cookie,
    hostOnly: !String(cookie.domain || '').startsWith('.')
  }, origin);
}

async function originCookies(context, origin, scopeDomain) {
  const allCookies = await context.cookies();
  return allCookies.filter((cookie) => cookieDomainMatchesScope(cookie, origin, scopeDomain));
}

function clearTuple(cookie) {
  return JSON.stringify([cookie.name, cookie.domain, cookie.path || '/']);
}

async function clearCookieSet(context, cookies, origin) {
  const allCookies = await context.cookies();
  const targetedIdentities = new Set(cookies.map((cookie) => cookieIdentity(cookie, origin)));
  const cleared = new Set();
  for (const cookie of cookies) {
    const key = clearTuple(cookie);
    if (cleared.has(key)) continue;
    cleared.add(key);
    const preserved = allCookies.filter((candidate) => (
      clearTuple(candidate) === key
      && !targetedIdentities.has(cookieIdentity(candidate, origin))
    ));
    await context.clearCookies({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path || '/'
    });
    if (preserved.length > 0) {
      await context.addCookies(preserved.map((candidate) => toRollbackCookie(candidate, origin)));
    }
  }
}

async function replaceLocalStorage(page, entries) {
  return page.evaluate((nextEntries) => {
    localStorage.clear();
    for (const entry of nextEntries) localStorage.setItem(entry.name, entry.value);
    return Object.keys(localStorage).length;
  }, entries);
}

async function readLocalStorage(page) {
  return page.evaluate(() => Object.entries(localStorage).map(([name, value]) => ({ name, value })));
}

export async function readIndexedDB(page) {
  return page.evaluate(async () => {
    if (typeof indexedDB.databases !== 'function') return [];
    const STRUCTURED_FORMAT = 'etm-structured-clone-v1';
    function bytesToBase64(buffer) {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return btoa(binary);
    }
    async function encodeStructured(value) {
      const nodes = [];
      const seen = new Map();
      async function encode(input) {
        if (input === null || typeof input === 'string' || typeof input === 'boolean') return input;
        if (typeof input === 'number') {
          if (Number.isNaN(input)) return { $type: 'Number', value: 'NaN' };
          if (input === Infinity) return { $type: 'Number', value: 'Infinity' };
          if (input === -Infinity) return { $type: 'Number', value: '-Infinity' };
          if (Object.is(input, -0)) return { $type: 'Number', value: '-0' };
          return input;
        }
        if (typeof input === 'undefined') return { $type: 'Undefined' };
        if (typeof input === 'bigint') return { $type: 'BigInt', value: input.toString() };
        if (typeof input !== 'object') throw new Error('Unsupported structured-clone value');
        if (seen.has(input)) return { $ref: seen.get(input) };
        const id = nodes.length;
        seen.set(input, id);
        nodes.push(null);
        let node;
        if (Array.isArray(input)) {
          const items = [];
          for (let index = 0; index < input.length; index += 1) {
            if (Object.hasOwn(input, index)) items.push([index, await encode(input[index])]);
          }
          node = { type: 'Array', length: input.length, items };
        } else if (input instanceof Date) {
          node = { type: 'Date', value: String(input.getTime()) };
        } else if (input instanceof RegExp) {
          node = { type: 'RegExp', source: input.source, flags: input.flags, lastIndex: input.lastIndex };
        } else if (input instanceof ArrayBuffer) {
          node = { type: 'ArrayBuffer', base64: bytesToBase64(input) };
        } else if (ArrayBuffer.isView(input)) {
          const slice = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
          node = {
            type: input instanceof DataView ? 'DataView' : 'TypedArray',
            name: input.constructor.name,
            base64: bytesToBase64(slice)
          };
        } else if (input instanceof Map) {
          const entries = [];
          for (const [key, item] of input) entries.push([await encode(key), await encode(item)]);
          node = { type: 'Map', entries };
        } else if (input instanceof Set) {
          const values = [];
          for (const item of input) values.push(await encode(item));
          node = { type: 'Set', values };
        } else if (typeof Blob !== 'undefined' && input instanceof Blob) {
          const isFile = typeof File !== 'undefined' && input instanceof File;
          node = {
            type: isFile ? 'File' : 'Blob',
            mimeType: input.type,
            base64: bytesToBase64(await input.arrayBuffer()),
            ...(isFile ? { name: input.name, lastModified: input.lastModified } : {})
          };
        } else if (input instanceof Error) {
          node = {
            type: 'Error',
            name: input.name,
            message: input.message,
            stack: input.stack || '',
            ...(Object.hasOwn(input, 'cause') ? { cause: await encode(input.cause) } : {})
          };
        } else {
          if (Object.prototype.toString.call(input) !== '[object Object]') {
            throw new Error('Unsupported structured-clone object');
          }
          const entries = [];
          for (const key of Object.keys(input)) entries.push([key, await encode(input[key])]);
          node = {
            type: 'Object',
            nullPrototype: Object.getPrototypeOf(input) === null,
            entries
          };
        }
        nodes[id] = node;
        return { $ref: id };
      }
      return { format: STRUCTURED_FORMAT, root: await encode(value), nodes };
    }
    const output = [];
    for (const info of await indexedDB.databases()) {
      if (!info?.name) continue;
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(info.name);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
      try {
        const record = { name: database.name, version: database.version, stores: [] };
        for (const storeName of database.objectStoreNames) {
          const storeRecord = await new Promise((resolve, reject) => {
            const transaction = database.transaction(storeName, 'readonly');
            const store = transaction.objectStore(storeName);
            const item = {
              name: store.name,
              keyPath: store.keyPath,
              autoIncrement: store.autoIncrement,
              indexes: [...store.indexNames].map((name) => {
                const index = store.index(name);
                return {
                  name: index.name,
                  keyPath: index.keyPath,
                  unique: index.unique,
                  multiEntry: index.multiEntry
                };
              }),
              records: []
            };
            const rawRecords = [];
            const request = store.openCursor();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const cursor = request.result;
              if (!cursor) return resolve({ item, rawRecords });
              rawRecords.push({ key: cursor.key, value: cursor.value });
              cursor.continue();
            };
          });
          for (const stored of storeRecord.rawRecords) {
            storeRecord.item.records.push({
              key: await encodeStructured(stored.key),
              value: await encodeStructured(stored.value)
            });
          }
          record.stores.push(storeRecord.item);
        }
        output.push(record);
      } finally {
        database.close();
      }
    }
    return output;
  });
}

export async function replaceIndexedDB(page, databases) {
  return page.evaluate(async (nextDatabases) => {
    const STRUCTURED_FORMAT = 'etm-structured-clone-v1';
    function base64ToBuffer(value) {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return bytes.buffer;
    }
    function decodeStructured(envelope) {
      if (!envelope || envelope.format !== STRUCTURED_FORMAT || !Array.isArray(envelope.nodes)) {
        return envelope;
      }
      const cache = new Array(envelope.nodes.length);
      const hasValue = new Array(envelope.nodes.length).fill(false);
      function decode(token) {
        if (token === null || typeof token === 'string' || typeof token === 'boolean' || typeof token === 'number') {
          return token;
        }
        if (!token || typeof token !== 'object') throw new Error('Invalid structured-clone token');
        if (Object.hasOwn(token, '$type')) {
          if (token.$type === 'Undefined') return undefined;
          if (token.$type === 'BigInt') return BigInt(token.value);
          if (token.$type === 'Number') {
            if (token.value === 'NaN') return NaN;
            if (token.value === 'Infinity') return Infinity;
            if (token.value === '-Infinity') return -Infinity;
            if (token.value === '-0') return -0;
          }
          throw new Error('Unsupported structured-clone primitive');
        }
        const id = Number(token.$ref);
        if (!Number.isSafeInteger(id) || id < 0 || id >= envelope.nodes.length) {
          throw new Error('Invalid structured-clone reference');
        }
        if (hasValue[id]) return cache[id];
        const node = envelope.nodes[id];
        if (!node || typeof node.type !== 'string') throw new Error('Invalid structured-clone node');
        let value;
        if (node.type === 'Array') value = new Array(Number(node.length) || 0);
        else if (node.type === 'Object') value = Object.create(node.nullPrototype ? null : Object.prototype);
        else if (node.type === 'Map') value = new Map();
        else if (node.type === 'Set') value = new Set();
        else if (node.type === 'Date') value = new Date(Number(node.value));
        else if (node.type === 'RegExp') {
          value = new RegExp(node.source, node.flags);
          value.lastIndex = Number(node.lastIndex) || 0;
        } else if (node.type === 'ArrayBuffer') value = base64ToBuffer(node.base64);
        else if (node.type === 'DataView') value = new DataView(base64ToBuffer(node.base64));
        else if (node.type === 'TypedArray') {
          const Constructor = globalThis[node.name];
          if (typeof Constructor !== 'function' || !Number.isFinite(Constructor.BYTES_PER_ELEMENT)) {
            throw new Error('Unsupported typed array');
          }
          value = new Constructor(base64ToBuffer(node.base64));
        } else if (node.type === 'Blob') {
          value = new Blob([base64ToBuffer(node.base64)], { type: node.mimeType || '' });
        } else if (node.type === 'File') {
          const content = base64ToBuffer(node.base64);
          value = typeof File === 'function'
            ? new File([content], node.name || '', {
                type: node.mimeType || '',
                lastModified: Number(node.lastModified) || 0
              })
            : new Blob([content], { type: node.mimeType || '' });
        } else if (node.type === 'Error') {
          value = new Error(node.message || '');
          value.name = node.name || 'Error';
          if (node.stack) value.stack = node.stack;
        } else throw new Error('Unsupported structured-clone node');
        cache[id] = value;
        hasValue[id] = true;
        if (node.type === 'Array') {
          for (const [index, item] of node.items || []) value[index] = decode(item);
        } else if (node.type === 'Object') {
          for (const [key, item] of node.entries || []) {
            Object.defineProperty(value, key, {
              value: decode(item),
              writable: true,
              enumerable: true,
              configurable: true
            });
          }
        } else if (node.type === 'Map') {
          for (const [key, item] of node.entries || []) value.set(decode(key), decode(item));
        } else if (node.type === 'Set') {
          for (const item of node.values || []) value.add(decode(item));
        } else if (node.type === 'Error' && Object.hasOwn(node, 'cause')) {
          value.cause = decode(node.cause);
        }
        return value;
      }
      return decode(envelope.root);
    }
    const existing = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    const names = new Set([
      ...existing.map((database) => database.name).filter(Boolean),
      ...nextDatabases.map((database) => database.name).filter(Boolean)
    ]);
    for (const name of names) {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('indexedDB deletion blocked'));
        request.onsuccess = () => resolve();
      });
    }
    for (const databaseInput of nextDatabases) {
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseInput.name, Math.max(1, Number(databaseInput.version) || 1));
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('indexedDB open blocked'));
        request.onupgradeneeded = () => {
          const created = request.result;
          for (const storeInput of databaseInput.stores || []) {
            const store = created.createObjectStore(storeInput.name, {
              ...(storeInput.keyPath === null || storeInput.keyPath === undefined
                ? {}
                : { keyPath: storeInput.keyPath }),
              autoIncrement: Boolean(storeInput.autoIncrement)
            });
            for (const indexInput of storeInput.indexes || []) {
              store.createIndex(indexInput.name, indexInput.keyPath, {
                unique: Boolean(indexInput.unique),
                multiEntry: Boolean(indexInput.multiEntry)
              });
            }
          }
        };
        request.onsuccess = () => resolve(request.result);
      });
      try {
        const storeNames = (databaseInput.stores || []).map((store) => store.name);
        if (!storeNames.length) continue;
        await new Promise((resolve, reject) => {
          const transaction = database.transaction(storeNames, 'readwrite');
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error || new Error('indexedDB transaction aborted'));
          transaction.oncomplete = () => resolve();
          for (const storeInput of databaseInput.stores || []) {
            const store = transaction.objectStore(storeInput.name);
            for (const record of storeInput.records || []) {
              const value = decodeStructured(record.value);
              if (store.keyPath === null) store.put(value, decodeStructured(record.key));
              else store.put(value);
            }
          }
        });
      } finally {
        database.close();
      }
    }
    return nextDatabases.length;
  }, databases);
}

function sameLocalStorage(actual, expected) {
  if (actual.length !== expected.length) return false;
  const actualMap = new Map(actual.map((entry) => [entry.name, entry.value]));
  return expected.every((entry) => actualMap.get(entry.name) === entry.value);
}

function canonicalIndexedDB(value) {
  return (Array.isArray(value) ? value : [])
    .map((database) => ({
      ...database,
      stores: (database.stores || []).map((store) => ({
        ...store,
        indexes: [...(store.indexes || [])].sort((left, right) => left.name.localeCompare(right.name)),
        records: [...(store.records || [])].sort((left, right) => (
          JSON.stringify(left.key).localeCompare(JSON.stringify(right.key))
        ))
      })).sort((left, right) => left.name.localeCompare(right.name))
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function firstStructuralDifference(actual, expected, path = 'indexedDB') {
  if (Object.is(actual, expected)) return null;
  if (typeof actual !== typeof expected || actual === null || expected === null) return path;
  if (typeof actual !== 'object') return path;
  if (Array.isArray(actual) !== Array.isArray(expected)) return path;
  if (Array.isArray(actual)) {
    if (actual.length !== expected.length) return `${path}.length`;
    for (let index = 0; index < actual.length; index += 1) {
      const difference = firstStructuralDifference(actual[index], expected[index], `${path}[${index}]`);
      if (difference) return difference;
    }
    return null;
  }
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) return `${path}.keys`;
  for (let index = 0; index < actualKeys.length; index += 1) {
    if (actualKeys[index] !== expectedKeys[index]) return `${path}.keys`;
    const key = actualKeys[index];
    const difference = firstStructuralDifference(actual[key], expected[key], `${path}.${key}`);
    if (difference) return difference;
  }
  return null;
}

function sameCookies(actual, expected, origin) {
  if (actual.length !== expected.length) return false;
  const actualMap = new Map(actual.map((cookie) => [cookieIdentity(cookie, origin), cookie]));
  return expected.every((cookie) => {
    const found = actualMap.get(cookieIdentity(cookie, origin));
    if (!found || found.value !== cookie.value) return false;
    if (cookie.httpOnly !== undefined && Boolean(found.httpOnly) !== Boolean(cookie.httpOnly)) return false;
    if (cookie.secure !== undefined && Boolean(found.secure) !== Boolean(cookie.secure)) return false;
    if (cookie.sameSite !== undefined && sameSite(found.sameSite) !== sameSite(cookie.sameSite)) return false;
    if (
      partitionKey(cookie) &&
      partitionHasCrossSiteAncestor(found) !== partitionHasCrossSiteAncestor(cookie)
    ) return false;
    if (cookie.expires !== undefined && Number.isFinite(Number(cookie.expires))) {
      if (Math.abs(Number(found.expires) - Number(cookie.expires)) > 1) return false;
    }
    return true;
  });
}

async function verifyState(
  context,
  page,
  origin,
  scopeDomain,
  expectedCookies,
  expectedLocalStorage,
  expectedIndexedDB = null
) {
  const [cookies, localStorage, indexedDBState] = await Promise.all([
    originCookies(context, origin, scopeDomain),
    readLocalStorage(page),
    expectedIndexedDB === null ? null : readIndexedDB(page)
  ]);
  const actualIndexedDB = expectedIndexedDB === null ? null : canonicalIndexedDB(indexedDBState);
  const canonicalExpectedIndexedDB = expectedIndexedDB === null ? null : canonicalIndexedDB(expectedIndexedDB);
  const indexedDBDifference = expectedIndexedDB === null
    ? null
    : firstStructuralDifference(actualIndexedDB, canonicalExpectedIndexedDB);
  return {
    cookies: sameCookies(cookies, expectedCookies, origin),
    localStorage: sameLocalStorage(localStorage, expectedLocalStorage),
    indexedDB: indexedDBDifference === null,
    indexedDBDifference
  };
}

function stateVerified(result) {
  return result.cookies && result.localStorage && result.indexedDB;
}

async function openOriginProbe(context, origin) {
  const page = context.pages()[0] || await context.newPage();
  const probeUrl = `${origin.origin}/.well-known/eric-task-master/session-import/${randomUUID()}`;
  await page.route(probeUrl, (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><meta charset="utf-8"><title>Task Master session import</title>'
  }));
  try {
    await page.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } finally {
    await page.unroute(probeUrl).catch(() => {});
  }
  if (new URL(page.url()).origin !== origin.origin) {
    throw new SessionImportError('SESSION_IMPORT_PREPARE_FAILED', 'Session import origin could not be prepared');
  }
  return page;
}

async function restoreSnapshot(context, page, origin, scopeDomain, snapshot) {
  const currentCookies = await originCookies(context, origin, scopeDomain);
  await clearCookieSet(context, currentCookies, origin);
  await replaceLocalStorage(page, []);
  if (snapshot.cookies.length > 0) {
    await context.addCookies(snapshot.cookies.map((cookie) => toRollbackCookie(cookie, origin)));
  }
  await replaceLocalStorage(page, snapshot.localStorage);
  if (snapshot.indexedDB) await replaceIndexedDB(page, snapshot.indexedDB);
  const verification = await verifyState(
    context,
    page,
    origin,
    scopeDomain,
    snapshot.cookies,
    snapshot.localStorage,
    snapshot.indexedDB ?? null
  );
  if (!stateVerified(verification)) {
    throw new Error('rollback verification failed');
  }
}

async function withDeadline(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('browser cleanup timed out')), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function closeSessionBrowserSession(
  context,
  timeoutMs = SESSION_IMPORT_DEADLINES.closeAttemptMs
) {
  if (!context) return true;
  let browser = null;
  try {
    browser = context.browser?.() || null;
  } catch {
    // The context close below still has a chance to prove cleanup.
  }
  try {
    await withDeadline(context.close(), timeoutMs);
    return true;
  } catch {
    if (!browser) return false;
  }
  if (typeof browser.close !== 'function') return false;
  try {
    await withDeadline(browser.close(), timeoutMs);
    return true;
  } catch {
    return false;
  }
}

function safeImportFailure(error) {
  if (error instanceof SessionImportError) return error;
  return new SessionImportError('SESSION_IMPORT_FAILED', 'Session import failed');
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new SessionImportError('SESSION_IMPORT_CANCELLED', 'Session import was cancelled');
  }
}

export async function runSessionImport({
  profile,
  bundle,
  cleanupReceiptPath = null,
  cleanupReceipt = null
}, {
  loadPlaywright = () => import('playwright'),
  signal,
  rollbackTimeoutMs = SESSION_IMPORT_DEADLINES.rollbackMs,
  closeTimeoutMs = SESSION_IMPORT_DEADLINES.closeAttemptMs
} = {}) {
  let origin = null;
  let context = null;
  let page = null;
  let snapshot = null;
  let mutationStarted = false;
  let result = null;
  let failure = null;
  let cleanupOutcome = null;
  let browserClosed = false;
  let cleanupReceiptWritten = false;
  try {
    origin = validateBundle(bundle);
    throwIfAborted(signal);
    const playwright = await loadPlaywright();
    throwIfAborted(signal);
    const browserType = playwright[profile.browser || 'chromium'];
    if (!browserType?.launchPersistentContext) throw new Error('Unsupported Playwright browser');
    context = await browserType.launchPersistentContext(profile.userDataDir, {
      headless: true,
      ...(profile.browserChannel ? { channel: profile.browserChannel } : {}),
      ...(profile.launchOptions || {}),
      serviceWorkers: 'block'
    });
    throwIfAborted(signal);

    page = await openOriginProbe(context, origin);
    throwIfAborted(signal);
    snapshot = {
      cookies: await originCookies(context, origin, bundle.scopeDomain),
      localStorage: await readLocalStorage(page),
      ...(transfersIndexedDB(bundle) ? { indexedDB: await readIndexedDB(page) } : {})
    };
    throwIfAborted(signal);

    const importedCookies = bundle.cookies.map((cookie) => toPlaywrightCookie(cookie, origin));
    mutationStarted = true;
    await clearCookieSet(context, snapshot.cookies, origin);
    throwIfAborted(signal);
    await replaceLocalStorage(page, []);
    throwIfAborted(signal);
    if (importedCookies.length > 0) await context.addCookies(importedCookies);
    throwIfAborted(signal);
    await replaceLocalStorage(page, bundle.localStorage);
    throwIfAborted(signal);
    if (transfersIndexedDB(bundle)) {
      await replaceIndexedDB(page, bundle.indexedDB);
      throwIfAborted(signal);
    }

    const verification = await verifyState(
      context,
      page,
      origin,
      bundle.scopeDomain,
      importedCookies,
      bundle.localStorage,
      transfersIndexedDB(bundle) ? bundle.indexedDB : null
    );
    if (!stateVerified(verification)) {
      const failedChecks = Object.entries(verification)
        .filter(([name, passed]) => name !== 'indexedDBDifference' && !passed)
        .map(([name]) => name)
        .join(', ');
      const difference = verification.indexedDBDifference
        ? ` at ${verification.indexedDBDifference}`
        : '';
      throw new SessionImportError(
        'SESSION_IMPORT_VERIFICATION_FAILED',
        `Session import verification failed: ${failedChecks}${difference}`
      );
    }
    throwIfAborted(signal);

    cleanupOutcome = 'committed';
    result = {
      status: 'partial',
      cookieCount: importedCookies.length,
      localStorageCount: bundle.localStorage.length,
      sessionStorageCount: bundle.sessionStorage.length,
      indexedDbCount: bundle.indexedDB.length,
      verification: 'storage_replaced_not_login_verified'
    };
  } catch (error) {
    failure = safeImportFailure(error);
    if (mutationStarted && context && page && snapshot) {
      try {
        await withDeadline(restoreSnapshot(context, page, origin, bundle.scopeDomain, snapshot), rollbackTimeoutMs);
        cleanupOutcome = 'rolled_back';
      } catch {
        failure = new SessionImportError(
          'SESSION_IMPORT_ROLLBACK_FAILED',
          'Session import failed and the previous origin state could not be restored'
        );
        cleanupOutcome = null;
      }
    } else if (!mutationStarted) {
      // No persistent state write occurred, so the original state is already
      // the verified rollback outcome.
      cleanupOutcome = 'rolled_back';
    }
  }

  browserClosed = await closeSessionBrowserSession(context, closeTimeoutMs).catch(() => false);
  if (browserClosed) context = null;
  if (browserClosed && cleanupOutcome && cleanupReceiptPath && cleanupReceipt) {
    cleanupReceiptWritten = await writeCleanupReceipt(cleanupReceiptPath, {
      ...cleanupReceipt,
      outcome: cleanupOutcome
    }).then(() => true, () => false);
  }
  snapshot = null;
  bundle = null;

  if (failure?.code === 'SESSION_IMPORT_ROLLBACK_FAILED') {
    failure.browserClosed = browserClosed;
    failure.cleanupReceiptWritten = false;
    failure.cleanupOutcome = null;
    throw failure;
  }
  if (!browserClosed || (cleanupReceiptPath && !cleanupReceiptWritten)) {
    const cleanupError = new SessionImportError(
      'SESSION_IMPORT_CLEANUP_UNCONFIRMED',
      'Session import browser cleanup could not be confirmed'
    );
    cleanupError.browserClosed = browserClosed;
    cleanupError.cleanupReceiptWritten = cleanupReceiptWritten;
    cleanupError.cleanupOutcome = cleanupOutcome;
    throw cleanupError;
  }
  if (failure) {
    failure.browserClosed = browserClosed;
    failure.cleanupReceiptWritten = cleanupReceiptWritten;
    failure.cleanupOutcome = cleanupOutcome;
    throw failure;
  }
  return {
    ...result,
    browserClosed,
    cleanupReceiptWritten,
    cleanupOutcome
  };
}

if (typeof process.send === 'function') {
  const controller = new AbortController();
  let started = false;
  let prepared = null;
  let preparedRollback = null;
  const writePreparedRollback = () => {
    if (started || !prepared?.cleanupReceiptPath || !prepared?.cleanupReceipt) {
      return Promise.resolve(false);
    }
    if (!preparedRollback) {
      preparedRollback = writeCleanupReceipt(prepared.cleanupReceiptPath, {
        ...prepared.cleanupReceipt,
        outcome: 'rolled_back'
      }).then(() => true, () => false);
    }
    return preparedRollback;
  };
  process.on('message', (message) => {
    if (message?.type === 'cancel') {
      controller.abort();
      void writePreparedRollback();
      return;
    }
    if (message?.type === 'prepare' && !prepared && !started) {
      const config = message.config;
      if (
        config && typeof config === 'object' &&
        typeof config.cleanupReceiptPath === 'string' && config.cleanupReceiptPath &&
        config.cleanupReceipt && typeof config.cleanupReceipt === 'object'
      ) {
        prepared = {
          cleanupReceiptPath: config.cleanupReceiptPath,
          cleanupReceipt: config.cleanupReceipt
        };
        safeSend({ type: 'ready' });
      }
      return;
    }
    if (message?.type !== 'import' || started) return;
    started = true;
    const config = prepared
      ? { ...message.config, ...prepared }
      : message.config;
    void runSessionImport(config, { signal: controller.signal })
      .then((result) => safeSend({ type: 'result', result }))
      .catch((error) => safeSend({
        type: 'error',
        error: {
          code: error?.code || 'SESSION_IMPORT_FAILED',
          message: redactSensitiveText(error?.message || 'Session import failed').slice(0, 2_000),
          browserClosed: error?.browserClosed === true,
          cleanupReceiptWritten: error?.cleanupReceiptWritten === true,
          cleanupOutcome: typeof error?.cleanupOutcome === 'string' ? error.cleanupOutcome : null
        }
      }))
      .finally(() => {
        setTimeout(() => {
          if (process.connected) process.disconnect();
        }, 10);
      });
  });
  process.on('SIGTERM', () => controller.abort());
  process.on('disconnect', () => {
    controller.abort();
    void writePreparedRollback();
  });
}
