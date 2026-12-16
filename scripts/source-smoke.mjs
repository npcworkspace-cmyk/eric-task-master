#!/usr/bin/env node
// Exercise the checked-out CLI, not a launcher or Manager already on PATH.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { VERSION } from '../src/contracts.mjs';
import { isProcessAlive } from '../src/lib/process-tree.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const execute = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:ERIC_TASK_MASTER_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
const started = Date.now();
const report = { ok: false, version: VERSION };
let stateDir, manager, profile, operationId, deadline = started + 60_000;
const errors = [];

async function call(args, input) {
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error('Source check timed out: ' + args.slice(0, 2).join(' '));
  const { stdout } = await execute(process.execPath, [cli, ...args, '--state-dir', stateDir, '--json',
    ...(input ? ['--input', JSON.stringify(input)] : [])], { windowsHide: true, env, timeout });
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  if (['open', 'see', 'do', 'close'].includes(args[0])) {
    assert.equal(result.state, args[0] === 'close' ? 'closed' : 'ready', result.reason);
    assert.ok(Array.isArray(result.items));
    if (args[0] !== 'open') assert.equal(result.id, operationId);
  }
  return result;
}

const routes = new Map([['/', 'Source ready'], ['/one', 'First record'], ['/two', 'Second record']]);
const hits = [];
const server = createServer((req, res) => {
  if (!routes.has(req.url)) return res.writeHead(404).end();
  hits.push(req.url);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  const controls = req.url === '/' ?
    `<button onclick="document.querySelector('output').textContent='Checked'">Check</button><output>Waiting</output>` : '';
  res.end('<!doctype html><main><h1>' + routes.get(req.url) + '</h1>' + controls + '</main>');
});

try {
  // A Windows project in AppData would also create a persistent user locator.
  const base = process.platform === 'win32' ? homedir() : tmpdir();
  stateDir = await mkdtemp(join(await realpath(base), '.etm-source-smoke-'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  manager = (await call(['manager', 'start'])).manager;
  assert.equal(manager.scope, 'project');
  assert.equal(manager.version, VERSION);
  for (const capability of ['agent.direct', 'agent.changed-read']) assert.ok(manager.capabilities.includes(capability), capability);
  assert.equal(await realpath(manager.stateDirEffective), await realpath(stateDir));
  assert.ok(isProcessAlive(manager.pid));
  profile = (await call(['profiles', 'create', 'Source smoke'])).profile;
  const live = await call(['open', origin + '/', '--profile', profile.id], {
    goal: 'Check the local source fixture', authorization: { origins: [origin], allowedActions: ['navigate', 'read', 'click'] }
  });
  operationId = live.id;
  assert.equal(live.status, 'confirmed', live.reason);
  assert.ok(operationId && live.engineVersion, 'Missing live operation or Chrome version');
  assert.equal(live.browserSelection.provider, 'chrome');
  assert.equal(live.browserSelection.profileId, profile.id);
  assert.equal(live.url, origin + '/');
  assert.ok(live.items.some(item => item.name === 'Source ready' || item.text === 'Source ready'));
  report.chrome = live.engineVersion;
  report.live = live.status;
  const graph = await call(['ops', 'map', operationId]);
  assert.equal(graph.current.commandId, 'open-page');
  assert.equal(graph.states.length, 1);
  assert.equal(graph.current.state, graph.states[0].id);
  report.operationMap = true;
  const { items } = await call(['see', operationId]);
  const ref = label => items.find(item => item.name === label || item.text === label).ref;
  const action = await call(['do', operationId], [['click', ref('Check')], ['read', ref('Waiting'), 'changed']]);
  const changed = action.result.actions.at(-1);
  assert.equal(changed.text, 'Checked');
  assert.equal(changed.changed, true);
  assert.equal(changed.readProof.outcome, 'verified');
  report.changedRead = changed.readProof.outcome;
  const pages = ['/one', '/two'].map(path => ({ url: origin + path, selector: 'h1' }));
  const result = await call(['ops', 'collect', operationId], { key: 'smoke', pages });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(result.records.map(row => row.text), ['First record', 'Second record']);
  assert.deepEqual(hits, [...routes.keys()]);
  report.collected = result.records.length;
} catch (error) {
  errors.push(error);
} finally {
  deadline = Math.min(started + 88_000, Date.now() + 28_000);
  try {
    // A timed-out open may already own a tab. Recover only this fresh Profile.
    if (profile && !operationId) {
      const { sessions } = await call(['ops', 'handoff']);
      if (sessions.length === 1 && sessions[0].profileId === profile.id && !sessions[0].manualLock) {
        operationId = sessions[0].id;
      }
    }
    if (operationId) assert.equal((await call(['close', operationId])).status, 'stopped');
    if (profile) {
      for (;;) {
        const current = (await call(['profiles', 'list'])).profiles.find(p => p.id === profile.id);
        if (current?.state === 'idle' && !current.lease) break;
        if (Date.now() >= deadline - 12_000) throw new Error('Source Profile release not confirmed');
        await sleep(250);
      }
      report.profileReleased = true;
    }
  } catch (error) { errors.push(error); }
  try {
    if (stateDir) {
      assert.equal((await call(['manager', 'stop', '--if-idle'])).state, 'stopped');
      assert.ok(!isProcessAlive(manager?.pid), 'Source Manager still running');
      report.managerStopped = true;
    }
  } catch (error) { errors.push(error); }
  server.close();
  server.closeAllConnections();
}

if (!errors.length) {
  try { await rm(stateDir, { recursive: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) { errors.push(error); }
}
if (errors.length) {
  process.exitCode = 1;
  report.stateDir = stateDir;
  report.errors = errors.map(error => (error.stderr || error.message).trim().slice(0, 500));
} else report.ok = true;
console.log(JSON.stringify({ ...report, elapsedMs: Date.now() - started }));
