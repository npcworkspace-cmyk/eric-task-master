import { copyFile, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { JsonStore, JsonStoreConflictError, replaceFileWithRetry } from './json-store.mjs';
import { validateReplyReference } from './operations-evidence-store.mjs';

const FORMAT = 'eric-task-master-operations-v3';
const PREVIOUS_FORMAT = 'eric-task-master-operations-v2';
const COLLECTIONS = ['operations', 'actions', 'commands', 'events', 'records'];
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revision = (value) => value ? [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':') : null;
const sameFileAndSize = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size);
const clone = (value) => structuredClone(value);
const signed = (body) => ({ ...body, checksum: hash(body) });
const invalid = (message) => Object.assign(new Error(message), { code: 'OPERATIONS_JOURNAL_INVALID', statusCode: 409 });
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const keyAllowed = (key) => typeof key === 'string' && !['__proto__', 'prototype', 'constructor'].includes(key);
async function fileStat(file) { try { return await stat(file, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }

const preparedValues = new WeakMap(), immutableValues = new WeakSet();
const recordSizes = new WeakMap(), deltaByCommands = new WeakMap();
// Only dense arrays constructed below can attest to an exact prefix. A
// bounded identity token (not a pointer to the old array) avoids retaining
// the entire chain of prior snapshots on a long-running append workload.
const sealedHistory = new WeakMap();
function makeImmutable(value, visiting = new WeakSet()) {
  if (!value || typeof value !== 'object' || immutableValues.has(value)) return;
  if (visiting.has(value)) throw new TypeError('Operation transaction must not contain cycles');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) throw new TypeError('Operation transaction must contain plain data');
  visiting.add(value);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value === 'function') throw new TypeError('Operation transaction must not contain accessors or functions');
    makeImmutable(descriptor.value, visiting);
  }
  visiting.delete(value); Object.freeze(value); immutableValues.add(value);
}
// Build a dense array here, rather than trusting the draft's prototype,
// iterator or property descriptors. Every element still goes through the
// recursive data-only check. The container has no untrusted properties.
export function sealedRows(length, at, prior, prefix = 0) {
  if (!integer(length) || length > 10001) throw invalid('Invalid history length');
  if (!integer(prefix) || prefix > length || prefix &&
      (!Array.isArray(prior) || !immutableValues.has(prior) || prefix > prior.length)) throw invalid('Invalid history prefix');
  const rows = new Array(length);
  for (let i = 0; i < prefix; i++) rows[i] = prior[i];
  for (let i = prefix; i < length; i++) {
    const row = at(i);
    if (typeof row === 'function') throw new TypeError('Operation records must contain plain data');
    if (!immutableValues.has(row)) makeImmutable(row);
    rows[i] = row;
  }
  Object.freeze(rows);
  immutableValues.add(rows);
  const stamp = { id:{} };
  const source = prefix > 0 && prefix === prior.length && sealedHistory.get(prior);
  if (source) {
    stamp.parent = source.id;
    stamp.length = prefix;
    stamp.bytes = recordSizes.get(prior);
    stamp.evidence = deltaByCommands.get(prior);
  }
  sealedHistory.set(rows, stamp);
  return rows;
}

// The proof is registered privately against an immutable value identity. A
// caller cannot supply stale canonical text/byte counts to bypass validation.
export function prepareOperationsJournalValue(value) {
  const known = preparedValues.get(value);
  if (known) return known;
  makeImmutable(value);
  // Preserve JSON.stringify's exact UTF-8 accounting without constructing a
  // second copy of every sealed record on each append. The empty arrays keep
  // their brackets, so only elements and commas need to be added back.
  const shell = { ...value };
  let bytes = 0;
  for (const key of COLLECTIONS) {
    const rows = value[key];
    if (!Array.isArray(rows)) continue;
    shell[key] = [];
    const prior = recordSizes.get(rows);
    if (prior !== undefined) { bytes += prior - 2; continue; }
    const prefix = sealedHistory.get(rows);
    const start = prefix?.bytes === undefined ? 0 : prefix.length;
    let content = start ? prefix.bytes - 2 + rows.length - start : Math.max(0, rows.length - 1);
    // Match JSON array indices, including holes, not a custom iterator.
    for (let i = start; i < rows.length; i++) {
      const row = rows[i];
      let size = recordSizes.get(row);
      if (size === undefined) {
        size = Buffer.byteLength(JSON.stringify(row) ?? 'null');
        if (immutableValues.has(row)) recordSizes.set(row, size);
      }
      content += size;
    }
    recordSizes.set(rows, content + 2);
    bytes += content;
  }
  bytes += Buffer.byteLength(JSON.stringify(shell));
  const proof = Object.freeze({ get serialized() { return JSON.stringify(value); }, bytes });
  preparedValues.set(value, proof); return proof;
}

