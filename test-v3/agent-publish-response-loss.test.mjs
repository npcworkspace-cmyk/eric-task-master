import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

for (const guarded of [true, false]) test(guarded
  ? 'guarded real publish with a lost response is reconciled by an exact readback and never replayed'
  : 'ordinary Chromium transport measures POST retransmissions before a second command is sent', { timeout: 40_000 }, async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'eric-publish-response-loss-'));
  const rows = [];
  const expectedRow = { id: 'A-1', text: 'Synthetic approved draft' };
  const exactBody = JSON.stringify(expectedRow);
  const expected = { selector: '#receipt', text: 'Published A-1' };
  let posts = 0, dropped = 0;
  const site = http.createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/publish/A-1') {
      posts++;
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      rows.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      dropped++;
      request.socket.destroy(); // Commit first, then drop the response without sending even headers.
      return;
    }
    if (request.method === 'GET' && request.url === '/published/A-1') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(rows));
      return;
    }
    if (request.method === 'GET' && request.url === '/record/A-1') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(`<!doctype html>
        <h1>Synthetic record A-1</h1><button id="publish" ${rows.length ? 'disabled' : ''}>Publish fixture</button>
        <output id="receipt">${rows.length ? 'Published A-1' : 'Not published'}</output>
        <output id="count">${rows.length}</output>
        <script>document.querySelector('#publish').onclick = async () => {
          try { await fetch('/publish/A-1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '${exactBody}' }); }
          catch { document.querySelector('#receipt').textContent = 'Publish response unavailable'; }
        };</script>`);
      return;
    }
    response.writeHead(404).end();
  });
  let manager;
  t.after(async () => {
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await manager?.stop();
    await removeTestTree(state);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  // Both Chromium and the one-shot Node transport must reach this exact
  // fixture. Windows DNS need not resolve Chromium's *.localhost aliases.
  const origin = `http://127.0.0.1:${site.address().port}`;
  const recordUrl = `${origin}/record/A-1`;
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const { managerToken } = JSON.parse(await readFile(path.join(state, 'config.json'), 'utf8'));
  const api = async (route, body, status = 200) => {
    const response = await fetch(`${manager.baseUrl}/v1${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${managerToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(18_000)
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const { profile } = await api('/profiles', { name: 'Lost local receipt fixture' }, 201);
  const { operation } = await api('/operations?detail=full', {
    profileId: profile.id, mode: 'operations', showCursor: false, ...(guarded ? { singleSendTransport: true } : {}),
    authorization: { origins: [origin], allowedActions: ['navigate', 'click', 'read'] }
  }, 201);
  const route = `/operations/${operation.id}`;
  const send = async (body) => (await api(`${route}/commands?waitMs=15000&detail=full`, body)).command;
  const landed = await send({ commandId: 'open-record', kind: 'batch', payload: {
    actions: [{ type: 'navigate', value: recordUrl, expected: { url: recordUrl } }]
  } });
  assert.equal(landed.status, 'confirmed', JSON.stringify(landed));
  const publish = { commandId: 'publish-A-1', kind: 'batch', pageId: landed.pageId, pageVersion: landed.pageVersion,
    payload: { timeoutMs: 4000, actions: [{ actionId: 'approved-publish', type: 'click', target: { selector: '#publish' }, expected,
      ...(guarded ? { transport: { url: `${origin}/publish/A-1`, method: 'POST', bodySha256: createHash('sha256').update(exactBody).digest('hex'), maxBodyBytes: 512 } } : {}),
      evidence: { type: 'response', url: `${origin}/publish/A-1`, method: 'POST', status: 201 } }] } };
  const uncertain = await send(publish);
  assert.equal(uncertain.status, 'unknown', JSON.stringify(uncertain));
  assert.equal(uncertain.result.code, 'WRITE_RESULT_UNKNOWN');
  assert.deepEqual(uncertain.result.details.pendingActionIds, ['approved-publish']);
  const postsAfterOriginalClick = posts;
  assert(postsAfterOriginalClick >= 1);
  assert.equal(dropped, postsAfterOriginalClick);
  if (guarded) assert.equal(postsAfterOriginalClick, 1);
  t.diagnostic(JSON.stringify({ guarded, nativeClicksDispatched: 1, postsBeforeAnyReplay: postsAfterOriginalClick }));

  const originalBefore = (await api(`${route}?detail=full&commandId=publish-A-1`)).operation;
  assert.equal(originalBefore.command.status, 'unknown');
  assert.equal(originalBefore.unresolvedActions.find(action => action.actionId === 'approved-publish')?.status, 'unknown');
  assert.equal((await send(publish)).status, 'unknown', 'same command ID retrieves the original uncertainty');
  const refused = await api(`${route}/commands?waitMs=15000`, { ...publish, commandId: 'new-publish-attempt' }, 409);
  assert.ok(['OPERATION_NOT_RUNNING', 'RECONCILIATION_REQUIRED'].includes(refused.error.code), JSON.stringify(refused));
  assert.equal(posts, postsAfterOriginalClick);

  const publicRecord = `http://127.0.0.1:${site.address().port}/published/A-1`;
  const readback = async () => (await fetch(publicRecord, { signal: AbortSignal.timeout(4000) })).json();
  if (!guarded) {
    assert.deepEqual(await readback(), Array.from({ length: postsAfterOriginalClick }, () => expectedRow));
    assert.equal((await api(`${route}?detail=full&commandId=publish-A-1`)).operation.command.status, 'unknown');
    await api(`${route}/actions`, { action: 'stop' });
    assert.equal((await api('/profiles')).profiles[0].state, 'idle');
    return;
  }
  assert.deepEqual(await readback(), [expectedRow], 'independent GET confirms the exact single committed row');
  const settled = await send({ commandId: 'read-exact-saved-record', kind: 'reconcile', payload: {
    refresh: true, actionIds: ['approved-publish'], verify: [expected, { selector: '#count', text: '1' }]
  } });
  assert.equal(settled.status, 'confirmed', JSON.stringify(settled));
  assert.equal(settled.result.outcome, 'applied');
  assert.equal(settled.result.url, recordUrl);
  const originalAfter = (await api(`${route}?detail=full`)).operation;
  assert.equal(originalAfter.status, 'running');
  const originalAction = originalAfter.actions.find(action => action.actionId === 'approved-publish');
  assert.equal(originalAction.status, 'confirmed');
  assert.equal(originalAction.verification.outcome, 'applied');
  assert.equal((await send(publish)).status, 'unknown', 'original command receipt is preserved after reconcile, not replayed');
  assert.deepEqual(await readback(), [expectedRow]);
  assert.equal(posts, 1);
  await api(`${route}/actions`, { action: 'stop' });
  assert.equal((await api('/profiles')).profiles[0].state, 'idle');
});
