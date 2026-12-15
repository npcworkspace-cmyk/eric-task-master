import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { removeTestTree } from './test-fs.mjs';
import { VERSION } from '../src/contracts.mjs';

const execute = promisify(execFile);
const locator = fileURLToPath(new URL('../skills/eric-task-master/scripts/find-launcher.ps1', import.meta.url));
const windowsOnly = { skip: process.platform !== 'win32' };
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

async function powershell(source, env = {}) {
  const encoded = Buffer.from(`. ${literal(locator)}\n${source}`, 'utf16le').toString('base64');
  const result = await execute('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded
  ], { windowsHide: true, timeout: 15_000, env: { ...process.env, ...env } });
  return JSON.parse(result.stdout.trim());
}

async function discover(cases) {
  return powershell(`
$cases = ConvertFrom-Json ${literal(JSON.stringify(cases))}
$results = @($cases | ForEach-Object {
  $scenario = $_
  Find-TaskMasterLauncher -DefaultRoot $scenario.defaultRoot -PortableRoot @($scenario.portableRoots) -ReadSharedLocation {
    if ($scenario.sharedLocation) { $scenario.sharedLocation } else { [pscustomobject]@{ recorded = $false; unknown = $false } }
  } -ReadInstallations { $scenario.installations } -ReadCommands { @($scenario.commands) } -ReadManager {
    if ($scenario.manager -is [string]) { [pscustomobject]@{ state = $scenario.manager } }
    else { $scenario.manager }
  }
})
ConvertTo-Json -InputObject $results -Depth 4 -Compress
`);
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'Task Master locator '));
  t.after(() => removeTestTree(root));
  return root;
}

function scenario(root, extra = {}) {
  return {
    defaultRoot: path.join(root, 'missing default'), portableRoots: [], commands: [], manager: 'absent',
    installations: { recorded: false, locations: [], unknown: false }, ...extra
  };
}

async function launcher(root) {
  const file = path.join(root, 'bin', 'taskmaster.cmd');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '@echo off\r\necho unexpected > "%~dp0unexpected-invocation"\r\nexit /b 99\r\n');
  return file;
}

async function sourceCheckout(root, name = 'eric-task-master') {
  const file = await launcher(root);
  const cli = path.join(root, 'src', 'cli.mjs');
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, 'throw new Error("unexpected CLI invocation")');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name, version: '5.0.0' }));
  return { file, cli };
}

test('registry finds a custom installation before stale PATH and never executes or modifies it', windowsOnly, async (t) => {
  const root = await fixture(t);
  const registeredRoot = path.join(root, 'Eric Task Master v3');
  const registered = await launcher(registeredRoot);
  const old = await launcher(path.join(root, 'old portable'));
  const canary = path.join(root, 'retained-profile-data');
  await writeFile(canary, 'retained-login-canary');
  const [result, missingPathResult] = await discover([
    scenario(root, { commands: [old], installations: { recorded: true, locations: [registeredRoot], unknown: false } }),
    scenario(root, { installations: { recorded: true, locations: [registeredRoot], unknown: false } })
  ]);
  for (const value of [result, missingPathResult]) {
    assert.equal(value.status, 'found');
    assert.equal(value.source, 'registry');
    // Windows can expand an 8.3 alias in an inherited temporary path.
    assert.ok(path.isAbsolute(value.launcher));
    assert.equal(await realpath(value.launcher), await realpath(registered));
    assert.equal(value.nextAction, 'verify_existing_launcher');
    assert.equal(value.canFreshInstall, false);
  }
  await assert.rejects(access(path.join(registeredRoot, 'bin', 'unexpected-invocation')), { code: 'ENOENT' });
  await assert.rejects(access(path.join(path.dirname(old), 'unexpected-invocation')), { code: 'ENOENT' });
  assert.equal(await readFile(canary, 'utf8'), 'retained-login-canary');
});

