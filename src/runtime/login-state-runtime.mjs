function sameSite(value) {
  const normalized = String(value || '').toLowerCase();
  if (normalized === 'strict') return 'Strict';
  if (normalized === 'lax') return 'Lax';
  if (normalized === 'none' || normalized === 'no_restriction') return 'None';
  return undefined;
}

function partitionKey(cookie) {
  return typeof cookie?.partitionKey === 'string'
    ? cookie.partitionKey
    : cookie?.partitionKey?.topLevelSite;
}

function partitionHasCrossSiteAncestor(cookie) {
  if (typeof cookie?.partitionKey?.hasCrossSiteAncestor === 'boolean') {
    return cookie.partitionKey.hasCrossSiteAncestor;
  }
  if (typeof cookie?._crHasCrossSiteAncestor === 'boolean') {
    return cookie._crHasCrossSiteAncestor;
  }
  return partitionKey(cookie) ? true : null;
}

function expiration(cookie) {
  const value = cookie?.expirationDate ?? cookie?.expires;
  return Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}

function cookieHost(cookie, origin) {
  const domain = String(cookie?.domain || '').replace(/^\./, '').toLowerCase();
  return domain || origin.hostname;
}

function hostOnlyScope(cookie, origin) {
  const host = cookieHost(cookie, origin);
  const protocol = cookie.secure || origin.protocol === 'https:' ? 'https:' : 'http:';
  const path = cookie.path || '/';
  // Playwright models a host-only Cookie through `url`. Supplying `domain`
  // would turn it into a domain Cookie and make it visible to subdomains.
  // URL-derived paths are exact when they end in `/`. For the uncommon
  // non-directory path, preserve the original host and path instead of
  // silently moving the Cookie to the currently selected sibling host.
  return path.endsWith('/')
    ? { url: `${protocol}//${host}${path}` }
    : { domain: host, path };
}

export function toPlaywrightCookie(cookie, origin) {
  const path = cookie.path || '/';
  const normalized = {
    name: cookie.name,
    value: cookie.value,
    ...(cookie.hostOnly
      ? hostOnlyScope(cookie, origin)
      : { domain: cookie.domain || origin.hostname, path }),
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    ...(sameSite(cookie.sameSite) ? { sameSite: sameSite(cookie.sameSite) } : {})
  };
  const expires = expiration(cookie);
  if (!cookie.session && expires !== null) {
    normalized.expires = expires;
  }
  const key = partitionKey(cookie);
  if (key) {
    normalized.partitionKey = key;
    const hasCrossSiteAncestor = partitionHasCrossSiteAncestor(cookie);
    if (typeof hasCrossSiteAncestor === 'boolean') {
      // Playwright's Chromium transport retains this internal field and uses
      // it when materializing the full CDP CookiePartitionKey object.
      normalized._crHasCrossSiteAncestor = hasCrossSiteAncestor;
    }
  }
  return normalized;
}

function cookieIdentity(cookie, origin) {
  let cookieUrl = null;
  try {
    cookieUrl = cookie?.url ? new URL(cookie.url) : null;
  } catch {
    cookieUrl = null;
  }
  const domain = String(cookie?.domain || cookieUrl?.hostname || origin?.hostname || '').toLowerCase();
  const path = String(cookie?.path || cookieUrl?.pathname || '/');
  const key = partitionKey(cookie) || '';
  const hasCrossSiteAncestor = key ? partitionHasCrossSiteAncestor(cookie) : null;
  return JSON.stringify([
    cookie?.name,
    domain,
    path,
    key,
    hasCrossSiteAncestor === null ? '' : hasCrossSiteAncestor
  ]);
}

function pageSiteRecord(pageUrl, records) {
  let current;
  try {
    current = new URL(pageUrl);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(current.protocol)) return null;
  return records.find((site) => {
    try {
      const source = new URL(site.origin);
      const scope = String(site.scopeDomain || source.hostname).replace(/^\./, '').toLowerCase();
      const host = current.hostname.toLowerCase();
      return current.protocol === source.protocol && (host === scope || host.endsWith(`.${scope}`));
    } catch {
      return false;
    }
  }) || null;
}

