import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const root = new URL('../', import.meta.url);

async function text(relative) {
  return readFile(new URL(relative, root), 'utf8');
}

test('v3 Dashboard is a two-page task and Profile control surface', async () => {
  const [html, source, css] = await Promise.all([
    text('dashboard/index.html'),
    text('dashboard/dashboard.js'),
    text('dashboard/styles.css')
  ]);

  const views = [...html.matchAll(/data-view="([^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(views, ['tasks', 'profiles']);
  for (const id of [
    'view-tasks', 'tasks', 'tasks-error', 'view-profiles', 'profiles', 'profiles-error',
    'create-profile-form', 'profile-name', 'connection-label', 'refresh-all'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`, 'u'));
  }
  for (const removed of [
    'view-assets', 'view-settings', 'notification-drawer', 'task-select-all',
    'profile-kind', 'profile-engine', 'profile-mode', 'profile-headless', 'logout-button'
  ]) {
    assert.doesNotMatch(html, new RegExp(`id="${removed}"`, 'u'));
  }

  for (const endpoint of ['/v1/status', '/v1/tasks', '/v1/profiles']) {
    assert.ok(source.includes(endpoint), `Dashboard must use ${endpoint}`);
  }
  for (const removedPath of ['/v1/task-assets', '/v1/notifications', '/v1/notification-settings', '/v1/dashboard/session']) {
    assert.equal(source.includes(removedPath), false, `Dashboard must not use ${removedPath}`);
  }
  assert.match(source, /body:\s*\{ action \}/u);
  assert.match(source, /body:\s*\{ isDefault: true \}/u);
  assert.match(source, /rename\.disabled = pending \|\| status === 'inUse'/u);
  assert.match(source, /prompt\(t\('profiles\.renamePrompt'\), profile\.name \|\| ''\)\?\.trim\(\)/u);
  assert.match(source, /if \(!name \|\| name === profile\.name\) return/u);
  assert.match(source, /'profiles\.rename': '改名'/u);
  assert.match(source, /'profiles\.rename': 'Rename'/u);
  assert.match(source, /method:\s*'DELETE'/u);
  assert.match(source, /state\.pending\.has\(key\)/u);
  assert.match(source, /credentials:\s*'same-origin'/u);
  assert.match(source, /READ_REQUEST_TIMEOUT_MS = 10_000/u);
  assert.match(source, /MUTATION_REQUEST_TIMEOUT_MS = 60_000/u);
  assert.match(source, /PROFILE_OPEN_REQUEST_TIMEOUT_MS = 100_000/u);
  assert.match(source, /PROXY_ACTION_REQUEST_TIMEOUT_MS = 180_000/u);
  assert.match(source, /action === 'open' \? PROFILE_OPEN_REQUEST_TIMEOUT_MS : MUTATION_REQUEST_TIMEOUT_MS/u);
  assert.match(source, /upperMethod === 'GET' \? READ_REQUEST_TIMEOUT_MS : MUTATION_REQUEST_TIMEOUT_MS/u);
  assert.match(source, /永久删除该任务记录和 Manager 内的全部产物/u);
  assert.match(source, /permanently removes the task record and every artifact stored by Manager/u);
  assert.doesNotMatch(source, /\.innerHTML\s*=|insertAdjacentHTML|new Function|fetch\(['"]https?:\/\//u);

  const ids = [...html.matchAll(/\sid="([^"]+)"/gu)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'HTML IDs must be unique');
  assert.match(css, /:focus-visible/u);
  assert.match(css, /min-height:\s*44px/u);
  assert.match(css, /prefers-reduced-motion:\s*reduce/u);
  assert.match(css, /@media \(max-width:\s*560px\)/u);
  assert.match(css, /--npc-paper:/u);
  assert.match(css, /--npc-signal:/u);
});

test('portable Skill keeps one CLI guide and routes path discovery to its packaged locator', async () => {
  const skillRoot = new URL('../skills/eric-task-master/', import.meta.url);
  const entries = (await readdir(skillRoot, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(entries, ['LICENSE', 'SKILL.md']);

  const skill = await readFile(new URL('SKILL.md', skillRoot), 'utf8');
  assert.match(skill, /^---\nname: eric-task-master\n/);
  assert.match(skill, /taskmaster run \.\/job\.mjs/u);
  assert.match(skill, /taskmaster follow TASK_ID/u);
  assert.match(skill, /taskmaster stop TASK_ID/u);
  assert.match(skill, /taskmaster resume TASK_ID/u);
  assert.match(skill, /taskmaster delete TASK_ID/u);
  assert.match(skill, /Do not add a preflight check to a normal task/u);
  assert.match(skill, /For a new Agent or Skill update, locate the existing application/u);
  assert.match(skill, /install\/update only this Skill/u);
  assert.match(skill, /Never stop the shared Manager to install or update an Agent Skill/u);
  assert.match(skill, /--state-dir ABSOLUTE_DIRECTORY/u);
  assert.match(skill, /<SKILL_ROOT>\/scripts\/find-launcher\.ps1/u);
  assert.ok((await readFile(new URL('scripts/find-launcher.ps1', skillRoot), 'utf8')).length > 0);
  assert.match(skill, /macOS `\/usr\/local\/bin\/taskmaster`; Linux `\/usr\/bin\/taskmaster`/u);
  assert.doesNotMatch(skill, /task type|surface-probe|full-human|journey|ephemeral/iu);
  assert.ok(skill.split(/\r?\n/u).length <= 70, 'Skill should stay one-page and cheap to read');
});

test('deployment guides reuse the Manager and leave Playwright version selection to the bundle', async () => {
  const [english, chinese, installers] = await Promise.all([
    text('README.md'), text('README.zh-CN.md'), text('docs/INSTALLERS.md')
  ]);
  assert.match(english, /check for the Manager, install only if missing/u);
  assert.match(english, /install\/update only the Agent Skill/u);
  assert.match(chinese, /先检查 Manager，缺少时才安装/u);
  assert.match(chinese, /只给新 Agent 安装或更新 Skill/u);
  assert.match(installers, /A working launcher means the Manager is already deployed/u);
  assert.match(installers, /Do not install another Manager, overwrite `config\.json`, or recreate Profiles/u);
  assert.doesNotMatch(`${english}\n${chinese}`, /Playwright\s+\d+\.\d+/u);
});

test('cleanup is one accessible dialog with opt-in historical output and matching-preview confirmation', async () => {
  const [html, source, css, acceptance] = await Promise.all([
    text('dashboard/index.html'), text('dashboard/dashboard.js'), text('dashboard/styles.css'),
    text('scripts/dashboard-acceptance.mjs')
  ]);
  assert.equal([...html.matchAll(/<dialog[^>]+id="cleanup-dialog"/gu)].length, 1);
  assert.match(html, /<dialog[^>]+id="cleanup-dialog"[^>]+aria-labelledby="cleanup-title"[^>]+aria-describedby="cleanup-safety"/u);
  assert.match(html, /id="open-cleanup"[^>]+aria-haspopup="dialog"/u);
  const checkboxes = [...html.matchAll(/<input type="checkbox" name="cleanup-category" value="([^"]+)"([^>]*)>/gu)];
  assert.deepEqual(checkboxes.map((match) => [match[1], /\bchecked\b/u.test(match[2])]), [
    ['browser-cache', true], ['temporary-files', true], ['task-output', false]
  ]);
  assert.match(html, /id="confirm-cleanup"[^>]+disabled/u);
  assert.match(source, /previewKey !== categories\.join\(','\)/u);
  assert.match(source, /sequence !== cleanup\.sequence/u);
  assert.match(source, /await cleanup\.previewRequest\?\.catch/u);
  assert.match(source, /body: \{ categories, preview: true \}/u);
  assert.match(source, /body: \{ categories, preview: false \}/u);
  assert.match(source, /cleanup\.executing \|\| cleanup\.loading/u);
  assert.match(source, /cleanup\.preview = null/u);
  assert.match(source, /cleanupDialog\.addEventListener\('cancel'/u);
  assert.match(source, /'cleanup\.open': '清理空间'/u);
  assert.match(source, /'cleanup\.open': 'Clean up space'/u);
  assert.match(source, /'cleanup\.freed': '已清理文件大小'/u);
  assert.match(source, /'cleanup\.freed': 'Deleted file size'/u);
  assert.match(source, /cleanup\.reason\.BROWSER_OPEN/u);
  assert.match(css, /\.cleanup-dialog::backdrop/u);
  assert.match(css, /max-height: calc\(100dvh - 32px\)/u);
  assert.match(css, /\.cleanup-option[^}]+min-height: 44px/u);
  for (const evidence of ['historicalOutputPresent', 'previewHeld', 'failPreview', 'failExecution', 'cleanupScreenshotPaths']) {
    assert.ok(acceptance.includes(evidence), `Browser acceptance must cover ${evidence}`);
  }
});

test('Profile IP settings use an accessible local-only dialog while verification stays on the card', async () => {
  const [html, source, css] = await Promise.all([
    text('dashboard/index.html'), text('dashboard/dashboard.js'), text('dashboard/styles.css')
  ]);
  assert.equal([...html.matchAll(/<dialog[^>]+id="proxy-dialog"/gu)].length, 1);
  assert.match(html, /<dialog[^>]+id="proxy-dialog"[^>]+aria-labelledby="proxy-dialog-title"/u);
  for (const id of ['proxy-dialog-title', 'close-proxy', 'proxy-dialog-content']) {
    assert.match(html, new RegExp(`id="${id}"`, 'u'));
  }
  assert.match(source, /opener\.dataset\.proxySettings = profile\.id/u);
  assert.match(source, /openProfileProxy\(profile\.id\)/u);
  assert.doesNotMatch(source, /element\('details', 'proxy-disclosure proxy-settings'\)/u);
  assert.match(source, /element\('details', 'proxy-disclosure proxy-verification'\)/u);
  assert.match(source, /editor\.form\.dataset\.proxyPanel = 'settings'/u);
  assert.match(source, /editor\.ttlFields = element\('details'/u);
  assert.match(source, /\['none', 'static', 'dynamic'\]\.map/u);
  assert.match(source, /field\('username', 'proxy\.username', 'password'\)/u);
  assert.match(source, /field\('password', 'proxy\.password', 'password'\)/u);
  assert.match(source, /field\('extractUrl', 'proxy\.extractUrl', 'password'\)/u);
  assert.match(source, /'proxy\.test': '代理检测'/u);
  assert.match(source, /'proxy\.test': 'Check proxy'/u);
  assert.match(source, /'proxy\.egress': '出口 IP（最近检测）'/u);
  assert.match(source, /'proxy\.egress': 'Egress IP \(last observed\)'/u);
  assert.match(css, /\.proxy-disclosure > summary[^}]+min-height: 44px/u);
  assert.match(css, /\.proxy-source-options[^}]+flex-wrap: wrap/u);
  assert.match(source, /HTTP 支持访问 HTTPS 网页/u);
  for (const token of ["['until-invalid', 'proxy.untilInvalid']", "['generic', 'proxy.generic']", "['kookeey', 'Kookeey']", "['proxy-seller', 'Proxy-Seller']", "['youproxy', 'YouProxy']", "['abcproxy', 'ABCproxy']", "['ipv4', 'IPv4']", "['ipv6', 'IPv6']", "['ip2location', 'IP2Location']"]) {
    assert.ok(source.includes(token), `complete proxy forms must expose ${token}`);
  }
  assert.match(source, /重提 5 次/u);
  assert.match(source, /editor\.staticTest = button/u);
  assert.match(source, /proxyVerificationOpen\.set\(profile\.id, true\)/u);
  assert.doesNotMatch(source, /localStorage\.setItem\([^\n]*(?:proxy|address|extract|password)/iu);
});

class DashboardNode {
  constructor(tagName = 'div', ownerDocument = null) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.dataset = {};
    this.listeners = new Map();
    this.attributes = new Map();
    this.textContent = '';
    this.value = '';
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.isConnected = true;
    this.classList = {
      add: (...values) => { this.className = [...new Set([...this.className.split(' '), ...values])].join(' ').trim(); },
      remove: (...values) => { this.className = this.className.split(' ').filter((value) => !values.includes(value)).join(' '); },
      contains: (value) => this.className.split(' ').includes(value),
      toggle: (value, enabled) => {
        if (enabled ?? !this.classList.contains(value)) this.classList.add(value);
        else this.classList.remove(value);
      }
    };
  }

  append(...children) {
    for (const child of children) {
      child.remove?.();
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...children);
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  contains(node) { return node === this || this.children.some((child) => child.contains?.(node)); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(event, listener) {
    this.listeners.set(event, [...(this.listeners.get(event) || []), listener]);
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.tagName === selector) return child;
      const found = child.querySelector?.(selector);
      if (found) return found;
    }
    return null;
  }
  focus() {
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  reset() {}
  reportValidity() { return true; }
  showModal() { this.open = true; }
  close() {
    this.open = false;
    for (const listener of this.listeners.get('close') || []) listener({});
  }
}

function nodeText(node) {
  return [node.textContent, ...node.children.map(nodeText)].filter(Boolean).join('\n');
}

async function proxyDashboardHarness(profiles = [], responseFor) {
  const source = await text('dashboard/dashboard.js');
  const nodes = new Map();
  const calls = [];
  const storage = [];
  const clipboard = [];
  const context = {
    document: {
      documentElement: {},
      querySelector: (selector) => {
        if (!nodes.has(selector)) nodes.set(selector, new DashboardNode('div', context.document));
        return nodes.get(selector);
      },
      querySelectorAll: () => [],
      createElement: (tagName) => new DashboardNode(tagName, context.document),
      addEventListener() {}
    },
    window: { addEventListener() {} },
    navigator: { language: 'en', clipboard: { writeText: async (value) => clipboard.push(value) } },
    localStorage: { getItem: () => null, setItem: (...values) => storage.push(values) },
    Date, Intl, URL, AbortController,
    setTimeout: () => 1, clearTimeout() {},
    fetch: async (url, options) => {
      calls.push({ url, options, body: options.body ? JSON.parse(options.body) : undefined });
      const data = responseFor?.(url, options) ?? (url === '/v1/profiles' ? { profiles }
        : url === '/v1/tasks' ? { tasks: [] }
          : url === '/v1/status' ? {} : { profile: profiles[0] });
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => data };
    }
  };
  runInNewContext(`${source.slice(0, source.indexOf('const initialUrl = new URL(location.href);'))}\n` +
    'globalThis.harness = { state, ui, proxyEditors, proxyDialogState, proxyVerificationOpen, profileProxyBusy, proxyFailureMessage, profileProxyFacts, ensureProxyEditor, openProfileProxy, closeProfileProxy, splitProxyAddress, renderProxyEditor, renderProfiles, saveProfileProxy, testProfileProxy, copyProxyIp };', context);
  const app = context.harness;
  app.state.profiles = profiles;
  return { ...app, calls, storage, clipboard, nodes, document: context.document };
}

test('proxy cards show observed IP, actual known geography, stale state, and verification scope', async () => {
  const profile = {
    id: 'profile_one', name: 'One', state: 'closed',
    proxy: {
      enabled: true, source: 'dynamic', protocol: 'http', server: 'http://gateway.example:8000',
      policy: 'sticky', ttlMinutes: 1440, validUntil: new Date(Date.now() - 1).toISOString(),
      lastCheck: {
        status: 'ok', checkedAt: new Date().toISOString(), ip: '203.0.113.4',
        country: 'Example Country', countryCode: 'US', region: '', city: '', timeZone: 'America/New_York', timeZoneOffset: '-04:00', postalCode: '10001', language: 'en-US', isProxy: false, latitude: 40.7, longitude: -74, verification: 'proxy'
      }
    }
  };
  const app = await proxyDashboardHarness([profile]);
  const card = app.profileProxyFacts(profile);
  const copy = nodeText(card);
  assert.match(copy, /203\.0\.113\.4/u);
  assert.match(copy, /Example Country/u);
  assert.match(copy, /Check has expired/u);
  assert.match(copy, /Checked at/u);
  assert.match(copy, /America\/New_York/u);
  assert.match(copy, /-74 \/ 40\.7/u);
  assert.match(copy, /UTC offset\n-04:00/u);
  assert.match(copy, /Postal code\n10001/u);
  assert.match(copy, /Actual browser language\nen-US/u);
  assert.match(copy, /Lookup service proxy flag\nNo/u);
  assert.match(copy, /not egress IP/u);
  assert.match(copy, /not a browser egress verification/u);
  profile.proxy.validUntil = null;
  profile.proxy.lastCheck.verification = 'browser';
  profile.proxy.lastCheck.country = '';
  const browserCopy = nodeText(app.profileProxyFacts(profile));
  assert.match(browserCopy, /Browser egress verified/u);
  assert.match(browserCopy, /Country \/ territory\nUnknown/u);
  assert.doesNotMatch(browserCopy, /Example Country|Check has expired/u);
  profile.proxy.lastCheck.status = 'error';
  profile.proxy.lastCheck.ip = '';
  const failedCopy = nodeText(app.profileProxyFacts(profile));
  assert.match(failedCopy, /Proxy check failed/u);
  assert.doesNotMatch(failedCopy, /Browser egress verified|Proxy connected/u);
  assert.doesNotMatch(failedCopy, /America\/New_York|-74 \/ 40\.7/u);
});

test('closed-card IP summary uses only a tested exit and never substitutes a proxy gateway', async () => {
  const profile = { id: 'summary', name: 'Summary', state: 'closed', proxy: {
    enabled: true, source: 'static', protocol: 'http', server: 'http://gateway.example:8000',
    lastCheck: { status: 'ok', ip: '203.0.113.7', country: 'Example Country', city: 'Example City' }
  } };
  const app = await proxyDashboardHarness([profile]);
  const summary = () => app.profileProxyFacts(profile).children.find((node) => node.classList.contains('proxy-card-result')).textContent;
  assert.match(summary(), /203\.0\.113\.7/u);
  assert.match(summary(), /Example Country \/ Example City/u);
  assert.doesNotMatch(summary(), /gateway\.example/u);
  profile.proxy.validUntil = new Date(Date.now() - 1).toISOString();
  assert.match(summary(), /Expired/u);
  profile.proxy.lastCheck = { status: 'error', ip: '203.0.113.7', country: 'Example Country' };
  assert.match(summary(), /Proxy check failed/u);
  assert.doesNotMatch(summary(), /203\.0\.113\.7|Example Country|gateway\.example/u);
  profile.proxy.lastCheck = {};
  assert.match(summary(), /Not tested yet/u);
  assert.doesNotMatch(summary(), /gateway\.example/u);
});

test('proxy settings never read back saved secrets and preserve blank values for same-source updates', async () => {
  const profile = {
    id: 'profile_secret', name: 'Secret', state: 'closed',
    proxy: { enabled: true, source: 'dynamic', protocol: 'socks5', policy: 'sticky', ttlMinutes: 1440,
      hasExtractUrl: true, extractUrl: 'should-not-read', address: 'should-not-read' }
  };
  const app = await proxyDashboardHarness([profile]);
  const editor = app.ensureProxyEditor(profile);
  app.renderProxyEditor(profile.id);
  assert.equal(editor.ttlFields.open, false);
  assert.equal(editor.username.value, '');
  assert.equal(editor.password.value, '');
  assert.equal(editor.extractUrl.value, '');
  assert.equal(editor.extractUrl.required, false);
  assert.equal(editor.protocol.value, 'socks5');
  editor.ttl.value = '2';
  await app.saveProfileProxy(profile.id);
  const saved = app.calls.find((call) => call.options.method === 'PATCH');
  assert.deepEqual(saved.body, { proxy: { source: 'dynamic', protocol: 'socks5', ipFamily: 'auto', geoSource: 'ipwho', provider: 'generic', checkDuplicate: false, extractUrl: '', policy: 'sticky', ttlMinutes: 120 } });
  assert.equal(editor.extractUrl.value, '');
  assert.deepEqual(app.storage, []);

  profile.proxy = { enabled: true, source: 'static', protocol: 'http', host: 'gateway.example', port: 8000, hasCredentials: true };
  for (const node of editor.sources) node.checked = node.value === 'static';
  editor.protocol.value = 'http';
  editor.host.value = profile.proxy.host;
  editor.port.value = String(profile.proxy.port);
  await app.saveProfileProxy(profile.id);
  assert.deepEqual(app.calls.filter((call) => call.options.method === 'PATCH').at(-1).body,
    { proxy: { source: 'static', protocol: 'http', ipFamily: 'auto', geoSource: 'ipwho', host: 'gateway.example', port: 8000 } });

  editor.clearCredentials.checked = true;
  await app.saveProfileProxy(profile.id);
  assert.deepEqual(app.calls.filter((call) => call.options.method === 'PATCH').at(-1).body,
    { proxy: { source: 'static', protocol: 'http', ipFamily: 'auto', geoSource: 'ipwho', host: 'gateway.example', port: 8000, clearCredentials: true } });

  for (const node of editor.sources) node.checked = node.value === 'none';
  await app.saveProfileProxy(profile.id);
  assert.deepEqual(app.calls.filter((call) => call.options.method === 'PATCH').at(-1).body, { proxy: { source: 'none' } });
});

test('IP dialog retains draft controls across refresh while busy Profiles still allow read-only inspection', async () => {
  const profile = { id: 'profile_busy', name: 'Busy', state: 'closed', proxy: { enabled: true, source: 'static', protocol: 'http' } };
  const app = await proxyDashboardHarness([profile]);
  const editor = app.ensureProxyEditor(profile);
  app.openProfileProxy(profile.id);
  const dialog = app.nodes.get('#proxy-dialog');
  const content = app.nodes.get('#proxy-dialog-content');
  editor.host.value = 'draft.example';
  editor.username.value = 'local-draft-only';
  editor.dirty = true;
  app.renderProfiles();
  assert.equal(app.ensureProxyEditor(profile), editor);
  assert.equal(dialog.open, true);
  assert.equal(content.contains(editor.form), true);
  assert.equal(app.proxyDialogState.profileId, profile.id);
  assert.equal(editor.host.value, 'draft.example');
  assert.equal(editor.username.value, 'local-draft-only');
  for (const busy of [
    () => { profile.lease = { kind: 'task' }; },
    () => { profile.state = 'open'; },
    () => { app.state.tasks = [{ id: 'queued', profileId: profile.id, state: 'queued' }]; },
    () => { app.state.pending.add(`profile:${profile.id}`); }
  ]) {
    profile.lease = null;
    profile.state = 'closed';
    app.state.tasks = [];
    app.state.pending.clear();
    busy();
    assert.equal(app.profileProxyBusy(profile), true);
    app.closeProfileProxy();
    app.openProfileProxy(profile.id);
    assert.equal(dialog.open, true, 'busy Profiles must still expose their saved configuration');
    app.renderProxyEditor(profile.id);
    assert.equal(editor.fields.disabled, true);
    await app.saveProfileProxy(profile.id);
    await app.testProfileProxy(profile, 'proxy-test');
  }
  assert.equal(app.calls.length, 0);
  app.state.pending.clear();
  profile.lease = { kind: 'manual' };
  app.renderProxyEditor(profile.id);
  assert.equal(editor.fields.disabled, true);
  assert.equal(editor.save.disabled, true);
  await app.saveProfileProxy(profile.id);
  assert.equal(app.calls.length, 0);
});

test('IP dialog close detaches without requests, restores the current opener, and keeps drafts isolated by Profile', async () => {
  const profiles = [
    { id: 'one', name: 'One', state: 'closed', proxy: { enabled: true, source: 'static', protocol: 'http' } },
    { id: 'two', name: 'Two', state: 'closed', proxy: { enabled: true, source: 'dynamic', protocol: 'socks5', policy: 'until-invalid' } }
  ];
  const app = await proxyDashboardHarness(profiles);
  app.renderProfiles();
  const first = app.ensureProxyEditor(profiles[0]);
  const second = app.ensureProxyEditor(profiles[1]);
  const dialog = app.nodes.get('#proxy-dialog');
  const content = app.nodes.get('#proxy-dialog-content');
  assert.equal(first.opener.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(first.opener.disabled, false);
  assert.equal(first.ttlFields.open, false);
  app.openProfileProxy(profiles[0].id);
  assert.equal(dialog.open, true);
  assert.equal(content.contains(first.form), true);
  assert.equal(app.document.activeElement, app.ui.closeProxy, 'opening must explicitly focus a control inside the dialog');
  app.openProfileProxy(profiles[0].id);
  assert.equal(app.ensureProxyEditor(profiles[0]), first, 'reopening cannot create another Profile editor');
  assert.equal(content.children.length, 1);
  first.host.value = 'one-draft.example';
  first.password.value = 'one-local-secret';
  first.dirty = true;
  app.renderProfiles();
  assert.equal(content.contains(first.form), true, 'polling must never move the mounted form back to a card');
  assert.equal(app.ui.profiles.contains(first.form), false);
  assert.equal(first.host.value, 'one-draft.example');
  app.closeProfileProxy();
  assert.equal(dialog.open, false);
  assert.equal(content.children.length, 0);
  assert.equal(app.proxyDialogState.profileId, '');
  assert.equal(app.document.activeElement, first.opener, 'close must focus the opener in the current card DOM');
  app.openProfileProxy(profiles[1].id);
  assert.equal(content.contains(second.form), true);
  assert.equal(content.contains(first.form), false);
  assert.equal(second.password.value, '');
  second.extractUrl.value = 'https://fixture.example/two-draft';
  second.dirty = true;
  dialog.close();
  assert.equal(content.children.length, 0, 'the native close event, including Escape, must run the same detach path');
  assert.equal(app.document.activeElement, second.opener);
  app.openProfileProxy(profiles[0].id);
  assert.equal(first.host.value, 'one-draft.example');
  assert.equal(first.password.value, 'one-local-secret');
  assert.equal(second.extractUrl.value, 'https://fixture.example/two-draft');
  app.closeProfileProxy();
  assert.equal(app.calls.length, 0, 'opening and closing settings cannot save or extract');
  assert.deepEqual(app.storage, [], 'Profile drafts must stay in memory rather than localStorage');
});

test('a queued native close cannot detach or retarget a newly opened Profile dialog', async () => {
  const profiles = [
    { id: 'queued_one', name: 'One', state: 'closed', proxy: { enabled: true, source: 'static', protocol: 'http', host: 'one.example', port: 8001 } },
    { id: 'queued_two', name: 'Two', state: 'closed', proxy: { enabled: true, source: 'static', protocol: 'http', host: 'two.example', port: 8002 } }
  ];
  const app = await proxyDashboardHarness(profiles, (_url, options) => options.method === 'PATCH' ? { profile: profiles[1] } : undefined);
  app.renderProfiles();
  const first = app.ensureProxyEditor(profiles[0]);
  const second = app.ensureProxyEditor(profiles[1]);
  const dialog = app.ui.proxyDialog;
  const content = app.ui.proxyDialogContent;
  const queuedCloses = [];
  // Native close removes open synchronously, then queues close on the user interaction task source.
  dialog.close = () => {
    if (!dialog.open) return;
    dialog.open = false;
    queuedCloses.push(() => {
      for (const listener of dialog.listeners.get('close') || []) listener({});
    });
  };
  app.openProfileProxy(profiles[0].id);
  first.host.value = 'one-draft.example';
  first.password.value = 'one-local-secret';
  first.dirty = true;
  app.closeProfileProxy();
  assert.equal(dialog.open, false);
  assert.equal(queuedCloses.length, 1);
  app.openProfileProxy(profiles[1].id);
  second.host.value = 'two-draft.example';
  second.password.value = 'two-local-secret';
  second.dirty = true;
  second.host.focus();
  queuedCloses.shift()();
  assert.equal(dialog.open, true);
  assert.equal(app.proxyDialogState.profileId, profiles[1].id, 'the old close must not clear the current Profile');
  assert.equal(dialog.dataset.profileId, profiles[1].id);
  assert.equal(content.contains(second.form), true);
  assert.equal(content.contains(first.form), false);
  assert.equal(second.form.dataset.profileId, profiles[1].id);
  assert.equal(second.form.contains(second.save), true, 'the save control must still belong to the mounted second form');
  assert.equal(second.host.value, 'two-draft.example');
  assert.equal(second.password.value, 'two-local-secret');
  assert.equal(first.host.value, 'one-draft.example');
  assert.equal(first.password.value, 'one-local-secret');
  assert.equal(app.document.activeElement, second.host, 'an obsolete close cannot move focus to an opener');
  assert.equal(app.calls.length, 0, 'the close/open transition cannot save or extract');
  let prevented = false;
  for (const listener of second.form.listeners.get('submit') || []) listener({ preventDefault: () => { prevented = true; } });
  await new Promise(setImmediate);
  assert.equal(prevented, true);
  const writes = app.calls.filter((call) => ['PATCH', 'POST'].includes(call.options.method));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, `/v1/profiles/${profiles[1].id}`);
  assert.equal(writes[0].body.proxy.host, 'two-draft.example');
  assert.equal(writes[0].body.proxy.password, 'two-local-secret');
  assert.equal(first.password.value, 'one-local-secret', 'saving the second Profile cannot clear the first draft');
  app.closeProfileProxy();
  assert.equal(queuedCloses.length, 1);
  queuedCloses.shift()();
  assert.equal(dialog.open, false);
  assert.equal(app.proxyDialogState.profileId, '');
  assert.equal(content.children.length, 0);
  assert.equal(app.document.activeElement, second.opener, 'a current queued close still restores its own opener');
  assert.equal(app.calls.filter((call) => ['PATCH', 'POST'].includes(call.options.method)).length, 1);
});

test('IP dialog follows the selected Profile name and language, and closes when that Profile is deleted', async () => {
  const profile = { id: 'gone', name: 'Original', state: 'closed', proxy: { enabled: true, source: 'static', protocol: 'http' } };
  const app = await proxyDashboardHarness([profile]);
  app.renderProfiles();
  app.openProfileProxy(profile.id);
  const editor = app.ensureProxyEditor(profile);
  assert.match(app.ui.proxyDialogTitle.textContent, /Original/u);
  profile.name = 'Renamed';
  app.state.language = 'zh-CN';
  app.renderProfiles();
  assert.match(app.ui.proxyDialogTitle.textContent, /Renamed/u);
  assert.doesNotMatch(app.ui.proxyDialogTitle.textContent, /Original/u);
  assert.equal(app.ui.proxyDialogContent.contains(editor.form), true);
  app.state.profiles = [];
  app.renderProfiles();
  assert.equal(app.ui.proxyDialog.open, false);
  assert.equal(app.proxyDialogState.profileId, '');
  assert.equal(app.ui.proxyDialogContent.children.length, 0);
  assert.equal(app.proxyEditors.has(profile.id), false);
  await app.saveProfileProxy(profile.id);
  assert.equal(app.calls.length, 0, 'a deleted Profile cannot be saved through the old editor');
});

test('clean IP forms follow external public configuration changes but polling preserves dirty drafts', async () => {
  const profile = { id: 'sync', name: 'Sync', state: 'closed', proxy: { enabled: false, source: 'none' } };
  const app = await proxyDashboardHarness([profile]);
  const editor = app.ensureProxyEditor(profile);
  profile.proxy = { enabled: true, source: 'static', protocol: 'socks5', host: 'new.example', port: 1080, hasCredentials: true };
  app.renderProfiles();
  assert.equal(editor.sources.find((node) => node.checked).value, 'static');
  assert.equal(editor.protocol.value, 'socks5');
  assert.equal(editor.host.value, 'new.example');
  assert.equal(editor.port.value, '1080');
  assert.equal(editor.username.value, '');
  editor.host.value = 'my-draft.example';
  editor.dirty = true;
  profile.proxy = { enabled: true, source: 'dynamic', protocol: 'http', hasExtractUrl: true };
  app.renderProfiles();
  assert.equal(editor.sources.find((node) => node.checked).value, 'static');
  assert.equal(editor.host.value, 'my-draft.example');
  assert.equal(editor.username.value, '');
});

test('availability-based extraction is separate from legacy time reuse and sends provider, family, lookup, and duplicate settings', async () => {
  const profile = { id: 'rules', name: 'Rules', state: 'closed', proxy: {
    enabled: true, source: 'dynamic', protocol: 'socks5', provider: 'kookeey', policy: 'until-invalid',
    ipFamily: 'ipv4', geoSource: 'ipwho', checkDuplicate: true, ttlMinutes: 1440, hasExtractUrl: true
  } };
  const app = await proxyDashboardHarness([profile]);
  const editor = app.ensureProxyEditor(profile);
  app.renderProxyEditor(profile.id);
  assert.equal(editor.policy.value, 'until-invalid');
  assert.equal(editor.ttl.value, '24');
  assert.equal(editor.ttlFields.hidden, false);
  assert.equal(editor.ttlFields.tagName, 'details');
  assert.equal(editor.ttlFields.open, false, 'maximum reuse must start in collapsed advanced settings');
  assert.equal(editor.checkDuplicate.checked, true);
  assert.equal(editor.provider.value, 'kookeey');
  assert.match(editor.policyNote.textContent, /Check the old route/u);
  editor.provider.value = 'abcproxy';
  editor.ipFamily.value = 'ipv6';
  editor.geoSource.value = 'ip2location';
  editor.ttl.value = '18';
  editor.dirty = true;
  await app.saveProfileProxy(profile.id);
  assert.deepEqual(app.calls.find((call) => call.options.method === 'PATCH').body, { proxy: {
    source: 'dynamic', protocol: 'socks5', ipFamily: 'ipv6', geoSource: 'ip2location', provider: 'abcproxy',
    checkDuplicate: true, extractUrl: '', policy: 'until-invalid', ttlMinutes: 1080
  } });
  editor.policy.value = 'sticky';
  app.renderProxyEditor(profile.id);
  assert.match(editor.policyNote.textContent, /Legacy time-based reuse/u);
  editor.policy.value = 'open';
  app.renderProxyEditor(profile.id);
  assert.equal(editor.ttlFields.hidden, true);
  assert.match(editor.policyNote.textContent, /every new browser session/u);
});

test('save-and-test uses the PATCH public Profile even when an in-flight refresh still contains the old source', async () => {
  const oldProfile = { id: 'race', name: 'Race', state: 'closed', proxy: {
    enabled: true, source: 'static', protocol: 'http', host: 'old.example', port: 8000
  } };
  const savedProfile = { ...oldProfile, proxy: { enabled: true, source: 'dynamic', protocol: 'http', provider: 'generic',
    ipFamily: 'auto', geoSource: 'ipwho', policy: 'until-invalid', checkDuplicate: false, ttlMinutes: 1440, hasExtractUrl: true } };
  let finishOldRead;
  const app = await proxyDashboardHarness([oldProfile], (_url, options) => {
    if (options.method === 'PATCH') {
      finishOldRead();
      return { ok: true, profile: savedProfile };
    }
    return undefined;
  });
  const editor = app.ensureProxyEditor(oldProfile);
  for (const node of editor.sources) node.checked = node.value === 'dynamic';
  editor.policy.value = 'until-invalid';
  editor.extractUrl.value = 'https://fixture.example/extract';
  editor.dirty = true;
  app.state.refreshPromise = new Promise((resolve) => {
    finishOldRead = () => { app.state.profiles = [oldProfile]; resolve(); };
  });
  await app.saveProfileProxy(oldProfile.id, { action: 'proxy-rotate' });
  assert.equal(app.calls.filter((call) => call.options.method === 'POST').length, 1);
  assert.deepEqual(app.calls.find((call) => call.options.method === 'POST').body, { action: 'proxy-rotate' });
  assert.equal(app.state.profiles[0].proxy.source, 'dynamic');
  assert.equal(editor.sources.find((node) => node.checked).value, 'dynamic');
  assert.equal(editor.extractUrl.value, '');
});

test('copy exit IP uses only the observed public IP and missing metadata stays unknown', async () => {
  const profile = { id: 'copy', name: 'Copy', state: 'closed', proxy: { enabled: true, source: 'static', lastCheck: { status: 'ok', ip: '203.0.113.8', verification: 'proxy' } } };
  const app = await proxyDashboardHarness([profile]);
  await app.copyProxyIp(profile.proxy.lastCheck.ip);
  await app.copyProxyIp('');
  assert.deepEqual(app.clipboard, ['203.0.113.8']);
  const copy = nodeText(app.profileProxyFacts(profile));
  assert.match(copy, /Postal code\nUnknown/u);
  assert.match(copy, /Actual browser language\nUnknown/u);
  assert.doesNotMatch(copy, /Lookup service proxy flag/u);
  assert.match(app.proxyFailureMessage({ code: 'PROXY_CACHE_REQUIRED' }), /Test extraction first/u);
  assert.match(app.proxyFailureMessage({ code: 'PROXY_TEST_TIMEOUT' }), /exit is unconfirmed/u);
  assert.doesNotMatch(app.proxyFailureMessage({ code: 'PROXY_TEST_TIMEOUT' }), /broken|bad IP/u);
});

test('proxy host auto-splits combined addresses and URLs without putting credentials in public host', async () => {
  const profile = { id: 'split', name: 'Split', state: 'closed' };
  const app = await proxyDashboardHarness([profile]);
  const editor = app.ensureProxyEditor(profile);
  editor.host.value = 'gateway.example:8000:fixture-user:p:a:ss';
  assert.equal(app.splitProxyAddress(editor), true);
  assert.equal(editor.host.value, 'gateway.example');
  assert.equal(editor.port.value, '8000');
  assert.equal(editor.username.value, 'fixture-user');
  assert.equal(editor.password.value, 'p:a:ss');
  editor.host.value = 'socks5://user%3Aname:secret%40pass@[2001:db8::1]:1080';
  assert.equal(app.splitProxyAddress(editor), true);
  assert.equal(editor.host.value, '2001:db8::1');
  assert.equal(editor.protocol.value, 'socks5');
  assert.equal(editor.username.value, 'user:name');
  assert.equal(editor.password.value, 'secret@pass');
  editor.host.value = 'https://bad.example/path';
  assert.equal(app.splitProxyAddress(editor), false);
  assert.doesNotMatch(nodeText(editor.error), /bad\.example/u);
  assert.deepEqual(app.storage, []);
});

test('manual proxy tests and dynamic rotation use scoped Manager actions, then refresh', async () => {
  const profile = { id: 'profile/actions', name: 'Actions', state: 'closed', proxy: { enabled: true, source: 'dynamic' } };
  const app = await proxyDashboardHarness([profile]);
  await app.testProfileProxy(profile, 'proxy-test');
  await app.testProfileProxy(profile, 'proxy-rotate');
  await app.testProfileProxy(profile, 'proxy-test', { cachedOnly: true });
  const mutations = app.calls.filter((call) => call.options.method === 'POST');
  assert.deepEqual(mutations.map((call) => [call.url, call.body]), [
    ['/v1/profiles/profile%2Factions/actions', { action: 'proxy-test' }],
    ['/v1/profiles/profile%2Factions/actions', { action: 'proxy-rotate' }],
    ['/v1/profiles/profile%2Factions/actions', { action: 'proxy-test', cachedOnly: true }]
  ]);
  assert.equal(app.calls.filter((call) => call.url === '/v1/profiles').length, 3);
  profile.proxy.source = 'static';
  await app.testProfileProxy(profile, 'proxy-rotate');
  assert.equal(app.calls.filter((call) => call.options.method === 'POST').length, 3);
});
