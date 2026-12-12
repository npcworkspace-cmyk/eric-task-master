import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { selectPortalOption } from '../src/runtime/agent-portal-select.mjs';

const pageFixture = (scenario) => `<!doctype html>
  <button id="trigger" role="combobox" ${scenario === 'no-aria' ? '' : 'aria-expanded="false"'} ${scenario === 'owned' ? 'aria-controls="owned-list"' : ''}>Status</button>
  <div role="listbox" id="unrelated"><button role="option" data-flag="unrelated">Ready for review</button></div>
  <div role="listbox" id="owned-list" hidden><button role="option" data-flag="chosen" aria-label="Ready for review">Review</button></div>
  <output id="trace">empty</output>
  <script>(() => {
    const scenario = ${JSON.stringify(scenario)};
    const trigger = document.getElementById('trigger');
    const result = document.getElementById('trace');
    result.textContent = '';
    document.body.addEventListener('click', event => {
      if (event.target.dataset.flag) result.textContent += event.target.dataset.flag + ':' + event.isTrusted;
    });
    function addList(flag, text = 'Ready for review', duplicate = false) {
      const wrap = document.createElement('div');
      wrap.setAttribute('role', 'listbox');
      const button = document.createElement('button');
      button.setAttribute('role', 'option');
      button.dataset.flag = flag;
      button.textContent = text;
      wrap.append(button);
      if (duplicate) wrap.append(button.cloneNode(true));
      document.body.append(wrap);
    }
    trigger.addEventListener('click', () => setTimeout(() => {
      if (scenario !== 'no-aria') trigger.setAttribute('aria-expanded', 'true');
      if (scenario === 'owned') {
        document.getElementById('owned-list').hidden = false;
        addList('decoy');
      } else if (scenario === 'ambiguous') {
        addList('wrong-first'); addList('wrong-second');
      } else if (scenario === 'duplicate') {
        addList('duplicate', 'Ready for review', true);
      } else if (scenario === 'replace') {
        trigger.replaceWith(trigger.cloneNode(true)); addList('replaced');
      } else if (scenario === 'case') {
        addList('wrong-case', 'ready for review');
      } else if (scenario !== 'before-click') {
        addList('chosen', 'Ready   for review');
      }
    }, 35));
  })();</script>`;

test('real Chrome selects only a new exact portal option with native input', { timeout: 30_000 }, async (t) => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pick = (options) => selectPortalOption(page.locator('#trigger'), 'Ready for review', { timeoutMs: 2000, ...options });
  const read = () => page.locator('#trace').textContent();

  for (const scenario of ['fallback', 'owned', 'no-aria']) {
    await page.setContent(pageFixture(scenario));
    assert.deepEqual(await pick(), { delivery: 'portal-option' });
    assert.equal(await read(), 'chosen:true');
  }
  for (const [scenario, code] of [['ambiguous', 'PORTAL_POPUP_AMBIGUOUS'], ['duplicate', 'PORTAL_OPTION_AMBIGUOUS'],
    ['replace', 'PORTAL_TRIGGER_CHANGED'], ['case', 'PORTAL_OPTION_NOT_FOUND']]) {
    await page.setContent(pageFixture(scenario));
    await assert.rejects(pick({ timeoutMs: 950 }), { code });
    assert.equal(await read(), '');
  }
  await page.setContent(pageFixture('fallback'));
  await assert.rejects(pick({ checkCurrent: async () => {
    if (await page.locator('#trigger').getAttribute('aria-expanded') === 'true') throw Object.assign(new Error('Account test guard changed'), { code: 'TEST_GUARD_CHANGED' });
  } }), { code: 'TEST_GUARD_CHANGED' });
  assert.equal(await read(), '');

  await page.setContent(pageFixture('before-click'));
  let started = false;
  await assert.rejects(pick({ timeoutMs: 950, checkCurrent: async () => {
    if (started) return;
    started = true;
    await page.locator('#unrelated').evaluate((old) => old.after(old.cloneNode(true)));
  } }), { code: 'PORTAL_NOT_FOUND' });
  assert.equal(await read(), '');

  await page.setContent('<iframe></iframe><div role="listbox"><button role="option">Ready for review</button></div>');
  const nested = page.mainFrame().childFrames()[0];
  await nested.setContent(pageFixture('fallback'));
  await selectPortalOption(nested.locator('#trigger'), 'Ready for review', { timeoutMs: 2000 });
  assert.equal(await nested.locator('#trace').textContent(), 'chosen:true');
});
