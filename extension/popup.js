import {
  trustedManagerFetch,
  verifyPairingManagerIdentity
} from './manager-identity.js';
import {
  PROFILE_CLOSE_REQUEST_TIMEOUT_MS,
  PROFILE_OPEN_REQUEST_TIMEOUT_MS
} from './operation-timeouts.js';

const DEFAULT_MANAGER_ORIGIN = 'http://127.0.0.1:19946';
const PROFILE_MODES = ['fast', 'human', 'adaptive'];
const EXTENSION_VERSION = chrome.runtime.getManifest().version;

const ui = Object.freeze({
  connectionDot: document.querySelector('#connection-dot'),
  connectionLabel: document.querySelector('#connection-label'),
  managerOrigin: document.querySelector('#manager-origin'),
  saveOrigin: document.querySelector('#save-origin'),
  discoverManager: document.querySelector('#discover-manager'),
  pairingCode: document.querySelector('#pairing-code'),
  pairExtension: document.querySelector('#pair-extension'),
  workspace: document.querySelector('#workspace'),
  newProfileName: document.querySelector('#new-profile-name'),
  newProfileKind: document.querySelector('#new-profile-kind'),
  newProfileMode: document.querySelector('#new-profile-mode'),
  newProfileHeadless: document.querySelector('#new-profile-headless'),
  createProfile: document.querySelector('#create-profile'),
  refreshProfiles: document.querySelector('#refresh-profiles'),
  profileList: document.querySelector('#profile-list'),
  sessionCard: document.querySelector('#session-card'),
  currentOrigin: document.querySelector('#current-origin'),
  sessionProfile: document.querySelector('#session-profile'),
  syncSession: document.querySelector('#sync-session'),
  openDashboard: document.querySelector('#open-dashboard'),
  statusMessage: document.querySelector('#status-message')
});

let managerOrigin = DEFAULT_MANAGER_ORIGIN;
let extensionToken = '';
let trustedManagerIdentity = null;
let profiles = [];
let activeSite = null;
let loginSyncJob = null;
let lastRefreshedSyncJobId = '';
const expandedLoginProfiles = new Set();

const PENDING_LOGIN_REFRESH_KEY = 'pendingLoginRefresh';

function setMessage(message = '', kind = '') {
  ui.statusMessage.textContent = message;
  ui.statusMessage.className = `status-message ${kind}`.trim();
}

function setConnection(status, label) {
  ui.connectionDot.className = `dot ${status}`;
  ui.connectionDot.title = label;
  ui.connectionLabel.textContent = label;
  void chrome.runtime.sendMessage({ type: 'manager-status', status }).catch(() => {});
}

function normalizeLoopbackOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
    throw new Error('Manager 必须使用 127.0.0.1 本机地址');
  }
  url.pathname = '';
  url.search = '';
  url.hash = '';
  return url.origin;
}

