import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startManager } from '../src/manager.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const exec = promisify(execFile);

test('Agent CLI opens a real Chrome task, verifies page reads, learns and replays a private Site Skill', { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'eric-agent-test-'));
  let challengeCleared = false;
  const site = http.createServer((req, res) => {
    if (req.url === '/challenge-status') { res.end(challengeCleared ? 'yes' : 'no'); return; }
    if (req.url === '/evidence') {
      const data = '{"recordId":"A","state":"accepted"}';
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
      res.end(data); return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/advanced') {
      res.end(`<!doctype html><main>
        <button id="record-submit" data-record="A">Submit A</button><button id="replace">Replace fixture node</button>
        <output id="saved">none</output><output id="fixture-state">original</output>
        <div id="editor" contenteditable="true">Image editor</div><output id="paste-status">none</output>
        <button id="known-dialog">Confirm C</button><output id="dialog-status">none</output>
        <button id="edit-review">Edit review</button><output id="draft-status">No draft</output>
        <div id="file-drop" data-record="A" style="width:220px;height:38px;border:1px solid">Drop fixture review</div><output id="file-receipt">none</output>
        <h2 id="challenge">Fixture human check</h2><h2 id="success" hidden>Fixture handback ready</h2>
        </main><aside><button>Submit A</button></aside><script>
        document.getElementById('replace').onclick = () => {
          const current = document.getElementById('record-submit');
          current.replaceWith(current.cloneNode(true)); document.getElementById('fixture-state').textContent = 'replaced';
        };
        document.addEventListener('click', (event) => {
          if (event.target.id === 'record-submit') {
            document.getElementById('saved').textContent = event.target.dataset.record;
            void fetch('/evidence');
          }
          if (event.target.id === 'known-dialog') {
            document.getElementById('dialog-status').textContent = confirm('Approve fixture record C?') ? 'confirmed C' : 'dismissed C';
          }
        });
        document.getElementById('editor').addEventListener('paste', event => {
          document.getElementById('paste-status').textContent = event.clipboardData.files[0]?.type || 'missing';
        });
        document.getElementById('edit-review').onclick = () => {
          document.getElementById('draft-status').textContent = 'Unsaved draft';
          addEventListener('beforeunload', event => { event.preventDefault(); event.returnValue = ''; });
        };
        const dropzone = document.getElementById('file-drop');
        dropzone.addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
        dropzone.addEventListener('drop', async event => {
          event.preventDefault(); const file = event.dataTransfer.files[0];
          document.getElementById('file-receipt').textContent = file.name + ' / ' + await file.text();
        });
        const fixturePoll = setInterval(async () => {
          if (await (await fetch('/challenge-status')).text() === 'yes') {
            clearInterval(fixturePoll);
            document.getElementById('challenge').hidden = true;
            document.getElementById('success').hidden = false;
          }
        }, 100);
        </script>`);
      return;
    }
    res.end(req.url === '/child' ? '<h2>Frame heading</h2>' :
      '<!doctype html><main><h1>Fixture title</h1><button type="button">Fixture action</button>' +
      '<label><input id="ack" type="checkbox">Accept fixture</label><table><tbody><tr><td>Fixture cell</td></tr></tbody></table>' +
      '<iframe title="Child fixture" src="/child"></iframe></main>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  let manager;
  t.after(async () => {
    await manager?.stop();
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  manager = await startManager({ dataDir: dir, port: 0, scope: 'project' });
  const common = ['--state-dir', dir, '--port', String(manager.address.port), '--json'];
  async function call(...args) {
    try {
      const { stdout } = await exec(process.execPath, [cli, ...args, ...common], { windowsHide: true, timeout: 45000 });
      return JSON.parse(stdout);
    } catch (error) {
      if (error.stdout) error.message += '\n' + error.stdout;
      throw error;
    }
  }
  async function command(id, body, detail = 'full') {
    return call('ops', 'command', id, '--detail', detail, '--input', JSON.stringify(body));
  }
  const fixtureUrl = `http://fixture.localhost:${site.address().port}/`;
  const bit = await call('ops', 'bind-bit', 'fixture-bit-id', '--name', 'Fixture Bit');
  assert.equal(bit.profile.selector, 'bit:fixture-bit-id');
  assert.equal(bit.profile.isDefault, false);
  const { profile } = await call('profiles', 'create', 'Fixture Native');
  assert.equal(profile.isDefault, true);
  const selector = { role: 'heading', name: 'Fixture title' };
  const sites = (action, body) => call('sites', action, '--input', JSON.stringify(body));
  const begin = async () => {
    const operation = await call('ops', 'start', '--profile', profile.id);
    assert.equal(operation.mode, 'operations', 'An Agent session starts in real-time mode without an explicit mode');
    const landed = await command(operation.id, { kind: 'batch',
      payload: { actions: [{ type: 'navigate', value: fixtureUrl, effect: false }] } });
    assert.equal(landed.status, 'confirmed', JSON.stringify(landed));
    assert.equal(landed.url, fixtureUrl);
    return operation;
  };
  const read = async (operationId, commandId) => {
    const observed = await command(operationId, { kind: 'observe', commandId: `obs-${commandId}` });
    assert.equal(observed.status, 'confirmed', JSON.stringify(observed));
    const value = await command(operationId, {
      kind: 'batch', commandId, pageId: observed.pageId, pageVersion: observed.pageVersion,
      payload: { actions: [{ type: 'read', target: selector }] }
    });
    assert.equal(value.status, 'confirmed', JSON.stringify(value));
    assert.equal(value.result.actions[0].text, 'Fixture title');
    return value;
  };
  const first = await begin();
  assert.equal((await call('ops', 'takeover', first.id)).manualLock, true);
  const resumed = await call('ops', 'resume', first.id);
  assert.equal(resumed.taskId, first.taskId);
  assert.equal(resumed.manualLock, false);
  const refreshed = await command(first.id, {kind:'observe', commandId:'after-handback'});
  assert.equal(refreshed.status,'confirmed', JSON.stringify(refreshed));
  assert.equal(refreshed.url,fixtureUrl);
  await read(first.id, 'learn-first');
  const candidate = await sites('propose', { operationId: first.id, commandId: 'learn-first' });
  assert.equal(candidate.rule.status, 'candidate', JSON.stringify(candidate));
  assert.equal(candidate.rule.site, 'fixture.localhost');
  assert.equal(JSON.stringify(candidate).includes('Fixture title'), false);
  await call('ops', 'stop', first.id);

  const second = await begin();
  await read(second.id, 'replay-second');
  await sites('replay', { operationId: second.id, commandId: 'replay-second', ruleId: candidate.rule.ruleId });
  const promoted = await sites('promote', { operationId: second.id, ruleId: candidate.rule.ruleId });
  assert.equal(promoted.rule.status, 'active', JSON.stringify(promoted));
  const observed = await command(second.id, { kind: 'observe', commandId: 'confirmed-hint' }, 'compact');
  assert.ok(observed.siteSkills?.some((rule) => rule.ruleId === candidate.rule.ruleId), JSON.stringify(observed));
  const found = await command(second.id, { kind: 'find', payload: { role: 'heading', query: 'Fixture title', exact: true } });
  assert.equal(found.result.matchedInWindow, 1);
  const frames = await command(second.id, { kind: 'frames', payload: {} });
  const childUrl = new URL('child', fixtureUrl).href;
  assert.ok(frames.result.frames.some((frame) => frame.url === childUrl && !frame.main));
  const childRead = await command(second.id, { kind: 'batch', payload: { actions: [
    { type: 'read', target: { frameUrl: childUrl, role: 'heading', name: 'Frame heading' } }
  ] } });
  assert.equal(childRead.result.actions[0].text, 'Frame heading');
  const changed = await command(second.id, { kind: 'batch', payload: { actions: [
    { type: 'set-checked', target: { selector: '#ack' }, value: true, expected: { selector: '#ack', checked: true } }
  ] } });
  assert.equal(changed.result.verification.businessResultVerified, true);
  const extracted = await command(second.id, { kind: 'extract', payload: { mode: 'table' } });
  assert.ok(JSON.stringify(extracted.result).includes('Fixture cell'));
  const strongly = await command(second.id, { kind: 'batch', payload: { actions: [{
    type: 'navigate', value: new URL('advanced', fixtureUrl).href, effect: false
  }] } });
  // The advanced fixture is defined below in the same isolated test server.
  assert.equal(strongly.status, 'confirmed');
  const scopedFind = await command(second.id, { kind: 'find',
    payload: { role: 'button', query: 'Submit A', exact: true, within: { selector: 'main' } } });
  assert.equal(scopedFind.result.matchedInWindow, 1, JSON.stringify(scopedFind));
  assert.ok(scopedFind.result.containerRef, JSON.stringify(scopedFind));
  const save = { type: 'click', target: { selector: '#record-submit' }, expected: { selector: '#saved', text: 'A' },
    evidence: { type: 'response', url: new URL('evidence', fixtureUrl).href, method: 'GET', status: 200 } };
  const guards = [{ selector: '#record-submit', attribute: 'data-record', equals: 'A' }];
  const prepare = () => command(second.id, { kind: 'prepare', payload: { action: save, guards } });
  const firstPlan = await prepare();
  assert.equal(firstPlan.result.dispatched, false, JSON.stringify(firstPlan));
  await command(second.id, { kind: 'batch', payload: { actions: [{
    type: 'click', target: { selector: '#replace' }, expected: { selector: '#fixture-state', text: 'replaced' }
  }] } });
  const stale = await command(second.id, { kind: 'batch', payload: { actions: [{
    ...save, preflightId: firstPlan.result.preflightId
  }] } });
  assert.equal(stale.status, 'stopped', JSON.stringify(stale));
  assert.equal(stale.result.code, 'STALE_OBSERVATION');
  const rerun = await prepare();
  const listening = await command(second.id, { kind: 'network-start', payload: { prefix: '/evidence', pick: ['recordId', 'state'] } });
  assert.equal(listening.result.active, true, JSON.stringify(listening));
  const saved = await command(second.id, { kind: 'batch', payload: { actions: [{
    ...save, preflightId: rerun.result.preflightId
  }] } });
  assert.equal(saved.result.verification.businessResultVerified, true, JSON.stringify(saved));
  assert.equal(saved.result.actions[0].result.eventEvidence.type, 'response');
  assert.equal(saved.result.actions[0].result.eventEvidence.status, 200);
  const passiveProof = await command(second.id, { kind: 'network-wait', payload: { type: 'json', field: 'recordId', equals: 'A' } });
  assert.equal(passiveProof.result.match.data.state, 'accepted', JSON.stringify(passiveProof));
  const duplicate = await prepare();
  assert.equal(duplicate.result.outcome, 'already-satisfied');
  assert.equal(duplicate.result.preflightId, null);
  const png = path.join(dir, 'test-image.png');
  await writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE1kAAAAASUVORK5CYII=', 'base64'));
  const pasted = await command(second.id, { kind: 'batch', payload: { actions: [{
    type: 'paste-image', target: { selector: '#editor' }, value: png, expected: { selector: '#paste-status', text: 'image/png' }
  }] } });
  assert.equal(pasted.result.verification.businessResultVerified, true, JSON.stringify(pasted));
  const confirmedDialog = await command(second.id, { kind: 'batch', payload: { actions: [{
    type: 'click', target: { selector: '#known-dialog' }, expected: { selector: '#dialog-status', text: 'confirmed C' },
    dialog: { type: 'confirm', message: 'Approve fixture record C?', decision: 'accept' }
  }] } });
  assert.equal(confirmedDialog.result.verification.businessResultVerified, true, JSON.stringify(confirmedDialog));
  assert.deepEqual(confirmedDialog.result.actions[0].result.dialog, { type: 'confirm', decision: 'accept' });

  const requested = await command(second.id, { kind: 'verification-request', payload: { predicate: {
    challenge: { role: 'heading', name: 'Fixture human check' }, expected: { role: 'heading', name: 'Fixture handback ready' }
  } } });
  assert.equal(requested.status, 'confirmed', JSON.stringify(requested));
  assert.equal(requested.operationStatus, 'paused');
  await assert.rejects(call('ops', 'resume', second.id), (error) => String(error.stderr).includes('VERIFICATION_LOCKED'));
  const requestId = requested.result.requestId;
  const pending = await command(second.id, { kind: 'verification-wait', payload: { requestId, timeoutMs: 1000 } });
  assert.equal(pending.result.locked, true, JSON.stringify(pending));
  challengeCleared = true; // Simulates a human-controlled local fixture signal; no Agent input solves a challenge.
  const handback = await command(second.id, { kind: 'verification-wait', payload: { requestId, timeoutMs: 5000 } });
  assert.equal(handback.result.receipt.method, 'verified-observation', JSON.stringify(handback));
  assert.equal(handback.operationStatus, 'running');
  const sized = await command(second.id, { kind: 'viewport', payload: { width: 900, height: 700 } });
  assert.equal(sized.result.requested.width, 900);
  const capture = await command(second.id, { kind: 'capture', payload: {} });
  assert.equal(capture.status, 'confirmed', JSON.stringify(capture));
  assert.match(capture.result.captureId, /^capture_/u);
  assert.match(capture.evidenceRef, /\.jpg$/u);
  const pdf = await command(second.id, { kind: 'extract', payload: { mode: 'pdf' } });
  assert.equal(pdf.result.mimeType, 'application/pdf', JSON.stringify(pdf));
  assert.match(pdf.evidenceRef, /\.pdf$/u);
  const dropPath = path.join(dir, 'review-fixture.csv');
  const dropBody = 'ID A checked';
  await writeFile(dropPath, dropBody, 'utf8');
  const fileDrop = { type: 'drop-files', value: [dropPath], target: { selector: '#file-drop' },
    expected: { selector: '#file-receipt', text: 'review-fixture.csv / ID A checked' } };
  const filePlan = await command(second.id, { kind: 'prepare', payload: { action: fileDrop,
    guards: [{ selector: '#file-drop', attribute: 'data-record', equals: 'A' }] } });
  assert.ok(filePlan.result.preflightId, JSON.stringify(filePlan));
  const dropped = await command(second.id, { kind: 'batch', payload: { actions: [{ ...fileDrop, preflightId: filePlan.result.preflightId }] } });
  assert.equal(dropped.result.verification.businessResultVerified, true, JSON.stringify(dropped));
  assert.deepEqual(dropped.result.actions[0].result, { droppedFiles: 1, bytes: Buffer.byteLength(dropBody), delivery: 'page-file-drop-event' });
  const armedDraft = await command(second.id, { kind: 'batch', payload: { actions: [{ type: 'click',
    target: { selector: '#edit-review' }, expected: { selector: '#draft-status', text: 'Unsaved draft' } }] } });
  assert.equal(armedDraft.result.verification.businessResultVerified, true, JSON.stringify(armedDraft));
  const fromUrl = new URL('advanced', fixtureUrl).href;
  const leave = (decision) => command(second.id, { kind: 'batch', payload: { actions: [{ type: 'navigate',
    effect: decision === 'accept', value: fixtureUrl, expected: { url: decision === 'accept' ? fixtureUrl : fromUrl },
    dialog: { type: 'beforeunload', fromUrl, decision } }] } });
  const stayed = await leave('dismiss');
  assert.equal(stayed.status, 'confirmed', JSON.stringify(stayed));
  assert.deepEqual(stayed.result.actions[0].result.dialog, { type: 'beforeunload', decision: 'dismiss' });
  const continued = await leave('accept');
  assert.equal(continued.status, 'confirmed', JSON.stringify(continued));
  assert.deepEqual(continued.result.actions[0].result.dialog, { type: 'beforeunload', decision: 'accept' });
  assert.equal(continued.result.verification.businessResultVerified, true);
  await call('ops', 'stop', second.id);
  const profiles = await call('profiles', 'list');
  assert.equal(profiles.profiles.find((item) => item.id === profile.id).state, 'idle');
});
