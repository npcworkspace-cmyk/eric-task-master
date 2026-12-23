import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';
import { collectLivePages } from '../src/lib/live-workflow.mjs';
import { fingerprint } from '../src/lib/operations-contracts.mjs';
import { createFastSession, validateFastCommand } from '../src/runtime/fast-session.mjs';
import { createOperationsService } from '../src/runtime/operations-service.mjs';

const origin = 'https://catalog.test';
const url = origin + '/item';
const plan = { key: 'items', pages: Array.from({ length: 40 }, (_, index) => ({ url: url + index, selector: 'h1' })) };
const page = { collectPage: true, actions: [{ type: 'navigate', value: url }, { type: 'read', target: { selector: 'h1' } }] };

test('a split identity read stops before issuing an unbound second command', async () => {
  let sent = 0;
  const result = await collectLivePages({ id: 'requested', plan,
    request: async () => ({ result: { sessions: [{ id: 'requested', taskId: 'task', next: 'observe' }] } }),
    send: async ({ commandId }) => {
      sent++;
      return { command: { commandId, status: 'confirmed', operationStatus: 'running', url: plan.pages[0].url } };
    }
  });
  assert.equal(sent, 1);
  assert.equal(result.reason, 'COLLECTION_READ_UNVERIFIED');
  assert.equal(result.records.length, 0);
  assert.equal(result.truncatedPages, 0);
});

test('a collection cannot dispatch against an unrelated operation handoff', async () => {
  let sent = 0;
  await assert.rejects(collectLivePages({ id: 'requested', plan,
    request: async () => ({ result: { sessions: [{ id: 'other', taskId: 'task', next: 'observe', collectionBatch: true }] } }),
    send: async () => { sent++; }
  }), { code: 'INVALID_SESSION_GUARD' });
  assert.equal(sent, 0);
});

test('one page is one guarded batch and one recoverable checkpoint; no unsupported fallback dispatch', async () => {
  for (const scenario of ['success', 'legacy', 'legacy-reloaded', 'legacy-spa', 'missing-proof', 'wrong-tab', 'wrong-url',
    'wrong-command', 'wrong-operation', 'wrong-task', 'identity', 'budget', 'replaced', 'barrier', 'blank', 'interrupted']) {
    const legacy = scenario.startsWith('legacy');
    let count = 0, previous = 'start';
    const request = async () => ({ result: { sessions: [{ taskId: 'task', next: 'observe', lastCommandId: previous,
      ...(!legacy && { collectionBatch: true }) }] } });
    const result = await collectLivePages({ id: 'test', plan, request, send: async body => {
      assert.deepEqual(body.sessionGuard, { taskId:'task', after:previous, collection:true });
      previous = body.commandId;
      const index = Math.floor(count++ / (legacy ? 2 : 1));
      const address = plan.pages[index].url;
      const command = { commandId: body.commandId, status: 'confirmed', operationStatus: 'running', url: address,
        pageId: 'A', pageVersion: '1:doc'+ index +':2' };
      const read = { actionId: 'read', text: index ? 'second' : 'x'.repeat(600) };
      if (legacy) {
        assert.equal(body.payload.actions.length, 1);
        if (body.payload.actions[0].type === 'read') {
          assert.equal(body.pageVersion, command.pageVersion);
          command.result = { actions:[read] };
          if (index === 1 && scenario === 'legacy-reloaded') command.pageVersion = '1:replacement:2';
          if (index === 1 && scenario === 'legacy-spa') command.readProof = { origin, actionId:'read',
            pageId:'A', pageVersion:command.pageVersion, outcome:'verified', urlHash:fingerprint(address+'?wrong') };
        }
        return { command };
      }
      assert.equal(body.payload.collectPage, true);
      assert.deepEqual(body.payload.actions.map(a => a.type), ['navigate', 'read']);
      const proof = command.readProof = { actionId:'read', outcome:'verified', pageId:'A', pageVersion:'1:doc'+index+':1', origin };
      command.result = { actions:[{ actionId:'navigate', status:'confirmed' }, read] };
      if (index === 1) {
        if (scenario === 'missing-proof') delete command.readProof;
        if (scenario === 'wrong-tab') proof.pageId = 'B';
        if (scenario === 'wrong-url') proof.urlHash = fingerprint(address+'?wrong');
        if (scenario === 'wrong-command') command.commandId = 'other';
        if (scenario === 'wrong-operation') command.operationId = 'other';
        if (scenario === 'wrong-task') command.taskId = 'other';
        if (scenario === 'identity') command.identityStatus = { verified: false };
        if (scenario === 'budget') Object.assign(command, { operationStatus: 'paused', pauseReason: { code: 'OPERATION_BUDGET_EXCEEDED' } });
        if (scenario === 'replaced') proof.pageVersion = '1:other:2';
        if (scenario === 'barrier') command.result.observation = { accessBarrier: { next:'stop' } };
        if (scenario === 'blank') read.text = ' ';
        if (scenario === 'interrupted') throw Error('lost receipt');
      }
      return { command };
    } });
    const success = scenario === 'legacy' || scenario === 'success';
    assert.equal(result.status, success ? 'completed' : 'partial', scenario + JSON.stringify(result.reason));
    assert.equal(result.nextIndex, success ? null : 1);
    assert.equal(count, (success ? 40 : 2) * (legacy ? 2 : 1));
    assert.equal(result.records.length, success ? 40 : 1);
    assert.equal(result.truncatedPages, 1, scenario);
    assert.equal(result.records[0].truncated, true);
    assert.equal(result.records[0].text.length, 512);
  }
});