async function request(path, {
  method = 'GET',
  body,
  authenticated = true,
  timeoutMs = 5000,
  headers: extraHeaders = {}
} = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = authenticated
      ? await trustedManagerFetch({
        origin: managerOrigin,
        version: EXTENSION_VERSION,
        extensionId: chrome.runtime.id,
        trustedIdentity: trustedManagerIdentity,
        token: extensionToken,
        path,
        method,
        body,
        headers: extraHeaders,
        signal: controller.signal
      })
      : await fetch(new URL(path, managerOrigin), {
        method,
        headers: {
          Accept: 'application/json',
          'X-Taskmaster-Extension-Id': chrome.runtime.id,
          ...extraHeaders,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: controller.signal
      });
    const payload = response.status === 204 ? null : await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload?.message || payload?.error?.message || `请求失败 (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

function unpackList(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.[key])) return payload[key];
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

async function discover() {
  setConnection('discovering', '正在发现');
  setMessage('');
  try {
    await request('/v1/health', { authenticated: false, timeoutMs: 2500 });
    setConnection(extensionToken ? 'connected' : 'discovering', extensionToken ? '已连接' : '已发现，等待授权码');
    ui.pairExtension.textContent = extensionToken ? '重新配对' : '配对';
    if (extensionToken) {
      await refreshProfiles();
      showWorkspace(true);
    } else {
      showWorkspace(false);
    }
  } catch {
    setConnection('disconnected', 'Manager 未运行');
    showWorkspace(false);
    setMessage('请先让 Agent 启动 Task Master Manager', 'error');
  }
}

async function pair() {
  const enteredCode = ui.pairingCode.value.trim();
  if (!enteredCode) {
    setMessage('请先输入 Agent 显示的一次性配对码', 'error');
    ui.pairingCode.focus();
    return;
  }
  ui.pairExtension.disabled = true;
  setMessage('正在建立本机配对…');
  try {
    const { pairing, identity: verifiedIdentity } = await verifyPairingManagerIdentity({
      pairingCode: enteredCode,
      origin: managerOrigin,
      version: EXTENSION_VERSION,
      extensionId: chrome.runtime.id,
      signal: AbortSignal.timeout(5000)
    });
    const challengePayload = await request('/v1/pair/challenge', {
      authenticated: false,
      headers: { 'X-Taskmaster-Pairing-Code': pairing.pairingCode }
    });
    const challenge = challengePayload?.challenge;
    if (typeof challenge !== 'string' || !challenge) throw new Error('Manager 未返回有效配对挑战');
    const paired = await request('/v1/pair/extension', {
      method: 'POST',
      authenticated: false,
      body: {
        challenge,
        pairingCode: pairing.pairingCode,
        extensionId: chrome.runtime.id,
        name: 'Eric Task Master'
      }
    });
    const token = paired?.token || paired?.extensionToken;
    if (typeof token !== 'string' || !token) throw new Error('Manager 未返回扩展令牌');
    extensionToken = token;
    trustedManagerIdentity = verifiedIdentity;
    ui.pairingCode.value = '';
    await chrome.storage.local.set({ managerOrigin, extensionToken, trustedManagerIdentity });
    setConnection('connected', '已连接');
    setMessage('配对成功', 'success');
    showWorkspace(true);
    await refreshProfiles();
    await restorePendingLoginRefresh();
  } catch (error) {
    setConnection('disconnected', '配对失败');
    setMessage(error.message, 'error');
  } finally {
    ui.pairExtension.disabled = false;
  }
}

function showWorkspace(show) {
  ui.workspace.classList.toggle('hidden', !show);
  ui.sessionCard.classList.toggle('hidden', !show);
  ui.openDashboard.classList.toggle('hidden', !show);
}

function behaviorMode(profile) {
  const value = profile.defaultBehavior || profile.behavior || profile.behaviorMode;
  return PROFILE_MODES.includes(value) ? value : 'fast';
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? '—'
    : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function loginStateLabel(site) {
  return {
    expired: 'Cookie 已过期',
    partially_expired: '部分 Cookie 已过期',
    expiring_soon: 'Cookie 即将过期',
    session_only: '会话 Cookie · 自动恢复',
    current: 'Cookie 有效期内',
    empty: '未捕获 Cookie'
  }[site.cookieState] || '状态未知';
}

function loginVerificationLabel(site) {
  return {
    verified: '站点登录已验证',
    failed: '站点登录验证失败',
    unverified: '站点登录待首次打开验证'
  }[site.verification] || '站点登录待首次打开验证';
}

function loginExpiryLabel(site) {
  if (site.cookieState === 'expired') return '已全部过期';
  if (site.cookieState === 'partially_expired') return '存在已过期 Cookie';
  if (site.cookieState === 'session_only') return '浏览器无固定到期时间';
  return site.earliestExpiryAt ? `最近到期 ${formatTime(site.earliestExpiryAt)}` : '无已知到期时间';
}

function loginCoverageLabel(site) {
  const coverage = Array.isArray(site.coverage) ? site.coverage : [];
  if (coverage.some((item) => item.endsWith('_partial'))) return '部分浏览器数据不可迁移';
  if (!['cookies', 'localStorage', 'sessionStorage', 'indexedDB'].every((item) => coverage.includes(item))) {
    return '捕获范围不完整';
  }
  return 'Cookie 与网页存储已捕获';
}

function profileState(profile) {
  return profile.status || profile.state || 'idle';
}

function profileCanSync(profile) {
  return profile?.kind !== 'ephemeral' && profileState(profile) === 'idle';
}

function loginSiteMatchesUrl(site, url) {
  if (!(url instanceof URL)) return false;
  try {
    const siteUrl = new URL(site.origin);
    const scopeDomain = String(site.scopeDomain || site.host || siteUrl.hostname).toLowerCase();
    const hostname = url.hostname.toLowerCase();
    return url.protocol === siteUrl.protocol && Boolean(scopeDomain) && (
      hostname === scopeDomain || hostname.endsWith(`.${scopeDomain}`)
    );
  } catch {
    return false;
  }
}

function activeSiteMatchesLoginSite(site) {
  return loginSiteMatchesUrl(site, activeSite?.url);
}

function renderLoginSites(profile) {
  const sites = Array.isArray(profile.loginSites) ? profile.loginSites : [];
  const details = document.createElement('details');
  details.className = 'login-sites';
  details.dataset.profileId = profile.id;
  details.open = expandedLoginProfiles.has(profile.id);
  details.addEventListener('toggle', () => {
    if (details.open) expandedLoginProfiles.add(profile.id);
    else expandedLoginProfiles.delete(profile.id);
  });
  const summary = document.createElement('summary');
  const attention = sites.filter((site) => ['expired', 'partially_expired', 'expiring_soon'].includes(site.cookieState)).length;
  summary.textContent = profile.loginSitesUnreadable
    ? '登录态暂时无法读取'
    : `登录态 ${sites.length}${attention ? ` · ${attention} 项需更新` : ''}`;
  details.append(summary);
  if (profile.loginSitesUnreadable) {
    const warning = document.createElement('p');
    warning.className = 'login-site-empty warning';
    warning.textContent = '这个 Profile 的登录态索引损坏或不可读；其他 Profile 不受影响。';
    details.append(warning);
    return details;
  }
  if (!sites.length) {
    const empty = document.createElement('p');
    empty.className = 'login-site-empty';
    empty.textContent = '尚未导入网站登录态';
    details.append(empty);
    return details;
  }
  for (const site of sites) {
    const row = document.createElement('div');
    row.className = `login-site ${site.cookieState || ''}`;
    const copy = document.createElement('div');
    const origin = document.createElement('strong');
    origin.textContent = site.host || site.origin;
    const status = document.createElement('span');
    status.textContent = `${loginStateLabel(site)} · ${site.cookieCount} Cookie`;
    const detail = document.createElement('span');
    detail.textContent = `${loginVerificationLabel(site)} · ${loginExpiryLabel(site)} · ${loginCoverageLabel(site)} · 更新 ${formatTime(site.updatedAt)}`;
    copy.append(origin, status, detail);
    const sameOrigin = activeSiteMatchesLoginSite(site);
    const action = makeButton(
      sameOrigin ? '更新' : '打开',
      sameOrigin ? `用当前页面更新 ${site.host}` : `打开 ${site.origin} 后更新`,
      () => sameOrigin
        ? syncCurrentSite(profile.id, site)
        : prepareLoginSiteRefresh(profile, site)
    );
    action.disabled = !profileCanSync(profile) || ['queued', 'running'].includes(loginSyncJob?.state);
    if (!profileCanSync(profile)) action.title = 'Profile 当前忙碌，请等待任务或窗口关闭';
    row.append(copy, action);
    details.append(row);
  }
  return details;
}

function makeButton(label, title, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.title = title;
  button.addEventListener('click', () => {
    void Promise.resolve(action()).catch((error) => setMessage(error.message, 'error'));
  });
  return button;
}

function renderProfiles() {
  const selectedProfileId = ui.sessionProfile.value;
  ui.profileList.replaceChildren();
  ui.sessionProfile.replaceChildren();
  for (const profile of profiles) {
    if (profile.kind !== 'ephemeral') {
      const option = document.createElement('option');
      option.value = profile.id;
      option.disabled = !profileCanSync(profile);
      option.textContent = profileCanSync(profile)
        ? profile.name
        : `${profile.name} · 忙碌 (${profileState(profile)})`;
      ui.sessionProfile.append(option);
    }

    const item = document.createElement('div');
    item.className = 'profile-item';
    const row = document.createElement('div');
    row.className = 'profile-row';

    const copy = document.createElement('div');
    copy.className = 'profile-copy';
    const name = document.createElement('div');
    name.className = 'profile-name';
    name.textContent = profile.name;
    const state = document.createElement('div');
    state.className = 'profile-state';
    const kind = profile.kind === 'ephemeral' ? '隐身临时' : '持久登录';
    state.textContent = `${kind} · ${profile.status || profile.state || 'idle'}`;
    copy.append(name, state);

    const mode = document.createElement('select');
    mode.title = '默认行为模式';
    for (const value of PROFILE_MODES) {
      const modeOption = document.createElement('option');
      modeOption.value = value;
      modeOption.textContent = { fast: '快速', human: '拟人', adaptive: '自适应' }[value];
      mode.append(modeOption);
    }
    mode.value = behaviorMode(profile);
    mode.addEventListener('change', () => updateProfile(profile.id, { defaultBehavior: mode.value }));

    const headless = document.createElement('label');
    headless.className = 'checkbox-label';
    headless.title = '不显示 Playwright 浏览器窗口';
    const headlessInput = document.createElement('input');
    headlessInput.type = 'checkbox';
    headlessInput.checked = Boolean(profile.headless);
    headlessInput.addEventListener('change', () => updateProfile(profile.id, { headless: headlessInput.checked }));
    headless.append(headlessInput, '后台');

    const actions = document.createElement('div');
    actions.className = 'profile-actions';
    const isOpen = ['open', 'leased', 'starting'].includes(profileState(profile));
    const rename = makeButton('改名', `重命名 ${profile.name}`, () => renameProfile(profile));
    const toggle = makeButton(isOpen ? '关闭' : '打开', `${isOpen ? '关闭' : '打开'} ${profile.name}`, () => setProfileOpen(profile, !isOpen));
    if (profile.kind === 'ephemeral') {
      toggle.disabled = true;
      toggle.title = '隐身 Profile 仅在任务中临时启动，结束后自动销毁';
    }
    actions.append(rename, toggle);
    row.append(copy, mode, headless, actions);
    item.append(row);
    if (profile.kind !== 'ephemeral') item.append(renderLoginSites(profile));
    ui.profileList.append(item);
  }

  if (!profiles.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = '还没有 Profile';
    ui.profileList.append(empty);
  }
  if ([...ui.sessionProfile.options].some((option) => option.value === selectedProfileId && !option.disabled)) {
    ui.sessionProfile.value = selectedProfileId;
  }
  updateSyncAvailability();
}

function updateSyncAvailability() {
  const option = ui.sessionProfile.selectedOptions[0];
  const running = ['queued', 'running'].includes(loginSyncJob?.state);
  ui.syncSession.disabled = !option || option.disabled || !activeSite || running;
}

async function refreshProfiles() {
  try {
    profiles = unpackList(await request('/v1/profiles'), 'profiles');
    await Promise.all(profiles.map(async (profile) => {
      if (profile.kind === 'ephemeral') return;
      if (profile.loginStateSummary?.status === 'unreadable') {
        profile.loginSites = [];
        profile.loginSitesUnreadable = true;
        return;
      }
      try {
        const payload = await request(`/v1/profiles/${encodeURIComponent(profile.id)}/login-sites`);
        profile.loginSites = unpackList(payload, 'loginSites');
      } catch (error) {
        if (error.status === 401 || error.status === 403) throw error;
        profile.loginSites = [];
        profile.loginSitesUnreadable = true;
      }
    }));
    renderProfiles();
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      extensionToken = '';
      trustedManagerIdentity = null;
      await chrome.storage.local.remove(['extensionToken', 'trustedManagerIdentity']);
      setConnection('discovering', '配对已失效');
      showWorkspace(false);
    }
    setMessage(error.message, 'error');
  }
}

async function createProfile() {
  const name = ui.newProfileName.value.trim();
  if (!name) return setMessage('请输入 Profile 名称', 'error');
  ui.createProfile.disabled = true;
  try {
    await request('/v1/profiles', {
      method: 'POST',
      body: {
        name,
        kind: ui.newProfileKind.value,
        defaultBehavior: ui.newProfileMode.value,
        headless: ui.newProfileHeadless.checked
      }
    });
    ui.newProfileName.value = '';
    ui.newProfileHeadless.checked = false;
    setMessage('Profile 已创建', 'success');
    await refreshProfiles();
  } catch (error) {
    setMessage(error.message, 'error');
  } finally {
    ui.createProfile.disabled = false;
  }
}

async function updateProfile(id, patch) {
  try {
    await request(`/v1/profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    setMessage('Profile 已更新', 'success');
    await refreshProfiles();
  } catch (error) {
    setMessage(error.message, 'error');
    await refreshProfiles();
  }
}

