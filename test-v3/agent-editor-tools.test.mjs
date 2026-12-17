import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startManager } from '../src/manager.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

test('the real Agent CLI pastes text, TSV and safe HTML without system clipboard or private editor access', { timeout: 60000 }, async (t) => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'agent-editor-test-'));
  let manager, unexpected = 0;
  const site = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Content-Security-Policy', "require-trusted-types-for 'script'; trusted-types 'none'");
    if (request.url === '/must-not-load') { unexpected++; response.end(); return; }
    response.end(`<!doctype html><main>
    <label>Plain text <textarea id="plain" data-editor="literal">before SELECT after</textarea></label>
    <output id="input-status">None yet</output>
    <div id="grid" contenteditable="true" data-editor="tsv">Paste table here</div><output id="grid-status">None yet</output>
    <div id="rich" contenteditable="true" data-editor="rich">Paste formatted table here</div><output id="rich-status">No HTML yet</output>
    <section data-private><textarea id="private">never changed</textarea></section>
    <section data-sensitive><textarea id="sensitive">never changed</textarea></section>
    <section data-secret><textarea id="secret">never changed</textarea></section>
    <input id="explicit" type="password" value="never changed">
    <output id="private-status">No paste</output><output id="clipboard-status">No clipboard calls</output>
    <div id="passage">Visible <b>selected</b> text</div>
    <div id="mixed">Start <span data-private>Protected</span> end</div>
    <button id="select-public">Select public text</button><button id="select-mixed">Select private-containing text</button>
    <script>
      const get = id => document.getElementById(id);
      try { for (const method of ['read', 'write', 'readText', 'writeText']) {
        navigator.clipboard[method] = () => { get('clipboard-status').textContent = method; throw Error('unavailable'); };
      } } catch {}
      Element.prototype.setHTML = () => { get('clipboard-status').textContent = 'Page saw raw HTML'; throw Error('unavailable'); };
      get('plain').addEventListener('focus', () => get('plain').setSelectionRange(7, 13));
      get('plain').addEventListener('input', event => get('input-status').textContent = event.inputType);
      get('grid').addEventListener('paste', event => {
        const expected = '一\\t二\\n三\\t🙂';
        if (event.clipboardData.getData('text/plain') !== expected || event.clipboardData.getData('text/tab-separated-values') !== expected ||
            event.clipboardData.types.includes('text/html') || event.clipboardData.files.length) return;
        event.preventDefault();
        get('grid-status').textContent = '4 cells accepted';
      });
      get('rich').addEventListener('paste', event => {
        const data = event.clipboardData;
        const expectedHtml = '<p><strong>Q4</strong></p><table><tbody><tr><th>City</th><th>Count</th></tr><tr><td>Oslo</td><td>4</td></tr></tbody></table>source';
        event.preventDefault();
        get('rich-status').textContent = data.getData('text/html') === expectedHtml && data.getData('text/plain') === 'Q4\\nCity\\tCount\\nOslo\\t4\\nsource' ? 'Rich paste sanitized' : 'Unexpected clipboard formats';
      });
      for (const id of ['private', 'explicit']) get(id).addEventListener('paste', () => get('private-status').textContent = 'Private paste received');
      for (const [button, target] of [['select-public', 'passage'], ['select-mixed', 'mixed']]) get(button).addEventListener('click', () => {
        const range = document.createRange(); range.selectNodeContents(get(target));
        const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      });
    </script></main>`);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(async () => {
    await manager?.stop();
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  async function call(...args) {
    const { stdout } = await exec(process.execPath, [cli, ...args, '--state-dir', state, '--port', String(manager.address.port), '--json'], { windowsHide: true });
    return JSON.parse(stdout);
  }
  const { profile } = await call('profiles', 'create', 'Isolated editor QA');
  const url = `http://127.0.0.1:${site.address().port}/`;
  const authorization = { origins: [new URL(url).origin], allowedActions: ['navigate', 'read', 'read-selection', 'click', 'paste-content'] };
  const operation = await call('ops', 'start', '--profile', profile.id, '--input', JSON.stringify({ authorization }));
  const run = (kind, payload) => call('ops', 'command', operation.id, '--detail', 'full', '--input', JSON.stringify({ kind, payload }));
  const batch = (...actions) => run('batch', { actions });
  const assertConfirmed = (reply) => assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
  assertConfirmed(await batch({ type: 'navigate', value: url, effect: false, expected: { url } }));

  const literal = '<img src=/must-not-load> 合同';
  const text = { type: 'paste-content', target: { selector: '#plain' }, value: literal,
    expected: { selector: '#plain', value: `before ${literal} after` } };
  const prepared = await run('prepare', { action: text, guards: [{ selector: '#plain', attribute: 'data-editor', equals: 'literal' }] });
  assertConfirmed(prepared);
  assert.ok(prepared.result.preflightId);
  const inserted = await batch({ ...text, preflightId: prepared.result.preflightId });
  assertConfirmed(inserted);
  assert.equal(inserted.result.verification.businessResultVerified, true);
  assert.equal(inserted.result.actions[0].result.delivery, 'plain-text-insertion');
  assert.equal(Object.values(inserted.result.actions[0].result).includes(literal), false);

  const tsv = { type: 'paste-content', format: 'tsv', target: { selector: '#grid' }, value: '一\t二\n三\t🙂',
    expected: { selector: '#grid-status', text: '4 cells accepted' } };
  const grid = await batch(tsv);
  assertConfirmed(grid);
  assert.equal(grid.result.verification.businessResultVerified, true);
  assert.equal(grid.result.actions[0].result.delivery, 'page-paste-event');

  const rich = { type: 'paste-content', format: 'html', target: { selector: '#rich' },
    value: '<p style="color:red" data-hidden="discard" onclick="IGNORE"><strong>Q4</strong></p><table><tr><th>City</th><th>Count</th></tr>' +
      '<tr><td>Oslo</td><td>4</td></tr></table><a href="/must-not-load">source</a><img src="/must-not-load"><!--discard-->' +
      '<style>.a {color:red}</style><script>DISCARD</script><iframe src="/must-not-load"></iframe>',
    expected: { selector: '#rich-status', text: 'Rich paste sanitized' } };
  const tooLarge = await batch({ ...rich, value: '<strong>x</strong>'.repeat(510) });
  assert.equal(tooLarge.status, 'stopped', JSON.stringify(tooLarge));
  assert.equal(tooLarge.result.code, 'PASTE_HTML_TOO_COMPLEX');
  assert.equal(tooLarge.unresolvedActionCount, 0);
  const formatted = await batch(rich);
  assertConfirmed(formatted);
  assert.equal(formatted.result.verification.businessResultVerified, true);
  assert.equal(formatted.result.actions[0].result.delivery, 'page-paste-event');

  for (const selector of ['#private', '#explicit', '#sensitive', '#secret']) {
    const refused = await batch({ ...tsv, target: { selector }, expected: { selector: '#private-status', text: 'Private paste received' } });
    assert.equal(refused.status, 'stopped', JSON.stringify(refused));
    assert.equal(refused.result.code, 'PASTE_TARGET_UNSAFE');
    assert.equal(refused.unresolvedActionCount, 0);
  }
  const read = await batch(...['#input-status', '#clipboard-status', '#private-status'].map(selector => ({ type: 'read', target: { selector } })));
  assertConfirmed(read);
  assert.deepEqual(read.result.actions.map(action => action.text), ['insertFromPaste', 'No clipboard calls', 'No paste']);
  assert.equal(unexpected, 0);
  const selectText = (selector) => batch({ type: 'read-selection', target: { selector } });
  assertConfirmed(await batch({ type: 'click', target: { selector: '#select-public' } }));
  const selected = await selectText('#passage');
  assertConfirmed(selected);
  assert.equal(selected.result.actions[0].text, 'Visible selected text');
  const outside = await selectText('#mixed');
  assert.equal(outside.result.code, 'SELECTION_OUTSIDE_TARGET');
  assertConfirmed(await batch({ type: 'click', target: { selector: '#select-mixed' } }));
  for (const selector of ['#mixed', '#private', '#explicit', '#sensitive', '#secret']) {
    const protectedRead = await selectText(selector);
    assert.equal(protectedRead.status, 'stopped');
    assert.equal(protectedRead.result.code, 'SELECTION_PRIVATE');
    assert.equal(protectedRead.unresolvedActionCount, 0);
  }
  for (const invalid of [{ ...tsv, format: 'rtf' }, { ...tsv, kind: 'read' }, { ...tsv, effect: false }, { ...tsv, expected: undefined }]) {
    await assert.rejects(batch(invalid), (error) => String(error.stderr).includes('INVALID_PASTE_CONTENT'));
  }
});
