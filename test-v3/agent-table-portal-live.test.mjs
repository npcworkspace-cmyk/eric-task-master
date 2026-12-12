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

const application = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Local dispatch board</title>
  <style>
    body { font: 16px system-ui; margin: 20px; }
    output { display: block; padding: 4px 0; }
    #scroller { overflow: auto; width: 390px; height: 160px; border: 1px solid #888; }
    .virtual-content { height: 720px; width: 940px; position: relative; }
    table { position: sticky; inset-block-start: 0; width: 940px; table-layout: fixed; border-collapse: separate; border-spacing: 0; }
    thead { position: sticky; inset-block-start: 0; z-index: 1; }
    td, th { text-align: start; padding: 8px; background: #f5f5f5; }
    tbody th { position: sticky; inset-inline-start: 0; background: white; }
    .popup { z-index: 30; position: fixed; background: white; border: 1px solid black; padding: 6px; }
    #decoy { inset-inline-end: 20px; inset-block-start: 20px; }
    #priority-options { inset-inline-start: 220px; inset-block-start: 94px; }
    .page-spacer { height: 140vh; }
  </style>
  <main>
    <h1 id="board">Dispatch board</h1>
    <output id="visible-record">A-100</output>
    <div id="scroller" tabindex="0" role="region" aria-labelledby="board">
      <div class="virtual-content">
        <table>
          <colgroup><col style="width:128px"><col style="width:430px"><col style="width:220px"><col></colgroup>
          <thead><tr><th scope="col">Record</th><th scope="col">Description</th><th scope="col">Priority</th><th scope="col">Stage</th></tr></thead>
          <tbody>
            <tr id="virtual-row" data-row-key="A-100">
              <th scope="row"><span id="row-label">A-100</span><br><button type="button" id="history">View history</button></th>
              <td>One rendered row is reused as the inner container scrolls.</td>
              <td><button type="button" id="priority" role="combobox" aria-haspopup="listbox" aria-expanded="false">Change priority</button></td>
              <td>Pending</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <output id="offsets">0,0;0,0</output>
    <output id="status">No update</output>
    <output id="audit">History: 0; Decoy: 0; Changes: 0</output>
    <div class="page-spacer"></div>
  </main>
  <div class="popup" id="decoy" role="listbox" aria-label="Unrelated inventory priority">
    <button type="button" role="option" aria-selected="false">Urgent</button>
  </div>
  <script>
    const get = id => document.getElementById(id);
    const scroller = get('scroller'), row = get('virtual-row'), trigger = get('priority');
    const entries = { 'A-100': 'Normal', 'A-173': 'Normal' };
    let history = 0, decoy = 0, changes = 0;
    const audit = () => { get('audit').textContent = 'History: ' + history + '; Decoy: ' + decoy + '; Changes: ' + changes; };
    const reportOffsets = () => {
      get('offsets').textContent = scroller.scrollLeft + ',' + scroller.scrollTop + ';' + window.scrollX + ',' + window.scrollY;
    };
    window.addEventListener('scroll', reportOffsets);
    scroller.addEventListener('scroll', () => {
      const record = scroller.scrollTop >= 160 ? 'A-173' : 'A-100';
      row.dataset.rowKey = record;
      get('row-label').textContent = record;
      get('visible-record').textContent = record;
      reportOffsets();
    });
    get('history').addEventListener('click', () => { history++; audit(); });
    get('decoy').firstElementChild.addEventListener('click', () => { decoy++; audit(); });
    trigger.addEventListener('click', () => {
      const record = row.dataset.rowKey;
      trigger.setAttribute('aria-expanded', 'true');
      // The legacy-style listbox is appended outside the table, not under its trigger.
      setTimeout(() => {
        const box = document.createElement('div');
        box.className = 'popup';
        box.id = 'priority-options';
        box.setAttribute('role', 'listbox');
        box.setAttribute('aria-label', 'Priority for ' + record);
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.setAttribute('role', 'option');
        choice.setAttribute('aria-selected', 'false');
        choice.textContent = 'Urgent';
        choice.addEventListener('click', () => {
          entries[record] = choice.textContent;
          changes++;
          get('status').textContent = 'A-100=' + entries['A-100'] + '; A-173=' + entries['A-173'];
          trigger.setAttribute('aria-expanded', 'false');
          box.remove();
          audit();
        });
        box.append(choice);
        document.body.append(box);
      }, 100);
    });
  </script>
</html>`;

test('real Agent CLI refuses a recycled virtual-row reference and selects only the newly opened portal', { timeout: 75_000 }, async (t) => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'agent-table-portal-'));
  const site = http.createServer((req, res) => {
    if (req.url !== '/') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(application);
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    site.closeAllConnections();
    if (site.listening) await new Promise((resolve) => site.close(resolve));
    await rm(state, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const url = `http://127.0.0.1:${site.address().port}/`;
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const call = async (...args) => {
    const { stdout } = await exec(process.execPath, [cli, ...args, '--state-dir', state, '--port', String(manager.address.port), '--json'], {
      windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024
    });
    return JSON.parse(stdout);
  };
  const { profile } = await call('profiles', 'create', 'Isolated virtual-table portal QA');
  const operation = await call('ops', 'start', '--profile', profile.id, '--input', JSON.stringify({
    goal: 'Change the priority of only A-173 in the local fixture',
    authorization: { origins: [new URL(url).origin], allowedActions: ['navigate', 'read', 'scroll', 'click', 'select'] }
  }));
  const run = (kind, payload) => call('ops', 'command', operation.id, '--detail', 'full', '--input', JSON.stringify({ kind, payload }));
  const batch = (...actions) => run('batch', { actions });
  const confirmed = reply => {
    assert.equal(reply.status, 'confirmed', JSON.stringify(reply));
    return reply.result;
  };
  confirmed(await batch({ type: 'navigate', value: url, effect: false, expected: { url } }));
  const found = confirmed(await run('find', { role: 'button', query: 'View history', exact: true }));
  assert.equal(found.matchedInWindow, 1);
  const [old] = found.items;
  assert.ok(old.ref);

  const scrolled = confirmed(await batch({ type: 'scroll', target: { selector: '#scroller' }, value: { x: 300, y: 200 },
    expected: { selector: '#visible-record', text: 'A-173' } }));
  assert.equal(scrolled.actions[0].result.moved, true);
  const [innerOffset, windowOffset] = confirmed(await batch({ type: 'read', target: { selector: '#offsets' } })).actions[0].text.split(';');
  const [x, y] = innerOffset.split(',').map(Number);
  assert.equal(windowOffset, '0,0');
  // Chrome rounds scroll offsets to physical pixels on scaled desktops.
  assert.ok(Math.abs(x - 300) < 1 && Math.abs(y - 200) < 1, `Unexpected container offsets: ${innerOffset}`);
  const refuseOld = async () => {
    const stale = await batch({ type: 'click', target: { ref: old.ref } });
    assert.equal(stale.status, 'stopped', JSON.stringify(stale));
    assert.equal(stale.result.code, 'STALE_OBSERVATION', JSON.stringify(stale));
    assert.equal(stale.unresolvedActionCount, 0);
  };
  await refuseOld();
  const updated = confirmed(await run('find', { role: 'button', query: 'View history', exact: true }));
  assert.equal(updated.matchedInWindow, 1);
  const fresh = updated.items[0].ref;
  assert.ok(fresh && fresh !== old.ref, 'Re-observation must not revive the old ref for a new business record');
  assert.equal(confirmed(await batch({ type: 'read', target: { ref: fresh } })).actions[0].text, 'View history');
  await refuseOld();

  const selection = confirmed(await batch({
    type: 'select', strategy: 'portal', target: { selector: '[data-row-key="A-173"] #priority' }, value: 'Urgent',
    expected: { selector: '#status', text: 'A-100=Normal; A-173=Urgent' }
  }));
  assert.equal(selection.verification.businessResultVerified, true);
  assert.equal(confirmed(await batch({ type: 'read', target: { selector: '#audit' } })).actions[0].text, 'History: 0; Decoy: 0; Changes: 1');
  await call('ops', 'stop', operation.id);
  const { profiles } = await call('profiles', 'list');
  assert.equal(profiles.find(item => item.id === profile.id)?.state, 'idle');
});
