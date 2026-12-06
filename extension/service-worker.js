import { fetchAndVerifyManagerIdentity, trustedManagerFetch } from './manager-identity.js';
import {
  SESSION_OPERATION_GET_REQUEST_TIMEOUT_MS,
  SESSION_OPERATION_POST_REQUEST_TIMEOUT_MS,
  SESSION_OPERATION_TOTAL_TIMEOUT_MS
} from './operation-timeouts.js';
import { capturePageState } from './page-state.js';
import { runSessionTransfer } from './session-transfer.js';

const DEFAULT_MANAGER_ORIGIN = 'http://127.0.0.1:19946';
const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const LOGIN_SYNC_JOB_KEY = 'loginSyncJob';
const MAX_SESSION_REQUEST_BYTES = 64 * 1024 * 1024;
const OPERATION_POLL_DELAYS_MS = Object.freeze([1000, 2000, 3000, 5000]);
const OPERATION_MISSING_RETRIES = 3;
const OPERATION_MAX_SUBMISSIONS = 2;

const BADGES = Object.freeze({
  connected: { text: '●', color: '#18864b' },
  discovering: { text: '●', color: '#c58a00' },
  disconnected: { text: '●', color: '#c83f3f' }
});

let initializationPromise;
let activeSyncPromise = null;
let syncStartReserved = false;

function reserveSyncStart() {
  if (activeSyncPromise || syncStartReserved) return false;
  syncStartReserved = true;
  return true;
}

function releaseSyncStart() {
  syncStartReserved = false;
}

async function setBadge(status) {
  const badge = BADGES[status] ?? BADGES.disconnected;
  await chrome.action.setBadgeText({ text: badge.text });
  await chrome.action.setBadgeBackgroundColor({ color: badge.color });
}

function jobStorageAreas() {
  return chrome.storage.session
    ? [chrome.storage.local, chrome.storage.session]
    : [chrome.storage.local];
}

function normalizeLoopbackOrigin(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password
  ) {
    throw new Error('Manager 必须使用 127.0.0.1 本机地址');
  }
  url.pathname = '';
  url.search = '';
  url.hash = '';
  return url.origin;
}

function sessionError(code, message) {
  return Object.assign(new Error(message), { code });
}

function parseSiteSnapshot(value) {
  if (!value || !Number.isInteger(value.tabId) || typeof value.url !== 'string' || value.url.length > 4096) {
    throw sessionError('ACTIVE_SITE_REQUIRED', '请打开一个 HTTP 网站后重试');
  }
  const url = new URL(value.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw sessionError('ACTIVE_SITE_REQUIRED', '请打开一个 HTTP 网站后重试');
  }
  return { tabId: value.tabId, url };
}

function publicError(error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)
    ? error.code
    : 'LOGIN_SYNC_FAILED';
  const knownMessage = {
    ACTIVE_SITE_REQUIRED: '当前页面不可同步',
    ACTIVE_SITE_CHANGED: '同步期间标签页或网站已变化，请重试',
    LOGIN_SITE_SCOPE_MISMATCH: '当前网站不属于所选登录态范围',
    PROFILE_REQUIRED: '请选择可用的持久 Profile',
    SESSION_READ_INVALID: '当前网站登录态读取失败',
    SESSION_BUNDLE_TOO_LARGE: '当前网站登录数据超过 64 MiB 上限',
    LOGIN_SYNC_OUTCOME_UNKNOWN: '上次同步在导入阶段中断；请先检查 Profile 登录状态，再手动重新同步',
    SESSION_OPERATION_INVALID: 'Manager 返回了无效的同步作业',
    SESSION_OPERATION_TIMEOUT: 'Manager 同步作业等待超时，请稍后检查 Profile',
    SESSION_OPERATION_MISSING: 'Manager 未找到同步作业，请重新同步',
    MANAGER_IDENTITY_MISMATCH: 'Manager 身份与已配对信息不一致',
    MANAGER_IDENTITY_UNVERIFIED: 'Manager 身份验证失败',
    MANAGER_IDENTITY_SIGNATURE_INVALID: 'Manager 身份签名无效',
    MANAGER_IDENTITY_BINDING_MISMATCH: 'Manager 地址或版本与配对信息不一致',
    MANAGER_IDENTITY_PIN_REQUIRED: '请重新配对 Manager',
    EXTENSION_TOKEN_REQUIRED: '请重新配对 Manager'
  }[code];
  return { code, message: knownMessage || '登录态同步失败，请打开面板重试' };
}

