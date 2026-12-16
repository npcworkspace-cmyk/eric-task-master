import test from 'node:test';
import assert from 'node:assert/strict';
import { startMapFixture } from './fixtures/map-cli.mjs';
import { directCommand } from '../src/lib/direct-command.mjs';
import { validateFastCommand } from '../src/runtime/fast-session.mjs';

const page = `<!doctype html><main><h1>Journey</h1><input aria-label="City">
  <button onclick="lookup()">Check</button><output>Previous</output>
  <script>
    function lookup() {
      const q = document.querySelector('input').value, out = document.querySelector('output');
      fetch('/record/' + q);
      if(q === 'Same') return;
      if(q === 'Replace') { out.outerHTML='<output>New node</output>'; return; }
      if(q === 'Instant') { out.textContent = q; return; }
      setTimeout(() => {
        out.setAttribute('aria-busy','true'); out.textContent = 'Loading';
        setTimeout(() => { out.textContent = q; out.removeAttribute('aria-busy'); }, 350);
      }, 150);
    }
  </script></main>`;

test('a changed read needs a paired local trigger and one exact result ref, including on the wire', () => {
  const click = ['click',1], change = ['read',2,'changed'];
  for (const group of [[change], [['hover',1],change], [click,change,click]]) {
    assert.throws(() => directCommand(group), {code:'INVALID_CHANGED_READ'});
  }
  const command = directCommand([['key',1,'Enter'],change]);
  assert.equal(validateFastCommand(command).payload.actions[1].changed,true);
  command.payload.actions[1].target.selector='*';
  assert.throws(() => validateFastCommand(command), {code:'INVALID_CHANGED_READ'});
});

test('one dispatch waits for a new stable result; never confirms a busy placeholder or retries an unchanged result', {timeout:90000}, async t => {
  const {url,call,records} = await startMapFixture(t, page);
  const opened = await call(['open',url]);
  const {id} = opened;
  const ref = value => opened.items.find(i => i.name === value || i.text === value).ref;
  const lookup = q => call(['do',id], [['fill',ref('City'),q],['click',ref('Check')],['read',ref('Previous'),'changed']]);
  for (const q of ['Bath','Instant']) {
    const result = await lookup(q);
    assert.equal(result.status,'confirmed',JSON.stringify(result));
    const row = result.result.actions.at(-1);
    assert.equal(row.text,q);
    assert.equal(row.changed,true);
    assert.equal(row.readProof.outcome,'verified');
  }
  const unchanged = await lookup('Same');
  assert.equal(unchanged.status,'stopped',JSON.stringify(unchanged));
  assert.match(JSON.stringify(unchanged),/CHANGE_UNVERIFIED/);
  assert.equal(unchanged.result.completed,2);
  assert.equal(unchanged.result.doNotReplay,true);
  await call(['see',id]);
  const replaced = await lookup('Replace');
  assert.equal(replaced.status,'stopped',JSON.stringify(replaced));
  assert.match(JSON.stringify(replaced),/STALE_OBSERVATION/);
  assert.deepEqual(records,['Bath','Instant','Same','Replace']);
  await call(['close',id]);
});
