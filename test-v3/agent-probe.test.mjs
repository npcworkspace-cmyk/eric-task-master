import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { createFastSession, validateFastCommand } from '../src/runtime/fast-session.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';
import { siteSkillScene } from '../src/lib/agent-site-skills.mjs';
import { validateProbe } from '../src/runtime/agent-probe.mjs';
import { openLivePage } from '../src/lib/live-workflow.mjs';

test('invalid open probes fail before any Profile, window or navigation is requested', async () => {
  let starts = 0;
  for (const options of [null, {}, {queries:[]}, {queries:[' ']}, {queries:['foo'],scope:'main'},
    {queries:['x'],offset:1}, {queries:['x'],maxItems:1}, {queries:['x'],includeBlockers:false}]) {
    await assert.rejects(openLivePage({url:'http://fixture.test/',body:{openProbe:options},
      start:async () => { starts++; }}), {code:'INVALID_COMMAND'});
  }
  assert.equal(starts,0);
});

test('predictive probes cannot widen batch or inject a second action', () => {
  const validate = (kind, nextProbe, extra) => validateFastCommand({ schemaVersion:1, commandId:'forecast', kind,
    payload:{ actions:[{type:'click',target:{selector:'#next'}}], nextProbe, ...extra } });
  const valid = {queries:['Details']};
  assert.doesNotThrow(() => validate('browse', valid));
  for (const extra of [{observation:{}}, {openProbe:valid}]) {
    assert.throws(() => validate('browse', valid, extra), {code:'INVALID_COMMAND'});
  }
  assert.throws(() => validate('batch', valid, {preconditions:[],verify:[]}), {code:'INVALID_COMMAND'});
  for (const next of [null, {queries:[]}, {...valid,actions:[]}, {...valid,scope:'main'}]) {
    assert.throws(() => validate('browse', next), {code:'INVALID_COMMAND', statusCode:400});
  }
});

async function fixture(t, body) {
  await registerFastReferenceSelector({ selectors });
  const chrome = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html;charset=utf-8', body: '<!doctype html>' + body }));
  await page.goto('http://fixture.test/');
  const authorization = { version: 1, scope: 'profile', origins: ['http://fixture.test'], resourceIds: ['*'], accountId: 'test', allowedActions: ['click'] };
  const session = createFastSession({
    page, context: page.context(), input: { operationId: 'test', authorization, showCursor: false },
    durable: async type => type === 'authorize' ? { authorization } : { acknowledged: true }
  });
  t.after(() => session.dispose());
  let id = 0;
  const run = (kind, payload) => session.execute({ schemaVersion: 1, operationId: 'test',
    commandId: 'p' + (++id), authorizationVersion: 1, kind, payload });
  return { page, run, probe: payload => run('probe', payload) };
}

test('probe is bounded and cannot set action, identity, or script fields', () => {
  const request = { queries: ['Search', '排序'], regions: ['main'], maxItems: 3, includeBlockers: true };
  assert.deepEqual(validateProbe(request), request);
  for (const change of [{ queries: [] }, { queries: [' '] }, { queries: Array(7).fill('x') }, { queries: ['q'.repeat(129)] },
    { offset: -1 }, { maxItems: 5 }, { scope: '' }, { regions: ['main()'] }, { includeBlockers: 1 }, { value: 'x' }, { script: true }]) {
    assert.throws(() => validateProbe({ ...request, ...change }), { code: 'INVALID_COMMAND' });
  }
});

