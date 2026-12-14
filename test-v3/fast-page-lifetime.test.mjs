import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { createFastCursor } from '../src/runtime/fast-cursor.mjs';

function fixture() {
  const pages = new Set(), events = [];
  const newPage = async () => {
    const page = Object.assign(new EventEmitter(), {
      url: () => 'about:blank',
      isClosed: () => !pages.has(page),
      close: async () => { pages.delete(page); page.emit('close'); },
      evaluate: async () => ({ epoch: 'doc', revision: 1, url: 'about:blank' })
    });
    pages.add(page);
    return page;
  };
  return { context: { pages: () => [...pages], newPage }, onEvent: async event => events.push(event), events };
}

test('continuous tab churn releases browser bindings before session disposal', async t => {
  const runtime = fixture();
  const page = await runtime.context.newPage();
  const browser = createFastBrowser({ page, ...runtime });
  t.after(() => browser.dispose());
  for (let i = 0; i < 1000; i++) {
    await browser.act({ type: 'new-tab' });
    await browser.withoutCursor(async () => {});
    await browser.act({ type: 'close-tab' });
  }
  assert.equal(browser.metrics().pages, 1);
  assert.equal(browser.metrics().attachedPages, 1);
  assert.deepEqual(runtime.events, []);
});

test('a background close removes only our own listeners and does not interrupt the selected page', async t => {
  const runtime = fixture();
  const page = await runtime.context.newPage();
  page.on('close', () => {});
  const browser = createFastBrowser({ page, ...runtime });
  t.after(() => browser.dispose());
  await browser.act({ type: 'new-tab' });
  const selected = await browser.meta();
  await page.close();
  assert.deepEqual(await browser.meta(), selected);
  assert.deepEqual(runtime.events, []);
  assert.deepEqual(['close','dialog','framenavigated'].map(name => page.listenerCount(name)), [1,0,0]);
  await browser.page.close();
  assert.deepEqual(runtime.events.map(event => event.type), ['browser.disconnected']);
  assert.equal(browser.metrics().attachedPages, 0);
});

test('cursor cleanup never scans previously closed pages, even when cursor display is disabled', async () => {
  const { context } = fixture();
  const cursor = createFastCursor();
  const live = await context.newPage();
  let revisits = 0;
  for (let i = 0; i < 100; i++) {
    const page = await context.newPage();
    await cursor.select(page);
    await cursor.without(page, async () => {});
    await page.close();
    page.isClosed = () => { revisits++; return true; };
  }
  await cursor.select(live);
  await cursor.without(live, async () => {});
  await cursor.setEnabled(false);
  await cursor.dispose();
  assert.equal(revisits, 0);
  assert.equal(live.listenerCount('close'), 0);
});
