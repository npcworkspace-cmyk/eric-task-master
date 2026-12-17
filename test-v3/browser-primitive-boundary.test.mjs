import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as playwright from 'playwright';
import { createAgentFrameTools, registerAgentFrameSelector } from '../src/runtime/agent-frame-tools.mjs';
import { assessPageStability } from '../src/runtime/agent-stability.mjs';
import { createAgentNetwork } from '../src/runtime/agent-network.mjs';
import { createFastCursor } from '../src/runtime/fast-cursor.mjs';

const origin = 'http://fixture.test';

test('untouched cursors skip renderer calls even during nested screenshots', async () => {
  let evaluations = 0;
  const page = Object.assign(new EventEmitter(), { evaluate: async () => { evaluations++; } });
  const cursor = createFastCursor();
  await cursor.select(page);
  await cursor.navigation(page);
  await cursor.without(page, async () => {
    await cursor.setEnabled(true);
    await cursor.without(page, async () => {});
    assert.equal((await cursor.point(page, null, { anchor: true })).supported, false);
  });
  await cursor.dispose();
  assert.equal(evaluations, 0);
});

test('capture drops redirected IDs outside the prefix, and removes only its own listeners', async () => {
  let reads = 0, detached = 0;
  const session = Object.assign(new EventEmitter(), {
    send: async name => {
      if (name === 'Network.getResponseBody') reads++;
      return {};
    },
    detach: async () => { detached++; }
  });
  const page = Object.assign(new EventEmitter(), {
    url: () => origin, context: () => ({ newCDPSession: async () => session })
  });
  const other = () => {};
  page.on('close', other);
  const network = createAgentNetwork();
  await network.start(page, { prefix: '/api', pick: ['label'], streams: true, errors: false });
  for (const path of ['/api/public', '/other']) {
    session.emit('Network.requestWillBeSent', { requestId: 'r', request: { url: origin + path, method: 'GET' } });
  }
  session.emit('Network.responseReceived', {
    requestId: 'r', response: { url: origin + '/other', status: 200, mimeType: 'application/json' }
  });
  session.emit('Network.loadingFinished', { requestId: 'r', encodedDataLength: 10 });
  await network.stop();
  await network.stop();
  assert.deepEqual([reads, detached], [0, 1]);
  assert.deepEqual(session.eventNames(), []);
  assert.deepEqual(page.eventNames(), ['close']);
  assert.deepEqual(page.listeners('close'), [other]);
});

test('enumeration takes one frame and permission snapshot; future calls reauthorize every ancestor', t => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    url: () => origin + '/page/' + i + '?token=private',
    parentFrame: () => i ? rows[0] : null, isDetached: () => false
  }));
  let reads = 0, permissions = 0, allowed = [origin];
  const page = Object.assign(new EventEmitter(), {
    frames: () => { reads++; return rows; }, mainFrame: () => rows[0]
  });
  const tools = createAgentFrameTools({ getOrigins: () => { permissions++; return allowed; } });
  t.after(() => tools.dispose());
  const frames = tools.frames(page);
  assert.equal(frames.length, 40);
  assert.deepEqual([reads, permissions], [1, 1]);
  assert.doesNotMatch(JSON.stringify(frames), /private|token/);
  allowed = [];
  assert.throws(() => tools.resolveFrame(page, frames[1]), { code: 'FRAME_ORIGIN_DENIED' });
  assert.deepEqual(tools.frames(page), []);
  allowed = [origin];
  assert.equal(tools.resolveFrame(page, frames[1]), rows[1]);
  page.emit('framenavigated', rows[0]);
  assert.throws(() => tools.resolveFrame(page, frames[1]), { code: 'STALE_FRAME' });
});

test('Chrome: release remote objects once even on failure; revoke deep pins in private subtrees', async t => {
  await registerAgentFrameSelector(playwright);
  const chrome = await playwright.chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    '<main>' + '<button>Public</button>'.repeat(16) +
    '<div data-sensitive><button>Private</button></div></main>' }));
  await page.goto(origin);
  const tools = createAgentFrameTools({ origins: [origin] });
  t.after(() => tools.dispose());
  let fault = false;
  const calls = [];
  const context = page.context();
  const connect = context.newCDPSession.bind(context);
  context.newCDPSession = async target => {
    const session = await connect(target);
    const send = session.send.bind(session);
    session.send = async (method, params) => {
      calls.push({ method, group: params?.objectGroup });
      if (fault && method === 'Runtime.callFunctionOn') throw Error('fixture interrupted');
      return send(method, params);
    };
    return session;
  };
  const scene = await tools.inspect(page);
  assert.equal(scene.items.length, 16);
  assert.doesNotMatch(JSON.stringify(scene), /Private/);
  const resolve = calls.filter(c => c.method === 'DOM.resolveNode');
  const released = () => calls.filter(c => c.method === 'Runtime.releaseObjectGroup').map(c => c.group);
  assert.equal(resolve.length, 16);
  assert.equal(calls.filter(c => c.method === 'Runtime.releaseObject').length, 0);
  assert.ok(resolve.every(c => c.group && c.group === resolve[0].group));
  assert.deepEqual(released(), [resolve[0].group]);
  const pin = scene.items[0];
  assert.equal(await (await tools.locator(page, pin)).innerText(), 'Public');
  fault = true;
  await assert.rejects(tools.inspect(page), { code: 'FRAME_UNAVAILABLE' });
  assert.equal(new Set(released()).size, 2);
  await page.locator('main').evaluate(node => node.setAttribute('data-sensitive', ''));
  await assert.rejects(tools.locator(page, pin), { code: 'STALE_OBSERVATION' });
});

test('Chrome: a large common overlay is measured once per sample, not cached across samples', async t => {
  const chrome = await playwright.chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.setContent('<main style="position:fixed;inset:0;opacity:0"></main>');
  await page.evaluate(() => {
    const main = document.querySelector('main');
    const measure = main.getBoundingClientRect.bind(main);
    window.samples = 0;
    main.getBoundingClientRect = () => { window.samples++; return measure(); };
  });
  const first = await assessPageStability(page, { phase: 'after-navigation' });
  assert.equal(first.state, 'blocked');
  assert.equal(await page.evaluate(() => window.samples), first.samples);
  await page.locator('main').evaluate(main => { main.style.position = 'static'; main.style.opacity = '1'; });
  const second = await assessPageStability(page, { phase: 'after-navigation' });
  assert.equal(second.state, 'stable');
  assert.equal(await page.evaluate(() => window.samples), first.samples + second.samples);
});