test('a selected shared launcher survives stopped Manager and absent host registration without falling back to stale PATH', windowsOnly, async (t) => {
  const root = await fixture(t);
  const selected = await launcher(path.join(root, 'selected application'));
  const old = await launcher(path.join(root, 'stale application'));
  const [result, damaged, missing] = await discover([
    scenario(root, { commands: [old], sharedLocation: { recorded: true, unknown: false, launcher: selected } }),
    scenario(root, { commands: [old], sharedLocation: { recorded: true, unknown: true } }),
    scenario(root, { commands: [old], sharedLocation: { recorded: true, unknown: false, launcher: path.join(root, 'missing.cmd') } })
  ]);
  assert.equal(result.launcher, selected);
  assert.equal(result.source, 'shared-location');
  assert.equal(damaged.reason, 'shared_location_invalid');
  assert.equal(missing.reason, 'selected_launcher_missing');
  for (const rejected of [damaged, missing]) {
    assert.equal(rejected.status, 'unresolved');
    assert.equal(rejected.canFreshInstall, false);
    assert.equal(rejected.launcher, null);
  }
});

test('shared locator port is used for live Manager discovery instead of assuming 19946', windowsOnly, async (t) => {
  const root = await fixture(t);
  const current = await launcher(path.join(root, 'custom port application'));
  const result = await powershell(`
Find-TaskMasterLauncher -DefaultRoot ${literal(path.join(root, 'absent'))} -ReadSharedLocation {
  [pscustomobject]@{ recorded = $true; unknown = $false; port = 24321 }
} -ReadManager {
  param([int]$Port)
  if ($Port -ne 24321) { throw 'The selected shared port was ignored' }
  [pscustomobject]@{ state = 'present'; launcher = ${literal(current)} }
} | ConvertTo-Json -Compress
`);
  assert.equal(result.status, 'found');
  assert.equal(result.source, 'running-manager');
  assert.ok(path.isAbsolute(result.launcher));
  assert.equal(await realpath(result.launcher), await realpath(current));
});

test('running Manager wins over stale PATH, missing registration, and an older registered installation', windowsOnly, async (t) => {
  const root = await fixture(t);
  const current = await launcher(path.join(root, 'running installation'));
  const oldRoot = path.join(root, 'older installation');
  const old = await launcher(oldRoot);
  const manager = { state: 'present', launcher: current, pid: 123, version: '3.1.7' };
  const results = await discover([
    scenario(root, { manager, commands: [old], defaultRoot: oldRoot }),
    scenario(root, { manager, commands: [old], installations: { recorded: true, locations: [oldRoot], unknown: false } })
  ]);
  for (const result of results) {
    assert.equal(result.status, 'found');
    assert.equal(result.source, 'running-manager');
    assert.equal(await realpath(result.launcher), await realpath(current));
    assert.equal(result.canFreshInstall, false);
  }
  for (const file of [current, old]) {
    await assert.rejects(access(path.join(path.dirname(file), 'unexpected-invocation')), { code: 'ENOENT' });
  }
});

test('an unlocatable running Manager never falls back to an older launcher', windowsOnly, async (t) => {
  const root = await fixture(t);
  const oldRoot = path.join(root, 'older installation');
  const old = await launcher(oldRoot);
  const results = await discover([
    scenario(root, { manager: { state: 'present', launcher: null }, commands: [old] }),
    scenario(root, { manager: { state: 'present', launcher: path.join(root, 'missing.cmd') },
      installations: { recorded: true, locations: [oldRoot], unknown: false } })
  ]);
  for (const result of results) {
    assert.equal(result.status, 'unresolved');
    assert.equal(result.canFreshInstall, false);
    assert.equal(result.managerState, 'present');
    assert.equal(result.reason, 'manager_launcher_unverified');
  }
});

test('missing launchers with installation evidence or uncertain discovery never authorize a fresh install', windowsOnly, async (t) => {
  const root = await fixture(t);
  const incomplete = path.join(root, 'incomplete application');
  await mkdir(incomplete);
  const results = await discover([
    scenario(root, { installations: { recorded: true, locations: [path.join(root, 'removed application')], unknown: false } }),
    scenario(root, { installations: { recorded: false, locations: [], unknown: true } }),
    scenario(root, { defaultRoot: incomplete }),
    scenario(root, { manager: 'present' }),
    scenario(root, { manager: 'unknown' }),
    scenario(root, { manager: 'unknown', commands: [await launcher(path.join(root, 'old'))] })
  ]);
  assert.deepEqual(results.map(entry => entry.reason), ['launcher_missing', 'installation_probe_failed',
    'launcher_missing', 'manager_launcher_unverified', 'manager_probe_failed', 'manager_probe_failed']);
  for (const result of results) {
    assert.equal(result.status, 'unresolved');
    assert.equal(result.canFreshInstall, false);
    assert.equal(result.nextAction, 'report_locator_error');
  }
});

