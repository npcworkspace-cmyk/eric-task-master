import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/contracts.mjs';
import { managerStateId } from '../src/lib/manager-state.mjs';
import { operationCommandLines } from '../src/lib/operations-stream.mjs';
import { createManager } from '../src/manager.mjs';
import { removeTestTree } from './test-fs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const collect = async (input, maxBytes) => { const values = []; for await (const line of operationCommandLines(input, maxBytes)) values.push(line); return values; };

test('JSON line framing handles chunked Unicode, CRLF, empty lines and final EOF', async () => {
  const bytes = Buffer.from('{"value":"中文"}\r\n\n{"last":true}');
  assert.deepEqual(await collect(Readable.from([bytes.subarray(0, 12), bytes.subarray(12, 14), bytes.subarray(14)])), ['{"value":"中文"}', '', '{"last":true}']);
});

test('oversized JSON line fails before decoding/parsing and never yields its remainder', async () => {
  const input = Readable.from([Buffer.from('1234'), Buffer.from('56789\n{"mustNotRun":true}\n')]);
  await assert.rejects(collect(input, 8), { code: 'COMMAND_TOO_LARGE' });
});

async function fixture(t, respond, { streamSessionId, open = false, direct = false, detail = 'compact' } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-stream-'));
  const instance = 'stream-test-instance-00000001';
  const token = 's'.repeat(48);
  await writeFile(path.join(directory, 'config.json'), JSON.stringify({ managerToken: token, stateInstanceId: instance }));
  const requests = [];
  const generation = { pid: 912345, streamSessionId };
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const item = { method: req.method, url: req.url, authorization: req.headers.authorization };
    requests.push(item);
    if (req.url === '/v1/health') {
      res.end(JSON.stringify({ service: 'eric-task-master', version: VERSION, apiVersion: 3, pid: generation.pid,
        stateId: managerStateId(instance, directory), stateChanged: false, capabilities: ['operations.durable', 'agent.live-workflow', ...(direct ? ['agent.direct'] : [])],
        streamSessionId: generation.streamSessionId })); return;
    }
    let body = ''; for await (const chunk of req) body += chunk;
    item.body = JSON.parse(body);
    await respond(item, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await removeTestTree(directory); });
  const target = open ? 'https://example.com/' : 'op_stream';
  const args = direct ? [open ? 'open' : 'do', target, '--stream'] : ['ops', open ? 'open-stream' : 'stream', target];
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.mjs'), ...args, '--detail', detail, '--state-dir', directory, '--port', String(server.address().port), '--json'], {
    cwd: ROOT, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_OPTIONS: '',
      ERIC_TASK_MASTER_HOME: directory, ERIC_TASK_MASTER_PORT: String(server.address().port),
      ERIC_TASK_MASTER_AGENT_ID: 'operations-stream-test', ERIC_TASK_MASTER_AGENT_SKILL_VERSION: VERSION,
      ERIC_TASK_MASTER_SKILL_DIR: path.join(ROOT, 'skills', 'eric-task-master') }
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderr += chunk; });
  const completed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr, replies: stdout.trim().split(/\r?\n/u).filter(Boolean).map(JSON.parse) })); });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  return { child, requests, completed, generation };
}
const confirmed = (item, res) => res.end(JSON.stringify({ ok: true, result: { commandId: item.body.commandId, status: 'confirmed', result: { echoed: item.body.kind } } }));