// Both the sanitizing store and WAL admission account for cold receipts.
// Only the exact immutable reference can skip re-parsing its schema; limits
// are per store, and evidence reads still verify the file contents in full.
const sealedReferences = new WeakMap();
export function replyByteDelta(reference, maxBytes) {
  const known = sealedReferences.get(reference);
  if (known !== undefined && reference.bytes <= maxBytes) return known;
  validateReplyReference(reference, maxBytes);
  const delta = reference.bytes - Buffer.byteLength(JSON.stringify(reference)) - 3; // replyRef -> reply
  if (immutableValues.has(reference)) sealedReferences.set(reference, delta);
  return delta;
}

function evidenceDelta(command, maxBytes) {
  if (!command || typeof command !== 'object') throw invalid('Invalid command record');
  if (!Object.hasOwn(command, 'replyRef')) return 0;
  if (!['confirmed', 'failed', 'stopped'].includes(command.status) || Object.hasOwn(command, 'reply')) throw invalid('Cold evidence belongs only to terminal command replies');
  return replyByteDelta(command.replyRef, maxBytes);
}

function checkCapacity(hotBytes, delta, maxBytes) {
  if (Math.max(hotBytes, hotBytes + delta) > maxBytes) throw Object.assign(new Error('Operation state exceeds its materialized byte limit'), { code: 'OPERATIONS_STORAGE_LIMIT', statusCode: 409 });
}