test('confirmed absence and a known nested portable extraction remain distinct', windowsOnly, async (t) => {
  const root = await fixture(t);
  const extraction = path.join(root, 'known extraction');
  const portable = await launcher(path.join(extraction, 'eric-task-master'));
  const [absent, found] = await discover([
    scenario(root), scenario(root, { portableRoots: [extraction] })
  ]);
  assert.equal(absent.status, 'absent');
  assert.equal(absent.canFreshInstall, true);
  assert.equal(absent.nextAction, 'fresh_install_if_requested');
  assert.equal(found.status, 'found');
  assert.ok(path.isAbsolute(found.launcher));
  assert.equal(await realpath(found.launcher), await realpath(portable));
  assert.equal(found.canFreshInstall, false);
});

test('registry discovery queries both exact uninstall records and keeps access failures uncertain', windowsOnly, async (t) => {
  const root = await fixture(t);
  const registeredRoot = path.join(root, 'registered application');
  const result = await powershell(`
$script:queried = @()
function Test-Path {
  param($LiteralPath)
  $script:queried += $LiteralPath
  if ($LiteralPath.StartsWith('HKLM:')) { throw 'Fixture registry access denied' }
  return $true
}
function Get-ItemProperty { [pscustomobject]@{ InstallLocation = ${literal(registeredRoot)} } }
$result = Get-TaskMasterInstallations
[pscustomobject]@{ discovery = $result; queried = $script:queried } | ConvertTo-Json -Depth 4 -Compress
`);
  assert.equal(result.discovery.recorded, true);
  assert.equal(result.discovery.unknown, true);
  assert.deepEqual(result.discovery.locations, [registeredRoot]);
  assert.deepEqual(result.queried, ['HKCU', 'HKLM'].map((hive) =>
    `${hive}:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{2DE24E8C-971F-4E00-9E32-9F66822B9CB7}_is1`));
});

test('failed or timed-out loopback queries do not confirm Manager absence', windowsOnly, async () => {
  const result = await powershell(`
$results = @('ConnectFailure', 'Timeout', 'ProtocolError' | ForEach-Object {
  $failureStatus = [System.Net.WebExceptionStatus]::$_
  function Invoke-RestMethod { throw [System.Net.WebException]::new('Fixture query failure', $failureStatus) }
  Get-TaskMasterManager
})
ConvertTo-Json -InputObject $results -Compress
`);
  assert.deepEqual(result.map((entry) => entry.state), ['unknown', 'unknown', 'unknown']);
});

test('live Manager discovery verifies its embedded runtime and package version without executing it', windowsOnly, async (t) => {
  const root = await fixture(t);
  const application = path.join(root, 'verified running application');
  const current = await launcher(application);
  const executable = path.join(application, 'runtime', 'node.exe');
  await mkdir(path.dirname(executable), { recursive: true });
  await mkdir(path.join(application, 'app'), { recursive: true });
  await writeFile(executable, 'fixture runtime must not be executed');
  await writeFile(path.join(application, 'app', 'package.json'), JSON.stringify({ name: 'eric-task-master', version: '3.1.7' }));
  const result = await powershell(`
function Invoke-RestMethod { [pscustomobject]@{ ok = $true; service = 'eric-task-master'; apiVersion = 3; pid = 123; version = '3.1.7'; stateId = 'state_fixture' } }
function Get-CimInstance { [pscustomobject]@{ ProcessId = 123; ExecutablePath = ${literal(executable)} } }
function Get-NetTCPConnection { [pscustomobject]@{ OwningProcess = 123 } }
$verified = Get-TaskMasterManager
$script:fixtureVersion = 'older-version'
function Invoke-RestMethod { [pscustomobject]@{ ok = $true; service = 'eric-task-master'; apiVersion = 3; pid = 123; version = $script:fixtureVersion; stateId = 'state_fixture' } }
$wrongVersion = Get-TaskMasterManager
function Get-CimInstance { throw 'Fixture process query denied' }
$unreadableProcess = Get-TaskMasterManager
ConvertTo-Json -InputObject @($verified, $wrongVersion, $unreadableProcess) -Depth 4 -Compress
`);
  assert.equal(result[0].state, 'present');
  assert.equal(await realpath(result[0].launcher), await realpath(current));
  for (const entry of result.slice(1)) {
    assert.equal(entry.state, 'present');
    assert.equal(entry.launcher, null);
  }
  await assert.rejects(access(path.join(path.dirname(current), 'unexpected-invocation')), { code: 'ENOENT' });
  assert.equal(await readFile(executable, 'utf8'), 'fixture runtime must not be executed');
});

