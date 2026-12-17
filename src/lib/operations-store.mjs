import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { OperationsJournalStore, prepareOperationsJournalValue, replyByteDelta, sealedRows } from './operations-journal-store.mjs';
import { OperationsEvidenceStore } from './operations-evidence-store.mjs';
import { OperationsArchive, isArchivableCommand } from './operations-archive.mjs';
import { redactSensitiveValue } from './redaction.mjs';
import { opsError } from './operations-contracts.mjs';
import { isReadCommand, MAX_BATCH_ACTIONS } from './operations-actions.mjs';

export const operationId = (prefix = 'op') => `${prefix}_${randomUUID().replaceAll('-', '')}`;
// Domain authorization is a permission envelope, never an HTTP Authorization header.
export function safeOperationsValue(value, { depth = 0 } = {}) {
  const transform = (item, reverse = false) => {
    if (Array.isArray(item)) return item.map((child) => transform(child, reverse));
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).filter(([key]) => !/^(?:otp|verificationCode|oneTimeCode|passcode|twoFactorCode)$/iu.test(key)).map(([key, child]) => [
      reverse && key === 'operationPermissionEnvelope' ? 'authorization' :
        !reverse && key === 'authorization' && child && typeof child === 'object' && !Array.isArray(child) &&
          typeof child.accountId === 'string' && Number.isSafeInteger(child.version) ? 'operationPermissionEnvelope' : key,
      transform(child, reverse)
    ]));
  };
  return transform(redactSensitiveValue(transform(value), { depth, maxDepth: 30, maxItems: 10001 }), true);
}
const RECORD_COLLECTIONS = ['operations', 'actions', 'commands', 'events', 'records'];
const TERMINAL_COMMANDS = new Set(['confirmed', 'failed', 'stopped']);
const recordKey = (operationId, id) => `${operationId}/${id}`;
const referenceKey = (reference) => `${reference.sha256}:${reference.bytes}`;
const assertStructure = (serialized) => {
  if (serialized?.includes('[truncated]') || serialized?.includes('__taskMasterTruncated')) throw opsError('RECORD_TOO_DEEP', 'Record exceeds storage structural limits');
};
// Four concurrent real-page sessions exceeded 8 MiB while saving their
// receipts. Count cold evidence too; reserve each pending Worker's 128 KiB
// IPC envelope plus space for Manager-added timestamps and action metadata.
const RESULT_HEADROOM = 160 * 1024;

// An ACK can be lost while the original Worker still has a result to commit.
// A sealed unknown is already a receipt, not a future write.
const owesReceipt = row => row.status === 'pending' ||
  row.status === 'unknown' && row.delivered === true && !Object.hasOwn(row, 'reply') && !Object.hasOwn(row, 'replyRef');
const writesActionRow = action => !['read', 'read-selection', 'locate', 'wait'].includes(action?.type);
const writesRecord = ({ envelope }) => Boolean(envelope?.kind === 'batch' && envelope.payload?.businessRecord ||
  envelope?.kind === 'control' && envelope.payload?.action === 'acknowledge-dialog');

function receiptRowsFit(data, inFlight, limit) {
  if (data.commands.length > limit) return false; // A reservation itself is a row.
  // Only near capacity: avoid a full ledger scan for ordinary appends.
  if (data.actions.length + inFlight * MAX_BATCH_ACTIONS <= limit && data.records.length + inFlight <= limit) return true;
  const staged = new Set(data.actions.map(({operationId, commandId, actionId}) => JSON.stringify([operationId,commandId,actionId])));
  let actions = data.actions.length, records = data.records.length;
  for (const row of data.commands) if (owesReceipt(row)) {
    if (writesRecord(row)) records++;
    const batch = row.envelope?.kind === 'batch' && row.envelope.payload?.actions;
    if (Array.isArray(batch)) for (const action of batch) {
      if (writesActionRow(action) && !staged.has(JSON.stringify([row.operationId,row.commandId,action?.actionId]))) actions++;
    }
    if (actions > limit || records > limit) return false;
  }
  return true;
}