function validateValue(value, maxBytes) {
  if (!value || typeof value !== 'object' || ![1, 2].includes(value.version) ||
      (value.version === 2 ? !Array.isArray(value.archive) || !value.archive.length : Object.hasOwn(value, 'archive')) ||
      !COLLECTIONS.every((name) => Array.isArray(value[name]) && value[name].length <= 10001)) throw invalid('Operation state has an unsupported schema');
  const proof = preparedValues.get(value);
  const hotBytes = proof?.bytes ?? Buffer.byteLength(JSON.stringify(value));
  const known = proof && deltaByCommands.get(value.commands);
  let delta = 0;
  if (known?.limit === maxBytes) delta = known.delta;
  else {
    const prefix = proof && sealedHistory.get(value.commands);
    const start = prefix?.evidence?.limit === maxBytes ? prefix.length : 0;
    if (start) delta = prefix.evidence.delta;
    for (let i = start; i < value.commands.length; i++) delta += evidenceDelta(value.commands[i], maxBytes);
    if (proof) deltaByCommands.set(value.commands, { limit:maxBytes, delta });
  }
  checkCapacity(hotBytes, delta, maxBytes);
  return { hotBytes, delta };
}
function diff(previous, next) {
  const patch = { fields: [], unset: [], collections: {} };
  for (const key of Object.keys(previous)) if (!COLLECTIONS.includes(key) && !Object.hasOwn(next, key)) patch.unset.push(key);
  for (const [key, value] of Object.entries(next)) if (!COLLECTIONS.includes(key) && JSON.stringify(value) !== JSON.stringify(previous[key])) patch.fields.push([key, value]);
  for (const name of COLLECTIONS) {
    if (previous[name] === next[name]) continue;
    const set = [];
    const prefix = sealedHistory.get(next[name]);
    const start = prefix?.parent && prefix.parent === sealedHistory.get(previous[name])?.id ? prefix.length : 0;
    for (let index = start; index < next[name].length; index++) {
      const row = next[name][index], old = previous[name][index];
      if (row === old) continue;
      // A three-item tuple carries only the tail of the replay guard. Old
      // readers reject this tuple rather than silently losing the prefix.
      const ids = old?.completedActionIds, current = row?.completedActionIds;
      if (name === 'operations' && typeof old?.id === 'string' && old.id === row?.id &&
          Array.isArray(ids) && ids.length >= 64 && immutableValues.has(ids) &&
          (ids === current || sealedHistory.has(ids) && sealedHistory.get(current)?.parent === sealedHistory.get(ids).id)) {
        const tail = { ...row, completedActionIds: current.slice(ids.length) };
        if (current !== ids || JSON.stringify(tail) !== JSON.stringify({ ...old, completedActionIds: [] }))
          set.push([index, tail, ids.length]);
      } else if (JSON.stringify(row) !== JSON.stringify(old)) set.push([index, row]);
    }
    if (set.length || previous[name].length !== next[name].length) patch.collections[name] = { length: next[name].length, set };
  }
  return patch;
}
// Replay only touches JSON parsed from the verified log. Account for the
// shell separately and apply each changed row's UTF-8 and cold receipt delta.
function shellBytes(value) {
  const shell = { ...value };
  for (const key of COLLECTIONS) shell[key] = [];
  return Buffer.byteLength(JSON.stringify(shell));
}
function apply(value, patch, sizes, limit) {
  if (!patch || !Array.isArray(patch.fields) || !Array.isArray(patch.unset) || !patch.collections || typeof patch.collections !== 'object' || Object.keys(patch).some((key) => !['fields', 'unset', 'collections'].includes(key))) throw invalid('Journal patch is malformed');
  const oldShell = patch.fields.length || patch.unset.length ? shellBytes(value) : 0;
  for (const key of patch.unset) { if (!keyAllowed(key) || COLLECTIONS.includes(key)) throw invalid('Journal field deletion is invalid'); delete value[key]; }
  for (const entry of patch.fields) {
    if (!Array.isArray(entry) || entry.length !== 2 || !keyAllowed(entry[0]) || COLLECTIONS.includes(entry[0])) throw invalid('Journal field assignment is invalid');
    Object.defineProperty(value, entry[0], { value: entry[1], enumerable: true, configurable: true, writable: true });
  }
  if (![1, 2].includes(value.version)) throw invalid('Operation state has an unsupported schema');
  if (oldShell) sizes.hotBytes += shellBytes(value) - oldShell;
  for (const [name, change] of Object.entries(patch.collections)) {
    if (!COLLECTIONS.includes(name) || !change || !integer(change.length) || change.length > 10001 || !Array.isArray(change.set) || Object.keys(change).some((key) => !['length', 'set'].includes(key))) throw invalid('Journal record patch is invalid');
    const seen = new Set();
    const rows = value[name], length = rows.length;
    const adjust = (row, sign) => {
      sizes.hotBytes += sign * Buffer.byteLength(JSON.stringify(row));
      if (name === 'commands') sizes.delta += sign * evidenceDelta(row, limit);
    };
    sizes.hotBytes += Math.max(0, change.length - 1) - Math.max(0, length - 1);
    for (let i = change.length; i < length; i++) adjust(rows[i], -1);
    for (const entry of change.set) {
      if (!Array.isArray(entry) || ![2, 3].includes(entry.length) || !integer(entry[0]) || entry[0] >= change.length || seen.has(entry[0])) throw invalid('Journal record index is invalid');
      if (entry.length === 3) {
        const [index, row, count] = entry, old = rows[index], ids = old?.completedActionIds;
        if (name !== 'operations' || typeof old?.id !== 'string' || old.id !== row?.id ||
            !Array.isArray(ids) || ids.length !== count || count < 64 ||
            !Array.isArray(row.completedActionIds) || count + row.completedActionIds.length > 10001)
          throw invalid('Journal replay guard prefix is invalid');
        row.completedActionIds = ids.concat(row.completedActionIds);
      }
      if (entry[0] < length) adjust(rows[entry[0]], -1);
      adjust(entry[1], 1);
      seen.add(entry[0]); rows[entry[0]] = entry[1];
    }
    value[name].length = change.length;
    for (let index = length; index < change.length; index++) if (!Object.hasOwn(rows, index)) throw invalid('Journal record patch creates a sparse collection');
  }
  checkCapacity(sizes.hotBytes, sizes.delta, limit);
}

