import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { API_VERSION, VERSION } from '../contracts.mjs';
import { findNativeChrome } from '../runtime/native-chrome.mjs';
import { runtimeDigest, runtimeLocation } from './runtime-identity.mjs';
import { chooseDefaultState } from './state-directory.mjs';

// Read the local installation only. Importing Playwright can load an ancestor's
// dependencies and is not needed until the user explicitly asks for smoke.
export async function checkPlaywright() {
  const json = async name => JSON.parse(await readFile(new URL('../../' + name, import.meta.url), 'utf8'));
  const [lock, installed, core] = await Promise.all([
    json('package-lock.json'), json('node_modules/playwright/package.json'), json('node_modules/playwright-core/package.json')
  ].map(read => read.catch(() => null)));
  const expected = lock?.packages?.['node_modules/playwright']?.version ?? null;
  const version = installed?.version ?? null;
  const ok = lock?.version === VERSION && installed?.name === 'playwright' && typeof version === 'string' &&
    version === expected && core?.name === 'playwright-core' && typeof core.version === 'string' &&
    core.version === lock.packages['node_modules/playwright-core']?.version;
  return { ok, version, expected };
}

async function checkManager(options, { settings, health }) {
  let config;
  try {
    config = await settings(options);
    // Select from local records only. Do not follow paths supplied by a listener.
    if (config.discoverDefault) {
      const { stateDir, identityDir } = await chooseDefaultState({ environment: config.environment });
      Object.assign(config, { stateDir, identityDir, discoverDefault: false });
    }
    const scope = config.shared ? 'shared' : 'project';
    const current = await health(config);
    // Legacy health replies without both identities do not get an ownership
    // challenge. Never infer a matching deployment from such a reply.
    if (current.ok !== true || typeof current.stateId !== 'string' || !current.stateId ||
        typeof current.stateDirectoryId !== 'string' || !current.stateDirectoryId || current.scope !== scope ||
        !Number.isSafeInteger(current.pid) || current.pid < 1) {
      return { ok: false, state: 'unverified', reason: 'MANAGER_OWNER_UNVERIFIED' };
    }
    const apiCompatible = current.apiVersion === API_VERSION;
    const versionMatches = current.version === VERSION;
    const runtimeMatches = current.runtimeLocation === runtimeLocation && current.runtimeHash === await runtimeDigest();
    return {
      ok: current.state === 'ready' && apiCompatible && versionMatches && runtimeMatches,
      state: current.state, scope, port: config.port, pid: current.pid, version: current.version,
      apiVersion: current.apiVersion, apiCompatible, versionMatches, runtimeMatches
    };
  } catch (error) {
    if (config && error.code === 'MANAGER_UNREACHABLE' && (!config.port || error.cause?.code === 'ECONNREFUSED')) {
      return { ok: true, state: 'absent', scope: config.shared ? 'shared' : 'project', port: config.port || null };
    }
    // Never echo arbitrary listener-supplied messages, paths or instructions.
    return { ok: false, state: 'unverified', reason: error.statusCode ? 'INVALID_MANAGER_RESPONSE' : error.code || 'CHECK_FAILED' };
  }
}

export async function doctor(options, client) {
  if (options['state-dir'] !== undefined && (typeof options['state-dir'] !== 'string' || !path.isAbsolute(options['state-dir']))) {
    throw Object.assign(new Error('Use an absolute --state-dir'), { code: 'INVALID_ARGUMENT' });
  }
  const webSocket = typeof WebSocket === 'function';
  const node = { ok: Number(process.versions.node.split('.')[0]) >= 22 && webSocket, version: process.versions.node, webSocket };
  const [executable, playwright, manager] = await Promise.all([
    findNativeChrome().then(async file => (await stat(file)).isFile() ? file : null).catch(() => null),
    checkPlaywright(), checkManager(options, client)
  ]);
  const chrome = { ok: Boolean(executable), executable };
  const ok = node.ok && chrome.ok && playwright.ok && manager.ok;
  let nextAction = 'No action needed.';
  if (!manager.ok) nextAction = manager.state === 'unverified'
    ? 'Check the selected launcher, OS user, state directory and port. Preserve existing data; do not reinstall.'
    : 'Verify the running Manager and use its matching launcher and Skill. Only the Owner may upgrade an idle runtime.';
  else if (!node.ok) nextAction = 'Use Node.js 22+ with built-in WebSocket enabled.';
  else if (!playwright.ok) nextAction = 'Verify dependencies with node scripts/bootstrap.mjs in a fresh source checkout, never in a live runtime.';
  else if (!chrome.ok) nextAction = 'Install stable Google Chrome for this desktop user.';
  else if (manager.state === 'absent') nextAction = 'No running Manager detected. Normal tasks start it automatically.';
  return { ok, version: VERSION, node, chrome, playwright, manager, nextAction };
}