for (const open of [true, false]) {
  test(`direct ${open ? 'open --stream reads first' : 'do --stream sends first'} with one reply per command`, { timeout: 10000 }, async t => {
    const { child, completed } = await fixture(t, (item, res) => {
      if (item.url.startsWith('/v1/operations?'))
        return res.end(JSON.stringify({ ok: true, operation: { id: 'op_stream', taskId: 'task_stream' } }));
      if (item.body.commandId === 'open-page')
        return res.end(JSON.stringify({ ok: true, command: { commandId: 'open-page', status: 'confirmed' } }));
      confirmed(item, res);
    }, { direct: true, open, streamSessionId: 'a'.repeat(32) });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    const read = async () => {
      const line = await lines.next();
      assert.equal(line.done, false, 'stream closed before the expected reply');
      const reply = JSON.parse(line.value);
      assert.equal(reply.state, 'ready');
      assert.equal(reply.id, 'op_stream');
      return reply;
    };
    if (open) assert.equal((await read()).commandId, 'open-page');
    child.stdin.write('["see"]\n');
    assert.equal((await read()).result.echoed, 'observe');
    child.stdin.write('["see","tabs"]\n');
    assert.equal((await read()).result.echoed, 'tabs');
    child.stdin.end();
    assert.equal((await lines.next()).done, true, 'unexpected extra output');
    const { code, stderr } = await completed;
    assert.equal(code, 0, stderr);
  });
}

for (const [name, stop, options] of [
  ['ops stopped', {status:'stopped'}, {}],
  ['ops pending', {status:'pending'}, {}],
  ['ops unknown', {status:'unknown'}, {}],
  ['ops decision', {status:'confirmed', needsDecision:true}, {}],
  ['ops blocked', {status:'confirmed', result:{readiness:{state:'blocked'}}}, {detail:'full'}],
  ['ops opening', {status:'confirmed', result:{observation:{loading:true}}}, {open:true}],
  ['direct full', {status:'confirmed', result:{observation:{loading:true}}}, {direct:true,detail:'full'}]
]) {
  test(name + ': discard buffered commands and preserve the raw response shape', {timeout:15000}, async t => {
    const f = await fixture(t, (item,res) => {
      if (item.url.startsWith('/v1/operations?'))
        return res.end(JSON.stringify({ ok:true, operation:{ id:'op_stream', taskId:'task_stream' } }));
      res.end(JSON.stringify({ok:true, command:{commandId:item.body.commandId, ...stop}}));
    }, {streamSessionId:'a'.repeat(32), ...options});
    f.child.stdin.end('{"kind":"observe"}\n{"kind":"batch","payload":{"actions":[{"type":"click"}]}}\n');
    const {code, replies, stderr} = await f.completed;
    assert.equal(code, 0, stderr);
    const sent = f.requests.filter(r => r.method === 'POST' && r.body.kind);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body.commandId, options.open ? /^open-page$/u : /^cmd_[a-f0-9]{32}$/u);
    assert.deepEqual(replies, [{ok:true, commandId:sent[0].body.commandId, ...stop,
      ...(options.open && {id:'op_stream', taskId:'task_stream'})}]);
  });
}

test('ops stream preserves an addressable ID on response loss and never sends another command', async t => {
  const f = await fixture(t, (_, res) => res.destroy(), {streamSessionId:'a'.repeat(32)});
  f.child.stdin.end('{"kind":"observe"}\n{"kind":"tabs"}\n');
  const {code, replies} = await f.completed;
  const sent = f.requests.filter(r => r.method === 'POST');
  assert.equal(code, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.commandId, /^cmd_[a-f0-9]{32}$/u);
  assert.equal(replies[0].commandId, sent[0].body.commandId);
  assert.equal(replies[0].doNotReplay, true);
  assert.equal(replies[0].operationId, 'op_stream');
});

