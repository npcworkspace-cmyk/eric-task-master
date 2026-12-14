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

test('desktop CLI opens, learns, collects, hands back and releases real Chrome', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eric-live-workflow-'));
  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' });
    res.end('<main><h1>商品目录</h1><p>' + (req.url === '/empty' ? '' : '商品' + req.url) + '</p></main>');
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    server.close();
    await removeTestTree(dir);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://catalog.localhost:' + server.address().port;
  manager = await startManager({ dataDir: dir, port: 0, scope: 'project' });
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const call = async (args, input, exit = 0) => {
    const child = spawn(process.execPath, [cli, ...args, '--state-dir', dir, '--port', String(manager.address.port),
      ...(input !== undefined ? ['--input', '-'] : []), '--json'], { windowsHide: true });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.stdin.end(input === undefined ? '' : '\uFEFF' + JSON.stringify(input));
    const [code] = await once(child, 'close');
    assert.equal(code, exit, out + err);
    return JSON.parse(exit ? err : out);
  };
  const { profile } = await call(['profiles', 'create', '工作浏览器']);
  const open = () => call(['ops', 'open', origin], { goal: '查看商品目录', authorization: { origins: [origin], allowedActions: ['navigate', 'read'] } });
  const learn = async id => {
    const reply = await call(['ops', 'command', id], { kind: 'batch', payload: {
      actions: [{ type: 'read', target: { role: 'heading', name: '商品目录' } }]
    } });
    assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
    return call(['sites', 'learn'], { operationId: id, commandId: reply.commandId });
  };
  const rejected = await call(['ops', 'open', origin], { authorization: { origins: ['https://example.org'] } }, 1);
  assert.equal(rejected.error.code, 'OPEN_OUT_OF_SCOPE');
  assert.equal((await call(['ops', 'handoff'])).sessions.length, 0);
  const first = await open();
  assert.equal(first.status, 'confirmed', JSON.stringify(first));
  assert.equal(first.browserSelection.profileId, profile.id);
  assert.equal(first.browserSelection.provider, 'chrome');
  assert.match(first.engineVersion, /^\d+\./u);
  assert.equal(first.url, origin + '/');
  assert.ok(first.result.observation.items.some(x => x.name === '商品目录' || x.text === '商品目录'));
  const candidate = await learn(first.id);
  assert.equal(candidate.rule.status, 'candidate');
  assert.equal((await learn(first.id)).rule.status, 'candidate');
  await call(['ops', 'stop', first.id]);
  const second = await open();
  const active = await learn(second.id);
  assert.equal(active.rule.status, 'active');
  assert.equal(active.rule.ruleId, candidate.rule.ruleId);
  const handoff = async () => (await call(['ops', 'handoff', second.id])).sessions[0];
  assert.equal((await handoff()).goal, '查看商品目录');
  const plan = { key: 'inspect', pages: ['/one', '/two'].map(p => ({ url: origin + p, selector: 'p' })) };
  const collect = data => call(['ops', 'collect', second.id], data);
  const collected = await collect(plan);
  assert.equal(collected.status, 'completed', JSON.stringify(collected));
  assert.deepEqual(collected.records.map(r => r.text), ['商品/one', '商品/two']);
  assert.deepEqual(await collect(plan), collected);
  assert.deepEqual(hits, ['/', '/', '/one', '/two']);
  const partial = await collect({ key: 'incomplete', pages: ['/three', '/empty', '/never'].map(p => ({ url: origin + p, selector: 'p' })) });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.nextIndex, 1);
  assert.equal(partial.records.length, 1);
  assert.equal(hits.includes('/never'), false);
  const session = await handoff();
  assert.equal(session.taskId, second.taskId);
  assert.equal(session.collectionBlocked.commandId, partial.commandId);
  const live = await call(['ops', 'command', second.id], { kind: 'observe' });
  assert.equal(live.url, origin + '/empty');
  const repeated = await collect({ key: 'rewrite', pages: [{ url: origin + '/never', selector: 'h1' }] });
  assert.equal(repeated.reason, 'LIVE_READ_REQUIRED');
  assert.equal(hits.includes('/never'), false);
  assert.equal((await call(['ops', 'command', second.id], { kind: 'batch', payload: {
    actions: [{ type: 'read', target: { selector: 'h1' } }]
  } })).result.actions[0].text, '商品目录');
  assert.equal((await handoff()).collectionBlocked, undefined);
  assert.equal((await collect({ key: 'remaining', pages: [{ url: origin + '/four', selector: 'p' }] })).status, 'completed');
  const stale = await call(['ops', 'command', second.id], { kind: 'observe', sessionGuard: { taskId: second.taskId, after: session.lastCommandId } }, 1);
  assert.equal(stale.error.code, 'LIVE_SESSION_CHANGED');
  await call(['ops', 'takeover', second.id]);
  assert.equal((await handoff()).next, 'inspect');
  assert.equal((await collect({ ...plan, key: 'blocked' })).status, 'partial');
  await call(['ops', 'stop', second.id]);
  const third = await open();
  assert.ok(third.siteSkills?.some(r => r.ruleId === active.rule.ruleId), JSON.stringify(third));
  const next = await call(['ops', 'command', third.id], { kind: 'batch', payload: {
    actions: [{ type: 'navigate', value: origin + '/details', effect: false }]
  } });
  assert.equal(next.status, 'confirmed', JSON.stringify(next));
  const heading = next.result.observation.items.find(item => item.role === 'heading');
  assert.ok(heading?.ref);
  assert.deepEqual(next.siteSkills?.find(rule => rule.ruleId === active.rule.ruleId)?.currentTarget,
    { role: 'heading', name: '商品目录', ref: heading.ref });
  await call(['ops', 'stop', third.id]);
  assert.equal((await call(['ops', 'handoff'])).sessions.length, 0);
  assert.equal((await call(['profiles', 'list'])).profiles[0].state, 'idle');
});
