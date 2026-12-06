import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SessionImportOperationStore,
  SessionImportOperationStoreError
} from '../src/lib/session-import-operation-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'taskmaster-session-import-operations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'state', 'session-import-operations.json');
  let now = Date.parse('2030-01-01T00:00:00.000Z');
  const store = new SessionImportOperationStore({
    filePath,
    now: () => {
      const value = now;
      now += 1_000;
      return value;
    }
  });
  return { filePath, root, store };
}

function operation(overrides = {}) {
  return {
    operationId: 'session_import_01',
    profileId: 'profile_01',
    requesterId: 'agent:workbuddy',
    bundleFingerprint: 'hmac_sha256_bundle_01',
    state: 'queued',
    stage: 'accepted',
    ...overrides
  };
}

test('public reads strip internal authorization metadata while disk keeps only safe fields', async (t) => {
  const { filePath, store } = await fixture(t);
  const created = await store.upsert(operation({
    counts: {
      cookieCount: 2,
      localStorageCount: 1,
      sessionStorageCount: 1,
      indexedDbCount: 0
    },
    verification: 'unverified',
    loginSite: {
      id: 'login_site_01',
      origin: 'https://www.reddit.com',
      scopeDomain: 'reddit.com',
      cookieState: 'session_only',
      cookieCount: 2,
      coverage: ['cookies', 'localStorage'],
      updatedAt: '2030-01-01T00:00:00.000Z',
      verification: 'unverified'
    },
    error: { code: 'SESSION_IMPORT_PENDING', retryable: true }
  }));

  for (const value of [created, await store.get(created.operationId), ...(await store.list())]) {
    assert.equal('requesterId' in value, false);
    assert.equal('bundleFingerprint' in value, false);
    assert.equal('internalRequesterId' in value, false);
    assert.equal('internalBundleFingerprint' in value, false);
  }
  const source = await readFile(filePath, 'utf8');
  assert.match(source, /"internalRequesterId": "agent:workbuddy"/u);
  assert.match(source, /"internalBundleFingerprint": "hmac_sha256_bundle_01"/u);
  assert.doesNotMatch(source, /cookie-secret|storage-secret|userDataDir|outputPath/u);
  assert.deepEqual(created.error, { code: 'SESSION_IMPORT_PENDING', retryable: true });
});

test('authorization binds operation, Profile, requester and bundle without exposing internals', async (t) => {
  const { store } = await fixture(t);
  await store.upsert(operation());

  const authorized = await store.authorize(operation());
  assert.equal(authorized.found, true);
  assert.equal(authorized.authorized, true);
  assert.equal(authorized.sameBundle, true);
  assert.equal(authorized.record.operationId, 'session_import_01');
  assert.equal('internalRequesterId' in authorized.record, false);

  const authorizedWithoutBundle = await store.authorize({
    operationId: 'session_import_01',
    profileId: 'profile_01',
    requesterId: 'agent:workbuddy'
  });
  assert.equal(authorizedWithoutBundle.authorized, true);
  assert.equal(authorizedWithoutBundle.sameBundle, null);
  assert.equal(authorizedWithoutBundle.record.operationId, 'session_import_01');

  const wrongBundle = await store.authorize(operation({ bundleFingerprint: 'hmac_other' }));
  assert.equal(wrongBundle.authorized, true);
  assert.equal(wrongBundle.sameBundle, false);

  const wrongRequester = await store.authorize(operation({ requesterId: 'agent:other' }));
  assert.equal(wrongRequester.authorized, false);
  assert.equal(wrongRequester.sameBundle, false);
  assert.equal(wrongRequester.record, null);

  const wrongProfile = await store.authorize(operation({ profileId: 'profile_02' }));
  assert.equal(wrongProfile.authorized, false);
  assert.equal(wrongProfile.record, null);
});

test('upsert is durable across restart and immutable bindings fail closed', async (t) => {
  const { filePath, store } = await fixture(t);
  const created = await store.upsert(operation());
  const completed = await store.upsert(operation({
    state: 'succeeded',
    stage: 'committed',
    startedAt: '2030-01-01T00:00:01.000Z',
    completedAt: '2030-01-01T00:00:02.000Z',
    verification: 'storage_replaced_not_login_verified',
    error: null
  }));
  assert.equal(completed.createdAt, created.createdAt);
  assert.notEqual(completed.updatedAt, created.updatedAt);

  const restarted = new SessionImportOperationStore({ filePath });
  assert.deepEqual(await restarted.get('session_import_01'), completed);
  assert.equal((await restarted.authorize(operation())).sameBundle, true);

  await assert.rejects(
    () => restarted.upsert(operation({ requesterId: 'agent:other' })),
    { code: 'SESSION_IMPORT_OPERATION_ACCESS_DENIED', statusCode: 403 }
  );
  await assert.rejects(
    () => restarted.upsert(operation({ bundleFingerprint: 'hmac_other' })),
    { code: 'SESSION_IMPORT_OPERATION_CONFLICT', statusCode: 409 }
  );
  await assert.rejects(
    () => restarted.upsert(operation({ profileId: 'profile_02' })),
    { code: 'SESSION_IMPORT_OPERATION_CONFLICT', statusCode: 409 }
  );
});

test('concurrent same-Profile writes are serialized into one valid atomic file', async (t) => {
  const { filePath, root, store } = await fixture(t);
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.upsert(operation({
    operationId: `session_import_${String(index).padStart(2, '0')}`,
    bundleFingerprint: `hmac_bundle_${index}`
  }))));

  const listed = await store.list({ profileId: 'profile_01' });
  assert.equal(listed.length, 20);
  assert.equal(new Set(listed.map((record) => record.operationId)).size, 20);
  assert.equal(JSON.parse(await readFile(filePath, 'utf8')).operations.length, 20);
  assert.deepEqual((await readdir(path.dirname(filePath))).filter((name) => name.endsWith('.tmp')), []);
  assert.equal((await readdir(root)).includes('state'), true);
});

test('secret-shaped and path-bearing fields are rejected instead of persisted', async (t) => {
  const { filePath, store } = await fixture(t);
  for (const extra of [
    { cookies: [{ name: 'session', value: 'cookie-secret' }] },
    { localStorage: [{ name: 'token', value: 'storage-secret' }] },
    { path: 'C:\\Users\\eric\\browser-profile' },
    { userDataDir: '/private/profile' },
    { error: { code: 'SESSION_IMPORT_FAILED', message: 'secret from /private/profile' } }
  ]) {
    await assert.rejects(
      () => store.upsert({ ...operation(), ...extra }),
      SessionImportOperationStoreError
    );
  }
  await store.init();
  const source = await readFile(filePath, 'utf8');
  assert.doesNotMatch(source, /cookie-secret|storage-secret|browser-profile|private\/profile/u);
  assert.deepEqual(await store.list(), []);
});

test('malformed persisted records fail closed before any public read', async (t) => {
  const { filePath } = await fixture(t);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify({
    version: 1,
    operations: [{
      operationId: 'session_import_01',
      profileId: 'profile_01',
      internalRequesterId: 'agent:workbuddy',
      internalBundleFingerprint: 'hmac_bundle',
      state: 'queued',
      stage: 'accepted',
      createdAt: '2030-01-01T00:00:00.000Z',
      updatedAt: '2030-01-01T00:00:00.000Z',
      cookies: [{ name: 'session', value: 'must-not-load' }]
    }]
  })}\n`, { flag: 'wx', mode: 0o600 });
  const store = new SessionImportOperationStore({ filePath });
  await assert.rejects(() => store.list(), {
    code: 'INVALID_SESSION_IMPORT_OPERATION'
  });
});