test('a guarded collection batch cannot take extra actions or alter the inspected tab', () => {
  const check = payload => validateFastCommand({ kind:'batch', payload });
  for (const modify of [
    p => p.actions.push({ type:'read' }), p => { p.actions[1].type = 'click'; },
    p => { p.actions[0].effect = true; }, p => { p.actions[1].pageId = 'B'; },
    p => { p.actions[0].value = 'file:///C:/'; }, p => { p.actions[1].target.frameId = 'f'; }
  ]) {
    const input = structuredClone(page);
    modify(input);
    assert.throws(() => check(input), { code: 'INVALID_COLLECTION_PAGE' });
  }
});

test('Worker pins navigation to the same tab, address and document through final readback', async t => {
  for (const mode of ['success', 'redirect', 'reloaded', 'tab', 'route', 'final', 'takeover']) {
    const state = { pageId:'A', pageVersion:'1:old:0', url:origin+'/ready' };
    let reads = 0, navigations = 0;
    const browserAdapter = {
      page:{}, dispose: async () => {}, invalidate: () => {},
      meta: async () => ({ ...state }),
      act: async action => {
        navigations++;
        state.url = mode === 'redirect' ? origin + '/wrong' : action.value;
        state.pageVersion = '2:doc:0';
        if (mode === 'tab') state.pageId = 'B';
        if (mode === 'takeover') session.control({action:'takeover'});
      },
      read: async () => {
        reads++;
        state.pageVersion = mode === 'reloaded' ? '3:other:0' : '2:doc:1';
        if (mode === 'route') state.url += '?wrong';
        return 'result';
      },
      observe: async () => {
        if (mode === 'final') state.pageVersion = '3:replacement:0';
        return { ...state, items:[] };
      }
    };
    const authorization = { version:1, scope:'profile', accountId:'profile:qa', origins:[origin],
      resourceIds:['*'], allowedActions:['navigate','read'] };
    const session = createFastSession({ page: browserAdapter.page, browserAdapter,
      input:{operationId:'test', authorization, showCursor:false},
      durable: async type => type === 'authorize' ? { authorization } : { acknowledged:true } });
    t.after(() => session.dispose());
    const result = await session.execute({ commandId:'collect', kind:'batch', operationId:'test', authorizationVersion:1, payload:page });
    assert.equal(navigations, 1);
    assert.equal(reads, ['redirect','tab','takeover'].includes(mode) ? 0 : 1, mode);
    assert.equal(result.status, mode === 'success' ? 'confirmed' : 'stopped', mode + JSON.stringify(result));
    if (mode === 'success') {
      assert.equal(result.readProof.actionId, result.result.actions[1].actionId);
      assert.equal(result.readProof.pageVersion, '2:doc:0');
      assert.equal(result.readProof.urlHash, fingerprint(url));
      assert.equal(result.result.actions[1].text, 'result');
    } else assert.equal(result.result.actions, undefined);
  }
});

test('a failed split read needs a fresh, matching receipt to unlock collection', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'etm-collect-recovery-'));
  const task = { id:'worker', state:'running', commandSlot:1 };
  const ops = await createOperationsService({ stateDir, profileStore:{ getDefault:async () => ({ id:'test' }) },
    taskService:{ createOperation:async () => task, get:async () => task, sendOperation: async () => {}, setOperationDurableHandler() {} } });
  t.after(async () => { await ops.close(); await removeTestTree(stateDir); });
  const { id } = await ops.start();
  const commit = reply => ops.durable(task.id, 'command-result', reply);
  const action = { type:'read', target:{ selector:'h1' } };
  await ops.command(id, { kind:'batch', commandId:'collect', pageId:'A', pageVersion:'1:old:0',
    sessionGuard:{ taskId:task.id, collection:true, after:null }, payload:{ preconditions:[{url}], actions:[action] } });
  await commit({ commandId:'collect', status:'stopped', pageId:'A', url });
  for (const [commandId, patch] of Object.entries({
    missing:null, stale:{pageVersion:'1:old:1'}, unrelated:{actionId:'other'}, wrongTab:{pageId:'B'},
    wrongUrl:{urlHash:fingerprint(url+'?other')}, invalid:{outcome:'failed'}, recovered:{}
  })) {
    const actionId = 'read-' + commandId;
    await ops.command(id, { kind:'batch', commandId, payload:{ actions:[{ ...action, actionId }] } });
    await commit({ commandId, status:'confirmed', pageId:'A', pageVersion:'2:new:3', url,
      result:{ actions:[{ actionId, text:'Hello' }] },
      readProof:patch && { actionId, outcome:'verified', origin, urlHash:fingerprint(url), pageId:'A', pageVersion:'2:new:2', ...patch } });
    const blocked = (await ops.handoff(id)).sessions[0].collectionBlocked;
    assert.equal(blocked?.commandId, commandId === 'recovered' ? undefined : 'collect', commandId);
  }
});