async function renameProfile(profile) {
  const name = prompt('新的 Profile 名称', profile.name)?.trim();
  if (name && name !== profile.name) await updateProfile(profile.id, { name });
}

async function setProfileOpen(profile, shouldOpen) {
  try {
    const operation = shouldOpen ? 'open' : 'close';
    await request(`/v1/profiles/${encodeURIComponent(profile.id)}/${operation}`, {
      method: 'POST',
      timeoutMs: shouldOpen ? PROFILE_OPEN_REQUEST_TIMEOUT_MS : PROFILE_CLOSE_REQUEST_TIMEOUT_MS
    });
    setMessage(shouldOpen ? 'Profile 正在打开' : 'Profile 已关闭', 'success');
    await refreshProfiles();
  } catch (error) {
    setMessage(error.message, 'error');
    await refreshProfiles().catch(() => {});
  }
}

async function syncCurrentSite(selectedProfileId = null, selectedLoginSite = null) {
  const profileId = typeof selectedProfileId === 'string' ? selectedProfileId : ui.sessionProfile.value;
  if (!profileId) return setMessage('请选择 Profile，并打开一个 HTTP 网站', 'error');
  const profile = profiles.find((item) => item.id === profileId);
  if (!profileCanSync(profile)) return setMessage('Profile 当前忙碌，请等待任务或窗口关闭', 'error');
  const selected = await inspectActiveSite();
  if (!selected) return setMessage('请打开一个 HTTP 网站后重试', 'error');
  let expectedScopeDomain = selectedLoginSite?.scopeDomain || selectedLoginSite?.host || null;
  if (!expectedScopeDomain) {
    const stored = await transientStorage().get(PENDING_LOGIN_REFRESH_KEY);
    const pending = stored[PENDING_LOGIN_REFRESH_KEY];
    if (pending?.profileId === profileId && loginSiteMatchesUrl(pending, selected.url)) {
      expectedScopeDomain = pending.scopeDomain || null;
    }
  }
  ui.syncSession.disabled = true;
  setMessage('正在将同步作业交给扩展后台…');
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'start-login-sync',
      profileId,
      site: { tabId: selected.tabId, url: selected.url.href },
      ...(expectedScopeDomain ? { expectedScopeDomain } : {})
    });
    if (!response?.accepted) throw new Error(response?.error?.message || '同步作业未启动');
    loginSyncJob = response.job;
    await clearPendingLoginRefresh(profileId, selected.url);
    renderLoginSyncJob();
  } catch (error) {
    setMessage(error.message, 'error');
  } finally {
    updateSyncAvailability();
  }
}

