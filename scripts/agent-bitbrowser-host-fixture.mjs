import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { managerOwnershipProof, managerStateId, readManagerConfig } from '../src/lib/manager-state.mjs';
import { readStateEndpoint } from '../src/lib/state-directory.mjs';

const configs = {
  workbuddy: { origin: 'https://books.toscrape.com', other: 'deepseek',
    page: (n) => `/catalogue/page-${n}.html`,
    row: (n) => [`ol.row > li:nth-child(${n}) h3 a`, `ol.row > li:nth-child(${n}) .price_color`] },
  deepseek: { origin: 'https://quotes.toscrape.com', other: 'workbuddy',
    page: (n) => `/page/${n}/`,
    row: (n) => [`.quote:nth-of-type(${n}) .author`, `.quote:nth-of-type(${n}) .text`] }
};
const [host, bitId, stateDir, runId] = process.argv.slice(2);
const config = Object.hasOwn(configs, host) && configs[host];
assert.ok(config && /^[A-Za-z0-9_-]{1,96}$/u.test(bitId || '') && path.isAbsolute(stateDir || '') && /^[a-z0-9-]{1,40}$/u.test(runId || ''),
  'Usage: node agent-bitbrowser-host-fixture.mjs workbuddy|deepseek BIT_ID ABSOLUTE_STATE_DIR RUN_ID');
const dir = path.join(stateDir, 'dual-host-evidence', runId);
const output = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const profileId = `bit:${bitId}`;
const report = { host, profileId, runId, startedAt: new Date().toISOString(), pages: [] };
async function localAgentClient() {
  const canonical = await realpath(stateDir);
  const endpoint = await readStateEndpoint(canonical);
  assert.ok(endpoint, 'The isolated Manager was not started by the coordinator');
  const local = await readManagerConfig(path.join(canonical, 'config.json'));
  const nonce = randomUUID();
  const init = await fetch(`${endpoint.baseUrl}/v1/health?nonce=${nonce}`,
    { redirect: 'error', signal: AbortSignal.timeout(5000) });
  const health = await init.json();
  assert.ok(init.ok && health.state === 'ready' && !health.stateChanged && health.pid === endpoint.pid &&
    health.stateDirectoryId === managerStateId(local.stateInstanceId, canonical) &&
    health.ownerProof === managerOwnershipProof(local.managerToken, health, nonce),
  'The isolated Manager identity could not be verified; refusing to send credentials');
  return async (route, body) => {
    const response = await fetch(endpoint.baseUrl + route, {
      redirect: 'error', signal: AbortSignal.timeout(45_000), method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${local.managerToken}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await response.json();
    if (!response.ok || data.ok === false) throw new Error(`${data.error?.code || 'LOCAL_MANAGER_ERROR'}: ${data.error?.message || response.status}`);
    return data.operation ?? data.command ?? data.result ?? data;
  };
}

await mkdir(dir, { recursive: true });
let operation;
let command;
try {
  command = await localAgentClient();
  const input = { goal: `Independent public read-only ${host} QA`, authorization: { origins: [config.origin], allowedActions: ['navigate', 'read'] } };
  operation = await command('/v1/operations?detail=compact', { ...input, mode: 'operations', showCursor: false, profileId });
  assert.match(operation.id || '', /^op_[a-f0-9]+$/u, JSON.stringify(operation));
  report.operationId = operation.id;
  report.taskId = operation.taskId || operation.task?.id;
  output({ host, state: 'started', operationId: operation.id, profileId });
  for (let page = 1; page <= 5; page++) {
    const url = config.origin + config.page(page);
    const startedAt = new Date().toISOString();
    const nav = await command(`/v1/operations/${operation.id}/commands?waitMs=30000&detail=full`, {
      kind: 'batch', commandId: `${host}-nav-${page}`, payload: {
        actions: [{ type: 'navigate', value: url, effect: false, expected: { url } }]
      }
    });
    assert.equal(nav.status, 'confirmed', JSON.stringify(nav));
    assert.equal(nav.url, url);
    const values = await command(`/v1/operations/${operation.id}/commands?waitMs=30000&detail=full`, {
      kind: 'batch', commandId: `${host}-read-${page}`, pageId: nav.pageId, pageVersion: nav.pageVersion,
      payload: { preconditions: [{ url }], actions: [...config.row(1), ...config.row(2)].map((selector) => ({ type: 'read', target: { selector } })) }
    });
    assert.equal(values.status, 'confirmed', JSON.stringify(values));
    assert.equal(values.url, url);
    const fields = values.result.actions.map((item) => item.text);
    assert.equal(fields.length, 4);
    assert.ok(fields.every((text) => typeof text === 'string' && text.trim().length));
    const item = { page, url, startedAt, finishedAt: new Date().toISOString(),
      commands: [nav.commandId, values.commandId], rows: [fields.slice(0, 2), fields.slice(2, 4)] };
    report.pages.push(item);
    output({ host, operationId: operation.id, ...item });
    if (page === 1) {
      await writeFile(path.join(dir, `${host}.ready.json`), JSON.stringify({ operationId: operation.id, profileId }), { flag: 'wx' });
      const until = Date.now() + 150_000;
      for (;;) {
        const peer = await readFile(path.join(dir, `${config.other}.ready.json`), 'utf8').catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (peer) {
          const other = JSON.parse(peer);
          assert.notEqual(other.operationId, operation.id);
          assert.notEqual(other.profileId, profileId);
          break;
        }
        if (Date.now() > until) throw Error('Peer host did not reach the read barrier; no concurrent result');
        await delay(400);
      }
    }
    if (page !== 5) await delay(host === 'workbuddy' ? 1600 : 2600);
  }
} catch (error) {
  report.error = error.message;
} finally {
  if (operation?.id) {
    try {
      const stopped = await command(`/v1/operations/${operation.id}/actions?detail=compact`, { action: 'stop' });
      const profiles = await command('/v1/profiles');
      const binding = profiles.profiles.find((row) => row.selector === profileId);
      report.cleanup = { operationStatus: stopped.status, taskState: stopped.task?.state || stopped.taskState,
        taskError: stopped.task?.error?.code || null, bindingState: binding?.state, hasLease: Boolean(binding?.lease) };
      if (binding?.state !== 'idle' || binding?.lease) report.error ||= 'Profile cleanup unconfirmed';
    } catch (error) { report.error ||= error.message; }
  }
  report.finishedAt = new Date().toISOString();
  report.passed = !report.error && report.pages.length === 5 && report.cleanup?.bindingState === 'idle';
  await writeFile(path.join(dir, `${host}.json`), JSON.stringify(report, null, 2), { flag: 'wx' });
  output({ host, operationId: report.operationId, taskId: report.taskId, passed: report.passed, pages: report.pages.length, cleanup: report.cleanup, error: report.error });
  if (!report.passed) process.exitCode = 1;
}
