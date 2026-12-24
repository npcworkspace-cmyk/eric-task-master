import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const launch = promisify(execFile);

export async function startMapFixture(t, fixture) {
  const state = await mkdtemp(join(process.platform === 'win32' ? homedir() : tmpdir(), '.etm-map-test-'));
  const records = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith('/record/')) records.push(decodeURIComponent(req.url.slice(8)));
    if (typeof fixture === 'function') return fixture(req, res);
    if (req.url !== '/') return res.writeHead(204).end();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(fixture);
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ERIC_TASK_MASTER_/iu.test(key)));
  let id, started, stopped;
  async function call(args, input, expected) {
    const options = [cli, ...args, '--json', '--state-dir', state, ...(input ? ['--input', JSON.stringify(input)] : [])];
    const result = await launch(process.execPath, options, { windowsHide: true, env, timeout: 45000 }).catch(e => e);
    const data = JSON.parse(result.stdout || result.stderr);
    if ((args[0] === 'open' || args[0] === 'ops' && args[1] === 'begin') && data.id) { id = data.id; stopped = false; }
    if ((args[0] === 'close' && args[1] === id || args[0] === 'ops' && args[1] === 'stop' && args[2] === id) && data.status === 'stopped') stopped = true;
    if (expected !== null) assert.equal(data.error?.code, expected, JSON.stringify(data).slice(0, 900));
    return data;
  }
  const ops = (action, input, error) => call(['ops', action, id], input, error);
  t.after(async () => {
    if (id && !stopped) await ops('stop').catch(() => {});
    server.close();
    if (started) await call(['manager', 'stop']);
    await rm(state, { force: true, recursive: true, maxRetries: 4, retryDelay: 200 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await call(['manager', 'start']);
  started = true;
  await call(['profiles', 'create', 'Map lab']);
  return { url: 'http://127.0.0.1:' + server.address().port + '/', records, call, ops, state };
}