function syncResultMessage(result) {
  const partialCoverage = result?.loginSite?.coverage?.some((item) => item.endsWith('_partial'));
  return {
    verified: '登录态已导入并验证',
    partial: partialCoverage
      ? '登录数据已写入；部分浏览器状态不可迁移，网站登录待验证'
      : '登录数据已写入；首次打开 Profile 时自动恢复，网站登录待验证',
    imported: '登录数据已写入；网站登录尚未验证',
    manual_login_required: '该网站需要在目标 Profile 中人工登录',
    failed: '登录态同步失败'
  }[result?.status] || '登录数据已写入；网站登录尚未验证';
}

function renderLoginSyncJob() {
  updateSyncAvailability();
  if (!loginSyncJob) return;
  if (['queued', 'running'].includes(loginSyncJob.state)) {
    const stages = {
      queued: '后台同步已排队',
      verifying_manager: '后台正在验证 Manager',
      capturing_cookies: '后台正在读取网站 Cookie',
      capturing_page_state: '后台正在读取网页存储',
      uploading: '后台正在提交登录数据',
      polling_manager: 'Manager 正在后台写入 Playwright Profile'
    };
    setMessage(`${stages[loginSyncJob.stage] || '后台同步进行中'}；可以关闭面板`);
    return;
  }
  if (loginSyncJob.state === 'succeeded') {
    setMessage(syncResultMessage(loginSyncJob.result), loginSyncJob.result?.status === 'verified' ? 'success' : 'warning');
    if (lastRefreshedSyncJobId !== loginSyncJob.id) {
      lastRefreshedSyncJobId = loginSyncJob.id;
      void refreshProfiles().catch(() => {});
    }
    return;
  }
  if (loginSyncJob.state === 'failed') {
    setMessage(loginSyncJob.error?.message || '登录态同步失败，请重试', 'error');
  }
}

