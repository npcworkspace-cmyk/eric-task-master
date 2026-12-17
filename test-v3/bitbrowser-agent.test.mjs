import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ProfileStore } from '../src/lib/profile-store.mjs';
import { openBitBrowserTask } from '../src/runtime/bitbrowser-agent.mjs';
import { createTaskService } from '../src/runtime/task-service.mjs';
import { removeTestTree } from './test-fs.mjs';

function fixture({ ws = 'ws://127.0.0.1:9222/devtools/browser/browser-1', reveal = true, loseCreateReply = false, replace = false, alreadyOpen = false, lostCloseReply = false, lateTab = false, cold = false, delayedInventory = false, failConnect = false, disconnectOnClose = false, invalidInventoryAt = 0 } = {}) {
  const apiCalls = [];
  const cdpCalls = [];
  const connectCalls = [];
  const socketUrls = [];
  const clients = [];
  const targets = new Map();
  const windows = new Map();
  const ownerIds = new Map();
  let pid = 12000;
  let nextTarget = 0;
  let inventories = 0;
  function addTarget(targetId, url, visible = true) {
    const state = { closed: false, visible };
    const page = Object.assign(new EventEmitter(), {
      url: () => url, isClosed: () => state.closed, async goto(next) { url = next; },
      close() { state.closed = true; this.emit('close'); }
    });
    targets.set(targetId, { page, state });
    return page;
  }
  const manual = addTarget('manual', 'https://example.com/manual');
  const borrowed = {
    async newCDPSession(page) {
      assert.notEqual(page, manual);
      return { async send(method, data) {
        assert.equal(method, 'Emulation.setFocusEmulationEnabled');
        assert.equal(data.enabled, true);
        cdpCalls.push({ method, data });
      } };
    },
    pages: () => [...targets.values()].filter(({ state }) => state.visible && !state.closed).map(({ page }) => page),
    close() { assert.fail('must not close the borrowed context'); },
    newPage() { assert.fail('must not create a foreground tab through the borrowed context'); },
  };
  const playwright = {
    chromium: {
      async connectOverCDP(transport, options) {
        assert.equal(typeof transport.send, 'function');
        connectCalls.push({ options });
        if (failConnect) throw Error('test CDP connection failed');
        let connected = true;
        const owner = [...windows.keys()].at(-1);
        const previousClose = transport.close;
        transport.close = () => { connected = false; previousClose(); };
        const client = {
          isConnected: () => connected,
          contexts: () => [borrowed],
          version: () => '140.0.0.1',
          close: async () => { connected = false; transport.close(); },
          disconnect: () => { connected = false; },
          async newBrowserCDPSession() {
            return {
              async send(method, data) {
                assert(connected);
                cdpCalls.push({ method, data });
                if (method === 'Target.getTargets' && ++inventories === invalidInventoryAt) return { targetInfos: [{type:'page'}] };
                if (method === 'Target.getTargets' && cold) { cold = false; return { targetInfos: [] }; }
                if (method === 'Target.getTargets') return { targetInfos: [...targets].filter(([targetId, x]) => !x.state.closed && (targetId === 'manual' || ownerIds.get(targetId) === owner)).map(([targetId, x]) => ({ type: 'page', targetId, url: x.page.url() })) };
                if (method === 'Target.createTarget') {
                  const targetId = `tab-${++nextTarget}`;
                  addTarget(targetId, data.url, reveal);
                  ownerIds.set(targetId, owner);
                  if (loseCreateReply) throw new Error('unconfirmed create');
                  return { targetId };
                }
                if (method === 'Target.closeTarget') {
                  const target = targets.get(data.targetId);
                  if (!target || data.targetId === 'manual') assert.fail('attempt to close an unowned target');
                  if (delayedInventory) target.page.emit('close');
                  else target.state.closed = true;
                  if (lateTab) {
                    addTarget('late', 'https://example.com/new');
                    ownerIds.set('late', owner);
                  }
                  if (disconnectOnClose) client.disconnect();
                  return { success: true };
                }
                assert.fail(`unexpected CDP call: ${method}`);
              },
            };
          },
        };
        clients.push(client);
        return client;
      },
    },
  };
  function fetchImpl(url, options) {
    apiCalls.push({ url: url.href, options });
    const body = options.body && JSON.parse(options.body);
    const reply = (data) => Response.json({ success: true, data });
    if (url.pathname === '/browser/pids') {
      const current = windows.get(body.ids[0]);
      return reply(current ? { [body.ids[0]]: current.pid + (replace && targets.size > 1 ? 99 : 0) } : alreadyOpen ? { [body.ids[0]]: 42 } : {});
    }
    if (url.pathname === '/browser/opened/ids') return reply([...windows.keys()]);
    if (url.pathname === '/browser/open') {
      const debug = new URL(ws);
      if (windows.size) debug.port = String(Number(debug.port) + windows.size);
      const current = { ws: debug.href, pid: ++pid }; windows.set(body.id, current); return reply(current);
    }
    if (url.pathname === '/json/version') {
      const current = [...windows.values()].find((entry) => new URL(entry.ws).port === url.port);
      if (!current) throw Object.assign(new Error('connection gone'), { code: 'ECONNREFUSED' });
      return Response.json({ webSocketDebuggerUrl: current.ws });
    }
    if (url.pathname === '/browser/close') {
      assert(windows.delete(body.id));
      for (const [targetId, target] of targets) if (ownerIds.get(targetId) === body.id) target.state.closed = true;
      if (lostCloseReply) throw new Error('simulated lost close acknowledgement');
      return reply({});
    }
    assert.fail(`unexpected Bit API request: ${url.pathname}`);
  }
  class WebSocketImpl extends EventTarget {
    constructor(url) {
      super();
      socketUrls.push(url);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    close() { this.dispatchEvent(new Event('close')); }
  }
  const options = { fetchImpl, WebSocketImpl };
  return { playwright, options, apiCalls, cdpCalls, connectCalls, socketUrls, clients, targets, manual,
    addForeignTab(owner) { ownerIds.set('foreign', owner); return addTarget('foreign', 'https://example.com/foreign'); } };
}

test('closed BitBrowser pages are evicted from the active tab set without another CDP close', async () => {
  const f = fixture();
  const task = await openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options });
  const page = await task.context.newPage();
  page.close();
  page.isClosed = () => assert.fail('a retired Page must not be retained or consulted');
  assert.deepEqual(task.context.pages(), [task.page]);
  assert.deepEqual(await task.close(), { windowClosed: true, tabClosed: true });
  assert.deepEqual(f.cdpCalls.filter(call => call.method === 'Target.closeTarget').map(call => call.data.targetId), ['tab-1']);
});

