import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

const laneNames = ['workbuddy', 'deepseek', 'codex']; // Fixture labels, not host identities.
const fixture = fileURLToPath(new URL('../scripts/agent-triad-obstacle-fixture.mjs', import.meta.url));

test('three native Chrome Profiles preserve exact tabs and handle loopback obstacles concurrently', { timeout: 120000 }, async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'etm-triad-obstacle-live-'));
  const child = spawn(process.execPath, [fixture], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  let manager;
  t.after(async () => {
    try { await manager?.stop(); }
    finally {
      child.kill();
      await exit;
      await removeTestTree(state);
    }
  });
  const stdout = createInterface({ input: child.stdout });
  const [hello] = await Promise.race([once(stdout, 'line'), exit.then(() => { throw new Error('Loopback fixture exited before listening'); })]);
  const { baseUrl } = JSON.parse(hello);
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/u);
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const { managerToken } = JSON.parse(await readFile(path.join(state, 'config.json'), 'utf8'));
  async function api(route, body) {
    const response = await fetch(manager.baseUrl + route, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${managerToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(35000)
    });
    const result = await response.json();
    assert.ok(response.ok && result.ok, JSON.stringify(result));
    return result;
  }

  let request = 0;
  async function run(lane, kind, payload = {}, pageId, status = 'confirmed') {
    const { command } = await api(`/v1/operations/${lane.id}/commands?waitMs=30000&detail=full`, {
      commandId: `${lane.name}-${++request}`, kind, payload, ...(pageId ? { pageId } : {})
    });
    assert.equal(command.status, status, JSON.stringify(command));
    return command;
  }
  const batch = (lane, actions, status) => run(lane, 'batch', { actions }, lane.obstacle, status);
  const text = (selector, value) => ({ selector, text: value });
  const read = async (lane, selector, value) => {
    const receipt = await batch(lane, [{ type: 'read', target: { selector } }]);
    assert.equal(receipt.pageId, lane.obstacle);
    assert.equal(receipt.result.actions[0].text, value);
  };
  const click = async (lane, selector, expected, effect) => {
    const receipt = await batch(lane, [{ type: 'click', target: { selector }, expected, ...(effect === undefined ? {} : { effect }) }]);
    assert.equal(receipt.pageId, lane.obstacle);
    assert.equal(receipt.result.actions[0].expectedMatched, true, JSON.stringify(receipt));
  };
  const advance = (lane, step) => click(lane, '#advance', text('#step', `step:${step}`));
  const counts = async () => {
    const response = await fetch(baseUrl + '/status', { redirect: 'error', signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    const { lanes } = await response.json();
    return laneNames.map(name => lanes[name].step);
  };

  // Warm each cold Chrome before the concurrent actions. Starting three
  // executables at once measures CI boot contention, not tab isolation.
  const lanes = [];
  for (const name of laneNames) {
    const { profile } = await api('/v1/profiles', { name: `Native fixture ${name}` });
    const { operation } = await api('/v1/operations?detail=full', {
      goal: `Local controlled fixture lane ${name}`, mode: 'operations', browserSelection: { kind: 'profile', profileId: profile.id },
      authorization: { origins: [baseUrl], allowedActions: ['navigate', 'new-tab', 'read', 'click'] }
    });
    assert.equal(operation.browserSelection.provider, 'chrome');
    const lane = { name, id: operation.id, profileId: profile.id, taskId: operation.taskId, url: `${baseUrl}/lane/${name}` };
    const initial = `${baseUrl}/status`;
    const first = await run(lane, 'batch', { actions: [{ type: 'navigate', effect: false, value: initial, expected: { url: initial } }] });
    const second = await run(lane, 'batch', { actions: [{ type: 'new-tab', effect: false, value: lane.url, expected: { url: lane.url } }] });
    assert.ok(first.pageId && second.pageId && first.pageId !== second.pageId);
    lane.original = first.pageId;
    lane.obstacle = second.pageId;
    const selected = await run(lane, 'select-tab', { pageId: lane.original });
    assert.equal(selected.pageId, lane.original);
    assert.equal(selected.url, initial);
    assert.equal((await run(lane, 'select-tab', { pageId: lane.obstacle })).url, lane.url);
    await read(lane, '#checkpoint', `lane:${name}:ready`);
    await read(lane, '#step', 'step:0');
    lanes.push(lane);
  }
  assert.equal(new Set(lanes.map(lane => lane.profileId)).size, 3);
  assert.equal(new Set(lanes.map(lane => lane.taskId)).size, 3);
  await Promise.all(lanes.map(lane => advance(lane, 1)));
  assert.deepEqual(await counts(), [1, 1, 1]);

  const [obstacles, ...peers] = lanes;
  await run(obstacles, 'viewport', { width: 900, height: 700 }, obstacles.obstacle);
  await run(obstacles, 'observe', { scope: 'main', maxItems: 20, maxChars: 3000 }, obstacles.obstacle);
  for (let step = 2; step <= 4; step++) await advance(obstacles, step);
  await read(obstacles, '#mask-state', 'mask:active');
  await click(obstacles, '#show-popup', { selector: '#notice', state: 'visible' }, false);
  await read(obstacles, '#popup-message', 'popup:workbuddy:4');

  await Promise.all([
    (async () => {
      const { result: image } = await run(obstacles, 'capture', { selector: '#probe' }, obstacles.obstacle);
      assert.ok(image.captureId && image.width > 0 && image.height > 0);
      const refusal = await batch(obstacles, [{ type: 'click', target: { captureId: image.captureId, selector: '#probe',
        x: Math.floor(image.width / 2), y: Math.floor(image.height / 2) }, expected: text('#probe-state', 'probe:1') }], 'stopped');
      assert.equal(refusal.reason, 'CAPTURE_TARGET_MISMATCH', JSON.stringify(refusal));
      await read(obstacles, '#probe-state', 'probe:0');
    })(),
    ...peers.map(async lane => { await advance(lane, 2); await read(lane, '#step', 'step:2'); })
  ]);
  await click(obstacles, '#dismiss-popup', { selector: '#notice', state: 'hidden' }, false);
  await click(obstacles, '#clear-mask', text('#mask-state', 'mask:clear'), false);
  await click(obstacles, '#probe', text('#probe-state', 'probe:1'), false);
  assert.deepEqual(await counts(), [4, 2, 2]);
  await Promise.all(lanes.map(async lane => {
    const { result: tabs } = await run(lane, 'tabs');
    assert.deepEqual(new Set(tabs.map(tab => tab.pageId)), new Set([lane.original, lane.obstacle]));
    assert.equal(tabs.find(tab => tab.pageId === lane.original).url, `${baseUrl}/status`);
    assert.equal(tabs.find(tab => tab.pageId === lane.obstacle).url, lane.url);
  }));
  await Promise.all(lanes.map(async lane => {
    const { result } = await api(`/v1/operations/${lane.id}/actions?detail=full`, { action: 'stop' });
    assert.equal(result.status, 'stopped');
    assert.equal(result.task.state, 'stopped');
  }));
  const profiles = (await api('/v1/profiles')).profiles;
  assert.ok(lanes.every(lane => profiles.find(profile => profile.id === lane.profileId)?.state === 'idle'));
});