async function refreshLoginSyncJob() {
  const response = await chrome.runtime.sendMessage({ type: 'get-login-sync-job' });
  if (response?.error) throw new Error(response.error.message);
  loginSyncJob = response?.job || null;
  renderLoginSyncJob();
}

function transientStorage() {
  return chrome.storage.session || chrome.storage.local;
}

async function prepareLoginSiteRefresh(profile, site) {
  if (!profileCanSync(profile)) throw new Error('Profile 当前忙碌，请等待任务或窗口关闭');
  const pending = {
    profileId: profile.id,
    loginSiteId: site.id,
    origin: site.origin,
    scopeDomain: site.scopeDomain || site.host,
    createdAt: new Date().toISOString()
  };
  await transientStorage().set({ [PENDING_LOGIN_REFRESH_KEY]: pending });
  await chrome.tabs.create({ url: site.origin });
  setMessage(`已打开 ${site.host || site.origin}；确认账号后再点击同步`, 'warning');
}

async function restorePendingLoginRefresh() {
  const stored = await transientStorage().get(PENDING_LOGIN_REFRESH_KEY);
  const pending = stored[PENDING_LOGIN_REFRESH_KEY];
  if (!pending || !activeSite?.url) return;
  const profile = profiles.find((item) => item.id === pending.profileId);
  if (!profile) {
    await transientStorage().remove(PENDING_LOGIN_REFRESH_KEY);
    return;
  }
  if (!loginSiteMatchesUrl(pending, activeSite.url)) return;
  const option = [...ui.sessionProfile.options].find((item) => item.value === pending.profileId);
  if (option && !option.disabled) ui.sessionProfile.value = pending.profileId;
  updateSyncAvailability();
  setMessage(`已选中 ${profile.name}；确认当前账号后点击「完整同步当前网站」`, 'warning');
}

