import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { capturePageState } from '../extension/page-state.js';
import {
  readIndexedDB,
  replaceIndexedDB,
  runSessionImport
} from '../src/runtime/import-session-worker.mjs';
import { restoreLoginStates } from '../src/runtime/login-state-runtime.mjs';

async function fixture() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><meta charset="utf-8"><title>IndexedDB transfer</title>
      <body><script>
        document.body.dataset.cookie = document.cookie;
        document.body.dataset.tabState = sessionStorage.getItem('tab-state') || '';
      </script></body>`);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => (
      server.close((error) => error ? reject(error) : resolve())
    ))
  };
}

async function seed(page) {
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('auth-state', 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore('sessions');
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('sessions', 'readwrite');
      const value = {
        token: 'secret',
        issuedAt: new Date('2030-01-02T03:04:05.000Z'),
        bytes: new Uint8Array([3, 1, 4]),
        roles: new Set(['reader', 'writer'])
      };
      value.self = value;
      transaction.objectStore('sessions').put(value, 'current');
      transaction.onerror = () => reject(transaction.error);
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
    };
  }));
}

test('IndexedDB transfer preserves structured-clone types and cycles', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 60_000
}, async (t) => {
  const site = await fixture();
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close().catch(() => {});
    await site.close().catch(() => {});
  });
  const source = await browser.newContext();
  const sourcePage = await source.newPage();
  await sourcePage.goto(site.origin);
  await seed(sourcePage);
  const captured = await sourcePage.evaluate(capturePageState);
  assert.equal(captured.coverage.includes('indexedDB'), true);

  const destination = await browser.newContext();
  const destinationPage = await destination.newPage();
  await destinationPage.goto(site.origin);
  await replaceIndexedDB(destinationPage, captured.indexedDB);
  assert.deepEqual(await readIndexedDB(destinationPage), captured.indexedDB);
  const restored = await destinationPage.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('auth-state');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const get = database.transaction('sessions').objectStore('sessions').get('current');
      get.onerror = () => reject(get.error);
      get.onsuccess = () => {
        const value = get.result;
        resolve({
          issuedAt: value.issuedAt.toISOString(),
          bytes: [...value.bytes],
          roles: [...value.roles],
          cyclePreserved: value.self === value
        });
        database.close();
      };
    };
  }));
  assert.deepEqual(restored, {
    issuedAt: '2030-01-02T03:04:05.000Z',
    bytes: [3, 1, 4],
    roles: ['reader', 'writer'],
    cyclePreserved: true
  });
});

test('persistent session import verifies the captured IndexedDB state', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 60_000
}, async (t) => {
  const site = await fixture();
  const browser = await chromium.launch({ headless: true });
  const root = await mkdtemp(path.join(tmpdir(), 'taskmaster-indexeddb-import-'));
  t.after(async () => {
    await browser.close().catch(() => {});
    await site.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });
  const source = await browser.newContext();
  const sourcePage = await source.newPage();
  await sourcePage.goto(site.origin);
  await sourcePage.evaluate(() => {
    document.cookie = 'session=new; Path=/; SameSite=Lax';
    localStorage.setItem('account', 'new');
    sessionStorage.setItem('tab', 'new');
  });
  await seed(sourcePage);
  const captured = await sourcePage.evaluate(capturePageState);
  const sourceCookies = await source.cookies();
  const userDataDir = path.join(root, 'profile');
  const destination = await chromium.launchPersistentContext(userDataDir, { headless: true });
  const destinationPage = destination.pages()[0] || await destination.newPage();
  await destinationPage.goto(site.origin);
  await destinationPage.evaluate(() => {
    document.cookie = 'old=stale; Path=/; SameSite=Lax';
    localStorage.setItem('account', 'old');
  });
  await destinationPage.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('stale-account-only', 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore('sessions');
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('sessions', 'readwrite');
      transaction.objectStore('sessions').put({ token: 'old-account' }, 'current');
      transaction.onerror = () => reject(transaction.error);
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
    };
  }));
  await destination.close();

  const result = await runSessionImport({
    profile: { userDataDir },
    bundle: {
      origin: site.origin,
      scopeDomain: '127.0.0.1',
      cookies: sourceCookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        session: cookie.expires < 0,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: cookie.sameSite,
        ...(cookie.expires >= 0 ? { expirationDate: cookie.expires } : {})
      })),
      localStorage: captured.localStorage,
      sessionStorage: captured.sessionStorage,
      indexedDB: captured.indexedDB,
      coverage: captured.coverage,
      source: { extensionId: 'fixture', tabUrl: site.origin }
    }
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.indexedDbCount, 1);

  const verifiedContext = await chromium.launchPersistentContext(userDataDir, { headless: true });
  const verifiedPage = verifiedContext.pages()[0] || await verifiedContext.newPage();
  await verifiedPage.goto(site.origin);
  assert.deepEqual(await readIndexedDB(verifiedPage), captured.indexedDB);
  await verifiedContext.close();
});

test('a real task context replays session cookies and SessionStorage without an artificial expiry', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 30_000
}, async (t) => {
  const site = await fixture();
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close().catch(() => {});
    await site.close().catch(() => {});
  });
  const context = await browser.newContext();
  await restoreLoginStates(context, [{
    id: 'login_fixture',
    origin: site.origin,
    cookies: [{
      name: 'session',
      value: 'restored',
      domain: '127.0.0.1',
      path: '/',
      session: true,
      sameSite: 'lax'
    }],
    sessionStorage: [{ name: 'tab-state', value: 'restored' }]
  }]);
  const page = await context.newPage();
  await page.goto(site.origin);
  const cookie = (await context.cookies()).find((item) => item.name === 'session');
  assert.equal(cookie.value, 'restored');
  assert.equal(cookie.expires, -1);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tab-state')), 'restored');
});

test('vault replay never overwrites a rotated cookie already persisted in a real Profile', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 30_000
}, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'taskmaster-rotated-cookie-'));
  const userDataDir = path.join(root, 'profile');
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));

  const first = await chromium.launchPersistentContext(userDataDir, { headless: true });
  await first.addCookies([{
    name: 'reddit_session',
    value: 'rotated-current',
    domain: '.example.test',
    path: '/',
    expires: 1_800_000_000,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax'
  }]);
  await first.close();

  const reopened = await chromium.launchPersistentContext(userDataDir, { headless: true });
  t.after(() => reopened.close().catch(() => {}));
  assert.equal((await reopened.cookies())[0].value, 'rotated-current');
  await restoreLoginStates(reopened, [{
    id: 'login_rotated_cookie',
    origin: 'https://www.example.test',
    scopeDomain: 'example.test',
    updatedAt: '2026-08-25T00:00:00.000Z',
    cookies: [{
      name: 'reddit_session',
      value: 'stale-vault',
      domain: '.example.test',
      path: '/',
      expirationDate: 1_800_000_000,
      session: false,
      httpOnly: true,
      secure: true,
      sameSite: 'lax'
    }]
  }]);
  assert.equal((await reopened.cookies())[0].value, 'rotated-current');
});

test('an already loaded page receives restored cookies and exact SessionStorage without a manual refresh', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 30_000
}, async (t) => {
  const site = await fixture();
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close().catch(() => {});
    await site.close().catch(() => {});
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(site.origin);
  await page.evaluate(() => {
    document.cookie = 'unrelated=stale; Path=/; SameSite=Lax';
    sessionStorage.setItem('tab-state', 'stale');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  assert.match(await page.locator('body').getAttribute('data-cookie'), /unrelated=stale/u);
  assert.equal(await page.locator('body').getAttribute('data-tab-state'), 'stale');

  const result = await restoreLoginStates(context, [{
    id: 'login_fixture_existing_page',
    origin: site.origin,
    scopeDomain: '127.0.0.1',
    cookies: [{
      name: 'session',
      value: 'restored',
      domain: '127.0.0.1',
      path: '/',
      hostOnly: true,
      session: true,
      sameSite: 'lax'
    }],
    originSnapshots: [{
      origin: site.origin,
      sessionStorage: [{ name: 'tab-state', value: 'restored' }]
    }]
  }]);

  assert.equal(result.refreshedPageCount, 1);
  assert.match(await page.locator('body').getAttribute('data-cookie'), /session=restored/u);
  assert.equal(await page.locator('body').getAttribute('data-tab-state'), 'restored');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tab-state')), 'restored');

  const futurePage = await context.newPage();
  await futurePage.goto(site.origin);
  assert.equal(await futurePage.evaluate(() => sessionStorage.getItem('tab-state')), 'restored');
});

test('host-only cookies stay on their original sibling hosts during real Playwright replay', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 30_000
}, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));
  const context = await browser.newContext();

  await restoreLoginStates(context, [{
    id: 'login_fixture_siblings',
    origin: 'https://www.example.test',
    scopeDomain: 'example.test',
    cookies: [
      {
        name: 'www_session',
        value: 'www-only',
        domain: 'www.example.test',
        path: '/',
        hostOnly: true,
        session: true,
        secure: true,
        sameSite: 'lax'
      },
      {
        name: 'old_session',
        value: 'old-only',
        domain: 'old.example.test',
        path: '/',
        hostOnly: true,
        session: true,
        secure: true,
        sameSite: 'lax'
      }
    ]
  }]);

  const wwwCookies = await context.cookies('https://www.example.test/');
  const oldCookies = await context.cookies('https://old.example.test/');
  assert.deepEqual(wwwCookies.map((cookie) => [cookie.name, cookie.value]), [['www_session', 'www-only']]);
  assert.deepEqual(oldCookies.map((cookie) => [cookie.name, cookie.value]), [['old_session', 'old-only']]);
});

test('a CHIPS cookie preserves a false cross-site-ancestor bit through real session import', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 30_000
}, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'taskmaster-partitioned-import-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const profileDir = path.join(root, 'profile');

  const result = await runSessionImport({
    profile: { userDataDir: profileDir },
    bundle: {
      origin: 'https://www.example.test',
      scopeDomain: 'example.test',
      cookies: [{
        name: 'partitioned_session',
        value: 'partitioned-value',
        domain: '.example.test',
        path: '/',
        session: false,
        expirationDate: 1_800_000_000,
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        partitionKey: { topLevelSite: 'https://unrelated.test', hasCrossSiteAncestor: false }
      }],
      localStorage: [],
      sessionStorage: [],
      indexedDB: [],
      coverage: ['cookies', 'localStorage', 'sessionStorage', 'indexedDB'],
      source: { extensionId: 'fixture', tabUrl: 'https://www.example.test' }
    }
  });

  assert.equal(result.cookieCount, 1);
  assert.equal(result.verification, 'storage_replaced_not_login_verified');

  const context = await chromium.launchPersistentContext(profileDir, { headless: true });
  t.after(() => context.close().catch(() => {}));
  const [cookie] = (await context.cookies()).filter((item) => item.name === 'partitioned_session');
  assert.equal(cookie?.partitionKey, 'https://unrelated.test');
  assert.equal(cookie?._crHasCrossSiteAncestor, false);
});
