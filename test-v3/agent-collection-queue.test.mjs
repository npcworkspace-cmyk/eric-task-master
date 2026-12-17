import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { startManager } from '../src/manager.mjs';
import { createAgentCollectionQueue } from '../src/runtime/agent-collection-queue.mjs';
import { pageReceipt } from './fixtures/collection-receipt.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const getJob = ({ jobs }) => jobs[0];
const errorIs = (code) => (error) => error.code === code;
const temporary = async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eric-agent-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
};
const waitFor = async (read, testValue, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  do { const value = await read(); if (testValue(value)) return value; await delay(60); } while (Date.now() < deadline);
  assert.fail(`Queue did not reach its expected state: ${JSON.stringify(await read())}`);
};

test('bounded read-only queue persists its schedule, prior receipts and cancellation across Manager restarts', async (t) => {
  const stateDir = await temporary(t);
  const profiles = new Map([['profile_A', { id: 'profile_A' }], ['profile_B', { id: 'profile_B' }]]);
  const profileStore = { get: async (id) => profiles.get(id === 'nickname' ? 'profile_A' : id) };
  const sessions = [], commands = [], stopped = [], held = new Set(), unconfirmed = new Set();
  let current = Date.parse('2030-01-01T00:00:00.000Z');
  const operations = {
    start: async (operation) => { const id = `mock-${sessions.length + 1}`; sessions.push({ ...operation, id }); return { id, taskId: `task-${id}` }; },
    command: async (id, command) => { commands.push({ id, ...command }); },
    waitCommand: async (id, commandId) => {
      if (held.has(id)) { await delay(20); return { status: 'pending', operationStatus: 'running' }; }
      const command = commands.find(c => c.id === id && c.commandId === commandId);
      return pageReceipt(commandId, command.payload.actions[0].value, `text/${id}/${commandId}`);
    },
    action: async (id, params) => {
      assert.equal(params.action, 'stop'); stopped.push(id);
      return { status: 'stopped', task: { state: unconfirmed.has(id) ? 'stopping' : 'stopped' } };
    }
  };
  let queue;
  const setup = async () => queue = await createAgentCollectionQueue({ stateDir, operations, profileStore, tickMs: 120000, now: () => current });
  await setup();
  try {
    const plan = { queueId: 'scheduled', runAt: new Date(current + 1000).toISOString(), repeat: { count: 2, intervalMs: 60000 }, jobs: [
      { id: 'job', profileId: 'profile_A', pages: [{ url: 'http://localhost/test', selector: '#record' }] }
    ] };
    await assert.rejects(queue.create({ ...plan, hostAdapter: { executable: 'not allowed' } }), errorIs('INVALID_COLLECTION_PLAN'));
    await assert.rejects(queue.create({ ...plan, jobs: [{ ...plan.jobs[0], profileId: 'nickname' }] }), errorIs('EXACT_PROFILE_REQUIRED'));
    await assert.rejects(queue.create({ ...plan, jobs: [{ ...plan.jobs[0], pages: [{ url: 'http://localhost/a?token=1', selector: '#record' }] }] }), errorIs('INVALID_COLLECTION_PAGE'));
    assert.equal((await queue.create(plan)).counts.queued, 2);
    assert.equal((await queue.create(plan)).counts.queued, 2);
    await assert.rejects(queue.create({ ...plan, concurrency: 1 }), errorIs('COLLECTION_QUEUE_ID_CONFLICT'));
    await queue.tick(); assert.equal(sessions.length, 0);
    await queue.close(); await setup();
    current += 1000; await queue.tick();
    const first = await waitFor(() => queue.get('scheduled'), (value) => value.counts.completed === 1);
    assert.equal(first.jobs[0].receipts[0].textPreview, 'text/mock-1/page-1-read');
    assert.equal(first.jobs[1].status, 'queued');
    assert.deepEqual(sessions[0].authorization.allowedActions, ['navigate', 'read']);
    assert.deepEqual(sessions[0].authorization.origins, ['http://localhost']);
    assert.equal(sessions[0].showCursor, false);
    assert.equal(sessions[0].budgets.maxRuns, 1);
    assert.equal(commands.length, 1);
    assert.deepEqual(commands[0].sessionGuard, { taskId: 'task-mock-1', after: null, collection: true });
    assert.deepEqual(commands[0].payload, { collectPage: true, actions: [
      { type: 'navigate', value: 'http://localhost/test', effect: false }, { type: 'read', target: { selector: '#record' } }
    ] });
    assert.equal(first.jobs[0].receipts[0].navigateId, commands[0].commandId);

    await queue.close(); await setup();
    current += 60000; await queue.tick();
    const complete = await waitFor(() => queue.get('scheduled'), (value) => value.status === 'completed');
    assert.deepEqual(complete.jobs.map((job) => job.operationId), ['mock-1', 'mock-2']);
    assert.deepEqual(stopped, ['mock-1', 'mock-2']);

    held.add('mock-3');
    const running = await queue.create({ queueId: 'cancel', concurrency: 1, jobs: [
      { id: 'one', profileId: 'profile_A', pages: [{ url: 'http://localhost/one', selector: '#value' }] },
      { id: 'two', profileId: 'profile_B', pages: [{ url: 'http://localhost/two', selector: '#value' }] }
    ] });
    assert.notEqual(running.status, 'completed');
    await waitFor(() => queue.get('cancel'), (view) => getJob(view).operationId === 'mock-3');
    const cancelled = await queue.cancel('cancel');
    assert.equal(cancelled.jobs[1].status, 'cancelled');
    await waitFor(() => queue.get('cancel'), (view) => view.status === 'cancelled');
    assert.equal(sessions.length, 3);
    assert.equal(stopped.at(-1), 'mock-3');

    held.add('mock-4');
    await queue.create({ queueId: 'interrupt', concurrency: 1, jobs: [
      { id: 'one', profileId: 'profile_A', pages: [{ url: 'http://localhost/one', selector: '#value' }] },
      { id: 'two', profileId: 'profile_B', pages: [{ url: 'http://localhost/two', selector: '#value' }] }
    ] });
    await waitFor(() => queue.get('interrupt'), (view) => getJob(view).operationId === 'mock-4');
    await queue.close(); await setup(); await queue.tick();
    const interrupt = await waitFor(() => queue.get('interrupt'), (view) => view.status === 'partial');
    assert.deepEqual(interrupt.jobs.map(({ status }) => status), ['interrupted', 'completed']);
    assert.deepEqual(sessions.map(({ id }) => id), ['mock-1', 'mock-2', 'mock-3', 'mock-4', 'mock-5']);

    profiles.get('profile_A').lease = { expiresAt: new Date(current + 60000).toISOString() };
    await queue.create({ queueId: 'busy', jobs: [
      { id: 'busy', profileId: 'profile_A', pages: [{ url: 'http://localhost/busy', selector: '#value' }] },
      { id: 'idle', profileId: 'profile_B', pages: [{ url: 'http://localhost/idle', selector: '#value' }] }
    ] });
    const oneIdle = await waitFor(() => queue.get('busy'), (value) => value.counts.completed === 1);
    assert.deepEqual(oneIdle.jobs.map(({ profileId, status }) => [profileId, status]), [['profile_A', 'queued'], ['profile_B', 'completed']]);
    delete profiles.get('profile_A').lease;
    await queue.tick();
    await waitFor(() => queue.get('busy'), (value) => value.status === 'completed');

    held.add('mock-8');
    await queue.create({ ...plan, queueId: 'crash-ledger', runAt: new Date(current).toISOString(), repeat: undefined });
    await waitFor(() => queue.get('crash-ledger'), (value) => getJob(value).operationId === 'mock-8');
    await queue.close({ abandonState: true }); // Leaves the committed running reservation untouched, as with process loss.
    assert.equal((await queue.get('crash-ledger')).status, 'running');
    await setup();
    assert.equal((await queue.get('crash-ledger')).status, 'interrupted');
    assert.equal(stopped.at(-1), 'mock-8');
    await queue.tick();
    assert.equal(sessions.length, 8);

    held.add('mock-9'); unconfirmed.add('mock-9');
    await queue.create({ ...plan, queueId: 'cancel-uncertain', runAt: new Date(current).toISOString(), repeat: undefined });
    await waitFor(() => queue.get('cancel-uncertain'), (value) => getJob(value).operationId === 'mock-9');
    await queue.cancel('cancel-uncertain');
    const unresolved = await waitFor(() => queue.get('cancel-uncertain'), (value) => value.status === 'interrupted');
    assert.equal(getJob(unresolved).error, 'COLLECTION_RELEASE_UNCONFIRMED');
  } finally { await queue.close(); }
});