test('a close notification can overtake CDP inventory, but an unrelated new target still vetoes vendor close', async () => {
  for (const lateTab of [false, true]) {
    const f = fixture({delayedInventory:true, lateTab});
    const task = await openBitBrowserTask(f.playwright, {profileId:'key-1', ...f.options});
    const result = await task.close();
    assert.equal(result.windowClosed, !lateTab);
    assert.equal(result.tabClosed, !lateTab);
    assert.equal(f.apiCalls.filter(call => call.url.endsWith('/browser/close')).length, lateTab ? 0 : 1);
  }
});

test('uses official lifecycle, cleans five task tabs, and never uses CDP to close a window', async () => {
  const f = fixture();
  const artifactsDir = path.resolve('task-private-artifacts');
  const task = await openBitBrowserTask(f.playwright, { profileId: 'bit:key-1', apiKey: 'test-key', artifactsDir, ...f.options });
  assert.equal(f.connectCalls[0].options.artifactsDir, artifactsDir);
  const apiOpen = f.apiCalls.find(({ url }) => url.endsWith('/browser/open'));
  assert.deepEqual(JSON.parse(apiOpen.options.body), { id: 'key-1', queue: true, args: ['--start-minimized',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] });
  assert.equal(f.cdpCalls.filter(call => call.method === 'Emulation.setFocusEmulationEnabled').length, 1);
  assert.equal(apiOpen.options.headers['x-api-key'], 'test-key');
  assert.equal(apiOpen.options.redirect, 'error');
  assert.equal(f.connectCalls[0].options.noDefaults, true);
  assert.deepEqual(f.socketUrls, ['ws://127.0.0.1:9222/devtools/browser/browser-1']);
  assert.equal(f.cdpCalls.find(({ method }) => method === 'Target.createTarget').data.background, true);
  assert.deepEqual(task.context.pages(), [task.page]);
  assert.equal(task.context.engineVersion, '140.0.0.1');
  assert.equal(task.page.url(), 'about:blank');
  assert.ok(!task.context.pages().includes(f.manual));
  assert.equal(task.context.isTaskCreatedPage(f.manual), false);
  assert.equal(task.context.isTaskCreatedPage(task.page), true);
  const readied = [];
  task.context.on('page', (page) => readied.push(page));
  const more = await Promise.all(Array.from({ length: 4 }, () => task.context.newPage()));
  assert.deepEqual(new Set(readied), new Set(more));
  assert.deepEqual(new Set(task.context.pages()), new Set([task.page, ...more]));
  assert.deepEqual(await task.close(), { tabClosed: true, windowClosed: true });
  assert.deepEqual(await task.close(), { tabClosed: true, windowClosed: true });
  assert(f.manual.isClosed() === false);
  assert.equal(f.apiCalls.filter(({ url }) => url.endsWith('/browser/close')).length, 1);
  assert.deepEqual(f.cdpCalls.filter(({ method }) => method === 'Target.closeTarget').map(({ data }) => data.targetId), ['tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5']);
});

