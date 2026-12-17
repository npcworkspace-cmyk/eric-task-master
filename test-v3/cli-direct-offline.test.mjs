import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { API_VERSION, VERSION } from '../src/contracts.mjs';
import { directHelp } from '../src/lib/direct-command.mjs';
import { removeTestTree } from './test-fs.mjs';

const run = promisify(execFile);
const source = fileURLToPath(new URL('../src', import.meta.url));

// Missing modules catch accidental eager imports even on Node 22.0.
async function fixture(t, offline = true) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-direct-'));
  t.after(() => removeTestTree(root));
  const exclude = new Set(['manager', 'manager-lock', 'state-upgrade', 'runtime-identity',
    'map-plan', 'map-runner', 'map-service', 'agent-intent', 'agent-explore', 'plan-cli',
    ...(offline ? ['state-directory', 'manager-state', 'process-tree', 'json-store'] : [])]);
  await cp(source, path.join(root, 'src'), {
    recursive: true, filter: file => !exclude.has(path.basename(file, '.mjs'))
  });
  return { root, cli: (...args) => run(process.execPath, ['src/cli.mjs', ...args], {
    cwd: root, windowsHide: true, timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: '', ERIC_TASK_MASTER_HOME: root }
  }) };
}

test('short help exposes four steps; full and gesture help work without state or Manager', async t => {
  const { cli } = await fixture(t);
  const { stdout } = await cli('--help');
  assert.deepEqual([...stdout.matchAll(/^  taskmaster (\w+)/gmu)].map(m => m[1]), ['open', 'see', 'do', 'close']);
  assert.match(stdout, /state=ready/u);
  assert.match(stdout, /taskmaster help all/u);
  const all = (await cli('help', 'all')).stdout;
  for (const phrase of ['run JOB.mjs', '--show-window', 'manager start', 'ops collect', 'ops bind-bit', 'sites list', '--detail full'])
    assert.ok(all.includes(phrase), phrase);
  for (const topic of ['do', 'see']) {
    const output = (await cli(topic, '--help', '--json')).stdout;
    assert.deepEqual(JSON.parse(output), { topic, usage: directHelp[topic] });
  }
});

test('direct argument errors fail closed and keep only an identified session id', async t => {
  const { cli } = await fixture(t);
  for (const [args, code, id] of [
    [['--json', 'see', 'op_A', '--input', '{}', '--input', '{}'], 'DUPLICATE_OPTION', 'op_A'],
    [['do', 'op_B', 'invalid'], 'INVALID_GESTURE', 'op_B'],
    [['open', 'op_not_a_url', '--profile', 'x', '--profile', 'y'], 'DUPLICATE_OPTION'],
    [['close', 'invalid'], 'OPERATION_REQUIRED']
  ]) {
    const error = await cli(...args).catch(e => e);
    assert.equal(error.code, 1);
    const reply = JSON.parse(error.stderr);
    assert.equal(reply.error.code, code);
    assert.equal(reply.state, 'blocked');
    assert.equal(reply.id, id);
    assert.deepEqual(reply.items, []);
    assert.equal(reply.doNotReplay, undefined);
  }
});

test('one failed dispatch preserves evidence without loading startup code or replaying', async t => {
  const { root, cli } = await fixture(t, false);
  await writeFile(path.join(root, 'config.json'), JSON.stringify({ managerToken: 'x'.repeat(48) }));
  const sent = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/health') return res.end(JSON.stringify({
      service: 'eric-task-master', version: VERSION, apiVersion: API_VERSION,
      capabilities: ['operations.durable', 'agent.direct']
    }));
    let body = '';
    for await (const chunk of req) body += chunk;
    sent.push(JSON.parse(body));
    res.writeHead(503).end(JSON.stringify({ error: { code: 'REPLY_LOST', message: 'token=hidden' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const error = await cli('do', 'op_A', 'click', 'r1', '--state-dir', root, '--port', String(server.address().port)).catch(e => e);
  assert.equal(error.code, 1);
  assert.equal(sent.length, 1, error.stderr);
  const reply = JSON.parse(error.stderr);
  assert.equal(reply.id, 'op_A');
  assert.equal(reply.state, 'uncertain');
  assert.equal(reply.doNotReplay, true);
  assert.deepEqual(reply.items, []);
  assert.ok(sent[0].commandId && reply.nextAction.includes(sent[0].commandId));
  assert.equal(reply.error.details.commandId, sent[0].commandId);
  assert.equal(reply.commandId, sent[0].commandId);
  assert.doesNotMatch(error.stderr, /hidden/u);
});
