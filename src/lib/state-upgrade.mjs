import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ManagerLock } from './manager-lock.mjs';
import { readManagerConfig } from './manager-state.mjs';
import { probeChromeProfileUsage } from './process-tree.mjs';
import { assertStateOutsideApplication, readDefaultStateLocation, rememberDefaultStateLocation } from './state-directory.mjs';

const PROFILE_ID = /^profile_[a-f0-9]{32}$/u;
const BROWSER_STATE_FILES = ['Local State', 'Default/Preferences', 'Default/Secure Preferences',
  'Default/Network/Cookies', 'Default/Cookies', 'Default/Login Data'];

function upgradeError(message) {
  return Object.assign(new Error(message), { code: 'MANAGER_STATE_UPGRADE_REQUIRED',
    nextAction: 'Keep the original data. The Owner must run manager start --upgrade with the same --state-dir, if any, from the host that can read the complete selected legacy view; do not recreate Profiles.' });
}

async function profilesAt(stateDir) {
  try {
    const value = JSON.parse(await readFile(path.join(stateDir, 'profiles.json'), 'utf8'));
    const deleting = new Set((value.deletions || []).map((record) => record.profileId));
    return (value.profiles || []).filter((profile) => PROFILE_ID.test(profile?.id || '') &&
      profile.kind !== 'ephemeral' && !deleting.has(profile.id));
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function exists(file) {
  try { await lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Check only records being rebased, once at Manager creation. Normal commands
// against an already-running Manager never scan or copy browser state.
export async function assertRetainedProfileView(stateDir, aliases) {
  if (!aliases.length) return;
  for (const profile of await profilesAt(stateDir)) {
    const oldRoot = aliases.find((alias) => typeof profile.userDataDir === 'string' &&
      path.resolve(profile.userDataDir) === path.resolve(alias, 'profiles', profile.id));
    if (!oldRoot) continue;
    const target = path.join(stateDir, 'profiles', profile.id);
    const source = path.join(oldRoot, 'profiles', profile.id);
    if (!await exists(target) && await exists(source)) throw upgradeError('The selected physical store omits a retained Profile directory');
    for (const relative of BROWSER_STATE_FILES) {
      if (!await exists(path.join(target, relative)) && await exists(path.join(source, relative))) {
        throw upgradeError('The selected physical store omits retained browser state from its legacy view');
      }
    }
  }
}

function excluded(relative) {
  return relative === '.manager.lock' || relative.startsWith('.manager.lock.');
}

function chromeCacheDirectories(profiles, roots) {
  const directories = new Set();
  for (const profile of profiles) {
    // v3 local Profiles have no kind or bitProfileId. Keep everything when
    // the registry cannot positively identify an idle, persistent local root.
    if (profile.state !== 'idle' || profile.bitProfileId !== undefined ||
        (profile.kind !== undefined && profile.kind !== 'persistent') ||
        typeof profile.id !== 'string' || typeof profile.userDataDir !== 'string' ||
        !roots.some(root => path.join(root, 'profiles', profile.id) === profile.userDataDir)) continue;
    for (const name of ['Cache', 'Code Cache', 'GPUCache']) {
      directories.add(`profiles/${profile.id}/Default/${name}`);
    }
  }
  return directories;
}

function migrationProgress() {
  const counts = { copiedFiles: 0, copiedBytes: 0, verifiedFiles: 0, verifiedBytes: 0, skippedCacheDirs: 0 };
  const start = performance.now();
  const report = () => process.stderr.write(JSON.stringify({
    stage: 'migration', ...counts, elapsedMs: Math.round(performance.now() - start)
  }) + '\n');
  if (process.env.ETM_DEPLOY_PROGRESS !== '1') return { counts, report: () => {} };
  report();
  return { counts, report, timer: setInterval(report, 2_000).unref() };
}

async function checkedEntry(file) {
  const entry = await lstat(file);
  if (entry.isSymbolicLink()) throw upgradeError('Legacy state contains a link; automatic copying stopped safely');
  return entry;
}

// The former recursive fs.cp rejected a destination inside its source. Keep
// that guard for the per-file copier, including redirected Windows ancestors.
async function assertSeparateDestination(target, roots) {
  let parent = path.dirname(target);
  while (!await exists(parent)) {
    if (path.dirname(parent) === parent) throw upgradeError('Migration destination is unavailable');
    parent = path.dirname(parent);
  }
  const physical = await realpath(parent);
  for (const root of roots) {
    const relative = path.relative(await realpath(root), physical);
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      throw upgradeError('Migration destination must be outside the retained state');
    }
  }
}

// Copy first, then independently hash both trees. Only the source passes
// exclude disposable caches; an unexpected file in staging must not be hidden.
async function stateTree(root, { copyTo, skipDirs, counts }) {
  const digest = copyTo ? null : createHash('sha256');
  let files = 0;
  let bytes = 0;
  const processFile = async relative => {
    const file = path.join(root, relative);
    const entry = await checkedEntry(file);
    if (!entry.isFile()) throw upgradeError('Legacy state contains an unsupported file type');
    if (copyTo) {
      await cp(file, path.join(copyTo, relative), { force: false, errorOnExist: true, preserveTimestamps: true });
      counts.copiedFiles++;
      counts.copiedBytes += entry.size;
      return;
    }
    const content = createHash('sha256');
    for await (const chunk of createReadStream(file)) {
      content.update(chunk);
      bytes += chunk.length;
      if (counts) counts.verifiedBytes += chunk.length;
    }
    if (counts) counts.verifiedFiles++;
    return content.digest('hex');
  };
  const visit = async (prefix) => {
    if (copyTo) await mkdir(path.join(copyTo, prefix), { mode: 0o700 });
    const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    const leaves = entries.filter(entry => !entry.isDirectory())
      .map(entry => prefix + entry.name).filter(name => !excluded(name));
    // Bound work across the whole traversal. Drain even a failed batch before
    // releasing the lifetime lock, and fold hashes in stable filename order.
    for (let i = 0; i < leaves.length; i += 4) {
      const batch = leaves.slice(i, i + 4);
      const results = await Promise.allSettled(batch.map(processFile));
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') throw result.reason;
        if (digest) digest.update(batch[index]).update('\0').update(result.value).update('\0');
        files++;
      }
    }
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (!entry.isDirectory() || excluded(relative)) continue;
      if (!(await checkedEntry(path.join(root, relative))).isDirectory()) {
        throw upgradeError('Legacy state directory changed during migration');
      }
      if (skipDirs?.has(relative)) {
        if (copyTo) counts.skippedCacheDirs++;
        continue;
      }
      await visit(relative + '/');
    }
  };
  await visit('');
  if (digest) return { files, bytes, sha256: digest.digest('hex') };
}

// This is an explicit Owner-upgrade operation, not an Agent startup path.
// Materialize the one verified Windows view; never merge two configurations.
export async function consolidateLegacySharedState(config, { profileUsageProbe = probeChromeProfileUsage } = {}) {
  const { environment } = config;
  if (environment?.platform !== 'win32' || (!config.shared && !config.projectEnvironment)) return;
  const relative = path.relative(environment.appDataRoot, config.stateDir);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return;
  const selected = path.resolve(config.stateDir);
  const target = config.shared ? path.resolve(environment.sharedRoot) : path.join(
    path.dirname(environment.locatorFile), 'project-state', path.basename(config.projectEnvironment.locatorFile, '.json'));
  const locationEnvironment = config.shared ? environment : config.projectEnvironment;
  const locationPort = config.port || 1;
  if (selected.toLowerCase() === target.toLowerCase()) return;
  if (!await exists(path.join(selected, 'config.json'))) return;
  await assertStateOutsideApplication(target);
  if (await exists(target)) throw upgradeError('The shared destination already exists; it will not be overwritten or merged');
  const source = path.resolve(config.identityDir || selected);
  await assertSeparateDestination(target, [source, selected]);
  await checkedEntry(path.join(source, 'config.json'));
  await checkedEntry(path.join(selected, 'config.json'));
  const current = await readManagerConfig(path.join(selected, 'config.json'));
  const view = await readManagerConfig(path.join(source, 'config.json'));
  if (current.stateInstanceId !== view.stateInstanceId || current.managerToken !== view.managerToken ||
      await realpath(path.join(selected, 'config.json')) !== await realpath(path.join(source, 'config.json'))) {
    throw upgradeError('This Agent host does not expose the selected complete legacy state view');
  }
  const lock = new ManagerLock(path.join(selected, '.manager.lock'));
  await lock.acquire();
  const staging = path.join(path.dirname(target), '.state-upgrade-' + randomUUID());
  let progress;
  try {
    if (await exists(path.join(source, 'profiles.json'))) await checkedEntry(path.join(source, 'profiles.json'));
    const profiles = await profilesAt(source);
    for (const profile of profiles) {
      const roots = [...new Set([source, selected])];
      const usage = await Promise.all(roots.map(root => profileUsageProbe(path.join(root, 'profiles', profile.id))));
      if (profile.lease || ['opening', 'open', 'closing'].includes(profile.state) || usage.some(s => s !== 'inactive')) {
        throw upgradeError('A retained Profile is occupied or its inactivity could not be proven');
      }
    }
    // Pin the selected store before copying so another host cannot initialize
    // a blank default while the legacy store's lifetime lock is held.
    const prior = await readDefaultStateLocation(locationEnvironment);
    const launcher = prior && path.relative(prior.stateDir, selected) === '' &&
      path.relative(prior.identityDir, source) === '' ? prior.launcher : undefined;
    await rememberDefaultStateLocation({ stateDir: selected, identityDir: source, port: locationPort, launcher }, locationEnvironment);
    await mkdir(path.dirname(staging), { recursive: true, mode: 0o700 });
    const skipDirs = chromeCacheDirectories(profiles, [source, selected]);
    progress = migrationProgress();
    await stateTree(source, { copyTo: staging, skipDirs, counts: progress.counts });
    progress.report();
    const before = await stateTree(source, { skipDirs });
    const after = await stateTree(staging, { counts: progress.counts });
    if (JSON.stringify(before) !== JSON.stringify(after)) throw upgradeError('The copied state did not match the complete source view');
    const copied = await readManagerConfig(path.join(staging, 'config.json'));
    if (copied.managerToken !== current.managerToken || copied.stateInstanceId !== current.stateInstanceId) {
      throw upgradeError('Legacy configuration changed during the copy');
    }
    const aliases = [...new Set([source, selected, ...(Array.isArray(copied.stateDirAliases) ? copied.stateDirAliases : [])])];
    if (aliases.length > 16 || aliases.some((alias) => typeof alias !== 'string' || !path.isAbsolute(alias))) {
      throw upgradeError('Legacy state aliases could not be preserved safely');
    }
    await writeFile(path.join(staging, 'config.json'), JSON.stringify({ ...copied, stateDirAliases: aliases }, null, 2) + '\n', { mode: 0o600 });
    await rename(staging, target);
    await rememberDefaultStateLocation({ stateDir: target, identityDir: source, port: locationPort }, locationEnvironment);
    config.stateDir = target;
    config.identityDir = source;
    config.stateDirAliases = [source];
    progress.report();
  } catch (error) {
    error.details = { ...(error.details || {}), retainedSource: source, stagingDirectory: staging, destination: target };
    throw error;
  } finally {
    clearInterval(progress?.timer);
    await lock.release();
  }
}
