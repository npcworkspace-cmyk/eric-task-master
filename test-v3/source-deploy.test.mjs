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
  const plan = options => planSkills({ root, home, ...options });
  return { home, parent, target, plan };
}

test('an explicit Agent installs all references once and is not duplicated by discovery', async t => {
  const { home, parent, target, plan } = await fixture(t);
  const first = await plan({ parent });
  await first.install();
  assert.deepEqual(first.skills.map(s => [s.target, s.action]), [[target, 'installed']]);
  assert.deepEqual(await readdir(home), ['.codex']);
  for (const f of ['SKILL.md', 'LICENSE', 'scripts/find-launcher.ps1', 'references/live.md',
    'references/scripts.md', 'references/deploy.md']) {
    assert.deepEqual(await readFile(path.join(target, f)), await readFile(path.join(source, f)));
  }
  const again = await plan({ parent });
  assert.deepEqual(again.skills.map(s => [s.target, s.action]), [[target, 'current']]);
  await assert.rejects(plan({ parent: target }), /absolute Agent skills parent/);
  await assert.rejects(plan({ parent: path.join(root, 'skills') }), /outside the checkout/);
});

test('auto populates detected Agents and a configured Hermes, never absent hosts, and is idempotent', async t => {
  const { home, plan } = await fixture(t);
  assert.deepEqual((await plan()).skills, []);
  assert.deepEqual(await readdir(home), []);
  const parents = ['.codex/skills', '.dsh/skills', '.claude/skills', '.gemini/config/skills',
    '.workbuddy-ai/skills', '.agents/skills'].map(dir => path.join(home, dir));
  for (const dir of parents) await mkdir(dir, { recursive: true });
  await mkdir(path.join(home, '.hermes'));
  await appendFile(path.join(home, '.hermes', 'config.yaml'), 'model: test\n');
  parents.push(path.join(home, '.hermes', 'skills'));
  const targets = parents.map(dir => path.join(dir, skill)).sort();
  const hosts = await readdir(home);
  for (const action of ['installed', 'current']) {
    const scan = await plan();
    await scan.install();
    assert.deepEqual(scan.skills.map(s => s.target).sort(), targets);
    for (const entry of scan.skills) {
      assert.match(entry.agent, /\S/);
      assert.equal(entry.action, action);
      assert.deepEqual(await readdir(path.dirname(entry.target)), [skill]);
    }
    assert.deepEqual(await readdir(home), hosts);
  }
  assert.equal(await readFile(path.join(home, '.hermes', 'config.yaml'), 'utf8'), 'model: test\n');
});

test('existing mode includes an explicit new destination, only mode suppresses all discovery', async t => {
  const { home, parent, target, plan } = await fixture(t);
  const other = path.join(home, '.claude', 'skills', skill);
  const empty = path.join(home, '.agents', 'skills');
  await cp(source, other, { recursive: true });
  await mkdir(empty, { recursive: true });
  await assert.rejects(plan({ mode: 'unknown' }), /Invalid Skill sync mode/);
  assert.deepEqual((await plan({ mode: 'only' })).skills, []);
  const existing = await plan({ mode: 'existing', parent });
  await existing.install();
  assert.deepEqual(existing.skills.map(s => [s.target, s.action]).sort(), [[target, 'installed'], [other, 'current']].sort());
  const explicit = path.join(home, 'custom', 'skills');
  const only = await plan({ mode: 'only', parent: explicit });
  await only.install();
  assert.deepEqual(only.skills.map(s => [s.target, s.action]), [[path.join(explicit, skill), 'installed']]);
  assert.deepEqual(await readdir(empty), []);
});