// This index owns positions only. Never retain command rows, hydrated replies
// or authorization results, and preserve Array.find's first-match semantics.
function indexCommand(positions, { operationId, commandId }, at) {
  if (typeof operationId !== 'string' || typeof commandId !== 'string') return;
  let ids = positions.get(operationId);
  if (!ids) positions.set(operationId, ids = new Map());
  if (!ids.has(commandId)) ids.set(commandId, at);
}

function transferPositions(old, prior, rows, prefix) {
  if (!old?.positions || rows.length < prior.length) return;
  for (let i = prefix; i < prior.length; i++) {
    if (prior[i].operationId !== rows[i].operationId || prior[i].commandId !== rows[i].commandId) return;
  }
  // A snapshot must never see a future append, even if admission fails.
  // Relinquish the old index before extending; a later old read rebuilds it.
  const positions = old.positions;
  delete old.positions;
  for (let i = prior.length; i < rows.length; i++) indexCommand(positions, rows[i], i);
  return positions;
}

// The updater receives normal mutable arrays on first access. If it only
// touches task metadata, keep the original, recursively sealed history.
function lazyHistory(data) {
  const draft = { ...data };
  for (const key of ['commands', 'actions']) {
    const original = data[key];
    const replace = value => Object.defineProperty(draft, key, { value, writable:true, enumerable:true, configurable:true });
    Object.defineProperty(draft, key, {
      enumerable:true, configurable:true,
      get() { const rows = structuredClone(original); replace(rows); return rows; },
      set:replace
    });
  }
  return draft;
}

// completedActionIds is a growing replay guard. Compare against the actual
// sealed snapshot, never against a caller-provided count or command ID.
// Only an identical string prefix can skip a second round of redaction.
function retainedIds(record, prior) {
  const saved = prior?.completedActionIds;
  if (!Array.isArray(saved) || !saved.length || !record || Array.isArray(record)) return;
  const field = Object.getOwnPropertyDescriptor(record, 'completedActionIds');
  const ids = field?.value;
  if (!field?.enumerable || !Array.isArray(ids) || ids.length < saved.length || ids.length > 10001) return;
  for (let i = 0; i < saved.length; i++) {
    if (typeof saved[i] !== 'string' || !Object.hasOwn(ids, i) || ids[i] !== saved[i]) return;
  }
  return { saved, tail: Array.prototype.slice.call(ids, saved.length) };
}

function archiveCandidates(prior, draft, activeCommandId, keepRecent) {
  const pinned = new Set(), recent = new Map(), confirmed = new Set();
  for (const op of draft.operations) {
    for (const id of [op.pending, op.currentStep, op.collectionBlocked?.commandId]) {
      if (id) pinned.add(recordKey(op.id, id));
    }
  }
  for (let i = prior.commands.length - 1; i >= 0; i--) {
    const c = prior.commands[i], n = recent.get(c.operationId) ?? 0;
    if (n < keepRecent || c.status === 'confirmed' && !confirmed.has(c.operationId)) {
      pinned.add(recordKey(c.operationId, c.commandId));
      recent.set(c.operationId, n + 1);
    }
    if (c.status === 'confirmed') confirmed.add(c.operationId);
  }
  const eligible = new Set(draft.operations.filter(op => !op.autoLearn && !op.localExploration &&
    !op.mapManaged && Array.isArray(op.completedActionIds)).map(op => op.id));
  const unsettled = new Set();
  for (const a of prior.actions) {
    if (a.status !== 'confirmed' || a.effect !== false || a.localReceipt !== true) {
      unsettled.add(recordKey(a.operationId, a.commandId));
    }
  }
  const keys = new Set(), commands = [];
  for (const c of prior.commands) {
    if (commands.length >= 2000) break;
    if (c.commandId === activeCommandId || !eligible.has(c.operationId) || !isArchivableCommand(c)) continue;
    const key = recordKey(c.operationId, c.commandId);
    if (!pinned.has(key) && !unsettled.has(key)) { keys.add(key); commands.push(c); }
  }
  if (!commands.length) return;
  const matches = row => keys.has(recordKey(row.operationId, row.commandId));
  const actions = prior.actions.filter(matches);
  const moved = new Set(actions.map(a => recordKey(a.operationId, a.actionId)));
  return { commands, actions, matches, moved };
}

