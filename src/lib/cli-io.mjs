import path from 'node:path';
import { readFile } from 'node:fs/promises';

export function cliError(code, message, nextAction = null) {
  return Object.assign(new Error(message), { code, nextAction });
}

export function emit(value, json = false) {
  const text = !json && typeof value === 'string' ? value : JSON.stringify(value, null, json ? 0 : 2);
  process.stdout.write(text + '\n');
}

export function parseArgs(argv, positionals) {
  const options = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positionals.push(arg); continue; }
    const eq = arg.indexOf('=');
    const key = arg.slice(2, eq > 2 ? eq : undefined);
    if (Object.hasOwn(options, key) && ['profile','input','port','state-dir','host'].includes(key))
      throw cliError('DUPLICATE_OPTION', 'Supply --' + key + ' only once');
    const next = argv[i + 1];
    const consume = next !== undefined && !next.startsWith('--') &&
      (key !== 'json' || next === 'true' || next === 'false');
    options[key] = eq > 2 ? arg.slice(eq + 1) : consume ? argv[++i] : true;
  }
  return options;
}

const COMMON_OPTIONS = Object.freeze(['help', 'host', 'json', 'port', 'state-dir']);

export function assertAllowedOptions(options, allowed = []) {
  const accepted = new Set([...COMMON_OPTIONS, ...allowed]);
  const unknown = Object.keys(options).filter((key) => !accepted.has(key));
  if (unknown.length) {
    throw cliError(
      'UNKNOWN_OPTION',
      `Unknown option${unknown.length === 1 ? '' : 's'}: ${unknown.map((key) => `--${key}`).join(', ')}`
    );
  }
}

export function parseIntegerOption(value, {
  name,
  minimum = 0,
  maximum = Number.MAX_SAFE_INTEGER,
  defaultValue
} = {}) {
  const missing = value === undefined || value === null;
  if (missing && defaultValue !== undefined) return defaultValue;
  const isNumber = typeof value === 'number';
  const text = typeof value === 'string' ? value.trim() : null;
  const supplied = isNumber || (text !== null && text.length > 0);
  const parsed = isNumber ? value : Number(text);
  if (!supplied || !Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw cliError(
      'INVALID_NUMERIC_OPTION',
      `${name || 'numeric option'} must be a safe integer from ${minimum} to ${maximum}`
    );
  }
  return parsed;
}

export function parseOutputBudgetOptions(options = {}) {
  const budget = {};
  for (const [key, field, maximum] of [
    ['max-bytes', 'maxBytes', 64 * 1024 ** 3], ['max-files', 'maxFiles', 1_000_000], ['max-entries', 'maxEntries', 2_000_000]
  ]) {
    if (options[key] !== undefined)
      budget[field] = parseIntegerOption(options[key], { name: '--' + key, minimum: 1, maximum });
  }
  if (budget.maxFiles !== undefined) {
    budget.maxEntries ??= Math.max(20_000, budget.maxFiles * 2);
    if (budget.maxEntries < budget.maxFiles)
      throw cliError('INVALID_OUTPUT_BUDGET', '--max-entries must be greater than or equal to --max-files');
  }
  if (Object.keys(budget).length) return budget;
}

export async function parseJsonInput(value, field = 'input') {
  if (value === undefined) return {};
  let source = String(value);
  if (source === '-') {
    if (process.stdin.isTTY) throw cliError('STDIN_INPUT_REQUIRED', 'Pipe one JSON value to standard input');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) throw cliError('INPUT_TOO_LARGE', 'Standard input exceeds 8 MiB');
      chunks.push(chunk);
    }
    source = Buffer.concat(chunks).toString('utf8');
  } else if (source.startsWith('@')) source = await readFile(path.resolve(source.slice(1)), 'utf8');
  try {
    const parsed = JSON.parse(source.replace(/^\uFEFF/u, ''));
    if (parsed === undefined) throw new Error();
    return parsed;
  } catch {
    throw cliError('INVALID_JSON', `${field} is not valid JSON`);
  }
}