test('scheduled reads refuse mismatched Worker identity and never dispatch a command or a repeat', async t => {
  const stateDir = await temporary(t);
  const stopped = [];
  let sent = 0;
  const queue = await createAgentCollectionQueue({ stateDir,
    profileStore: { get: async id => ({ id }) },
    operations: {
      start: async ({ profileId }) => ({ id: 'session', taskId: 'task',
        browserSelection: { profileId }, task: { id: 'task', profileId: 'different' } }),
      command: async () => { sent++; },
      action: async id => { stopped.push(id); return { status: 'stopped', task: { state: 'stopped' } }; }
    }
  });
  t.after(() => queue.close());
  const submit = url => queue.create({ queueId: 'binding', repeat: { count: 2, intervalMs: 60000 },
    jobs: [{ id: 'read', profileId: 'expected', pages: [{ url, selector: 'h1' }] }] });
  await assert.rejects(submit('http://localhost/item#token=not-a-secret'), { code: 'INVALID_COLLECTION_PAGE' });
  await submit('http://localhost/item');
  const view = await waitFor(() => queue.get('binding'), result => result.counts.failed === 1);
  assert.equal(view.jobs[0].error, 'EXACT_PROFILE_REQUIRED');
  assert.equal(view.jobs[1].status, 'cancelled');
  assert.deepEqual(stopped, ['session']);
  assert.equal(sent, 0);
});

