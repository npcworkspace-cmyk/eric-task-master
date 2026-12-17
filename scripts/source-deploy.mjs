#!/usr/bin/env node
// Source-only deployment: verify a clean candidate before touching a shared Manager.
import { execFile } from 'node:child_process';
import { stat, lstat, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { VERSION, API_VERSION } from '../src/contracts.mjs';
import { runtimeDigest, runtimeLocation } from '../src/lib/runtime-identity.mjs';
import { readDefaultStateLocation, stateEnvironment } from '../src/lib/state-directory.mjs';
import { ManagerLock } from '../src/lib/manager-lock.mjs';
import { planSkills } from './source-skills.mjs';
import { checkPlaywright } from '../src/lib/doctor.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const win = process.platform === 'win32';
const launcher = path.join(root, 'bin', win ? 'taskmaster.cmd' : 'taskmaster');
const cli = path.join(root, 'src', 'cli.mjs');
const execute = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^NODE_(OPTIONS|PATH)$/i.test(k)));
const run = async (bin, args, timeout = 30000) => (await execute(bin, args, {
  cwd: root, env, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024
})).stdout.trim();

function requireThat(ok, msg) { if (!ok) throw new Error(msg); }
const optional = async file => lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
const within = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
};
const startedAt = performance.now();
const report = { ok: false, version: VERSION, launcher, timings: {} };
async function timed(stage, operation) {
  const start = performance.now();
  try { return await operation(); }
  finally { report.timings[stage] = Math.round(performance.now() - start); }
}
const remote = 'https://github.com/npcworkspace-cmyk/eric-task-master.git';
async function revision(dir = root) {
  const git = (...args) => run('git', ['-C', dir, ...args]);
  const [top, commit, dirty] = await Promise.all([
    git('rev-parse', '--show-toplevel'), git('rev-parse', '--verify', 'HEAD'),
    git('status', '--porcelain', '--untracked-files=normal', '--', 'src', 'dashboard', 'bin',
      'package.json', 'package-lock.json', 'skills/eric-task-master', 'scripts/bootstrap.mjs', 'scripts/source-*.mjs')
  ]);
  requireThat(path.relative(top, dir) === '' && /^[a-f0-9]{40}$/.test(commit), 'Use a trusted repository root');
  requireThat(!dirty, 'Use a fresh clean checkout; do not overwrite local edits');
  return commit;
}


// Only --latest contacts the source host. Never pull into a running tree or use a Release asset.
async function latest() {
  const tip = await timed('lookup', () => run('git', ['ls-remote', '--exit-code', remote, 'refs/heads/main']));
  const commit = tip.match(/^([a-f0-9]{40})\s+refs\/heads\/main$/)?.[1];
  requireThat(commit, 'Could not verify the main revision');
  if (commit === report.commit) return;
  const base = path.join(homedir(), 'TaskMaster');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(path.join(base, 'src-' + commit.slice(0, 10) + '-'));
  report.candidate = dir;
  await timed('clone', () => run('git', ['clone', '--depth', '1', '--single-branch', '--branch', 'main', remote, dir], 120000));
  requireThat(await revision(dir) === commit, 'main changed during clone; verify again before deploying');
  // The new revision must own the lock, dependency checks, tests and activation.
  const child = await runChild([path.join(dir, 'scripts/bootstrap.mjs'), ...process.argv.slice(2).filter(a => a !== '--latest')], 0);
  const receipt = JSON.parse(child);
  requireThat(receipt.commit === commit || !receipt.ok, 'Unexpected deployed revision');
  Object.assign(report, receipt, { timings: { ...report.timings, ...receipt.timings } });
  if (!receipt.ok) process.exitCode = 1;
  return true;
}

