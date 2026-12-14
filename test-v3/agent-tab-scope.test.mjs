import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createFastSession } from '../src/runtime/fast-session.mjs';

const origin = 'https://fixture.test';
const home = origin + '/home', peer = origin + '/peer';

async function fixture(t, strict = false) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    return route.fulfill({ contentType: 'text/html', body:
      `<title>${name === 'private' ? 'peer' : name}</title><h1>${name}</h1>
      <span id="account" data-id="${name === 'foreign' ? 'other' : 'ours'}"></span>
      <span id="resource">${name === 'private' ? 'denied' : 'book'}</span>` });
  });
  const open = async url => {
    const page = await context.newPage();
    if (url) await page.goto(url);
    return page;
  };
  const page = await open(home);
  const authorization = { version: 1, scope: strict ? 'identity' : 'profile', accountId: 'ours',
    origins: [origin], resourceIds: strict ? ['book'] : [home, peer], allowedActions: ['read'],
    expiresAt: new Date(Date.now() + 60000).toISOString() };
  const identity = { account: { selector: '#account', attribute: 'data-id' }, resource: { selector: '#resource' } };
  const session = createFastSession({ page, context, input: { operationId: 'tabs', authorization, identity, showCursor: false },
    durable: async type => type === 'authorize' ? { authorization } : { acknowledged: true } });
  t.after(() => session.dispose());
  let index = 0;
  const send = (kind, payload = {}) => session.execute({ commandId: 'tabs-' + (++index), kind, payload,
    operationId: 'tabs', authorizationVersion: 1 });
  return { open, send };
}

for (const strict of [false, true]) {
  test(`tabs and selection share ${strict ? 'identity and resource' : 'origin and URL'} boundaries`, async t => {
    const { open, send } = await fixture(t, strict);
    const second = await open(peer);
    const initial = await send('tabs');
    assert.equal(initial.status, 'confirmed', initial.reason);
    const secondId = initial.result.find(row => row.url === peer).pageId;
    // A previously listed ID is not a permanent grant to read its next document.
    await second.goto(origin + '/private');
    const outsiders = [second, await open('https://other.test/secret'), await open(origin + '/foreign')];
    let deniedTitles = 0;
    for (const outside of outsiders) outside.title = async () => { deniedTitles++; return 'peer'; };
    const listed = await send('tabs');
    assert.deepEqual(listed.result.map(row => row.url), [home]);
    for (const selector of [{ pageId: secondId }, { title: 'peer' }, { urlIncludes: 'other.test' }]) {
      const failed = await send('select-tab', selector);
      assert.equal(failed.reason, 'TARGET_NOT_FOUND');
      assert.equal(failed.pageId, initial.pageId);
      assert.doesNotMatch(JSON.stringify(failed), /other\.test|private|foreign/);
    }
    await open(peer);
    const selected = await send('select-tab', { title: 'peer' });
    assert.equal(selected.status, 'confirmed', selected.reason);
    assert.equal(selected.url, peer);
    assert.equal(deniedTitles, 0, 'excluded tabs must not participate in title search');
    const back = await send('select-tab', { pageId: initial.pageId });
    assert.equal(back.url, home);
  });
}

test('a redirect during metadata reads never returns a foreign title or strands selection', async t => {
  const { open, send } = await fixture(t);
  const second = await open(peer);
  const initial = await send('tabs');
  const secondId = initial.result.find(row => row.url === peer).pageId;
  second.title = async () => { await second.goto('https://other.test/secret'); return 'foreign title'; };
  const listed = await send('tabs');
  assert.deepEqual(listed.result.map(row => row.url), [home]);
  await second.goto(peer);
  const evaluate = second.evaluate.bind(second);
  let redirected = false;
  second.evaluate = async (...args) => {
    if (!redirected) { redirected = true; await second.goto('https://other.test/secret'); }
    return evaluate(...args);
  };
  const refused = await send('select-tab', { pageId: secondId });
  assert.equal(refused.status, 'stopped');
  assert.equal(refused.pageId, initial.pageId);
  assert.doesNotMatch(JSON.stringify(refused), /other\.test|secret/);
  const blank = await open();
  await blank.setContent('<title>Do not expose blank document content</title>');
  const tabs = await send('tabs');
  assert.equal(tabs.result.find(row => row.url === 'about:blank').title, '');
  assert.doesNotMatch(JSON.stringify(tabs), /Do not expose/);
});

test('identity switching at the same address during title lookup is not a match', async t => {
  const { open, send } = await fixture(t, true);
  const second = await open(peer);
  second.title = async () => {
    await second.locator('#account').evaluate(node => node.dataset.id = 'other');
    return 'foreign title';
  };
  const listed = await send('tabs');
  assert.deepEqual(listed.result.map(row => row.url), [home]);
  assert.doesNotMatch(JSON.stringify(listed), /foreign title/);
});