test('source Manager requires direct system Node, absolute cli.mjs serve, matching PID, package and version', windowsOnly, async (t) => {
  const root = await fixture(t);
  const current = await sourceCheckout(path.join(root, 'current source'));
  const other = await sourceCheckout(path.join(root, 'wrong package'), 'another-package');
  const stale = await launcher(path.join(root, 'stale path'));
  const args = `"${process.execPath}" "${current.cli}" serve`;
  const cases = [
    { command: `${args} --host 127.0.0.1 --port 19946` },
    { command: args, pid: 456 },
    { command: args, version: '4.2.1' },
    { command: args, exe: path.join(root, 'another node', 'node.exe') },
    { command: `"${process.execPath}" "${other.cli}" serve` },
    { command: `"${process.execPath}" src/cli.mjs serve` },
    { command: `"${process.execPath}" other.mjs "${current.cli}" serve` },
    { command: `"${process.execPath}" "${current.cli}" start` },
    { command: '' }
  ];
  const results = await powershell(`
function Invoke-RestMethod {
  [pscustomobject]@{ ok = $true; service = 'eric-task-master'; apiVersion = 3; pid = 123; stateId = 'state_fixture'
    version = $case.version; launcher = ${literal(stale)} }
}
function Get-CimInstance {
  [pscustomobject]@{ ProcessId = $case.pid; ExecutablePath = $case.exe; CommandLine = $case.command }
}
function Get-NetTCPConnection { [pscustomobject]@{ OwningProcess = 123 } }
$cases = ConvertFrom-Json ${literal(JSON.stringify(cases.map((c) => ({ pid: 123, version: '5.0.0', exe: process.execPath, ...c }))))}
$results = @(foreach ($case in $cases) {
  Find-TaskMasterLauncher -ReadSharedLocation { [pscustomobject]@{ recorded = $false } } -ReadManager { Get-TaskMasterManager } -ReadCommands { @(${literal(stale)}) }
})
ConvertTo-Json -InputObject $results -Compress
`);
  assert.equal(results.length, cases.length);
  assert.equal(results[0].source, 'running-manager');
  assert.equal(await realpath(results[0].launcher), await realpath(current.file));
  for (const entry of results.slice(1)) {
    assert.equal(entry.status, 'unresolved');
    assert.equal(entry.launcher, null);
    assert.equal(entry.canFreshInstall, false);
  }
  await assert.rejects(access(path.join(path.dirname(current.file), 'unexpected-invocation')), { code: 'ENOENT' });
});

