import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, selectors } from 'playwright';
import { createFastSession } from '../src/runtime/fast-session.mjs';
import { registerFastReferenceSelector } from '../src/runtime/fast-reference-selector.mjs';
import { compactOperationsReply } from '../src/lib/operations-reply.mjs';

async function fixture(t, body) {
  await registerFastReferenceSelector({ selectors });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' + body }));
  await page.goto('http://fixture.test/');
  const authorization = { version: 1, scope: 'profile', origins: ['http://fixture.test'], resourceIds: ['*'], accountId: 'test', allowedActions: ['click'] };
  const session = createFastSession({
    page, context: page.context(), input: { operationId: 'test', authorization, showCursor: false },
    durable: async type => type === 'authorize' ? { authorization } : { acknowledged: true }
  });
  t.after(() => session.dispose());
  let index = 0;
  const run = (kind, payload) => session.execute({ schemaVersion: 1, operationId: 'test',
    commandId: 'c' + (++index), authorizationVersion: 1, kind, payload });
  return { run, page, find: payload => run('find', payload) };
}

test('find reaches item 586 in one snapshot, matches normalized labels after redaction and preserves live identity', async t => {
  const { page, find, run } = await fixture(t, '<button>Wheelchairs and rollator</button><main>' +
    '<p>Other text not related to query</p>'.repeat(584) +
    '<button onclick="this.textContent=\'Opened\'">Ｗheelchairs and rollator</button></main>');
  const evaluate = page.evaluate.bind(page);
  let captures = 0;
  page.evaluate = (fn, arg) => {
    if (arg?.maxItems) captures++;
    return evaluate(fn, arg);
  };
  const query = { role: 'button', query: 'wheelchairs and rollator', exact: true };
  const full = await find({ ...query, scope: 'main' });
  assert.equal(full.status, 'confirmed', full.reason);
  assert.equal(captures, 1);
  const { result } = compactOperationsReply(full);
  assert.deepEqual(result.search, { from: 0, to: 586, total: 586 });
  assert.equal(result.partialSearch, false);
  assert.equal(result.matchedInWindow, 1);
  const [{ ref, searchIndex }] = result.items;
  assert.equal(searchIndex, 585);
  assert.equal((await find({ ...query, within: { selector: 'main' } })).result.items[0].ref, ref);
  const click = await run('browse', { actions: [{ type: 'click', target: { ref }, expected: { selector: 'main button', text: 'Opened' } }] });
  assert.equal(click.status, 'confirmed', click.reason);
  assert.equal(await page.textContent('main button'), 'Opened');
  await page.locator('main button').evaluate(el => el.replaceWith(el.cloneNode(true)));
  const stale = await run('browse', { actions: [{ type: 'click', target: { ref } }] });
  assert.equal(stale.reason, 'STALE_OBSERVATION');
});

test('sparse hits page by actual scene offset through both result budgets', async t => {
  const { find } = await fixture(t, '<main>' +
    Array.from({ length: 35 }, (_, i) => '<p>Noise</p>'.repeat(8) + '<button>Pick ' + i + '</button>').join('') + '</main>');
  const query = { role: 'button', query: 'pick' };
  const reply = await find(query);
  assert.equal(reply.status, 'confirmed');
  assert.equal(reply.result.matchedInWindow, 35);
  assert.equal(reply.result.items.length, 24);
  assert.equal(reply.result.continuation.offset, 225);
  const { result } = compactOperationsReply(reply, { maxItems: 3 });
  assert.deepEqual(result.items.map(x => x.searchIndex), [9, 18, 27]);
  assert.equal(result.partialSearch, true);
  assert.equal(result.continuation.offset, 36);
  const next = await find({ ...query, ...result.continuation, maxItems: 1 });
  assert.equal(next.result.items[0].name, 'Pick 3');
  assert.equal(next.result.continuation.offset, 45);
  const last = await find({ ...query, ...reply.result.continuation });
  assert.equal(last.result.matchedInWindow, 11);
  assert.equal(last.result.continuation, null);
  assert.equal(last.result.items.at(-1).name, 'Pick 34');
  assert.equal(last.result.partialSearch, true, 'prior pages are outside this search window');
  for (const bad of [{ offset: -1 }, { offset: 0.1 }, { maxItems: 25 }, { scope: '' }, { scope: false }, { scope: 'main', within: { selector: 'main' } }]) {
    assert.equal((await find({ ...query, ...bad })).reason, 'INVALID_COMMAND');
  }
});