async function runChild(args, timeout) {
  const task = execute(process.execPath, args, { cwd: root, env: { ...env, ETM_DEPLOY_PROGRESS: '1' },
    timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const lines = createInterface({ input: task.child.stderr });
  lines.on('line', line => {
    try {
      const row = JSON.parse(line);
      if (row.stage === 'migration' && Object.entries(row).every(([k, v]) => k === 'stage' ||
          /^(copiedFiles|copiedBytes|verifiedFiles|verifiedBytes|skippedCacheDirs|elapsedMs)$/.test(k) &&
          Number.isSafeInteger(v) && v >= 0)) process.stderr.write(JSON.stringify(row) + '\n');
    } catch { /* Handle errors from the child's final response only. */ }
  });
  try { return (await task).stdout; }
  catch (error) {
    if (args[0] !== cli && error.stdout) return error.stdout;
    throw error;
  }
}

async function dependencies(before) {
  if ((await checkPlaywright()).ok) return 'current';
  requireThat(!await optional(path.join(root, 'node_modules')), 'Dependencies differ or are incomplete; use a fresh checkout');
  const selected = (await readDefaultStateLocation())?.launcher;
  // A verified pre-5 Manager does not report runtimeLocation. It cannot be this
  // source checkout with absent node_modules. Never replace an existing dependency tree.
  requireThat(!before || before.runtimeLocation !== runtimeLocation &&
    (before.runtimeLocation || /^[34]\.\d+\.\d+$/.test(before.version)),
    'Will not install dependencies in a live or unidentified checkout');
  requireThat(!selected || await realpath(selected) !== await realpath(launcher), 'Use a separate fresh checkout');
  const flags = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  try {
    await run(win ? 'cmd.exe' : 'npm', win ? ['/d', '/s', '/c', 'npm.cmd', ...flags] : flags, 120000);
  } catch { throw new Error('npm ci failed; check npm access and use a clean checkout'); }
  requireThat((await checkPlaywright()).ok, 'Installed dependencies do not match package-lock.json');
  return 'installed';
}

async function main() {
  const { values } = parseArgs({ options: {
    'skill-dir': { type: 'string' }, upgrade: { type: 'boolean' }, 'state-dir': { type: 'string' },
    'sync-existing-skills': { type: 'boolean' }, verify: { type: 'boolean' }, latest: { type: 'boolean' },
    'skill-only': { type: 'boolean' }, 'no-sync-skills': { type: 'boolean' }
  } });
  const state = values['state-dir'];
  const upgrade = values.upgrade === true;
  requireThat(state === undefined || path.isAbsolute(state), 'Use an absolute --state-dir');
  requireThat(!Object.keys(env).some(key => /^ERIC_TASK_MASTER_(HOME|PORT|HOST)$/i.test(key) && env[key]),
    'Resolve custom Manager environment overrides before deploying; use --state-dir for an explicit project');
  requireThat(Number(process.versions.node.split('.')[0]) >= 22 && typeof WebSocket === 'function',
    'Node.js 22+ with built-in WebSocket is required');
  requireThat(!values.latest || upgrade, '--latest requires an explicit Owner --upgrade');
  requireThat(!(values['no-sync-skills'] && values['sync-existing-skills']),
    'cannot sync existing Skills with --no-sync-skills');
  requireThat(!state || !values['sync-existing-skills'], 'Project deployments cannot sync other Agents');
  const only = state || values['no-sync-skills'] || (values['skill-only'] && values['skill-dir']);
  report.skillMode = values['sync-existing-skills'] ? 'existing' : only ? 'only' : 'auto';
  requireThat(!values['skill-only'] || (!upgrade && !values.verify && (values['skill-dir'] || report.skillMode !== 'only')),
    '--skill-only requires a Skill destination and excludes --upgrade or --verify');
  requireThat((await stat(launcher)).isFile(), 'Missing source launcher');
  report.commit = await timed('revision', () => revision());
  if (values.latest && await latest()) return;
  const hash = await timed('fingerprint', () => runtimeDigest());
  const args = state ? ['--state-dir', state] : [];
  const manager = async (...argv) => {
    try {
      const timeout = argv.includes('--upgrade') ? 0 : 65000;
      return JSON.parse(await runChild([cli, 'manager', ...argv, ...args, '--json'], timeout)).manager;
    } catch (e) {
      let reason;
      try { reason = JSON.parse(e.stderr.trim().split(/\r?\n/).at(-1)).error; } catch { throw e; }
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
      typeof previous.stateId === 'string' && previous.stateId &&
      typeof previous.stateDirectoryId === 'string' && previous.stateDirectoryId &&
      Number.isSafeInteger(previous.pid) && previous.pid > 0 &&
      previous.capabilities?.includes('manager.owner-proof'), 'Unverified Manager; leave existing state intact');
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
  let plan;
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
    const before = await timed('manager', preflight);
    if (before && !owns(before)) {
      const { checkUpgradeReady } = await import('../src/cli.mjs');
      await timed('idle', () => checkUpgradeReady({ 'state-dir': state }, before));
    }
    if (values['skill-only']) requireThat(owns(before), 'Skill-only requires the matching running Manager; no service was started');
    plan = await timed('skillsScan', () => planSkills({ root, parent: values['skill-dir'], mode: report.skillMode }));
    report.skill = plan.skill;
    report.skills = plan.skills;
    await timed('skillsPrepare', () => plan.prepare());
    report.dependencies = await timed('dependencies', () => dependencies(before));
    const reusable = owns(before);
    if (!reusable || values.verify) {
      await timed('smoke', async () => {
        const help = await run(process.execPath, [cli, 'help', 'all']);
        requireThat(['taskmaster open ', 'taskmaster see ', 'taskmaster do ', 'taskmaster close ',
          'ops begin ', 'ops map ', 'ops explore ', 'ops open-stream ', 'ops collect ', 'ops bind-bit ', 'rollback|review', 'doctor ', 'smoke ']
          .every(name => help.includes(name)), 'The candidate CLI lacks required operations');
        report.smoke = JSON.parse(await run(process.execPath, [path.join(root, 'scripts/source-smoke.mjs')], 95000));
        requireThat(report.smoke.ok && report.smoke.managerStopped && report.smoke.profileReleased &&
          report.smoke.live === 'confirmed' && report.smoke.changedRead === 'verified' &&
          report.smoke.operationMap && report.smoke.collected === 2, 'Candidate self-test failed');
      });
    } else report.smoke = { skipped: true, reason: 'matching-running-runtime' };
    if (!reusable || values.verify || plan.skills.some(s => s.action === 'pending')) {
      await timed('recheck', async () => {
        const [commit, digest, now] = await Promise.all([revision(), runtimeDigest(), preflight()]);
        requireThat(commit === report.commit && digest === hash, 'The candidate changed during verification');
        requireThat(before?.pid === now?.pid && before?.streamSessionId === now?.streamSessionId &&
          before?.stateDirectoryId === now?.stateDirectoryId, 'Manager changed during verification');
      });
    }
    const running = reusable ? before : await timed('activate', async () => {
      const started = await manager('start', ...(upgrade ? ['--upgrade'] : []));
      const current = await manager('status');
      requireThat(current?.pid === started?.pid, 'Manager changed during activation');
      return current;
    });
    requireThat(owns(running) && running.state === 'ready' &&
      running.scope === (state ? 'project' : 'shared') && (!before || running.stateId === before.stateId) &&
      ['agent.direct','agent.changed-read','agent.site-operation-map','agent.explore-next','agent.collection-queue',
        'agent.site-skills','agent.bitbrowser','operations.stream']
        .every(c => running.capabilities.includes(c)), 'Manager verification failed; inspect manager status before retrying');
    report.manager = { pid: running.pid, scope: running.scope, reused: reusable, runtimeHash: hash };
    await timed('skillsInstall', () => plan.install());
    report.previousSkill = plan.skills.find(s => s.target === plan.skill)?.previousSkill;
    report.action = !reusable ? (before ? 'upgraded' : 'started') :
      plan.skills.some(s => ['installed', 'updated'].includes(s.action)) ? 'skills-updated' : 'reused';
    report.ok = true;
  } finally {
    try { await plan?.discard(); } finally { await guard.release(); }
  }
}

try { await main(); }
catch (error) {
  report.ok = false;
  report.error = { code: error.code || 'DEPLOY_FAILED', message: error.message.slice(0, 640) };
  try { report.smoke = JSON.parse(error.stdout); } catch { /* Not a smoke failure. */ }
  process.exitCode = 1;
}
report.elapsedMs = Math.round(performance.now() - startedAt);
console.log(JSON.stringify(report));
