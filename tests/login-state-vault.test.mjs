import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LoginStateVault } from '../src/lib/login-state-vault.mjs';
import { restoreLoginStates } from '../src/runtime/login-state-runtime.mjs';

const PROFILE_ID = `profile_${'a'.repeat(32)}`;
const SECRET = 's'.repeat(64);

async function fixture(t, { now = Date.parse('2030-01-01T00:00:00.000Z') } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'taskmaster-login-vault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, PROFILE_ID);
  await mkdir(userDataDir);
  const profile = { id: PROFILE_ID, userDataDir };
  return { profile, userDataDir, vault: new LoginStateVault({ secret: SECRET, now: () => now }) };
}

async function writeLegacyV1Vault(profile, vault) {
  const key = createHash('sha256').update(SECRET, 'utf8').digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(profile.id, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(vault), 'utf8')),
    cipher.final()
  ]);
  await writeFile(path.join(profile.userDataDir, '.taskmaster-login-state.vault'), JSON.stringify({
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url')
  }));
}

test('login-state vault keeps one site row and independent exact-origin storage snapshots', async (t) => {
  const { profile, userDataDir, vault } = await fixture(t);
  const now = Date.parse('2030-01-01T00:00:00.000Z');

  const reddit = await vault.upsert(profile, {
    origin: 'https://www.reddit.com',
    scopeDomain: 'reddit.com',
    cookies: [
      { name: 'session', value: 'reddit-secret', domain: '.reddit.com', path: '/', session: true },
      { name: 'old', value: 'expired-secret', domain: '.reddit.com', path: '/', expirationDate: now / 1_000 - 1 }
    ],
    localStorage: [{ name: 'token', value: 'www-storage-secret' }],
    sessionStorage: [{ name: 'tab', value: 'www-tab-secret' }],
    indexedDB: [],
    coverage: ['cookies', 'localStorage', 'sessionStorage']
  });
  await vault.upsert(profile, {
    origin: 'https://www.quora.com',
    scopeDomain: 'quora.com',
    cookies: [{ name: 'session', value: 'quora-secret', domain: '.quora.com', path: '/', session: true }],
    localStorage: [],
    sessionStorage: [],
    indexedDB: [],
    coverage: ['cookies']
  });

  assert.equal(reddit.cookieState, 'partially_expired');
  assert.equal(reddit.sessionCookieCount, 1);
  assert.equal((await vault.list(profile)).length, 2);
  const encrypted = await readFile(path.join(userDataDir, '.taskmaster-login-state.vault'), 'utf8');
  assert.doesNotMatch(encrypted, /reddit-secret|quora-secret|www-storage-secret|www-tab-secret/);

  await vault.upsert(profile, {
    origin: 'https://old.reddit.com',
    scopeDomain: 'reddit.com',
    cookies: [{ name: 'session', value: 'refreshed-secret', domain: '.reddit.com', path: '/', session: true }],
    localStorage: [{ name: 'theme', value: 'old-storage-secret' }],
    sessionStorage: [{ name: 'route', value: 'old-tab-secret' }],
    indexedDB: [{ name: 'old-db', version: 1, stores: [] }],
    coverage: ['cookies', 'localStorage', 'sessionStorage', 'indexedDB']
  });

  const listed = await vault.list(profile);
  const redditMetadata = listed.find((site) => site.scopeDomain === 'reddit.com');
  assert.equal(listed.length, 2);
  assert.equal(redditMetadata.origin, 'https://old.reddit.com');
  assert.equal(redditMetadata.originCount, 2);
  assert.equal(redditMetadata.localStorageCount, 2);
  assert.equal(redditMetadata.sessionStorageCount, 2);
  assert.equal(redditMetadata.indexedDbCount, 1);
  assert.deepEqual(redditMetadata.coverage, ['cookies', 'localStorage', 'sessionStorage', 'indexedDB']);

  const restored = await vault.restore(profile);
  const restoredReddit = restored.find((site) => site.scopeDomain === 'reddit.com');
  assert.equal(restored.length, 2);
  assert.equal(restoredReddit.originSnapshots.length, 2);
  assert.equal(
    restoredReddit.originSnapshots.find((snapshot) => snapshot.origin === 'https://www.reddit.com')
      .localStorage[0].value,
    'www-storage-secret'
  );
  assert.equal(
    restoredReddit.originSnapshots.find((snapshot) => snapshot.origin === 'https://old.reddit.com')
      .indexedDB[0].name,
    'old-db'
  );
  assert.deepEqual(restoredReddit.sessionStorage, [
    { name: 'tab', value: 'www-tab-secret', origin: 'https://www.reddit.com' },
    { name: 'route', value: 'old-tab-secret', origin: 'https://old.reddit.com' }
  ]);
  assert.equal(restoredReddit.cookies[0].value, 'refreshed-secret');
  assert.equal(restored.find((site) => site.scopeDomain === 'quora.com').cookies[0].value, 'quora-secret');
});

