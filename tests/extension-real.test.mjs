import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { startManager } from '../src/manager.mjs';
import { closeProfileBrowserSession } from '../src/runtime/profile-worker.mjs';
import { createTaskService } from '../src/runtime/task-service.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SESSION_FIXTURE_HOST = '127.0.0.1';

async function api(manager, pathname, { method = 'GET', body } = {}) {
  const response = await fetch(new URL(pathname, manager.baseUrl), {
    method,
    headers: {
      Authorization: `Bearer ${manager.token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const payload = await response.json().catch(() => ({}));
  assert.equal(response.ok, true, JSON.stringify(payload));
  return payload;
}

async function poll(check, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`condition was not reached; last=${JSON.stringify(last)}`);
}

async function startSessionFixture() {
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    response.end('<!doctype html><meta charset="utf-8"><title>Session fixture</title>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, SESSION_FIXTURE_HOST, resolve);
  });
  const address = server.address();
  return {
    server,
    origin: `http://${SESSION_FIXTURE_HOST}:${address.port}`,
    alternateOrigin: `http://localhost:${address.port}`,
    async close() {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
}

test('the real MV3 panel keeps syncing after popup close, manages a Profile, and opens a scoped Dashboard', {
  skip: process.env.TASKMASTER_REAL_BROWSER !== '1',
  timeout: 180_000
}, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'taskmaster-extension-real-'));
  const fixture = await startSessionFixture();
  let manager;
  let browser;
  let destinationVerify;
  let importFailure = null;
  t.after(async () => {
    await closeProfileBrowserSession(destinationVerify, 2_000).catch(() => {});
    await browser?.close().catch(() => {});
    const profiles = manager
      ? await api(manager, '/v1/profiles').catch(() => ({ profiles: [] }))
      : { profiles: [] };
    for (const profile of profiles.profiles || []) {
      await api(manager, `/v1/profiles/${encodeURIComponent(profile.id)}/close`, { method: 'POST' }).catch(() => {});
      await api(manager, `/v1/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' }).catch(() => {});
    }
    await manager?.stop().catch(() => {});
    await fixture.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });
  manager = await startManager({
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(root, 'manager'),
    dashboardDir: path.join(ROOT, 'dashboard'),
    taskServiceFactory(taskOptions) {
      const service = createTaskService(taskOptions);
      const importSession = service.importSession.bind(service);
      return {
        ...service,
        async importSession(...args) {
          try {
            return await importSession(...args);
          } catch (error) {
            importFailure = { code: error?.code, message: error?.message, stack: error?.stack };
            throw error;
          }
        }
      };
    }
  });

  const extensionPath = path.join(root, 'extension-under-test');
  const extensionProfilePath = path.join(root, 'extension-profile');
  await cp(path.join(ROOT, 'extension'), extensionPath, { recursive: true });
  browser = await chromium.launchPersistentContext(extensionProfilePath, {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`
    ]
  });
  let [worker] = browser.serviceWorkers();
  if (!worker) worker = await browser.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  assert.match(extensionId, /^[a-p]{32}$/);
  const authorization = await api(manager, '/v1/pair/authorize', { method: 'POST', body: {} });
  let popup = await browser.newPage();
  const popupErrors = [];
  popup.on('pageerror', (error) => popupErrors.push(error.message));
  popup.on('console', (message) => {
    if (message.type() === 'error') popupErrors.push(message.text());
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.locator('#manager-origin').fill(manager.baseUrl);
  await popup.getByRole('button', { name: '保存', exact: true }).click();
  try {
    await poll(async () => (await popup.locator('#connection-label').textContent())?.includes('已发现'));
  } catch (error) {
    const diagnostics = await popup.evaluate(async (errors) => ({
      label: document.querySelector('#connection-label')?.textContent,
      message: document.querySelector('#status-message')?.textContent,
      stored: await chrome.storage.local.get(['managerOrigin']),
      errors
    }), popupErrors).catch((failure) => ({ inspectionError: failure.message, errors: popupErrors }));
    error.message += ` diagnostics=${JSON.stringify(diagnostics)}`;
    throw error;
  }
  await popup.locator('#pairing-code').fill(authorization.pairingCode);
  await popup.getByRole('button', { name: '配对', exact: true }).click();
  try {
    await poll(async () => (await popup.locator('#status-message').textContent()) === '配对成功');
  } catch (error) {
    error.message += ` pairing=${JSON.stringify({
      label: await popup.locator('#connection-label').textContent(),
      message: await popup.locator('#status-message').textContent(),
      errors: popupErrors
    })}`;
    throw error;
  }
  const trustedStorage = await popup.evaluate(() => chrome.storage.local.get([
    'extensionToken',
    'trustedManagerIdentity'
  ]));
  assert.equal(typeof trustedStorage.extensionToken, 'string');
  assert.equal(
    trustedStorage.trustedManagerIdentity.fingerprint,
    authorization.pairingCode.split('.')[2]
  );
  assert.equal(trustedStorage.trustedManagerIdentity.origin, manager.baseUrl);

  const profileName = '真实扩展验收 Profile';
  await popup.locator('#new-profile-name').fill(profileName);
  await popup.locator('#new-profile-mode').selectOption('adaptive');
  await popup.locator('#new-profile-headless').check();
  await popup.getByRole('button', { name: '创建', exact: true }).click();
  let row = popup.locator('.profile-row').filter({ hasText: profileName });
  await row.waitFor();
  let profile = await poll(async () => {
    const list = await api(manager, '/v1/profiles');
    return list.profiles.find((item) => item.name === profileName);
  });
  assert.equal(profile.defaultBehavior, 'adaptive');
  assert.equal(profile.headless, true);

  // Seed a different account into the destination Profile so the transfer
  // proves replacement rather than a merge into an empty profile.
  const internalProfile = await manager.profileStore.get(profile.id);
  const destinationSeed = await chromium.launchPersistentContext(internalProfile.userDataDir, {
    channel: 'chromium',
    headless: true
  });
  const destinationSeedPage = destinationSeed.pages()[0] || await destinationSeed.newPage();
  await destinationSeedPage.goto(`${fixture.origin}/destination-seed`);
  await destinationSeedPage.evaluate(() => {
    document.cookie = 'old_account=old-cookie-value; Path=/; Max-Age=3600; SameSite=Lax';
    document.cookie = 'old_path=old-path-value; Path=/private; Max-Age=3600; SameSite=Lax';
    localStorage.setItem('old-account', 'old-storage-value');
    localStorage.setItem('stale-account', 'stale-storage-value');
  });
  await destinationSeed.close();

  // This is an ordinary HTTP tab in the extension browser. The real popup
  // uses chrome.cookies, chrome.scripting, identity verification, and Manager
  // session import through the user-clicked control-plane action.
  const sourceSite = await browser.newPage();
  await sourceSite.goto(`${fixture.origin}/private/source-account`);
  await sourceSite.evaluate(async () => {
    document.cookie = 'new_account=new-cookie-value; Path=/; SameSite=Lax';
    document.cookie = 'new_path=new-path-cookie-value; Path=/private; SameSite=Lax';
    localStorage.clear();
    localStorage.setItem('new-account', 'new-storage-value');
    sessionStorage.clear();
    sessionStorage.setItem('source-tab', 'session-storage-value');
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('taskmaster-auth', 1);
      request.onerror = () => reject(request.error);
      request.onupgradeneeded = () => request.result.createObjectStore('sessions');
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction('sessions', 'readwrite');
        const value = {
          token: 'indexed-db-value',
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
    });
  });
  await sourceSite.bringToFront();
  await popup.reload({ waitUntil: 'domcontentloaded' });
  await poll(async () => (await popup.locator('#connection-label').textContent()) === '已连接');
  try {
    await poll(async () => (await popup.locator('#current-origin').textContent()) === fixture.origin);
  } catch (error) {
    error.message += ` activeSite=${JSON.stringify(await popup.evaluate(async () => ({
      text: document.querySelector('#current-origin')?.textContent,
      tabs: await chrome.tabs.query({ active: true, currentWindow: true })
    })))}`;
    throw error;
  }
  const sourceTab = await popup.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((item) => item.url === url);
    return { tabId: tab?.id, url: tab?.url };
  }, `${fixture.origin}/private/source-account`);
  assert.equal(Number.isInteger(sourceTab.tabId), true, JSON.stringify(sourceTab));
  const secondPopup = await browser.newPage();
  await secondPopup.goto(`chrome-extension://${extensionId}/popup.html`);
  await poll(async () => (await secondPopup.locator('#connection-label').textContent()) === '已连接');
  const concurrentMessage = {
    type: 'start-login-sync',
    profileId: 'missing-profile-for-reservation-test',
    site: sourceTab
  };
  const concurrentResponses = await Promise.all([
    popup.evaluate((message) => chrome.runtime.sendMessage(message), concurrentMessage),
    secondPopup.evaluate((message) => chrome.runtime.sendMessage(message), concurrentMessage)
  ]);
  const acceptedResponses = concurrentResponses.filter((response) => response?.accepted === true);
  const busyResponses = concurrentResponses.filter((response) => response?.error?.code === 'LOGIN_SYNC_BUSY');
  assert.equal(acceptedResponses.length, 1, JSON.stringify(concurrentResponses));
  assert.equal(busyResponses.length, 1, JSON.stringify(concurrentResponses));
  const firstFailedJob = await poll(async () => popup.evaluate(async () => {
    const stored = await chrome.storage.session.get('loginSyncJob');
    return stored.loginSyncJob?.state === 'failed' ? stored.loginSyncJob : null;
  }));
  assert.equal(firstFailedJob.id, acceptedResponses[0].job.id);
  await popup.waitForTimeout(50);
  const retryAfterFailure = await popup.evaluate(
    (message) => chrome.runtime.sendMessage(message),
    concurrentMessage
  );
  assert.equal(retryAfterFailure.accepted, true, JSON.stringify(retryAfterFailure));
  assert.notEqual(retryAfterFailure.job.id, firstFailedJob.id);
  await poll(async () => popup.evaluate(async (jobId) => {
    const stored = await chrome.storage.session.get('loginSyncJob');
    return stored.loginSyncJob?.id === jobId && stored.loginSyncJob.state === 'failed';
  }, retryAfterFailure.job.id));
  await secondPopup.close();
  await sourceSite.bringToFront();
  await popup.reload({ waitUntil: 'domcontentloaded' });
  await poll(async () => (await popup.locator('#current-origin').textContent()) === fixture.origin);
  await popup.locator('#session-profile').selectOption(profile.id);
  await popup.getByRole('button', { name: '完整同步当前网站', exact: true }).click();
  await popup.close();
  popup = null;
  let loginSites;
  try {
    loginSites = await poll(async () => {
      const payload = await api(manager, `/v1/profiles/${encodeURIComponent(profile.id)}/login-sites`);
      return payload.loginSites?.length ? payload : null;
    }, 60_000);
  } catch (error) {
    error.message += ` transfer=${JSON.stringify({
      errors: popupErrors,
      importFailure
    })}`;
    throw error;
  }
  popup = await browser.newPage();
  popup.on('pageerror', (error) => popupErrors.push(error.message));
  popup.on('console', (message) => {
    if (message.type() === 'error') popupErrors.push(message.text());
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await poll(async () => (await popup.locator('#connection-label').textContent()) === '已连接');
  await poll(async () => (await popup.locator('#status-message').textContent())?.includes('登录数据已'));
  const extensionStorage = await popup.evaluate(async () => ({
    local: await chrome.storage.local.get(null),
    session: await chrome.storage.session.get(null)
  }));
  const persistedExtensionState = JSON.stringify(extensionStorage);
  for (const secret of [
    'new-cookie-value',
    'new-path-cookie-value',
    'new-storage-value',
    'session-storage-value',
    'indexed-db-value'
  ]) {
    assert.equal(persistedExtensionState.includes(secret), false, `extension storage leaked ${secret}`);
  }
  assert.equal(extensionStorage.session.loginSyncJob.state, 'succeeded');
  assert.equal(extensionStorage.session.loginSyncJob.origin, fixture.origin);
  assert.equal(
    extensionStorage.session.loginSyncJob.site.url,
    fixture.origin
  );
  assert.equal(extensionStorage.session.loginSyncJob.result.cookieCount, 2);
  row = popup.locator('.profile-row').filter({ hasText: profileName });
  await row.waitFor();
  const profileItem = popup.locator('.profile-item').filter({ hasText: profileName });
  await profileItem.locator('.login-sites summary').click();
  assert.match(await profileItem.locator('.login-sites').innerText(), /Cookie 与网页存储已捕获/);
  assert.equal(await profileItem.locator('.login-sites').evaluate((details) => details.open), true);
  await popup.locator('#refresh-profiles').click();
  const refreshedProfileItem = popup.locator('.profile-item').filter({ hasText: profileName });
  await poll(async () => (
    await refreshedProfileItem.locator('.login-sites').evaluate((details) => details.open)
  ));
  assert.match(await popup.locator('.notice').textContent(), /服务端仍可随时撤销登录/);

  // One persistent Profile may hold multiple independently refreshable site
  // families. A second real origin must not overwrite the first site's Vault.
  const secondSourceSite = await browser.newPage();
  await secondSourceSite.goto(`${fixture.alternateOrigin}/second-account`);
  await secondSourceSite.evaluate(() => {
    document.cookie = 'second_account=secondary-cookie-value; Path=/; SameSite=Lax';
    localStorage.setItem('second-account', 'secondary-storage-value');
  });
  await secondSourceSite.bringToFront();
  await popup.reload({ waitUntil: 'domcontentloaded' });
  await poll(async () => (await popup.locator('#current-origin').textContent()) === fixture.alternateOrigin);
  await popup.locator('#session-profile').selectOption(profile.id);
  await popup.getByRole('button', { name: '完整同步当前网站', exact: true }).click();
  await popup.close();
  popup = null;
  loginSites = await poll(async () => {
    const payload = await api(manager, `/v1/profiles/${encodeURIComponent(profile.id)}/login-sites`);
    return payload.loginSites?.length === 2 ? payload : null;
  }, 60_000);
  assert.deepEqual(
    loginSites.loginSites.map((site) => site.origin).sort(),
    [fixture.origin, fixture.alternateOrigin].sort()
  );
  popup = await browser.newPage();
  popup.on('pageerror', (error) => popupErrors.push(error.message));
  popup.on('console', (message) => {
    if (message.type() === 'error') popupErrors.push(message.text());
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await poll(async () => (await popup.locator('#connection-label').textContent()) === '已连接');
  const twoSiteProfile = popup.locator('.profile-item').filter({ hasText: profileName });
  assert.match(await twoSiteProfile.locator('.login-sites summary').textContent(), /登录态 2/u);
  await twoSiteProfile.locator('.login-sites summary').click();
  assert.match(await twoSiteProfile.locator('.login-sites').innerText(), /127\.0\.0\.1/u);
  assert.match(await twoSiteProfile.locator('.login-sites').innerText(), /localhost/u);
  const afterSecondSyncStorage = JSON.stringify(await popup.evaluate(async () => ({
    local: await chrome.storage.local.get(null),
    session: await chrome.storage.session.get(null)
  })));
  assert.equal(afterSecondSyncStorage.includes('secondary-cookie-value'), false);
  assert.equal(afterSecondSyncStorage.includes('secondary-storage-value'), false);
  await secondSourceSite.close();

  // Chrome's ordinary cookies query intentionally omits CHIPS. Prove the
  // extension's all-partitions query sees a partition whose top-level site is
  // unrelated to the cookie domain, while the cookie-domain scope still keeps
  // an outside site's partition out of the transfer.
  const chipsOrigin = 'https://www.chips.example.test';
  await browser.route(`${chipsOrigin}/**`, (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><meta charset="utf-8"><title>CHIPS source</title>'
  }));
  const chipsSourceSite = await browser.newPage();
  await chipsSourceSite.goto(`${chipsOrigin}/private/source-account`);
  const chipsSeed = await popup.evaluate(async ({ chipsOrigin: origin }) => {
    const expirationDate = Date.now() / 1000 + 86_400;
    const common = {
      url: `${origin}/private/source-account`,
      domain: '.example.test',
      path: '/private',
      secure: true,
      sameSite: 'no_restriction',
      expirationDate
    };
    const ordinary = await chrome.cookies.set({
      ...common,
      name: 'chips_ordinary',
      value: 'chips-ordinary-secret'
    });
    const unrelatedTopLevelPartition = await chrome.cookies.set({
      ...common,
      name: 'chips_unrelated_top_level',
      value: 'chips-partition-secret',
      partitionKey: {
        topLevelSite: 'https://unrelated.test',
        hasCrossSiteAncestor: true
      }
    });
    await chrome.cookies.set({
      url: 'https://www.outside.test/',
      domain: '.outside.test',
      path: '/',
      secure: true,
      sameSite: 'no_restriction',
      expirationDate,
      name: 'outside_partition',
      value: 'outside-partition-secret',
      partitionKey: {
        topLevelSite: 'https://example.test',
        hasCrossSiteAncestor: true
      }
    });
    return {
      ordinary,
      unrelatedTopLevelPartition,
      ordinaryQuery: await chrome.cookies.getAll({ domain: 'example.test' }),
      allPartitionsQuery: await chrome.cookies.getAll({
        domain: 'example.test',
        partitionKey: {}
      })
    };
  }, { chipsOrigin });
  assert.deepEqual(chipsSeed.ordinaryQuery.map((cookie) => cookie.name), ['chips_ordinary']);
  assert.deepEqual(
    chipsSeed.allPartitionsQuery.map((cookie) => cookie.name).sort(),
    ['chips_ordinary', 'chips_unrelated_top_level']
  );
  assert.equal(
    chipsSeed.unrelatedTopLevelPartition.partitionKey.topLevelSite,
    'https://unrelated.test'
  );
  await chipsSourceSite.bringToFront();
  await popup.reload({ waitUntil: 'domcontentloaded' });
  await poll(async () => (await popup.locator('#current-origin').textContent()) === chipsOrigin);
  await popup.locator('#session-profile').selectOption(profile.id);
  await popup.getByRole('button', { name: '完整同步当前网站', exact: true }).click();
  await popup.close();
  popup = null;
  loginSites = await poll(async () => {
    const payload = await api(manager, `/v1/profiles/${encodeURIComponent(profile.id)}/login-sites`);
    return payload.loginSites?.length === 3 ? payload : null;
  }, 60_000);
  let chipsLoginSite = loginSites.loginSites.find((site) => site.origin === chipsOrigin);
  assert.equal(chipsLoginSite.scopeDomain, 'example.test');
  assert.equal(chipsLoginSite.cookieCount, 2);
  popup = await browser.newPage();
  popup.on('pageerror', (error) => popupErrors.push(error.message));
  popup.on('console', (message) => {
    if (message.type() === 'error') popupErrors.push(message.text());
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await poll(async () => (await popup.locator('#connection-label').textContent()) === '已连接');
  const chipsJob = await poll(async () => popup.evaluate(async () => {
    const stored = await chrome.storage.session.get('loginSyncJob');
    return stored.loginSyncJob?.state === 'succeeded' ? stored.loginSyncJob : null;
  }));
  assert.equal(chipsJob.site.url, chipsOrigin);
  assert.equal(chipsJob.result.cookieCount, 2);

  destinationVerify = await chromium.launchPersistentContext(internalProfile.userDataDir, {
    channel: 'chromium',
    headless: true
  });
  const importedChips = (await destinationVerify.cookies()).filter((cookie) => (
    cookie.domain.replace(/^\./, '').endsWith('example.test') &&
    cookie.name.startsWith('chips_')
  ));
  assert.deepEqual(
    importedChips.map((cookie) => cookie.name).sort(),
    ['chips_ordinary', 'chips_unrelated_top_level']
  );
  const importedPartition = importedChips.find((cookie) => cookie.name === 'chips_unrelated_top_level');
  assert.equal(importedPartition.partitionKey, 'https://unrelated.test');
  assert.ok(
    Math.abs(importedPartition.expires - chipsSeed.unrelatedTopLevelPartition.expirationDate) < 2,
    JSON.stringify({ imported: importedPartition.expires, source: chipsSeed.unrelatedTopLevelPartition.expirationDate })
  );
  assert.equal((await destinationVerify.cookies()).some((cookie) => cookie.name === 'outside_partition'), false);
  assert.equal(await closeProfileBrowserSession(destinationVerify, 5_000), true);
  destinationVerify = null;

  // Refresh from the saved row after the broad domain cookies disappear. The
  // pending row must carry example.test all the way into the background job;
  // otherwise a root-page refresh would silently narrow to www.chips.example.test.
  await popup.evaluate(async ({ chipsOrigin: origin }) => {
    await chrome.cookies.remove({
      url: `${origin}/private/source-account`,
      name: 'chips_ordinary'
    });
    await chrome.cookies.remove({
      url: `${origin}/private/source-account`,
      name: 'chips_unrelated_top_level',
      partitionKey: {
        topLevelSite: 'https://unrelated.test',
        hasCrossSiteAncestor: true
      }
    });
    await chrome.cookies.set({
      url: `${origin}/`,
      name: 'chips_host_refresh',
      value: 'chips-host-refresh-secret',
      path: '/',
      secure: true,
      sameSite: 'no_restriction',
      expirationDate: Date.now() / 1000 + 86_400
    });
  }, { chipsOrigin });
  await poll(async () => {
    const list = await api(manager, '/v1/profiles');
    return list.profiles.find((item) => item.id === profile.id)?.state === 'idle';
  });
  const unrelatedSite = await browser.newPage();
  await unrelatedSite.goto('data:text/html,<title>Unrelated site</title>');
  await unrelatedSite.bringToFront();
  await popup.reload({ waitUntil: 'domcontentloaded' });
  await poll(async () => (await popup.locator('#connection-label').textContent()) === '已连接');
  const refreshItem = popup.locator('.profile-item').filter({ hasText: profileName });
  await refreshItem.locator('.login-sites summary').click();
  const openChipsButton = refreshItem.locator('.login-site').filter({ hasText: chipsLoginSite.host })
    .getByRole('button', { name: '打开', exact: true });
  assert.equal(await openChipsButton.isEnabled(), true, JSON.stringify({
    message: await popup.locator('#status-message').textContent(),
    panel: await refreshItem.innerText(),
    profiles: (await api(manager, '/v1/profiles')).profiles
  }));
  const openedSitePromise = browser.waitForEvent('page');
  await openChipsButton.click();
  const openedSite = await openedSitePromise;
  await openedSite.waitForLoadState('domcontentloaded');
  await openedSite.bringToFront();
  await popup.reload({ waitUntil: 'domcontentloaded' });
  await poll(async () => (await popup.locator('#current-origin').textContent()) === chipsOrigin);
  await poll(async () => (await popup.locator('#status-message').textContent())?.includes('已选中'));
  assert.equal(await popup.locator('#session-profile').inputValue(), profile.id);
  const pendingRefresh = await popup.evaluate(() => chrome.storage.session.get('pendingLoginRefresh'));
  assert.equal(pendingRefresh.pendingLoginRefresh.profileId, profile.id);
  assert.equal(pendingRefresh.pendingLoginRefresh.scopeDomain, 'example.test');
  await popup.getByRole('button', { name: '完整同步当前网站', exact: true }).click();
  const refreshJob = await popup.evaluate(() => chrome.storage.session.get('loginSyncJob'));
  assert.equal(refreshJob.loginSyncJob.expectedScopeDomain, 'example.test');
  await popup.close();
  popup = null;
  const completedRefreshJob = await poll(async () => worker.evaluate(async () => {
    const stored = await chrome.storage.session.get('loginSyncJob');
    return stored.loginSyncJob?.state === 'succeeded' ? stored.loginSyncJob : null;
  }), 60_000);
  assert.equal(completedRefreshJob.expectedScopeDomain, 'example.test');
  assert.equal(completedRefreshJob.result.cookieCount, 1);
  loginSites = await api(manager, `/v1/profiles/${encodeURIComponent(profile.id)}/login-sites`);
  const refreshedChipsSites = loginSites.loginSites.filter((site) => site.origin === chipsOrigin);
  assert.equal(refreshedChipsSites.length, 1);
  [chipsLoginSite] = refreshedChipsSites;
  assert.equal(chipsLoginSite.scopeDomain, 'example.test');
  assert.equal(chipsLoginSite.cookieCount, 1);
  await api(
    manager,
    `/v1/profiles/${encodeURIComponent(profile.id)}/login-sites/${encodeURIComponent(chipsLoginSite.id)}`,
    { method: 'DELETE' }
  );
  await unrelatedSite.close();
  await openedSite.close();
  await chipsSourceSite.close();
  loginSites = await poll(async () => {
    const payload = await api(manager, `/v1/profiles/${encodeURIComponent(profile.id)}/login-sites`);
    return payload.loginSites?.length === 2 ? payload : null;
  });
  popup = await browser.newPage();
  popup.on('pageerror', (error) => popupErrors.push(error.message));
  popup.on('console', (message) => {
    if (message.type() === 'error') popupErrors.push(message.text());
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await poll(async () => (await popup.locator('#connection-label').textContent()) === '已连接');
  row = popup.locator('.profile-row').filter({ hasText: profileName });
  profile = await manager.profileStore.get(profile.id);
  assert.equal(profile.state, 'idle');
  assert.equal(profile.lease, null);
  const primaryLoginSite = loginSites.loginSites.find((site) => site.origin === fixture.origin);
  assert.equal(primaryLoginSite.sessionStorageCount, 1);
  assert.equal(primaryLoginSite.indexedDbCount, 1);
  assert.equal(
    primaryLoginSite.coverage.includes('indexedDB'),
    true,
    JSON.stringify(primaryLoginSite)
  );

  destinationVerify = await chromium.launchPersistentContext(internalProfile.userDataDir, {
    channel: 'chromium',
    headless: true
  });
  const destinationVerifyPage = destinationVerify.pages()[0] || await destinationVerify.newPage();
  await destinationVerifyPage.goto(`${fixture.origin}/verify`);
  const destinationCookies = (await destinationVerify.cookies()).filter((cookie) => (
    cookie.domain === SESSION_FIXTURE_HOST
  ));
  const destinationStorage = await destinationVerifyPage.evaluate(() => Object.fromEntries(
    Array.from({ length: localStorage.length }, (_, index) => {
      const key = localStorage.key(index);
      return [key, localStorage.getItem(key)];
    })
  ));
  const destinationIndexedDb = await destinationVerifyPage.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('taskmaster-auth');
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('destination IndexedDB open blocked'));
    request.onupgradeneeded = () => reject(new Error('destination IndexedDB was not imported'));
    request.onsuccess = () => {
      const database = request.result;
      try {
        const transaction = database.transaction('sessions', 'readonly');
        const get = transaction.objectStore('sessions').get('current');
        get.onerror = () => reject(get.error);
        let output;
        get.onsuccess = () => {
          const value = get.result;
          output = {
            token: value.token,
            issuedAt: value.issuedAt.toISOString(),
            bytes: [...value.bytes],
            roles: [...value.roles],
            cyclePreserved: value.self === value
          };
        };
        transaction.onerror = () => reject(transaction.error);
        transaction.oncomplete = () => {
          database.close();
          resolve(output);
        };
      } catch (error) {
        database.close();
        reject(error);
      };
    };
  }));
  // Browser-session cookies intentionally remain session cookies. A raw
  // Chromium launch bypasses Task Master and therefore does not receive the
  // encrypted vault replay that every normal Profile/task launch performs.
  assert.deepEqual(destinationCookies, []);
  assert.deepEqual(destinationStorage, { 'new-account': 'new-storage-value' });
  assert.deepEqual(destinationIndexedDb, {
    token: 'indexed-db-value',
    issuedAt: '2030-01-02T03:04:05.000Z',
    bytes: [3, 1, 4],
    roles: ['reader', 'writer'],
    cyclePreserved: true
  });
  assert.equal(await closeProfileBrowserSession(destinationVerify, 5_000), true);
  destinationVerify = null;

  await row.locator('select').selectOption('human');
  profile = await poll(async () => {
    const list = await api(manager, '/v1/profiles');
    const current = list.profiles.find((item) => item.id === profile.id);
    return current?.defaultBehavior === 'human' ? current : null;
  });

  const openResponsePromise = popup.waitForResponse((response) => {
    const request = response.request();
    return request.method() === 'POST' &&
      new URL(response.url()).pathname === `/v1/profiles/${profile.id}/open`;
  }, { timeout: 75_000 });
  await row.getByRole('button', { name: '打开', exact: true }).click();
  const openResponse = await openResponsePromise;
  const openPayload = await openResponse.json().catch(() => ({}));
  assert.equal(openResponse.ok(), true, JSON.stringify(openPayload));
  await poll(async () => {
    const list = await api(manager, '/v1/profiles');
    return list.profiles.find((item) => item.id === profile.id)?.state === 'open';
  });
  await popup.locator('#refresh-profiles').click();
  assert.equal(
    await popup.locator('#session-profile option').filter({ hasText: profileName }).isDisabled(),
    true
  );
  row = popup.locator('.profile-row').filter({ hasText: profileName });
  const closeButton = row.getByRole('button', { name: '关闭', exact: true });
  try {
    await closeButton.waitFor({ state: 'visible', timeout: 20_000 });
  } catch (error) {
    error.message += ` profileOpen=${JSON.stringify({
      response: openPayload,
      profiles: (await api(manager, '/v1/profiles')).profiles,
      message: await popup.locator('#status-message').textContent(),
      panel: await popup.locator('#profile-list').innerText(),
      errors: popupErrors
    })}`;
    throw error;
  }
  await closeButton.click();
  await poll(async () => {
    const list = await api(manager, '/v1/profiles');
    return list.profiles.find((item) => item.id === profile.id)?.state === 'idle';
  }, 30_000);

  const dashboardPromise = browser.waitForEvent('page');
  await popup.getByRole('button', { name: /打开任务 Dashboard/ }).click();
  const dashboard = await dashboardPromise;
  await dashboard.waitForLoadState('domcontentloaded');
  await dashboard.bringToFront();
  await poll(async () => (await dashboard.locator('#connection-label').textContent()) === '本机 Manager 已连接');
  assert.equal(new URL(dashboard.url()).hash, '');
  assert.equal(await dashboard.locator('#profile-count').textContent(), '1');
  const dashboardCard = dashboard.locator('.profile-card').filter({ hasText: profileName });
  await dashboardCard.waitFor();
  dashboard.once('dialog', (dialog) => dialog.accept());
  await dashboardCard.getByRole('button', { name: '删除', exact: true }).click();
  await poll(async () => (await api(manager, '/v1/profiles')).profiles.length === 0);

  await browser.close();
  browser = null;
  assert.deepEqual((await api(manager, '/v1/profiles')).profiles, []);
});