test('does not borrow nor close a pre-existing BitBrowser window', async () => {
  const f = fixture({ alreadyOpen: true });
  await assert.rejects(openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options }), { code: 'BITBROWSER_WINDOW_BUSY', bitBrowserTabCleanupConfirmed: true });
  assert.deepEqual(f.apiCalls.map(({ url }) => new URL(url).pathname), ['/browser/pids']);
});

test('independent clients see only their own task tabs and stop does not affect another client', async () => {
  const f = fixture();
  const first = await openBitBrowserTask(f.playwright, { profileId: 'profile-1', ...f.options });
  const second = await openBitBrowserTask(f.playwright, { profileId: 'profile-2', ...f.options });
  assert.deepEqual(first.context.pages(), [first.page]);
  assert.deepEqual(second.context.pages(), [second.page]);
  await first.context.close();
  assert.equal(f.clients[1].isConnected(), true);
  assert.equal(second.page.isClosed(), false);
  assert.equal(f.manual.isClosed(), false);
  await second.context.close();
});

test('rejects missing ID before I/O and validates both Local API and CDP endpoints', async () => {
  const f = fixture({ ws: 'ws://example.com:9222/devtools/browser/browser-1' });
  const options = { profileId: 'key-1', ...f.options };
  await assert.rejects(openBitBrowserTask(f.playwright, { ...options, profileId: '' }), { code: 'BITBROWSER_PROFILE_REQUIRED' });
  for (const baseUrl of ['http://example.com', 'http://127.0.0.1@evil.example', 'http://127.0.0.1/other', 'ftp://127.0.0.1']) {
    await assert.rejects(openBitBrowserTask(f.playwright, { ...options, baseUrl }), { code: 'BITBROWSER_ENDPOINT_INVALID' });
  }
  assert.equal(f.apiCalls.length, 0);
  await assert.rejects(openBitBrowserTask(f.playwright, options), {
    code: 'BITBROWSER_ENDPOINT_INVALID', bitBrowserTabCleanupConfirmed: false
  });
  assert.equal(f.apiCalls.filter(({ url }) => url.endsWith('/browser/open')).length, 1);
  assert.equal(f.connectCalls.length, 0);
});