test('100 Chrome combinations: prefer the one exact unobstructed target across 10 regions and 10 decoys', async t => {
  const { page, probe } = await fixture(t, '<div id="fixture"></div>');
  const regions = [
    ['main', 'main'], ['aside role="navigation"', 'navigation'], ['header', 'banner'], ['footer', 'contentinfo'],
    ['section role="dialog"', 'dialog'], ['form', 'form'], ['section role="search"', 'search'],
    ['article', 'article'], ['div role="table"', 'table'], ['pre', 'code']
  ];
  const decoys = [
    '<button disabled>Inspect</button>', '<button aria-disabled="true">Inspect</button>',
    '<button style="visibility:hidden">Inspect</button>', '<button style="opacity:0">Inspect</button>',
    '<div inert><button>Inspect</button></div>', '<button style="pointer-events:none">Inspect</button>',
    '<button style="position:absolute;top:1400px">Inspect</button>',
    '<span style="position:relative"><button>Inspect</button><i style="position:absolute;inset:-5px;opacity:0"></i></span>',
    '<button>Inspect the other record</button>', '<span style="display:inline-block;overflow:hidden;width:1px"><button style="margin-left:20px">Inspect</button></span>'
  ];
  let count = 0;
  for (const [tag, region] of regions) for (const decoy of decoys) {
    const markup = '<div>' + decoy + '</div><' + tag + '><button aria-label="Inspect">Correct</button></' + tag.split(' ')[0] + '>';
    await page.locator('#fixture').evaluate((el, html) => { el.innerHTML = html; }, markup);
    const reply = await probe({ queries: ['inspect'], includeBlockers: true, maxItems: 1 });
    assert.equal(reply.status, 'confirmed', JSON.stringify(reply.result));
    const hit = reply.result.matches[0];
    assert.equal(hit.count, 2, markup);
    assert.ok(hit.recommended, markup);
    assert.equal(hit.recommended, hit.candidates[0].ref);
    assert.equal(hit.candidates[0].region, region, markup);
    assert.equal(hit.candidates[0].pointer, undefined);
    assert.equal(hit.candidates[0].match, 'exact');
    count++;
  }
  assert.equal(count, 100);
});

test('single browser snapshot, aliases separate from exact hits, no guessing between records or on partial pages', async t => {
  const { page, run, probe } = await fixture(t, '<nav><button>Search</button></nav><main><article><h2>One</h2><button>Open</button></article>' +
    '<article><h2>Two</h2><button>Open</button></article><button>Find out more</button><button>Sort-by</button></main>');
  const evaluate = page.evaluate.bind(page);
  let snapshots = 0;
  page.evaluate = (fn, arg) => { if (arg?.maxItems) snapshots++; return evaluate(fn, arg); };
  const request = { queries: ['Search', 'Open', '搜索', 'sort by', 'Find out', 'Unknown'], regions: ['main'] };
  const reply = await probe(request);
  assert.equal(snapshots, 1);
  const compact = compactOperationsReply(reply);
  const [search, open, zh, sort, find, absent] = compact.result.matches;
  assert.equal(search.recommended, search.candidates[0].ref);
  assert.equal(open.recommended, undefined);
  assert.ok(open.ambiguous);
  assert.deepEqual(open.candidates.map(item => item.context), ['One', 'Two']);
  assert.equal(zh.candidates[0].match, 'related');
  assert.equal(zh.recommended, undefined);
  assert.equal(sort.candidates[0].match, 'related');
  assert.equal(find.candidates[0].match, 'contains');
  assert.equal(absent.count, 0);
  assert.equal(siteSkillScene(reply), null);
  const link = await run('find', { query: 'open', role: 'button' });
  assert.equal(link.result.ambiguous, true);
  assert.equal(link.result.recommended, undefined);
  assert.deepEqual(compactOperationsReply(link).result.items.map(item => item.context), ['One', 'Two']);
  await page.evaluate(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<p>Text</p>'.repeat(2050) + '<button>Search</button>'));
  const partial = await probe({ queries: ['Search'] });
  assert.equal(partial.result.partialSearch, true);
  assert.equal(partial.result.matches[0].recommended, undefined);
  assert.equal(partial.result.continuation.offset, 2048);
  const end = await probe({ queries: ['Search'], ...partial.result.continuation });
  assert.equal(end.result.matches[0].count, 1);
  assert.equal(end.result.matches[0].recommended, undefined);
  assert.equal(end.result.continuation, undefined);
});

test('same-name links inside one article retain the preceding public group, not the first heading', async t => {
  const {run,probe} = await fixture(t, '<article><h1>Research</h1>' +
    '<div><h2>Climate</h2><p><a href="/a">Topics</a></p></div>' +
    '<div><h2>Coasts</h2><a href="/b" style="position:absolute;top:4000px">Topics</a></div>' +
    '<h2 data-private>never-leak</h2><a href="/c">Details</a></article>');
  const result = (await probe({ queries:['Topics','Details'] })).result;
  assert.deepEqual(result.matches[0].candidates.map(x => x.context), ['Climate','Coasts']);
  assert.equal(result.matches[0].ambiguous, true);
  assert.equal(result.matches[0].recommended, undefined);
  assert.equal(result.matches[1].candidates[0].context, undefined);
  assert.doesNotMatch(JSON.stringify(result), /never-leak/);
  const find = await run('find',{role:'link',query:'Topics'});
  assert.deepEqual(find.result.items.map(x => x.context), ['Climate','Coasts']);
  assert.equal(find.result.recommended, undefined);
});

test('one probe returns the target and live bounded close choices without taking or recommending consent', async t => {
  const {page,run,probe} = await fixture(t,'<main><button>Catalog</button></main>');
  const input = {queries:['Catalog','Accept all','Missing'],includeBlockers:true};
  assert.ok((await probe(input)).result.matches[0].recommended);
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
    '<aside role="dialog" aria-modal="true" style="position:fixed;bottom:0"><h2>Cookie choices</h2>' +
    '<button>Accept all</button><button disabled>Reject</button><button>Reject all and subscribe</button>' +
    '<button><svg></svg></button><button style="opacity:0">Close dialog</button>' +
    '<button onclick="this.parentElement.remove()">Reject all</button><button>Only necessary cookies</button>' +
    '<button aria-label="Close"></button><button>Dismiss</button></aside>'));
  const result = compactOperationsReply(await probe(input)).result;
  assert.deepEqual(result.blockers,['dialog']);
  assert.ok(result.matches[0].candidates[0].ref);
  for (const match of result.matches) assert.equal(match.recommended,undefined);
  assert.equal(result.blockerPanel.title,'Cookie choices');
  assert.deepEqual(result.blockerPanel.controls.map(c=>c.label),['Reject all','Only necessary cookies','Close']);
  const scoped = await probe({...input,scope:'main'});
  assert.deepEqual(scoped.result.blockers,['dialog']);
  assert.equal(scoped.result.blockerPanel,undefined);
  assert.equal(scoped.result.matches[0].recommended,undefined);
  const silent = await probe({queries:['Catalog']});
  assert.equal(silent.result.blockerPanel,undefined);
  assert.equal(silent.result.matches[0].recommended,undefined);
  await page.locator('aside').evaluate(el=>el.removeAttribute('aria-modal'));
  assert.equal((await probe(input)).result.matches[1].recommended,undefined);
  assert.equal(await page.locator('aside').count(),1);
  const ref = result.blockerPanel.controls[0].ref;
  const click = await run('browse',{actions:[{type:'click',target:{ref}}]});
  assert.equal(click.status,'confirmed');
  assert.ok((await probe(input)).result.matches[0].recommended);
});

