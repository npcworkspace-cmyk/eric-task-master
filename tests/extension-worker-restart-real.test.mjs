import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROFILE_ID = 'profile_restart_audit';

async function poll(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`condition was not reached; last=${JSON.stringify(last)}`);
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers
  });
  response.end(body);
}

async function startOperationManager(extensionVersion) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicDer = publicKey.export({ type: 'spki', format: 'der' });
  const rawPublicKey = publicDer.subarray(publicDer.length - 32);
  const identity = {
    algorithm: 'Ed25519',
    publicKey: base64url(rawPublicKey),
    fingerprint: base64url(createHash('sha256').update(rawPublicKey).digest())
  };
  const token = 'restart-test-extension-token-0000000000000000';
  const operations = new Map();
  const posts = new Map();
  const gets = new Map();
  const modes = [];
  const completeWhenCreated = new Set();
  let port;

  function result(profileId) {
    return {
      profileId,
      status: 'partial',
      cookieCount: 1,
      localStorageCount: 1,
      sessionStorageCount: 0,
      indexedDbCount: 0,
      verification: 'storage_replaced_not_login_verified',
      loginSite: {
        id: 'login_site_restart',
        origin: 'https://session-source.example.test',
        scopeDomain: 'session-source.example.test',
        cookieState: 'session_only',
        verification: 'unverified',
        coverage: ['cookies', 'localStorage'],
        updatedAt: new Date().toISOString()
      }
    };
  }

  function complete(operationId) {
    const operation = operations.get(operationId);
    if (!operation) {
      completeWhenCreated.add(operationId);
      return;
    }
    Object.assign(operation, {
      state: 'succeeded',
      stage: 'completed',
      completedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      result: result(operation.profileId)
    });
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    if (request.method === 'POST' && url.pathname === '/v1/identity/challenge') {
      const input = JSON.parse(await readBody(request));
      const challenge = {
        protocol: 'eric-task-master-identity-v1',
        service: 'eric-task-master',
        version: extensionVersion,
        apiVersion: 1,
        host: '127.0.0.1',
        port,
        nonce: input.nonce
      };
      const message = JSON.stringify([
        challenge.protocol,
        challenge.service,
        challenge.version,
        challenge.apiVersion,
        challenge.host,
        challenge.port,
        challenge.nonce
      ]);
      sendJson(response, 200, {
        identity,
        challenge,
        signature: base64url(sign(null, Buffer.from(message), privateKey))
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/status') {
      sendJson(response, 200, { status: 'ready', version: extensionVersion });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/profiles') {
      sendJson(response, 200, { profiles: [] });
      return;
    }
    const postMatch = /^\/v1\/profiles\/([^/]+)\/session$/.exec(url.pathname);
    if (request.method === 'POST' && postMatch) {
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const profileId = decodeURIComponent(postMatch[1]);
      const operationId = request.headers['idempotency-key'];
      assert.match(operationId, /^[0-9a-f-]{36}$/i);
      const bundle = JSON.parse(await readBody(request));
      posts.set(operationId, (posts.get(operationId) || 0) + 1);
      const now = new Date().toISOString();
      const operation = operations.get(operationId) || {
        operationId,
        profileId,
        state: 'running',
        stage: 'importing',
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        observedBundle: bundle
      };
      operations.set(operationId, operation);
      const mode = modes.shift() || 'accepted';
      if (mode === 'immediate' || completeWhenCreated.delete(operationId)) complete(operationId);
      if (mode === 'drop') {
        // Commit the operation but return an unusable/truncated acknowledgement.
        // Destroying the socket before headers lets Chromium itself replay a
        // POST; a complete invalid body isolates the extension's recovery path.
        const lostBody = '{"operation":';
        response.writeHead(202, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(lostBody)
        });
        response.end(lostBody);
        return;
      }
      const statusUrl = `/v1/profiles/${encodeURIComponent(profileId)}/session-operations/${encodeURIComponent(operationId)}`;
      sendJson(response, 202, { operation, statusUrl }, { Location: statusUrl });
      return;
    }
    const getMatch = /^\/v1\/profiles\/([^/]+)\/session-operations\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && getMatch) {
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const operationId = decodeURIComponent(getMatch[2]);
      gets.set(operationId, (gets.get(operationId) || 0) + 1);
      const operation = operations.get(operationId);
      if (!operation) {
        sendJson(response, 404, { error: { code: 'SESSION_IMPORT_OPERATION_NOT_FOUND' } });
        return;
      }
      sendJson(response, 200, { operation });
      return;
    }
    sendJson(response, 404, { error: { code: 'NOT_FOUND' } });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    token,
    trustedIdentity: { ...identity, origin, version: extensionVersion },
    operations,
    posts,
    gets,
    queueMode(mode) { modes.push(mode); },
    complete,
    async close() {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
}

async function forceStopAndWake({ context, extensionId, worker, nonce, beforeWake }) {
  const controller = await context.newPage();
  await controller.goto(`chrome-extension://${extensionId}/popup.html`);
  await worker.evaluate((value) => { globalThis.__taskmasterRestartNonce = value; }, nonce);
  const cdp = await context.newCDPSession(controller);
  const versions = [];
  cdp.on('ServiceWorker.workerVersionUpdated', (event) => versions.push(...event.versions));
  await cdp.send('ServiceWorker.enable');
  const running = await poll(() => [...versions].reverse().find((version) => (
    version.scriptURL === worker.url() && version.runningStatus === 'running'
  )));
  await cdp.send('ServiceWorker.stopWorker', { versionId: running.versionId });
  await poll(() => versions.find((version) => (
    version.versionId === running.versionId && version.runningStatus === 'stopped'
  )));
  await cdp.detach();
  await controller.close();
  await beforeWake?.();
  const wakePage = await context.newPage();
  await wakePage.goto(`chrome-extension://${extensionId}/popup.html`);
  await poll(async () => {
    try {
      return await worker.evaluate(() => true);
    } catch {
      return false;
    }
  });
  assert.equal(await worker.evaluate(() => globalThis.__taskmasterRestartNonce ?? null), null);
  return wakePage;
}

async function startSync(popup, site) {
  return popup.evaluate(({ profileId, selectedSite }) => chrome.runtime.sendMessage({
    type: 'start-login-sync',
    profileId,
    site: selectedSite
  }), { profileId: PROFILE_ID, selectedSite: site });
}

test('real MV3 restarts recover committed and response-lost operations by GET without a second POST', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 120_000
}, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'taskmaster-extension-worker-restart-'));
  const manifest = JSON.parse(await readFile(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const manager = await startOperationManager(manifest.version);
  let context;
  t.after(async () => {
    await context?.close().catch(() => {});
    await manager.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });
  const extensionPath = path.join(root, 'extension');
  await cp(path.join(ROOT, 'extension'), extensionPath, { recursive: true });
  context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`
    ]
  });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  assert.equal(typeof worker.close, 'undefined');
  await worker.evaluate(async (configuration) => chrome.storage.local.set({
    managerOrigin: configuration.origin,
    extensionToken: configuration.token,
    trustedManagerIdentity: configuration.trustedIdentity
  }), {
    origin: manager.origin,
    token: manager.token,
    trustedIdentity: manager.trustedIdentity
  });

  await context.route('https://session-source.example.test/**', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><meta charset="utf-8"><title>Session source</title>'
  }));
  const source = await context.newPage();
  await source.goto('https://session-source.example.test/private/login?oauth_code=never-store#token-fragment');
  await source.evaluate(() => {
    document.cookie = 'restart_cookie=restart-cookie-secret; Path=/; SameSite=Lax';
    localStorage.setItem('restart-token', 'restart-storage-secret');
  });
  const site = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://session-source.example.test/*' });
    return { tabId: tab.id, url: tab.url };
  });

  const firstPopup = await context.newPage();
  const secondPopup = await context.newPage();
  await Promise.all([
    firstPopup.goto(`chrome-extension://${extensionId}/popup.html`),
    secondPopup.goto(`chrome-extension://${extensionId}/popup.html`)
  ]);
  manager.queueMode('immediate');
  const [firstStart, secondStart] = await Promise.all([
    startSync(firstPopup, site),
    startSync(secondPopup, site)
  ]);
  const starts = [firstStart, secondStart];
  assert.equal(starts.filter((response) => response.accepted).length, 1);
  assert.equal(starts.filter((response) => response.error?.code === 'LOGIN_SYNC_BUSY').length, 1);
  await poll(async () => worker.evaluate(async () => (
    (await chrome.storage.session.get('loginSyncJob')).loginSyncJob?.state === 'succeeded'
  )));
  await Promise.all([firstPopup.close(), secondPopup.close()]);

  for (const mode of ['accepted', 'drop']) {
    manager.queueMode(mode);
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    const started = await startSync(popup, site);
    assert.equal(started.accepted, true, JSON.stringify(started));
    const jobId = started.job.id;
    await poll(async () => worker.evaluate(async (id) => {
      const job = (await chrome.storage.session.get('loginSyncJob')).loginSyncJob;
      return job?.id === id && job.stage === 'polling_manager';
    }, jobId));
    const preStopJob = await worker.evaluate(async () => (
      await chrome.storage.session.get('loginSyncJob')
    ).loginSyncJob);
    assert.equal(manager.posts.get(jobId), 1, JSON.stringify({
      job: preStopJob,
      posts: [...manager.posts.entries()],
      gets: [...manager.gets.entries()]
    }));
    const getsBeforeStop = manager.gets.get(jobId) || 0;
    const wakePage = await forceStopAndWake({
      context,
      extensionId,
      worker,
      nonce: `${mode}:${jobId}`,
      beforeWake: async () => manager.complete(jobId)
    });
    const completed = await poll(async () => worker.evaluate(async (id) => {
      const local = (await chrome.storage.local.get('loginSyncJob')).loginSyncJob;
      const session = (await chrome.storage.session.get('loginSyncJob')).loginSyncJob;
      return local?.id === id && local?.state === 'succeeded' ? { local, session } : null;
    }, jobId));
    assert.equal(manager.posts.get(jobId), 1, `${mode} repeated POST`);
    assert.ok((manager.gets.get(jobId) || 0) > getsBeforeStop, `${mode} did not recover with GET`);
    assert.deepEqual(completed.local, completed.session);
    assert.equal(completed.local.site.url, 'https://session-source.example.test');
    const persisted = JSON.stringify(completed);
    for (const secret of [
      '/private/login', 'oauth_code', 'never-store', 'token-fragment',
      'restart-cookie-secret', 'restart-storage-secret'
    ]) {
      assert.equal(persisted.includes(secret), false, `extension storage leaked ${secret}`);
    }
    await Promise.all([popup.close(), wakePage.close()]);
  }
});