function safeLoginSite(value) {
  if (!value || typeof value !== 'object') return null;
  const output = {};
  for (const key of [
    'id', 'origin', 'scopeDomain', 'host', 'cookieState', 'verification',
    'capturedAt', 'updatedAt', 'lastAppliedAt', 'lastVerifiedAt',
    'earliestExpiryAt', 'latestExpiryAt'
  ]) {
    if (typeof value[key] === 'string' && value[key].length <= 4096) output[key] = value[key];
  }
  for (const key of [
    'cookieCount', 'expiredCookieCount', 'sessionCookieCount',
    'localStorageCount', 'sessionStorageCount', 'indexedDbCount'
  ]) {
    if (Number.isSafeInteger(value[key]) && value[key] >= 0) output[key] = value[key];
  }
  if (Array.isArray(value.coverage)) {
    output.coverage = value.coverage
      .filter((item) => typeof item === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item))
      .slice(0, 16);
  }
  return output;
}

function safeResult(value) {
  const status = typeof value?.status === 'string' && /^[a-z_]{1,64}$/.test(value.status)
    ? value.status
    : 'imported';
  const result = { status, loginSite: safeLoginSite(value?.loginSite) };
  for (const key of ['cookieCount', 'localStorageCount', 'sessionStorageCount', 'indexedDbCount']) {
    if (Number.isSafeInteger(value?.[key]) && value[key] >= 0) result[key] = value[key];
  }
  return result;
}

function safeJobSite(value) {
  const site = parseSiteSnapshot(value);
  // The tab id is enough to re-read the current URL during capture/resume.
  // Persist only the origin so paths, OAuth query values, and fragments never
  // enter either extension storage area.
  return { tabId: site.tabId, url: site.url.origin };
}

function safeIsoTimestamp(value, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw sessionError('LOGIN_SYNC_JOB_INVALID', '登录态同步作业无效');
  }
  return value;
}

function safeJobMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw sessionError('LOGIN_SYNC_JOB_INVALID', '登录态同步作业无效');
  }
  const site = safeJobSite(value.site);
  const state = ['queued', 'running', 'succeeded', 'failed'].includes(value.state)
    ? value.state
    : 'failed';
  const stage = [
    'queued', 'verifying_manager', 'capturing_cookies', 'capturing_page_state',
    'uploading', 'polling_manager', 'completed', 'failed', 'outcome_unknown'
  ].includes(value.stage) ? value.stage : 'failed';
  if (
    typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(value.id) ||
    typeof value.profileId !== 'string' || value.profileId.length < 1 || value.profileId.length > 160
  ) {
    throw sessionError('LOGIN_SYNC_JOB_INVALID', '登录态同步作业无效');
  }
  const output = {
    schemaVersion: 1,
    revision: Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0,
    id: value.id,
    state,
    stage,
    profileId: value.profileId,
    site,
    origin: new URL(site.url).origin,
    createdAt: safeIsoTimestamp(value.createdAt),
    updatedAt: safeIsoTimestamp(value.updatedAt),
    completedAt: safeIsoTimestamp(value.completedAt, { nullable: true }),
    result: value.result ? safeResult(value.result) : null,
    error: value.error ? publicError(value.error) : null
  };
  if (typeof value.expectedScopeDomain === 'string' && value.expectedScopeDomain.length <= 253) {
    output.expectedScopeDomain = value.expectedScopeDomain;
  }
  if (Number.isSafeInteger(value.submissionAttempts) && value.submissionAttempts >= 0) {
    output.submissionAttempts = value.submissionAttempts;
  }
  if (value.operationDeadlineAt !== undefined && value.operationDeadlineAt !== null) {
    output.operationDeadlineAt = safeIsoTimestamp(value.operationDeadlineAt);
  }
  return output;
}