test('Chrome: each page has one durable request, the same text and replay-safe IDs', { timeout: 90000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'etm-collect-'));
  const hits = [];
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    hits.push(req.url);
    if (req.url === '/redirect' && !hits.includes('/replacement')) return res.writeHead(302, { Location:'/replacement' }).end();
    res.writeHead(200, { 'content-type':'text/html', 'cache-control':'no-store' });
    res.end('<!doctype html><h1>Heading</h1><p>' + 'x'.repeat(620) + '</p>');
  });
  let manager;
  t.after(async () => {
    await manager?.stop();
    server.closeAllConnections();
    server.close();
    await removeTestTree(dataDir);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  manager = await startManager({dataDir, port:0, scope:'project'});
  await manager.profileStore.create({name:'Collection test'});
  const {managerToken} = JSON.parse(await readFile(join(dataDir,'config.json'),'utf8'));
  const request = async (route, method = 'GET', body) => {
    const result = await fetch(manager.baseUrl + route, { method, body: JSON.stringify(body),
      headers:{ 'content-type':'application/json', authorization:'Bearer '+managerToken } });
    assert.ok(result.ok, String(result.status));
    return result.json();
  };
  const { operation:{ id } } = await request('/v1/operations','POST',{mode:'operations', showCursor:false,
    authorization:{ origins:[base], allowedActions:['navigate','read'] }});
  const ops = manager.operationsService;
  const counts = [], timings = [[], []];
  const run = (key, paths, merged) => collectLivePages({
    id, plan:{key, pages:paths.map(p => ({url:base+p, selector:'p'}))},
    request:async route => {
      const reply = await request(route);
      assert.equal(reply.result.sessions[0].collectionBatch, true);
      if (!merged) delete reply.result.sessions[0].collectionBatch;
      return reply;
    },
    send:async body => {
      const reply = await request(`/v1/operations/${id}/commands?waitMs=30000&detail=full`, 'POST', body);
      counts.push(body.commandId);
      return reply;
    }
  });
  const warm = await run('warm', ['/warm'], true);
  assert.equal(warm.status, 'completed', JSON.stringify(warm));
  assert.equal(counts.length, 1);
  const paths = ['/a','/b','/c'];
  for (const [i, merged] of [false,true,true,false,false,true].entries()) {
    const before = counts.length, start = performance.now();
    const result = await run('sample'+i, paths, merged);
    timings[Number(merged)].push(Math.round(performance.now()-start));
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(counts.length-before, paths.length*(merged ? 1 : 2));
    assert.equal(result.records.length, paths.length);
    assert.equal(result.truncatedPages, paths.length);
    assert.ok(result.records.every(row => row.text === 'x'.repeat(512) && row.truncated));
    const command = await ops.waitCommand(id, result.commandId, 0);
    assert.equal(command.result.actions.at(-1).text.length, 620);
    assert.equal(command.readProof.actionId, command.result.actions.at(-1).actionId);
  }
  t.diagnostic('3-page Manager-to-Chrome samples (ms): split, paired ' + JSON.stringify(timings));
  assert.equal((await run('sample5', paths, true)).status, 'completed');
  assert.equal(hits.length, 1 + 6*paths.length);
  const partial = await run('redirect', ['/redirect','/never'], true);
  assert.equal(partial.reason, 'COLLECTION_DESTINATION_CHANGED');
  assert.equal(partial.nextIndex, 0);
  assert.ok(!hits.includes('/never'));
  assert.equal((await ops.handoff(id)).sessions[0].collectionBlocked.commandId, partial.commandId);
  const live = async action => (await request('/v1/operations/' + id + '/commands?waitMs=30000&detail=full', 'POST',
    { kind:'batch', payload:{ actions:[action] } })).command;
  const read = {type:'read', target:{ selector:'h1' }};
  const replacement = await live(read);
  assert.equal(replacement.url, base+'/replacement');
  assert.equal(replacement.readProof.outcome, 'verified');
  assert.equal((await ops.handoff(id)).sessions[0].collectionBlocked.commandId, partial.commandId);
  assert.equal((await run('retry', ['/never'], true)).reason, 'LIVE_READ_REQUIRED');
  assert.ok(!hits.includes('/never'));
  assert.equal((await live({type:'navigate', value:base+'/redirect', effect:false})).status, 'confirmed');
  assert.equal((await ops.handoff(id)).sessions[0].collectionBlocked.commandId, partial.commandId);
  assert.equal((await live(read)).result.actions[0].text, 'Heading');
  assert.equal((await ops.handoff(id)).sessions[0].collectionBlocked, undefined);
  assert.equal((await run('recovered', ['/remaining'], true)).status, 'completed');
  await ops.action(id, {action:'stop'});
});