test('restart preserves a committed first page, fences its repeat, and runs the unrelated job', async t => {
  const stateDir = await temporary(t), started = [], sent = [];
  let clock = Date.parse('2031-01-01T00:00:00Z');
  const url = name => 'http://localhost/' + name;
  const pages = (...names) => names.map(name => ({url:url(name),selector:'h1'}));
  const options = {stateDir, now:()=>clock, profileStore:{get:async id=>({id})}, operations:{
    start: async ({profileId}) => {
      started.push(profileId);
      return {id:'op-'+profileId,taskId:'task-'+profileId};
    },
    command: async (id,command) => { sent.push([id,command.commandId,command.payload.actions[0].value]); },
    waitCommand: async (id,commandId) => {
      const [, ,address] = sent.find(x=>x[0]===id && x[1]===commandId);
      if (address===url('second')) { await delay(20); return {status:'pending',operationStatus:'running'}; }
      return pageReceipt(commandId,address);
    },
    action: async () => ({status:'stopped',task:{state:'stopped'}})
  }};
  let queue = await createAgentCollectionQueue(options);
  t.after(()=>queue.close());
  await queue.create({queueId:'interrupted-series',repeat:{count:2,intervalMs:60000},jobs:[
    {id:'affected',profileId:'A',pages:pages('first','second')},
    {id:'independent',profileId:'B',pages:pages('other')}
  ]});
  const read = () => queue.get('interrupted-series');
  await waitFor(read,v=>v.jobs[0].receipts.length===1 && v.jobs[1].status==='completed' &&
    sent.some(([, ,address])=>address===url('second')));
  await queue.close({abandonState:true});
  queue = await createAgentCollectionQueue(options);
  const {jobs} = await read();
  assert.deepEqual(jobs.map(j=>j.status),['interrupted','completed','cancelled','queued']);
  assert.deepEqual(jobs[0].recovery,{next:'inspect-live',nextIndex:1,operationId:'op-A'});
  assert.equal(jobs[0].receipts[0].commandId,'page-1-read');
  assert.equal(jobs[2].blockedBy,jobs[0].key);
  clock += 60000;
  await queue.tick();
  await waitFor(read,v=>v.jobs[3].status==='completed');
  assert.equal(started.filter(p=>p==='A').length,1);
  assert.equal(sent.filter(([id])=>id==='op-A').length,2);
});

test('queue keeps the verified prefix and stops dispatch on a mismatched document', async t => {
  const stateDir = await temporary(t);
  const pages = ['a', 'b', 'c'].map(name => ({ url: 'http://localhost/' + name, selector: 'h1' }));
  const commands = [];
  const queue = await createAgentCollectionQueue({ stateDir, profileStore: { get: async id => ({ id }) },
    operations: {
      start: async () => ({ id: 'op', taskId: 'task' }),
      command: async (id, command) => commands.push(command),
      waitCommand: async (id, commandId) => {
        const receipt = pageReceipt(commandId, pages[commands.length - 1].url, 'a'.repeat(600));
        if (commands.length === 2) receipt.readProof.pageVersion = '1:replacement:2';
        return receipt;
      },
      action: async () => ({ status: 'stopped', task: { state: 'stopped' } })
    } });
  t.after(() => queue.close());
  await queue.create({ queueId: 'prefix', jobs: [{ id: 'read', profileId: 'reader', pages }] });
  const job = getJob(await waitFor(() => queue.get('prefix'), entry => entry.status === 'failed'));
  assert.deepEqual(commands.map(c => c.sessionGuard), [
    { taskId: 'task', after: null, collection: true },
    { taskId: 'task', after: 'page-1-read', collection: true }
  ]);
  assert.equal(job.error, 'COLLECTION_READ_UNVERIFIED');
  assert.equal(job.recovery.nextIndex, 1);
  assert.equal(job.receipts.length, 1);
  assert.equal(job.receipts[0].textPreview, 'a'.repeat(512));
  assert.equal(job.receipts[0].truncated, true);
});