test('after CDP disconnect leaves an unverified window and unrelated tab open', async () => {
  const f = fixture();
  const task = await openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options });
  const foreign = f.addForeignTab('key-1');
  f.clients[0].disconnect();
  assert.deepEqual(await task.close(), { tabClosed: false, windowClosed: false });
  await assert.rejects(task.context.close(), { code: 'BITBROWSER_RELEASE_UNCONFIRMED' });
  assert.equal(f.apiCalls.filter(({ url }) => url.endsWith('/browser/close')).length, 0);
  assert.equal(f.cdpCalls.filter(({ method }) => method === 'Target.closeTarget').length, 0);
  assert.equal(f.manual.isClosed(), false);
  assert.equal(foreign.isClosed(), false);
});

test('disconnect during task-tab cleanup cannot promote an older inventory to a window close', async () => {
  const f = fixture({lateTab:true, disconnectOnClose:true});
  const task = await openBitBrowserTask(f.playwright, {profileId:'key-1', ...f.options});
  assert.equal((await task.close()).windowClosed, false);
  assert.equal(f.targets.get('late').state.closed, false);
  assert(!f.apiCalls.some(({url})=>url.endsWith('/browser/close')));
});

test('a failed CDP connection or invalid startup inventory never closes the window by PID alone', async () => {
  for (const fault of [{failConnect:true}, {invalidInventoryAt:1}]) {
    const f = fixture(fault);
    await assert.rejects(openBitBrowserTask(f.playwright, {profileId:'key-1', ...f.options}),
      {bitBrowserTabCleanupConfirmed:false});
    assert(!f.apiCalls.some(({url})=>url.endsWith('/browser/close')));
    assert(!f.cdpCalls.some(({method})=>method==='Target.createTarget'));
  }
});

test('an invalid final inventory refuses the vendor close', async () => {
  const f = fixture({invalidInventoryAt:3});
  const task = await openBitBrowserTask(f.playwright, {profileId:'key-1', ...f.options});
  assert.equal((await task.close()).windowClosed, false);
  assert(!f.apiCalls.some(({url})=>url.endsWith('/browser/close')));
});

test('a stale vendor PID after CDP has gone is rechecked without sending close', async () => {
  const f = fixture();
  let shuttingDown = false;
  let reads = 0;
  const task = await openBitBrowserTask(f.playwright, { profileId:'key-1', ...f.options,
    fetchImpl(url, options) {
      if (shuttingDown && url.pathname === '/json/version') throw Object.assign(new Error('gone'), {code:'ECONNREFUSED'});
      if (shuttingDown && url.pathname === '/browser/pids' && ++reads > 1) return Response.json({success:true,data:{}});
      return f.options.fetchImpl(url, options);
    }
  });
  shuttingDown = true;
  f.clients[0].disconnect();
  assert.deepEqual(await task.close(), {tabClosed:true,windowClosed:true});
  assert.ok(reads > 1);
  assert.ok(!f.apiCalls.some(({url})=>url.endsWith('/browser/close')));
});

test('a replacement PID forbids window closure even if task tabs were cleaned', async () => {
  const f = fixture({ replace: true });
  const task = await openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options });
  assert.deepEqual(await task.close(), { tabClosed: true, windowClosed: false });
  await assert.rejects(task.context.close(), { code: 'BITBROWSER_RELEASE_UNCONFIRMED' });
  assert.equal(f.apiCalls.filter(({ url }) => url.endsWith('/browser/close')).length, 0);
});

test('a tab arriving during task-tab teardown prevents a vendor window close', async () => {
  const f = fixture({ lateTab: true });
  const task = await openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options });
  assert.deepEqual(await task.close(), { tabClosed: true, windowClosed: false });
  assert.equal(f.targets.get('late').state.closed, false);
  assert(!f.apiCalls.some(call => call.url.endsWith('/browser/close')));
});

