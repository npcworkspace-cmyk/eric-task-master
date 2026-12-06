function sessionError(code, message) {
  return Object.assign(new Error(message), { code });
}

function snapshot(site) {
  if (!site || !Number.isInteger(site.tabId) || !(site.url instanceof URL)) {
    throw sessionError('ACTIVE_SITE_REQUIRED', '请选择 Profile，并打开一个 HTTP 网站');
  }
  return { tabId: site.tabId, url: new URL(site.url.href) };
}

function assertUnchanged(expected, actual) {
  const current = snapshot(actual);
  if (current.tabId !== expected.tabId || current.url.origin !== expected.url.origin) {
    throw sessionError('ACTIVE_SITE_CHANGED', '当前标签页或网站已变化，请确认后重试');
  }
  return current;
}

export async function runSessionTransfer({
  profileId,
  extensionId,
  siteSnapshot,
  inspectActiveSite,
  verifyManagerIdentity,
  readCookies,
  readLocalStorage,
  sendSession
}) {
  if (!profileId) throw sessionError('PROFILE_REQUIRED', '请选择 Profile，并打开一个 HTTP 网站');
  const selected = snapshot(siteSnapshot || await inspectActiveSite());

  // No page credential is read until the endpoint has freshly proved the pin.
  await verifyManagerIdentity();
  let current = assertUnchanged(selected, await inspectActiveSite());

  let cookies = [];
  let storage = { localStorage: [], sessionStorage: [], indexedDB: [] };
  try {
    // Re-inspect before each read so a resumed job keeps path-sensitive Cookie
    // discovery without trusting a stale tab URL.
    const cookieResult = await readCookies(current);
    if (!cookieResult || !Array.isArray(cookieResult.cookies)) {
      throw sessionError('SESSION_READ_INVALID', '当前网站登录态读取失败');
    }
    cookies = cookieResult.cookies;
    current = assertUnchanged(selected, await inspectActiveSite());
    const storageResult = await readLocalStorage(current);
    if (!storageResult || !Array.isArray(storageResult.localStorage)) {
      throw sessionError('SESSION_READ_INVALID', '当前网站登录态读取失败');
    }
    storage = storageResult;
    assertUnchanged(selected, await inspectActiveSite());

    return await sendSession({
      profileId,
      bundle: {
        origin: selected.url.origin,
        scopeDomain: cookieResult.scopeDomain || selected.url.hostname,
        cookies,
        localStorage: storage.localStorage || [],
        sessionStorage: storage.sessionStorage || [],
        indexedDB: storage.indexedDB || [],
        coverage: storage.coverage || ['cookies', 'localStorage'],
        source: {
          extensionId,
          tabUrl: selected.url.origin
        }
      }
    });
  } finally {
    cookies.splice(0, cookies.length);
    storage.localStorage?.splice(0, storage.localStorage.length);
    storage.sessionStorage?.splice(0, storage.sessionStorage.length);
    storage.indexedDB?.splice(0, storage.indexedDB.length);
  }
}
