import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { createFastBrowser, compactObservation } from '../src/runtime/fast-browser.mjs';
import { entrySearch } from '../src/runtime/agent-probe.mjs';
import { isolatedStructure } from '../src/runtime/map-observer.mjs';

async function fixture(t, body) {
  await registerFastReferenceSelector({ selectors });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.abort());
  await page.setContent('<!doctype html>' + body);
  const adapter = createFastBrowser({ page, context: page.context() });
  t.after(() => adapter.dispose());
  return { page, adapter };
}

test('legacy Element global, named forms, SVG and overwritten instance methods stay on one normal scan', async t => {
  const { page, adapter } = await fixture(t, `
    <title>Catalog</title>
    <form name="body"></form><form name="title"></form><form name="documentElement"></form>
    <form name="host"></form><form name="elementFromPoint"></form>
    <form role="search" style="overflow:hidden">
      <input name="contains"><input name="checkVisibility"><input name="getBoundingClientRect">
      <input name="required"><input name="checked"><input name="ownerDocument">
      <input name="id"><input name="name"><input name="matches">
      <input aria-label="Catalog search" type="search">
    </form>
    <svg width="40" height="30"><rect role="button" aria-label="Help" width="40" height="30"/></svg>
    <button id="go">Continue</button>
    <script>
      window.Element = function LegacyElement() {};
      const go = document.getElementById('go');
      for (const key of ['matches','closest','contains','getClientRects','getAttribute','checkVisibility']) go[key] = 42;
      Object.defineProperty(go, 'name', {value:{toString(){throw Error('never-leak')}}});
    </script>`);
  let calls = 0;
  const evaluate = page.evaluate.bind(page);
  page.evaluate = (...args) => { calls++; return evaluate(...args); };
  page.context().newCDPSession = () => assert.fail('normal reads must not attach CDP');
  const scene = await adapter.observe();
  assert.equal(calls, 1);
  assert.equal(scene.title, 'Catalog');
  assert.equal(scene.warning, undefined);
  const form = scene.items.find(r => r.role === 'search');
  assert.equal(form.checked, false);
  assert.equal(form.required, undefined);
  assert.equal(scene.items.find(r => r.name === 'Catalog search').control.kind, 'search');
  assert.equal(scene.items.find(r => r.name === 'Help').role, 'button');
  assert.equal(scene.items.find(r => r.name === 'Continue').pointer, undefined);
  assert.equal((await adapter.observe({ ref:form.ref })).items[0].ref, form.ref);
});

test('form and list relationships only contain returned refs, bounded flags and local groups', async t => {
  const { adapter } = await fixture(t, `
    <form id="internal-identifier">
      <input type="search" aria-label="City" required role="combobox" aria-controls="cities-123"
        aria-expanded="true" aria-autocomplete="list" value="internal-value">
      <button>Find</button>
      <button type="button" disabled>Options</button>
      <select aria-label="Category" multiple><option>First</option></select>
    </form>
    <button type="reset" form="internal-identifier">Reset</button>
    <div id="cities-123" role="listbox"><div role="option">Paris</div></div>
    <div data-private><button>never-leak</button></div>
    <p role="status" aria-label="Summary"><em data-private>never-leak</em></p>`);
  const scene = await adapter.observe();
  const row = name => scene.items.find(r => r.name === name);
  const city = row('City'), option = row('Paris'), panel = scene.items.find(r => r.role === 'listbox');
  assert.deepEqual(city.control, { kind:'search', group:'g1', required:true, expanded:true, autocomplete:true, controls:[panel.ref, option.ref] });
  assert.ok(option.control.dependsOn.includes(city.ref));
  assert.ok(option.control.dependsOn.includes(panel.ref));
  assert.deepEqual(row('Find').control, { kind:'submit', group:'g1' });
  assert.deepEqual(row('Reset').control, { kind:'reset', group:'g1' });
  assert.deepEqual(row('Category').control, { kind:'select', group:'g1', multiple:true });
  assert.deepEqual(row('Options').control, { kind:'button', group:'g1', disabled:true });
  assert.doesNotMatch(JSON.stringify(scene.items.map(i => i.control)), /internal-|cities-123|never-leak/);
  assert.equal(compactObservation(scene, { maxItems: 2 }).items[1].control.controls, undefined);
  const probe = await adapter.probe({ queries:['City','Paris','Find','Options','Summary'] });
  const [input, paris, submit, disabled, summary] = probe.matches.map(g => g.candidates[0]);
  assert.deepEqual(input.control.controls, [paris.ref]);
  assert.deepEqual(paris.control.dependsOn, [input.ref]);
  assert.equal(submit.control.kind, 'submit');
  assert.equal(disabled.control.disabled, true);
  assert.equal(summary.private, true);
  assert.doesNotMatch(JSON.stringify(probe), /internal-|cities-123|never-leak/);
});

