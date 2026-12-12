import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createFastBrowser } from '../src/runtime/fast-browser.mjs';

const choose = {
  type: 'click', effect: false, target: { selector: '#choice' },
  expected: { selector: '#count', text: '1' }
};

async function fixture(t) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const adapter = createFastBrowser({ page, context: page.context() });
  t.after(() => adapter.dispose());
  return { page, adapter };
}

const menu = `<style>#choice{width:200px;padding:20px}</style>
  <div role="option" id="choice" onclick="count.textContent++">Choose</div>
  <output id="count">0</output>`;

test('a menu gets one verified click even if the background scroll trial stalls', async t => {
  const { page, adapter } = await fixture(t);
  await page.setContent(menu);
  const result = await adapter.act(choose);
  assert.equal(result.method, 'verified-option-point');
  assert.equal(await page.textContent('#count'), '1');

  // Inject only the transport timeout. Visibility, hit testing and actual
  // pointer input still use Chrome and a real document.
  const locator = page.locator.bind(page);
  page.locator = (...args) => {
    const loc = locator(...args);
    const getHandle = loc.elementHandle.bind(loc);
    loc.elementHandle = async options => {
      const node = await getHandle(options);
      node.click = async opts => {
        assert.equal(opts.trial, true, 'must never repeat native scroll for dispatch');
        throw Object.assign(new Error('scroll stalled'), { name: 'TimeoutError' });
      };
      return node;
    };
    return loc;
  };
  await page.mouse.move(500, 500);
  await page.setContent(menu);
  assert.equal((await adapter.act(choose)).trialTimedOut, true);
  assert.equal(await page.textContent('#count'), '1');

  await page.setContent(menu + '<div style="position:fixed;inset:0;opacity:0" id="mask"></div>');
  await page.evaluate(() => setTimeout(() => document.querySelector('#mask').remove(), 400));
  await adapter.act(choose);
  assert.equal(await page.textContent('#count'), '1');

  await page.setContent(menu + '<div style="position:fixed;inset:0;opacity:0"></div>');
  await assert.rejects(adapter.act(choose, 1000), { code: 'TARGET_NOT_ACTIONABLE' });
  assert.equal(await page.textContent('#count'), '0');

  for (const change of ['cover', 'disable', 'replace', 'rename']) {
    await page.mouse.move(500, 500);
    await page.setContent(menu);
    await page.evaluate(change => {
      const option = document.querySelector('#choice');
      option.onpointermove = () => {
        if (change === 'replace') option.replaceWith(option.cloneNode(true));
        if (change === 'rename') option.textContent = 'Other';
        if (change === 'disable') option.setAttribute('aria-disabled', 'true');
        if (change === 'cover') {
          const mask = document.createElement('div');
          mask.style.cssText = 'position:fixed;inset:0;opacity:0';
          mask.onclick = () => { document.querySelector('#count').textContent = 'wrong'; };
          document.body.append(mask);
        }
      };
    }, change);
    await assert.rejects(adapter.act(choose), { code: ['replace', 'rename'].includes(change) ? 'STALE_OBSERVATION' : 'TARGET_NOT_ACTIONABLE' });
    assert.equal(await page.textContent('#count'), '0', change);
  }
});

test('a lost click ACK requires a verified change on the exact same checkbox; never replay it', async t => {
  const { page, adapter } = await fixture(t);
  const locator = page.locator.bind(page);
  let calls = 0, dispatch = true;
  page.locator = (...args) => {
    const loc = locator(...args);
    const click = loc.click.bind(loc);
    loc.click = async opts => {
      calls++;
      if (dispatch) await click(opts);
      throw Object.assign(new Error('ACK missing'), { name: 'TimeoutError' });
    };
    return loc;
  };
  await page.setContent('<input id="a" type="checkbox"><label for="a">Switch</label><input type="checkbox" id="b">');
  const action = { ...choose, target: { selector: 'label' }, expected: { selector: '#a', checked: true } };
  assert.equal((await adapter.act(action)).method, 'checked-transition-after-timeout');
  assert.equal(await adapter.condition(action.expected), true);
  assert.equal(calls, 1);
  dispatch = false;
  await assert.rejects(adapter.act(action), /ACK missing/);
  await assert.rejects(adapter.act({ ...action, expected: { selector: '#b', checked: true } }), /ACK missing/);
  await assert.rejects(adapter.act({ ...action, effect: true }), /ACK missing/);
  assert.equal(calls, 4);
});

test('Escape waits for the modal entrance without waiting on an endless spinner', async t => {
  const { page, adapter } = await fixture(t);
  await page.setContent(`<div id="box" role="dialog"><i>Busy</i></div>
    <script>
      const entry = box.animate([{opacity:0},{opacity:1}], 2100);
      box.firstChild.animate([{opacity:0},{opacity:1}], {duration:200, iterations:Infinity});
      window.keys = 0;
      onkeydown = e => {
        keys++;
        if (e.key === 'Escape' && entry.playState === 'finished') box.hidden = true;
      };
    </script>`);
  const expected = { selector: '#box', state: 'hidden' };
  await adapter.act({ type: 'key', value: 'Escape', expected, effect: false });
  assert.equal(await adapter.condition(expected), true);
  assert.equal(await page.evaluate(() => window.keys), 1);
});

test('vertical list drags clear the destination midpoint in both directions', async t => {
  const { page, adapter } = await fixture(t);
  await page.setContent(`<style>li{height:70px;width:150px}</style><ul>
    <li draggable="true">A</li><li draggable="true">B</li><li draggable="true">C</li></ul>
    <script>
      let source;
      ondragstart = e => {source = e.target; e.dataTransfer.setData('text/plain', 'item')};
      ondragover = e => e.preventDefault();
      ondrop = e => {
        e.preventDefault();
        const to = e.target, rect = to.getBoundingClientRect();
        if (e.clientY > rect.top + rect.height * .65) to.after(source);
        if (e.clientY < rect.top + rect.height * .35) to.before(source);
      };
    </script>`);
  for (const [target, order] of [['C', 'BCA'], ['B', 'ABC']]) {
    await adapter.act({ type: 'drag', effect: false, target: { selector: 'li:text-is("A")' },
      to: { selector: 'li:text-is("' + target + '")' }, expected: { selector: 'li:first-child', text: order[0] } });
    assert.equal((await page.locator('li').allTextContents()).join(''), order);
  }
});
