import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { dropFilePaths, MAX_DROP_BYTES } from '../lib/operations-actions.mjs';

const mimeTypes = new Map(Object.entries({
  '.csv': 'text/csv', '.gif': 'image/gif', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg',
  '.json': 'application/json', '.pdf': 'application/pdf', '.png': 'image/png', '.txt': 'text/plain',
  '.webp': 'image/webp', '.zip': 'application/zip'
}));
const fail = (code, message) => Object.assign(new Error(message), { code });
const pathKey = (value) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const changed = () => fail('DROP_FILE_CHANGED', 'A selected file changed; authorize its current contents before retrying');

async function localRegularFile(file) {
  let actual, metadata;
  try { actual = await realpath(file); metadata = await lstat(actual, { bigint: true }); }
  catch { throw fail('DROP_FILE_UNAVAILABLE', 'A specified local file is unavailable'); }
  if (pathKey(actual) !== pathKey(file) || !metadata.isFile()) {
    throw fail('DROP_FILE_UNSAFE', 'File drop refuses symbolic links, directory junctions, and non-regular files');
  }
  return { actual, metadata };
}

export async function inspectDropFilePaths(value) {
  const list = dropFilePaths(value);
  if (!list) {
    throw fail('INVALID_FILE_DROP', 'Select up to four different explicit absolute local files');
  }
  let bytes = 0;
  const candidates = [];
  // Metadata only (at most four paths). Read file bodies in order after
  // checking the aggregate byte limit and rechecking each open descriptor.
  for (const candidate of await Promise.all(list.map(localRegularFile))) {
    if (candidate.metadata.size > BigInt(MAX_DROP_BYTES - bytes)) throw fail('DROP_FILE_TOO_LARGE', 'Files may total at most 8 MiB');
    const size = Number(candidate.metadata.size);
    bytes += size;
    candidates.push({ ...candidate, size });
  }
  return { candidates, bytes };
}

export async function loadDropFiles(value, { payload = true } = {}) {
  const { candidates, bytes } = await inspectDropFilePaths(value);
  const signature = createHash('sha256');
  const files = [];
  for (const { actual, size, metadata } of candidates) {
    // Non-blocking and no-follow are defense in depth if a local path changes
    // between stat and open. Recheck the open descriptor on every platform.
    const handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)).catch(() => { throw changed(); });
    try {
      if (!sameFile(metadata, await handle.stat({ bigint: true }))) throw changed();
      const body = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < body.length) {
        const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size || !sameFile(metadata, await handle.stat({ bigint: true })) ||
          !sameFile(metadata, (await localRegularFile(actual)).metadata)) throw changed();
      const name = path.basename(actual);
      const content = body.subarray(0, size);
      signature.update(JSON.stringify([name, size, createHash('sha256').update(content).digest('hex')]));
      if (payload) files.push({ name, mime: mimeTypes.get(path.extname(name).toLowerCase()) || 'application/octet-stream', data: content.toString('base64') });
    } finally { await handle.close(); }
  }
  return { files, bytes, signature: signature.digest('hex') };
}

export function pageFileDrop(element, { files, checkOnly = false }) {
  const view = element.ownerDocument.defaultView;
  const actionable = () => {
    if (!view || view !== view.top || element.ownerDocument !== view.document || !element.isConnected ||
        ['BODY', 'HTML', 'IFRAME'].includes(element.tagName) ||
        element.closest('[data-private],[data-sensitive],[data-secret],[aria-hidden="true"],[hidden],[inert],input[type="password"],input[autocomplete="one-time-code"]') ||
        element.getRootNode() !== view.document) return false;
    const r = element.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const hit = view.document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return hit === element || element.contains(hit);
  };
  if (!actionable()) return 'unsafe';
  if (checkOnly) return 'ready';
  const preview = new view.DataTransfer();
  // Approximate the native drag store's protected stage: no identifiers or
  // file bytes leave the worker in preview events, only generic file types.
  for (const { mime } of files) preview.items.add(new view.File([], '', { type: mime }));
  const dispatch = (type, dataTransfer) => element.dispatchEvent(new view.DragEvent(type, { dataTransfer, bubbles: true, composed: true, cancelable: true }));
  dispatch('dragenter', preview);
  if (!actionable() || dispatch('dragover', preview) || !actionable()) {
    if (element.isConnected) dispatch('dragleave', preview);
    return 'declined';
  }
  const data = new view.DataTransfer();
  for (const file of files) {
    const content = view.Uint8Array.fromBase64 ? view.Uint8Array.fromBase64(file.data) :
      Uint8Array.from(view.atob(file.data), ch => ch.charCodeAt(0));
    data.items.add(new view.File([content], file.name, { type: file.mime }));
  }
  dispatch('drop', data);
  return 'dropped';
}
