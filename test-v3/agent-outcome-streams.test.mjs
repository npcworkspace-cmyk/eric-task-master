import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

import { createInterface } from 'node:readline';

test('three independent CLI streams prove only their own records and never replay a click', { timeout: 120000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eric-outcome-streams-'));
  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/hit/')) { hits.push(req.url); return res.writeHead(204).end(); }
    if (!/^\/[123]$/u.test(req.url)) return res.writeHead(404).end();
    const lane = req.url.at(-1);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><title>Lane ${lane}</title>
      <main><h1>Object ${lane}</h1><output>0</output></main>
      <div>${'<p>Unrelated entry</p>'.repeat(590)}</div>
      <button>Inspect ${lane}</button>
      <script>
        let n = 0;
        document.querySelector('button').onclick = e => {
          if (!e.isTrusted) return;
          const id = ++n;
          fetch('/hit/${lane}/' + id);
          setTimeout(() => document.querySelector('output').textContent = String(id), 50);
        };
      </script>`);
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await removeTestTree(dir);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  manager = await startManager({ dataDir: dir, port: 0, scope: 'project' });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const call = async (args, input) => {
    const child = spawn(process.execPath, [cli, ...args, '--state-dir', dir, '--port', String(manager.address.port),
      ...(input ? ['--input', '-'] : []), '--json'], { windowsHide: true });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.stdin.end(input ? JSON.stringify(input) : '');
    const [code] = await once(child, 'close');
    assert.equal(code, 0, out + err);
    return JSON.parse(out);
  };

  const lanes = [1, 2, 3], ops = [];
  for (const lane of lanes) {
    const { profile } = await call(['profiles', 'create', 'Stream QA ' + lane]);
    const op = await call(['ops', 'open', origin + '/' + lane, '--profile', profile.id], {
      goal: 'Check synthetic record ' + lane,
      authorization: { origins: [origin], allowedActions: ['navigate', 'click', 'read'] } });
    assert.equal(op.status, 'confirmed', JSON.stringify(op));
    assert.equal(op.browserSelection.profileId, profile.id);
    ops.push(op);
  }
  const rounds = 6;
  const times = [], sizes = [];
  const streams = ops.map(op => {
    const child = spawn(process.execPath, [cli, 'ops', 'stream', op.id, '--state-dir', dir, '--port', String(manager.address.port), '--json'], { windowsHide: true });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const finished = once(child, 'close');
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    return { close: async () => { child.stdin.end(); const [code] = await finished; assert.equal(code, 0, stderr); },
      send: async body => {
        const start = performance.now();
        child.stdin.write(JSON.stringify(body) + '\n');
        const { value } = await lines.next();
        assert.ok(value, stderr);
        const r = JSON.parse(value);
        assert.equal(r.commandId, body.commandId, value.slice(0, 400));
        assert.equal(r.status, 'confirmed', value.slice(0, 800));
        assert.equal(r.pageId, op.pageId);
        assert.equal(r.url, op.url);
        times.push(Math.round(performance.now() - start));
        sizes.push(value.length);
        return r;
      } };
  });
  try {
    const rows = await Promise.all(streams.map(async ({ send }, i) => {
      const lane = i + 1;
      const seek = await send({ kind: 'find', commandId: 'find-button', payload: { role: 'button', query: 'Inspect ' + lane, exact: true } });
      assert.equal(seek.result.items.length, 1);
      const ref = seek.result.items[0].ref;
      assert.ok(ref);
      return { send, lane, ref };
    }));
    const started = performance.now();
    for (let n = 1; n <= rounds; n++) {
      await Promise.all(rows.map(async ({ send, lane, ref }) => {
        const cmd = { commandId: 'show-' + n, kind: 'browse', payload: {
          actions: [{ type: 'click', target: { ref } }],
          outcome: { id: 'object-' + n, origin, scope: 'main',
            checks: [{ selector: 'h1', text: 'Object ' + lane }, { selector: 'output', text: String(n) }] } } };
        const r = await send(cmd);
        assert.equal(r.result.outcome?.verified, true, JSON.stringify(r));
        assert.deepEqual(r.result.outcome.checks.map(c => c.text), ['Object ' + lane, String(n)]);
        if (n === rounds) assert.deepEqual((await send(cmd)).result.outcome, r.result.outcome);
      }));
    }
    assert.deepEqual(hits.sort(), lanes.flatMap(lane => Array.from({ length: rounds }, (_, i) => '/hit/' + lane + '/' + (i + 1))).sort());
    times.sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ streams: 3, replies: times.length, clicks: hits.length, actionWallMs: Math.round(performance.now() - started),
      p50Ms: times[Math.floor(times.length / 2)], p95Ms: times[Math.ceil(times.length * 0.95) - 1], maxChars: Math.max(...sizes) }));
  } finally {
    await Promise.all(streams.map(s => s.close()));
    for (const op of ops) await call(['ops', 'stop', op.id]);
  }
  assert.ok((await call(['profiles', 'list'])).profiles.every(p => p.state === 'idle'));
});