export async function restoreLoginStates(
  context,
  sites,
  { now = () => Date.now(), pageReloadTimeoutMs = 30_000 } = {}
) {
  const records = Array.isArray(sites)
    ? [...sites].sort((left, right) => (
        (Date.parse(left?.updatedAt || '') || 0) - (Date.parse(right?.updatedAt || '') || 0)
      ))
    : [];
  const cookieMap = new Map();
  const sessionStorageMaps = new Map();
  const applied = [];
  const nowSeconds = now() / 1_000;
  const existingCookies = typeof context.cookies === 'function' ? await context.cookies() : [];
  const existingCookieIdentities = new Set(existingCookies.map((cookie) => (
    cookieIdentity(cookie, null)
  )));
  for (const site of records) {
    let origin;
    try {
      origin = new URL(site.origin);
    } catch {
      continue;
    }
    for (const cookie of Array.isArray(site.cookies) ? site.cookies : []) {
      const expires = expiration(cookie);
      if (!cookie.session && expires !== null && expires <= nowSeconds) continue;
      // Persistent cookies should already be present in the user-data directory,
      // and may have rotated since the original import. Reapply only missing
      // identities so an encrypted fallback never overwrites fresher state.
      const normalized = toPlaywrightCookie(cookie, origin);
      const identity = cookieIdentity(normalized, origin);
      if (existingCookieIdentities.has(identity)) continue;
      cookieMap.set(identity, normalized);
    }
    const snapshots = Array.isArray(site.originSnapshots) && site.originSnapshots.length
      ? site.originSnapshots
      : [{ origin: origin.origin, sessionStorage: site.sessionStorage }];
    for (const snapshot of snapshots) {
      const entries = Array.isArray(snapshot?.sessionStorage) ? snapshot.sessionStorage : [];
      let snapshotOrigin;
      try {
        snapshotOrigin = new URL(snapshot?.origin || origin.origin);
      } catch {
        continue;
      }
      if (!['http:', 'https:'].includes(snapshotOrigin.protocol)) continue;
      const entriesByName = sessionStorageMaps.get(snapshotOrigin.origin) || new Map();
      sessionStorageMaps.set(snapshotOrigin.origin, entriesByName);
      for (const entry of entries) {
        let storageOrigin;
        try {
          storageOrigin = new URL(entry?.origin || snapshotOrigin.origin);
        } catch {
          continue;
        }
        if (!['http:', 'https:'].includes(storageOrigin.protocol)) continue;
        if (typeof entry?.name !== 'string' || typeof entry?.value !== 'string') continue;
        const storageEntries = sessionStorageMaps.get(storageOrigin.origin) || new Map();
        storageEntries.set(entry.name, { name: entry.name, value: entry.value });
        sessionStorageMaps.set(storageOrigin.origin, storageEntries);
      }
    }
    applied.push(site.id);
  }
  const cookies = [...cookieMap.values()];
  if (cookies.length) await context.addCookies(cookies);
  const sessionStorageByOrigin = Object.fromEntries(
    [...sessionStorageMaps].map(([origin, entries]) => [origin, [...entries.values()]])
  );
  if (Object.keys(sessionStorageByOrigin).length) {
    await context.addInitScript((states) => {
      const entries = states[location.origin];
      if (!Array.isArray(entries) || sessionStorage.length > 0) return;
      for (const entry of entries) sessionStorage.setItem(entry.name, entry.value);
    }, sessionStorageByOrigin);
  }
  let refreshedPageCount = 0;
  const pages = typeof context.pages === 'function' ? context.pages() : [];
  for (const page of pages) {
    const pageUrl = typeof page?.url === 'function' ? page.url() : '';
    const matchingSite = pageSiteRecord(pageUrl, records);
    if (!matchingSite) continue;
    let pageOrigin;
    try {
      pageOrigin = new URL(pageUrl).origin;
    } catch {
      continue;
    }
    if (Object.hasOwn(sessionStorageByOrigin, pageOrigin) && typeof page.evaluate === 'function') {
      await page.evaluate((entries) => {
        sessionStorage.clear();
        for (const entry of entries) sessionStorage.setItem(entry.name, entry.value);
      }, sessionStorageByOrigin[pageOrigin]);
    }
    if (typeof page.reload === 'function') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: pageReloadTimeoutMs });
      refreshedPageCount += 1;
    }
  }
  return { applied, cookieCount: cookies.length, refreshedPageCount };
}
