import { OperationsEvidenceStore, validateReplyReference } from './operations-evidence-store.mjs';
import { isLocalReceipt } from './operations-actions.mjs';

const LIMIT = 1024 ** 3;
const id = (value) => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/u.test(value);
const key = (operationId, recordId) => `${operationId}/${recordId}`;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const invalid = (message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined),
  { code: 'OPERATIONS_ARCHIVE_INVALID', statusCode: 409 });

export function isArchivableCommand(command) {
  if (!object(command)) return false;
  const { envelope, operationId, commandId, fingerprint, status, delivered, reply } = command;
  const payload = envelope?.payload;
  return id(operationId) && id(commandId) && typeof fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(fingerprint) &&
    status === 'confirmed' && delivered === true && envelope?.kind === 'batch' &&
    envelope?.operationId === operationId && envelope?.commandId === commandId &&
    payload?.browse === true && Array.isArray(payload.actions) && payload.actions.length > 0 &&
    payload.actions.every(action => action?.effect === false) &&
    !command.autoLearn && !command.collection && !payload.outcome && !payload.businessRecord && !payload.collectPage &&
    (Object.hasOwn(command, 'replyRef') ? !Object.hasOwn(command, 'reply') :
      object(reply) && !reply.needsDecision && (reply.status === undefined || reply.status === 'confirmed'));
}

// Only immutable, durable browse evidence moves here. Authorization and
// duplicate checks use exact keys; archaeology reads the original blob.
export class OperationsArchive {
  #commands = new Map();
  #actions = new Set();
  #history = new Set();
  #staged = new WeakMap();
  #bytes = 0;
  #segments = 0;

  constructor(directory, { maxBytes = 64 * 1024 ** 2, fault, readReply } = {}) {
    this.evidence = new OperationsEvidenceStore(directory, { maxBytes, fault });
    this.maxBytes = maxBytes;
    this.readReply = readReply;
  }

  get bytes() { return this.#bytes; }
  get segments() { return this.#segments; }
  command(operationId, commandId) { return this.#commands.get(key(operationId, commandId)); }
  action(operationId, actionId) { return this.#actions.has(key(operationId, actionId)); }
  hasHistory(operationId) { return this.#history.has(operationId); }

  #prepare(segment, reference, commands = this.#commands, actions = this.#actions) {
    validateReplyReference(reference, this.maxBytes);
    if (!object(segment) || Object.keys(segment).sort().join(',') !== 'actions,commands,version' ||
        segment.version !== 1 || !Array.isArray(segment.commands) || !segment.commands.length ||
        !Array.isArray(segment.actions)) throw invalid('Invalid archived operation segment');
    const commandKeys = new Map(), actionKeys = new Set(), originals = new Map(), replies = [];
    const archiveRef = Object.freeze({ ...reference });
    let bytes = archiveRef.bytes;
    for (const [index, command] of segment.commands.entries()) {
      const { envelope, operationId, commandId, fingerprint, status, delivered } = command ?? {};
      const lookup = key(operationId, commandId);
      if (!isArchivableCommand(command) || commandKeys.has(lookup) || commands.has(lookup)) {
        throw invalid('Archive command is invalid, duplicated, or not a confirmed local browse receipt');
      }
      if (Object.hasOwn(command, 'replyRef')) {
        validateReplyReference(command.replyRef, this.maxBytes);
        bytes += command.replyRef.bytes;
        replies.push(command.replyRef);
      }
      originals.set(lookup, envelope.payload.actions);
      commandKeys.set(lookup, Object.freeze({ operationId, commandId, fingerprint, status, delivered,
        archiveRef, archiveIndex: index }));
    }
    for (const action of segment.actions) {
      const { operationId, actionId, commandId } = action ?? {};
      const lookup = key(operationId, actionId);
      if (!object(action) || !id(operationId) || !id(actionId) || !id(commandId) ||
          action.status !== 'confirmed' || action.localReceipt !== true || action.effect !== false ||
          action.socialInteractionKey || action.transport || action.interaction ||
          !originals.get(key(operationId, commandId))?.some(original =>
            original.actionId === actionId && action.kind === (original.kind || original.type) && isLocalReceipt(original)) ||
          actionKeys.has(lookup) || actions.has(lookup)) throw invalid('Archived action is invalid or duplicated');
      actionKeys.add(lookup);
    }
    return { commandKeys, actionKeys, bytes, replies };
  }

  async load(manifests, readReply = this.readReply) {
    if (!Array.isArray(manifests)) throw invalid('Archive manifest is invalid');
    const commands = new Map(), actions = new Set(), history = new Set();
    let bytes = 0;
    for (const ref of manifests) {
      const segment = await this.#read(ref);
      const ready = this.#prepare(segment, ref, commands, actions);
      bytes += ready.bytes;
      if (bytes > LIMIT) throw invalid('Archive exceeds its byte budget');
      await this.#checkReplies(ready.replies, readReply);
      for (const [lookup, entry] of ready.commandKeys) {
        commands.set(lookup, entry);
        history.add(entry.operationId);
      }
      for (const lookup of ready.actionKeys) actions.add(lookup);
    }
    this.#commands = commands;
    this.#actions = actions;
    this.#history = history;
    this.#bytes = bytes;
    this.#segments = manifests.length;
    this.readReply = readReply;
  }

  async #read(reference) {
    try { return await this.evidence.read(reference); }
    catch (error) { throw invalid('Archived operation segment is missing or corrupt', error); }
  }

  async #checkReplies(references, readReply = this.readReply) {
    if (!readReply) return;
    await this.evidence.scan(references, async (ref) => {
      const reply = await readReply(ref);
      if (!object(reply) || reply.needsDecision || reply.status !== undefined && reply.status !== 'confirmed')
        throw invalid('Archived command reply is not confirmed');
    });
  }

  async readCommand(stub) {
    const entry = this.command(stub?.operationId, stub?.commandId);
    if (!entry || entry.archiveRef.sha256 !== stub?.archiveRef?.sha256) throw invalid('Archive command reference is invalid');
    const segment = await this.#read(entry.archiveRef);
    const row = segment.commands?.[entry.archiveIndex];
    if (row?.operationId !== entry.operationId || row.commandId !== entry.commandId ||
        row.fingerprint !== entry.fingerprint || row.status !== entry.status) throw invalid('Archive command does not match its index');
    return row;
  }

  async write(commands, actions) {
    const segment = { version: 1, commands, actions };
    const prepared = this.evidence.prepare(segment);
    const ready = this.#prepare(segment, prepared.reference);
    if (this.#bytes + ready.bytes > LIMIT) {
      throw Object.assign(new Error('Operation archive byte budget reached'), { code: 'OPERATIONS_STORAGE_LIMIT', statusCode: 409 });
    }
    await this.#checkReplies(ready.replies);
    await this.evidence.put(prepared);
    this.#staged.set(prepared.reference, ready);
    return prepared.reference;
  }

  // Call only after the journal commits this exact object reference. The
  // preparation already did every fallible check and persisted the segment.
  commit(reference) {
    const ready = this.#staged.get(reference);
    if (!ready) return false;
    this.#staged.delete(reference);
    for (const [lookup, entry] of ready.commandKeys) {
      this.#commands.set(lookup, entry);
      this.#history.add(entry.operationId);
    }
    for (const lookup of ready.actionKeys) this.#actions.add(lookup);
    this.#bytes += ready.bytes;
    this.#segments++;
    return true;
  }
}