test('blocker hints never expose sensitive, obscured, overlapping or unnamed options', async t => {
  const {page,probe} = await fixture(t,'<main><button>Catalog</button></main>' +
    '<div role="dialog" aria-modal="true"><h2 data-private>never-leak</h2><input type="password" value="never-leak">' +
    '<button data-private>Reject</button><button data-sensitive>Close</button><button aria-hidden="true">Dismiss</button>' +
    '<button>×</button><button>Accept</button><button>仅必要</button></div>');
  const input = {queries:['Catalog'],includeBlockers:true};
  const result = await probe(input);
  assert.doesNotMatch(JSON.stringify(result), /never-leak/);
  assert.equal(result.result.blockerPanel.title,undefined);
  assert.deepEqual(result.result.blockerPanel.controls.map(c=>c.label),['仅必要']);
  await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<dialog open><button>Dismiss</button></dialog>'));
  assert.equal((await probe(input)).result.blockerPanel,undefined);
  await page.evaluate(()=>document.querySelector('div').setAttribute('hidden',''));
  assert.equal((await probe(input)).result.blockerPanel.controls[0].label,'Dismiss');
  await page.evaluate(()=>document.querySelector('dialog').innerHTML='<button>Reject<i style="position:fixed;inset:0"></i></button><i style="position:fixed;inset:0"></i>');
  assert.equal((await probe(input)).result.blockerPanel,undefined);
});

test('probe and find return live references; compact find never recommends a cropped hit', async t => {
  const { page, run, probe } = await fixture(t, '<button disabled>Review</button><button onclick="this.textContent=\'Accepted\'">Review</button>');
  const result = await probe({ queries: ['Review'], includeBlockers: true });
  assert.deepEqual(result.result.blockers, ['disabled']);
  const ref = result.result.matches[0].recommended;
  const search = await run('find', { query: 'review', role: 'button' });
  assert.equal(search.result.recommended, ref);
  assert.equal(compactOperationsReply(search, { maxItems: 1 }).result.recommended, undefined);
  assert.equal(compactOperationsReply(search).result.recommended, ref);
  const click = await run('browse', { actions: [{ type: 'click', target: { ref }, expected: { selector: 'button:enabled', text: 'Accepted' } }] });
  assert.equal(click.status, 'confirmed');
  assert.equal(await page.textContent('button:enabled'), 'Accepted');
});