test('ops stream cannot send a second write after a reconciliation rejection', async t => {
  const f = await fixture(t, (_,res) => {
    res.statusCode = 409;
    res.end(JSON.stringify({ok:false, error:{code:'RECONCILIATION_REQUIRED'}}));
  }, {streamSessionId:'a'.repeat(32)});
  f.child.stdin.end('{"kind":"batch"}\n{"kind":"browse"}\n');
  const { code, replies } = await f.completed;
  assert.equal(code, 1);
  assert.equal(replies[0].error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(f.requests.filter(r => r.method === 'POST').length, 1);
});

test('a blocked peer scene stops buffered clicks even when the first scene is still loading', {timeout:15000}, async t => {
  const result = [{loading:true,items:[]},{accessBarrier:{next:'stop'},items:[]}];
  const f = await fixture(t, (item,res) => res.end(JSON.stringify({ok:true,command:{
    commandId:item.body.commandId,status:'confirmed',result
  }})), {direct:true,streamSessionId:'a'.repeat(32)});
  f.child.stdin.end('{"kind":"observe","payload":{"scopes":["main","aside"]}}\n["click","r3"]\n');
  const {code,replies} = await f.completed;
  assert.equal(code,0);
  assert.equal(f.requests.filter(r => r.method === 'POST').length,1);
  assert.equal(replies[0].state,'blocked');
  assert.deepEqual(replies[0].result,result);
});

test('an operation mismatch is rejected locally before sending any buffered command', async t => {
  const f = await fixture(t, confirmed, {direct:true,streamSessionId:'a'.repeat(32)});
  f.child.stdin.end('{"kind":"observe","operationId":"op_other"}\n["click","r3"]\n');
  const {code,replies} = await f.completed;
  assert.equal(code,1);
  assert.equal(replies[0].error.code,'OPERATION_MISMATCH');
  assert.equal(f.requests.filter(r=>r.method==='POST').length,0);
});

test('an older Manager cannot silently drop the change check and dispatch its trigger', {timeout:15000}, async t => {
  const f = await fixture(t, confirmed, {direct:true, streamSessionId:'a'.repeat(32)});
  f.child.stdin.end('[["click","r1"],["read","r2","changed"]]\n["click","r3"]\n');
  const {code,replies} = await f.completed;
  assert.equal(code,1);
  assert.equal(replies[0].error.code,'AGENT_RUNTIME_REQUIRED');
  assert.equal(f.requests.filter(r => r.method === 'POST').length,0);
});

test('a dropped stream reply returns the original receipt ID and discards queued clicks', {timeout:15000}, async t => {
  const f = await fixture(t, (_, res) => res.destroy(), {direct:true, streamSessionId:'a'.repeat(32)});
  f.child.stdin.end('["click","r12"]\n["click","r13"]\n');
  const {code, replies} = await f.completed;
  assert.equal(code, 1);
  const sent = f.requests.filter(r => r.method === 'POST');
  assert.equal(sent.length, 1);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].doNotReplay, true);
  assert.equal(replies[0].id, 'op_stream');
  assert.equal(replies[0].state, 'uncertain');
  assert.deepEqual(replies[0].items, []);
  assert.ok(replies[0].nextAction.includes('see op_stream receipt ' + sent[0].body.commandId));
  assert.equal(replies[0].operationId, 'op_stream');
  assert.equal(replies[0].commandId, sent[0].body.commandId);
  assert.equal(replies[0].error.code, 'MANAGER_UNREACHABLE');
});

for (const stopAt of ['open-page', 'lookup', 'none']) {
  test('open-stream keeps the initial receipt and halts buffered commands at ' + stopAt, { timeout: 15000 }, async t => {
    const f = await fixture(t, (item, res) => {
      if (item.url.startsWith('/v1/operations?')) {
        res.end(JSON.stringify({ ok: true, operation: { id: 'op_public', taskId: 'task_public' } }));
        return;
      }
      const { commandId } = item.body;
      res.end(JSON.stringify({ ok: true, command: { commandId, status: commandId === stopAt ? 'stopped' : 'confirmed' } }));
    }, { open: true, streamSessionId: 'a'.repeat(32) });
    f.child.stdin.end('{"commandId":"lookup","kind":"probe"}\n{"commandId":"later","kind":"tabs"}\n');
    const { code, replies, stderr } = await f.completed;
    assert.equal(code, 0, stderr);
    assert.equal(replies[0].id, 'op_public');
    const wanted = ['open-page', 'lookup', 'later'].slice(0, stopAt === 'none' ? 3 : stopAt === 'lookup' ? 2 : 1);
    assert.deepEqual(replies.map(r => r.commandId), wanted);
    const sent = f.requests.filter(r => r.method === 'POST').slice(1);
    assert.deepEqual(sent.map(r => r.body.commandId), wanted);
    assert.ok(sent.slice(1).every(r => r.url.startsWith('/v1/operations/op_public/stream-commands?')));
  });
}

