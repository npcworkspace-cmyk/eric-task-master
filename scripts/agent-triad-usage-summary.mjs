import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const hosts = ['workbuddy', 'deepseek', 'codex'];
const required = ['inputTokens', 'outputTokens'];
const optional = ['cacheReadTokens', 'modelCalls'];
const metrics = [...required, ...optional];
const usage = 'node scripts/agent-triad-usage-summary.mjs --run-dir ABSOLUTE_TRIAD_RUN_DIR [--workbuddy ABSOLUTE_USAGE_JSON] [--deepseek ABSOLUTE_USAGE_JSON] [--codex ABSOLUTE_USAGE_JSON]';
const localPath = (value) => typeof value === 'string' && path.isAbsolute(value) && !/^(?:\\\\|\/\/)/u.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function jsonFile(file, maxBytes) {
  try {
    const resolved = await realpath(file);
    if (!localPath(resolved)) return { status: 'invalid', reason: 'not-local-path' };
    const info = await stat(resolved);
    if (!info.isFile() || info.size > maxBytes) return { status: 'invalid', reason: 'not-a-bounded-json-file' };
    const data = await readFile(resolved, 'utf8');
    if (Buffer.byteLength(data) > maxBytes) return { status: 'invalid', reason: 'not-a-bounded-json-file' };
    return { status: 'supplied', resolved, value: JSON.parse(data.replace(/^\uFEFF/u, '')) };
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing', reason: 'file-not-found' };
    return { status: 'invalid', reason: error instanceof SyntaxError ? 'invalid-json' : 'file-unreadable' };
  }
}

async function browserReceipt(dir, lane) {
  let read = await jsonFile(path.join(dir, `${lane}.json`), 512 * 1024);
  const final = read.status !== 'missing';
  if (!final) read = await jsonFile(path.join(dir, `${lane}.progress.json`), 16 * 1024);
  if (read.status !== 'supplied') return { status: read.status, reason: read.reason };
  const row = read.value;
  if (!isRecord(row) || row.lane !== lane || !/^[a-z0-9-]{1,40}$/u.test(row.runId || '') || !count(row.ticks) ||
      (final ? row.scope !== 'triad-host-lane' || !Array.isArray(row.receipts) || typeof row.passed !== 'boolean' : !count(row.minute))) {
    return { status: 'invalid', reason: 'unexpected-triad-receipt' };
  }
  return { status: final ? 'final' : 'in-progress', runId: row.runId, ticks: row.ticks,
    measuredLocalClicks: count(row.measuredClicks) ? row.measuredClicks : null,
    checkpointMinutes: final ? Array.isArray(row.checkpoints) ? row.checkpoints.length : null : row.minute,
    recordedCommands: final ? row.receipts.length : null,
    confirmedCommands: final ? row.receipts.filter((receipt) => receipt?.confirmed === true).length : null,
    ...(final ? { passed: row.passed, cleanup: ['confirmed', 'unconfirmed'].includes(row.cleanup?.status) ? row.cleanup.status : null } : {}) };
}

async function hostUsage(file) {
  if (!file) return { status: 'missing', reason: 'no-export-supplied' };
  const read = await jsonFile(file, 16 * 1024);
  if (read.status !== 'supplied') return read;
  const row = read.value;
  if (!isRecord(row) || !required.every((key) => Object.hasOwn(row, key) && count(row[key])) ||
      !Object.keys(row).every((key) => metrics.includes(key) && count(row[key]))) {
    return { status: 'invalid', reason: 'unexpected-usage-schema' };
  }
  return { status: 'supplied', resolved: read.resolved, ...Object.fromEntries(metrics.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]])) };
}

const sum = (items) => {
  const result = items.reduce((total, item) => total + BigInt(item), 0n);
  return result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : result.toString();
};

async function main(args) {
  const paths = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], file = args[i + 1];
    if (!['--run-dir', ...hosts.map((host) => `--${host}`)].includes(flag) || paths.has(flag) || !localPath(file)) {
      throw new Error('invalid-arguments');
    }
    paths.set(flag, file);
  }
  if (!paths.has('--run-dir')) throw new Error('invalid-arguments');
  const dir = await realpath(paths.get('--run-dir')).catch(() => null);
  if (!localPath(dir) || !await stat(dir).then((info) => info.isDirectory(), () => false)) throw new Error('invalid-run-directory');

  const lanes = await Promise.all(hosts.map(async (lane) => {
    const [browser, modelUsage] = await Promise.all([browserReceipt(dir, lane), hostUsage(paths.get(`--${lane}`))]);
    return { lane, browser, modelUsage };
  }));
  const runIds = [...new Set(lanes.map((lane) => lane.browser.runId).filter(Boolean))];
  if (runIds.length > 1) throw new Error('mixed-triad-run-receipts');

  const normalizePath = (file) => process.platform === 'win32' ? file.toLowerCase() : file;
  const suppliedFiles = lanes.filter((lane) => lane.modelUsage.status === 'supplied').map((lane) => normalizePath(lane.modelUsage.resolved));
  if (new Set(suppliedFiles).size !== suppliedFiles.length) throw new Error('duplicate-host-export-file');
  for (const { modelUsage } of lanes) delete modelUsage.resolved;

  const supplied = lanes.filter((lane) => lane.modelUsage.status === 'supplied');
  const metricCoverage = Object.fromEntries(metrics.map((key) => [key, supplied.filter((lane) => Object.hasOwn(lane.modelUsage, key)).map((lane) => lane.lane)]));
  const totals = supplied.length ? Object.fromEntries(metrics.map((key) => {
    const values = supplied.map((lane) => lane.modelUsage[key]).filter(count);
    return [key, values.length ? sum(values) : null];
  })) : null;
  const result = { runId: runIds[0] ?? null, lanes, totalsForSuppliedHostsOnly: totals,
    telemetryCoverage: { complete: supplied.length === hosts.length, suppliedHosts: supplied.map((lane) => lane.lane), metricCoverage },
    // The deterministic browser fixture invokes no model. This is not a zero-usage claim about the host.
    localBrowserRunner: { inputTokens: 0, outputTokens: 0, modelCalls: 0, includedInHostTotals: false },
    note: 'Use exports scoped to this run. Missing does not mean zero. Cache-read tokens are reported separately, not added to input or output.' };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (lanes.some(({ lane, browser, modelUsage }) => browser.status === 'invalid' || modelUsage.status === 'invalid' ||
      paths.has(`--${lane}`) && modelUsage.status === 'missing')) process.exitCode = 1;
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  process.stdout.write(`${usage}\nEach host file must contain only {inputTokens, outputTokens, cacheReadTokens?, modelCalls?}: non-negative integer counts for this same run. No host app or log directory is queried.\n`);
} else {
  try { await main(args); }
  catch (error) {
    const known = ['invalid-arguments', 'invalid-run-directory', 'mixed-triad-run-receipts', 'duplicate-host-export-file'];
    process.stderr.write(`${JSON.stringify({ error: known.includes(error.message) ? error.message : 'usage-summary-failed', usage })}\n`);
    process.exitCode = 1;
  }
}
