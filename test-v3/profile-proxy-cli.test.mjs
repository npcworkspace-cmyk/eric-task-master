import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { resolveProxy } from '../src/lib/profile-proxy.mjs';
import { removeTestTree } from './test-fs.mjs';

const execFile = promisify(execFileCallback);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

test('real CLI supports private-file proxy configuration and card test without inline secrets', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-proxy-cli-'));
  const manager = await startManager({ dataDir: root, port: 0, taskServiceOptions: {
    proxyProbe: async (record) => ({ ...await resolveProxy(record),
      lastCheck: { status: 'ok', ip: '198.51.100.55', country: 'Fixture Country', verification: 'proxy' } })
  } });
  t.after(async () => { await manager.stop(); await removeTestTree(root); });
  const profile = await manager.taskService.createProfile({ name: 'CLI proxy fixture' });
  const inputFile = path.join(root, 'proxy.json');
  await writeFile(inputFile, JSON.stringify({ source: 'static', protocol: 'http', address: 'proxy.example:8080:CLI_PROXY_USER:CLI_PROXY_PASSWORD' }), { mode: 0o600 });
  const run = (args) => execFile(process.execPath, [cli, 'profiles', ...args, '--state-dir', root, '--port', String(manager.address.port), '--json'], {
    windowsHide: true, timeout: 10000, env: { ...process.env, NODE_OPTIONS: '', USERPROFILE: path.join(root, '.agent-home'), HOME: path.join(root, '.agent-home') }
  });
  const configured = await run(['proxy', profile.id, '--input', `@${inputFile}`]);
  assert.equal(JSON.parse(configured.stdout).profile.proxy.enabled, true);
  assert.doesNotMatch(configured.stdout + configured.stderr, /CLI_PROXY_USER|CLI_PROXY_PASSWORD/u);
  const tested = JSON.parse((await run(['proxy-test', profile.id])).stdout);
  assert.equal(tested.profile.proxy.lastCheck.ip, '198.51.100.55');
  assert.equal(tested.profile.proxy.lastCheck.country, 'Fixture Country');
  await assert.rejects(run(['proxy', profile.id, '--input', '{"source":"none"}']), (error) => {
    assert.equal(JSON.parse(error.stderr).error.code, 'PROXY_INPUT_FILE_REQUIRED'); return true;
  });
  await assert.rejects(run(['proxy-rotate', profile.id]), (error) => {
    assert.equal(JSON.parse(error.stderr).error.code, 'PROXY_NOT_DYNAMIC'); return true;
  });
  await writeFile(inputFile, '{bad-json PRIVATE_FILE_SECRET', { mode: 0o600 });
  await assert.rejects(run(['proxy', profile.id, '--input', `@${inputFile}`]), (error) => {
    assert.equal(JSON.parse(error.stderr).error.code, 'INVALID_JSON');
    assert.doesNotMatch(error.stderr, /PRIVATE_FILE_SECRET/u); return true;
  });
});