test('a blank read stops scheduled copies of that lane without cancelling independent work', async t => {
  const stateDir = await temporary(t);
  let clock = Date.parse('2031-01-01T00:00:00Z');
  const seen = [];
  const queue = await createAgentCollectionQueue({ stateDir, now: () => clock, profileStore: { get: async id => ({ id }) },
    operations: {
      start: async ({ profileId }) => { seen.push(profileId); return { id: profileId, taskId: profileId }; },
      command: async () => {},
      waitCommand: async (id, commandId) => ({ ...pageReceipt(commandId, 'http://localhost/' + id, id === 'interactive' ? '   ' : 'found'),
        operationStatus: 'paused', pauseReason: { code: 'OPERATION_BUDGET_EXCEEDED' } }),
      action: async () => ({ status: 'stopped', task: { state: 'stopped' } })
    } });
  t.after(() => queue.close());
  await queue.create({ queueId: 'brake', repeat: { count: 2, intervalMs: 60000 },
    jobs: ['interactive', 'static'].map(id => ({ id, profileId: id, pages: [{ url: 'http://localhost/' + id, selector: 'h1' }] })) });
  const partial = await waitFor(() => queue.get('brake'), entry => entry.counts.failed === 1 && entry.counts.completed === 1);
  assert.equal(partial.jobs[0].recovery.next, 'inspect-live');
  assert.equal(partial.jobs[2].error, 'COLLECTION_LIVE_REVIEW_REQUIRED');
  clock += 60000;
  await queue.tick();
  await waitFor(() => queue.get('brake'), entry => entry.counts.completed === 2);
  assert.equal(seen.filter(id => id === 'interactive').length, 1);
});

test('collection wakes at the due time, sleeps idle, and retries an externally leased Profile', async (t) => {
  const stateDir = await temporary(t);
  const profile = { id: 'profile_clock' }, started = [];
  let dispatchChecks = 0;
  const queue = await createAgentCollectionQueue({ stateDir, tickMs: 20, assertCurrentState: () => { dispatchChecks++; },
    profileStore: { get: async () => profile }, operations: {
      start: async () => { started.push(Date.now()); return { id: `operation-${started.length}`, taskId: `task-${started.length}` }; },
      command: async () => {},
      waitCommand: async (id, commandId) => pageReceipt(commandId, 'https://example.test/record'),
      action: async () => ({ status: 'stopped', task: { state: 'stopped' } })
    } });
  const jobs = [{ id: 'read', profileId: profile.id, pages: [{ url: 'https://example.test/record', selector: '#record' }] }];
  try {
    await delay(75);
    assert.equal(dispatchChecks, 0, 'an empty queue should not poll the Manager or disk');

    const due = Date.now() + 1000;
    await queue.create({ queueId: 'future', runAt: new Date(due).toISOString(), jobs });
    await waitFor(() => dispatchChecks, (count) => count > 0);
    const scheduledChecks = dispatchChecks;
    await delay(85);
    assert.equal(dispatchChecks, scheduledChecks, 'only the next due timer should run while all jobs are in the future');
    await waitFor(() => queue.get('future'), (state) => state.status === 'completed');
    assert.ok(started[0] >= due, 'automatic dispatch must not run before the declared clock time');
    assert.equal(started.length, 1);
    await queue.tick();
    await delay(45);
    const idleChecks = dispatchChecks;
    await delay(85);
    assert.equal(dispatchChecks, idleChecks, 'completed queue history should not keep a timer alive');

    profile.lease = { expiresAt: new Date(Date.now() + 30_000).toISOString() };
    await queue.create({ queueId: 'busy-fallback', jobs });
    await waitFor(() => dispatchChecks, (count) => count >= idleChecks + 2);
    assert.equal(started.length, 1, 'a job cannot take an externally owned Profile');
    delete profile.lease;
    await waitFor(() => queue.get('busy-fallback'), (state) => state.status === 'completed');
    assert.equal(started.length, 2, 'bounded busy retry should detect external release without an Agent wake');
  } finally { await queue.close(); }
});