test('auto keeps secondary Agent copies without seeding primaries and checks both when both exist', async t => {
  const { home, plan } = await fixture(t);
  const primary = ['.workbuddy-ai', '.gemini/config'].map(dir => path.join(home, dir, 'skills'));
  const secondary = ['.workbuddy', '.gemini/antigravity'].map(dir => path.join(home, dir, 'skills'));
  for (const dir of primary) await mkdir(dir, { recursive: true });
  for (const dir of secondary) await cp(source, path.join(dir, skill), { recursive: true });
  async function expectCurrent(expected) {
    const scan = await plan();
    await scan.install();
    assert.deepEqual(scan.skills.map(s => s.target).sort(), expected.map(dir => path.join(dir, skill)).sort());
    assert.ok(scan.skills.every(s => s.action === 'current'));
  }
  await expectCurrent(secondary);
  for (const dir of primary) {
    assert.deepEqual(await readdir(dir), []);
    await cp(source, path.join(dir, skill), { recursive: true });
  }
  await expectCurrent([...secondary, ...primary]);
});

test('the shared destination deduplicates new installs without shadowing a customized Gemini Skill', async t => {
  const { home, plan } = await fixture(t);
  const shared = path.join(home, '.agents', 'skills');
  const personal = path.join(home, '.gemini', 'skills');
  for (const base of [shared, personal]) await mkdir(base, { recursive: true });
  const first = await plan();
  assert.deepEqual(first.skills.map(s => s.target), [path.join(shared, skill)]);
  const target = path.join(personal, skill);
  await cp(source, target, { recursive: true });
  await appendFile(path.join(target, 'SKILL.md'), 'local changes');
  const next = await plan();
  await next.install();
  assert.deepEqual(next.skills.map(s => s.action), ['skipped', 'skipped']);
  assert.deepEqual(await readdir(shared), []);
});

test('auto skips local edits, extra files, linked Skills, linked parents and linked ancestors', async t => {
  const { home, parent, target, plan } = await fixture(t);
  await cp(source, target, { recursive: true });
  await appendFile(path.join(target, 'SKILL.md'), '\nUser changes');
  await assert.rejects(plan({ parent }), /locally edited/);
  const custom = path.join(home, '.gemini', 'config', 'skills', skill);
  await cp(source, custom, { recursive: true });
  await appendFile(path.join(custom, 'notes'), 'local');
  const link = process.platform === 'win32' ? 'junction' : 'dir';
  const outside = path.join(home, 'elsewhere');
  await mkdir(path.join(outside, 'skills'), { recursive: true });
  await mkdir(path.join(home, '.claude'));
  await symlink(path.join(outside, 'skills'), path.join(home, '.claude', 'skills'), link);
  await symlink(outside, path.join(home, '.dsh'), link);
  const linked = path.join(home, '.agents', 'skills');
  await mkdir(linked, { recursive: true });
  await cp(source, path.join(outside, skill), { recursive: true });
  await symlink(path.join(outside, skill), path.join(linked, skill), link);
  const scan = await plan();
  await scan.install();
  const skipped = [target, custom, path.join(linked, skill),
    path.join(home, '.claude', 'skills', skill), path.join(home, '.dsh', 'skills', skill)];
  assert.deepEqual(scan.skills.map(s => s.target).sort(), skipped.sort());
  assert.ok(scan.skills.every(s => s.action === 'skipped' && s.reason));
  assert.match(await readFile(path.join(target, 'SKILL.md'), 'utf8'), /User changes$/);
  assert.equal(await readFile(path.join(custom, 'notes'), 'utf8'), 'local');
  assert.equal(await realpath(path.join(linked, skill)), path.join(outside, skill));
  assert.deepEqual(await readdir(path.join(outside, 'skills')), []);
});

test('a non-directory skills path is skipped without blocking other Agents', async t => {
  const { home, parent, target, plan } = await fixture(t);
  await mkdir(parent, { recursive: true });
  await mkdir(path.join(home, '.cursor'));
  const invalid = path.join(home, '.cursor', 'skills');
  await appendFile(invalid, 'not a directory');
  const scan = await plan();
  await scan.install();
  assert.deepEqual(scan.skills.map(s => [s.target, s.action]).sort(),
    [[target, 'installed'], [path.join(invalid, skill), 'skipped']].sort());
  assert.equal(await readFile(invalid, 'utf8'), 'not a directory');
  assert.deepEqual(await readdir(parent), [skill]);
});