test('an empty cold-start inventory waits for the startup page before allocating the first task tab', async () => {
  const f = fixture({ cold: true });
  const task = await openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options });
  assert.deepEqual(f.cdpCalls.slice(0, 3).map(c => c.method), ['Target.getTargets', 'Target.getTargets', 'Target.createTarget']);
  assert.deepEqual(await task.close(), { tabClosed: true, windowClosed: true });
  assert.equal(f.manual.isClosed(), false);
});

test('a new unrelated tab prevents window closure without blocking cleanup of task-owned tabs', async () => {
  const f = fixture();
  const task = await openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options });
  const foreign = f.addForeignTab('key-1');
  assert.deepEqual(await task.close(), { tabClosed: true, windowClosed: false });
  await assert.rejects(task.context.close(), { code: 'BITBROWSER_RELEASE_UNCONFIRMED', message: /another tab appeared after startup/ });
  assert(task.page.isClosed());
  assert(!foreign.isClosed());
  assert.equal(f.apiCalls.filter(({ url }) => url.endsWith('/browser/close')).length, 0);
});

test('a lost close response is verified without sending a second close request', async () => {
  const f = fixture({ lostCloseReply: true });
  const task = await openBitBrowserTask(f.playwright, { profileId: 'key-1', ...f.options });
  assert.deepEqual(await task.close(), { tabClosed: true, windowClosed: true });
  assert.equal(f.apiCalls.filter(({ url }) => url.endsWith('/browser/close')).length, 1);
});

test('startup failure cleans an identified target or reconciles a specifically marked target', async () => {
  const beforeDiscovery = fixture({ reveal: false });
  await assert.rejects(openBitBrowserTask(beforeDiscovery.playwright, { profileId: 'known', ...beforeDiscovery.options, timeoutMs: 25 }),
    (error) => error.code === 'BITBROWSER_TAB_UNAVAILABLE' && error.bitBrowserTabCleanupConfirmed &&
      error.release.tabClosed && error.release.windowClosed);
  assert.equal(beforeDiscovery.targets.get('tab-1').state.closed, true);
  assert.equal(beforeDiscovery.manual.isClosed(), false);

  const unknown = fixture({ loseCreateReply: true });
  await assert.rejects(openBitBrowserTask(unknown.playwright, { profileId: 'unknown', ...unknown.options }),
    (error) => error.code === 'BITBROWSER_TAB_UNAVAILABLE' && error.bitBrowserTabCleanupConfirmed &&
      error.release.tabClosed && error.release.windowClosed);
  assert.deepEqual(unknown.cdpCalls.filter(({ method }) => method === 'Target.closeTarget').map(({ data }) => data.targetId), ['tab-1']);
  assert.equal(unknown.manual.isClosed(), false);
});