test('persistent CLI keeps common envelopes, ordered replies and selected Manager checks; EOF never stops work', { timeout: 10000 }, async t => {
  let active = 0, peak = 0;
  const f = await fixture(t, async (item, res) => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 15)); confirmed(item, res); active--; });
  f.child.stdin.end('{"commandId":"read-1","kind":"observe"}\n{"commandId":"read-2","kind":"tabs"}\n');
  const result = await f.completed;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.replies.map(r => r.commandId), ['read-1', 'read-2']);
  assert.equal(peak, 1);
  const submitted = f.requests.filter(r => r.method === 'POST');
  assert.equal(submitted.length, 2);
  assert.ok(submitted.every(r => r.url === '/v1/operations/op_stream/commands?waitMs=30000&detail=compact' && r.authorization === `Bearer ${'s'.repeat(48)}`));
  assert.ok(f.requests.filter(r => r.url === '/v1/health').length >= 3);
  assert.equal(f.requests.some(r => /actions|stop|resume/u.test(r.url)), false);
});

test('a generation-aware CLI authenticates once, then sends only guarded commands', { timeout: 10000 }, async t => {
  const streamSessionId = 'a'.repeat(32);
  const f = await fixture(t, confirmed, { streamSessionId });
  f.child.stdin.end('{"commandId":"read-1","kind":"observe"}\n{"commandId":"read-2","kind":"tabs"}\n');
  const result = await f.completed;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.replies.map(r => r.commandId), ['read-1', 'read-2']);
  assert.deepEqual(f.requests.map(r => r.url), [
    '/v1/health',
    ...Array(2).fill(`/v1/operations/op_stream/stream-commands?waitMs=30000&detail=compact&streamSessionId=${streamSessionId}`)
  ]);
  assert.ok(f.requests.filter(r => r.method === 'POST').every(r => r.authorization === `Bearer ${'s'.repeat(48)}`));
});

test('malformed lines and Manager rejections produce ordered errors without an implicit retry', { timeout: 10000 }, async t => {
  const f = await fixture(t, (item, res) => {
    if (item.body.commandId === 'write-1') { res.statusCode = 409; res.end(JSON.stringify({ ok: false, error: { code: 'RECONCILIATION_REQUIRED', message: 'Inspect the previous effect' } })); }
    else confirmed(item, res);
  });
  f.child.stdin.end('not-json\n{"commandId":"write-1","kind":"batch","payload":{"actions":[{"type":"click"}]}}\n{"commandId":"read-2","kind":"observe"}\n');
  const result = await f.completed;
  assert.equal(result.code, 1);
  assert.deepEqual(result.replies.map(r => r.error?.code || r.commandId), ['INVALID_JSON', 'RECONCILIATION_REQUIRED', 'read-2']);
  assert.deepEqual(f.requests.filter(r => r.method === 'POST').map(r => r.body.commandId), ['write-1', 'read-2']);
});

test('Manager process replacement ends the stream before a queued command can be submitted', { timeout: 10000 }, async t => {
  const f = await fixture(t, (item, res) => { f.generation.pid++; confirmed(item, res); });
  f.child.stdin.end('{"commandId":"read-1","kind":"observe"}\n{"commandId":"write-2","kind":"batch","payload":{"actions":[{"type":"click"}]}}\n');
  const result = await f.completed;
  assert.equal(result.code, 1);
  assert.equal(result.replies[0].commandId, 'read-1');
  assert.equal(result.replies[1].error.code, 'MANAGER_SESSION_CHANGED');
  assert.equal(f.requests.filter(r => r.method === 'POST').length, 1);
});

