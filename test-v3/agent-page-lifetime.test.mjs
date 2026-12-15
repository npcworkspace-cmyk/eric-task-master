import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createAgentPageTools } from '../src/runtime/agent-page-tools.mjs';

const events = ['close', 'framenavigated', 'frameattached', 'framedetached'];
const origin = 'https://example.test';
const box = { x: 0, y: 0, width: 640, height: 480 };
function tab() {
  let closed = false;
  return Object.assign(new EventEmitter(), {
    isClosed: () => closed,
    close() { closed = true; this.emit('close'); },
    viewportSize: () => null,
    url: () => origin,
    mainFrame: () => null,
    evaluate: async () => ({ ...box, url: origin, origin, visualScale: 1 }),
    locator: () => ({ evaluateAll: async () => ({ rows: [] }) })
  });
}

test('page tools release closed tabs and viewport sessions during long tasks', async () => {
  const tools = createAgentPageTools();
  let detached = 0, restored = 0;
  const createTab = () => Object.assign(tab(), { context: () => ({ newCDPSession: async () => ({
    send: async method => { if (method === 'Emulation.clearDeviceMetricsOverride') restored++; },
    detach: async () => { detached++; }
  }) }) });
  const live = createTab();
  await tools.viewport(live, box);
  for (let i = 0; i < 1000; i++) {
    const page = createTab();
    page.on('close', () => {});
    await tools.viewport(page, box);
    if (i % 2) await tools.extract(page, { mode: 'table' });
    page.close();
    assert.deepEqual(events.map(name => page.listenerCount(name)), [1, 0, 0, 0]);
    assert.equal(detached, i + 1);
  }
  await tools.dispose();
  assert.deepEqual(events.map(name => live.listenerCount(name)), [0, 0, 0, 0]);
  assert.equal(restored, 1);
  assert.equal(detached, 1001);
});

test('a tab closing during viewport creation cannot resurrect its session', async () => {
  const tools = createAgentPageTools();
  const page = tab();
  let detached = 0;
  page.context = () => ({ newCDPSession: async () => {
    page.close();
    return { detach: async () => { detached++; } };
  } });
  await assert.rejects(tools.viewport(page, box), { code: 'BROWSER_PAGE_UNAVAILABLE' });
  assert.equal(detached, 1);
  await tools.dispose();
  assert.equal(detached, 1);
});

test('detached visual frames are not revisited by session cleanup', async () => {
  const page = tab();
  let frame, cleanups = 0;
  const tools = createAgentPageTools({ frameTools: { resolveFrame: () => frame } });
  for (let i = 0; i < 100; i++) {
    frame = {
      url: page.url, parentFrame: page.mainFrame,
      frameElement: async () => ({ evaluate: async () => box, dispose: async () => {} }),
      evaluate: async (_, options = {}) => {
        if (options.cleanup) cleanups++;
        return { origin: 'null' };
      }
    };
    await assert.rejects(tools.capture(page, { frameId: 'frm_00000000-0000-0000-0000-000000000000' }), { code: 'CAPTURE_FRAME_UNSUPPORTED' });
    if (i < 99) page.emit('framedetached', frame);
  }
  await tools.dispose();
  assert.equal(cleanups, 1);
});