async function clearPendingLoginRefresh(profileId, url) {
  const stored = await transientStorage().get(PENDING_LOGIN_REFRESH_KEY);
  const pending = stored[PENDING_LOGIN_REFRESH_KEY];
  if (pending?.profileId === profileId && loginSiteMatchesUrl(pending, url)) {
    await transientStorage().remove(PENDING_LOGIN_REFRESH_KEY);
  }
}

async function inspectActiveSite() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    const url = new URL(tab?.url || '');
    if (!['http:', 'https:'].includes(url.protocol) || !Number.isInteger(tab.id)) throw new Error('unsupported');
    activeSite = { tabId: tab.id, url };
    ui.currentOrigin.textContent = url.origin;
  } catch {
    activeSite = null;
    ui.currentOrigin.textContent = '当前页面不可同步';
  }
  renderProfiles();
  return activeSite;
}

async function saveOrigin() {
  try {
    managerOrigin = normalizeLoopbackOrigin(ui.managerOrigin.value);
    extensionToken = '';
    trustedManagerIdentity = null;
    ui.managerOrigin.value = managerOrigin;
    await chrome.storage.local.set({ managerOrigin });
    await chrome.storage.local.remove(['extensionToken', 'trustedManagerIdentity']);
    setMessage('地址已保存，请重新配对', 'success');
    await discover();
  } catch (error) {
    setMessage(error.message, 'error');
  }
}

