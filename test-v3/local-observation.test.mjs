import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, selectors } from 'playwright';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';

async function fixture(t) {
  await registerFastReferenceSelector({ selectors });
  const chrome = await chromium.launch({ channel: 'chrome', headless:true });
  t.after(() => chrome.close());
  const page = await (await chrome.newContext()).newPage();
  await page.route('**/*', route => route.fulfill({ contentType:'text/html', body:`<!doctype html>
    <title>Example</title><main><section data-row-id="A"><button id="go" aria-expanded="false">Go</button></section>
    <div id="list"><p>First</p></div><output>Waiting</output><input id="query"></main>
    <iframe srcdoc="<button>Child</button>"></iframe>` }));
  await page.goto('http://local.test/?token=must-not-leak');
  const adapter = createFastBrowser({ page, context:page.context() });
  t.after(() => adapter.dispose());
  await page.evaluate(() => {
    const walk = Document.prototype.createTreeWalker;
    window.trees = [];
    Document.prototype.createTreeWalker = function(root, mask, ...args) {
      if (mask === NodeFilter.SHOW_ELEMENT) window.trees.push(root.tagName);
      return walk.call(this,root,mask,...args);
    };
  });
  return { page, adapter };
}

test('reuse candidate membership, not values; subtree repair, visibility, reorder and churn match fresh reads', async t => {
  const { page, adapter } = await fixture(t);
  const first = await adapter.observe();
  const ref = first.items.find(item => item.name === 'Go').ref;
  await page.evaluate(() => {
    document.querySelector('input').value = 'Changed';
    document.querySelector('p').style.display = 'none';
    document.querySelector('#list').insertAdjacentHTML('afterbegin','<section><button>New</button></section>');
  });
  const updated = await adapter.observe();
  assert.equal(updated.items.find(item => item.domId === 'query').value, 'Changed');
  assert.ok(updated.items.some(item => item.name === 'New'));
  assert.ok(!updated.items.some(item => item.text === 'First'));
  const meta = await adapter.collectMeta();
  assert.ok(meta.metadataOnly);
  assert.equal(meta.pageVersion,updated.pageVersion);
  assert.doesNotMatch(JSON.stringify(meta),/must-not-leak/);
  assert.deepEqual(await page.evaluate(() => window.trees), ['BODY','SECTION']);
  const compareFresh = async () => {
    const warm = await adapter.observe(), cold = await adapter.observe({scope:'body'});
    assert.deepEqual(warm.items, cold.items);
    assert.equal(warm.total,cold.total);
  };
  await page.evaluate(() => {
    document.querySelector('p').style.display = '';
    document.querySelector('main').prepend(document.querySelector('output'));
    document.querySelector('#list').hidden = true;
    document.querySelector('main').setAttribute('role','region');
  });
  await compareFresh();
  await page.evaluate(() => {
    document.querySelector('#list').hidden = false;
    document.querySelector('#list button').remove();
    document.querySelector('main').removeAttribute('role');
  });
  await compareFresh();
  await page.evaluate(() => { document.querySelector('#list').innerHTML = '<p>Row</p>'.repeat(80); });
  await compareFresh();
  await page.evaluate(() => document.documentElement.setAttribute('aria-hidden','true'));
  assert.equal((await adapter.observe()).items.length,0);
  await page.evaluate(() => document.documentElement.removeAttribute('aria-hidden'));
  assert.equal((await adapter.observe({ref})).items[0].name,'Go');
  await compareFresh();
});

test('one scoped evaluation checks row identity and never inherits a ref from a reload or peer tab', async t => {
  const { page, adapter } = await fixture(t);
  const button = async () => (await adapter.observe()).items.find(item => item.name === 'Go').ref;
  const original = await button();
  const evaluate = page.evaluate.bind(page);
  let count = 0;
  page.evaluate = (...args) => { count++; return evaluate(...args); };
  assert.equal((await adapter.observe({ ref:original })).items[0].ref,original);
  assert.equal(count,1);
  await page.evaluate(() => { document.querySelector('section').dataset.rowId = 'B'; });
  const stale = ref => assert.rejects(adapter.observe({ ref }), { code:'STALE_OBSERVATION' });
  await stale(original);
  const next = await button();
  assert.notEqual(next,original);
  await page.reload();
  const replacement = await button();
  assert.notEqual(replacement,original);
  await stale(original);
  await assert.rejects(adapter.locator({ref:original}), {code:'STALE_OBSERVATION'});
  const peer = await page.context().newPage();
  await peer.route('**/*', route => route.fulfill({ contentType:'text/html', body:'<button>Go</button>' }));
  await peer.goto('http://local.test/peer');
  await adapter.selectTab(adapter.tabId(peer));
  assert.notEqual(await button(),replacement);
  await stale(replacement);
});

test('event wakes recheck conditions without leaking listeners or treating unrelated changes as control feedback', async t => {
  const { page, adapter } = await fixture(t);
  const controller = new AbortController();
  const listeners = () => ['popup','close','framenavigated'].map(k=>page.listenerCount(k));
  const initial = listeners();
  const scene = await adapter.observe();
  const ref = scene.items.find(i=>i.name==='Go').ref;
  const source = await adapter.meta();
  await page.evaluate(() => { document.body.className='busy'; });
  assert.equal(await adapter.waitForChange(source,1500,controller.signal,ref),false);
  const baseline = await adapter.meta();
  const pending = adapter.waitForChange(baseline,1500,controller.signal,ref);
  await page.evaluate(() => document.querySelector('button').setAttribute('aria-expanded','true'));
  assert.equal(await pending,true);
  const stopped = adapter.waitForChange(await adapter.meta(),1500,controller.signal);
  controller.abort();
  assert.equal(await stopped,false);
  assert.deepEqual(listeners(),initial);
});

test('direct clicks bind the observed control, not mutable labels or href; plain reads can still see the change', async t => {
  const { page, adapter } = await fixture(t);
  await page.evaluate(() => {
    document.querySelector('main').insertAdjacentHTML('afterbegin','<a href="/a">Link</a>');
  });
  const clicks = async () => (await adapter.observe()).items
    .filter(i => ['link','button'].includes(i.role))
    .map(({ref}) => ({ type:'click',target:{ref},effect:false }));
  const before = await clicks();
  const check = action => adapter.validateAction(action, 1500, { browse:true, direct:true });
  for (const action of before) await check(action);
  await page.evaluate(() => {
    document.querySelector('button').textContent = 'Submit';
    document.querySelector('a').href = '/b';
  });
  for (const action of before) await assert.rejects(check(action), {code:'STALE_OBSERVATION'});
  assert.equal(await adapter.read(before[1].target),'Submit');
  const after = await clicks();
  for (let i=0; i<after.length; i++) {
    assert.notEqual(after[i].target.ref,before[i].target.ref);
    await assert.rejects(check(before[i]), {code:'STALE_OBSERVATION'});
    await check(after[i]);
  }
  await page.evaluate(() => { document.querySelector('button').type='submit'; });
  await assert.rejects(adapter.act(after[1], 1500, {...await adapter.meta(),browse:true,direct:true}),
    {code:'STALE_OBSERVATION'});
  await page.evaluate(() => {
    const go = document.querySelector('button');
    go.onmouseenter = () => { go.textContent = 'Posted'; };
    go.onclick = () => { window.didClick = true; };
  });
  const [, hover] = await clicks();
  await assert.rejects(adapter.act(hover, 3000, {...await adapter.meta(),browse:true,direct:true}),
    {code:'STALE_OBSERVATION'});
  assert.equal(await page.evaluate(() => Boolean(window.didClick)),false);
});