export class OperationsJournalStore {
  #snapshot; #defaults; #value; #seq = 0; #head; #storeId; #journalRevision = null; #journalBytes = 0;
  #initialized = false; #initializing; #tail = Promise.resolve(); #conflict; #options;
  constructor(filePath, defaults, { normalizeInitial = (value) => value, compactBytes = 1024 * 1024, maxJournalBytes = 16 * 1024 * 1024, maxBytes = 8 * 1024 * 1024, fault = async () => {}, runtimeMetrics } = {}) {
    this.filePath = filePath; this.journalPath = path.join(path.dirname(filePath), 'operations.journal.jsonl'); this.legacyPath = path.join(path.dirname(filePath), 'operations.legacy-v1.json');
    if (!integer(compactBytes) || compactBytes < 1 || !integer(maxJournalBytes) || maxJournalBytes < 512 || !integer(maxBytes) || maxBytes < 1) throw new TypeError('Invalid operation journal limits');
    this.#defaults = defaults; this.#options = { normalizeInitial, compactBytes, maxJournalBytes, maxBytes, fault, runtimeMetrics };
    this.#snapshot = new JsonStore(filePath, () => this.#envelope(normalizeInitial(clone(defaults)), randomUUID(), 0, undefined, false));
  }
  #envelope(value, storeId = this.#storeId, seq = this.#seq, headHash = this.#head || hash({ storeId, value }), journalReady = true) {
    return signed({ format: FORMAT, storeId, seq, headHash, journalReady, value });
  }
  fence() { this.#conflict ||= new JsonStoreConflictError(this.filePath); this.#snapshot.fence(); }
  async init() {
    if (this.#initialized) return this;
    this.#initializing ||= this.#load();
    await this.#initializing; this.#initialized = true; return this;
  }
  async #load() {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const existing = await fileStat(this.filePath);
    if (existing && existing.size > BigInt(this.#options.maxBytes * 32 + 4096)) throw invalid('Operation snapshot exceeds its file-size bound');
    await this.#snapshot.init(); let snapshot = await this.#snapshot.read();
    if (snapshot.format === undefined) {
      validateValue(snapshot, this.#options.maxBytes);
      const original = await readFile(this.filePath); await this.#snapshot.assertUnchanged();
      try { await copyFile(this.filePath, this.legacyPath, constants.COPYFILE_EXCL); }
      catch (error) { if (error.code !== 'EEXIST' || !original.equals(await readFile(this.legacyPath))) throw invalid('Legacy operation backup already exists with different bytes'); }
      const retained = await open(this.legacyPath, 'r+');
      try { await retained.sync(); } finally { await retained.close(); }
      if (!original.equals(await readFile(this.legacyPath))) throw invalid('Legacy operation backup does not preserve the original bytes');
      await this.#snapshot.assertUnchanged();
      snapshot = this.#envelope(this.#options.normalizeInitial(snapshot), randomUUID(), 0, undefined, false);
      await this.#snapshot.replace(snapshot);
    }
    const { checksum, ...body } = snapshot;
    if (![FORMAT, PREVIOUS_FORMAT].includes(body.format) || typeof body.storeId !== 'string' || !body.storeId || !integer(body.seq) || !digest(body.headHash) || typeof body.journalReady !== 'boolean' || checksum !== hash(body) || Object.keys(body).sort().join(',') !== 'format,headHash,journalReady,seq,storeId,value') throw invalid('Operation snapshot checksum or format is invalid');
    const sizes = validateValue(body.value, this.#options.maxBytes);
    this.#value = body.value; this.#seq = body.seq; this.#head = body.headHash; this.#storeId = body.storeId;
    const journalStats = await fileStat(this.journalPath);
    if (!journalStats) {
      if (body.journalReady || this.#seq !== 0) throw invalid('Operation journal is missing after initialization');
      await this.#resetJournal(); await this.#snapshot.replace(this.#envelope(this.#value)); return;
    }
    if (journalStats.size > BigInt(this.#options.maxJournalBytes)) throw invalid('Operation journal exceeds its byte bound');
    const bytes = await readFile(this.journalPath), after = await fileStat(this.journalPath);
    if (revision(journalStats) !== revision(after)) throw new JsonStoreConflictError(this.journalPath);
    this.#journalRevision = revision(after); this.#journalBytes = bytes.length;
    const completeEnd = bytes.lastIndexOf(10) + 1;
    if (!completeEnd) throw invalid('Operation journal has no complete header');
    const lines = bytes.subarray(0, completeEnd).toString('utf8').split('\n'); lines.pop();
    let header; try { header = JSON.parse(lines.shift()); } catch { throw invalid('Operation journal header is malformed'); }
    const { checksum: headerChecksum, ...headerBody } = header;
    if (headerBody.format !== 1 || headerBody.storeId !== this.#storeId || !integer(headerBody.baseSeq) || headerBody.baseSeq > this.#seq || !digest(headerBody.baseHash) || headerChecksum !== hash(headerBody) || Object.keys(headerBody).sort().join(',') !== 'baseHash,baseSeq,format,storeId') throw invalid('Operation journal header does not bind this snapshot');
    let sequence = headerBody.baseSeq, head = headerBody.baseHash, matched = sequence === this.#seq && head === this.#head;
    for (const line of lines) {
      let entry; try { entry = JSON.parse(line); } catch { throw invalid('A complete journal entry is malformed'); }
      const { checksum: entryChecksum, ...entryBody } = entry;
      if (entryBody.storeId !== this.#storeId || !integer(entryBody.seq) || entryBody.seq !== sequence + 1 || entryBody.previousHash !== head || entryChecksum !== hash(entryBody) || Object.keys(entryBody).sort().join(',') !== 'patch,previousHash,seq,storeId') throw invalid('Operation journal sequence or checksum is invalid');
      sequence = entryBody.seq; head = entryChecksum;
      if (sequence === this.#seq) matched = head === this.#head;
      if (sequence > body.seq) apply(this.#value, entryBody.patch, sizes, this.#options.maxBytes);
    }
    if (!matched) throw invalid('Operation journal does not reach the committed snapshot head');
    const final = validateValue(this.#value, this.#options.maxBytes);
    if (sizes.hotBytes !== final.hotBytes || sizes.delta !== final.delta) throw invalid('Journal replay byte accounting mismatch');
    this.#seq = sequence; this.#head = head;
    if (!body.journalReady && this.#seq !== 0) throw invalid('Uninitialized journal contains operation entries');
    if (completeEnd !== bytes.length) {
      const quarantine = `${this.journalPath}.torn-${randomUUID()}`, handle = await open(quarantine, 'wx', 0o600);
      try { await handle.writeFile(bytes.subarray(completeEnd)); await handle.sync(); } finally { await handle.close(); }
      await this.#assertUnchanged(); const journal = await open(this.journalPath, 'r+');
      try { await journal.truncate(completeEnd); await journal.sync(); } finally { await journal.close(); }
      const repaired = await fileStat(this.journalPath); this.#journalRevision = revision(repaired); this.#journalBytes = completeEnd;
    }
    if (body.format !== FORMAT) await this.#compact();
    else if (!body.journalReady) await this.#snapshot.replace(this.#envelope(this.#value));
  }
  #enqueue(operation) {
    const at = performance.now();
    const result = this.#tail.then(() => {
      this.#options.runtimeMetrics?.record('journalQueue', performance.now()-at);
      return operation();
    });
    this.#tail = result.catch(() => {});
    return result;
  }
  async #assertUnchanged() {
    if (this.#conflict) throw this.#conflict;
    await this.#snapshot.assertUnchanged();
    if (revision(await fileStat(this.journalPath)) !== this.#journalRevision) { this.fence(); throw this.#conflict; }
  }
  async assertUnchanged() { await this.init(); return this.#enqueue(async () => { await this.#assertUnchanged(); return true; }); }
  async read() { await this.init(); return this.#enqueue(async () => { await this.#assertUnchanged(); return clone(this.#value); }); }
  // Internal selectors are trusted code, never user-supplied JSON or callbacks.
  // Copy only their result while retaining the same live on-disk fences.
  async project(selector) {
    if (typeof selector !== 'function') throw new TypeError('selector must be a function');
    await this.init();
    return this.#enqueue(async () => { await this.#assertUnchanged(); return clone(selector(this.#value)); });
  }
  async replace(value) { return this.update(() => this.#options.normalizeInitial(clone(value))); }
  async update(updater, { returnValue = true, detachedResult = false, activeCommandId, shareConfirmedActions = false, checkpoint, onCommit } = {}) {
    if (typeof updater !== 'function') throw new TypeError('updater must be a function');
    await this.init();
    return this.#enqueue(async () => {
      await this.#assertUnchanged();
      // Only the sanitizing store opts in. Its generic transactions copy
      // history on first access, and its command transactions get mutable
      // copies of the active and unsettled records. Never share unsealed data.
      const sealed = detachedResult && preparedValues.has(this.#value);
      const shareHistory = sealed && typeof activeCommandId === 'string';
      const draft = sealed ? clone({ ...this.#value, commands: [], actions: [] }) : clone(this.#value);
      if (sealed && !shareHistory) {
        draft.actions = this.#value.actions;
        draft.commands = this.#value.commands;
      }
      // Only single-command transitions can promise not to reconcile an
      // earlier effect. Generic drafts must still be able to amend its proof.
      if (shareHistory) draft.actions = this.#value.actions.map(record =>
        record.commandId !== activeCommandId && record.status === 'confirmed' && immutableValues.has(record) &&
        (shareConfirmedActions === true || record.localReceipt === true && record.effect === false) ? record : clone(record));
      if (shareHistory) draft.commands = this.#value.commands.map(record =>
        record.commandId !== activeCommandId && ['confirmed', 'stopped', 'failed'].includes(record.status) &&
        immutableValues.has(record) ? record : clone(record));
      const returned = await updater(draft, sealed ? this.#value : undefined);
      // Only the sanitizing OperationsStore uses detachedResult: it constructs
      // a new graph that was never exposed to its external update callback.
      const next = detachedResult && returned !== undefined ? returned : clone(returned === undefined ? draft : returned);
      validateValue(next, this.#options.maxBytes);
      if (checkpoint?.()) {
        // The checksum binds the new snapshot to the last WAL head. Replay of
        // that WAL still verifies its chain, without applying old entries twice.
        // No large replacement patch and no second file to commit atomically.
        try {
          await this.#assertUnchanged();
          await this.#options.fault('beforeArchiveCheckpoint');
          await this.#snapshot.replace(this.#envelope(next));
          this.#value = next;
          onCommit?.();
          await this.#options.fault('afterArchiveCheckpoint');
        } catch (error) { this.fence(); throw error; }
        return returnValue ? clone(next) : undefined;
      }
      const patch = diff(this.#value, next);
      if (patch.fields.length || patch.unset.length || Object.keys(patch.collections).length) {
        if (!integer(this.#seq + 1)) throw invalid('Operation journal sequence limit reached');
        const entry = signed({ storeId: this.#storeId, seq: this.#seq + 1, previousHash: this.#head, patch });
        const line = Buffer.from(`${JSON.stringify(entry)}\n`);
        if (line.length + 512 > this.#options.maxJournalBytes) throw Object.assign(new Error('Operation journal entry exceeds its byte limit'), { code: 'OPERATIONS_STORAGE_LIMIT', statusCode: 409 });
        if (this.#journalBytes + line.length > Math.min(this.#options.compactBytes, this.#options.maxJournalBytes)) await this.#compact();
        const at = performance.now();
        await this.#append(line); this.#seq = entry.seq; this.#head = entry.checksum; this.#value = next;
        this.#options.runtimeMetrics?.record('journalAppend', performance.now()-at);
      } else if (detachedResult && !preparedValues.has(this.#value) && preparedValues.has(next) &&
                 JSON.stringify(this.#value) === JSON.stringify(next)) {
        // First post-restart receipt lookup: keep the sanitized immutable
        // graph without manufacturing a WAL entry or changing persisted data.
        this.#value = next;
      }
      return returnValue ? clone(this.#value) : undefined;
    });
  }
  async #append(line) {
    let handle;
    try {
      await this.#assertUnchanged(); handle = await open(this.journalPath, 'a');
      if (revision(await handle.stat({ bigint: true })) !== this.#journalRevision) throw new JsonStoreConflictError(this.journalPath);
      await handle.writeFile(line); await this.#options.fault('beforeAppendSync'); await handle.sync();
      const committed = await handle.stat({ bigint: true }), live = await fileStat(this.journalPath);
      if (committed.size !== BigInt(this.#journalBytes + line.length) || !sameFileAndSize(committed, live)) throw new JsonStoreConflictError(this.journalPath);
      await this.#options.fault('beforeAppendClose');
      await handle.close(); handle = null;
      const closed = await fileStat(this.journalPath);
      if (!sameFileAndSize(committed, closed)) throw new JsonStoreConflictError(this.journalPath);
      if (revision(closed) !== revision(committed) || revision(live) !== revision(committed)) {
        // NTFS may make its last-write timestamp visible only on close.
        // Do not adopt that revision unless the complete chain and our exact
        // appended bytes still match; a same-size foreign rewrite is not proof.
        const bytes = await readFile(this.journalPath);
        if (bytes.length !== this.#journalBytes + line.length || !bytes.subarray(this.#journalBytes).equals(line) ||
            revision(await fileStat(this.journalPath)) !== revision(closed)) throw new JsonStoreConflictError(this.journalPath);
        const records = bytes.subarray(0, this.#journalBytes).toString('utf8').trimEnd().split('\n');
        const { checksum, ...header } = JSON.parse(records.shift());
        let sequence = header.baseSeq, previous = header.baseHash;
        if (header.storeId !== this.#storeId || checksum !== hash(header)) throw new JsonStoreConflictError(this.journalPath);
        for (const raw of records) {
          const { checksum: entryHash, ...entry } = JSON.parse(raw);
          if (entry.storeId !== this.#storeId || entry.seq !== sequence + 1 ||
              entry.previousHash !== previous || entryHash !== hash(entry)) throw new JsonStoreConflictError(this.journalPath);
          sequence = entry.seq; previous = entryHash;
        }
        if (sequence !== this.#seq || previous !== this.#head) throw new JsonStoreConflictError(this.journalPath);
      }
      await this.#snapshot.assertUnchanged(); this.#journalRevision = revision(closed); this.#journalBytes += line.length;
    } catch (error) { this.fence(); throw error; }
    finally {
      try { await handle?.close(); } catch (error) { this.fence(); throw error; }
    }
  }
  async #resetJournal() {
    const header = signed({ format: 1, storeId: this.#storeId, baseSeq: this.#seq, baseHash: this.#head });
    const bytes = Buffer.from(`${JSON.stringify(header)}\n`), temporary = `${this.journalPath}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600); await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null;
      await replaceFileWithRetry(temporary, this.journalPath, { replace: async (from, to) => { await this.#assertUnchanged(); await rename(from, to); } });
      this.#journalRevision = revision(await fileStat(this.journalPath)); this.#journalBytes = bytes.length;
    } finally { await handle?.close(); await rm(temporary, { force: true }).catch(() => {}); }
  }
  async #compact() {
    try {
      await this.#assertUnchanged(); await this.#snapshot.replace(this.#envelope(this.#value));
      await this.#options.fault('afterSnapshotCommit'); await this.#options.fault('beforeJournalReset'); await this.#resetJournal();
    } catch (error) { this.fence(); throw error; }
  }
  async compact() { await this.init(); return this.#enqueue(() => this.#compact()); }
}