test('Agent CLI runs two simultaneous read-only jobs in isolated real Chrome Profiles', { timeout: 90000 }, async (t) => {
  const stateDir = await temporary(t);
  const hits = [], waiting = new Set();
  let barrierReached = false;
  const scheduledHits = [];
  const requests = http.createServer((request, response) => {
    if (request.url === '/after-restart') {
      scheduledHits.push(Date.now());
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end('<!doctype html><main><h1 id="record">restored schedule</h1></main>');
      return;
    }
    if (!['/record-a', '/record-b', '/next-a', '/next-b'].includes(request.url)) { response.writeHead(404); response.end(); return; }
    hits.push(request.url);
    waiting.add({ response, route: request.url });
    if (waiting.size === 2) barrierReached = true;
    const flush = () => {
      for (const { response: target, route } of waiting) {
        target.setHeader('Content-Type', 'text/html; charset=utf-8');
        target.end(`<!doctype html><main><h1 id="record">${route.slice(1)}</h1></main>`);
      }
      waiting.clear();
    };
    if (barrierReached) flush();
    else { const timeout = setTimeout(flush, 12000); timeout.unref(); response.once('finish', () => clearTimeout(timeout)); }
  });
  await new Promise((resolve, reject) => { requests.once('error', reject); requests.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${requests.address().port}`;
  let manager;
  try {
    manager = await startManager({ dataDir: stateDir, port: 0, scope: 'project' });
    const call = async (...args) => JSON.parse((await exec(process.execPath, [cli, ...args, '--state-dir', stateDir,
      '--port', String(manager.address.port), '--json'], { windowsHide: true, timeout: 45000 })).stdout);
    const [a, b] = await Promise.all(['Queue test browser A', 'Queue test browser B'].map((name) => call('profiles', 'create', name)));
    assert.notEqual(a.profile.id, b.profile.id);
    const plan = { queueId: 'native-fanout', concurrency: 2, jobs: [a, b].map(({ profile }, index) => {
      const letter = index === 0 ? 'a' : 'b';
      return { id: letter, profileId: profile.id, pages: ['record', 'next'].map(p => ({ url: `${base}/${p}-${letter}`, selector: '#record' })) };
    }) };
    const initial = await call('ops', 'queue-create', '--input', JSON.stringify(plan));
    assert.equal(initial.id, 'native-fanout');
    const done = await waitFor(() => call('ops', 'queue-get', initial.id), ({ status }) => !['running', 'queued'].includes(status), 45000);
    assert.equal(done.status, 'completed', JSON.stringify(done));
    assert.equal(barrierReached, true, 'Both independent tasks must reach the fixture before either one receives its first page');
    assert.deepEqual(hits.sort(), ['/next-a', '/next-b', '/record-a', '/record-b']);
    assert.deepEqual(done.jobs.map(job => job.receipts.map(r => r.textPreview)), [['record-a', 'next-a'], ['record-b', 'next-b']]);
    assert.notEqual(done.jobs[0].operationId, done.jobs[1].operationId);
    const recovered = await call('ops', 'get', done.jobs[1].operationId, '--command', done.jobs[1].receipts[0].commandId, '--detail', 'full');
    assert.equal(recovered.command.status, 'confirmed');
    const { result, readProof } = recovered.command.reply;
    assert.equal(result.actions.length, 2);
    assert.equal(readProof.actionId, result.actions[1].actionId);
    assert.equal(readProof.outcome, 'verified');
    const { profiles } = await call('profiles', 'list');
    assert.equal(profiles.filter((profile) => profile.state === 'idle').length, 2);
    assert.equal((await call('ops', 'queue-list')).queues[0].status, 'completed');

    const scheduledAt = Date.now() + 5000;
    await call('ops', 'queue-create', '--input', JSON.stringify({ queueId: 'restart-scheduled', runAt: new Date(scheduledAt).toISOString(), jobs: [
      { id: 'future', profileId: a.profile.id, pages: [{ url: `${base}/after-restart`, selector: '#record' }] }
    ] }));
    await manager.stop();
    assert.deepEqual(scheduledHits, []);
    manager = await startManager({ dataDir: stateDir, port: 0, scope: 'project' });
    await waitFor(() => scheduledHits.slice(), (timestamps) => timestamps.length > 0, 20000); // No Agent CLI wakes the job after restart.
    assert.ok(scheduledHits[0] >= scheduledAt);
    const afterRestart = await waitFor(() => call('ops', 'queue-get', 'restart-scheduled'), ({ status }) => status === 'completed', 20000);
    assert.equal(getJob(afterRestart).receipts[0].textPreview, 'restored schedule');
    assert.equal(scheduledHits.length, 1);
  } finally {
    if (manager) await manager.stop();
    await new Promise((resolve) => { requests.close(resolve); requests.closeAllConnections(); });
  }
});
