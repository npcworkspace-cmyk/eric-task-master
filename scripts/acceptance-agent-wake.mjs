// Live loopback performance check. Timings include process launch/JSON I/O;
// a stream round trip also includes the Worker and a durable browser receipt.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { ROOT, parseArgs } from './build/lib.mjs';

const { bundle, scratch } = parseArgs(process.argv.slice(2));
const root = bundle && resolve(bundle);
const node = root ? join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath;
const cli = root ? join(root, 'app', 'src', 'cli.mjs') : join(ROOT, 'src', 'cli.mjs');
const parent = scratch ? resolve(scratch) : tmpdir();
if (scratch) await mkdir(parent, { recursive: true });
const directory = await mkdtemp(join(parent, 'eric-agent-wake-'));
const common = ['--json', '--state-dir', directory];
const options = { windowsHide: true, timeout: 45000 };
const execute = promisify(execFile);
const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end('<h1>目录</h1><p>已读</p>');
});
const timings = {};
async function measure(label, fn) {
  const started = performance.now();
  const result = await fn();
  (timings[label] ??= []).push(Math.round((performance.now() - started) * 10) / 10);
  return result;
}
async function call(...args) {
  const { stdout } = await execute(node, [cli, ...args, ...common], options);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  return result;
}
let operation;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (let i = 0; i < 3; i++) {
    const { manager } = await measure('managerStart', () => call('manager', 'start'));
    assert.ok(manager.capabilities.includes('agent.live-workflow'));
    if (i < 2) await call('manager', 'stop', '--if-idle');
  }
  await call('ops', 'handoff');
  for (let i = 0; i < 11; i++) {
    const reply = await measure('cliHandoff', () => call('ops', 'handoff'));
    assert.deepEqual(reply.sessions, []);
  }
  await call('profiles', 'create', 'Wake fixture');
  const scene = await measure('chromeFirstScene', () => call('ops', 'open', origin, '--goal', '查看目录'));
  operation = scene.id;
  if (scene.status !== 'confirmed') {
    const { sessions: [row] } = await call('ops', 'handoff', operation);
    const { task } = await call('status', scene.taskId);
    console.error({ receipt: scene.status, task: row.taskState, error: task?.error?.code, reason: row.next, message: task?.error?.message });
  }
  assert.equal(scene.status, 'confirmed');
  assert.equal(scene.url, origin + '/');
  const child = spawn(node, [cli, 'ops', 'stream', operation, ...common], options);
  const ended = once(child, 'close');
  child.stderr.pipe(process.stderr);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    for (let i = 0; i <= 15; i++) {
      const commandId = 'wake-' + i;
      const reply = await measure(i ? 'streamTabs' : 'streamFirst', async () => {
        child.stdin.write(JSON.stringify({ kind: 'tabs', commandId }) + '\n');
        const line = await lines.next();
        assert.equal(line.done, false);
        return JSON.parse(line.value);
      });
      assert.equal(reply.commandId, commandId);
      assert.equal(reply.status, 'confirmed');
    }
  } finally {
    child.stdin.end();
    assert.equal((await ended)[0], 0);
  }
  const plan = { key: 'catalog', pages: [{ url: origin + '/1', selector: 'p' }, { url: origin + '/2', selector: 'p' }] };
  const data = await call('ops', 'collect', operation, '--input', JSON.stringify(plan));
  assert.equal(data.status, 'completed');
  assert.deepEqual(data.records.map(row => row.text), ['已读', '已读']);
  await call('ops', 'stop', operation);
  operation = undefined;
  assert.equal((await call('profiles', 'list')).profiles[0].state, 'idle');
} finally {
  server.closeAllConnections();
  server.close();
  if (operation) await call('ops', 'stop', operation);
  await call('manager', 'stop', '--if-idle');
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
const medianMs = Object.fromEntries(Object.entries(timings).map(([key, samples]) =>
  [key, samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)]]));
console.log(JSON.stringify({ ok: true, bundled: Boolean(root), medianMs, timings }));
