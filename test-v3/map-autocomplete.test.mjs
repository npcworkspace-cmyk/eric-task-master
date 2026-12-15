import assert from 'node:assert/strict';
import test from 'node:test';
import { startMapFixture } from './fixtures/map-cli.mjs';

const fixture = '<!doctype html><main><h1>Local routes</h1>' +
  '<input aria-label="City" role="combobox" aria-autocomplete="list" aria-controls="cities" aria-expanded="false">' +
  '<div id="cities" role="listbox"></div><div id="unrelated" role="listbox"></div><section></section>' +
  '<script>' + function suggestions() {
    const field = document.querySelector('input');
    field.oninput = () => {
      const own = field.value === 'Lon';
      fetch('/record/' + field.value);
      setTimeout(() => {
        const option = document.createElement('div');
        option.setAttribute('role', 'option');
        option.textContent = own ? 'London' : 'Rome';
        option.onclick = () => {
          fetch('/record/' + option.textContent);
          field.value = option.textContent;
          field.setAttribute('aria-expanded', 'false');
          option.remove();
          const heading = document.createElement('h2');
          heading.textContent = field.value + ' selected';
          document.querySelector('section').replaceChildren(heading);
        };
        field.setAttribute('aria-expanded', 'true');
        document.querySelector(own ? '#cities' : '#unrelated').appendChild(option);
      }, 400);
    };
  }.toString() + ';suggestions();</script></main>';

test('managed autocomplete waits for its option, verifies city and refuses a different list without replay',
  { timeout: 120000 }, async t => {
    const { url, call, ops, records } = await startMapFixture(t, fixture);
    const opened = await call(['ops', 'begin', url, '--profile', 'Map lab', '--goal', 'Compare local routes']);
    const autocomplete = { type: 'autocomplete', target: 'City', value: 'London', option: 'London' };
    const read = { type: 'read', target: 'London selected', expect: 'London selected' };
    const selected = await ops('execute', { after: opened.after, plan: { publicLocal: true, steps: [autocomplete, read] } });
    assert.equal(selected.verified, true, JSON.stringify(selected));
    assert.notEqual(selected.steps[0].fillCommandId, selected.steps[0].commandId);
    assert.equal(selected.steps[1].text, read.expect);
    assert.deepEqual(records, ['Lon', 'London']);
    const refused = await ops('execute', { after: selected.after, plan: {
      publicLocal: true, steps: [{ ...autocomplete, value: 'Ro', option: 'Rome' }]
    } });
    assert.equal(refused.reason, 'OPTION_UNVERIFIED', JSON.stringify(refused));
    assert.equal(refused.doNotReplay, true);
    assert.equal(refused.verified, false);
    assert.equal(refused.choices, undefined);
    assert.deepEqual(records, ['Lon', 'London', 'Ro']);
  });
