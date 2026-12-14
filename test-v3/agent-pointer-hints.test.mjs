import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, selectors } from 'playwright';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

async function fixture(t, body) {
  await registerFastReferenceSelector({ selectors });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 680, height: 480 } });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' + body }));
  await page.goto('http://fixture.test/');
  return page;
}

test('observation samples only controls, keeps scrollable refs and emits changed blockers in deltas', async t => {
  const page = await fixture(t, `
    <h2>Caption</h2>
    <button id="open"><span>Open</span></button>
    <div style="visibility:hidden"><a href="#" id="more">More</a></div>
    <div style="opacity:0"><div role="menuitem" id="ghost">Ghost</div></div>
    <div inert><button id="inert">Inert</button></div>
    <input disabled id="disabled">
    <button id="none" style="pointer-events:none">No pointer</button>
    <div style="overflow:hidden;height:0"><button id="clipped">Hidden</button></div>
    <div style="overflow-y:auto;height:32px"><div style="height:130px"></div><button id="scroll" onclick="this.textContent='Done'">Scroll</button></div>
    <div style="height:650px"></div><button id="below">Below fold</button>`);
  const adapter = createFastBrowser({ page, context: page.context() });
  t.after(() => adapter.dispose());
  const evaluate = page.evaluate.bind(page);
  let evaluations = 0;
  page.evaluate = (...args) => { evaluations++; return evaluate(...args); };
  const scene = await adapter.observe();
  assert.equal(evaluations, 1);
  const byId = id => scene.items.find(item => item.domId === id);
  assert.equal(scene.items.find(item => item.role === 'heading').pointer, undefined);
  assert.equal(byId('open').pointer, undefined, 'nested span receives the button hit');
  assert.equal(byId('more').pointer, 'hidden');
  assert.equal(byId('ghost').pointer, 'hidden');
  assert.equal(byId('none').pointer, 'no-pointer');
  assert.equal(byId('inert').pointer, 'inert');
  assert.equal(byId('disabled').pointer, 'disabled');
  assert.equal(byId('clipped').pointer, 'clipped');
  assert.equal(byId('scroll').pointer, 'offscreen');
  assert.equal(byId('below').pointer, 'offscreen');
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.locator('#more').evaluate(link => link.parentElement.style.visibility = 'visible');
  const delta = await adapter.observe({ baselineId: scene.baselineId });
  assert.ok(delta.delta);
  const opened = delta.items.find(x => x.ref === byId('more').ref);
  assert.ok(opened);
  assert.equal(opened.pointer, undefined);
  await adapter.act({ type: 'click', effect: false, target: { ref: byId('scroll').ref } });
  assert.equal(await page.textContent('#scroll'), 'Done');
});

test('find retains covered and hidden matches without leaking blocker text in compact replies', async t => {
  const page = await fixture(t, `
    <div style="position:relative;display:inline-block">
      <button>Choose</button>
      <div data-private style="position:absolute;inset:0;opacity:0">private-overlay</div>
    </div>
    <button style="visibility:hidden">Choose</button>
    <button>Choose</button>`);
  const authorization = { version: 1, scope: 'profile', origins: ['http://fixture.test'], resourceIds: ['*'], accountId: 'fixture' };
  const session = createFastSession({
    page, context: page.context(), input: { operationId: 'test', authorization, showCursor: false },
    durable: async type => type === 'authorize' ? { authorization } : { acknowledged: true }
  });
  t.after(() => session.dispose());
  const reply = await session.execute({ schemaVersion: 1, commandId: 'find', operationId: 'test', authorizationVersion: 1,
    kind: 'find', payload: { role: 'button', query: 'Choose', exact: true } });
  assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
  const compact = compactOperationsReply(reply);
  assert.equal(compact.result.matchedInWindow, 3);
  assert.deepEqual(compact.result.items.map(item => item.pointer), ['covered', 'hidden', undefined]);
  assert.equal(new Set(compact.result.items.map(item => item.ref)).size, 3);
  assert.doesNotMatch(JSON.stringify(compact), /private-overlay/);
});
