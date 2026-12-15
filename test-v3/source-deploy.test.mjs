import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { planSkills } from '../scripts/source-skills.mjs';
import { removeTestTree } from './test-fs.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const skill = 'eric-task-master';
const source = path.join(root, 'skills', skill);
const run = promisify(execFile);

async function fixture(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'etm-skill-test-')));
  t.after(() => removeTestTree(home));
  const parent = path.join(home, '.codex', 'skills');
  const target = path.join(parent, skill);
  const plan = options => planSkills({ root, parent, home, ...options });
  return { home, parent, target, plan };
}

test('new Agent installs all references once; discovery is opt-in for changes, not for creating host folders', async t => {
  const { home, target, plan } = await fixture(t);
  const first = await plan({ sync: true });
  await first.install();
  assert.equal(first.skills[0].action, 'installed');
  assert.deepEqual(await readdir(home), ['.codex']);
  for (const f of ['SKILL.md', 'LICENSE', 'scripts/find-launcher.ps1', 'references/live.md',
    'references/scripts.md', 'references/deploy.md']) {
    assert.deepEqual(await readFile(path.join(target, f)), await readFile(path.join(source, f)));
  }
  const again = await plan({ parent: undefined });
  assert.deepEqual(again.skills, [{ target, action: 'current' }]);
  await assert.rejects(plan({ parent: target }), /absolute Agent skills parent/);
  await assert.rejects(plan({ parent: path.join(root, 'skills') }), /outside the checkout/);
});

test('custom edits, extra files and linked Agent roots cannot be overwritten by sync or explicit upgrade', async t => {
  const { home, parent, target, plan } = await fixture(t);
  await cp(source, target, { recursive: true });
  await appendFile(path.join(target, 'SKILL.md'), '\nUser changes');
  await assert.rejects(plan({ sync: true, upgrade: true }), /locally edited/);
  await appendFile(path.join(target, 'notes'), 'local');
  await mkdir(path.join(home, '.claude'));
  await symlink(parent, path.join(home, '.claude', 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
  const scan = await plan({ parent: undefined, sync: true });
  await scan.install();
  assert.deepEqual(scan.skills.map(s => s.action), ['skipped', 'skipped']);
  assert.equal(await readFile(path.join(target, 'notes'), 'utf8'), 'local');
});

test('staging before activation detects an unusable parent, hides candidate guides and permits cancellation', async t => {
  const { home, parent, plan } = await fixture(t);
  const unavailable = await plan({ parent: path.join(home, 'invalid') });
  await appendFile(path.join(home, 'invalid'), 'file');
  await assert.rejects(unavailable.prepare());
  const valid = await plan({});
  await valid.prepare();
  const staged = await readdir(parent, { recursive: true });
  assert.ok(staged.some(f => f.endsWith('SKILL.md.bak')));
  assert.ok(!staged.some(f => f.endsWith('SKILL.md')));
  await valid.discard();
  assert.deepEqual(await readdir(parent), []);
});

test('unexpected new Skill during preflight stops an installation without removing it', async t => {
  const { parent, target, plan } = await fixture(t);
  const initial = await plan({});
  await initial.prepare();
  await cp(source, target, { recursive: true });
  await assert.rejects(initial.install(), /changed during deployment/);
  assert.deepEqual(await readdir(parent), [skill]);
});

test('bootstrap refuses implicit remote upgrades and does not sync shared Skills in isolated projects', async t => {
  const { home } = await fixture(t);
  for (const args of [['--latest'], ['--state-dir', home, '--sync-existing-skills'],
    ['--skill-only', '--skill-dir', home, '--upgrade'], ['--skill-only', '--verify']]) {
    const result = await run(process.execPath, [path.join(root, 'scripts/bootstrap.mjs'), ...args],
      { env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^ERIC_TASK_MASTER_/i.test(k))), windowsHide: true })
      .catch(error => error);
    const receipt = JSON.parse(result.stdout);
    assert.equal(result.code, 1);
    assert.match(receipt.error.message, /Owner|cannot sync|skill-only/);
    assert.deepEqual(receipt.timings, {});
    assert.equal(receipt.ok, false);
  }
});
