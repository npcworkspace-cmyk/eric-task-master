#!/usr/bin/env node
// Source-only deployment: verify a clean candidate before touching a shared Manager.
import { execFile } from 'node:child_process';
import { readFile, stat, lstat, mkdir, mkdtemp, rename, copyFile, rm, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { VERSION, API_VERSION } from '../src/contracts.mjs';
import { runtimeDigest, runtimeLocation } from '../src/lib/runtime-identity.mjs';
import { readDefaultStateLocation, stateEnvironment } from '../src/lib/state-directory.mjs';
import { ManagerLock } from '../src/lib/manager-lock.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const win = process.platform === 'win32';
const launcher = path.join(root, 'bin', win ? 'taskmaster.cmd' : 'taskmaster');
const skill = path.join(root, 'skills', 'eric-task-master');
const cli = path.join(root, 'src', 'cli.mjs');
const execute = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^NODE_(OPTIONS|PATH)$/i.test(k)));
const run = async (bin, args, timeout = 30000) => (await execute(bin, args, {
  cwd: root, env, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024
})).stdout.trim();
const git = (...args) => run('git', args);
function requireThat(ok, msg) { if (!ok) throw new Error(msg); }
const optional = async file => lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
const within = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
};
const report = { ok: false, version: VERSION, launcher };

async function revision() {
  requireThat(path.resolve(await git('rev-parse', '--show-toplevel')) === path.resolve(root), 'Use the repository root');
  const commit = await git('rev-parse', '--verify', 'HEAD');
  const dirty = await git('status', '--porcelain', '--untracked-files=normal', '--', 'src', 'dashboard', 'bin',
    'package.json', 'package-lock.json', 'skills/eric-task-master', 'scripts/source-deploy.mjs', 'scripts/source-smoke.mjs');
  requireThat(!dirty, 'Use a fresh clean checkout; do not overwrite local edits');
  return commit;
}


