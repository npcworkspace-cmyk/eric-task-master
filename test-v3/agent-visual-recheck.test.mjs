import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createAgentPageTools } from '../src/runtime/agent-page-tools.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';

test('real Chrome uses two raster verifications and refuses a repainted or intercepted captured click', { timeout: 25_000 }, async (t) => {
  const chromiumBrowser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await chromiumBrowser.newContext({ viewport: { width: 520, height: 380 } });
  const page = await context.newPage();
  const screenshot = page.screenshot.bind(page);
  let rasters = 0;
  page.screenshot = (...args) => { rasters++; return screenshot(...args); };
  const tools = createAgentPageTools();
  const browser = createFastBrowser({ page, context, pageTools: tools });
  t.after(async () => {
    await browser.dispose();
    await tools.dispose();
    await chromiumBrowser.close();
  });
  const clip = { x: 120, y: 100, width: 120, height: 90 };
  // Fractional layout must not pick up the hover border of the next button.
  await page.setContent('<canvas id="fractional" style="position:absolute;left:15.98px;top:50.25px;width:200px;height:100px"></canvas>');
  const cropped = await tools.capture(page, { target: { selector: '#fractional' } });
  assert.deepEqual([cropped.width, cropped.height], [200, 100]);
  const explicit = await tools.capture(page, { clip: { x: 15.98, y: 50.25, width: 200, height: 100 } });
  assert.deepEqual([explicit.width, explicit.height], [201, 101]);
  for (const [selector, change, errorCode] of [
    ['#area:hover #target', 'background: red', undefined],
    ['#area:hover #target', 'background: blue', 'STALE_CAPTURE_PAINT'],
    ['#area:hover #trap', 'pointer-events: auto', 'CAPTURE_TARGET_MISMATCH']
  ]) {
    await page.mouse.move(0, 0);
    await page.setContent(`<!doctype html><style>
      #area { position: absolute; left: 120px; top: 100px; width: 120px; height: 90px; }
      #target, #trap { position: absolute; inset: 0; }
      #target { background: red; }
      #trap { z-index: 1; pointer-events: none; }
      ${selector} { ${change}; }
    </style><main id="area"><div id="target"></div><div id="trap"></div></main>
    <script>
      window.audit = { entered: 0, targetClicks: 0, trapClicks: 0 };
      document.querySelector('#area').addEventListener('pointerenter', () => { window.audit.entered++; });
      document.querySelector('#target').addEventListener('click', () => { window.audit.targetClicks++; });
      document.querySelector('#trap').addEventListener('click', () => { window.audit.trapClicks++; });
    </script>`);
    const shot = await tools.capture(page, { clip });
    assert.equal(shot.visualCoordinates, true);
    const beforeVerification = rasters;
    const action = { type: 'click', target: { captureId: shot.captureId, x: 40, y: 30 } };
    await browser.validateAction(action);
    if (errorCode) {
      await assert.rejects(browser.act(action), { code: errorCode });
      assert.deepEqual(await page.evaluate(() => window.audit), { entered: 1, targetClicks: 0, trapClicks: 0 },
        'a real pointer reached the area, but no native click landed on either node');
    } else {
      await browser.act(action);
      assert.equal(rasters - beforeVerification, 2, 'count real screenshot operations, excluding the original capture');
      assert.deepEqual(await page.evaluate(() => window.audit), { entered: 1, targetClicks: 1, trapClicks: 0 });
    }
  }
});
