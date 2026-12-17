import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeTestTree } from './test-fs.mjs';
import { createManager } from '../src/manager.mjs';
import { managerStateId } from '../src/lib/manager-state.mjs';
import { projectStateEnvironment, readDefaultStateLocation, rememberDefaultStateLocation, stateEnvironment } from '../src/lib/state-directory.mjs';
import { assertRetainedProfileView, consolidateLegacySharedState } from '../src/lib/state-upgrade.mjs';

const id = 'profile_' + 'a'.repeat(32);
const secret = { version: 3, managerToken: 'local-owner-test-token-'.repeat(3), stateInstanceId: 'retained-owner-instance-0001' };

function captureProgress(t, value, onLine = () => {}) {
  const previous = process.env.ETM_DEPLOY_PROGRESS;
  process.env.ETM_DEPLOY_PROGRESS = value;
  t.after(() => {
    if (previous === undefined) delete process.env.ETM_DEPLOY_PROGRESS;
    else process.env.ETM_DEPLOY_PROGRESS = previous;
  });
  const lines = [];
  t.mock.method(process.stderr, 'write', text => {
    assert.equal(text.at(-1), '\n');
    const event = JSON.parse(text);
    lines.push(event);
    onLine(event);
    return true;
  });
  return lines;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-state-upgrade-'));
  const managers = [];
  t.after(async () => { for (const manager of managers) await manager.stop(); await removeTestTree(root); });
  const environment = stateEnvironment({ platform: 'win32', home: path.join(root, 'home'),
    env: { LOCALAPPDATA: path.join(root, 'local') } });
  const selected = path.join(root, 'local', 'selected-physical');
  const source = environment.legacyRoot;
  await mkdir(selected, { recursive: true });
  await symlink(selected, source, 'junction');
  await writeFile(path.join(selected, 'config.json'), JSON.stringify(secret));
  await mkdir(path.join(selected, 'profiles', id, 'Default', 'Network'), { recursive: true });
  await writeFile(path.join(selected, 'profiles', id, 'Local State'), 'synthetic-local-state');
  await writeFile(path.join(selected, 'profiles', id, 'Default', 'Network', 'Cookies'), 'synthetic-login-canary');
  await writeFile(path.join(selected, 'profiles.json'), JSON.stringify({ version: 1, defaultProfileId: id,
    profiles: [{ id, name: 'Retained owner Profile', state: 'idle', lease: null,
      userDataDir: path.join(source, 'profiles', id) }], deletions: [] }));
  return { root, selected, source, environment, managers, config: { shared: true, environment,
    stateDir: selected, identityDir: source, port: 49147 } };
}

test('one migration inventory includes all physical and logical Profile directories', async t => {
  const item = await fixture(t);
  const ids = [id,'profile_' + 'b'.repeat(32)];
  await writeFile(path.join(item.selected,'profiles.json'),JSON.stringify({profiles:ids.map(id=>({id,state:'idle'}))}));
  let scans = 0;
  await assert.rejects(consolidateLegacySharedState(item.config, { inventory: async dirs => {
    scans++;
    assert.deepEqual(new Set(dirs),new Set(ids.flatMap(id => [item.source,item.selected].map(root => path.join(root,'profiles',id)))));
    return 'unknown';
  }}), /occupied/);
  assert.equal(scans,1);
  await assert.rejects(lstat(item.environment.sharedRoot), {code:'ENOENT'});
});

test('an occupied physical Profile blocks a copy even when Chrome is absent from the logical path', async t => {
  const item = await fixture(t);
  const physical = path.join(item.selected, 'profiles', id);
  for (const state of ['active', 'unknown']) {
    await assert.rejects(consolidateLegacySharedState(item.config, {
      inventory: async dirs => dirs.includes(physical) ? state : 'inactive'
    }), /occupied/);
  }
  await assert.rejects(lstat(item.environment.sharedRoot), { code: 'ENOENT' });
});

