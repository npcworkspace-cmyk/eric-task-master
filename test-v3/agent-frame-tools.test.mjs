import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import * as playwright from 'playwright';
import { createAgentFrameTools, registerAgentFrameSelector } from '../src/runtime/agent-frame-tools.mjs';

async function fixture(t, name, html) {
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(html(request));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://${name}:${server.address().port}`;
}

test('authorizes two real origins, reads closed/open author Shadow DOM, and pins exact native targets', { timeout: 30_000 }, async (t) => {
  const child = await fixture(t, 'child.localhost', () => `<!doctype html><main>
    <div id="closed"></div><div id="open"></div><div id="answer"></div>
    <div data-private><button>Private child</button></div>
    <input type="password" value="password-na" aria-label="Private field">
    <script>
      const answer = document.querySelector('#answer');
      const hidden = document.querySelector('#closed').attachShadow({ mode:'closed' });
      const open = document.querySelector('#open').attachShadow({ mode:'open' });
      const button = document.createElement('button'); button.textContent='Closed widget';
      button.addEventListener('click', event => answer.textContent=event.isTrusted ? 'native clicked' : 'synthetic clicked');
      hidden.append(button);
      open.innerHTML = '<button>Open widget</button><input type="text" aria-label="Public input">';
      window.detachAndReattach = () => { button.remove(); hidden.append(button); };
      window.replaceClosedNode = () => { button.replaceWith(button.cloneNode(true)); };
    </script>`);
  const top = await fixture(t, '127.0.0.1', (request) => request.url === '/same'
    ? '<!doctype html><button>Same-origin frame</button>'
    : `<!doctype html><iframe src="${child}/page"></iframe><iframe src="/same"></iframe>`);
  await registerAgentFrameSelector(playwright);
  const browser = await playwright.chromium.launch({ channel: 'chrome', headless: true, args: ['--site-per-process', '--no-proxy-server'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(top);
  const childFrame = page.frames().find((frame) => frame.url() === `${child}/page`);
  assert(childFrame, 'cross-origin fixture frame mounted');
  assert.equal(await childFrame.locator('#closed').evaluate((host) => host.shadowRoot), null, 'page JS cannot pierce the closed root');

  let origins = [top, '*'];
  const tools = createAgentFrameTools({ getOrigins: () => origins });
  t.after(() => tools.dispose());
  assert.deepEqual(tools.frames(page).map((frame) => frame.origin), [top, top]);
  const sameFrame = await tools.inspect(page, { frameUrl: `${top}/same` });
  const sameButton = sameFrame.items.find((item) => item.text === 'Same-origin frame');
  assert.equal(await (await tools.locator(page, sameButton)).innerText(), 'Same-origin frame');
  await assert.rejects(tools.inspect(page, { frameUrl: childFrame.url() }), { code: 'FRAME_ORIGIN_DENIED' });
  origins = [top, child];

  const frame = tools.frames(page).find((item) => item.origin === child);
  const inspect = () => tools.inspect(page, { frameId: frame.frameId, shadowOnly: true });
  const scene = await inspect();
  assert.equal(scene.frame.frameId, frame.frameId);
  const closed = scene.items.find((item) => item.name === 'Closed widget');
  const open = scene.items.find((item) => item.name === 'Open widget');
  const field = scene.items.find((item) => item.name === 'Public input');
  assert.equal(closed?.shadow, 'closed', JSON.stringify(scene));
  assert.equal(open?.shadow, 'open', JSON.stringify(scene));
  assert.equal(JSON.stringify(scene).includes('password-na'), false);
  const pinned = await tools.locator(page, closed);
  assert.equal(await pinned.innerText(), 'Closed widget');
  await pinned.click();
  assert.equal(await childFrame.locator('#answer').innerText(), 'native clicked');
  const text = await tools.locator(page, field);
  await text.fill('fixture text');
  assert.equal(await text.inputValue(), 'fixture text');
  await childFrame.evaluate(() => window.detachAndReattach());
  await assert.rejects(tools.locator(page, closed), { code: 'STALE_OBSERVATION' });
  const fresh = (await inspect()).items.find((item) => item.name === 'Closed widget');
  await childFrame.evaluate(() => window.replaceClosedNode());
  await assert.rejects(tools.locator(page, fresh), { code: 'STALE_OBSERVATION' });

  await page.evaluate((src) => {
    const duplicate = document.createElement('iframe');
    duplicate.src = src;
    document.body.append(duplicate);
  }, childFrame.url());
  await page.waitForFunction((src) => document.querySelectorAll(`iframe[src="${src}"]`).length === 2, childFrame.url());
  for (let count = 0; count < 50 && page.frames().filter((value) => value.url() === childFrame.url()).length < 2; count++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await assert.rejects(tools.inspect(page, { frameUrl: childFrame.url() }), { code: 'AMBIGUOUS_TARGET' });
  const newPin = (await inspect()).items.find((item) => item.name === 'Open widget');
  await childFrame.goto(`${child}/next-document`);
  await assert.rejects(tools.locator(page, newPin), { code: 'STALE_OBSERVATION' });
  await assert.rejects(inspect(), { code: 'STALE_FRAME' });
  origins = [child]; // Authorizing the child alone must not authorize its enclosing page.
  await assert.rejects(tools.inspect(page, { frameUrl: top }), { code: 'FRAME_ORIGIN_DENIED' });
});