test('only a proven newer incompatible Manager suggests updating the Skill', windowsOnly, async (t) => {
  const root = await fixture(t);
  const current = await sourceCheckout(path.join(root, 'newer source'));
  const version = '99.0.0';
  await writeFile(path.join(root, 'newer source', 'package.json'), JSON.stringify({ name: 'eric-task-master', version }));
  const results = await powershell(`
function Invoke-RestMethod {
  [pscustomobject]@{ ok = $true; service = 'eric-task-master'; apiVersion = $case.api; pid = 123; stateId = 'state_fixture'
    version = $case.version; scope = $case.scope }
}
function Get-CimInstance {
  [pscustomobject]@{ ProcessId = 123; ExecutablePath = ${literal(process.execPath)}
    CommandLine = ${literal(`"${process.execPath}" "${current.cli}" serve`)} }
}
function Get-NetTCPConnection { [pscustomobject]@{ OwningProcess = $case.owner } }
$cases = ConvertFrom-Json ${literal(JSON.stringify([
    {}, { api: 3 }, { api: 2 }, { version: VERSION }, { owner: 999 }, { api: 3, owner: 999 }, { scope: 'project' }
  ].map(c => ({ api: 4, version, owner: 123, scope: 'shared', ...c }))))}
$results = @(foreach ($case in $cases) {
  Find-TaskMasterLauncher -ReadSharedLocation { [pscustomobject]@{ recorded = $false } } -ReadManager { Get-TaskMasterManager }
})
ConvertTo-Json -InputObject $results -Compress
`);
  assert.deepEqual(results[0], { status: 'unresolved', reason: 'skill_outdated', managerState: 'present',
    managerVersion: version, launcher: null, canFreshInstall: false, nextAction: 'update_matching_skill' });
  assert.equal(results[1].status, 'found', 'newer version alone is not evidence of incompatibility');
  for (const result of results.slice(2)) {
    assert.equal(result.status, 'unresolved');
    assert.notEqual(result.reason, 'skill_outdated');
    assert.equal(result.managerVersion, undefined);
    assert.equal(result.launcher, null);
    assert.equal(result.canFreshInstall, false);
  }
});

test('shared location validates a stopped source checkout and rejects incomplete or unrelated checkouts', windowsOnly, async (t) => {
  const root = await fixture(t);
  const current = await sourceCheckout(path.join(root, 'current source'));
  const other = await sourceCheckout(path.join(root, 'wrong package'), 'unrelated');
  const missing = path.join(root, 'missing entry');
  const incomplete = await launcher(missing);
  await writeFile(path.join(missing, 'package.json'), JSON.stringify({ name: 'eric-task-master', version: '5.0.0' }));
  const dir = path.join(root, '.eric-task-master');
  await mkdir(dir);
  for (const file of [current.file, other.file, incomplete]) {
    await writeFile(path.join(dir, 'default-state.json'), JSON.stringify({
      version: 1, port: 19946, stateDir: root, identityDir: root, launcher: file
    }));
    const result = await powershell(`
Find-TaskMasterLauncher -ReadManager { [pscustomobject]@{ state = 'absent' } } -ReadCommands { @(${literal(current.file)}) } | ConvertTo-Json -Compress
`, { USERPROFILE: root });
    if (file === current.file) {
      assert.equal(result.source, 'shared-location');
      assert.equal(await realpath(result.launcher), await realpath(current.file));
    } else {
      assert.equal(result.status, 'unresolved');
      assert.equal(result.launcher, null);
    }
    assert.equal(result.canFreshInstall, false);
  }
});

test('unrelated health and invalid process identifiers cannot select a launcher', windowsOnly, async () => {
  const results = await powershell(`
function Get-CimInstance { throw 'Must not query unrecognized process' }
$results = @(@(
  [pscustomobject]@{ service = 'other-service'; pid = 123 },
  [pscustomobject]@{ service = 'eric-task-master'; pid = '123 OR 1=1' }
) | ForEach-Object {
  $script:fixtureHealth = $_
  function Invoke-RestMethod { [pscustomobject]@{ ok = $true; service = $script:fixtureHealth.service; apiVersion = 3; pid = $script:fixtureHealth.pid; stateId = 'state_fixture' } }
  Get-TaskMasterManager
})
ConvertTo-Json -InputObject $results -Compress
`);
  assert.deepEqual(results.map((entry) => entry.state), ['unknown', 'unknown']);
});

test('loopback probing recognizes Task Master, preserves uncertainty, and distinguishes connection refusal', windowsOnly, async (t) => {
  let recognized = true;
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(recognized
      ? { ok: true, service: 'eric-task-master', version: '3.1.7', apiVersion: 3, pid: 123, stateId: 'state_fixture' }
      : { ok: true, unrelated: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const port = server.address().port;
  assert.equal((await powershell(`Get-TaskMasterManager -Port ${port} | ConvertTo-Json -Compress`)).state, 'present');
  recognized = false;
  assert.equal((await powershell(`Get-TaskMasterManager -Port ${port} | ConvertTo-Json -Compress`)).state, 'unknown');
  await new Promise((resolve) => server.close(resolve));
  assert.equal((await powershell(`Get-TaskMasterManager -Port ${port} | ConvertTo-Json -Compress`)).state, 'absent');
});