export class OperationsStore {
  #history = new WeakMap();
  // A WeakMap of serialized copies still keeps every string alive while its
  // record remains in the ledger. Keep only a bounded FIFO of comparison
  // strings. Eviction is lossless: a miss reserializes the frozen row.
  #recordText = new WeakMap();
  #recent = [];
  #textBytes = 0;
  #cacheText(record) {
    if (this.#recordText.has(record)) return;
    const text = JSON.stringify(record);
    const bytes = 2 * text.length;
    if (bytes > 256 * 1024) return;
    while (this.#recent.length >= 256 || this.#textBytes + bytes > 256 * 1024) {
      const retired = this.#recent.shift();
      this.#textBytes -= retired.bytes;
      const key = retired.ref.deref();
      if (key) this.#recordText.delete(key);
    }
    this.#recent.push({ ref:new WeakRef(record), bytes });
    this.#recordText.set(record, text);
    this.#textBytes += bytes;
  }
  comparisonCacheStats() {
    return { entries:this.#recent.length, textBytes:this.#textBytes };
  }
  #retainedAt = new WeakMap();
  #initialized = false; #initializing;
  #archive;
  constructor({ stateDir, now = Date.now, maxBytes = 64 * 1024 * 1024, maxRecords = 10000, retentionMs = 30 * 86400000, journalOptions = {}, evidenceOptions = {} }) {
    this.now = now; this.maxBytes = maxBytes; this.maxRecords = maxRecords; this.retentionMs = retentionMs;
    const { thresholdBytes = 2048, ...evidenceStoreOptions } = evidenceOptions;
    if (!Number.isSafeInteger(thresholdBytes) || thresholdBytes < 1) throw new TypeError('Invalid command reply evidence threshold');
    this.replyThresholdBytes = thresholdBytes;
    this.localReplyThresholdBytes = evidenceOptions.thresholdBytes ?? 4096;
    this.evidence = new OperationsEvidenceStore(path.join(stateDir, 'evidence'), { ...evidenceStoreOptions, maxBytes });
    this.#archive = new OperationsArchive(path.join(stateDir, 'archive'), { ...evidenceStoreOptions, maxBytes, readReply: ref => this.evidence.read(ref) });
    this.store = new OperationsJournalStore(path.join(stateDir, 'operations.json'), { version: 1, operations: [], actions: [], commands: [], events: [], records: [] }, { maxBytes, normalizeInitial: safeOperationsValue, ...journalOptions });
  }
  #threshold(command) {
    const { kind, payload } = command.envelope || {};
    // Keep small, successful, local-only receipts in the existing journal.
    // Guarded writes, uncertainty, larger replies and explicit limits retain
    // the cold-evidence policy. Restart migration must make the same decision.
    return command.status === 'confirmed' && kind === 'batch' && !command.reply?.needsDecision &&
      (payload?.browse === true || payload?.collectPage === true) && Array.isArray(payload.actions) &&
      payload.actions.length && payload.actions.every(action => action?.effect === false)
      ? this.localReplyThresholdBytes : this.replyThresholdBytes;
  }
  async init() {
    if (this.#initialized) return this;
    this.#initializing ||= this.#load();
    await this.#initializing; this.#initialized = true; return this;
  }
  #references(data, prior, old, prefix = 0) {
    const references = [];
    // Append and pending -> terminal never remove a sealed reference.
    // Reorder, replacement or retention of older history falls back to a
    // complete recount. Count bytes per command, not per unique file.
    let append = old && data.commands.length >= prior.length;
    if (append) for (let i = prefix; i < prior.length; i++) {
      if (prior[i] !== data.commands[i] && Object.hasOwn(prior[i], 'replyRef')) { append = false; break; }
    }
    let delta = append ? old.delta : 0;
    for (let i = append ? prefix : 0; i < data.commands.length; i++) {
      const command = data.commands[i];
      if (append && command === prior[i] || !Object.hasOwn(command, 'replyRef')) continue;
      if (!TERMINAL_COMMANDS.has(command.status) || Object.hasOwn(command, 'reply')) throw opsError('OPERATIONS_EVIDENCE_INVALID', 'Only terminal command replies may use one evidence reference', 409);
      delta += replyByteDelta(command.replyRef, this.maxBytes);
      references.push(command.replyRef);
    }
    return { references, delta, append };
  }
  async #load() {
    await this.evidence.init(); await this.store.init();
    try {
      const manifests = await this.store.project(data => data.archive ?? []);
      await this.#archive.load(manifests);
    } catch (error) { this.store.fence(); throw error; }
    const { references, logicalBytes } = await this.store.project((data) => {
      const { references, delta } = this.#references(data);
      return { references, logicalBytes: Buffer.byteLength(JSON.stringify(data)) + delta };
    });
    if (logicalBytes > this.maxBytes) throw opsError('OPERATIONS_STORAGE_LIMIT', 'Materialized operation evidence exceeds its logical byte limit', 409);
    // Deduplicate within this one startup scan only. Never cache parsed
    // replies or trust the filenames as evidence of valid contents.
    const unique = new Map();
    for (const ref of references) unique.set(referenceKey(ref), ref);
    try {
      await this.evidence.scan([...unique.values()], ref => this.evidence.read(ref));
    } catch (error) { this.store.fence(); throw error; }
    const migrationNeeded = await this.store.project((data) => data.commands.some((command) =>
      TERMINAL_COMMANDS.has(command.status) && Object.hasOwn(command, 'reply') &&
      Buffer.byteLength(JSON.stringify(command.reply) ?? '') >= this.#threshold(command)));
    // Migration retains every logical record; normal retention still runs on
    // subsequent domain updates. Blobs are durable before this reference patch.
    if (migrationNeeded) {
      await this.#update(() => {}, { emergency: true, retainAll: true });
      await this.store.compact();
    }
  }
  async #hydrateCommand(command) {
    try {
      const hydrated = command?.archiveRef ? await this.#archive.readCommand(command) : structuredClone(command);
      if (!hydrated || typeof hydrated !== 'object' || !Object.hasOwn(hydrated, 'replyRef')) return hydrated;
      this.#references({ commands: [hydrated] });
      hydrated.reply = await this.evidence.read(hydrated.replyRef);
      delete hydrated.replyRef; return hydrated;
    } catch (error) { this.store.fence(); throw error; }
  }
  async hydrateCommand(command) { await this.init(); await this.store.assertUnchanged(); return this.#hydrateCommand(command); }
  async hydrateCommands(commands) {
    if (!Array.isArray(commands)) throw new TypeError('commands must be an array');
    await this.init(); await this.store.assertUnchanged();
    return this.#hydrateCommands(commands);
  }
  async #hydrateCommands(commands) {
    const results = new Array(commands.length);
    await this.evidence.scan(commands, async (command, index) => {
      results[index] = await this.#hydrateCommand(command);
    });
    return results;
  }
  async read() {
    await this.init(); const data = await this.store.read();
    data.commands = await this.#hydrateCommands(data.commands); return data;
  }
  // Internal projections deliberately remain hot: a selected cold reply must
  // be hydrated explicitly, never loaded for authorization/scheduler reads.
  async project(selector) { await this.init(); return this.store.project(selector); }
  async capacity() {
    return this.project(data => {
      // Report the committed snapshot only. Before its first sealed update,
      // replayed rows have no size proof and must be counted directly.
      const history = this.#history.get(data.commands);
      const hotBytes = history ? prepareOperationsJournalValue(data).bytes : Buffer.byteLength(JSON.stringify(data));
      const logicalBytes = hotBytes + (history?.delta ?? this.#references(data).delta);
      const records = Object.fromEntries(RECORD_COLLECTIONS.map(key => [key,data[key].length]));
      const utilization = Math.max(Math.max(hotBytes,logicalBytes) / this.maxBytes,
        Math.max(...Object.values(records)) / this.maxRecords);
      return { hotBytes, logicalBytes, maxBytes:this.maxBytes, records, maxRecords:this.maxRecords,
        archivedSegments:this.#archive.segments, archivedBytes:this.#archive.bytes,
        nearLimit:utilization >= .8 };
    });
  }
  hasArchivedAction(operationId, actionId) { return this.#archive.action(operationId, actionId); }
  hasArchivedHistory(operationId) { return this.#archive.hasHistory(operationId); }
  findCommand(data, operationId, commandId, { hotOnly = false } = {}) {
    const rows = data.commands;
    const history = this.#history.get(rows);
    // Only this store's recursively sealed commands have pending metadata.
    // A mutable draft, initial replay or a caller-frozen array is not trusted.
    if (history?.pending === undefined || typeof operationId !== 'string' || typeof commandId !== 'string') {
      return rows.find(item => item.operationId === operationId && item.commandId === commandId) ??
        (hotOnly ? undefined : this.#archive.command(operationId, commandId));
    }
    if (!history.positions) {
      const positions = new Map();
      for (let i = 0; i < rows.length; i++) indexCommand(positions, rows[i], i);
      history.positions = positions;
    }
    const at = history.positions.get(operationId)?.get(commandId);
    return at === undefined ? (hotOnly ? undefined : this.#archive.command(operationId, commandId)) : rows[at];
  }
  async readAuthorizationContext(taskId, commandId, payload = null) {
    return this.project((data) => {
      const operation = data.operations.find((item) => item.taskId === taskId);
      const command = operation && this.findCommand(data, operation.id, commandId, { hotOnly:true });
      const readOnlyControl = payload?.kind === 'control' && payload.effect === false && !payload.actionId && command?.envelope.kind === 'control' && command.envelope.payload?.action === 'acknowledge-dialog';
      // A local primitive still checks the exact ID for replay. Only effects,
      // ads and social replies need other records for limits or deduplication.
      const local = payload?.localReceipt === true && payload.effect === false &&
        typeof payload.actionId === 'string' && !['social.reply','ads.adjust'].includes(payload.kind);
      const actions = payload && (isReadCommand(payload.kind) || readOnlyControl) ? [] :
        local ? data.actions.filter(item => item.operationId === operation?.id && item.actionId === payload.actionId) :
        payload && payload.kind !== 'social.reply' ? data.actions.filter((item) => item.operationId === operation?.id) : data.actions;
      // Limits inspect only membership of this exact local action ID. Keep
      // a missing/invalid guard invalid; never turn corruption into permission.
      const saved = operation?.completedActionIds;
      const completedActionIds = !Array.isArray(saved) ? saved :
        payload?.localReceipt === true && saved.includes(payload.actionId) ? [payload.actionId] : [];
      return { version: data.version, operations: operation ? [{ ...operation, completedActionIds }] : [],
        commands: command ? [{ operationId: command.operationId, commandId: command.commandId, status: command.status, delivered: command.delivered, envelope: command.envelope }] : [],
        // Cross-operation social duplicates and frequency limits still require
        // the current action evidence, not only this command's local records.
        actions, events: [], records: [] };
    });
  }
  async update(change, options = {}) { await this.init(); return this.#update(change, options); }
  async #update(change, { emergency = false, retainAll = false, activeCommandId, shareConfirmedActions = false } = {}) {
    let result, archived;
    try { await this.store.update(async (data, previous) => {
      const old = this.#history.get(previous?.commands);
      const previousReferences = old?.keys ?? new Set(this.#references(data).references.map(referenceKey));
      const previousPending = old?.pending ?? data.commands.filter(command => command.status === 'pending').length;
      const evidenceWrites = new Map();
      if (previous && typeof activeCommandId !== 'string') {
        const draft = lazyHistory(data);
        const getters = Object.getOwnPropertyDescriptors(draft);
        result = await change(draft);
        const fields = Object.getOwnPropertyDescriptors(draft);
        for (const key of ['commands','actions']) {
          if (fields[key]?.get === getters[key].get) fields[key] = { value:previous[key], writable:true, enumerable:true };
        }
        data = Object.defineProperties({}, fields);
      } else result = await change(data);
      // Only the admission transaction can reclaim space. Archive previously
      // sealed data, never a Worker reply or an unresolved/late delivery.
      if (!emergency && !retainAll && typeof activeCommandId === 'string' && previous && old &&
          result?.status === 'pending' && data.commands.length > previous.commands.length &&
          (Math.max(previous.actions.length, previous.commands.length) >= Math.ceil(this.maxRecords * .6) ||
           prepareOperationsJournalValue(previous).bytes + old.delta >= this.maxBytes * .6)) {
        const batch = archiveCandidates(previous, data, activeCommandId, Math.min(32, Math.floor(this.maxRecords / 4)));
        if (batch) {
          archived = await this.#archive.write(batch.commands, batch.actions);
          data.version = 2;
          data.archive = [...(previous.archive ?? []), archived];
          data.commands = data.commands.filter(row => !batch.matches(row));
          data.actions = data.actions.filter(row => !batch.matches(row));
          for (const op of data.operations) if (Array.isArray(op.completedActionIds)) {
            op.completedActionIds = op.completedActionIds.filter(id => !batch.moved.has(recordKey(op.id, id)));
          }
        }
      }
      const now = this.now();
      const unchanged = new Set();
      const prefixes = {};
      for (const collection of ['actions', 'commands', 'events', 'records']) {
        const rows = data[collection], prior = previous?.[collection];
        const known = this.#history.get(prior);
        const retained = known && (retainAll || now - known.oldest <= this.retentionMs);
        // Share only an unexpired prefix of identical frozen rows. If any
        // earlier timestamp could have expired, do a full retention pass.
        let prefix = 0;
        if (retained) {
          if (rows === prior) prefix = prior.length;
          else while (prefix < prior.length && prefix < rows.length &&
              Object.hasOwn(rows, prefix) && rows[prefix] === prior[prefix]) prefix++;
        }
        if (retained && prefix === prior.length && prefix === rows.length) {
          unchanged.add(collection);
          continue;
        }
        prefixes[collection] = prefix;
        if (!retainAll) {
          const keep = (item, index) => {
            if (retained && prior[index] === item) return true;
            const terminal = collection === 'events' ? item.state === 'handled' : TERMINAL_COMMANDS.has(item.status);
            return !terminal || now - Date.parse(item.updatedAt || item.createdAt) <= this.retentionMs;
          };
          for (let i = prefix; i < rows.length; i++) {
            if (!Object.hasOwn(rows, i) || !keep(rows[i], i)) {
              data[collection] = rows.filter(keep);
              prefixes[collection] = 0;
              break;
            }
          }
        }
      }
      // Cache only canonical JSON that this instance has already sanitized, not
      // permissions or live state. Any nested edit changes the complete record's
      // JSON; first-load/unseen values still run through the full redactor.
      const envelope = { ...data };
      for (const name of RECORD_COLLECTIONS) envelope[name] = [];
      const bounded = RECORD_COLLECTIONS.every((name) => data[name].length <= 10001);
      const safe = bounded ? safeOperationsValue(envelope) : safeOperationsValue(data);
      // Validate the envelope separately. New rows are checked below before
      // caching; old rows can be reused only by their exact sanitized JSON.
      assertStructure(JSON.stringify(safe));
      for (const name of RECORD_COLLECTIONS) {
        if (unchanged.has(name)) { safe[name] = previous[name]; continue; }
        if (bounded) safe[name] = sealedRows(data[name].length, index => {
          const record = data[name][index];
          const prior = previous?.[name][index];
          if (prior && typeof prior === 'object' && (record === prior ||
              (this.#recordText.get(prior) ?? JSON.stringify(prior)) === JSON.stringify(record))) return prior;
          const ids = name === 'operations' && retainedIds(record, prior);
          const input = ids ? { ...record, completedActionIds: ids.tail } : record;
          const sanitized = safeOperationsValue(input, { depth: 2 });
          const safeCanonical = JSON.stringify(sanitized);
          // Moving a reply out of the hot JSON must not hide truncation/depth
          // failures from the same structural checks used for inline records.
          assertStructure(safeCanonical);
          const stored = typeof safeCanonical === 'string' ? JSON.parse(safeCanonical) : sanitized;
          if (ids) {
            const { saved } = ids, tail = stored.completedActionIds;
            stored.completedActionIds = tail.length ? sealedRows(saved.length + tail.length,
              i => tail[i - saved.length], saved, saved.length) : saved;
          } else if (name === 'operations' && Array.isArray(stored?.completedActionIds)) {
            const initial = stored.completedActionIds;
            stored.completedActionIds = sealedRows(initial.length, i => initial[i]);
          }
          if (name === 'commands' && TERMINAL_COMMANDS.has(stored?.status) && Object.hasOwn(stored, 'reply')) {
            const prepared = this.evidence.prepare(stored.reply, this.#threshold(stored));
            // A replacement reply supersedes its old reference. The old blob
            // remains immutable evidence and is not automatically deleted.
            delete stored.replyRef;
            if (prepared) {
              delete stored.reply; stored.replyRef = prepared.reference;
              evidenceWrites.set(referenceKey(prepared.reference), prepared);
            }
          }
          return stored;
        }, previous?.[name], prefixes[name]);
      }
      const { bytes } = prepareOperationsJournalValue(safe);
      const sameCommands = unchanged.has('commands');
      const { references, delta, append } = sameCommands ? old : this.#references(safe, previous?.commands, old, prefixes.commands);
      // Identity caching is only sound AFTER recursive sealing. Never cache
      // the caller's mutable draft, authorization decisions or evidence bytes.
      for (const name of RECORD_COLLECTIONS) {
        if (unchanged.has(name)) continue;
        const prefix = prefixes[name] || 0;
        // Including an old tail in this lower bound can only trigger an
        // early full retention scan, never extend a record's lifetime.
        let oldest = prefix ? this.#history.get(previous[name]).oldest : Infinity;
        for (let index = prefix; index < safe[name].length; index++) {
          const record = safe[name][index];
          if (!record || typeof record !== 'object') continue;
          if (record !== previous?.[name][index] && index >= safe[name].length - 256) this.#cacheText(record);
          if (name === 'events' ? record.state === 'handled' : TERMINAL_COMMANDS.has(record.status)) {
            if (!this.#retainedAt.has(record)) this.#retainedAt.set(record, Date.parse(record.updatedAt || record.createdAt));
            oldest = Math.min(oldest, this.#retainedAt.get(record));
          }
        }
        this.#history.set(safe[name], { oldest });
      }
      const reserve = emergency ? 0 : Math.min(4096, Math.floor(this.maxBytes / 8));
      const logicalBytes = bytes + delta;
      let pending = old?.pending ?? 0;
      let inFlight = old?.inFlight ?? 0;
      if (!sameCommands) {
        const start = prefixes.commands ?? 0;
        for (let i = start; i < (previous?.commands.length ?? 0); i++) {
          if (previous.commands[i].status === 'pending') pending--;
          if (owesReceipt(previous.commands[i])) inFlight--;
        }
        for (let i = start; i < safe.commands.length; i++) {
          if (safe.commands[i].status === 'pending') pending++;
          if (owesReceipt(safe.commands[i])) inFlight++;
        }
        const keys = append && !references.length ? old.keys : new Set(append ? old.keys : []);
        for (const ref of references) keys.add(referenceKey(ref));
        const positions = transferPositions(old, previous?.commands, safe.commands, prefixes.commands);
        Object.assign(this.#history.get(safe.commands), { delta, pending, inFlight, keys, positions });
      }
      if (!emergency && pending > previousPending && (logicalBytes + inFlight * RESULT_HEADROOM > this.maxBytes - reserve ||
          !receiptRowsFit(safe, inFlight, this.maxRecords))) {
        // Reject only the new reservation, before dispatch. In-flight Workers
        // must remain able to finish, and stop and inspection must still work.
        throw opsError('COMMAND_CAPACITY_REQUIRED', 'Insufficient space for another command receipt; command was not dispatched. Finish pending commands or archive confirmed records.', 409);
      }
      if (Object.values(data).some((value) => Array.isArray(value) && value.length > this.maxRecords) || logicalBytes > this.maxBytes - reserve) {
        throw opsError('OPERATIONS_STORAGE_LIMIT', 'Operations storage limit reached; archive confirmed records before continuing', 409);
      }
      try {
        for (const prepared of evidenceWrites.values()) await this.evidence.put(prepared);
        if (!sameCommands) for (const reference of references) if (!previousReferences.has(referenceKey(reference)) && !evidenceWrites.has(referenceKey(reference))) await this.evidence.read(reference);
      } catch (error) { this.store.fence(); throw error; }
      // The envelope and every record above are newly constructed, detached
      // from the updater's draft. The journal need not clone this private tree
      // a second time; the caller's retained draft/result cannot mutate it.
      return safe;
    }, { returnValue: false, detachedResult: true, activeCommandId, shareConfirmedActions,
      checkpoint: () => Boolean(archived), onCommit: () => this.#archive.commit(archived) }); } catch (error) {
      if (error.code === 'OPERATIONS_STORAGE_LIMIT' && !emergency) {
        const paused = await this.pauseForCapacity();
        await this.onCapacity?.(paused);
      }
      throw error;
    }
    return safeOperationsValue(result);
  }
  async pauseForCapacity() {
    return this.update((data) => {
      data.storageFailure = { code: 'OPERATIONS_STORAGE_LIMIT', at: new Date(this.now()).toISOString(), message: 'Storage capacity reached; automation paused; retain safety evidence and archive confirmed records before resuming' };
      const paused = [];
      for (const operation of data.operations) if (!['stopped', 'revoked', 'failed'].includes(operation.status)) {
        operation.status = 'paused'; paused.push({ id: operation.id, taskId: operation.taskId });
      }
      return paused;
    }, { emergency: true });
  }
  async recover() {
    return this.update((data) => {
      const blocked = new Set();
      for (const action of data.actions) {
        if (action.status === 'initiated') action.status = action.effect === false ? 'failed' : 'unknown';
        if (action.status === 'unknown' && action.effect !== false) blocked.add(action.operationId);
      }
      for (const command of data.commands) if (command.status === 'pending') command.status = 'unknown';
      for (const operation of data.operations) if (!['stopped', 'revoked', 'failed'].includes(operation.status)) {
        if (operation.status !== 'paused') operation.status = blocked.has(operation.id) ? 'reconcile-required' : 'running';
        operation.pending = null;
      }
    });
  }
  assertUnchanged() { return this.store.assertUnchanged(); }
  fence() { this.store.fence(); }
}
