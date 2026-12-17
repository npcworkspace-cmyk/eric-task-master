import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { scrollAgentContainer } from '../src/runtime/agent-scroll-container.mjs';

test('real Chrome scrolls only the pinned grid and reports actual positions despite frozen cells and smooth CSS', { timeout: 15_000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 560 } });
  await page.setContent(`<!doctype html><style>
    body { min-width: 1200px; min-height: 1600px }
    #parent { width:350px; height:190px; overflow:auto }
    #grid, .test-region { width:220px; height:132px }
    #grid { overflow:auto; scroll-behavior:smooth }
    .test-region > div { width:600px; height:380px }
    #grid table { width:800px; height:1050px; table-layout:fixed; border-spacing:0; text-align:left }
    #grid th:first-child { position:sticky; inset-inline-start:0; width:125px; background:white; z-index:1 }
    #clip { overflow:clip } #vertical { overflow-y:auto; overflow-x:clip }
    #vertical > div { width:100% }
  </style>
  <button id="focused">Keep focus</button>
  <div id="parent"><div style="width:650px;height:550px">
    <section id="grid" tabindex="0" aria-label="Orders"><table><tbody><tr id="recycled"><th scope="row" id="identity">A-1</th><td>Item</td></tr></tbody></table></section>
  </div></div>
  <div id="clip" class="test-region"><div></div></div>
  <div id="vertical" class="test-region"><div></div></div>
  <div data-private><div id="private" class="test-region" style="overflow:auto"><div></div></div></div>
  <div data-secret><div id="secret" class="test-region" style="overflow:auto"><div></div></div></div>
  <script>
    const grid = document.querySelector('#grid');
    const row = document.querySelector('#recycled');
    grid.addEventListener('scroll', () => requestAnimationFrame(() => {
      row.firstElementChild.textContent = 'A-' + (1 + Math.floor(grid.scrollTop / 32));
    }));
    document.querySelector('#focused').focus();
  </script>`);
  const grid = page.locator('#grid');
  const outer = () => page.evaluate(() => ({ viewport: [scrollX, scrollY], parent: [document.querySelector('#parent').scrollLeft,
    document.querySelector('#parent').scrollTop], focus: document.activeElement.id }));
  const initial = await outer();

  assert.deepEqual(await scrollAgentContainer(grid, { x: 120, y: 144 }), {
    before: { x: 0, y: 0 }, after: { x: 120, y: 144 }, moved: true,
  });
  // Position settling is bounded for background tabs; virtual rendering has
  // its own observable completion before a caller acts on the new row.
  await page.waitForFunction(() => document.querySelector('#identity').textContent === 'A-5', undefined, { timeout: 2500 });
  assert.deepEqual(await outer(), initial);

  const end = await grid.evaluate(element => ({ x: element.scrollWidth - element.clientWidth, y: element.scrollHeight - element.clientHeight }));
  assert.deepEqual(await scrollAgentContainer(grid, { x: 4000, y: 4000 }), {
    before: { x: 120, y: 144 }, after: end, moved: true,
  });
  assert.deepEqual(await scrollAgentContainer(grid, { x: 35, y: 40 }), { before: end, after: end, moved: false });
  assert.deepEqual(await outer(), initial, 'hitting a grid edge must not scroll parent/document or change focus');

  assert.deepEqual(await scrollAgentContainer(page.locator('#vertical'), { y: 80 }), {
    before: { x: 0, y: 0 }, after: { x: 0, y: 80 }, moved: true,
  });
  for (const selector of ['#clip', '#vertical']) {
    await assert.rejects(scrollAgentContainer(page.locator(selector), { x: 60 }), { code: 'SCROLL_TARGET_NOT_CONTAINER' });
  }
  for (const selector of ['body', 'html', '#private', '#secret']) {
    await assert.rejects(scrollAgentContainer(page.locator(selector), { y: 60 }), { code: 'SCROLL_TARGET_UNSAFE' });
  }
  await assert.rejects(scrollAgentContainer(grid, { y: Infinity }), { code: 'INVALID_CONTAINER_SCROLL' });

  let checks = 0;
  await assert.rejects(scrollAgentContainer(grid, { y: -60 }, { checkCurrent: async () => {
    if (++checks === 2) await grid.evaluate(element => element.replaceWith(element.cloneNode(true)));
  } }), { code: 'STALE_OBSERVATION' });
  assert.equal(await grid.evaluate(element => element.scrollTop), 0, 'a replacement cannot receive a scroll intended for the original node');
  assert.deepEqual(await outer(), initial);
});