test('concurrent same-site and different-site updates do not lose origin snapshots', async (t) => {
  const { profile, vault } = await fixture(t);
  const bundle = (origin, scopeDomain, marker) => ({
    origin,
    scopeDomain,
    cookies: [{ name: 'session', value: `${marker}-cookie`, domain: `.${scopeDomain}`, session: true }],
    localStorage: [{ name: 'marker', value: marker }],
    sessionStorage: [{ name: 'marker', value: marker }],
    indexedDB: [],
    coverage: ['cookies', 'localStorage', 'sessionStorage']
  });

  await Promise.all([
    vault.upsert(profile, bundle('https://www.reddit.com', 'reddit.com', 'www-first')),
    vault.upsert(profile, bundle('https://www.quora.com', 'quora.com', 'quora')),
    vault.upsert(profile, bundle('https://old.reddit.com', 'reddit.com', 'old')),
    vault.upsert(profile, bundle('https://news.ycombinator.com', 'news.ycombinator.com', 'hn')),
    vault.upsert(profile, bundle('https://www.reddit.com', 'reddit.com', 'www-last'))
  ]);

  const sites = await vault.restore(profile);
  assert.equal(sites.length, 3);
  const reddit = sites.find((site) => site.scopeDomain === 'reddit.com');
  assert.equal(reddit.cookies[0].value, 'www-last-cookie');
  assert.deepEqual(
    reddit.originSnapshots.map((snapshot) => snapshot.origin).sort(),
    ['https://old.reddit.com', 'https://www.reddit.com']
  );
  assert.equal(
    reddit.originSnapshots.find((snapshot) => snapshot.origin === 'https://www.reddit.com')
      .localStorage[0].value,
    'www-last'
  );
  assert.equal(
    reddit.originSnapshots.find((snapshot) => snapshot.origin === 'https://old.reddit.com')
      .localStorage[0].value,
    'old'
  );
  assert.equal(sites.find((site) => site.scopeDomain === 'quora.com').cookies[0].value, 'quora-cookie');
  assert.equal(sites.find((site) => site.scopeDomain === 'news.ycombinator.com').cookies[0].value, 'hn-cookie');
});

test('cookie metadata covers empty, expired, partial, expiring, session and current states', async (t) => {
  const now = Date.parse('2030-01-01T00:00:00.000Z');
  const { profile, vault } = await fixture(t, { now });
  const day = 24 * 60 * 60;
  const base = now / 1_000;
  const cases = [
    ['empty.example', [], 'empty'],
    ['expired.example', [{ name: 'a', value: '1', expirationDate: base - day }], 'expired'],
    ['partial.example', [
      { name: 'a', value: '1', expirationDate: base - day },
      { name: 'b', value: '2', expirationDate: base + 30 * day }
    ], 'partially_expired'],
    ['soon.example', [{ name: 'a', value: '1', expirationDate: base + day }], 'expiring_soon'],
    ['session.example', [{ name: 'a', value: '1', session: true, expirationDate: base - day }], 'session_only'],
    ['current.example', [
      { name: 'a', value: '1', expirationDate: base + 30 * day },
      { name: 'b', value: '2', session: true }
    ], 'current']
  ];
  for (const [host, cookies] of cases) {
    await vault.upsert(profile, {
      origin: `https://${host}`,
      scopeDomain: host,
      cookies,
      localStorage: [], sessionStorage: [], indexedDB: [], coverage: ['cookies']
    });
  }

  const sites = await vault.list(profile);
  for (const [host, , expected] of cases) {
    assert.equal(sites.find((site) => site.host === host).cookieState, expected, host);
  }
  const partial = sites.find((site) => site.host === 'partial.example');
  assert.equal(partial.expiredCookieCount, 1);
  assert.equal(partial.persistentCookieCount, 2);
  assert.equal(partial.earliestExpiryAt, new Date((base + 30 * day) * 1_000).toISOString());
  const current = sites.find((site) => site.host === 'current.example');
  assert.equal(current.sessionCookieCount, 1);
  assert.equal(current.persistentCookieCount, 1);
  assert.deepEqual(await vault.summary(profile), {
    siteCount: 6,
    expiredSiteCount: 1,
    attentionSiteCount: 3,
    lastUpdatedAt: '2030-01-01T00:00:00.000Z'
  });
});

