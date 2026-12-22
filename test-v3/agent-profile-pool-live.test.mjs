import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

test('CLI opens isolated Chrome pool members and recycles temporary fallback Profiles', { timeout: 110_000 }, async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'etm-pool-live-'));
  const hits = [];
  const site = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    hits.push([req.url, req.headers.cookie]);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'seen=' + req.url.slice(1) + '; Path=/; Max-Age=300; HttpOnly' });
    res.end('<title>Pool fixture</title><button>Inspect local page</button>' +
      '<button>Repeated author</button>'.repeat(11));
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await removeTestTree(state);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const call = async (args, input, expectedError) => {
    const child = spawn(process.execPath, [cli, ...args, '--state-dir', state, '--port', String(manager.address.port),
      ...(input ? ['--input', '-'] : []), '--json'], { windowsHide: true });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.stdin.end(input ? JSON.stringify(input) : '');
    const [code] = await once(child, 'close');
    if (expectedError) { assert.notEqual(code, 0); assert.match(out + err, expectedError); return; }
    assert.equal(code, 0, out + err);
    return JSON.parse(out);
  };
  const pool = ['Test pool A', 'Test pool B'];
  for (const name of pool) await call(['profiles', 'create', name]);
  const open = (page, profileWaitMs = 10000, error) => call(['ops', 'open', origin + '/' + page], {
    profilePool: pool, profileWaitMs, authorization: { origins: [origin], allowedActions: ['navigate', 'read'] }
  }, error);
  const [first, second] = await Promise.all([open('alpha'), open('bravo')]);
  for (const op of [first, second]) {
    assert.equal(op.status, 'confirmed', JSON.stringify(op));
    assert.equal(op.profileDispatch.reason, 'idle');
    assert.equal(op.profileDispatch.poolSize, 2);
    assert.equal(op.browserSelection.provider, 'chrome');
  }
  assert.notEqual(first.browserSelection.profileId, second.browserSelection.profileId);
  assert.equal(hits.filter(([url, cookie]) => ['/alpha', '/bravo'].includes(url) && !cookie).length, 2);
  await open('never', 0, /PROFILE_POOL_BUSY/);
  const pending = open('charlie');
  const until = performance.now() + 5000;
  while ((await call(['status'])).tasks.profilePoolWaiting !== 1) {
    assert.ok(performance.now() < until, 'Expected one waiting pool request');
    await delay(50);
  }
  assert.equal((await call(['status'])).tasks.total, 2);
  await call(['ops', 'stop', first.id]);
  const next = await pending;
  assert.equal(next.status, 'confirmed', JSON.stringify(next));
  assert.equal(next.profileDispatch.reason, 'profile-busy');
  assert.equal(next.browserSelection.profileId, first.browserSelection.profileId);
  assert.equal(hits.some(([url]) => url === '/never'), false);
  assert.equal(hits.filter(([url]) => url === '/charlie').length, 1);
  assert.equal(hits.find(([url]) => url === '/charlie')[1], 'seen=alpha');
  await Promise.all([next, second].map(op => call(['ops', 'stop', op.id])));
  assert.equal((await call(['status'])).tasks.total, 3);
  assert.ok((await call(['profiles', 'list'])).profiles.every(p => p.state === 'idle' && !p.lease));

  const normal = await call(['open', origin + '/default']);
  assert.equal(normal.state, 'ready');
  assert.equal(normal.profileDispatch, undefined);
  const probe = await call(['see', normal.id, 'probe', 'Repeated author']);
  assert.equal(probe.state, 'ready', JSON.stringify(probe));
  assert.equal(probe.result.matches[0].count, 11);
  assert.equal(probe.result.matches[0].ambiguous, true);
  assert.equal(probe.result.matches[0].recommended, undefined);
  const running = (await call(['status', normal.taskId])).task;
  assert.equal(running.state, 'running');
  assert.equal(running.progress.message, 'Waiting for command');

  const temps = await Promise.all(['temp-a', 'temp-b'].map(page => call(['open', origin + '/' + page])));
  const ids = new Set(temps.map(op => op.browserSelection.profileId));
  assert.equal(ids.size, 2);
  assert.ok(!ids.has(normal.browserSelection.profileId));
  for (const temp of temps) {
    assert.equal(temp.state, 'ready');
    assert.deepEqual(temp.profileDispatch, { temporary: true, reason: 'default-profile-busy', signedIn: false });
    await call(['profiles', 'open', temp.browserSelection.profileId], null, /TEMPORARY_PROFILE_RESERVED/);
    await call(['open', origin + '/not-admitted', '--profile', temp.browserSelection.profileId], null, /TEMPORARY_PROFILE_RESERVED/);
  }
  const tempHits = hits.filter(([url]) => url.startsWith('/temp-'));
  assert.equal(tempHits.length, 2);
  assert.ok(tempHits.every(([, cookie]) => !cookie));
  assert.ok(!hits.some(([url]) => url === '/not-admitted'));
  const closed = await Promise.all(temps.map(op => call(['close', op.id])));
  assert.ok(closed.every(reply => reply.state === 'closed'));
  let known = (await call(['profiles', 'list'])).profiles;
  assert.equal(known.length, 2);
  assert.ok(known.some(p => p.id === normal.browserSelection.profileId && p.isDefault && p.lease?.taskId === normal.taskId));
  assert.equal((await call(['close', normal.id])).state, 'closed');
  known = (await call(['profiles', 'list'])).profiles;
  assert.ok(known.every(p => !p.lease));
});