test('staging before activation detects an unusable parent, hides candidate guides and permits cancellation', async t => {
  const { home, parent, plan } = await fixture(t);
  const unavailable = await plan({ parent: path.join(home, 'invalid') });
  await appendFile(path.join(home, 'invalid'), 'file');
  await assert.rejects(unavailable.prepare());
  const valid = await plan({ parent });
  await valid.prepare();
  const staged = await readdir(parent, { recursive: true });
  assert.ok(staged.some(f => f.endsWith('SKILL.md.bak')));
  assert.ok(!staged.some(f => f.endsWith('SKILL.md')));
  await valid.discard();
  assert.deepEqual(await readdir(parent), []);
});

test('unexpected new Skill during preflight stops an installation without removing it', async t => {
  const { parent, target, plan } = await fixture(t);
  const initial = await plan({ parent });
  await initial.prepare();
  await cp(source, target, { recursive: true });
  await assert.rejects(initial.install(), /changed during deployment/);
  assert.deepEqual(await readdir(parent), [skill]);
});

test('a conflicting second Agent rolls back the first install and preserves the newly arrived Skill', async t => {
  const { home, parent, plan } = await fixture(t);
  await mkdir(parent, { recursive: true });
  await mkdir(path.join(home, '.claude', 'skills'), { recursive: true });
  const scan = await plan();
  await scan.prepare();
  const [first, second] = scan.skills;
  await cp(source, second.target, { recursive: true });
  await assert.rejects(scan.install(), /changed during deployment/);
  assert.equal(first.action, 'rolled-back');
  assert.deepEqual(await readdir(path.dirname(first.target)), []);
  assert.deepEqual(await readdir(path.dirname(second.target)), [skill]);
  assert.deepEqual(await readFile(path.join(second.target, 'SKILL.md')), await readFile(path.join(source, 'SKILL.md')));
});

async function bootstrap(home, args) {
  // Keep Git off PATH so valid flags reach revision checks but never contact a Manager.
  const result = await run(process.execPath, [path.join(root, 'scripts/bootstrap.mjs'), ...args],
    { env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: home }, windowsHide: true })
    .catch(error => error);
  const receipt = JSON.parse(result.stdout);
  assert.equal(result.code, 1);
  assert.equal(receipt.ok, false);
  return receipt;
}

test('bootstrap rejects conflicting flags and isolated cross-Agent sync before any deployment', async t => {
  const { home } = await fixture(t);
  for (const args of [['--latest'], ['--state-dir', home, '--sync-existing-skills'],
    ['--sync-existing-skills', '--no-sync-skills'], ['--skill-only', '--no-sync-skills'],
    ['--skill-only', '--skill-dir', home, '--upgrade'], ['--skill-only', '--verify']]) {
    const receipt = await bootstrap(home, args);
    assert.match(receipt.error.message, /Owner|cannot sync|skill-only/);
    assert.deepEqual(receipt.timings, {});
  }
});

test('bootstrap defaults to auto even for skill-only and respects narrower sync requests', async t => {
  const { home, parent } = await fixture(t);
  for (const [mode, ...args] of [
    ['auto'], ['auto', '--skill-only'], ['auto', '--skill-dir', parent],
    ['existing', '--sync-existing-skills'], ['only', '--state-dir', home],
    ['only', '--skill-only', '--skill-dir', parent], ['only', '--no-sync-skills'],
    ['only', '--skill-only', '--no-sync-skills', '--skill-dir', parent]
  ]) {
    const receipt = await bootstrap(home, args);
    assert.equal(receipt.skillMode, mode, args.join(' '));
    assert.deepEqual(Object.keys(receipt.timings), ['revision']);
    assert.equal(receipt.error.code, 'ENOENT');
  }
});