test('scope candidates are bounded, selectable and not silently substituted; private previews never leak', async t => {
  const { run, probe } = await fixture(t, '<main><pre>First <span data-private>never-leak</span></pre><pre>Second</pre>' +
    '<pre data-private>never-leak</pre><article><h2 data-sensitive>never-leak</h2><button>Open</button></article>' +
    '<p>token=never-leak</p><input aria-label="Search" value="never-leak"><textarea>never-leak</textarea>' +
    '<button disabled>Open</button></main>');
  for (const req of [['observe', { scope: 'pre' }], ['find', { query: 'First', scope: 'pre' }], ['probe', { queries: ['First'], scope: 'pre' }]]) {
    const r = await run(...req);
    assert.equal(r.reason, 'CONTEXT_INSUFFICIENT');
    const { matches, scopeCandidates } = compactOperationsReply(r).result.details;
    assert.equal(matches, 3);
    assert.deepEqual(scopeCandidates.map(c => c.summary), ['First', 'Second']);
    assert.doesNotMatch(JSON.stringify(scopeCandidates), /never-leak/);
    const read = await run('observe', { ref: scopeCandidates[1].ref });
    assert.equal(read.status, 'confirmed', read.reason);
    assert.equal(read.result.items[0].text, 'Second');
  }
  const missing = await run('observe', { scope: 'aside' });
  assert.equal(missing.reason, 'CONTEXT_INSUFFICIENT');
  assert.equal(missing.result.details.scopeCandidates[0].region, 'main');
  const result = await probe({ queries: ['never-leak', 'Open', 'Search'] });
  assert.equal(result.result.matches[0].count, 0);
  assert.doesNotMatch(JSON.stringify(result), /never-leak/);
});

test('a hidden loader or modal is not active, duplicate records and loading suppress suggestions', async t => {
  const { page, run, probe } = await fixture(t, '<progress hidden></progress><dialog aria-modal="true"></dialog>' +
    '<main><article><h2>Item</h2><button>Inspect</button></article>' +
    '<article><h2>Item</h2><button style="position:absolute;top:2000px">Inspect</button></article>' +
    '<button>Next</button></main>');
  const input = { queries: ['Inspect', 'Next'], includeBlockers: true };
  const r = await probe(input);
  assert.equal(r.result.matches[0].ambiguous, true);
  assert.equal(r.result.matches[0].recommended, undefined);
  assert.ok(r.result.matches[1].recommended);
  assert.deepEqual(r.result.blockers, []);
  assert.equal(r.result.loading, false);
  const find = await run('find', { query: 'inspect' });
  assert.equal(find.result.ambiguous, true);
  assert.equal(find.result.recommended, undefined);
  await page.locator('progress').evaluate(el => el.hidden = false);
  const busy = await probe(input);
  assert.equal(busy.result.loading, true);
  assert.equal(busy.result.matches[1].recommended, undefined);
});

test('compact oversized probe preserves genuine ambiguity, context, totals and every query', async t => {
  const queries = Array.from({ length: 6 }, (_, i) => 'Query ' + i + ' ' + 'word '.repeat(13).trim());
  const { probe } = await fixture(t, '<main>' + queries.map((text, i) => '<article><h2>' + 'Context '.repeat(7) + '</h2>' +
    ('<button ' + (i === 1 ? 'disabled' : '') + '>' + text + '</button>').repeat(4) + '</article>').join('') + '</main>');
  const full = await probe({ queries, maxItems: 4, includeBlockers: true });
  const reply = compactOperationsReply(full);
  assert.equal(reply.status, 'confirmed');
  assert.ok(JSON.stringify(full).length > 4000);
  assert.ok(JSON.stringify(reply).length <= 4000);
  assert.equal(reply.result.matches.length, 6);
  for (const [index, group] of reply.result.matches.entries()) {
    assert.equal(group.queryIndex, index);
    assert.equal(group.count, 4);
    assert.equal(group.truncated, true);
    assert.equal(Boolean(group.ambiguous), index !== 1);
    assert.equal(group.recommended, undefined);
    assert.ok(group.candidates[0].context);
    assert.equal(full.result.matches[index].candidates.length, 4);
  }
});