test('built-in CDP transport rejects a WebSocket redirect without touching the redirect destination', {
  skip: typeof globalThis.WebSocket !== 'function',
}, async () => {
  let redirected = false;
  const path = '/devtools/browser/test';
  const server = http.createServer();
  const other = http.createServer();
  other.on('upgrade', (_req, socket) => {
    redirected = true;
    socket.destroy();
  });
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  server.on('upgrade', (_req, socket) => {
    socket.end(`HTTP/1.1 302 Found\r\nLocation: ws://127.0.0.1:${other.address().port}${path}\r\nConnection: close\r\n\r\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const f = fixture({ ws: `ws://127.0.0.1:${server.address().port}${path}` });
    await assert.rejects(openBitBrowserTask(f.playwright, { profileId: 'key-1', fetchImpl: f.options.fetchImpl, timeoutMs: 1000 }),
      { code: 'BITBROWSER_CDP_FAILED' });
    assert.equal(redirected, false);
    assert.equal(f.connectCalls.length, 0);
  } finally {
    await Promise.all([server, other].map((item) => new Promise((resolve) => item.close(resolve))));
  }
});

test('expired BitBrowser lease is quarantined unless the external task tab has trusted cleanup proof', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-bit-custody-'));
  t.after(() => removeTestTree(root));
  let clock = Date.now();
  const live = new Set([40101, 40102]);
  let usageProbeCalls = 0;
  const store = new ProfileStore({
    filePath: path.join(root, 'profiles.json'), profilesRoot: path.join(root, 'profiles'), now: () => clock,
    processAlive: (pid) => live.has(pid), profileUsageProbe: async () => { usageProbeCalls++; return 'inactive'; }
  });
  await store.init();
  const unconfirmed = await store.create({ name: 'Unconfirmed Bit test', bitProfileId: 'test-40101' });
  const confirmed = await store.create({ name: 'Confirmed Bit test', bitProfileId: 'test-40102' });
  assert.equal(await store.getDefault(), null);
  const lease = async (profile, pid) => store.acquireLease(profile.id, {
    ownerId: `task:${pid}`, kind: 'task', taskId: `test-${pid}`, pid, nonce: `nonce-${pid}`, ttlMs: 2000
  });
  await lease(unconfirmed, 40101);
  const clean = await lease(confirmed, 40102);
  await store.confirmLeaseCleanup(confirmed.id, clean.lease);
  live.clear();
  clock += 5000;
  assert.deepEqual(await store.recoverExpiredLeases(), [confirmed.id]);
  assert.equal(usageProbeCalls, 0);
  assert.equal((await store.get(unconfirmed.id)).state, 'error');
  assert.ok((await store.get(unconfirmed.id)).lease);
  assert.equal((await store.get(confirmed.id)).state, 'idle');
  assert.equal((await store.get(confirmed.id)).lease, null);
});

test('forced Worker termination does not falsely confirm an external BitBrowser tab was closed', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-bit-worker-'));
  const worker = Object.assign(new EventEmitter(), { pid: 41200, connected: true });
  let workerAlive = true;
  let terminated = false;
  let usageProbeCalls = 0;
  let started;
  worker.send = (message, _handle, _options, callback) => {
    if (message.type === 'start') started = message.config;
    callback?.(null);
  };
  const processAlive = (pid) => pid === worker.pid && workerAlive;
  const usage = async () => { usageProbeCalls++; return 'inactive'; };
  const store = new ProfileStore({
    filePath: path.join(root, 'profiles.json'), profilesRoot: path.join(root, 'profiles'), processAlive, profileUsageProbe: usage
  });
  await store.init();
  const profile = await store.create({ name: 'Custody test', bitProfileId: 'test-ext-worker' });
  const service = createTaskService({
    stateDir: path.join(root, 'tasks'), profileStore: store, profileUsageProbe: usage,
    processAlive, workerFactory: () => worker, stopWaitMs: 20, terminationWaitMs: 20,
    terminateTree: async (pid) => {
      assert.equal(pid, worker.pid);
      terminated = true;
      workerAlive = false;
      worker.connected = false;
      worker.exitCode = null;
      worker.signalCode = 'SIGTERM';
      worker.emit('exit', null, 'SIGTERM');
      return true;
    }
  });
  t.after(async () => { try { await service.close(); } finally { await removeTestTree(root); } });
  const task = await service.createOperation({ profileId: profile.id });
  for (let attempt = 0; !started && attempt < 100; attempt++) await delay(10);
  assert.equal(started?.profile.bitProfileId, 'test-ext-worker');
  assert.ok(started?.bitBrowser);
  await assert.rejects(service.createOperation({ profileId: profile.id }), { code: 'BIT_PROFILE_BUSY' });
  const stopped = await service.stop(task.id);
  assert.equal(terminated, true);
  assert.equal(usageProbeCalls, 0);
  assert.equal(stopped.error.code, 'TASK_CLEANUP_UNCONFIRMED');
  const guarded = await store.get(profile.id);
  assert.equal(guarded.state, 'error');
  assert.equal(guarded.lease?.cleanupConfirmedAt, undefined);
  assert.equal(guarded.lease?.taskId, task.id);
});