async function getJob({ repair = false } = {}) {
  const areas = jobStorageAreas();
  const stored = await Promise.all(areas.map((area) => area.get(LOGIN_SYNC_JOB_KEY)));
  const candidates = stored
    .map((entry) => entry[LOGIN_SYNC_JOB_KEY])
    .filter(Boolean)
    .flatMap((entry) => {
      try {
        return [safeJobMetadata(entry)];
      } catch {
        return [];
      }
    })
    .sort((left, right) => left.id === right.id
      ? (right.revision || 0) - (left.revision || 0) ||
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
      : Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const latest = candidates[0] || null;
  if (repair) {
    if (latest) {
      await Promise.all(areas.map((area) => area.set({ [LOGIN_SYNC_JOB_KEY]: latest })));
    } else if (stored.some((entry) => entry[LOGIN_SYNC_JOB_KEY])) {
      await Promise.all(areas.map((area) => area.remove(LOGIN_SYNC_JOB_KEY)));
    }
  }
  return latest;
}

async function persistJob(job) {
  const safeJob = safeJobMetadata(job);
  await Promise.all(jobStorageAreas().map((area) => area.set({ [LOGIN_SYNC_JOB_KEY]: safeJob })));
  void chrome.runtime.sendMessage({ type: 'login-sync-job-updated', job: safeJob }).catch(() => {});
  return safeJob;
}

async function updateJob(job, patch) {
  Object.assign(job, patch, {
    revision: (Number.isSafeInteger(job.revision) ? job.revision : 0) + 1,
    updatedAt: new Date().toISOString()
  });
  return persistJob(job);
}

function startKeepAlive() {
  const timer = setInterval(() => {
    void chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20_000);
  return () => clearInterval(timer);
}

async function inspectTab(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw sessionError('ACTIVE_SITE_CHANGED', '同步期间标签页已关闭，请重试');
  }
  return parseSiteSnapshot({ tabId: tab.id, url: tab.url });
}

function mapCookie(cookie) {
  const mapped = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    hostOnly: Boolean(cookie.hostOnly),
    session: Boolean(cookie.session),
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    sameSite: cookie.sameSite
  };
  if (Number.isFinite(cookie.expirationDate)) mapped.expirationDate = cookie.expirationDate;
  if (cookie.partitionKey?.topLevelSite) {
    mapped.partitionKey = {
      topLevelSite: cookie.partitionKey.topLevelSite,
      ...(typeof cookie.partitionKey.hasCrossSiteAncestor === 'boolean'
        ? { hasCrossSiteAncestor: cookie.partitionKey.hasCrossSiteAncestor }
        : {})
    };
  }
  return mapped;
}

function normalizedCookieDomain(value) {
  return String(value || '').replace(/^\./, '').toLowerCase();
}

function siteFamilyContainsHost(scopeDomain, hostname) {
  const scope = normalizedCookieDomain(scopeDomain);
  const host = normalizedCookieDomain(hostname);
  return Boolean(scope) && (host === scope || host.endsWith(`.${scope}`));
}

function normalizeExpectedScope(value, site) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 253) {
    throw sessionError('LOGIN_SITE_SCOPE_MISMATCH', '已保存网站范围无效，请重新同步当前网站');
  }
  const scopeDomain = normalizedCookieDomain(value);
  if (!siteFamilyContainsHost(scopeDomain, site.url.hostname)) {
    throw sessionError('LOGIN_SITE_SCOPE_MISMATCH', '当前网站不属于所选登录态范围');
  }
  return scopeDomain;
}

function cookiePartitionKey(cookie) {
  return cookie?.partitionKey?.topLevelSite || '';
}

function cookieIdentity(cookie) {
  return JSON.stringify([
    cookie.name,
    cookie.domain,
    cookie.path || '/',
    cookie.storeId || '',
    cookiePartitionKey(cookie),
    cookie?.partitionKey?.hasCrossSiteAncestor === true
  ]);
}

async function getAllCookiesIncludingPartitions(details) {
  const ordinary = await chrome.cookies.getAll(details);
  let partitionAware = [];
  try {
    // Chrome 119+ treats an empty partition filter as an all-partitions query.
    // Older Chromium versions reject or ignore it; the ordinary result remains
    // the compatible unpartitioned fallback.
    partitionAware = await chrome.cookies.getAll({ ...details, partitionKey: {} });
  } catch {
    return ordinary;
  }
  const cookies = new Map();
  for (const cookie of [...ordinary, ...partitionAware]) {
    cookies.set(cookieIdentity(cookie), cookie);
  }
  return [...cookies.values()];
}

