#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startManager } from '../src/manager.mjs';
import { probeProxyRecord } from '../src/runtime/proxy-runtime.mjs';
import { createProxyFixture } from './fixtures/proxy-fixture.mjs';

const execFile = promisify(execFileCallback);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateDir = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-proxy-dashboard-'));
const fixture = await createProxyFixture();
let manager;
let extractions = 0;
const extract = http.createServer((_request, response) => {
  extractions++;
  response.setHeader('content-type', 'text/plain');
  response.end(`${new URL(fixture.record.config.server).hostname}:${new URL(fixture.record.config.server).port}:${fixture.record.config.username}:${fixture.record.config.password}`);
});
await new Promise((resolve, reject) => {
  extract.once('error', reject);
  extract.listen(0, '127.0.0.1', resolve);
});

try {
  manager = await startManager({ port: 0, dataDir: stateDir, taskServiceOptions: {
    proxyProbe: (record, options) => probeProxyRecord(record, { ...options, ipCheckUrl: fixture.ipCheckUrl, geoUrl: fixture.geoUrl })
  } });
  const driver = await manager.taskService.createProfile({ name: 'Dashboard driver' });
  const target = await manager.taskService.createProfile({ name: 'Proxy UI acceptance' });
  const input = {
    baseUrl: manager.baseUrl, driverProfileId: driver.id, profileId: target.id, ip: fixture.ip,
    host: new URL(fixture.record.config.server).hostname,
    port: new URL(fixture.record.config.server).port,
    address: `${new URL(fixture.record.config.server).hostname}:${new URL(fixture.record.config.server).port}:${fixture.record.config.username}:${fixture.record.config.password}`,
    extractUrl: `http://127.0.0.1:${extract.address().port}/extract?key=fixture-key`
  };
  const inputFile = path.join(stateDir, 'ui-input.json');
  await writeFile(inputFile, JSON.stringify(input), { mode: 0o600 });
  const { stdout } = await execFile(process.execPath, [path.join(root, 'src/cli.mjs'),
    'run', path.join(root, 'scripts/fixtures/proxy-dashboard-job.mjs'), '--profile', driver.id,
    '--input', `@${inputFile}`, '--timeout', '120000', '--state-dir', stateDir,
    '--port', String(manager.address.port), '--json'], {
    cwd: root, windowsHide: true, timeout: 150_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '' }
  });
  const records = stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  const task = records.filter((record) => record.task).at(-1)?.task;
  assert.equal(task?.state, 'finished');
  assert.ok(fixture.authentications >= 12, 'all IP and location checks must authenticate through the real proxy fixture');
  assert.equal(extractions, 3, 'two Test extraction calls and one Proxy again call must each extract exactly once; cached network refresh must not extract');
  const reportArtifact = await manager.taskService.readArtifact(task.id, 'proxy-dashboard-report.json');
  const report = JSON.parse(Buffer.from(reportArtifact.data, 'base64').toString('utf8'));
  assert.equal(report.passed, true);
  if (process.env.TASKMASTER_PROXY_DASHBOARD_REPORT_DIR) {
    const destination = path.resolve(process.env.TASKMASTER_PROXY_DASHBOARD_REPORT_DIR);
    await mkdir(destination, { recursive: true });
    for (const name of ['proxy-dashboard-report.json', 'proxy-settings-mobile.png', 'proxy-static-desktop.png', 'proxy-dynamic-desktop.png', 'proxy-verification-desktop.png', 'proxy-card-desktop.png']) {
      const artifact = await manager.taskService.readArtifact(task.id, name, { maxBytes: 4 * 1024 * 1024 });
      await writeFile(path.join(destination, name), Buffer.from(artifact.data, 'base64'));
    }
  }
  console.log(JSON.stringify({ ...report, authentications: fixture.authentications, extractions }));
} catch (error) {
  // Never print the CLI command, inputs, or complete stdout on failure.
  let failedTask;
  try { failedTask = String(error.stdout || '').trim().split(/\r?\n/u).map((line) => JSON.parse(line)).filter((record) => record.task).at(-1)?.task; } catch {}
  const detail = String(failedTask?.error?.message || '').replaceAll(fixture.record.config.username, '[fixture-user]').replaceAll(fixture.record.config.password, '[fixture-password]').replaceAll('fixture-key', '[fixture-key]');
  console.error(JSON.stringify({ passed: false, code: failedTask?.error?.code || 'PROXY_DASHBOARD_ACCEPTANCE_FAILED', ...(detail ? { message: detail } : {}), ...(failedTask?.progress?.message ? { stage: failedTask.progress.message } : {}) }));
  process.exitCode = 1;
} finally {
  await manager?.stop();
  extract.closeAllConnections();
  await new Promise((resolve) => extract.close(resolve));
  await fixture.close();
  const resolvedTemporary = await readFile(path.join(stateDir, 'config.json'), 'utf8').then(() => path.resolve(stateDir), () => null);
  if (resolvedTemporary?.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`) && path.basename(resolvedTemporary).startsWith('taskmaster-proxy-dashboard-')) {
    await rm(resolvedTemporary, { recursive: true, force: true });
  }
}
