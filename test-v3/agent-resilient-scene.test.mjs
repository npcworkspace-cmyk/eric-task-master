import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';
import { siteSkillScene } from '../src/lib/agent-site-skills.mjs';

async function fixture(t, body) {
  await registerFastReferenceSelector({ selectors });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' + body }));
  await page.goto('http://fixture.test/');
  const adapter = createFastBrowser({ page, context: page.context() });
  t.after(() => adapter.dispose());
  return { page, adapter };
}

test('missing document root is transient; zero or ambiguous scopes remain distinct', async t => {
  const { page, adapter } = await fixture(t, '<p>One</p><p>Two</p>');
  for (const [scope, count] of [['aside', 0], ['p', 2]]) {
    await assert.rejects(adapter.observe({ scope }), { code: 'CONTEXT_INSUFFICIENT', message: 'Observation scope matched ' + count + ' elements' });
  }
  await page.evaluate(() => document.documentElement.remove());
  await assert.rejects(adapter.observe(), { code: 'OBSERVATION_UNAVAILABLE' });
  await page.setContent('<button>Ready</button>');
  assert.equal((await adapter.observe()).items.at(-1).name, 'Ready');
});

test('scene reads neither construct cloned custom widgets nor trust their labels property', async t => {
  const { adapter, page } = await fixture(t, `
    <script>window.builds = 0; customElements.define('my-widget', class extends HTMLElement {
      constructor() { super(); window.builds++ }
      get labels() { return { custom: true } }
    })</script>
    <main><my-widget role="button">Open<span data-private>never-leak</span></my-widget>
    <form role="search"><input name="labels"><label>Query<input name="matches"></label>
    <input name="id"><input name="getAttribute"><input name="closest">
    <input name="parentElement"><input name="children"><input name="querySelectorAll"></form>
    <label for="chosen">Go <span data-sensitive>never-leak</span></label>
    <input id="chosen" type="password" value="never-leak"></main>`);
  const scene = await adapter.observe({ scope: 'main' });
  assert.equal(scene.warning, undefined);
  assert.equal(scene.items.find(item => item.role === 'search').tag, 'form');
  assert.ok(scene.items.some(item => item.name === 'Open'));
  assert.ok(scene.items.some(item => item.name === 'Query'));
  assert.doesNotMatch(JSON.stringify(scene), /never-leak/);
  assert.equal(await page.evaluate(() => window.builds), 1);
  const form = await adapter.observe({ scope: 'form' });
  assert.equal(form.warning, undefined);
  assert.equal(form.items[0].role, 'search');
});

test('isolates unreadable elements without disclosing errors or inventing complete search or removals', async t => {
  const { adapter, page } = await fixture(t, '<p>Intro</p><button id="bad">Secret</button><button>Continue</button>');
  const first = await adapter.observe();
  const receipt = result => ({ pageId: result.pageId, pageVersion: result.pageVersion, url: result.url, status: 'confirmed', result });
  assert.ok(siteSkillScene(receipt(first)));
  await page.evaluate(() => Object.defineProperty(document.querySelector('#bad'), 'checked', {
    configurable: true, get() { throw Error('never-leak'); }
  }));
  const partial = await adapter.observe({ baselineId: first.baselineId });
  assert.equal(partial.warning, 'PARTIAL_DOM');
  assert.equal(partial.unreadable, 1);
  assert.equal(partial.baselineReset, true);
  assert.equal(partial.removed, undefined);
  assert.equal(partial.items.at(-1).name, 'Continue');
  assert.equal(siteSkillScene(receipt(partial)), null);
  assert.equal(siteSkillScene(compactOperationsReply(receipt(partial))), null);
  const prior = compactOperationsReply(receipt(partial), { maxItems: 1 }).result;
  assert.equal(prior.continuation.offset, 2);
  const next = await adapter.observe(prior.continuation);
  assert.deepEqual(next.items[0], { warning: 'UNREADABLE_ELEMENT' });
  assert.equal(next.items[1].name, 'Continue');
  const wire = compactOperationsReply(receipt(partial), { maxItems: 2 }).result;
  assert.equal(wire.warning, 'PARTIAL_DOM');
  assert.deepEqual(wire.items.at(-1), { warning: 'UNREADABLE_ELEMENT' });
  assert.equal(wire.continuation.offset, 3);
  assert.doesNotMatch(JSON.stringify(wire), /never-leak|Secret/);
  assert.equal((await adapter.observe(wire.continuation)).items[0].name, 'Continue');
  const found = await adapter.observe({}, { role: 'button' });
  assert.equal(found.partialSearch, true);
  assert.equal(found.matchedInWindow, 1);
  assert.equal(found.items[0].searchIndex, 3);
  assert.equal(found.items[0].name, 'Continue');
  await page.evaluate(() => { delete document.querySelector('#bad').checked; });
  assert.equal((await adapter.observe({ baselineId: partial.baselineId })).baselineReset, true);
});

test('large scenes retain exact scope counts, source offsets, and private text boundaries', async t => {
  const { adapter } = await fixture(t, '<style>p{margin:0;height:1px}</style><main>Intro<span hidden>never-leak</span>' +
    '<p></p>'.repeat(100000) + '<button aria-label="Finish">Exit</button></main>');
  const first = await adapter.observe({ scope: 'main', maxItems: 2 });
  assert.equal(first.total, 100002);
  assert.equal(first.items[0].text, 'Intro');
  assert.equal(first.continuation.offset, 2);
  const previous = await adapter.observe({ scope: 'main', offset: 100000, maxItems: 1 });
  assert.equal(previous.continuation.offset, 100001);
  const last = await adapter.observe({ scope: 'main', ...previous.continuation });
  assert.equal(last.items[0].name, 'Finish');
  assert.equal(last.continuation, null);
  for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(adapter.observe({ offset }), { code: 'INVALID_COMMAND' });
  }
});

test('widget isolation never swallows a redaction boundary or exposes an invalid selector', async t => {
  const { adapter } = await fixture(t, '<p>xtoken=example</p><button>Continue</button>');
  await assert.rejects(adapter.observe({ scope: 'p', textOffset: 1 }), { code: 'UNSAFE_TEXT_OFFSET' });
  await assert.rejects(adapter.observe({ scope: 'never-leak[' }), error => {
    assert.equal(error.code, 'OBSERVATION_UNAVAILABLE');
    assert.deepEqual(error.details, { cause: 'INVALID_SELECTOR' });
    assert.doesNotMatch(error.message, /never-leak/);
    return true;
  });
});
