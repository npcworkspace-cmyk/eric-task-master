import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

test('native Chrome runs two isolated Profiles in parallel and fences a second task on the same Profile', { timeout: 90_000 }, async (t) => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'eric-agent-concurrency-'));
  const gate = new Map();
  const visits = new Map();
  const maskedTab = 2 + (1337 % 4);
  let maskEntered = 0;
  let peakHeld = 0;
  const site = http.createServer((request, response) => {
    if (request.url === '/mask-entered') { maskEntered++; response.writeHead(204).end(); return; }
    const [, key] = /^\/([AB]-[1-5])$/u.exec(request.url) || [];
    if (!key) { response.writeHead(404).end(); return; }
    const profile = key[0];
    const cookie = request.headers.cookie || '';
    visits.set(key, cookie);
    const complete = () => {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      if (key.endsWith('-1')) response.setHeader('set-cookie', `fixtureProfile=${profile}; Path=/; HttpOnly; SameSite=Strict`);
      response.end(`<!doctype html><title>Page ${key}</title><h1>Page ${key}</h1>` + (key === `A-${maskedTab}` ? `
        <style>
          #probe { position: absolute; top: 180px; left: 150px; width: 160px; height: 90px; }
          #probe button, #mask { position: absolute; inset: 0; }
          #mask { pointer-events: none; z-index: 1; }
          #probe:hover #mask { pointer-events: auto; }
        </style>
        <section id="probe"><button>Fixture click</button><div aria-hidden="true" id="mask"></div></section>
        <output>No click reached either layer</output>
        <script>
          document.querySelector('#probe').addEventListener('pointerenter', () => void fetch('/mask-entered'), { once: true });
          document.querySelector('#probe').addEventListener('click', () => { document.querySelector('output').textContent = 'Click reached a layer'; });
        </script>` : ''));
    };
    // The first browser may not get its response until the other browser has
    // also reached the server. Successful navigations prove real overlap.
    if (key.endsWith('-1')) {
      gate.set(key, complete);
      peakHeld = Math.max(peakHeld, gate.size);
      if (gate.size === 2) {
        for (const send of gate.values()) send();
        gate.clear();
      }
    } else complete();
  });
  let manager;
  t.after(async () => {
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await manager?.stop();
    await removeTestTree(state);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const fixture = `http://parallel-fixture.localhost:${site.address().port}`;
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const { managerToken } = JSON.parse(await readFile(path.join(state, 'config.json'), 'utf8'));
  const api = async (route, body) => {
    const response = await fetch(`${manager.baseUrl}/v1${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${managerToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(24_000)
    });
    const result = await response.json();
    assert.equal(response.ok, true, JSON.stringify(result));
    return result;
  };
  const start = async (profile, goal) => (await api('/operations?detail=full', {
    goal, profileId: profile.id, mode: 'operations', showCursor: false,
    authorization: { origins: [fixture], allowedActions: ['navigate', 'new-tab', 'close-tab', 'read', 'click'] }
  })).operation;
  let sequence = 0;
  const command = async (operation, kind, payload = {}, status = 'confirmed') => {
    const { command: value } = await api(`/operations/${operation.id}/commands?waitMs=20000&detail=full`, {
      commandId: `concurrency-${++sequence}`, kind, payload
    });
    if (value.status !== status) {
      const { operation: current } = await api('/operations/' + operation.id + '?detail=full');
      const owner = (await profiles())[operation.browserSelection.profileId];
      assert.fail(JSON.stringify({ expected: status, value, worker: current.task?.state, cause: current.task?.error?.code,
        delivered: current.commands.find(c => c.commandId === value.commandId)?.delivered, ownerState: owner?.state, leaseTask: owner?.lease?.taskId }));
    }
    return value;
  };
  const batch = (operation, ...actions) => command(operation, 'batch', { actions });
  const tabs = async operation => (await command(operation, 'tabs')).result;
  const stop = operation => api(`/operations/${operation.id}/actions`, { action: 'stop' });
  const profiles = async () => Object.fromEntries((await api('/profiles')).profiles.map(profile => [profile.id, profile]));

  const { profile: profileA } = await api('/profiles', { name: 'Parallel fixture A' });
  const { profile: profileB } = await api('/profiles', { name: 'Parallel fixture B' });
  const [a, b] = await Promise.all([start(profileA, 'Parallel fixture A'), start(profileB, 'Parallel fixture B')]);
  const [firstA, firstB] = await Promise.all([a, b].map((operation, index) =>
    batch(operation, { type: 'navigate', value: `${fixture}/${index === 0 ? 'A' : 'B'}-1`, timeoutMs: 15_000 })));
  assert.equal(peakHeld, 2);
  assert.notEqual(firstA.pageId, firstB.pageId);
  assert.equal(visits.get('A-1'), '');
  assert.equal(visits.get('B-1'), '');
  const [secondA, probeB] = await Promise.all([
    batch(a, { type: 'new-tab', value: `${fixture}/A-2` }),
    batch(b, { type: 'new-tab', value: `${fixture}/B-2` })
  ]);
  assert.equal(visits.get('A-2'), 'fixtureProfile=A');
  assert.equal(visits.get('B-2'), 'fixtureProfile=B');
  const pagesA = [firstA.pageId, secondA.pageId];
  for (const index of [3, 4, 5]) {
    pagesA.push((await batch(a, { type: 'new-tab', value: `${fixture}/A-${index}` })).pageId);
  }
  assert.equal(new Set(pagesA).size, 5);
  const [listedA, listedB] = await Promise.all([tabs(a), tabs(b)]);
  assert.deepEqual(new Set(listedA.map(tab => tab.pageId)), new Set(pagesA));
  assert.deepEqual(new Set(listedB.map(tab => tab.pageId)), new Set([firstB.pageId, probeB.pageId]));
  assert.ok(listedA.every(tab => tab.url.startsWith(`${fixture}/A-`)));
  assert.ok(listedB.every(tab => tab.url.startsWith(`${fixture}/B-`)));
  const wanted = [pagesA[2], pagesA[0], pagesA[3], pagesA[1]];
  const observed = await command(a, 'observe', { pageIds: wanted });
  assert.deepEqual(observed.result.map(page => page.pageId), wanted);
  assert.deepEqual(observed.result.map(page => page.items.find(item => item.role === 'heading')?.name),
    ['Page A-3', 'Page A-1', 'Page A-4', 'Page A-2']);
  const read = (pageId) => ({ type: 'read', pageId, target: { selector: 'h1' } });
  const routed = await batch(a, read(pagesA[0]), read(pagesA[4]), read(pagesA[2]), read(pagesA[1]));
  assert.deepEqual(routed.result.actions.map(action => action.text), ['Page A-1', 'Page A-5', 'Page A-3', 'Page A-2']);
  const refused = await command(a, 'select-tab', { pageId: firstB.pageId }, 'stopped');
  assert.equal(refused.result.code, 'TARGET_NOT_FOUND');

  // While B is still running, arm a visual click in a noninitial tab. Its
  // transparent interceptor becomes active only after pointer movement.
  const maskedPage = pagesA[maskedTab - 1];
  await command(a, 'select-tab', { pageId: maskedPage });
  const capture = await command(a, 'capture', { target: { selector: '#probe' } });
  assert.equal(capture.result.visualCoordinates, true);
  const [occluded, peerRead] = await Promise.all([
    command(a, 'batch', { actions: [{ type: 'click', effect: false,
      target: { captureId: capture.result.captureId, x: 80, y: 45 } }] }, 'stopped'),
    batch(b, read(probeB.pageId))
  ]);
  assert.equal(occluded.result.code, 'CAPTURE_TARGET_MISMATCH');
  assert.equal(peerRead.result.actions[0].text, 'Page B-2');
  const noClick = await batch(a, { type: 'read', pageId: maskedPage, target: { selector: 'output' } });
  assert.equal(noClick.result.actions[0].text, 'No click reached either layer');
  assert.equal(maskEntered, 1, 'the real pointer entered and activated the transparent mask');

  const contender = await start(profileA, 'Independent contender on the same Profile');
  const [{ task: waiting }, occupied] = await Promise.all([api(`/tasks/${contender.taskId}`), profiles()]);
  assert.equal(waiting.state, 'queued', JSON.stringify(waiting));
  assert.equal(occupied[profileA.id].lease.taskId, a.taskId);
  assert.equal(occupied[profileB.id].lease.taskId, b.taskId);
  await batch(a, { type: 'close-tab', pageId: pagesA[1] });
  assert.deepEqual(new Set((await tabs(a)).map(tab => tab.pageId)), new Set(pagesA.filter(pageId => pageId !== pagesA[1])));
  assert.deepEqual(new Set((await tabs(b)).map(tab => tab.pageId)), new Set([firstB.pageId, probeB.pageId]));

  const stopped = await stop(a);
  assert.notEqual(stopped.result?.task?.error?.code, 'TASK_CLEANUP_UNCONFIRMED');
  const [fresh, stillB] = await Promise.all([tabs(contender), batch(b, read(firstB.pageId))]);
  assert.ok(fresh.length > 0 && fresh.every(tab => !pagesA.includes(tab.pageId) && tab.url === 'about:blank'), JSON.stringify(fresh));
  assert.equal(stillB.result.actions[0].text, 'Page B-1');
  assert.equal((await profiles())[profileA.id].lease.taskId, contender.taskId);
  await Promise.all([stop(contender), stop(b)]);
  const released = await profiles();
  for (const profile of [profileA, profileB]) {
    assert.equal(released[profile.id].state, 'idle');
    assert.equal(released[profile.id].lease, undefined);
  }
});
