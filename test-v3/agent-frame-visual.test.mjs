import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright';
import { createAgentFrameTools } from '../src/runtime/agent-frame-tools.mjs';
import { createAgentPageTools } from '../src/runtime/agent-page-tools.mjs';

test('real cross-origin nested visual capture maps native input and rejects stale/private/foreign hits', { timeout: 60_000 }, async t => {
  let port;
  const url = (host, pathname) => `http://${host}.localhost:${port}${pathname}`;
  const host = (name, pathname) => `<iframe src="${url(name, pathname)}"></iframe>`;
  const server = createServer((request, response) => {
    const common = '<style>html,body{margin:0;background:white}iframe{display:block;border:0}#overlay{position:absolute;inset:0;z-index:9;background:transparent}</style>';
    const pages = {
      '/main': `${common}<style>iframe{margin:24px;width:450px;height:280px}</style>${host('visual-outer', '/outer')}<div id="overlay" hidden></div>`,
      '/outer': `${common}<style>iframe{margin:16px;width:360px;height:220px}</style>${host('visual-leaf', '/leaf')}`,
      '/leaf': `${common}<style>canvas{display:block}#private{width:100px;height:36px;background:fuchsia}iframe{position:absolute;top:0;left:220px;width:100px;height:58px}</style>
        <style id="hit-rule">#interceptor{position:absolute;inset:0;pointer-events:none}</style>
        <canvas width="190" height="92"></canvas><div id="overlay" hidden></div><div id="interceptor"></div><div data-private id="private">Synthetic private marker</div>
        ${host('visual-foreign', '/foreign')}<output id="count">0</output><div style="height:900px"></div>
        <script>const ink=document.querySelector('canvas'); const count=document.querySelector('output');
          globalThis.paint = color => { const c=ink.getContext('2d'); c.fillStyle=color; c.fillRect(0,0,190,92); }; paint('#1a9850');
          ink.addEventListener('click',event=>{if(event.isTrusted)count.textContent=Number(count.textContent)+1;});</script>`,
      '/foreign': `<body style="margin:0;background:fuchsia"><p>Unapproved fixture text</p></body>`,
    };
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html>${pages[request.url] ?? ''}`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  port = server.address().port;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--site-per-process'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 820, height: 560 }, deviceScaleFactor: 1.25 });
  await page.goto(url('visual-main', '/main'));

  let origins = [['visual-main', '/main'], ['visual-outer', '/outer'], ['visual-leaf', '/leaf']].map(([name, pathname]) => new URL(url(name, pathname)).origin);
  const frameTools = createAgentFrameTools({ getOrigins: () => origins });
  const tools = createAgentPageTools({ frameTools });
  t.after(async () => { await tools.dispose(); frameTools.dispose(); });
  const lookup = (name) => frameTools.frames(page).find(frame => new URL(frame.origin).hostname === `${name}.localhost`);
  const { frameId } = lookup('visual-leaf');
  assert.equal(lookup('visual-foreign'), undefined);
  const leaf = page.frame({ url: url('visual-leaf', '/leaf') });
  const take = () => tools.capture(page, { frameId });
  const makePoint = (capture, x = 36, y = 34) => ({ frameId, captureId: capture.captureId, x, y });

  const shot = await take();
  assert.equal(shot.visualCoordinates, true);
  assert.equal(shot.frameId, frameId);
  const rgb = await page.evaluate(async data => {
    const pic = new Image(); pic.src = `data:image/jpeg;base64,${data}`; await pic.decode();
    const canvas = document.createElement('canvas'); canvas.width = pic.width; canvas.height = pic.height;
    const ctx = canvas.getContext('2d'); ctx.drawImage(pic, 0, 0);
    return [[36,34], [70,110], [250,20]].map(([x,y]) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3)));
  }, shot.data);
  assert.ok(rgb[0][1] > 100 && rgb[0][0] < 80, `target is really visible in frame capture: ${rgb}`);
  assert.ok(rgb.slice(1).every(pixel => pixel.every(channel => channel > 220)), `private and foreign pixels are absent: ${rgb}`);
  const maskedTop = await tools.capture(page, { clip: { ...shot.clip, width: 60, height: 60 } });
  const topPixel = await page.evaluate(async data => {
    const pic = new Image(); pic.src = `data:image/jpeg;base64,${data}`; await pic.decode();
    const canvas = document.createElement('canvas'); canvas.width = pic.width; canvas.height = pic.height;
    const ctx = canvas.getContext('2d'); ctx.drawImage(pic, 0, 0);
    return Array.from(ctx.getImageData(36, 34, 1, 1).data.slice(0, 3));
  }, maskedTop.data);
  assert.ok(topPixel.every(channel => channel < 80), `unscoped image masks even approved embedded pixels: ${topPixel}`);
  const current = await take();
  const { x, y } = await tools.resolvePoint(page, makePoint(current));
  await page.mouse.click(x, y);
  assert.equal(await leaf.locator('#count').textContent(), '1');

  await page.evaluate(() => {
    const host = document.createElement('section'); document.body.append(host);
    const input = document.createElement('input'); input.type = 'password'; input.value = 'Synthetic only';
    host.attachShadow({ mode: 'closed' }).append(input);
  });
  await assert.rejects(tools.capture(page), { code: 'CAPTURE_MASK_UNAVAILABLE' });
  await page.locator('section').evaluate(node => node.remove());
  await assert.rejects(tools.resolvePoint(page, { ...makePoint(shot), frameId: undefined }), { code: 'INVALID_CAPTURE_POINT' });
  const privateCapture = await take();
  await assert.rejects(tools.resolvePoint(page, makePoint(privateCapture, 70, 110)), { code: 'CAPTURE_TARGET_MISMATCH' });
  await assert.rejects(tools.resolvePoint(page, makePoint(privateCapture, 250, 20)), { code: 'CAPTURE_TARGET_MISMATCH' });

  const outerBlocked = await take();
  await page.locator('#overlay').evaluate(node => { node.hidden = false; });
  await assert.rejects(tools.resolvePoint(page, makePoint(outerBlocked)), { code: 'CAPTURE_TARGET_MISMATCH' });
  await page.locator('#overlay').evaluate(node => { node.hidden = true; });
  const blocked = await take();
  await leaf.locator('#overlay').evaluate(node => { node.hidden = false; });
  await assert.rejects(tools.resolvePoint(page, makePoint(blocked)), { code: 'STALE_CAPTURE' });
  await leaf.locator('#overlay').evaluate(node => { node.hidden = true; });
  const geometryOnly = await take();
  await leaf.locator('#hit-rule').evaluate(node => { node.sheet.cssRules[0].style.pointerEvents = 'auto'; });
  await assert.rejects(tools.resolvePoint(page, makePoint(geometryOnly)), { code: 'CAPTURE_TARGET_MISMATCH' });
  await leaf.locator('#hit-rule').evaluate(node => { node.sheet.cssRules[0].style.pointerEvents = 'none'; });

  // Only the first unmasked frame after the raster reveals the interceptor.
  // A final DOM check made before the surface is restored would miss it.
  const restoring = await take();
  await leaf.evaluate(() => {
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = callback => raf.call(window, time => {
      if (!document.adoptedStyleSheets.length) {
        window.requestAnimationFrame = raf;
        document.querySelector('#hit-rule').sheet.cssRules[0].style.pointerEvents = 'auto';
      }
      callback(time);
    });
  });
  await assert.rejects(tools.resolvePoint(page, makePoint(restoring)), { code: 'CAPTURE_TARGET_MISMATCH' });
  assert.equal(await leaf.evaluate(() => document.elementFromPoint(36, 34).id), 'interceptor');
  await leaf.locator('#hit-rule').evaluate(node => { node.sheet.cssRules[0].style.pointerEvents = 'none'; });
  const repainted = await take();
  await leaf.evaluate(() => paint('#8844aa'));
  await assert.rejects(tools.resolvePoint(page, makePoint(repainted)), { code: 'STALE_CAPTURE_PAINT' });

  const beforeScroll = await take();
  await leaf.evaluate(() => scrollTo(0, 30));
  await assert.rejects(tools.resolvePoint(page, makePoint(beforeScroll)), { code: 'STALE_CAPTURE' });
  await leaf.evaluate(() => {
    scrollTo(0, 0);
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = callback => {
      window.requestAnimationFrame = raf;
      window.captureFlushed = !document.adoptedStyleSheets.length;
      return raf.call(window, callback);
    };
  });

  const beforePrivateOwner = await take();
  assert.equal(await leaf.evaluate(() => window.captureFlushed), true, 'flush the leaf before masking');
  await page.locator('body').evaluate(node => { node.setAttribute('data-private', ''); });
  await assert.rejects(take(), { code: 'CAPTURE_FRAME_UNSUPPORTED' });
  await assert.rejects(tools.resolvePoint(page, makePoint(beforePrivateOwner)), { code: 'CAPTURE_TARGET_MISMATCH' });
  await page.locator('body').evaluate(node => node.removeAttribute('data-private'));
  const beforeInvisibleOwner = await take();
  await page.locator('iframe').evaluate(node => { node.style.opacity = '0'; });
  await assert.rejects(tools.resolvePoint(page, makePoint(beforeInvisibleOwner)), { code: 'CAPTURE_TARGET_MISMATCH' });
  await page.locator('iframe').evaluate(node => { node.style.opacity = '1'; });
  assert.equal(await leaf.locator('#count').textContent(), '1');

  const expired = await take();
  const previouslyAllowed = origins;
  origins = origins.slice(0, 2);
  await assert.rejects(tools.resolvePoint(page, makePoint(expired)), { code: 'FRAME_ORIGIN_DENIED' });
  origins = previouslyAllowed;
  await leaf.evaluate(() => { const el = document.createElement('section'); document.body.append(el); el.attachShadow({ mode: 'closed' }).textContent = 'Cannot safely mask closed content'; });
  await assert.rejects(take(), { code: 'CAPTURE_MASK_UNAVAILABLE' });
  await leaf.locator('section').evaluate(node => node.remove());
  const oldDocument = await take();
  await leaf.goto(url('visual-leaf', '/leaf'));
  await assert.rejects(tools.resolvePoint(page, makePoint(oldDocument)), { code: 'STALE_FRAME' });
  assert.equal(await leaf.locator('#count').textContent(), '0');
});
