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

test('browse chooses the clear ref, follows a delayed route and never replays a stored click', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eric-browse-live-'));
  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    if (req.url === '/result') return res.end(`<!doctype html><title>Record A</title><h1>Selected A</h1>
      <article id="A"><h2>Alpha</h2><strong>Ready</strong></article>
      <article id="B"><h2>Bravo</h2><strong>Waiting</strong></article>
      <p id="hidden" style="opacity:0">Ready</p><p data-private id="private">Ready</p>
      <p id="nested"><span id="otp">Ready</span></p><p data-sensitive id="guarded">Ready</p>
      <div id="flash">Waiting</div><button id="blink" onclick="const e=document.querySelector('#flash');e.textContent='Ready';setTimeout(()=>e.textContent='Gone',25)">Flash</button>
      <select id="team" onchange="history.replaceState({},'', '?team='+this.value); document.querySelector('h1').textContent='Selected '+this.value">
        <option>A</option><option>B</option>
      </select>
      <button id="noop" onclick="fetch('/noop')">No change</button>
      <button id="load" onclick="fetch('/load'); setTimeout(()=>document.querySelector('#B strong').textContent='Ready',220)">Load</button>`);
    if (req.url !== '/') return res.end();
    res.end(`<!doctype html><title>Catalog</title><main>
      <div style="display:inline-block;position:relative">
        <button onclick="location.assign('/wrong')">Details</button>
        <div style="position:absolute;inset:0;opacity:0" onclick="location.assign('/mask')"></div>
      </div>
      <button id="details">Details</button>
      <script>
        document.querySelector('#details').onclick = event => {
          if (!event.isTrusted) return;
          fetch('/clicked', {keepalive:true});
          setTimeout(() => location.assign('/result'), 150);
        };
      </script>
    </main>`);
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
  const call = async (args, input, error) => {
    const child = spawn(process.execPath, [cli, ...args, '--state-dir', dir, '--port', String(manager.address.port),
      ...(input ? ['--input', '-'] : []), '--json'], { windowsHide: true });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.stdin.end(input ? JSON.stringify(input) : '');
    const [code] = await once(child, 'close');
    if (error) { assert.match(out + err, new RegExp(error)); return; }
    assert.equal(code, 0, out + err);
    return JSON.parse(out);
  };
  const { profile } = await call(['profiles', 'create', 'Browse QA']);
  const op = await call(['ops', 'open', origin], { goal: 'Inspect the catalog',
    authorization: { origins: [origin], allowedActions: ['navigate', 'click', 'read', 'select'] } });
  assert.equal(op.status, 'confirmed', JSON.stringify(op));
  assert.equal(op.browserSelection.profileId, profile.id);
  const items = op.result.observation.items.filter(item => item.name === 'Details');
  assert.deepEqual(items.map(item => item.pointer), ['covered', undefined]);
  const ref = items.find(item => !item.pointer).ref;
  assert.ok(ref);
  const command = { kind: 'browse', commandId: 'open-details-once', payload: {
    actions: [{ type: 'click', target: { ref } }], nextProbe: { queries: ['Load'] } } };
  const send = () => call(['ops', 'command', op.id, '--detail', 'full'], command);
  const reply = await send();
  assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
  assert.equal(reply.result.transition, 'page-changed');
  assert.equal(reply.result.verification.businessResultVerified, false);
  assert.equal(reply.url, origin + '/result');
  assert.equal(reply.pageId, op.pageId);
  assert.equal(reply.result.observation.items.find(item => item.role === 'heading')?.name, 'Selected A');
  assert.equal(reply.result.observation.stability.state, 'stable');
  const [load] = reply.result.observation.matches;
  assert.ok(load.recommended);
  assert.equal(load.candidates.find(item => item.ref === load.recommended).label, 'Load');
  assert.equal((await send()).commandId, reply.commandId);
  const history = await call(['ops', 'get', op.id, '--detail', 'full']);
  const commands = history.commands.filter(c => c.commandId === command.commandId);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].envelope.payload.actions[0].effect, false);
  assert.deepEqual(hits, ['/', '/clicked', '/result']);
  const checks = [{ selector: 'h2', text: 'Bravo' }, { selector: 'strong', text: 'Ready' }];
  const goal = { id: 'stock-B', origin, scope: '#B', checks, timeoutMs: 125 };
  const action = (commandId, selector, outcome, error) => call(['ops', 'command', op.id], {
    kind: 'browse', commandId, payload: { actions: [{ type: 'click', target: { selector } }], outcome }
  }, error);
  const plan = (commandId, outcome, error) => call(['ops', 'command', op.id, '--detail', 'full'], {
    kind: 'plan', commandId, payload: { queries: ['Load'], outcome }
  }, error);
  await call(['ops', 'command', op.id], { kind:'plan', payload:{queries:[], outcome:goal} }, 'INVALID_COMMAND');
  const forecast = await plan('plan-load', { ...goal, timeoutMs: 2000 });
  assert.equal(forecast.result.next, 'inspect-candidate', JSON.stringify(forecast));
  assert.equal(forecast.result.candidate.label, 'Load');
  assert.equal(forecast.result.proof.verified, false);
  await action('weaken-after-plan', '#load', { ...goal, mode: 'state' }, 'OUTCOME_CONFLICT');
  assert.deepEqual(hits, ['/', '/clicked', '/result']);
  const existing = await action('old', '#load', { ...goal, id: 'old', scope: '#A' });
  await plan('change-scope', { ...goal, id: 'old' }, 'OUTCOME_CONFLICT');
  assert.equal(existing.reason, 'OUTCOME_ALREADY_MET', JSON.stringify(existing));
  assert.equal(existing.result.details.dispatched, false);
  const noop = await action('not-done', '#noop', goal);
  assert.equal(noop.reason, 'OUTCOME_UNVERIFIED', JSON.stringify(noop));
  assert.deepEqual(noop.result.details.outcome.checks, [{ matched: true }, { reason: 'different' }]);
  assert.equal((await action('no-change-again', '#noop', goal)).result.progress.remaining, 0);
  assert.equal((await action('loop-stopped', '#noop', goal)).reason, 'NO_PROGRESS');
  await action('weaken', '#load', { ...goal, mode: 'state' }, 'OUTCOME_CONFLICT');
  const done = await action('right-route', '#load', { ...goal, timeoutMs: 2000 });
  assert.equal(done.status, 'confirmed', JSON.stringify(done));
  assert.equal(done.result.outcome.verified, true);
  assert.equal(done.result.outcome.resultMatchedBefore, false);
  assert.deepEqual(done.result.outcome.checks.map(c => c.text), ['Bravo', 'Ready']);
  assert.equal(done.result.verification.businessResultVerified, false);
  const after = await plan('after-load', { ...goal, timeoutMs: 2000 });
  assert.equal(after.result.next, 'existing');
  assert.equal(after.result.proof.verified, false);
  assert.equal(after.result.proof.samples, 3);
  assert.deepEqual((await action('right-route', '#load', { ...goal, timeoutMs: 2000 })).result.outcome, done.result.outcome);
  assert.deepEqual(hits.slice(3), ['/noop', '/noop', '/load']);
  for (const [selector, reason] of [['strong', 'ambiguous'], ['#private', 'restricted'], ['#nested', 'restricted'], ['#guarded', 'restricted'], ['#hidden', 'hidden'], ['#A strong', 'different']]) {
    const outcome = { origin, id: 'negative-' + selector.replace(/\W/g, ''), mode: 'state', timeoutMs: 210,
      checks: [{ selector, text: reason === 'different' ? 'Other' : 'Ready' }] };
    const r = await call(['ops', 'command', op.id], { kind: 'browse', payload: {
      actions: [{ type: 'read', target: { selector: 'h1' } }], outcome } });
    assert.equal(r.reason, 'OUTCOME_UNVERIFIED', JSON.stringify(r));
    assert.equal(r.result.details.outcome.checks[0].reason, reason);
  }
  const flash = await action('brief', '#blink', { id: 'brief', origin, timeoutMs: 240, checks: [{ selector: '#flash', text: 'Ready' }] });
  assert.equal(flash.reason, 'OUTCOME_UNVERIFIED', JSON.stringify(flash));
  const selected = await call(['ops', 'command', op.id], { kind: 'browse', payload: {
    actions: [{ type: 'select', target: { selector: '#team' }, value: 'B', expected: { selector: '#team', value: 'B' } }],
    outcome: { id: 'select-B', origin, checks: [{ selector: 'h1', text: 'Selected B' }] } } });
  assert.equal(selected.result.outcome?.verified, true, JSON.stringify(selected));
  assert.equal(selected.url, origin + '/result?team=B');
  const check = await call(['ops', 'command', op.id], { kind: 'browse', payload: {
    actions: [{ type: 'read', target: { selector: 'h1' } }], verify: [{ url: selected.url }],
    outcome: { id: 'read-team', origin, mode: 'state', checks: [{ selector: 'h1', text: 'Selected B' }] } } });
  assert.equal(check.result.outcome?.samples, 3, JSON.stringify(check));
  assert.equal(check.result.verification.businessResultVerified, false);
  await call(['ops', 'stop', op.id]);
  assert.equal((await call(['profiles', 'list'])).profiles[0].state, 'idle');
});
