import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { ROW_BYTES, DATASET_BYTES } from '../lib/structured-extract.mjs';
import { redactSensitiveText } from '../lib/redaction.mjs';
import { fastError } from './fast-browser.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const error = (code, message) => fastError(code, message);

export async function sampleRows(page, spec, expectedURL) {
  const result = await page.evaluate(({ spec, expectedURL }) => {
    if (location.href !== expectedURL) return { error: 'STALE_OBSERVATION' };
    const skip = '[hidden],[aria-hidden="true"],[inert],[data-private],[data-sensitive],[data-account-id],[data-user-id],input,textarea,select,[contenteditable],iframe,script,style,template';
    const visible = node => node instanceof HTMLElement && !node.closest(skip) &&
      node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && node.getClientRects().length > 0;
    for (const node of document.querySelectorAll('[aria-busy="true"],[data-loading="true"],[role="progressbar"]:not([aria-valuenow])')) {
      if (visible(node)) return { error: 'EXTRACTION_LOADING' };
    }
    let rows;
    try { rows = document.querySelectorAll(spec.rows); }
    catch { return { error: 'INVALID_ROW_SELECTOR' }; }
    if (rows.length > 1000) return { error: 'EXTRACTION_LIMIT' };
    const outputs = [];
    let missingFields = 0, ambiguousFields = 0, visibleRows = 0, declaredRows = 0, chars = 0;
    for (const row of rows) {
      if (!visible(row)) continue;
      const table = row.closest('[aria-rowcount]');
      if (table) declaredRows = Math.max(declaredRows, Number(table.getAttribute('aria-rowcount')) || 0);
      if (++visibleRows > 500) return { error: 'EXTRACTION_LIMIT' };
      const record = {};
      for (const [name, field] of Object.entries(spec.fields)) {
        const selector = typeof field === 'string' ? field : field.selector;
        let matches;
        try { matches = selector === ':scope' ? [row] : [...row.querySelectorAll(selector)].filter(node => row.contains(node)); }
        catch { return { error: 'INVALID_ROW_SELECTOR' }; }
        matches = matches.filter(visible);
        if (matches.length !== 1) {
          if (matches.length) ambiguousFields++; else missingFields++;
          continue;
        }
        const node = matches[0];
        if (node.querySelector('[data-private],[data-sensitive],[data-account-id],[data-user-id],input,textarea,select,[contenteditable],iframe')) {
          missingFields++;
          continue;
        }
        const attribute = typeof field === 'object' && field.attribute;
        let value = attribute ? node.getAttribute(attribute) : node.innerText;
        if (attribute === 'href' && value) {
          try {
            if (!(node instanceof HTMLAnchorElement)) throw Error();
            const url = new URL(value, document.baseURI);
            value = url.origin === location.origin && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
          } catch { value = null; }
        }
        value = value?.trim();
        if (!value) { missingFields++; continue; }
        chars += value.length;
        if (value.length > 8192 || chars > 512 * 1024) return { error: 'EXTRACTION_LIMIT' };
        record[name] = value;
      }
      outputs.push(record);
    }
    return { outputs, visibleRows, declaredRows, missingFields, ambiguousFields };
  }, { spec, expectedURL });
  if (result.error) throw error(result.error, 'Structured extraction stopped; inspect the current page and field mapping');
  const { outputs: rows, visibleRows: count, declaredRows, missingFields, ambiguousFields } = result;
  let redactedFields = 0, duplicateKeys = 0;
  const keys = new Set();
  for (const row of rows) {
    for (const [name, text] of Object.entries(row)) {
      if (redactSensitiveText(text) !== text) { delete row[name]; redactedFields++; }
    }
    const key = row[spec.uniqueBy];
    if (key !== undefined) {
      if (keys.has(key)) duplicateKeys++;
      keys.add(key);
    }
  }
  const complete = count === spec.expectedRowsPerPage && declaredRows <= count &&
    !missingFields && !ambiguousFields && !redactedFields && !duplicateKeys;
  const sample = rows.slice(0, 2).map(row =>
    Object.fromEntries(Object.entries(row).map(([key, text]) => [key, text.length > 72 ? text.slice(0, 71) + '…' : text])));
  return { rows, summary: { count, declaredRows, missingFields, ambiguousFields, duplicateKeys, redactedFields, complete, sample } };
}

async function saveArtifact(outputDir, bytes, count, limit) {
  if (!outputDir || !bytes.length || bytes.length > limit) throw error('EXTRACTION_LIMIT', 'Artifact exceeds its task output budget');
  const file = 'rows-' + hash(bytes) + '.jsonl';
  const target = path.join(outputDir, file);
  const temporary = path.join(outputDir, '.rows-' + randomUUID() + '.tmp');
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close(); handle = null;
    try { await link(temporary, target); }
    catch (err) {
      if (err.code !== 'EEXIST' || !(await readPart(outputDir, {file, bytes: bytes.length})).equals(bytes)) throw err;
    }
    return { file, count, bytes: bytes.length };
  } finally { await handle?.close(); await unlink(temporary).catch(() => {}); }
}

async function readPart(outputDir, part) {
  const source = path.join(outputDir, part.file);
  const info = await lstat(source).catch(() => null);
  if (!info?.isFile() || info.size !== part.bytes) throw error('EXTRACTION_PART_INVALID', 'A saved page is missing or has changed');
  const data = await readFile(source);
  if (data.length !== part.bytes || part.file !== 'rows-' + hash(data) + '.jsonl') {
    throw error('EXTRACTION_PART_INVALID', 'A saved page failed its content check');
  }
  return data;
}

export function saveRows(outputDir, rows) {
  return saveArtifact(outputDir, Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join('')), rows.length, ROW_BYTES);
}

export async function finalizeRows(outputDir, { parts, spec }, check) {
  if (!outputDir || parts.reduce((bytes, part) => bytes + part.bytes, 0) > DATASET_BYTES) {
    throw error('EXTRACTION_LIMIT', 'All saved pages must fit the dataset output budget');
  }
  const buffers = [], seen = new Set(), columns = Object.keys(spec.fields);
  for (const part of parts) {
    const data = await readPart(outputDir, part);
    const rows = data.toString('utf8').split('\n');
    if (rows.pop() !== '' || rows.length !== part.count) throw error('EXTRACTION_PART_INVALID', 'Saved page count changed');
    for (const line of rows) {
      const row = JSON.parse(line);
      if (!row || Object.keys(row).length !== columns.length || columns.some(key => typeof row[key] !== 'string' || !row[key])) {
        throw error('EXTRACTION_PART_INVALID', 'Saved page fields differ from the extraction mapping');
      }
      const key = row[spec.uniqueBy];
      if (seen.has(key)) throw error('EXTRACTION_DUPLICATE_KEY', 'Pages overlap: the same unique field appeared on more than one page');
      seen.add(key);
    }
    buffers.push(data);
  }
  await check();
  return saveArtifact(outputDir, Buffer.concat(buffers), seen.size, DATASET_BYTES);
}