test('legacy v1 single-origin records restore and migrate without losing their storage', async (t) => {
  const { profile, vault } = await fixture(t);
  const timestamp = '2029-12-01T00:00:00.000Z';
  await writeLegacyV1Vault(profile, {
    version: 1,
    sites: [{
      id: 'login_legacy',
      origin: 'https://www.reddit.com',
      scopeDomain: 'reddit.com',
      cookies: [{ name: 'session', value: 'legacy-cookie', domain: '.reddit.com', session: true }],
      localStorage: [{ name: 'legacy-local', value: '1' }],
      sessionStorage: [{ name: 'legacy-session', value: '2' }],
      indexedDB: [{ name: 'legacy-db', version: 1, stores: [] }],
      coverage: ['cookies', 'localStorage', 'sessionStorage', 'indexedDB'],
      capturedAt: timestamp,
      updatedAt: timestamp,
      verification: 'verified'
    }]
  });

  const legacy = (await vault.restore(profile))[0];
  assert.equal(legacy.originSnapshots.length, 1);
  assert.equal(legacy.originSnapshots[0].origin, 'https://www.reddit.com');
  assert.equal(legacy.originSnapshots[0].localStorage[0].name, 'legacy-local');
  assert.deepEqual(legacy.sessionStorage, [
    { name: 'legacy-session', value: '2', origin: 'https://www.reddit.com' }
  ]);

  await vault.upsert(profile, {
    origin: 'https://old.reddit.com',
    scopeDomain: 'reddit.com',
    cookies: [{ name: 'session', value: 'new-cookie', domain: '.reddit.com', session: true }],
    localStorage: [{ name: 'old-local', value: '3' }],
    sessionStorage: [], indexedDB: [], coverage: ['cookies', 'localStorage']
  });
  const migrated = (await vault.restore(profile))[0];
  assert.equal(migrated.originSnapshots.length, 2);
  assert.equal(
    migrated.originSnapshots.find((snapshot) => snapshot.origin === 'https://www.reddit.com')
      .indexedDB[0].name,
    'legacy-db'
  );
});

test('vault snapshots can atomically replace the full database after a failed import', async (t) => {
  const { profile, vault } = await fixture(t);
  const upsert = (origin, scopeDomain, value) => vault.upsert(profile, {
    origin,
    scopeDomain,
    cookies: [{ name: 'session', value, domain: `.${scopeDomain}`, session: true }],
    localStorage: [{ name: 'value', value }],
    sessionStorage: [], indexedDB: [], coverage: ['cookies', 'localStorage']
  });
  await upsert('https://www.reddit.com', 'reddit.com', 'before');
  await upsert('https://www.quora.com', 'quora.com', 'quora');
  const before = await vault.snapshot(profile);

  await Promise.all([
    upsert('https://old.reddit.com', 'reddit.com', 'after'),
    upsert('https://example.com', 'example.com', 'new-site')
  ]);
  assert.equal((await vault.list(profile)).length, 3);
  const replaced = await vault.replace(profile, before);
  assert.equal(replaced.length, 2);
  const restored = await vault.restore(profile);
  assert.equal(restored.length, 2);
  assert.equal(restored.find((site) => site.scopeDomain === 'reddit.com').cookies[0].value, 'before');
  assert.equal(restored.some((site) => site.scopeDomain === 'example.com'), false);
  await assert.rejects(() => vault.replace(profile, {}), /snapshot must be an array/);
});