test('whole-scan TypeError and RangeError return only bounded isolated structural diagnostics', async t => {
  const { page, adapter } = await fixture(t, `
    <main><button aria-label="never-leak">never-leak</button>
      <input value="never-leak"><input type="password" value="never-leak">
      <div data-sensitive><button>never-leak</button></div></main>
    <aside><button>Outside</button></aside>` + '<i></i>'.repeat(1100));
  for (const [name, cause, scope] of [['TypeError','DOM_TYPE_ERROR','main'], ['RangeError','DOM_RANGE_ERROR',undefined]]) {
    await page.evaluate(name => {
      Document.prototype.createTreeWalker = () => { throw new window[name]('never-leak'); };
    }, name);
    await assert.rejects(adapter.observe({ scope }), error => {
      assert.equal(error.code, 'OBSERVATION_UNAVAILABLE');
      assert.deepEqual(error.details, { cause, fallback: {
        source:'isolated-dom', advisory:true, status:'partial', counts:{ button:scope ? 1 : 2, input:1 },
        ...(!scope && { truncated:true })
      } });
      assert.doesNotMatch(JSON.stringify(error), /never-leak|label|value|ref|selector/i);
      return true;
    });
    assert.equal(adapter.metrics().targetReferences, 0);
  }
  await assert.rejects(adapter.observe({ scope:'missing' }), {code:'CONTEXT_INSUFFICIENT'});
});

test('diagnostics do not copy CDP errors, run after a navigation or evaluate without an isolated world', async () => {
  for (const mode of ['missing','error','stale','malformed']) {
    let detached = 0, evaluated = 0, valid = true;
    const session = {
      send: async method => {
        if (method === 'Page.getFrameTree') return { frameTree:{frame:{id:'never-leak'}} };
        if (method === 'Page.createIsolatedWorld') {
          if (mode === 'error') throw Error('never-leak');
          if (mode === 'stale') valid = false;
          return mode === 'missing' ? {} : { executionContextId:1 };
        }
        evaluated++;
        return { result:{value:{counts:['never-leak'], label:'never-leak'}} };
      },
      detach: async () => { detached++; }
    };
    const page = { context:() => ({ newCDPSession:async () => session }) };
    assert.deepEqual(await isolatedStructure(page, null, () => valid),
      { source:'isolated-dom', advisory:true, status:'unavailable' });
    assert.equal(evaluated, mode === 'malformed' ? 1 : 0);
    assert.equal(detached, 1);
  }
});

const gesture = (row, type = 'click', value) => ({
  target: { ref:row.ref }, effect:false, type, value,
  guardMap: { kind:row.control.kind, role:row.role, label:row.label }
});

test('entry probes bind a guarded local action; changing the same node to submit stops dispatch', async t => {
  const { page, adapter } = await fixture(t, `
    <form><button type="button" id="more">Details</button><button>Search</button></form>
    <input aria-label="City"><select aria-label="Sort"><option value="size">Size</option></select>
    <script>window.taps = 0; document.querySelector('#more').onclick = () => window.taps++;</script>`);
  const entry = await adapter.observe({}, entrySearch({ queries:['Details','Search','City','Sort'] }));
  const [button, submit, input, select] = entry.matches.map(g => g.candidates[0]);
  await assert.rejects(adapter.validateAction(gesture(submit), 1000, {browse:true}), {code:'INVALID_TARGET'});
  await assert.rejects(adapter.validateAction(gesture(button), 1000, {browse:false}), {code:'INVALID_TARGET'});
  await adapter.validateAction(gesture(input, 'fill', 'Rome'), 1000, {browse:true});
  await adapter.validateAction(gesture(select, 'select', {value:'size'}), 1000, {browse:true});
  await adapter.validateAction(gesture(button), 1000, {browse:true});
  const scene = { ...await adapter.meta(), browse:true };
  await adapter.act(gesture(button), 1500, scene);
  assert.equal(await page.evaluate(() => window.taps), 1);
  await page.evaluate(() => { document.querySelector('#more').type = 'submit'; });
  await assert.rejects(adapter.act(gesture(button), 1500, scene), {code:'STALE_OBSERVATION'});
  assert.equal(await page.evaluate(() => window.taps), 1);
});

test('map guard needs explicit choice among exact duplicates and a bound source for an option', async t => {
  const { adapter } = await fixture(t, `
    <button>Details</button><button>Details</button>
    <input role="combobox" aria-label="City" aria-controls="results">
    <div role="listbox" id="results"><div role="option">Vienna</div></div>`);
  const probe = await adapter.probe({ queries:['Details','City','Vienna'] });
  const [button, input, option] = probe.matches.map(g => g.candidates[0]);
  const chosen = gesture(button);
  await assert.rejects(adapter.validateAction(chosen, 1000, {browse:true}), {code:'STALE_OBSERVATION'});
  chosen.guardMap.disambiguated = true;
  await adapter.validateAction(chosen, 1000, {browse:true});
  const pick = gesture(option);
  pick.expected = {target:{ref:button.ref},value:'Vienna'};
  await assert.rejects(adapter.validateAction(pick, 1000, {browse:true}), {code:'INVALID_TARGET'});
  pick.expected.target.ref = input.ref;
  await adapter.validateAction(pick, 1000, {browse:true});
});

test('a mapped button becoming a submit trigger on hover never receives the click', async t => {
  const { page, adapter } = await fixture(t, `
    <form><button type="button" onmouseenter="this.type='submit'">Preview</button></form>
    <script>window.taps = 0; document.onclick = e => { e.preventDefault(); window.taps++; };</script>`);
  const probe = await adapter.probe({ queries:['Preview'] });
  const action = gesture(probe.matches[0].candidates[0]);
  action.expected = {target:{text:'Ready'}, text:'Ready'};
  await assert.rejects(adapter.act(action, 3000, { ...await adapter.meta(), browse:true }), {code:'STALE_OBSERVATION'});
  assert.equal(await page.evaluate(() => window.taps), 0);
});
