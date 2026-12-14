import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createAgentPageTools } from '../src/runtime/agent-page-tools.mjs';
import { createFastCursor } from '../src/runtime/fast-cursor.mjs';

test('page tools operate only on bounded, authorized fixture pages', { timeout: 45_000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const other = await context.newPage();
  const tools = createAgentPageTools({ isPageAllowed: candidate => [page, other].includes(candidate) });
  const sensitive = 'sample-not-a-real-secret';
  await page.setContent(`<!doctype html><base href="https://fixture.test/">
    <main><h1>Fixture article</h1><p>Visible <strong>story</strong></p><p>token=${sensitive}</p><h2>More</h2>
    <p aria-hidden="true">hidden story</p><p data-sensitive>${sensitive}</p>
    <div class="card"><a href="https://fixture.test/one?session=${sensitive}#secret">One</a></div>
    <div class="card" hidden><a>Hidden</a></div><div class="card"><a href="javascript:void(0)">Two</a></div>
    <table><caption>Quarterly results</caption><thead><tr><th id="product" rowspan="2" scope="col">Product</th><th colspan="2" scope="colgroup">Sales</th></tr>
    <tr><th>Q1</th><th>Q2</th></tr></thead><tbody><tr><th scope="row">Desk</th><td headers="product">10</td><td>12</td></tr></tbody></table>
    <input type="password" value="${sensitive}"><button id="hit">Ready</button><div style="height:2000px"></div></main>`);

  await t.test('row, table, and article extraction preserves structure, protects secrets and paginates', async () => {
    const fields = [{ name: 'name', selector: 'a' }, { name: 'link', selector: 'a', attribute: 'href' }];
    const first = await tools.extract(page, { mode: 'rows', selector: '.card', fields, maxRows: 1 });
    assert.deepEqual(first.records, [{ name: 'One', link: 'https://fixture.test/one' }]);
    assert.equal(first.matched, 3);
    assert.equal(first.truncated, true);
    const second = await tools.extract(page, { mode: 'rows', selector: '.card', fields, offset: first.nextOffset });
    assert.deepEqual(second.records, [{ name: 'Two', link: null }]);
    const table = await tools.extract(page, { mode: 'table' });
    assert.equal(table.caption, 'Quarterly results');
    assert.deepEqual(table.records[0], { section: 'thead', cells: [
      { text: 'Product', id: 'product', header: true, scope: 'col', rowSpan: 2, colSpan: 1 },
      { text: 'Sales', header: true, scope: 'colgroup', rowSpan: 1, colSpan: 2 }
    ] });
    assert.deepEqual(table.records[2].cells[1], { text: '10', header: false, rowSpan: 1, colSpan: 1, headers: 'product' });
    const article = await tools.extract(page, { mode: 'article' });
    assert.equal(article.title, 'Fixture article');
    assert.deepEqual(article.records, [{ type: 'heading', level: 1, text: 'Fixture article' }, { type: 'text', text: 'Visible story' },
      { type: 'text', text: 'token=[REDACTED]' }, { type: 'heading', level: 2, text: 'More' }]);
    assert.equal(JSON.stringify({ article, first, second }).includes(sensitive), false);
    await assert.rejects(tools.extract(page, { mode: 'rows', selector: '.card', fields: [{ name: 'password', attribute: 'value' }] }), { code: 'INVALID_PAGE_TOOL' });
    await assert.rejects(tools.extract(page, { mode: 'rows', selector: '.card', fields: [{ name: 'name', attribute: 'value' }] }), { code: 'INVALID_PAGE_TOOL' });
    const forbidden = await context.newPage();
    await assert.rejects(tools.extract(forbidden, { mode: 'article' }), { code: 'BROWSER_PAGE_UNAVAILABLE' });
    await forbidden.close();
  });

  await t.test('public article ignores global site branding only for a uniquely titled main region', async () => {
    await other.setContent('<header><h1>Brand</h1></header><main><h2>Collection</h2><p>Useful description</p></main>');
    const args = {mode:'article',selector:'body'};
    assert.equal((await tools.extract(other,args)).title,'Brand');
    const main = await tools.extract(other,{...args,publicOnly:true});
    assert.equal(main.title,'Collection');
    assert.equal(main.landmark,'main');
    assert.equal(main.records.length,2);
    await other.setContent('<title>Visit | Brand</title><h1>Visit</h1><main><h2>Introduction</h2><p>Hours</p></main>');
    const outside=await tools.extract(other,{...args,publicOnly:true});
    assert.equal(outside.records[0].text,'Visit');
    assert.equal(outside.records[0].level,1);
    await other.setContent('<nav>'+ '<li>More</li>'.repeat(75) +'</nav><h1>Schedule</h1><p>Open all year</p>');
    const early=await tools.extract(other,{...args,publicOnly:true,maxRows:8});
    assert.equal(early.records[0].text,'Schedule');
    await other.setContent('<main><h1 style="text-transform:uppercase">Visitor services</h1><p>Hours</p></main>');
    assert.equal((await tools.extract(other,{...args,publicOnly:true})).records[0].text,'VISITOR SERVICES');
    assert.equal((await tools.extract(other,args)).records[0].text,'Visitor services');
    await other.setContent('<main><h1>Trails</h1><article><h2>North loop</h2><p>Lake</p></article>'+
      '<article><p>Not the lake</p></article><section><h2>South loop</h2><p>Forest</p></section></main>');
    const segments=await tools.extract(other,{...args,publicOnly:true,offset:2});
    assert.deepEqual(segments.records.map(r=>r.section),['North loop',undefined,undefined,'South loop']);
    assert.equal((await tools.extract(other,args)).records.some(r=>r.section),false);
    await other.setContent('<main><h1>Guide</h1><nav>'+ '<li>Menu item</li>'.repeat(280) +
      '</nav><h2>Local preview</h2><pre><code>tool serve --port 1234</code></pre>'+
      '<pre data-private>secret</pre><p>Paragraph</p></main>');
    const samples=await tools.extract(other,{...args,publicOnly:true});
    assert.equal(samples.records.length,4);
    assert.deepEqual(samples.records[2],{type:'text',example:true,text:'tool serve --port 1234',section:'Local preview'});
    await other.setContent('<main><ol><li><p>Build a report:</p><pre>tool report</pre></li>'+
      '<li><pre>tool reset</pre></li><li><p data-private>hidden:</p><pre>tool check</pre></li></ol></main>');
    const snippets=await tools.extract(other,{...args,publicOnly:true,offset:1});
    assert.deepEqual(snippets.records.filter(r=>r.example).map(r=>r.section),['Build a report:',undefined,undefined]);
    await other.setContent('<main><nav><p>Menu only</p></nav></main>');
    assert.deepEqual((await tools.extract(other,{...args,publicOnly:true})).records,[]);
  });

  await t.test('public shell: collect only after the second render and never include drawer text', async()=>{
    await other.setContent('<main><h1>Guide</h1><aside role="dialog"><p>Unrelated</p></aside></main>');
    await other.evaluate(()=>{
      const root=document.querySelector('main');
      setTimeout(()=>root.insertAdjacentHTML('beforeend','<p>Loading contents</p>'),30);
      setTimeout(()=>root.lastChild.textContent='Current result',125);
    });
    await tools.waitForBody(other,other.url());
    const data=await tools.extract(other,{mode:'article',selector:'body',publicOnly:true});
    assert.deepEqual(data.records.map(r=>r.text),['Guide','Current result']);
  });

  await t.test('CSS image pixels are explicitly bound to task page, document, viewport and hit', async () => {
    const { x, y, width, height } = await page.locator('#hit').boundingBox();
    const point = { x: x + width / 2, y: y + height / 2, selector: '#hit' };
    const cursor = createFastCursor({ enabled: true });
    tools.setCursorKey(cursor.key);
    await cursor.point(page, page.locator('#hit'));
    const shot = await cursor.without(page, () => tools.capture(page));
    t.after(() => cursor.dispose());
    assert.equal(shot.mimeType, 'image/jpeg');
    assert.deepEqual([...Buffer.from(shot.data, 'base64').subarray(0, 2)], [255, 216]);
    assert.deepEqual({ width: shot.width, height: shot.height }, { width: 800, height: 600 });
    const input = await page.locator('input[type="password"]').boundingBox();
    const image = await page.evaluate(async ({ data, box }) => {
      const picture = new Image(); picture.src = `data:image/jpeg;base64,${data}`; await picture.decode();
      const canvas = document.createElement('canvas'); canvas.width = picture.width; canvas.height = picture.height;
      const drawing = canvas.getContext('2d'); drawing.drawImage(picture, 0, 0);
      const pixel = drawing.getImageData(box.x + box.width / 2, box.y + box.height / 2, 1, 1).data;
      return { width: picture.naturalWidth, height: picture.naturalHeight, rgb: Array.from(pixel).slice(0, 3) };
    }, { data: shot.data, box: input });
    assert.deepEqual({ width: image.width, height: image.height }, { width: 800, height: 600 });
    assert.ok(image.rgb.every(channel => channel < 80), `Password control is masked in the actual image: ${image.rgb}`);
    const checkPoint = { ...point, captureId: shot.captureId };
    assert.deepEqual(await tools.resolvePoint(page, checkPoint), { x: point.x, y: point.y });
    await assert.rejects(tools.resolvePoint(page, { ...checkPoint, x: 801 }), { code: 'INVALID_CAPTURE_POINT' });
    await assert.rejects(tools.resolvePoint(page, { ...checkPoint, selector: 'h1' }), { code: 'CAPTURE_TARGET_MISMATCH' });
    await assert.rejects(tools.resolvePoint(other, checkPoint), { code: 'STALE_CAPTURE' });
    await page.evaluate(() => scrollTo(0, 100));
    await assert.rejects(tools.resolvePoint(page, checkPoint), { code: 'STALE_CAPTURE' });
    await page.evaluate(() => scrollTo(0, 0));
    const painted = await tools.capture(page);
    await page.locator('#hit').evaluate(button => { button.outerHTML = '<button id="hit">Replacement</button>'; });
    await assert.rejects(tools.resolvePoint(page, { ...point, captureId: painted.captureId }), { code: 'STALE_CAPTURE' });
    const beforeResize = await tools.capture(page);
    assert.deepEqual(await tools.viewport(page, { width: 640, height: 480 }), { width: 640, height: 480, requested: { width: 640, height: 480 } });
    await assert.rejects(tools.resolvePoint(page, { ...point, captureId: beforeResize.captureId }), { code: 'STALE_CAPTURE' });
    await assert.rejects(tools.viewport(page, { width: 600 }), { code: 'INVALID_PAGE_TOOL' });
    assert.deepEqual(await tools.viewport(page, { reset: true }), { width: 800, height: 600, requested: null });
    const beforeNavigation = await tools.capture(page);
    await page.goto('data:text/html,<button id="hit">Different document</button>');
    await assert.rejects(tools.resolvePoint(page, { ...point, captureId: beforeNavigation.captureId }), { code: 'STALE_CAPTURE' });
  });

  await t.test('reset on a native viewport restores the previous Chrome window metrics', async () => {
    const nativeContext = await browser.newContext({ viewport: null });
    const nativePage = await nativeContext.newPage();
    const nativeTools = createAgentPageTools();
    try {
      const original = await nativeTools.viewport(nativePage);
      assert.notEqual(original.width, 500);
      assert.deepEqual(await nativeTools.viewport(nativePage, { width: 500, height: 400 }), { width: 500, height: 400, requested: { width: 500, height: 400 } });
      assert.deepEqual(await nativeTools.viewport(nativePage, { reset: true }), original);
    } finally { await nativeTools.dispose(); await nativeContext.close(); }
  });

  await t.test('scrolled clips and observed targets map CSS pixels; pure vision rejects repaint, hit drift and frames', async () => {
    await other.setContent(`<!doctype html><style>body{margin:0;height:1650px;background:white}canvas{position:absolute;left:100px;top:730px}
      #overlay{position:absolute;left:100px;top:730px;width:120px;height:80px;pointer-events:none}
      iframe{position:absolute;left:260px;top:730px;width:85px;height:75px}</style>
      <canvas id="paint" width="120" height="80" role="img" aria-label="Painted control"></canvas><div id="overlay"></div>
      <iframe src="data:text/html,Cross-origin content"></iframe><script>
      window.colorControl = (color) => { const ctx = document.querySelector('canvas').getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,120,80); };colorControl('red');
      window.overlayRule = Array.from(document.styleSheets[0].cssRules).find(rule => rule.selectorText === '#overlay');
      </script>`);
    await other.evaluate(() => scrollTo(0, 600));
    const coordinates = { x: 105, y: 135, width: 50, height: 36 };
    const crop = await tools.capture(other, { clip: coordinates });
    assert.deepEqual(crop.clip, coordinates);
    assert.equal(crop.width, 50); assert.equal(crop.height, 36);
    const rgb = await other.evaluate(async data => {
      const image = new Image(); image.src = `data:image/jpeg;base64,${data}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
      return [...ctx.getImageData(5, 5, 1, 1).data];
    }, crop.data);
    assert.ok(rgb[0] > 220 && rgb[1] < 20 && rgb[2] < 20, `Clip follows current scroll: ${rgb}`);
    const point = { captureId: crop.captureId, x: 5, y: 5 };
    assert.deepEqual(await tools.resolvePoint(other, point), { x: 110, y: 140 });
    const beforeAnyPoint = await tools.capture(other, { clip: coordinates });
    assert.equal(beforeAnyPoint.visualCoordinates, true);
    await assert.rejects(tools.resolvePoint(other, { ...point, x: 51 }), { code: 'INVALID_CAPTURE_POINT' });
    await other.evaluate(() => { window.overlayRule.style.pointerEvents = 'auto'; });
    await assert.rejects(tools.resolvePoint(other, point), { code: 'CAPTURE_TARGET_MISMATCH' });
    await assert.rejects(tools.resolvePoint(other, { ...point, captureId: beforeAnyPoint.captureId }), { code: 'CAPTURE_TARGET_MISMATCH' });
    await other.evaluate(() => { window.overlayRule.style.pointerEvents = 'none'; window.colorControl('blue'); });
    await assert.rejects(tools.resolvePoint(other, point), { code: 'STALE_CAPTURE_PAINT' });
    tools.setTargetResolver((selected, target) => selected.getByRole(target.role, { name: target.name, exact: true }));
    const target = await tools.capture(other, { target: { role: 'img', name: 'Painted control' } });
    assert.deepEqual(target.clip, { x: 100, y: 130, width: 120, height: 80 });
    assert.deepEqual(await tools.resolvePoint(other, { captureId: target.captureId, x: 15, y: 25, selector: '#paint' }), { x: 115, y: 155 });
    const masked = await tools.capture(other, { clip: { x: 260, y: 130, width: 80, height: 70 } });
    await assert.rejects(tools.resolvePoint(other, { captureId: masked.captureId, x: 30, y: 30 }), { code: 'CAPTURE_TARGET_MISMATCH' });
    const whole = await tools.capture(other, { fullPage: true });
    assert.equal(whole.actionable, false);
    assert.equal(whole.height, 1650);
    assert.equal(whole.captureId, undefined);
    await assert.rejects(tools.capture(other, { fullPage: true, clip: coordinates }), { code: 'INVALID_CAPTURE_REGION' });
    await assert.rejects(tools.resolvePoint(other, { captureId: whole.captureId, x: 2, y: 2 }), { code: 'STALE_CAPTURE' });
    assert.equal(await other.evaluate(() => scrollY), 600);
  });

  await t.test('managed PDF records only the authorized printable document and rejects private print content', async () => {
    await other.setContent('<!doctype html><title>Print fixture</title><h1>Printable report</h1><p>Fixture contents</p>');
    const initial = await other.evaluate(() => ({ width: innerWidth, height: innerHeight, print: matchMedia('print').matches }));
    const pdf = await tools.pdf(other, { format: 'Letter', landscape: true });
    assert.ok(Buffer.isBuffer(pdf));
    assert.ok(pdf.length > 500 && pdf.length <= 4 * 1024 * 1024);
    assert.match(pdf.subarray(0, 16).toString(), /^%PDF-/);
    assert.match(pdf.subarray(-24).toString(), /%%EOF/u);
    assert.match(pdf.toString('latin1'), /\/MediaBox\s*\[\s*0\s+0\s+792\s+612\s*\]/u);
    assert.deepEqual(await other.evaluate(() => ({ width: innerWidth, height: innerHeight, print: matchMedia('print').matches })), initial);
    await assert.rejects(tools.pdf(other, { format: 'A0' }), { code: 'INVALID_PAGE_TOOL' });
    await other.setContent('<!doctype html><style>#private { display:none } @media print { #private { display:block } }</style><p id="private" data-private>Private print fixture</p>');
    assert.equal(await other.locator('#private').isVisible(), false);
    await assert.rejects(tools.pdf(other), { code: 'PDF_PRIVATE_CONTENT' });
    await other.setContent('<!doctype html><input type="password" value="synthetic"><p>Printable report</p>');
    await assert.rejects(tools.pdf(other), { code: 'PDF_PRIVATE_CONTENT' });
    await other.setContent('<!doctype html><iframe src="data:text/html,Third-party fixture"></iframe>');
    await assert.rejects(tools.pdf(other), { code: 'PDF_FRAME_UNSUPPORTED' });
  });

  await tools.dispose();
  await assert.rejects(tools.capture(other), { code: 'BROWSER_PAGE_UNAVAILABLE' });
});

test('minimized headed Chrome with fractional display scaling captures the requested CSS viewport', {
  timeout: 25_000, skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
}, async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--start-minimized', '--force-device-scale-factor=1.2'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  const tools = createAgentPageTools();
  try {
    await page.setContent(`<!doctype html><style>body{margin:0;height:1500px;background:rgb(9,75,31)}
      #private{position:absolute;left:840px;top:390px;width:35px;height:32px;background:red}
      #fixture{position:absolute;left:810px;top:340px;width:60px;height:35px;background:rgb(23,87,200)}</style>
      <div id="fixture"></div><div id="private" data-private>Private fixture</div>`);
    const original = await tools.viewport(page);
    const dpr = await page.evaluate(() => devicePixelRatio);
    assert.notEqual(dpr, Math.trunc(dpr));
    const sized = await tools.viewport(page, { width: 900, height: 700 });
    assert.deepEqual(sized.requested, { width: 900, height: 700 });
    assert.equal(await page.evaluate(() => devicePixelRatio), dpr);
    const shot = await tools.capture(page);
    assert.deepEqual({ width: shot.width, height: shot.height }, { width: 900, height: 700 });
    const pixels = await page.evaluate(async data => {
      const pic = new Image(); pic.src = `data:image/jpeg;base64,${data}`; await pic.decode();
      const canvas = document.createElement('canvas'); canvas.width = pic.width; canvas.height = pic.height;
      const ctx = canvas.getContext('2d'); ctx.drawImage(pic, 0, 0);
      return { target: [...ctx.getImageData(847, 350, 1, 1).data], masked: [...ctx.getImageData(847, 405, 1, 1).data] };
    }, shot.data);
    assert.ok(pixels.target[2] > 175, `Capture includes actual content beyond the original surface: ${pixels.target}`);
    assert.ok(pixels.masked[0] < 40 && pixels.masked[1] > 50, `Sensitive content is absent from the native capture: ${pixels.masked}`);
    assert.equal(await page.locator('#private').evaluate(el => getComputedStyle(el).opacity), '1');
    await page.evaluate(() => scrollTo(0, 300));
    const crop = await tools.capture(page, { clip: { x: 811, y: 44, width: 53, height: 29 } });
    assert.deepEqual(await tools.resolvePoint(page, { captureId: crop.captureId, x: 15, y: 15 }), { x: 826, y: 59 });
    await page.evaluate(() => scrollTo(0, 0));
    assert.deepEqual(await tools.viewport(page, { reset: true }), original);
  } finally { await tools.dispose(); }
});
