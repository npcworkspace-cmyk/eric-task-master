import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { compactObservation, createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { probeSearch } from '../src/runtime/agent-probe.mjs';
import { createAgentPageTools } from '../src/runtime/agent-page-tools.mjs';

test('reply budgeting measures each row independently, including JSON escapes and continuations', t => {
  const items = Array.from({ length: 200 }, (_, i) => ({
    selector: '#row' + i, ref: 'r' + i, text: 'Quote "\n\\ 你好😀 '.repeat(8)
  }));
  const stringify = JSON.stringify;
  let fullScans = 0;
  t.mock.method(JSON, 'stringify', (value, ...rest) => {
    if (Array.isArray(value?.items)) fullScans++;
    return stringify(value, ...rest);
  });
  const options = { maxItems: 200, maxChars: 24000, offset: 87 };
  const reply = compactObservation({ items, total: 287 }, options);
  assert.ok(reply.items.length > 60 && reply.items.length < 200);
  assert.ok(stringify(reply).length <= options.maxChars);
  assert.equal(reply.continuation.offset, options.offset + reply.items.length);
  assert.equal(reply.omitted.after, items.length - reply.items.length);
  for (const [i, row] of reply.items.entries()) {
    assert.equal(row.text, items[i].text.slice(0, row.textRange.end));
  }
  assert.ok(fullScans <= 2, 'must not serialize previous rows on each append: ' + fullScans);
});

test('entry + overlapping queries share one DOM sample; the next scan rechecks overlays and virtual rows', async t => {
  const chrome = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.setContent('<main data-row-key="a"><button>Explore</button></main>');
  await page.evaluate(() => {
    const hit = Document.prototype.elementFromPoint;
    const walk = Document.prototype.createTreeWalker;
    window.samples = { hit: 0, leaf: 0 };
    Document.prototype.elementFromPoint = function (...args) {
      samples.hit++;
      return hit.apply(this, args);
    };
    Document.prototype.createTreeWalker = function (root, ...args) {
      if (root instanceof HTMLButtonElement) samples.leaf++;
      return walk.call(this, root, ...args);
    };
  });
  const adapter = createFastBrowser({ page, context: page.context() });
  t.after(() => adapter.dispose());
  const read = () => adapter.observe({}, { ...probeSearch({ queries: ['Explore', 'Expl', 'Ex-plore'] }), entry: true });
  const first = await read();
  const ref = first.items.find(i => i.role === 'button').ref;
  assert.equal(first.matches[0].recommended, ref);
  assert.deepEqual(first.matches.map(m => m.candidates[0].ref), [ref, ref, ref]);
  assert.deepEqual(await page.evaluate(() => samples), { hit: 1, leaf: 0 });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;opacity:0"></div>');
  });
  const blocked = await read();
  assert.equal(blocked.matches[0].recommended, undefined);
  assert.equal(blocked.matches[0].candidates[0].pointer, 'covered');
  assert.equal(blocked.matches[0].candidates[0].ref, ref);
  await page.evaluate(() => {
    document.querySelector('div').remove();
    document.querySelector('main').dataset.rowKey = 'b';
  });
  const moved = await read();
  assert.ok(moved.matches[0].recommended);
  assert.notEqual(moved.matches[0].recommended, ref);
  assert.deepEqual(await page.evaluate(() => samples), { hit: 3, leaf: 0 });
});

test('extraction shares protected DOM access, bounds hidden text and reads each heading only once', async t => {
  const chrome = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  const tools = createAgentPageTools({ isPageAllowed: candidate => candidate === page });
  t.after(() => tools.dispose());
  await page.setContent('<main><h1>Intro</h1><h2>First</h2><p>token=sample</p>' +
    '<p>Public<span data-private>Secret</span></p><p>' + '<span hidden>x</span>'.repeat(401) + '</p></main>');
  await page.evaluate(() => {
    const walk = Document.prototype.createTreeWalker;
    window.headings = 0;
    Document.prototype.createTreeWalker = function (node, ...args) {
      if (node instanceof HTMLHeadingElement) headings++;
      return walk.call(this, node, ...args);
    };
    document.querySelector('main').closest = null;
  });
  const result = await tools.extract(page, { mode: 'article', selector: 'main', publicOnly: true });
  assert.equal(result.title, 'Intro');
  assert.equal(result.truncated, true);
  assert.equal(await page.evaluate(() => headings), 2);
  assert.deepEqual(result.records.map(row => row.text),
    ['Intro', 'First', 'token=[REDACTED]', 'Public', '[text omitted: too large]']);
});