async function openDashboard() {
  try {
    const authorization = await request('/v1/dashboard/authorize', {
      method: 'POST',
      body: {}
    });
    const url = new URL('/dashboard', managerOrigin);
    url.hash = new URLSearchParams({ code: authorization.code }).toString();
    await chrome.tabs.create({ url: url.href });
  } catch (error) {
    setMessage(error.message, 'error');
  }
}

async function initialize() {
  if (typeof chrome.storage.local.setAccessLevel === 'function') {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }
  if (typeof chrome.storage.session?.setAccessLevel === 'function') {
    await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }
  const stored = await chrome.storage.local.get([
    'managerOrigin',
    'extensionToken',
    'trustedManagerIdentity'
  ]);
  try {
    managerOrigin = normalizeLoopbackOrigin(stored.managerOrigin || DEFAULT_MANAGER_ORIGIN);
  } catch {
    managerOrigin = DEFAULT_MANAGER_ORIGIN;
  }
  extensionToken = typeof stored.extensionToken === 'string' ? stored.extensionToken : '';
  trustedManagerIdentity = stored.trustedManagerIdentity &&
    stored.trustedManagerIdentity.origin === managerOrigin &&
    stored.trustedManagerIdentity.version === EXTENSION_VERSION
    ? stored.trustedManagerIdentity
    : null;
  if (extensionToken && !trustedManagerIdentity) {
    extensionToken = '';
    await chrome.storage.local.remove(['extensionToken', 'trustedManagerIdentity']);
  }
  ui.managerOrigin.value = managerOrigin;
  await inspectActiveSite();
  await discover();
  await refreshLoginSyncJob().catch(() => {});
  await restorePendingLoginRefresh();
}

const initialized = initialize();

function afterInitialize(handler) {
  return (...args) => {
    void initialized
      .then(() => handler(...args))
      .catch((error) => setMessage(error.message || '控制面板初始化失败', 'error'));
  };
}

ui.saveOrigin.addEventListener('click', afterInitialize(saveOrigin));
ui.discoverManager.addEventListener('click', afterInitialize(discover));
ui.pairExtension.addEventListener('click', afterInitialize(pair));
ui.createProfile.addEventListener('click', afterInitialize(createProfile));
ui.refreshProfiles.addEventListener('click', afterInitialize(refreshProfiles));
ui.syncSession.addEventListener('click', afterInitialize(() => syncCurrentSite()));
ui.sessionProfile.addEventListener('change', updateSyncAvailability);
ui.openDashboard.addEventListener('click', afterInitialize(openDashboard));

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'login-sync-job-updated' || !message.job) return;
  loginSyncJob = message.job;
  renderLoginSyncJob();
});
