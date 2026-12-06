import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { VERSION } from '../src/contracts.mjs';
import {
  PROFILE_CLOSE_REQUEST_TIMEOUT_MS,
  PROFILE_OPEN_REQUEST_TIMEOUT_MS,
  SESSION_OPERATION_GET_REQUEST_TIMEOUT_MS,
  SESSION_OPERATION_POST_REQUEST_TIMEOUT_MS,
  SESSION_OPERATION_TOTAL_TIMEOUT_MS,
  SESSION_TRANSFER_REQUEST_TIMEOUT_MS
} from '../extension/operation-timeouts.js';
import { TASK_SERVICE_DEADLINES } from '../src/runtime/task-service.mjs';

const root = new URL('../', import.meta.url);

async function text(path) {
  return readFile(new URL(path, root), 'utf8');
}

test('extension is a minimal Manifest V3 control plane', async () => {
  const manifest = JSON.parse(await text('extension/manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, '119');
  assert.equal(manifest.version, VERSION);
  assert.equal(manifest.background.service_worker, 'service-worker.js');
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.equal('content_scripts' in manifest, false);
  assert.equal('devtools_page' in manifest, false);
  assert.deepEqual(new Set(manifest.permissions), new Set(['activeTab', 'cookies', 'scripting', 'storage']));
  assert.deepEqual(new Set(manifest.host_permissions), new Set([
    'http://127.0.0.1/*',
    'http://*/*',
    'https://*/*'
  ]));
  assert.equal('optional_host_permissions' in manifest, false);
});

test('session transfer requires the popup user gesture and captures the selected site family', async () => {
  const [popup, worker, transfer, pageState] = await Promise.all([
    text('extension/popup.js'),
    text('extension/service-worker.js'),
    text('extension/session-transfer.js'),
    text('extension/page-state.js')
  ]);
  const source = `${popup}\n${worker}\n${transfer}\n${pageState}`;
  assert.match(popup, /syncSession\.addEventListener\('click', afterInitialize\(\(\) => syncCurrentSite\(\)\)\)/);
  assert.match(popup, /type: 'start-login-sync'/);
  assert.match(worker, /message\?\.type === 'start-login-sync'/);
  assert.match(worker, /LOGIN_SYNC_JOB_KEY/);
  assert.doesNotMatch(source, /chrome\.permissions\.(?:request|remove|contains)/);
  assert.match(worker, /getAllCookiesIncludingPartitions\(\{\s*url: site\.url\.href/);
  assert.match(worker, /getAllCookiesIncludingPartitions\(\{\s*domain: scopeDomain/);
  assert.match(worker, /chrome\.cookies\.getAll\(\{ \.\.\.details, partitionKey: \{\} \}\)/);
  assert.match(worker, /catch \{\s*return ordinary;\s*\}/);
  assert.match(worker, /hasValidCookiePartition\(cookie\)/);
  assert.match(worker, /\['http:', 'https:'\]\.includes\(partition\.protocol\)/);
  assert.match(worker, /partition\.origin === topLevelSite/);
  assert.match(worker, /chrome\.cookies\.getAllCookieStores\(\)/);
  assert.match(worker, /chrome\.scripting\.executeScript/);
  assert.match(worker, /fetchAndVerifyManagerIdentity/);
  assert.match(transfer, /await verifyManagerIdentity\(\)/);
  assert.match(transfer, /current = assertUnchanged\(selected, await inspectActiveSite\(\)\)/);
  assert.match(transfer, /readCookies\(current\)/);
  assert.match(transfer, /origin: selected\.url\.origin/);
  assert.match(transfer, /scopeDomain:/);
  assert.match(worker, /hostOnly: Boolean\(cookie\.hostOnly\)/);
  assert.match(worker, /session: Boolean\(cookie\.session\)/);
  assert.match(worker, /mapped\.expirationDate = cookie\.expirationDate/);
  assert.match(transfer, /tabUrl: selected\.url\.origin/);
  assert.match(pageState, /sessionStorage/);
  assert.match(pageState, /indexedDB\.databases/);
  assert.match(popup, /Cookie 已过期/);
  assert.match(popup, /expandedLoginProfiles/);
  assert.match(popup, /details\.open = expandedLoginProfiles\.has\(profile\.id\)/);
  assert.match(popup, /loginSitesUnreadable/);
  assert.match(popup, /earliestExpiryAt/);
  assert.match(popup, /syncCurrentSite\(profile\.id, site\)/);
  assert.match(popup, /expectedScopeDomain = pending\.scopeDomain/);
  assert.match(popup, /\.\.\.\(expectedScopeDomain \? \{ expectedScopeDomain \} : \{\}\)/);
  assert.match(worker, /readSiteCookies\(site, job\.expectedScopeDomain\)/);
  assert.match(worker, /expectedScopeDomain = normalizeExpectedScope\(message\.expectedScopeDomain, selected\)/);
  assert.match(worker, /\.\.\.\(expectedScopeDomain \? \{ expectedScopeDomain \} : \{\}\)/);
  assert.match(worker, /site: safeJobSite\(\{ tabId: selected\.tabId, url: selected\.url\.href \}\)/);
  assert.match(worker, /url: site\.url\.origin/);
  assert.match(worker, /\[chrome\.storage\.local, chrome\.storage\.session\]/);
  assert.match(worker, /LOGIN_SYNC_OUTCOME_UNKNOWN/);
  assert.match(popup, /document\.createElement\('details'\)/);
  assert.match(popup, /timeoutMs: shouldOpen \? PROFILE_OPEN_REQUEST_TIMEOUT_MS : PROFILE_CLOSE_REQUEST_TIMEOUT_MS/);
  assert.match(worker, /'Idempotency-Key': job\.id/);
  assert.match(worker, /stage: 'polling_manager'/);
  assert.match(worker, /SESSION_OPERATION_POST_REQUEST_TIMEOUT_MS/);
  assert.match(worker, /SESSION_OPERATION_GET_REQUEST_TIMEOUT_MS/);
  assert.doesNotMatch(source, /登录态已同步并验证/);
  assert.match(worker, /\/session`/);
  assert.doesNotMatch(source, /chrome\.storage\.local\.set\(\{[^}]*cookies/is);
  assert.doesNotMatch(source, /console\.(?:log|info|debug|warn|error)/);
});

test('extension request deadlines exceed every corresponding Manager operation deadline', () => {
  const forcedShutdownMs = TASK_SERVICE_DEADLINES.profileCloseMs +
    (2 * TASK_SERVICE_DEADLINES.profileKillGraceMs);
  assert.ok(
    PROFILE_OPEN_REQUEST_TIMEOUT_MS > TASK_SERVICE_DEADLINES.profileOpenMs + forcedShutdownMs
  );
  assert.ok(PROFILE_CLOSE_REQUEST_TIMEOUT_MS > forcedShutdownMs);
  assert.ok(
    SESSION_TRANSFER_REQUEST_TIMEOUT_MS >
    TASK_SERVICE_DEADLINES.sessionImportWorstCaseMs
  );
  assert.ok(SESSION_OPERATION_POST_REQUEST_TIMEOUT_MS < 30_000);
  assert.ok(SESSION_OPERATION_GET_REQUEST_TIMEOUT_MS < 30_000);
  assert.ok(SESSION_OPERATION_TOTAL_TIMEOUT_MS < 5 * 60_000);
});

test('extension pairing requires a Manager-authorized one-time code', async () => {
  const [html, source, identitySource, worker] = await Promise.all([
    text('extension/popup.html'),
    text('extension/popup.js'),
    text('extension/manager-identity.js'),
    text('extension/service-worker.js')
  ]);
  assert.match(html, /id="pairing-code"/);
  assert.match(html, /maxlength="96"/);
  assert.match(source, /X-Taskmaster-Pairing-Code/);
  assert.match(source, /pairingCode/);
  assert.match(worker, /fetchAndVerifyManagerIdentity/);
  assert.match(identitySource, /trustedManagerFetch/);
  assert.match(identitySource, /Authorization: `Bearer \$\{token\}`/);
  assert.match(worker, /TRUSTED_CONTEXTS/);
  assert.match(source, /trustedManagerIdentity/);
  assert.doesNotMatch(source, /url\.hash = `token=/);
});

test('extension contains no webpage automation surface', async () => {
  const files = await Promise.all([
    text('extension/popup.js'),
    text('extension/service-worker.js'),
    text('extension/manifest.json')
  ]);
  const source = files.join('\n');
  for (const forbidden of [
    /chrome\.debugger/,
    /document\.querySelector\([^)]*\)\.click/,
    /dispatchEvent/,
    /MouseEvent/,
    /KeyboardEvent/,
    /Input\.dispatch/,
    /tabs\.update/,
    /eval\(/,
    /new Function/
  ]) {
    assert.doesNotMatch(source, forbidden);
  }
});

test('popup exposes pairing, profile controls, behavior modes, session sync, and dashboard', async () => {
  const html = await text('extension/popup.html');
  for (const id of [
    'discover-manager',
    'pairing-code',
    'pair-extension',
    'create-profile',
    'profile-list',
    'session-profile',
    'sync-session',
    'open-dashboard'
  ]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  for (const mode of ['fast', 'human', 'adaptive']) assert.match(html, new RegExp(`value="${mode}"`));
  assert.match(html, /id="new-profile-headless"/);
  assert.match(html, /<script type="module" src="popup\.js"><\/script>/);
});

test('dashboard manages profiles and tasks with refresh, cancel, and same-origin results', async () => {
  const [html, source] = await Promise.all([
    text('dashboard/index.html'),
    text('dashboard/dashboard.js')
  ]);
  assert.match(html, /id="profiles"/);
  assert.match(html, /id="tasks"/);
  assert.match(html, /id="profile-headless"/);
  assert.match(html, /id="task-result-dialog"/);
  assert.match(source, /request\('\/v1\/profiles'/);
  assert.match(source, /request\('\/v1\/tasks'/);
  assert.match(source, /\/cancel`/);
  assert.match(source, /setInterval\(\(\) => void refresh\(\), 5000\)/);
  assert.match(source, /url\.origin === location\.origin/);
  assert.match(source, /showTaskResult\(task\)/);
  assert.match(source, /sessionStorage\.setItem\(TOKEN_KEY/);
  assert.match(source, /history\.replaceState/);
  assert.doesNotMatch(source, /localStorage\.(?:setItem|getItem)/);
  assert.match(source, /login-sites/);
  assert.match(source, /Cookie 已过期/);
  assert.match(source, /earliestExpiryAt/);
  assert.match(source, /loginSitesUnreadable/);
  assert.doesNotMatch(source, /console\.(?:log|info|debug|warn|error)/);
});