for (const replacementSupportsGuard of [true, false]) {
  test(`a guarded stream stops without fallback when replaced by a ${replacementSupportsGuard ? 'new' : 'legacy'} Manager`, { timeout: 10000 }, async t => {
    let accepted = 0;
    const original = 'a'.repeat(32);
    const f = await fixture(t, (item, res) => {
      const request = new URL(item.url, 'http://127.0.0.1');
      if (request.pathname.endsWith('/stream-commands') && request.searchParams.get('streamSessionId') !== f.generation.streamSessionId) {
        res.statusCode = replacementSupportsGuard ? 409 : 404;
        const code = replacementSupportsGuard ? 'MANAGER_SESSION_CHANGED' : 'NOT_FOUND';
        return res.end(JSON.stringify({ ok: false, error: { code } }));
      }
      accepted++;
      f.generation.streamSessionId = replacementSupportsGuard ? 'b'.repeat(32) : undefined;
      return confirmed(item, res);
    }, { streamSessionId: original });
    f.child.stdin.end('{"commandId":"read-1","kind":"observe"}\n{"commandId":"write-2","kind":"batch"}\n{"commandId":"write-3","kind":"batch"}\n');
    const result = await f.completed;
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.replies.map(r => r.error?.code || r.commandId), ['read-1', 'MANAGER_SESSION_CHANGED']);
    assert.equal(accepted, 1);
    const posts = f.requests.filter(r => r.method === 'POST');
    assert.deepEqual(posts.map(r => r.body.commandId), ['read-1', 'write-2']);
    assert.ok(posts.every(r => r.url.endsWith(`&streamSessionId=${original}`)));
  });
}

test('real Manager on the same port and state with the same PID rejects a stale stream before reading its command', { timeout: 15000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-stream-restart-'));
  const options = { dataDir: directory, taskServiceFactory: async () => ({ close: async () => {} }) };
  let manager;
  t.after(async () => { await manager?.stop(); await removeTestTree(directory); });
  manager = await createManager({ ...options, port: 0 });
  await manager.start();
  const { port } = manager.address;
  const base = manager.baseUrl;
  const { managerToken } = JSON.parse(await readFile(path.join(directory, 'config.json'), 'utf8'));
  const health = () => fetch(`${base}/v1/health`).then(res => res.json());
  const route = `${base}/v1/operations/op_missing/stream-commands`;
  const post = async (session, token, body = '{broken') => {
    const response = await fetch(`${route}?streamSessionId=${session}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body
    });
    return { status: response.status, code: (await response.json()).error?.code };
  };
  const original = await health();
  assert.match(original.streamSessionId, /^[A-Za-z0-9_-]{32}$/u);
  await manager.stop();
  manager = await createManager({ ...options, port });
  await manager.start();
  const replacement = await health();
  assert.equal(replacement.stateId, original.stateId);
  assert.equal(replacement.pid, original.pid);
  assert.notEqual(replacement.streamSessionId, original.streamSessionId);
  assert.deepEqual(await post(replacement.streamSessionId), { status: 401, code: 'AUTH_REQUIRED' });
  assert.deepEqual(await post(original.streamSessionId, managerToken), { status: 409, code: 'MANAGER_SESSION_CHANGED' });
  assert.deepEqual(await post(replacement.streamSessionId, managerToken, '{"commandId":"read-1","kind":"observe"}'),
    { status: 404, code: 'OPERATION_NOT_FOUND' });
});

test('oversized stdin command returns a bounded error and dispatches nothing', { timeout: 10000 }, async t => {
  const f = await fixture(t, () => assert.fail('oversized line must not dispatch'));
  f.child.stdin.end(`{"text":"${'x'.repeat(128 * 1024)}"}\n{"kind":"observe"}\n`);
  const result = await f.completed;
  assert.equal(result.code, 1);
  assert.equal(result.replies.length, 1);
  assert.equal(result.replies[0].error.code, 'COMMAND_TOO_LARGE');
  assert.equal(f.requests.filter(r => r.method === 'POST').length, 0);
});
