import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { API_VERSION, VERSION } from '../src/contracts.mjs';
import { checkUpgradeReady } from '../src/cli.mjs';
import { managerOwnershipProof, managerStateId } from '../src/lib/manager-state.mjs';
import { runtimeDigest, runtimeLocation } from '../src/lib/runtime-identity.mjs';
import { removeTestTree } from './test-fs.mjs';

const execute = promisify(execFile);
const source = fileURLToPath(new URL('../src/', import.meta.url));

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'taskmaster-diagnostics-')));
  t.after(() => removeTestTree(root));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:ERIC_TASK_MASTER_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
  Object.assign(env, { HOME: root, USERPROFILE: root });
  async function cli(args, dir = source) {
    const result = await execute(process.execPath, [path.join(dir, 'cli.mjs'), ...args, '--json'],
      { env, cwd: root, windowsHide: true, timeout: 15_000 }).catch(error => error);
    return { code: result.code ?? 0, report: JSON.parse(result.stdout || result.stderr) };
  }
  return { root, cli };
}

test('doctor needs no Manager or state directory and smoke rejects selectors before starting anything', async t => {
  const { root, cli } = await fixture(t);
  const state = path.join(root, 'missing');
  const { report, code } = await cli(['doctor', '--state-dir', state]);
  assert.equal(report.version, VERSION);
  assert.equal(report.node.ok, true);
  assert.equal(report.playwright.ok, true);
  assert.equal(report.playwright.expected, report.playwright.version);
  assert.equal(report.chrome.ok, Boolean(report.chrome.executable));
  assert.equal(code, report.chrome.ok ? 0 : 1);
  assert.deepEqual(report.manager, { ok: true, state: 'absent', scope: 'project', port: null });
  assert.ok(report.nextAction);
  for (const args of [['smoke', '--state-dir', state], ['smoke', '--port', '1234'], ['doctor', '--state-dir', 'relative']]) {
    assert.equal((await cli(args)).report.error.code, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(await readdir(root), []);
});

test('a stripped runtime reports missing dependencies and unavailable smoke without a stack trace or fallback', async t => {
  const { root, cli } = await fixture(t);
  const dir = path.join(root, 'src');
  await cp(source, dir, { recursive: true });
  const missing = await cli(['smoke'], dir);
  assert.equal(missing.code, 1);
  assert.equal(missing.report.error.code, 'SMOKE_UNAVAILABLE');
  assert.match(missing.report.nextAction, /source checkout/u);
  const { code, report } = await cli(['doctor', '--state-dir', path.join(root, 'missing')], dir);
  assert.equal(code, 1);
  assert.equal(report.playwright.ok, false);
  assert.match(report.nextAction, /fresh source checkout/u);
  await mkdir(path.join(root, 'scripts'));
  await writeFile(path.join(root, 'scripts', 'source-smoke.mjs'), 'console.log(JSON.stringify({ delegated: true }));');
  assert.deepEqual((await cli(['smoke'], dir)).report, { delegated: true });
});

test('doctor checks owner proof and exact runtime with health reads only; it never trusts a listener or sends tokens', async t => {
  const { root, cli } = await fixture(t);
  const managerToken = 'secret-fixture-token'.repeat(2);
  const stateInstanceId = 'fixture-instance-identity';
  const config = JSON.stringify({ managerToken, stateInstanceId });
  await writeFile(path.join(root, 'config.json'), config);
  const stateId = managerStateId(stateInstanceId, root);
  const current = {
    ok: true, service: 'eric-task-master', state: 'ready', scope: 'project', pid: process.pid,
    capabilities: ['manager.owner-proof', 'manager.idle-stop'], version: VERSION, apiVersion: API_VERSION,
    stateId, stateDirectoryId: stateId, stateDirLogical: root, stateDirEffective: root,
    runtimeLocation, runtimeHash: await runtimeDigest()
  };
  const requests = [];
  let change = {};
  const server = createServer((request, response) => {
    requests.push([request.method, request.url, request.headers.authorization]);
    if (request.url === '/v1/status') {
      response.end(JSON.stringify({ ok: true, tasks: { running: 1, queued: 0 } }));
      return;
    }
    const ownerProof = managerOwnershipProof(managerToken, current, request.headers['x-taskmaster-nonce']);
    response.end(JSON.stringify({ ...current, ownerProof, ...change }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const args = ['doctor', '--state-dir', root, '--port', String(server.address().port)];
  const ready = await cli(args);
  assert.equal(ready.report.manager.ok, true);
  assert.equal(ready.report.manager.runtimeMatches, true);
  for (const [override, check] of [
    [{ version: '99.0.0' }, 'versionMatches'], [{ runtimeHash: 'changed' }, 'runtimeMatches'],
    [{ apiVersion: API_VERSION + 1 }, 'apiCompatible'], [{ ownerProof: 'forged' }], [{ stateId: true }]
  ]) {
    change = override;
    const { code, report } = await cli(args);
    assert.equal(code, 1);
    assert.equal(report.manager.ok, false);
    if (check) assert.equal(report.manager[check], false);
    else {
      assert.equal(report.manager.state, 'unverified');
      assert.equal(report.manager.version, undefined);
    }
    assert.doesNotMatch(JSON.stringify(report), /secret-fixture-token|ownerProof/u);
  }
  assert.deepEqual(requests, Array(6).fill(['GET', '/v1/health', undefined]));
  change = {};
  const options = { 'state-dir': root, port: String(server.address().port) };
  await assert.rejects(checkUpgradeReady(options, { ...current, pid: current.pid + 1 }), { code: 'MANAGER_OWNER_UNVERIFIED' });
  await assert.rejects(checkUpgradeReady(options, current), { code: 'MANAGER_VERSION_MISMATCH', message: /active task/ });
  assert.deepEqual(requests.slice(6).map(([m, url]) => [m, url]), [
    ['GET', '/v1/health'], ['GET', '/v1/health'], ['GET', '/v1/status']
  ]);
  assert.deepEqual(await readdir(root), ['config.json']);
  assert.equal(await readFile(path.join(root, 'config.json'), 'utf8'), config);
});
