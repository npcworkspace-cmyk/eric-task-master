import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

const profileNames = ['A', 'B', 'C'];
const draft = (record) => `Local draft ${record}`;
const comment = (record) => `Local comment ${record}`;
const durationMs = Number(process.env.ERIC_TASKMASTER_TRIAD_SOAK_MS || 0);
assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0 && durationMs <= 3_600_000, 'invalid triad soak duration');

test('three real Chrome Profiles sustain isolated draft/publish/receipt cycles', { timeout: durationMs + 120_000 }, async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'eric-triad-soak-'));
  const initial = new Map();
  const firstPublish = new Map();
  const records = new Map();
  const postCounts = new Map();
  const comments = new Map();
  const votes = new Set();
  const engagement = [];
  const faults = [];
  const overlap = { opening: 0, publishing: 0 };
  let manager;
  const site = http.createServer(async (request, response) => {
    const [, route, owner, serial] = /^\/(boot|draft|publish|comment|like|unlike)\/([ABC])(?:\/(\d+))?$/u.exec(request.url) || [];
    const isRead = route === 'boot' || route === 'draft';
    if (!route || (route === 'boot') === Boolean(serial) || request.method !== (isRead ? 'GET' : 'POST')) {
      response.writeHead(404).end(); return;
    }
    const cookie = request.headers.cookie || '';
    const record = `${owner}-${serial}`;
    const fail = () => { faults.push({ route, record, cookie }); response.writeHead(409).end('fixture mismatch'); };
    const hold = (gate, counter, send) => {
      gate.set(owner, send);
      overlap[counter] = Math.max(overlap[counter], gate.size);
      if (gate.size !== profileNames.length) return;
      for (const end of gate.values()) end();
      gate.clear();
    };
    if (route === 'boot') {
      if (cookie) return fail();
      hold(initial, 'opening', () => response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'set-cookie': `fixtureProfile=${owner}; Path=/; HttpOnly; SameSite=Strict`
      }).end(`<!doctype html><h1>Fixture profile ${owner}</h1>`));
      return;
    }
    if (cookie !== `fixtureProfile=${owner}`) return fail();
    if (route === 'draft') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <h1>Draft ${record}</h1><label>Draft text <textarea id="draft"></textarea></label>
        <button type="button" id="publish">Publish fixture</button><output id="receipt">Not published</output>
        <label>Comment text <textarea id="comment"></textarea></label>
        <button type="button" id="send-comment">Send comment</button><output id="comment-receipt">No comment</output>
        <button type="button" id="like">Like fixture</button><button type="button" id="unlike">Undo like</button>
        <output id="vote-receipt">No vote</output>
        <script>
          const bind = (button, route, output, input) => {
            document.querySelector(button).onclick = async (event) => {
              event.currentTarget.disabled = true;
              const receipt = await fetch('/' + route + '/${owner}/${serial}', { method: 'POST',
              headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ record: '${record}', ...(input ? { text: document.querySelector(input).value } : {}) }) });
              document.querySelector(output).textContent = receipt.ok ? (await receipt.json()).receipt : 'Rejected';
            };
          };
          bind('#publish', 'publish', '#receipt', '#draft');
          bind('#send-comment', 'comment', '#comment-receipt', '#comment');
          bind('#like', 'like', '#vote-receipt');
          bind('#unlike', 'unlike', '#vote-receipt');
        </script>`);
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let input;
    try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return fail(); }
    if (input?.record !== record) return fail();
    if (route !== 'publish') {
      if (!records.has(record)) return fail();
      const priorVote = votes.has(record);
      if (route === 'comment' && (comments.has(record) || input.text !== comment(record)) ||
          route === 'like' && (!comments.has(record) || priorVote) || route === 'unlike' && !priorVote) return fail();
      if (route === 'comment') comments.set(record, input.text);
      else if (route === 'like') votes.add(record);
      else votes.delete(record);
      engagement.push({ route, owner, record, cookie });
      const receipt = `${{ comment: 'Commented on', like: 'Liked', unlike: 'Unliked' }[route]} ${record}`;
      response.writeHead(route === 'comment' ? 201 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ receipt }));
      return;
    }
    postCounts.set(record, (postCounts.get(record) || 0) + 1);
    if (records.has(record) || input.text !== draft(record)) return fail();
    const receipt = `Published ${record}`;
    records.set(record, { owner, cookie, text: input.text, receipt });
    const send = () => response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ receipt }));
    // Hold real POSTs before acknowledging any. This proves three active
    // Chrome sessions at the consequential part of the scenario, not just boot.
    if (serial === '1') hold(firstPublish, 'publishing', send);
    else send();
  });
  t.after(async () => {
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await manager?.stop();
    await removeTestTree(state);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const origin = `http://triad-fixture.localhost:${site.address().port}`;
  manager = await startManager({ dataDir: state, port: 0, scope: 'project' });
  const { managerToken } = JSON.parse(await readFile(path.join(state, 'config.json'), 'utf8'));
  const api = async (route, body, status = 200) => {
    const response = await fetch(`${manager.baseUrl}/v1${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${managerToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const profiles = async () => (await api('/profiles')).profiles;
  const sessions = await Promise.all(profileNames.map(async owner => {
    const { profile } = await api('/profiles', { name: `Triad fixture ${owner}` }, 201);
    const { operation } = await api('/operations?detail=full', {
      profileId: profile.id, goal: `Local synthetic publishing fixture ${owner}`, mode: 'operations', showCursor: false,
      authorization: { origins: [origin], allowedActions: ['navigate', 'fill', 'click'] }
    }, 201);
    return { owner, profile, operation, commands: `/operations/${operation.id}/commands?waitMs=24500&detail=full` };
  }));
  const run = async (session, body) => {
    const { command } = await api(session.commands, body);
    assert.equal(command.status, 'confirmed', JSON.stringify(command));
    return command;
  };
  const navigate = (session, commandId, url) => run(session, {
    commandId, kind: 'batch', payload: { actions: [{ type: 'navigate', value: url, expected: { url }, timeoutMs: 17000 }] }
  });
  const tabs = await Promise.all(sessions.map(session => navigate(session, `boot-${session.owner}`, `${origin}/boot/${session.owner}`)));
  assert.equal(new Set(tabs.map(tab => tab.pageId)).size, profileNames.length);
  assert.equal(overlap.opening, 3);
  const started = performance.now();
  let round = 0;
  let verifiedElapsedMs;
  do {
    if (round && durationMs) await delay(Math.max(0, Math.min(8000, durationMs - (performance.now() - started))));
    round++;
    await Promise.all(sessions.map(async (session, index) => {
      const { owner } = session;
      const record = `${owner}-${round}`;
      const url = `${origin}/publish/${owner}/${round}`;
      const landed = await navigate(session, `draft-${record}`, `${origin}/draft/${owner}/${round}`);
      assert.equal(landed.pageId, tabs[index].pageId);
      const publish = { commandId: `publish-${record}`, kind: 'batch', pageId: landed.pageId, pageVersion: landed.pageVersion,
        payload: { actions: [
          { type: 'fill', target: { selector: '#draft' }, value: draft(record), expected: { selector: '#draft', value: draft(record) } },
          { type: 'click', target: { selector: '#publish' }, expected: { selector: '#receipt', text: `Published ${record}` },
            evidence: { type: 'response', url, method: 'POST', status: 201 } }
        ] } };
      const receipt = await run(session, publish);
      assert.equal(receipt.pageId, landed.pageId);
      assert.equal(receipt.result.verification.businessResultVerified, true);
      assert.deepEqual(receipt.result.actions[1].result.eventEvidence, { type: 'response', url, method: 'POST', status: 201, redirects: 0 });
      assert.deepEqual(records.get(record), { owner, cookie: `fixtureProfile=${owner}`, text: draft(record), receipt: `Published ${record}` });
      if (round === 1) {
        const replay = await run(session, publish);
        assert.equal(replay.commandId, receipt.commandId);
        assert.deepEqual(replay.result.actions, receipt.result.actions);
        const changed = structuredClone(publish);
        changed.payload.actions[0].value = 'Different synthetic draft';
        assert.equal((await api(session.commands, changed, 409)).error.code, 'COMMAND_ID_CONFLICT');

        const exchanges = [
          ['comment', '#send-comment', '#comment-receipt', `Commented on ${record}`, 201],
          ['like', '#like', '#vote-receipt', `Liked ${record}`, 200],
          ['unlike', '#unlike', '#vote-receipt', `Unliked ${record}`, 200]
        ];
        const engaged = await run(session, { commandId: `engage-${record}`, kind: 'batch', pageId: receipt.pageId, pageVersion: receipt.pageVersion,
          payload: { actions: [
            { type: 'fill', target: { selector: '#comment' }, value: comment(record), expected: { selector: '#comment', value: comment(record) } },
            ...exchanges.map(([route, selector, output, text, status]) => ({ type: 'click', target: { selector },
              expected: { selector: output, text }, evidence: { type: 'response', url: `${origin}/${route}/${owner}/${round}`, method: 'POST', status } }))
          ] } });
        assert.equal(engaged.result.verification.businessResultVerified, true);
        assert.deepEqual(engaged.result.actions.slice(1).map(action => action.result.eventEvidence), exchanges.map(([route, , , , status]) =>
          ({ type: 'response', url: `${origin}/${route}/${owner}/${round}`, method: 'POST', status, redirects: 0 })));
        assert.equal(comments.get(record), comment(record));
        assert.equal(votes.has(record), false, 'undo is confirmed by the server, not only by the DOM');
        assert.deepEqual(engagement.filter(item => item.record === record), exchanges.map(([route]) =>
          ({ route, owner, record, cookie: `fixtureProfile=${owner}` })));
      }
      assert.equal(postCounts.get(record), 1, 'no second native publish request');
    }));
    verifiedElapsedMs = performance.now() - started;
    if (round === 1 || round % 10 === 0) t.diagnostic(`triad round=${round} verified=${records.size} elapsedMs=${Math.round(verifiedElapsedMs)}`);
  } while (round < 3 || verifiedElapsedMs < durationMs);

  assert.equal(overlap.publishing, 3);
  assert.ok(verifiedElapsedMs >= durationMs);
  assert.equal(records.size, profileNames.length * round);
  assert.equal(postCounts.size, records.size);
  assert.equal(comments.size, 3);
  assert.equal(engagement.length, 9);
  assert.equal(votes.size, 0);
  assert.deepEqual(faults, []);
  const busy = await profiles();
  for (const { profile, operation } of sessions) assert.equal(busy.find(item => item.id === profile.id)?.lease?.taskId, operation.taskId);
  await Promise.all(sessions.map(({ operation }) => api(`/operations/${operation.id}/actions`, { action: 'stop' })));
  const released = await profiles();
  for (const profile of released) {
    assert.equal(profile.state, 'idle');
    assert.equal(profile.lease, undefined);
  }
  t.diagnostic(`triad complete rounds=${round} verified=${records.size} comments=${comments.size} likeUndoPairs=${engagement.length / 3} overlap=${overlap.publishing} released=${released.length} verifiedElapsedMs=${Math.round(verifiedElapsedMs)}`);
});