test('only an explicit role can absorb an empty optional query, never exact mode', async t => {
  const {find} = await fixture(t,'<button>Ignore</button><a href="/">Home</a>');
  const links = await find({role:'link',query:''});
  assert.deepEqual(links.result.items.map(row => row.name),['Home']);
  for (const bad of [{query:''},{role:'link',query:'',exact:true},{role:'link',query:' '}]) {
    assert.equal((await find(bad)).reason,'INVALID_COMMAND');
  }
});

test('partial misses offer a real next window without losing the repeated miss guard', async t => {
  const { find } = await fixture(t, '<button>Skip</button>'.repeat(2070) + '<button>Last</button>');
  const search = { query: 'last', exact: true };
  const first = (await find(search)).result;
  assert.deepEqual(first.search, { from: 0, to: 2048, total: 2072 });
  assert.equal(first.matchedInWindow, 0);
  assert.equal(first.progress.next, 'continue-search');
  assert.equal(first.continuation.offset, 2048);
  assert.equal(first.partialSearch, true);
  assert.equal((await find(search)).result.progress.remaining, 0);
  assert.equal((await find(search)).reason, 'NO_PROGRESS');
  const second = (await find({ ...search, ...first.continuation })).result;
  assert.equal(second.continuation, null);
  assert.equal(second.items[0].name, 'Last');
  assert.equal(second.items[0].searchIndex, 2071);
});

test('match uses full redacted strings, never input values, sensitive descriptors or private labels', async t => {
  const { find } = await fixture(t, '<p>' + 'A'.repeat(2200) + 'Tail Needle</p>' +
    '<input aria-label="Username" value="hiddenfixture"><input type="password" value="hiddenfixture">' +
    '<p data-sensitive id="private">hiddenfixture</p><button aria-labelledby="private"></button>' +
    '<textarea>hiddenfixture</textarea><div contenteditable><p>hiddenfixture</p></div>' +
    '<button><span data-private>hiddenfixture</span>Submit</button><p>token=hiddenfixture</p>');
  assert.equal((await find({ query: 'hiddenfixture' })).result.matchedInWindow, 0);
  const username = await find({ query: 'Username' });
  assert.equal(username.result.items[0].name, 'Username');
  assert.doesNotMatch(JSON.stringify(username), /hiddenfixture/);
  const tail = await find({ query: 'Tail Needle' });
  assert.equal(tail.result.matchedInWindow, 1);
  assert.equal(tail.result.items[0].textRange.total, 2211);
  assert.match(compactOperationsReply(tail).result.items[0].text, /Tail Needle/);
  assert.equal((await find({ query: 'A'.repeat(240), exact: true })).result.matchedInWindow, 0);
});

test('long matches resume at the first item lost to wire or agent budget, never a false miss', async t => {
  const { find } = await fixture(t, Array.from({ length: 24 }, (_, i) =>
    '<p>Noise</p><button>' + 'x'.repeat(540) + ' candidate ' + i + ' ' + 'z'.repeat(600) + '</button>').join(''));
  const reply = await find({ query: 'candidate' });
  assert.equal(reply.status, 'confirmed', reply.reason);
  assert.equal(reply.result.matchedInWindow, 24);
  const compact = compactOperationsReply(reply);
  assert.ok(compact.result.items.length < reply.result.items.length);
  for (const { result } of [reply, compact]) {
    assert.ok(result.items.length > 0 && result.items.length < 24);
    assert.equal(result.items[0].nameExact, false);
    assert.match(result.items[0].name, /candidate 0/);
    assert.equal(result.continuation.offset, (result.items.length + 1) * 2);
    const next = await find({ query: 'candidate', ...result.continuation });
    assert.equal(next.result.items[0].searchIndex, result.continuation.offset);
  }
  assert.throws(() => compactOperationsReply(reply, { maxChars: 512 }), { code: 'CONTEXT_INSUFFICIENT' });
});