test('explicit Windows Owner upgrade materializes and verifies data without replacing identities or deleting its source', async (t) => {
  const item = await fixture(t);
  await consolidateLegacySharedState(item.config, { inventory: async () => 'inactive' });
  assert.equal(item.config.stateDir, item.environment.sharedRoot);
  assert.equal(item.config.identityDir, item.source);
  const target = item.config.stateDir;
  const original = await readFile(path.join(item.selected, 'config.json'), 'utf8');
  assert.deepEqual(JSON.parse(original), secret);
  const copied = JSON.parse(await readFile(path.join(target, 'config.json'), 'utf8'));
  assert.equal(copied.managerToken, secret.managerToken);
  assert.equal(copied.stateInstanceId, secret.stateInstanceId);
  assert.equal(await readFile(path.join(target, 'profiles', id, 'Default', 'Network', 'Cookies'), 'utf8'), 'synthetic-login-canary');
  const location = await readDefaultStateLocation(item.environment);
  assert.equal(location.stateDir, target);
  const manager = await createManager({ dataDir: target, identityDir: item.source, scope: 'shared', port: 0 });
  item.managers.push(manager);
  await manager.start();
  assert.equal(manager.stateLocation.stateId, managerStateId(secret.stateInstanceId, item.source));
  const profile = (await manager.profileStore.list())[0];
  assert.deepEqual([profile.id, profile.name, (await manager.profileStore.getDefault()).id], [id, 'Retained owner Profile', id]);
  // Admission resolves macOS /var aliases and Windows inherited 8.3 paths.
  assert.equal(profile.userDataDir, path.join(await realpath(target), 'profiles', id));
});

test('isolated AppData project upgrades retain their requested key without changing the shared selection', async (t) => {
  const item = await fixture(t);
  const events = captureProgress(t, '0');
  item.config.shared = false;
  item.config.projectEnvironment = projectStateEnvironment(item.source, item.environment);
  item.config.port = 0;
  await consolidateLegacySharedState(item.config, { inventory: async () => 'inactive' });
  const location = await readDefaultStateLocation(item.config.projectEnvironment);
  assert.equal(location.stateDir, item.config.stateDir);
  assert.equal(location.identityDir, item.source);
  assert.equal(await readDefaultStateLocation(item.environment), null);
  assert.notEqual(location.stateDir, item.environment.sharedRoot);
  assert.deepEqual(events, []);
});