async function prepareSkill(parent, upgrade) {
  if (!parent) { report.skill = skill; return; }
  requireThat(path.isAbsolute(parent), '--skill-dir requires the absolute skills parent, not a Skill folder');
  const target = path.join(parent, 'eric-task-master');
  requireThat(path.basename(path.resolve(parent)).toLowerCase() !== 'eric-task-master' &&
    !within(root, target), 'Select the Agent skills directory outside the checkout');
  await mkdir(parent, { recursive: true });
  requireThat(!within(root, await realpath(parent)), 'Do not write to the checkout');
  const files = ['SKILL.md', 'LICENSE', 'scripts/find-launcher.ps1'];
  const existing = await optional(target);
  report.skill = target;
  if (existing) {
    requireThat(existing.isDirectory() && !existing.isSymbolicLink(), 'Refusing to replace a linked or non-directory Skill');
    const names = await readdir(target, { recursive: true });
    requireThat(names.length === 4 && names.every(f => [...files, 'scripts'].includes(f.split(path.sep).join('/'))),
      'Skill contains custom files; inspect it before updating');
    for (const f of names) requireThat(!(await lstat(path.join(target, f))).isSymbolicLink(), 'Linked Skill entry');
    const same = (await Promise.all(files.map(async file =>
      (await readFile(path.join(skill, file))).equals(await readFile(path.join(target, file)))))).every(Boolean);
    if (same) return;
    requireThat(upgrade, 'A different Skill exists. Keep it or request an explicit upgrade.');
    requireThat(/^---\r?\nname: eric-task-master\r?\n/.test(await readFile(path.join(target, 'SKILL.md'), 'utf8')),
      'Unexpected Skill identity');
  }
  const stage = await mkdtemp(path.join(parent, '.etm-stage-'));
  const next = path.join(stage, 'candidate');
  try {
    await mkdir(path.join(next, 'scripts'), { recursive: true });
    for (const file of files) await copyFile(path.join(skill, file), path.join(next, file));
  } catch (e) { await rm(stage, { recursive: true, force: true }); throw e; }

  const previous = path.join(stage, 'previous');
  return {
    async install() {
      if (existing) {
        await rename(target, previous);
        report.previousSkill = previous;
      } else requireThat(!await optional(target), 'Skill changed during deployment');
      try {
        if (existing) await rename(path.join(previous, 'SKILL.md'), path.join(previous, 'SKILL.md.bak'));
        await rename(next, target);
      }
      catch (e) {
        if (existing && !await optional(target)) {
          if (await optional(path.join(previous, 'SKILL.md.bak'))) {
            await rename(path.join(previous, 'SKILL.md.bak'), path.join(previous, 'SKILL.md'));
          }
          await rename(previous, target);
          delete report.previousSkill;
        }
        throw e;
      }
    },
    async discard() {
      // Do not remove the only backup or any file outside our staging tree.
      if (!await optional(previous)) await rm(stage, { recursive: true, force: true });
    }
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    'skill-dir': { type: 'string' }, upgrade: { type: 'boolean' }, 'state-dir': { type: 'string' }
  } });
  const state = values['state-dir'];
  const upgrade = values.upgrade === true;
  requireThat(state === undefined || path.isAbsolute(state), 'Use an absolute --state-dir');
  requireThat(!Object.keys(env).some(key => /^ERIC_TASK_MASTER_(HOME|PORT|HOST)$/i.test(key) && env[key]),
    'Resolve custom Manager environment overrides before deploying; use --state-dir for an explicit project');
  requireThat(Number(process.versions.node.split('.')[0]) >= 22 && typeof WebSocket === 'function',
    'Node.js 22+ with built-in WebSocket is required');
  const installed = JSON.parse(await readFile(path.join(root, 'node_modules/playwright/package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  requireThat(installed.version === lock.packages['node_modules/playwright'].version &&
    lock.version === VERSION, 'Run npm ci in a fresh checkout first');
  requireThat((await stat(launcher)).isFile(), 'Missing source launcher');
  report.commit = await revision();
  const hash = await runtimeDigest();
  const args = state ? ['--state-dir', state] : [];
  const manager = async (...argv) => {
    try {
      // An idle Windows upgrade can verify gigabytes of retained Profiles. Never kill it mid-copy.
      const timeout = argv.includes('--upgrade') ? 0 : 65000;
      return JSON.parse(await run(process.execPath, [cli, 'manager', ...argv, ...args, '--json'], timeout)).manager;
    } catch (e) {
      let reason;
      try { reason = JSON.parse(e.stderr).error; } catch { throw e; }
      if (argv[0] === 'status' && reason.code === 'MANAGER_UNREACHABLE' &&
          /ECONNREFUSED|project Manager has not published its endpoint/.test(reason.message)) return null;
      throw Object.assign(new Error(reason.message), { code: reason.code });
    }
  };

  const owns = m => m?.runtimeLocation === runtimeLocation && m.runtimeHash === hash && m.version === VERSION;
  const preflight = async () => {
    const previous = await manager('status');
    requireThat(!previous || previous.scope === (state ? 'project' : 'shared') &&
      previous.state === 'ready' && previous.apiVersion === API_VERSION &&
      previous.stateDirectoryId && previous.capabilities?.includes('manager.owner-proof'), 'Unverified Manager; leave existing state intact');
    if (previous && !owns(previous)) {
      requireThat(upgrade, 'Another Manager is running. Use --upgrade only with Owner approval');
      requireThat(previous.version !== VERSION || previous.runtimeLocation,
        'Same version but missing runtime identity; inspect the current launcher first');
    }
    if (!state && !previous) {
      const recorded = await readDefaultStateLocation();
      if (recorded?.launcher) {
        requireThat((await stat(recorded.launcher)).isFile(), 'The selected launcher is missing');
        requireThat(upgrade || await realpath(recorded.launcher) === await realpath(launcher),
          'Another launcher is selected; use --upgrade only with Owner approval');
      }
    }
    return previous;
  };
  const guard = new ManagerLock(path.join(homedir(), '.eric-task-master', 'source-deploy.lock'));
  await guard.acquire();
  let staged;
  try {
    if (state) {
      const recorded = await readDefaultStateLocation();
      const { sharedRoot, legacyRoot } = stateEnvironment();
      const canonical = async p => await optional(p) ? realpath(p) : path.resolve(p);
      const project = await canonical(state);
      for (const dir of [sharedRoot, legacyRoot, recorded?.stateDir, recorded?.identityDir].filter(Boolean)) {
        requireThat(!within(await canonical(dir), project), 'Project directory overlaps shared data');
      }
    }
    const before = await preflight();
    staged = await prepareSkill(values['skill-dir'], upgrade);
    const help = await run(process.execPath, [cli, '--help']);
    requireThat(['ops explore ', 'ops open-stream ', 'ops collect ', 'ops bind-bit ', 'rollback|review']
      .every(name => help.includes(name)), 'The candidate CLI lacks required operations');
    report.smoke = JSON.parse(await run(process.execPath, [path.join(root, 'scripts/source-smoke.mjs')], 95000));
    requireThat(report.smoke.ok && report.smoke.managerStopped && report.smoke.profileReleased &&
      report.smoke.live === 'confirmed' && report.smoke.collected === 2, 'Candidate self-test failed');
    requireThat(await revision() === report.commit && await runtimeDigest() === hash, 'The candidate changed during verification');
    const now = await preflight();
    requireThat((before?.pid === now?.pid) && (before?.streamSessionId === now?.streamSessionId), 'Manager changed during verification');
    const started = await manager('start', ...(upgrade ? ['--upgrade'] : []));
    const running = await manager('status');
    requireThat(owns(running) && running.state === 'ready' && started.pid === running.pid &&
      running.scope === (state ? 'project' : 'shared') &&
      ['agent.explore-next','agent.collection-queue','agent.site-skills','agent.bitbrowser','operations.stream']
        .every(c => running.capabilities.includes(c)), 'Manager verification failed; inspect manager status before retrying');
    report.manager = { pid: running.pid, scope: running.scope, reused: before?.pid === running.pid, runtimeHash: hash };
    await staged?.install();
    report.ok = true;
  } finally {
    try { await staged?.discard(); } finally { await guard.release(); }
  }
}

try { await main(); }
catch (error) {
  report.ok = false;
  report.error = { code: error.code || 'DEPLOY_FAILED', message: error.message.slice(0, 640) };
  try { report.smoke = JSON.parse(error.stdout); } catch { /* Not a smoke failure. */ }
  process.exitCode = 1;
}
console.log(JSON.stringify(report));
