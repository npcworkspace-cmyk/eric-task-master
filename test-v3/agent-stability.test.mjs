import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { assessPageStability } from '../src/runtime/agent-stability.mjs';

test('local Chrome: bounded top-level samples report readiness without input or private text', async t => {
  const chrome = await chromium.launch({ channel:'chrome', headless:true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.setContent('<!doctype html><main data-private><button>private-data</button></main>');
  await page.evaluate(() => {
    window.hits = 0;
    for (const name of ['input', 'click', 'keydown', 'mousemove']) addEventListener(name, () => hits++);
    window.requestAnimationFrame = () => 0;
  });
  const listeners = page.listenerCount('framenavigated');
  const measure = async (phase = 'after-navigation') => {
    const result = await assessPageStability(page, { phase });
    assert.deepEqual(Object.keys(result).sort(), ['samples', 'score', 'state', 'waitedMs']);
    assert.doesNotMatch(JSON.stringify(result), /private-data/u);
    assert.equal(page.listenerCount('framenavigated'), listeners);
    assert.ok(result.samples <= 7);
    return result;
  };
  const stable = await measure();
  assert.equal(stable.state, 'stable');
  assert.ok(stable.samples >= 2 && stable.samples <= 3 && stable.waitedMs < 240);
  assert.equal((await measure('before-click')).state, 'stable');
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;opacity:0" id="cover"></div>');
  });
  const covered = await measure();
  assert.equal(covered.state, 'blocked');
  assert.ok(covered.score < stable.score);
  await page.evaluate(() => document.getElementById('cover').style.pointerEvents = 'none');
  assert.equal((await measure()).state, 'stable');
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<dialog>private-data</dialog>');
    document.querySelector('dialog').showModal();
  });
  assert.equal((await measure()).state, 'blocked');
  await page.evaluate(() => {
    document.querySelector('dialog').close();
    const main = document.querySelector('main');
    main.setAttribute('aria-busy', 'true');
    setTimeout(() => main.removeAttribute('aria-busy'), 65);
  });
  const settled = await measure();
  assert.equal(settled.state, 'stable');
  assert.ok(settled.samples > stable.samples);
  await page.evaluate(() => {
    const b = document.querySelector('button');
    let x = 0;
    setInterval(() => b.style.transform = 'translateX(' + (++x) + 'px)', 5);
  });
  const moving = await measure();
  assert.equal(moving.state, 'changing');
  assert.ok(moving.score < stable.score);
  assert.equal(await page.evaluate(() => hits), 0);
});

test('a loading Chrome document is not marked stable until parsing can continue', async t => {
  const chrome = await chromium.launch({ channel:'chrome', headless:true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  let script;
  await page.route('**/*', route => {
    if (route.request().url().endsWith('/delay.js')) {
      script = route;
      return;
    }
    return route.fulfill({contentType:'text/html', body:'<!doctype html><main>Pending</main><script src="/delay.js"></script>'});
  });
  await page.goto('http://local.test/', {waitUntil:'commit'});
  await page.waitForSelector('main', {state:'attached', timeout:3000});
  assert.equal((await assessPageStability(page)).state, 'loading');
  await script.fulfill({ contentType:'text/javascript', body:'' });
  await page.waitForLoadState();
  assert.equal((await assessPageStability(page)).state, 'stable');
  const original = page.evaluate.bind(page);
  page.evaluate = async sample => {
    const result = await original(sample);
    await original(() => history.pushState({}, '', location.href));
    return result;
  };
  assert.equal((await assessPageStability(page)).state, 'unknown', 'even a same-address route invalidates samples');
});

test('planning and pre-click checks can verify a slow background pair without trusting a lone sample', async () => {
  let index = 0;
  const page = { url:() => 'current', evaluate:async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
    return [2,0,1];
  } };
  for (const phase of ['plan','before-click']) {
    const stable = await assessPageStability(page, { phase });
    assert.equal(stable.state,'stable');
    assert.equal(stable.samples,2);
  }
  const short = await assessPageStability(page, { phase:'before-click', budgetMs:80 });
  assert.notEqual(short.state,'stable');
  // The short check can leave an evaluation in flight on the original page.
  const changingPage = { url:page.url, evaluate:async () => [2,0,index++] };
  assert.equal((await assessPageStability(changingPage, { phase:'plan' })).state,'changing');
  assert.equal((await assessPageStability(changingPage, { phase:'before-click' })).state,'changing');
});

test('stale, aborted, failed or hung evaluation is unknown; never stack more work', async () => {
  let calls = 0;
  const page = { url: () => 'current', evaluate: async () => { calls++; throw Error('private-data'); } };
  for (const options of [{expectedUrl:'other'}, {budgetMs:0}, {signal:AbortSignal.abort()}]) {
    assert.equal((await assessPageStability(page, options)).state, 'unknown');
  }
  assert.equal(calls, 0);
  assert.equal((await assessPageStability(page)).state, 'unknown');
  const controller = new AbortController();
  page.evaluate = () => new Promise(() => { calls++; controller.abort(); });
  assert.equal((await assessPageStability(page, {signal:controller.signal})).state, 'unknown');
  assert.equal((await assessPageStability(page)).state, 'unknown');
  assert.equal(calls, 2);
  const hung = { url:page.url, evaluate: () => new Promise(() => {}) };
  const result = await assessPageStability(hung, {budgetMs:25});
  assert.equal(result.state, 'unknown');
  assert.ok(result.waitedMs < 200);
});