test('upgrade skips only exact cache directories of registered idle Chrome Profiles and reports numeric progress', async t => {
  const item = await fixture(t);
  const events = captureProgress(t, '1');
  const registry = JSON.parse(await readFile(path.join(item.selected, 'profiles.json'), 'utf8'));
  const profile = `profiles/${id}`;
  const omitted = ['Cache', 'Code Cache', 'GPUCache'].map(name => `${profile}/Default/${name}`);
  const kept = [
    'tasks/example/output/Cache/record', 'tasks/example/output/Default/Code Cache/record',
    'site-skills/GPUCache/record', 'profiles/not-registered/Default/Cache/record',
    `${profile}/Cache/record`, `${profile}/Profile 1/Cache/record`,
    ...['Login Data', 'Preferences', 'Secure Preferences', 'Cookies', 'Local Storage/Cache/record',
      'IndexedDB/record', 'Service Worker/CacheStorage/record', 'Session Storage/record', 'Extensions/record',
      'Network/Cache/record', 'GPUCache.backup/record'].map(name => `${profile}/Default/${name}`)
  ];
  const otherProfiles = [null, { bitProfileId: 'synthetic' }, { kind: 'ephemeral' }, { kind: 'unknown' },
    { userDataDir: item.root }, { state: 'deleting' }, { state: 'error' }, { kind: 'persistent' }];
  for (const [i, extra] of otherProfiles.entries()) {
    const other = 'profile_' + String(i).repeat(32);
    const directory = `profiles/${other}/Default`;
    if (extra) registry.profiles.push({ id: other, name: `Other ${i}`, state: 'idle',
      userDataDir: path.join(item.selected, 'profiles', other), ...extra });
    if (extra?.state === 'deleting') registry.deletions.push({ profileId: other });
    if (extra?.kind === 'persistent') {
      kept.push(directory + '/Cache'); // A regular file, not a cache directory.
      omitted.push(directory + '/Code Cache');
    } else kept.push(directory + '/Cache/record');
  }
  await writeFile(path.join(item.selected, 'profiles.json'), JSON.stringify(registry));
  const files = [...kept, ...omitted.map(name => name + '/nested/record')];
  for (const name of files) {
    const file = path.join(item.selected, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, name);
  }
  await consolidateLegacySharedState(item.config, { inventory: async () => 'inactive' });
  const target = item.config.stateDir;
  for (const name of files) assert.equal(await readFile(path.join(item.selected, name), 'utf8'), name);
  for (const name of kept) assert.equal(await readFile(path.join(target, name), 'utf8'), name);
  for (const name of omitted) await assert.rejects(lstat(path.join(target, name)), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(path.join(target, 'profiles.json'), 'utf8')), registry);
  const last = events.at(-1);
  assert.ok(events.length >= 3 && events.length <= 3 + Math.ceil(last.elapsedMs / 2_000));
  for (const { stage, ...numbers } of events) {
    assert.equal(stage, 'migration');
    assert.deepEqual(Object.keys(numbers).sort(), ['copiedBytes', 'copiedFiles', 'elapsedMs', 'skippedCacheDirs',
      'verifiedBytes', 'verifiedFiles']);
    assert.ok(Object.values(numbers).every(value => Number.isSafeInteger(value) && value >= 0));
  }
  assert.equal(last.skippedCacheDirs, omitted.length);
  assert.equal(last.copiedFiles, kept.length + 4);
  assert.equal(last.copiedFiles, last.verifiedFiles);
  assert.equal(last.copiedBytes, last.verifiedBytes);
  assert.ok(last.copiedBytes > 0);
});

test('a junction at an allowed cache path or a retained path blocks the switch without following it', async t => {
  for (const relative of [`profiles/${id}/Default/Cache`, 'tasks']) {
    const item = await fixture(t);
    const outside = path.join(item.root, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'private'), 'untouched');
    await symlink(outside, path.join(item.selected, relative), 'junction');
    const launcher = path.join(item.root, 'original', 'taskmaster.cmd');
    await rememberDefaultStateLocation({ ...item.config, launcher }, item.environment);
    await assert.rejects(consolidateLegacySharedState(item.config, { inventory: async () => 'inactive' }), error => {
      assert.equal(error.code, 'MANAGER_STATE_UPGRADE_REQUIRED');
      assert.match(error.message, /link/);
      return true;
    });
    assert.equal(await readFile(path.join(outside, 'private'), 'utf8'), 'untouched');
    assert.equal((await readDefaultStateLocation(item.environment)).launcher, launcher);
    assert.equal((await readDefaultStateLocation(item.environment)).stateDir, item.selected);
    await assert.rejects(lstat(item.environment.sharedRoot), { code: 'ENOENT' });
  }
});

test('same-size source changes after copying still fail SHA-256 verification before switching', async t => {
  const item = await fixture(t);
  const file = path.join(item.selected, 'task-output');
  await writeFile(file, 'original');
  let changed = false;
  captureProgress(t, '1', event => {
    if (!changed && event.copiedFiles === 5) {
      changed = true;
      writeFileSync(file, 'modified');
    }
  });
  await assert.rejects(consolidateLegacySharedState(item.config, { inventory: async () => 'inactive' }),
    { code: 'MANAGER_STATE_UPGRADE_REQUIRED', message: /did not match/ });
  assert.ok(changed);
  assert.equal(await readFile(file, 'utf8'), 'modified');
  assert.equal((await readDefaultStateLocation(item.environment)).stateDir, item.selected);
  await assert.rejects(lstat(item.environment.sharedRoot), { code: 'ENOENT' });
});