function hasValidCookiePartition(cookie) {
  const topLevelSite = cookiePartitionKey(cookie);
  if (!topLevelSite) return true;
  try {
    const partition = new URL(topLevelSite);
    return ['http:', 'https:'].includes(partition.protocol) &&
      partition.origin === topLevelSite &&
      !partition.username &&
      !partition.password;
  } catch {
    return false;
  }
}

async function readSiteCookies(site, expectedScopeDomain = null) {
  const stores = await chrome.cookies.getAllCookieStores();
  const storeId = stores.find((store) => store.tabIds.includes(site.tabId))?.id;
  const exact = await getAllCookiesIncludingPartitions({
    url: site.url.href,
    ...(storeId ? { storeId } : {})
  });
  const hostname = site.url.hostname.toLowerCase();
  const matchingDomains = exact
    .map((cookie) => normalizedCookieDomain(cookie.domain))
    .filter((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
    .sort((left, right) => left.split('.').length - right.split('.').length);
  const scopeDomain = normalizeExpectedScope(expectedScopeDomain, site) || matchingDomains[0] || hostname;
  const scoped = await getAllCookiesIncludingPartitions({
    domain: scopeDomain,
    ...(storeId ? { storeId } : {})
  });
  const cookies = scoped.filter((cookie) => {
    const domain = normalizedCookieDomain(cookie.domain);
    return (domain === scopeDomain || domain.endsWith(`.${scopeDomain}`)) &&
      hasValidCookiePartition(cookie);
  });
  return { scopeDomain, cookies: cookies.map(mapCookie) };
}

async function readPageState(site) {
  const execution = await chrome.scripting.executeScript({
    target: { tabId: site.tabId },
    func: capturePageState
  });
  return execution?.[0]?.result || null;
}

function requestBytes(bundle) {
  return new TextEncoder().encode(JSON.stringify(bundle)).byteLength;
}

async function readManagerConfiguration() {
  const stored = await chrome.storage.local.get([
    'managerOrigin',
    'extensionToken',
    'trustedManagerIdentity'
  ]);
  const managerOrigin = normalizeLoopbackOrigin(stored.managerOrigin || DEFAULT_MANAGER_ORIGIN);
  const extensionToken = typeof stored.extensionToken === 'string' ? stored.extensionToken : '';
  const trustedManagerIdentity = stored.trustedManagerIdentity;
  if (
    !extensionToken ||
    !trustedManagerIdentity ||
    trustedManagerIdentity.origin !== managerOrigin ||
    trustedManagerIdentity.version !== EXTENSION_VERSION
  ) {
    throw sessionError('EXTENSION_TOKEN_REQUIRED', '请重新配对 Manager');
  }
  return { managerOrigin, extensionToken, trustedManagerIdentity };
}

function operationPath(profileId, jobId) {
  return `/v1/profiles/${encodeURIComponent(profileId)}/session-operations/${encodeURIComponent(jobId)}`;
}

function isUuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function operationDeadline(job) {
  const parsed = Date.parse(job.operationDeadlineAt || '');
  return Number.isFinite(parsed) ? parsed : Date.now() + SESSION_OPERATION_TOTAL_TIMEOUT_MS;
}

function wait(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function validateOperation(payload, job) {
  const operation = payload?.operation;
  if (
    !operation || typeof operation !== 'object' ||
    operation.operationId !== job.id || operation.profileId !== job.profileId ||
    !['queued', 'running', 'succeeded', 'failed', 'outcome_unknown'].includes(operation.state)
  ) {
    throw sessionError('SESSION_OPERATION_INVALID', 'Manager 同步作业响应无效');
  }
  return {
    operationId: operation.operationId,
    profileId: operation.profileId,
    state: operation.state,
    stage: typeof operation.stage === 'string' && operation.stage.length <= 128
      ? operation.stage
      : operation.state,
    result: operation.state === 'succeeded' ? safeResult(operation.result) : null,
    error: operation.state === 'outcome_unknown'
      ? publicError(sessionError(
        'LOGIN_SYNC_OUTCOME_UNKNOWN',
        'Manager 无法证明导入结果；请先检查 Profile，再决定是否重新同步'
      ))
      : operation.state === 'failed'
        ? publicError(operation.error || sessionError('LOGIN_SYNC_FAILED', '登录态同步失败'))
        : null
  };
}

function terminalOperationResult(operation) {
  if (operation.state === 'succeeded') return operation.result;
  if (['failed', 'outcome_unknown'].includes(operation.state)) {
    const error = sessionError(operation.error?.code || 'LOGIN_SYNC_FAILED', operation.error?.message || '登录态同步失败');
    error.operationTerminal = true;
    throw error;
  }
  return null;
}

async function managerOperationRequest(configuration, {
  path,
  method,
  body,
  headers,
  timeoutMs
}) {
  const response = await trustedManagerFetch({
    origin: configuration.managerOrigin,
    version: EXTENSION_VERSION,
    extensionId: chrome.runtime.id,
    trustedIdentity: configuration.trustedManagerIdentity,
    token: configuration.extensionToken,
    path,
    method,
    body,
    headers,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => ({}));
  return { response, payload };
}

async function readSessionOperation(configuration, job) {
  const { response, payload } = await managerOperationRequest(configuration, {
    path: operationPath(job.profileId, job.id),
    method: 'GET',
    timeoutMs: SESSION_OPERATION_GET_REQUEST_TIMEOUT_MS
  });
  if (response.status === 404) return { missing: true };
  if (!response.ok) {
    const error = sessionError(
      typeof payload?.error?.code === 'string' ? payload.error.code : 'LOGIN_SYNC_FAILED',
      '登录态同步状态读取失败'
    );
    error.status = response.status;
    throw error;
  }
  return { operation: validateOperation(payload, job) };
}

async function pollSessionOperation(configuration, job, { delayFirst = false } = {}) {
  const deadline = operationDeadline(job);
  let delayIndex = 0;
  let missingCount = 0;
  let shouldDelay = delayFirst;
  let lastError = null;
  while (Date.now() < deadline) {
    if (shouldDelay) {
      const delayMs = OPERATION_POLL_DELAYS_MS[Math.min(delayIndex, OPERATION_POLL_DELAYS_MS.length - 1)];
      delayIndex += 1;
      await wait(Math.min(delayMs, Math.max(0, deadline - Date.now())));
    }
    shouldDelay = true;
    try {
      const status = await readSessionOperation(configuration, job);
      if (status.missing) {
        missingCount += 1;
        if (missingCount >= OPERATION_MISSING_RETRIES) return { missing: true };
        continue;
      }
      missingCount = 0;
      lastError = null;
      const result = terminalOperationResult(status.operation);
      if (result) return { result };
    } catch (error) {
      if (error?.operationTerminal) throw error;
      if (/^(?:MANAGER_IDENTITY|EXTENSION_TOKEN)/.test(error?.code || '')) throw error;
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  throw sessionError('SESSION_OPERATION_TIMEOUT', 'Manager 同步作业等待超时');
}

async function submitSessionOperation(configuration, job, bundle) {
  if (requestBytes(bundle) > MAX_SESSION_REQUEST_BYTES) {
    throw sessionError('SESSION_BUNDLE_TOO_LARGE', '当前网站登录数据超过 64 MiB 上限');
  }
  if ((job.submissionAttempts || 0) >= OPERATION_MAX_SUBMISSIONS) {
    throw sessionError('SESSION_OPERATION_MISSING', 'Manager 未找到同步作业');
  }
  if (!isUuid(job.id)) {
    throw sessionError('SESSION_OPERATION_INVALID', '同步作业 ID 无效');
  }
  const operationDeadlineAt = job.operationDeadlineAt ||
    new Date(Date.now() + SESSION_OPERATION_TOTAL_TIMEOUT_MS).toISOString();
  await updateJob(job, {
    stage: 'uploading',
    operationDeadlineAt,
    submissionAttempts: (job.submissionAttempts || 0) + 1
  });
  let submission;
  try {
    submission = await managerOperationRequest(configuration, {
      path: `/v1/profiles/${encodeURIComponent(job.profileId)}/session`,
      method: 'POST',
      body: bundle,
      headers: { 'Idempotency-Key': job.id },
      timeoutMs: SESSION_OPERATION_POST_REQUEST_TIMEOUT_MS
    });
  } catch (error) {
    if (/^(?:MANAGER_IDENTITY|EXTENSION_TOKEN)/.test(error?.code || '')) throw error;
    await updateJob(job, { stage: 'polling_manager' });
    return pollSessionOperation(configuration, job, { delayFirst: true });
  }

  const { response, payload } = submission;
  if (response.status === 200) return { result: safeResult(payload) };
  if (response.status === 202) {
    // A 202 means the Manager may already have committed the import. Persist
    // the recovery route before interpreting the body so a truncated/lost
    // response can only fall forward to the canonical GET operation endpoint.
    await updateJob(job, { stage: 'polling_manager' });
    try {
      const operation = validateOperation(payload, job);
      const expectedStatusPath = operationPath(job.profileId, job.id);
      const absoluteStatus = new URL(expectedStatusPath, configuration.managerOrigin).href;
      if (payload.statusUrl !== expectedStatusPath && payload.statusUrl !== absoluteStatus) {
        throw sessionError('SESSION_OPERATION_INVALID', 'Manager 同步作业地址无效');
      }
      const terminal = terminalOperationResult(operation);
      if (terminal) return { result: terminal };
    } catch (error) {
      if (error?.operationTerminal) throw error;
      return pollSessionOperation(configuration, job, { delayFirst: true });
    }
  } else if (response.status !== 409) {
    const error = sessionError(
      typeof payload?.error?.code === 'string' ? payload.error.code : 'LOGIN_SYNC_FAILED',
      '登录态同步提交失败'
    );
    error.status = response.status;
    throw error;
  }
  if (response.status === 409) await updateJob(job, { stage: 'polling_manager' });
  return pollSessionOperation(configuration, job, { delayFirst: true });
}

async function executeLoginSync(job) {
  const stopKeepAlive = startKeepAlive();
  let configuration = null;
  try {
    const resumeOperation = ['uploading', 'polling_manager'].includes(job.stage);
    await updateJob(job, {
      state: 'running',
      stage: resumeOperation ? 'polling_manager' : 'verifying_manager',
      ...(resumeOperation && !job.operationDeadlineAt
        ? { operationDeadlineAt: new Date(Date.now() + SESSION_OPERATION_TOTAL_TIMEOUT_MS).toISOString() }
        : {}),
      error: null,
      result: null
    });
    configuration = await readManagerConfiguration();
    await fetchAndVerifyManagerIdentity({
      origin: configuration.managerOrigin,
      version: EXTENSION_VERSION,
      extensionId: chrome.runtime.id,
      expectedIdentity: configuration.trustedManagerIdentity,
      signal: AbortSignal.timeout(5000)
    });
    let settled = null;
    if (resumeOperation) {
      settled = await pollSessionOperation(configuration, job);
    }
    while (!settled?.result) {
      if (!settled?.missing && resumeOperation) {
        throw sessionError('SESSION_OPERATION_INVALID', 'Manager 同步作业未结算');
      }
      await updateJob(job, { stage: 'capturing_cookies' });
      settled = await runSessionTransfer({
        profileId: job.profileId,
        extensionId: chrome.runtime.id,
        siteSnapshot: parseSiteSnapshot(job.site),
        inspectActiveSite: async () => inspectTab(job.site.tabId),
        verifyManagerIdentity: async () => {},
        readCookies: (site) => readSiteCookies(site, job.expectedScopeDomain),
        readLocalStorage: async (site) => {
          await updateJob(job, { stage: 'capturing_page_state' });
          return readPageState(site);
        },
        sendSession: async ({ bundle }) => submitSessionOperation(configuration, job, bundle)
      });
      if (settled?.missing && (job.submissionAttempts || 0) >= OPERATION_MAX_SUBMISSIONS) {
        throw sessionError('SESSION_OPERATION_MISSING', 'Manager 未找到同步作业');
      }
    }
    await updateJob(job, {
      state: 'succeeded',
      stage: 'completed',
      completedAt: new Date().toISOString(),
      result: safeResult(settled.result),
      error: null
    });
  } catch (error) {
    await updateJob(job, {
      state: 'failed',
      stage: error?.code === 'LOGIN_SYNC_OUTCOME_UNKNOWN' ? 'outcome_unknown' : 'failed',
      completedAt: new Date().toISOString(),
      result: null,
      error: publicError(error)
    });
  } finally {
    configuration = null;
    stopKeepAlive();
  }
}

function runLoginSync(job) {
  if (activeSyncPromise) return activeSyncPromise;
  activeSyncPromise = executeLoginSync(job).finally(() => {
    activeSyncPromise = null;
  });
  return activeSyncPromise;
}

async function startLoginSync(message) {
  if (typeof message.profileId !== 'string' || !message.profileId || message.profileId.length > 160) {
    throw sessionError('PROFILE_REQUIRED', '请选择可用的持久 Profile');
  }
  const selected = parseSiteSnapshot(message.site);
  const expectedScopeDomain = normalizeExpectedScope(message.expectedScopeDomain, selected);
  if (!reserveSyncStart()) {
    return { accepted: false, error: { code: 'LOGIN_SYNC_BUSY', message: '另一个登录态同步正在进行' }, job: await getJob() };
  }
  try {
    const now = new Date().toISOString();
    const job = {
      schemaVersion: 1,
      revision: 1,
      id: crypto.randomUUID(),
      state: 'queued',
      stage: 'queued',
      profileId: message.profileId,
      site: safeJobSite({ tabId: selected.tabId, url: selected.url.href }),
      origin: selected.url.origin,
      ...(expectedScopeDomain ? { expectedScopeDomain } : {}),
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      submissionAttempts: 0,
      result: null,
      error: null
    };
    await persistJob(job);
    void runLoginSync(job);
    return { accepted: true, job };
  } finally {
    // runLoginSync installs activeSyncPromise synchronously. Releasing here
    // therefore leaves no gap between the startup reservation and the live job.
    releaseSyncStart();
  }
}

async function initialize() {
  if (typeof chrome.storage.local.setAccessLevel === 'function') {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }
  if (typeof chrome.storage.session?.setAccessLevel === 'function') {
    await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }
  await getJob({ repair: true });
  const stored = await chrome.storage.local.get([
    'managerOrigin',
    'extensionToken',
    'trustedManagerIdentity'
  ]);
  if (!stored.managerOrigin) {
    await chrome.storage.local.set({ managerOrigin: DEFAULT_MANAGER_ORIGIN });
  }
  const trusted = stored.trustedManagerIdentity?.origin === (stored.managerOrigin || DEFAULT_MANAGER_ORIGIN);
  if (stored.extensionToken && !trusted) {
    await chrome.storage.local.remove(['extensionToken', 'trustedManagerIdentity']);
  }
  await setBadge(stored.extensionToken && trusted ? 'discovering' : 'disconnected');
}

function ensureInitialized() {
  initializationPromise ||= initialize();
  return initializationPromise;
}

async function resumePendingSync() {
  if (!reserveSyncStart()) return;
  try {
    const job = await getJob();
    if (!job) return;
    if (job.state === 'queued') {
      void runLoginSync(job);
      return;
    }
    if (job.state !== 'running') return;
    if ([
      'queued', 'verifying_manager', 'capturing_cookies', 'capturing_page_state',
      'uploading', 'polling_manager'
    ].includes(job.stage)) {
      void runLoginSync(job);
      return;
    }
    await updateJob(job, {
      state: 'failed',
      stage: 'outcome_unknown',
      completedAt: new Date().toISOString(),
      result: null,
      error: publicError(sessionError(
        'LOGIN_SYNC_OUTCOME_UNKNOWN',
        '上次同步在导入阶段中断；请检查 Profile 后再手动重新同步'
      ))
    });
  } finally {
    releaseSyncStart();
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void ensureInitialized();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureInitialized();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'manager-status') {
    void setBadge(message.status);
    return false;
  }
  if (message?.type === 'get-login-sync-job') {
    void ensureInitialized()
      .then(() => getJob())
      .then((job) => sendResponse({ job }))
      .catch((error) => sendResponse({ error: publicError(error) }));
    return true;
  }
  if (message?.type === 'start-login-sync') {
    if (sender.id && sender.id !== chrome.runtime.id) {
      sendResponse({ accepted: false, error: { code: 'UNTRUSTED_SENDER', message: '不受信的扩展消息' } });
      return false;
    }
    void ensureInitialized()
      .then(() => startLoginSync(message))
      .then(sendResponse)
      .catch((error) => sendResponse({ accepted: false, error: publicError(error) }));
    return true;
  }
  return false;
});

void ensureInitialized().then(resumePendingSync).catch(() => {});
