import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { VERSION } from '../src/contracts.mjs';
import { isProcessAlive } from '../src/lib/process-tree.mjs';
import { removeTestTree } from './test-fs.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('only explicit upgrades switch same-version source checkouts or refresh changed files', { timeout: 90_000 }, async t => {
  // Both trees resolve the checkout's locked dependencies, not a second install.
  const artifacts = join(root, 'artifacts');
  await mkdir(artifacts, { recursive: true });
  const fixture = await mkdtemp(join(artifacts, 'source-runtime-'));
  const other = join(fixture, 'another checkout');
  const state = join(fixture, 'project');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ERIC_TASK_MASTER_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
  const call = async (dir, ...args) => {
    const { stdout } = await run(process.execPath, [join(dir, 'src', 'cli.mjs'), ...args, '--state-dir', state, '--json'],
      { env, windowsHide: true, timeout: 35_000 });
    const reply = JSON.parse(stdout);
    assert.equal(reply.ok, true);
    return reply;
  };
  const start = async (dir, ...flags) => {
    const { manager } = await call(dir, 'manager', 'start', ...flags);
    assert.equal(manager.version, VERSION);
    assert.equal(manager.scope, 'project');
    assert.equal(await realpath(manager.stateDirEffective), await realpath(state));
    assert.ok(isProcessAlive(manager.pid));
    return manager;
  };
  t.after(async () => {
    assert.equal((await call(root, 'manager', 'stop', '--if-idle')).state, 'stopped');
    await removeTestTree(fixture);
  });
  for (const name of ['src', 'dashboard', 'package.json', 'package-lock.json', 'bin']) {
    await cp(join(root, name), join(other, name), { recursive: true });
  }
  const original = await start(root);
  assert.match(original.runtimeLocation, /^[a-f0-9]{64}$/);
  assert.match(original.runtimeHash, /^[a-f0-9]{64}$/);
  const { profile } = await call(root, 'profiles', 'create', 'Keep this profile');
  const checkProfile = async () => {
    const { profiles } = await call(other, 'profiles', 'list');
    assert.deepEqual(profiles.map(p => [p.id, p.name, p.isDefault, p.state]), [[profile.id, profile.name, true, 'idle']]);
  };

  assert.equal((await start(other)).pid, original.pid);
  const moved = await start(other, '--upgrade');
  assert.notEqual(moved.pid, original.pid);
  assert.equal(isProcessAlive(original.pid), false);
  assert.notEqual(moved.runtimeLocation, original.runtimeLocation);
  assert.equal(moved.runtimeHash, original.runtimeHash);
  assert.equal(moved.stateDirectoryId, original.stateDirectoryId);
  await checkProfile();
  assert.equal((await start(other, '--upgrade')).pid, moved.pid);

  // A live Manager reports the tree it booted, not files replaced underneath it.
  await appendFile(join(other, 'dashboard', 'index.html'), '\n<!-- new revision -->\n');
  const stale = await start(other);
  assert.equal(stale.pid, moved.pid);
  assert.equal(stale.runtimeHash, moved.runtimeHash);
  const refreshed = await start(other, '--upgrade');
  assert.notEqual(refreshed.pid, moved.pid);
  assert.equal(isProcessAlive(moved.pid), false);
  assert.equal(refreshed.runtimeLocation, moved.runtimeLocation);
  assert.notEqual(refreshed.runtimeHash, moved.runtimeHash);
  assert.equal((await start(other, '--upgrade')).pid, refreshed.pid);
  await checkProfile();
});