test('a redirected migration destination cannot stage inside the retained source', async t => {
  const item = await fixture(t);
  const parent = path.dirname(item.environment.sharedRoot);
  await mkdir(path.dirname(parent), { recursive: true });
  await symlink(item.selected, parent, 'junction');
  await assert.rejects(consolidateLegacySharedState(item.config, { inventory: async () => 'inactive' }),
    { code: 'MANAGER_STATE_UPGRADE_REQUIRED', message: /outside the retained state/ });
  assert.equal(await readDefaultStateLocation(item.environment), null);
  await assert.rejects(lstat(item.environment.sharedRoot), { code: 'ENOENT' });
});

test('upgrade never overwrites an existing shared destination or copies occupied Profiles', async (t) => {
  const item = await fixture(t);
  await mkdir(item.environment.sharedRoot, { recursive: true });
  await writeFile(path.join(item.environment.sharedRoot, 'preserve'), 'unrelated-state');
  await assert.rejects(consolidateLegacySharedState(item.config), { code: 'MANAGER_STATE_UPGRADE_REQUIRED' });
  assert.equal(await readFile(path.join(item.environment.sharedRoot, 'preserve'), 'utf8'), 'unrelated-state');
  const other = await fixture(t);
  await assert.rejects(consolidateLegacySharedState(other.config, { inventory: async () => 'active' }),
    { code: 'MANAGER_STATE_UPGRADE_REQUIRED' });
  assert.equal(await readDefaultStateLocation(other.environment), null);
});

test('identical copied credentials are not authority to copy another directory as the selected legacy view', async (t) => {
  const item = await fixture(t);
  const other = path.join(item.root, 'other-view');
  await mkdir(other);
  await writeFile(path.join(other, 'config.json'), JSON.stringify(secret));
  item.config.identityDir = other;
  await assert.rejects(consolidateLegacySharedState(item.config), { code: 'MANAGER_STATE_UPGRADE_REQUIRED' });
  assert.equal(await readDefaultStateLocation(item.environment), null);
});

test('normal state admission refuses rebasing a missing directory or a missing browser file into an empty Profile', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-incomplete-view-'));
  t.after(() => removeTestTree(root));
  const selected = path.join(root, 'selected');
  const alias = path.join(root, 'legacy-view');
  await mkdir(selected);
  await mkdir(path.join(alias, 'profiles', id), { recursive: true });
  await writeFile(path.join(alias, 'profiles', id, 'Local State'), 'retained-login-state');
  const metadata = { version: 1, profiles: [{ id, name: 'Legacy', userDataDir: path.join(alias, 'profiles', id) }] };
  await writeFile(path.join(selected, 'profiles.json'), JSON.stringify(metadata));
  await assert.rejects(assertRetainedProfileView(selected, [alias]), { code: 'MANAGER_STATE_UPGRADE_REQUIRED' });
  await mkdir(path.join(selected, 'profiles', id), { recursive: true });
  await assert.rejects(assertRetainedProfileView(selected, [alias]), { code: 'MANAGER_STATE_UPGRADE_REQUIRED' });
  await assert.rejects(createManager({ dataDir: selected, stateDirAliases: [alias], port: 0 }),
    { code: 'MANAGER_STATE_UPGRADE_REQUIRED' });
  assert.deepEqual(JSON.parse(await readFile(path.join(selected, 'profiles.json'), 'utf8')), metadata);
});

test('ordinary non-Windows or non-AppData state does not invoke the legacy copy path', async (t) => {
  const item = await fixture(t);
  item.config.environment = { ...item.environment, platform: 'linux' };
  await consolidateLegacySharedState(item.config, { inventory: () => { throw new Error('unexpected scan'); } });
  assert.equal(item.config.stateDir, item.selected);
  assert.equal(await readDefaultStateLocation(item.environment), null);
});