test('encrypted import journal survives restart and settles committed or rolled-back state idempotently', async (t) => {
  const { profile, userDataDir, vault } = await fixture(t);
  const bundle = (value) => ({
    origin: 'https://www.reddit.com',
    scopeDomain: 'reddit.com',
    cookies: [{ name: 'session', value, domain: '.reddit.com', path: '/', session: true }],
    localStorage: [{ name: 'account', value }],
    sessionStorage: [{ name: 'tab', value }],
    indexedDB: [],
    coverage: ['cookies', 'localStorage', 'sessionStorage', 'indexedDB']
  });
  await vault.upsert(profile, bundle('old-secret'));

  const rollbackOwner = 'session-import:durable-rollback';
  const operationId = '123e4567-e89b-42d3-a456-426614174000';
  const requesterId = 'extension-fixture';
  const bundleFingerprint = 'a'.repeat(64);
  const prepared = await vault.prepareImport(profile, rollbackOwner, bundle('new-secret'), {
    operationId,
    requesterId,
    bundleFingerprint
  });
  assert.equal(prepared.cookieCount, 1);
  assert.doesNotMatch(JSON.stringify(prepared), /old-secret|new-secret/u);
  assert.equal((await vault.list(profile))[0].cookieCount, 1);
  await assert.rejects(() => vault.restore(profile), { code: 'LOGIN_STATE_IMPORT_PENDING' });
  const journal = await vault.inspectImportJournal(profile);
  assert.deepEqual(journal.pendingImport.publicSummary, {
    cookieCount: 1,
    localStorageCount: 1,
    sessionStorageCount: 1,
    indexedDbCount: 0
  });
  assert.equal(journal.pendingImport.operationId, operationId);
  const replay = await vault.readPreparedImport(profile, rollbackOwner);
  assert.equal(replay.cookies[0].value, 'new-secret');
  assert.equal(replay.sessionStorage[0].value, 'new-secret');
  const encrypted = await readFile(path.join(userDataDir, '.taskmaster-login-state.vault'), 'utf8');
  assert.doesNotMatch(
    encrypted,
    /old-secret|new-secret|durable-rollback|extension-fixture|123e4567/u
  );

  const reopenedForRollback = new LoginStateVault({ secret: SECRET });
  await assert.rejects(
    () => reopenedForRollback.settleImport(profile, 'session-import:wrong-owner', 'rolled_back'),
    { code: 'LOGIN_STATE_IMPORT_JOURNAL_MISMATCH' }
  );
  await reopenedForRollback.settleImport(profile, rollbackOwner, 'rolled_back');
  await reopenedForRollback.settleImport(profile, rollbackOwner, 'rolled_back');
  assert.equal((await reopenedForRollback.inspectImportJournal(profile)).lastImport.operationId, operationId);
  assert.equal((await reopenedForRollback.restore(profile))[0].cookies[0].value, 'old-secret');

  const commitOwner = 'session-import:durable-commit';
  await reopenedForRollback.prepareImport(profile, commitOwner, bundle('committed-secret'));
  const reopenedForCommit = new LoginStateVault({ secret: SECRET });
  await reopenedForCommit.settleImport(profile, commitOwner, 'committed');
  await reopenedForCommit.settleImport(profile, commitOwner, 'committed');
  assert.equal((await reopenedForCommit.restore(profile))[0].cookies[0].value, 'committed-secret');
});

test('login-state runtime restores every origin session store without imposing cookie expiry', async () => {
  const calls = { cookies: [], initScripts: [] };
  const context = {
    async addCookies(cookies) { calls.cookies.push(...cookies); },
    async addInitScript(callback, value) { calls.initScripts.push({ callback, value }); }
  };
  const result = await restoreLoginStates(context, [{
    id: 'login_test',
    origin: 'https://old.reddit.com',
    cookies: [{
      name: 'session', value: 'secret', domain: '.reddit.com', path: '/', session: true,
      httpOnly: true, secure: true, sameSite: 'lax'
    }],
    sessionStorage: [
      { origin: 'https://www.reddit.com', name: 'tab', value: 'www-state' },
      { origin: 'https://old.reddit.com', name: 'tab', value: 'old-state' }
    ]
  }]);

  assert.deepEqual(result.applied, ['login_test']);
  assert.equal(calls.cookies.length, 1);
  assert.equal('expires' in calls.cookies[0], false);
  assert.equal(calls.initScripts.length, 1);
  assert.deepEqual(calls.initScripts[0].value, {
    'https://www.reddit.com': [{ name: 'tab', value: 'www-state' }],
    'https://old.reddit.com': [{ name: 'tab', value: 'old-state' }]
  });
});
