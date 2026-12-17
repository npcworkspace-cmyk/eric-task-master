import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const revision = (value) => [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
const invalid = (message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { code: 'OPERATIONS_EVIDENCE_INVALID', statusCode: 409 });

export function validateReplyReference(reference, maxBytes = 8 * 1024 * 1024) {
  if (!reference || typeof reference !== 'object' || Array.isArray(reference) ||
      Object.keys(reference).sort().join(',') !== 'bytes,sha256,version' || reference.version !== 1 ||
      typeof reference.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(reference.sha256) ||
      !Number.isSafeInteger(reference.bytes) || reference.bytes < 1 || reference.bytes > maxBytes) {
    throw invalid('Command reply evidence reference is invalid');
  }
  return reference;
}

// Immutable canonical payloads, not an authorization cache. A reference is
// committed only after the file has been created, synchronized and closed.
export class OperationsEvidenceStore {
  constructor(directory, { maxBytes = 8 * 1024 * 1024, fault = async () => {} } = {}) {
    this.directory = directory; this.maxBytes = maxBytes; this.fault = fault;
  }
  async init() { await mkdir(this.directory, { recursive: true, mode: 0o700 }); return this; }
  // Keep only four file reads in flight. On failure, stop admitting new
  // work and drain the existing reads before the caller fences the store.
  async scan(items, visit) {
    let cursor = 0, failure;
    const worker = async () => {
      while (!failure && cursor < items.length) {
        const index = cursor++;
        try { await visit(items[index], index); }
        catch (error) { failure ??= { error }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
    if (failure) throw failure.error;
  }
  filePath(reference) { validateReplyReference(reference, this.maxBytes); return path.join(this.directory, `${reference.sha256}.json`); }
  prepare(value, threshold = 0) {
    const canonical = JSON.stringify(value);
    if (typeof canonical !== 'string') throw invalid('Command reply evidence must be JSON');
    const length = Buffer.byteLength(canonical);
    if (length < threshold) return null;
    if (length > this.maxBytes) throw Object.assign(new Error('Command reply exceeds the logical operation storage limit'), { code: 'OPERATIONS_STORAGE_LIMIT', statusCode: 409 });
    const bytes = Buffer.from(canonical);
    const reference = { version: 1, sha256: digest(bytes), bytes: bytes.length };
    validateReplyReference(reference, this.maxBytes);
    return { reference, bytes };
  }
  read(reference) { return this.#verified(reference, false); }
  async #verified(reference, commit) {
    const file = this.filePath(reference);
    let handle;
    try {
      const before = await lstat(file, { bigint: true });
      if (!before.isFile() || before.isSymbolicLink() || before.size !== BigInt(reference.bytes)) throw invalid('Command reply evidence length or file type is invalid');
      // A commit must sync the same descriptor whose contents were verified.
      // Read exactly the declared size, never a growing replacement file.
      handle = await open(file, commit ? 'r+' : 'r');
      if (revision(before) !== revision(await handle.stat({ bigint: true }))) throw invalid('Command reply evidence changed during open');
      const bytes = Buffer.allocUnsafe(reference.bytes);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw invalid('Command reply evidence is incomplete');
        offset += bytesRead;
      }
      if (digest(bytes) !== reference.sha256) throw invalid('Command reply evidence failed its content hash');
      const value = JSON.parse(bytes.toString('utf8'));
      if (commit) await handle.sync();
      if (revision(before) !== revision(await lstat(file, { bigint: true }))) throw invalid('Command reply evidence changed during verification');
      return value;
    } catch (error) {
      if (error.code === 'OPERATIONS_EVIDENCE_INVALID') throw error;
      throw invalid('Command reply evidence is missing or unreadable', error);
    } finally { await handle?.close(); }
  }
  async put(prepared) {
    const { reference, bytes } = prepared;
    validateReplyReference(reference, this.maxBytes);
    if (!Buffer.isBuffer(bytes) || bytes.length !== reference.bytes || digest(bytes) !== reference.sha256) throw invalid('Prepared command reply evidence does not match its reference');
    await this.init();
    const destination = this.filePath(reference), temporary = path.join(this.directory, `.${reference.sha256}.${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(bytes); await this.fault('beforeEvidenceSync'); await handle.sync();
      await this.fault('beforeEvidenceClose'); await handle.close(); handle = null;
      await this.fault('beforeEvidenceLink');
      try { await link(temporary, destination); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      // Existing content-addressed files are never overwritten or trusted by
      // their filename alone. Reopen and sync the final name before any WAL ref.
      await this.#verified(reference, true);
      await this.fault('afterEvidenceCommit');
      return reference;
    } finally {
      await handle?.close();
      // Only this attempt's private temporary file is removed. Immutable files,
      // including unreferenced crash leftovers, are never automatically pruned.
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}
