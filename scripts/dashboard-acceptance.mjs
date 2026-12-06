#!/usr/bin/env node
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD = path.join(ROOT, 'dashboard');
const reportPath = process.env.TASKMASTER_DASHBOARD_REPORT
  ? path.resolve(process.env.TASKMASTER_DASHBOARD_REPORT)
  : null;
const screenshotPath = process.env.TASKMASTER_DASHBOARD_SCREENSHOT
  ? path.resolve(process.env.TASKMASTER_DASHBOARD_SCREENSHOT)
  : null;
const activeTasksScreenshotPath = screenshotPath
  ? path.join(path.dirname(screenshotPath), `${path.basename(screenshotPath, path.extname(screenshotPath))}-active.png`)
  : null;
const profilesScreenshotPath = screenshotPath
  ? path.join(
      path.dirname(screenshotPath),
      `${path.basename(screenshotPath, path.extname(screenshotPath))}-profiles${path.extname(screenshotPath) || '.png'}`
    )
  : null;
const cleanupScreenshotPaths = screenshotPath ? Object.fromEntries(['desktop', 'mobile', 'result'].map((view) => [view,
  path.join(path.dirname(screenshotPath), `${path.basename(screenshotPath, path.extname(screenshotPath))}-cleanup-${view}.png`)
])) : null;
const packageJson = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));

function now() {
  return new Date().toISOString();
}

function ago(milliseconds) {
  return new Date(Date.now() - milliseconds).toISOString();
}

function clone(value) {
  return structuredClone(value);
}

function json(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(`${JSON.stringify(body)}\n`);
}

async function bodyFrom(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml; charset=utf-8';
  return 'text/javascript; charset=utf-8';
}

function taskFixture(id, values = {}) {
  return {
    id,
    title: values.title || id,
    state: values.state || 'running',
    profileId: values.profileId || 'profile_work',
    profileName: values.profileName || 'Work',
    createdAt: values.createdAt || ago(120_000),
    startedAt: values.startedAt || ago(115_000),
    updatedAt: values.updatedAt || ago(2_000),
    progress: values.progress || { current: 1, total: 10, message: 'Working' },
    ...values
  };
}

const tasks = new Map([
  ['task_running', taskFixture('task_running', {
    title: 'Collect 20 pages',
    progress: { current: 7, total: 20, message: 'Reading page 8' }
  })],
  ['task_waiting', taskFixture('task_waiting', {
    title: 'Review open-ended feed',
    state: 'waiting',
    canResume: true,
    profileId: 'profile_busy',
    profileName: 'Busy',
    progress: { current: 31, message: 'Waiting before the next request' }
  })],
  ['task_finished', taskFixture('task_finished', {
    title: 'Finished sample',
    state: 'finished',
    endedAt: ago(15_000),
    progress: { current: 4, total: 4, message: 'All four items written' }
  })]
]);

let profiles = [
  {
    id: 'profile_work',
    name: 'Work',
    isDefault: true,
    state: 'closed',
    createdAt: ago(86_400_000),
    updatedAt: ago(120_000),
    lastUsedAt: ago(120_000)
  },
  {
    id: 'profile_busy',
    name: 'Busy',
    isDefault: false,
    state: 'in_use',
    createdAt: ago(3_600_000),
    updatedAt: ago(2_000),
    lastUsedAt: ago(2_000)
  }
];

const calls = {
  requests: [],
  taskActions: [],
  taskDeletes: [],
  profileActions: [],
  profileDeletes: [],
  profileCreates: [],
  profileRenames: [],
  defaultChanges: [],
  cleanup: []
};
const cleanupBehavior = { failPreview: false, failExecution: false, partial: false, historicalOutputPresent: true };
const cleanupSizes = { 'browser-cache': 1024 * 1024, 'temporary-files': 64 * 1024, 'task-output': 5 * 1024 * 1024 };

function taskById(id) {
  const task = tasks.get(id);
  if (!task) return null;
  return task;
}

function profileById(id) {
  return profiles.find((profile) => profile.id === id) || null;
}

async function handler(request, response) {
  const url = new URL(request.url, 'http://127.0.0.1');
  const pathname = decodeURIComponent(url.pathname);
  calls.requests.push({ method: request.method, pathname });

  const staticFiles = new Map([
    ['/dashboard', 'index.html'],
    ['/dashboard/', 'index.html'],
    ['/dashboard/index.html', 'index.html'],
    ['/dashboard/styles.css', 'styles.css'],
    ['/dashboard/dashboard.js', 'dashboard.js'],
    ['/dashboard/npc-logo.svg', 'npc-logo.svg'],
    ['/dashboard/npc-mark.svg', 'npc-mark.svg']
  ]);
  if (request.method === 'GET' && staticFiles.has(pathname)) {
    const relative = staticFiles.get(pathname);
    const source = await readFile(path.join(DASHBOARD, relative));
    response.writeHead(200, {
      'content-type': contentType(relative),
      'cache-control': 'no-store'
    });
    response.end(source);
    return;
  }

  if (request.method === 'GET' && pathname === '/v1/status') {
    json(response, 200, {
      ok: true,
      version: packageJson.version,
      defaultProfileId: profiles.find((profile) => profile.isDefault)?.id || null
    });
    return;
  }
  if (request.method === 'GET' && pathname === '/v1/tasks') {
    json(response, 200, { tasks: clone([...tasks.values()]) });
    return;
  }
  if (request.method === 'GET' && pathname === '/v1/profiles') {
    json(response, 200, {
      profiles: clone(profiles),
      defaultProfileId: profiles.find((profile) => profile.isDefault)?.id || null
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/v1/cleanup') {
    const body = await bodyFrom(request);
    calls.cleanup.push(clone(body));
    assert.deepEqual(Object.keys(body).sort(), ['categories', 'preview']);
    assert.ok(Array.isArray(body.categories) && body.categories.length > 0);
    assert.ok(body.categories.every((category) => Object.hasOwn(cleanupSizes, category)));
    if (body.preview && cleanupBehavior.failPreview) {
      cleanupBehavior.failPreview = false;
      json(response, 409, { error: { code: 'CLEANUP_BUSY', message: 'Cleanup is busy. Retry preview.' } });
      return;
    }
    if (!body.preview && cleanupBehavior.failExecution) {
      cleanupBehavior.failExecution = false;
      json(response, 500, { error: { code: 'CLEANUP_FAILED', message: 'Fixture cleanup interrupted.' } });
      return;
    }
    if (!body.preview && body.categories.includes('task-output')) cleanupBehavior.historicalOutputPresent = false;
    const categories = body.categories.map((id) => ({
      id, bytes: cleanupSizes[id] / (body.preview ? 1 : 2), files: body.preview ? 4 : 2
    }));
    json(response, 200, {
      ok: true, preview: body.preview,
      bytes: categories.reduce((total, category) => total + category.bytes, 0),
      files: categories.reduce((total, category) => total + category.files, 0), categories,
      skipped: [
        { kind: 'task', id: 'task_waiting', name: 'Review open-ended feed', reason: 'TASK_ACTIVE_OR_CLEANUP_UNCONFIRMED' },
        { kind: 'profile', id: 'profile_busy', name: 'Busy', reason: 'PROFILE_BUSY' }
      ],
      failed: cleanupBehavior.partial ? [{ kind: 'task', id: 'task_finished', name: 'Finished sample', reason: 'File is busy' }] : []
    });
    return;
  }

  const taskMatch = pathname.match(/^\/v1\/tasks\/([^/]+)$/u);
  if (request.method === 'GET' && taskMatch) {
    const task = taskById(taskMatch[1]);
    if (!task) json(response, 404, { error: { code: 'TASK_NOT_FOUND', message: 'Task not found' } });
    else json(response, 200, { task: clone(task) });
    return;
  }

  const taskActionMatch = pathname.match(/^\/v1\/tasks\/([^/]+)\/actions$/u);
  if (request.method === 'POST' && taskActionMatch) {
    const task = taskById(taskActionMatch[1]);
    if (!task) {
      json(response, 404, { error: { code: 'TASK_NOT_FOUND', message: 'Task not found' } });
      return;
    }
    const body = await bodyFrom(request);
    calls.taskActions.push({ id: task.id, action: body.action });
    if (body.action === 'stop') {
      task.state = 'stopped';
      task.canResume = true;
      task.progress.message = 'Stopped after the current unit';
    } else if (body.action === 'resume') {
      task.state = 'running';
      task.canResume = false;
      task.progress.message = 'Continuing from saved progress';
    } else {
      json(response, 400, { error: { code: 'INVALID_ACTION', message: 'Unsupported task action' } });
      return;
    }
    task.updatedAt = now();
    json(response, 200, { task: clone(task) });
    return;
  }

  if (request.method === 'DELETE' && taskMatch) {
    const task = taskById(taskMatch[1]);
    if (!task) {
      json(response, 200, { deleted: true, id: taskMatch[1] });
      return;
    }
    const live = !['finished', 'stopped', 'error'].includes(task.state);
    calls.taskDeletes.push({ id: task.id, stoppedLiveTask: live });
    tasks.delete(task.id);
    json(response, 200, { deleted: true, id: task.id, stoppedLiveTask: live });
    return;
  }

  if (request.method === 'POST' && pathname === '/v1/profiles') {
    const body = await bodyFrom(request);
    if (!body.name?.trim()) {
      json(response, 400, { error: { code: 'INVALID_PROFILE_NAME', message: 'Profile name is required' } });
      return;
    }
    const id = `profile_${profiles.length + 1}`;
    const profile = {
      id,
      name: body.name.trim(),
      isDefault: profiles.length === 0,
      state: 'closed',
      createdAt: now(),
      updatedAt: now(),
      lastUsedAt: null
    };
    profiles.push(profile);
    calls.profileCreates.push(clone(body));
    json(response, 201, { profile: clone(profile) });
    return;
  }

  const profileMatch = pathname.match(/^\/v1\/profiles\/([^/]+)$/u);
  if (request.method === 'PATCH' && profileMatch) {
    const profile = profileById(profileMatch[1]);
    if (!profile) {
      json(response, 404, { error: { code: 'PROFILE_NOT_FOUND', message: 'Profile not found' } });
      return;
    }
    const body = await bodyFrom(request);
    if (typeof body.name === 'string') {
      const name = body.name.trim();
      if (!name || name.length > 80) {
        json(response, 400, { error: { code: 'INVALID_PROFILE_NAME', message: 'A name of 1–80 characters is required' } });
        return;
      }
      if (profiles.some((candidate) => candidate.id !== profile.id && candidate.name.toLowerCase() === name.toLowerCase())) {
        json(response, 409, { error: { code: 'PROFILE_NAME_EXISTS', message: 'Profile name already exists' } });
        return;
      }
      profile.name = name;
      profile.updatedAt = now();
      calls.profileRenames.push({ id: profile.id, name });
      json(response, 200, { profile: clone(profile) });
      return;
    }
    if (body.isDefault !== true) {
      json(response, 400, { error: { code: 'INVALID_PROFILE_PATCH', message: 'Only name and isDefault are supported' } });
      return;
    }
    for (const candidate of profiles) candidate.isDefault = candidate.id === profile.id;
    calls.defaultChanges.push(profile.id);
    json(response, 200, { profile: clone(profile) });
    return;
  }

  const profileActionMatch = pathname.match(/^\/v1\/profiles\/([^/]+)\/actions$/u);
  if (request.method === 'POST' && profileActionMatch) {
    const profile = profileById(profileActionMatch[1]);
    if (!profile) {
      json(response, 404, { error: { code: 'PROFILE_NOT_FOUND', message: 'Profile not found' } });
      return;
    }
    const body = await bodyFrom(request);
    if (!['open', 'close'].includes(body.action)) {
      json(response, 400, { error: { code: 'INVALID_ACTION', message: 'Unsupported Profile action' } });
      return;
    }
    profile.state = body.action === 'open' ? 'open' : 'closed';
    profile.updatedAt = now();
    calls.profileActions.push({ id: profile.id, action: body.action });
    json(response, 200, { profile: clone(profile) });
    return;
  }

  if (request.method === 'DELETE' && profileMatch) {
    const profile = profileById(profileMatch[1]);
    if (!profile) {
      json(response, 200, { deleted: true, id: profileMatch[1] });
      return;
    }
    const busy = profile.state === 'in_use';
    for (const task of [...tasks.values()]) {
      if (task.profileId === profile.id) tasks.delete(task.id);
    }
    profiles = profiles.filter((candidate) => candidate.id !== profile.id);
    if (profile.isDefault && profiles.length) profiles[0].isDefault = true;
    calls.profileDeletes.push({ id: profile.id, stoppedLiveTask: busy });
    json(response, 200, { deleted: true, id: profile.id, stoppedLiveTask: busy });
    return;
  }

  json(response, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function waitUntil(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function checkProxyDialog(page, checks) {
  const dialog = page.locator('#proxy-dialog');
  const content = dialog.locator('#proxy-dialog-content');
  const opener = (id) => page.locator(`[data-proxy-settings="${id}"]`);
  const mutationsBefore = calls.requests.filter((entry) => ['PATCH', 'POST'].includes(entry.method)).length;
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await page.locator('.profile-card [data-proxy-panel="settings"]').count(), 0, 'cards must not contain inline proxy fields');

  await opener('profile_work').click();
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await dialog.getAttribute('aria-labelledby'), 'proxy-dialog-title');
  assert.match(await dialog.locator('#proxy-dialog-title').textContent(), /Work/u);
  assert.equal(await page.locator('#close-proxy').evaluate((node) => document.activeElement === node), true);
  await content.locator('[data-proxy-source="static"]').check();
  await content.locator('[data-proxy-field="host"]').fill('work-draft.example');
  await content.locator('[data-proxy-field="username"]').fill('work-local-draft');
  const firstForm = await content.locator('form').elementHandle();
  await page.evaluate(() => document.querySelector('#refresh-all').click());
  await page.waitForFunction(() => !document.querySelector('#refresh-all').disabled);
  assert.equal(await firstForm.evaluate((node) => node === document.querySelector('#proxy-dialog-content form')), true, 'polling must preserve the mounted form node');
  assert.equal(await content.locator('[data-proxy-field="host"]').inputValue(), 'work-draft.example');
  for (let index = 0; index < 30; index += 1) {
    await page.keyboard.press('Tab');
    const focus = await dialog.evaluate((node) => ({
      contained: node.contains(document.activeElement), tag: document.activeElement?.tagName,
      id: document.activeElement?.id, field: document.activeElement?.dataset.proxyField
    }));
    assert.equal(focus.contained, true, `native modal Tab focus must remain contained at step ${index + 1}: ${JSON.stringify(focus)}`);
  }
  await page.keyboard.press('Shift+Tab');
  assert.equal(await dialog.evaluate((node) => node.contains(document.activeElement)), true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.dataset.proxySettings === 'profile_work');
  assert.equal(await content.locator('form').count(), 0, 'close must detach the form without destroying its draft');

  await opener('profile_3').click();
  await content.locator('[data-proxy-source="dynamic"]').check();
  await content.locator('[data-proxy-field="extractUrl"]').fill('https://fixture.example/research-draft');
  await content.locator('[data-proxy-field="policy"]').selectOption('until-invalid');
  const advanced = content.locator('details.proxy-advanced');
  assert.equal(await advanced.getAttribute('open'), null, 'maximum reuse starts in collapsed advanced settings');
  assert.equal(await content.locator('[data-proxy-field="ttl"]').isVisible(), false);
  await advanced.locator('summary').click();
  assert.equal(await content.locator('[data-proxy-field="ttl"]').isVisible(), true);
  await page.locator('#close-proxy').click();
  await dialog.waitFor({ state: 'hidden' });
  await opener('profile_work').click();
  assert.equal(await content.locator('[data-proxy-field="host"]').inputValue(), 'work-draft.example');
  assert.equal(await content.locator('[data-proxy-field="username"]').inputValue(), 'work-local-draft');
  assert.equal(await content.locator('[data-proxy-field="extractUrl"]').inputValue(), '');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await opener('profile_3').click();
  assert.equal(await content.locator('[data-proxy-field="extractUrl"]').inputValue(), 'https://fixture.example/research-draft');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  assert.equal(await opener('profile_busy').isDisabled(), false, 'a busy Profile still permits read-only settings inspection');
  await opener('profile_busy').click();
  assert.equal(await content.locator('fieldset.proxy-fields').evaluate((node) => node.disabled), true);
  assert.equal(await content.locator('[data-proxy-source="none"]').isDisabled(), true, 'the fieldset must actually disable its controls');
  assert.equal(await content.getByRole('button', { name: '保存代理设置', exact: true }).isDisabled(), true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  profiles.push({ id: 'profile_disappears', name: 'Disappearing Profile', state: 'closed', createdAt: now() });
  await page.locator('#refresh-all').click();
  await opener('profile_disappears').waitFor();
  await opener('profile_disappears').click();
  profiles = profiles.filter((profile) => profile.id !== 'profile_disappears');
  await page.evaluate(() => document.querySelector('#refresh-all').click());
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await content.locator('form').count(), 0);
  assert.equal(await opener('profile_disappears').count(), 0);
  assert.equal(calls.requests.filter((entry) => ['PATCH', 'POST'].includes(entry.method)).length, mutationsBefore, 'open, inspect, Escape, close, and external deletion cannot save or extract');
  checks.push('IP settings open in a named native modal, keep keyboard focus and per-Profile drafts through polling, close without mutations, permit busy read-only inspection, and auto-close deleted Profiles');
}

async function checkCurrentTasks(page, checks) {
  const originals = new Map([...tasks].map(([id, task]) => [id, clone(task)]));
  const deletesBefore = calls.taskDeletes.length;
  const baseUrl = new URL(page.url()).origin;
  try {
    for (const state of ['queued', 'stopping', 'stopped', 'error']) {
      const id = `task_${state}_visibility`;
      tasks.set(id, taskFixture(id, { state }));
    }
    await page.locator('#refresh-all').click();
    await page.locator('[data-task-id="task_queued_visibility"] .npc-chip').getByText('排队中', { exact: true }).waitFor();
    assert.equal(await page.locator('.task-card').count(), 4);
    assert.equal(await page.locator('#task-count-chip').textContent(), '4 个任务');
    for (const id of ['task_finished', 'task_stopped_visibility', 'task_error_visibility']) {
      assert.equal(await page.locator(`[data-task-id="${id}"]`).count(), 0);
    }
    tasks.get('task_running').state = 'finished';
    await page.locator('[data-task-id="task_running"]').waitFor({ state: 'detached' });
    assert.equal(tasks.has('task_running'), true, 'automatic removal must not delete the record or its output');
    tasks.get('task_waiting').state = 'stopped';
    tasks.get('task_queued_visibility').state = 'finished';
    tasks.get('task_stopping_visibility').state = 'error';
    await page.locator('#tasks .empty-state').getByText('当前没有进行中的任务。', { exact: true }).waitFor();
    assert.equal(await page.locator('.task-card').count(), 0);
    assert.equal(await page.locator('#task-count-chip').textContent(), '0 个任务');
    await page.getByRole('button', { name: 'Switch to English', exact: true }).click();
    await page.getByRole('heading', { name: 'Current tasks', exact: true }).waitFor();
    assert.equal(await page.locator('#tasks .empty-state').textContent(), 'No active tasks.');
    await page.goto(`${baseUrl}/dashboard?task=task_finished`);
    await page.getByText('No active tasks.', { exact: true }).waitFor();
    assert.equal(await page.locator('.task-card').count(), 0, 'a completed deep link must not restore a history card');
    assert.equal(calls.taskDeletes.length, deletesBefore);
    checks.push('only current tasks appear; finished, stopped and failed tasks leave automatically, counts reach zero, and completed deep links never restore history or delete stored output');
  } finally {
    tasks.clear();
    for (const [id, task] of originals) tasks.set(id, task);
    const chineseToggle = page.getByRole('button', { name: '切换到中文', exact: true });
    if (await chineseToggle.count()) await chineseToggle.click();
    await page.goto(`${baseUrl}/dashboard?task=task_running`);
    await page.locator('[data-task-id="task_running"]').waitFor();
  }
}

async function checkVerificationPause(page, checks) {
  const original = clone(tasks.get('task_waiting'));
  const actionsBefore = calls.taskActions.length;
  const deletesBefore = calls.taskDeletes.length;
  const card = page.locator('.task-card').filter({ hasText: 'Review open-ended feed' });
  try {
    tasks.get('task_waiting').waiting = {
      id: 'wait_dashboard_verification', kind: 'verification', reason: 'verification',
      startedAt: ago(60_000), automaticPaused: false
    };
    await page.locator('#refresh-all').click();
    await card.locator('.task-activity').getByText('等待人工验证，系统每30秒提醒；20分钟后自动暂停并停止提醒。', { exact: true }).waitFor();
    assert.equal(await card.getByRole('button', { name: '恢复', exact: true }).isEnabled(), true);

    Object.assign(tasks.get('task_waiting').waiting, {
      startedAt: ago(20 * 60_000), automaticPaused: true,
      pausedAt: now(), needsAgentDecision: false, nextProbeAt: null
    });
    await page.locator('#refresh-all').click();
    await card.locator('.npc-chip').getByText('已自动暂停', { exact: true }).waitFor();
    assert.equal(await card.locator('.task-activity').textContent(),
      '等待验证已满20分钟，系统提醒已停止；浏览器现场保留，可手动恢复或停止任务。');
    assert.equal(await card.getByRole('button', { name: '恢复', exact: true }).isEnabled(), true);
    assert.equal(await card.getByRole('button', { name: '停止', exact: true }).isEnabled(), true);
    assert.match(await card.textContent(), /已处理 31/u);
    assert.equal(await page.locator('.task-card').count(), 2);
    assert.equal(calls.taskActions.length, actionsBefore);
    assert.equal(calls.taskDeletes.length, deletesBefore);
    tasks.get('task_waiting').state = 'stopping';
    await page.locator('#refresh-all').click();
    await card.locator('.npc-chip').getByText('正在停止', { exact: true }).waitFor();
    await card.locator('.npc-chip').getByText('已自动暂停', { exact: true }).waitFor({ state: 'hidden' });
    assert.doesNotMatch(await card.locator('.task-activity').textContent(), /等待验证已满20分钟|系统提醒已停止/u);
    checks.push('verification shows 30-second reminders, then an automatic-pause label and stopped-reminder copy with resume/stop enabled; stopping clears stale automatic-pause text');
  } finally {
    tasks.set('task_waiting', original);
    await page.locator('#refresh-all').click();
    await card.locator('.task-activity').getByText(original.progress.message, { exact: true }).waitFor();
  }
}

async function checkCleanup(page, checks) {
  const dialog = page.getByRole('dialog', { name: '清理空间', exact: true });
  const confirm = page.locator('#confirm-cleanup');
  const output = page.locator('[name="cleanup-category"][value="task-output"]');
  const defaults = ['browser-cache', 'temporary-files'];
  await page.getByRole('button', { name: '清理空间', exact: true }).click();
  await dialog.waitFor();
  await page.waitForFunction(() => !document.querySelector('#confirm-cleanup').disabled);
  assert.deepEqual(calls.cleanup.at(-1), { categories: defaults, preview: true });
  assert.equal(await output.isChecked(), false);
  assert.equal(await page.locator('[name="cleanup-category"]:checked').count(), 2);
  assert.match(await page.locator('#cleanup-safety').textContent(), /保留登录状态和扩展/u);
  assert.match(await page.locator('#cleanup-summary').textContent(), /预计可释放.*1\.1 MB/u);
  assert.match(await page.locator('#cleanup-details').textContent(), /已跳过 2 项/u);
  assert.equal(calls.cleanup.some((entry) => !entry.preview), false);
  if (cleanupScreenshotPaths) {
    await mkdir(path.dirname(cleanupScreenshotPaths.desktop), { recursive: true });
    await page.screenshot({ path: cleanupScreenshotPaths.desktop, fullPage: true });
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#open-cleanup').evaluate((node) => node === document.activeElement), true);
  checks.push('cleanup opens as a keyboard-closeable dialog; cache and temporary files default on, historical output defaults off');

  // Hold an older preview so rapid changes cannot authorize a stale selection.
  let releasePreview;
  const heldPreview = new Promise((resolve) => { releasePreview = resolve; });
  let previewHeld = false;
  const holdPreview = async (route) => {
    if (route.request().postDataJSON().preview && !previewHeld) {
      previewHeld = true;
      await heldPreview;
    }
    await route.continue();
  };
  await page.route('**/v1/cleanup', holdPreview);
  await page.locator('#open-cleanup').click();
  await waitUntil(() => previewHeld, 'held cleanup preview');
  await output.check();
  await page.locator('[name="cleanup-category"][value="browser-cache"]').uncheck();
  assert.equal(await confirm.isDisabled(), true);
  releasePreview();
  await page.waitForFunction(() => !document.querySelector('#confirm-cleanup').disabled);
  assert.deepEqual(calls.cleanup.at(-1), { categories: ['temporary-files', 'task-output'], preview: true });
  assert.match(await page.locator('#cleanup-summary').textContent(), /5\.1 MB/u);
  await page.unroute('**/v1/cleanup', holdPreview);
  await page.keyboard.press('Escape');
  checks.push('rapid selection changes serialize previews and only the latest matching preview enables cleanup');

  await page.locator('#open-cleanup').click();
  await page.waitForFunction(() => !document.querySelector('#confirm-cleanup').disabled);
  const executionsBefore = calls.cleanup.filter((entry) => !entry.preview).length;
  await confirm.evaluate((node) => { node.click(); node.click(); });
  await page.locator('#cleanup-summary').getByText('已清理文件大小', { exact: true }).waitFor();
  assert.equal(calls.cleanup.filter((entry) => !entry.preview).length, executionsBefore + 1);
  assert.deepEqual(calls.cleanup.at(-1), { categories: defaults, preview: false });
  assert.equal(cleanupBehavior.historicalOutputPresent, true);
  assert.match(await page.locator('#cleanup-summary').textContent(), /544 KB.*4 个文件/u);
  assert.equal(await confirm.isDisabled(), true);
  await page.keyboard.press('Escape');
  checks.push('one explicit confirmation sends one fresh non-preview request and reports actual bytes/files while preserving historical output');

  cleanupBehavior.failPreview = true;
  await page.locator('#open-cleanup').click();
  await page.locator('#cleanup-error:not(.hidden)').waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await page.locator('#retry-cleanup').click();
  await page.waitForFunction(() => !document.querySelector('#confirm-cleanup').disabled);
  cleanupBehavior.failExecution = true;
  const failureRequestsBefore = calls.cleanup.filter((entry) => !entry.preview).length;
  await confirm.click();
  await page.locator('#cleanup-error').getByText(/清理结果未确认/u).waitFor();
  assert.equal(calls.cleanup.filter((entry) => !entry.preview).length, failureRequestsBefore + 1);
  assert.equal(await confirm.isDisabled(), true);
  await page.locator('#retry-cleanup').click();
  await page.waitForFunction(() => !document.querySelector('#confirm-cleanup').disabled);
  cleanupBehavior.partial = true;
  await output.check();
  await page.waitForFunction(() => !document.querySelector('#confirm-cleanup').disabled);
  await confirm.click();
  await page.locator('#cleanup-summary').getByText('已清理文件大小', { exact: true }).waitFor();
  assert.equal(cleanupBehavior.historicalOutputPresent, false);
  assert.deepEqual(calls.cleanup.at(-1), { categories: [...defaults, 'task-output'], preview: false });
  assert.match(await page.locator('#cleanup-summary').textContent(), /部分项目未清理/u);
  assert.match(await page.locator('#cleanup-details').textContent(), /1 项未能清理.*Finished sample.*File is busy/u);
  if (cleanupScreenshotPaths) await page.screenshot({ path: cleanupScreenshotPaths.result, fullPage: true });
  await page.keyboard.press('Escape');
  cleanupBehavior.partial = false;
  checks.push('busy-preview and failed-cleanup retries require a new preview; opted-in output cleanup shows partial failures and skips truthfully');

  await page.locator('#language-toggle').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Clean up space', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('#confirm-cleanup').disabled);
  assert.equal(await page.getByRole('dialog', { name: 'Clean up space', exact: true }).count(), 1);
  assert.equal(await output.isChecked(), false);
  assert.match(await page.locator('#cleanup-safety').textContent(), /Login state and extensions are preserved/u);
  assert.match(await confirm.textContent(), /Clean selected/u);
  const layout = await page.locator('#cleanup-dialog').evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { width: innerWidth, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
      height: innerHeight, overflow: node.scrollWidth > node.clientWidth };
  });
  assert.ok(layout.left >= 0 && layout.right <= layout.width && layout.top >= 0 && layout.bottom <= layout.height);
  assert.equal(layout.overflow, false);
  const actionBounds = await confirm.boundingBox();
  assert.ok(actionBounds.y >= layout.top && actionBounds.y + actionBounds.height <= layout.bottom,
    'mobile confirmation must be fully visible without scrolling');
  assert.equal(await confirm.evaluate((node) => getComputedStyle(node).color), 'rgb(9, 9, 9)');
  assert.equal(await page.locator('.cleanup-option').evaluateAll((nodes) => nodes.every((node) => node.getBoundingClientRect().height >= 44)), true);
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('#cleanup-dialog').evaluate((node) => node.contains(document.activeElement)), true);
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'none');
  if (cleanupScreenshotPaths) await page.screenshot({ path: cleanupScreenshotPaths.mobile, fullPage: true });
  await page.keyboard.press('Escape');
  await page.locator('#language-toggle').click();
  await page.setViewportSize({ width: 1440, height: 960 });
  checks.push('cleanup has translated English labels, contained keyboard focus, and a bounded scrollable mobile dialog');
}

const server = http.createServer((request, response) => {
  void handler(request, response).catch((error) => {
    json(response, 500, { error: { code: 'FIXTURE_FAILURE', message: error.message } });
  });
});

let browser;
const checks = [];
const pageErrors = [];

try {
  const baseUrl = await listen(server);
  browser = await chromium.launch({
    channel: process.env.TASKMASTER_BROWSER_CHANNEL || 'chrome',
    headless: true
  });
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce'
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(`${baseUrl}/dashboard?task=task_running`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '当前任务', exact: true }).waitFor();
  const brand = page.locator('img.npc-brand-mark');
  assert.equal(await brand.getAttribute('alt'), 'NPC');
  await brand.evaluate((image) => image.decode());
  assert.equal(await brand.evaluate((image) => image.naturalWidth / image.naturalHeight), 3);
  const favicon = await page.locator('link[rel="icon"]').getAttribute('href');
  const faviconResponse = await page.request.get(new URL(favicon, baseUrl).href);
  assert.equal(faviconResponse.status(), 200);
  assert.match(faviconResponse.headers()['content-type'], /image\/svg\+xml/u);
  checks.push('NPC vector logo and compact favicon load locally without external image dependencies');
  assert.equal(context.pages().length, 1, 'Website navigation never opens automatically');
  await context.route('https://www.npctech.site/**', (route) => route.fulfill({
    status: 200, contentType: 'text/html', body: '<title>NPC website fixture</title>'
  }));
  for (const selector of ['.brand', '.website-link']) {
    const link = page.locator(selector);
    assert.equal(await link.getAttribute('href'), 'https://www.npctech.site/');
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.match(await link.getAttribute('rel'), /noopener/u);
    const panelUrl = page.url();
    const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
    await popup.waitForLoadState('domcontentloaded');
    assert.equal(popup.url(), 'https://www.npctech.site/');
    assert.equal(page.url(), panelUrl, 'Website link keeps the current task panel open');
    await popup.close();
  }
  await context.unroute('https://www.npctech.site/**');
  checks.push('NPC website button and Logo open one new tab only when clicked and preserve the task panel');
  for (const width of [390, 768, 981, 1024, 1100, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    const overlap = await page.locator('.brand, .primary-nav, .header-actions').evaluateAll((nodes) => {
      const rects = nodes.map((node) => node.getBoundingClientRect());
      return rects.some((a, i) => rects.slice(i + 1).some((b) =>
        a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1));
    });
    assert.equal(overlap, false, `Header controls overlap at ${width}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  checks.push('Logo, website navigation and task controls do not overlap from phone through tablet and desktop widths');
  await page.locator('.task-card').first().waitFor();
  assert.equal(await page.locator('.task-card').count(), 2);
  assert.equal(await page.locator('#task-count-chip').textContent(), '2 个任务');
  assert.match(await page.locator('.task-card').filter({ hasText: 'Collect 20 pages' }).textContent(), /7\s*\/\s*20/u);
  assert.match(await page.locator('.task-card').filter({ hasText: 'Review open-ended feed' }).textContent(), /已处理 31/u);
  assert.equal(await page.locator('.task-card.is-targeted').count(), 1);
  checks.push('fixed Dashboard URL loads Tasks first, deep-links one task, and renders bounded and open-ended progress');
  await checkCurrentTasks(page, checks);
  if (activeTasksScreenshotPath) {
    await mkdir(path.dirname(activeTasksScreenshotPath), { recursive: true });
    await page.screenshot({ path: activeTasksScreenshotPath, fullPage: true });
  }
  await checkVerificationPause(page, checks);
  await checkCleanup(page, checks);

  const rejectApi = (route) => route.abort('connectionrefused');
  await page.route('**/v1/**', rejectApi);
  await page.locator('#refresh-all').click();
  await page.locator('#offline-banner:not(.hidden)').waitFor();
  assert.equal(await page.locator('.task-card').count(), 2);
  // Hold successful responses until the visible Retry action is clicked.
  // Otherwise background polling can recover between unroute() and click(),
  // hide the banner, and make this test wait for a button that correctly left.
  let restoreNetwork;
  const networkRestored = new Promise((resolve) => { restoreNetwork = resolve; });
  const holdRecovery = async (route) => { await networkRestored; await route.continue(); };
  await page.route('**/v1/**', holdRecovery);
  await page.unroute('**/v1/**', rejectApi);
  try {
    await page.locator('#retry-offline').click();
  } finally {
    restoreNetwork();
    await page.unrouteAll({ behavior: 'wait' });
  }
  await page.locator('#offline-banner').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.task-card').count(), 2);
  checks.push('a temporary Manager outage keeps the last task state and recovers in place');

  const runningCard = page.locator('.task-card').filter({ hasText: 'Collect 20 pages' });
  await runningCard.getByRole('button', { name: '停止', exact: true }).evaluate((node) => {
    node.click();
    node.click();
  });
  await waitUntil(() => tasks.get('task_running')?.state === 'stopped', 'task stop');
  await runningCard.waitFor({ state: 'detached' });
  assert.equal(calls.taskActions.filter((entry) => entry.id === 'task_running' && entry.action === 'stop').length, 1);
  const waitingCard = page.locator('.task-card').filter({ hasText: 'Review open-ended feed' });
  await waitingCard.getByRole('button', { name: '恢复', exact: true }).evaluate((node) => {
    node.click();
    node.click();
  });
  await waitUntil(() => tasks.get('task_waiting')?.state === 'running', 'task resume');
  await waitingCard.locator('.npc-chip').getByText('运行中', { exact: true }).waitFor();
  assert.equal(calls.taskActions.filter((entry) => entry.id === 'task_waiting' && entry.action === 'resume').length, 1);
  assert.match(await waitingCard.textContent(), /已处理 31/u);
  checks.push('stop removes its ended card and waiting-task resume retains progress; both commands remain idempotent at the UI boundary');

  page.once('dialog', (dialog) => dialog.accept());
  await waitingCard.getByRole('button', { name: '删除', exact: true }).click();
  await waitUntil(() => !tasks.has('task_waiting'), 'live task deletion');
  await waitingCard.waitFor({ state: 'detached' });
  assert.deepEqual(calls.taskDeletes.at(-1), { id: 'task_waiting', stoppedLiveTask: true });
  checks.push('deleting a live task is one atomic Owner action and removes the card');

  await page.getByRole('button', { name: 'Profiles', exact: true }).click();
  await page.getByRole('heading', { name: '浏览器 Profiles', exact: true }).waitFor();
  assert.equal(await page.locator('.profile-card').count(), 2);
  assert.equal(await page.locator('.npc-chip-default').count(), 1);

  await page.getByRole('button', { name: '新建 Profile', exact: true }).click();
  await page.locator('#profile-name').fill('Research');
  await page.getByRole('button', { name: '创建 Profile', exact: true }).click();
  const researchCard = page.locator('.profile-card[data-profile-id="profile_3"]');
  await researchCard.waitFor();
  assert.deepEqual(calls.profileCreates.at(-1), { name: 'Research' });
  assert.equal(Object.keys(calls.profileCreates.at(-1)).length, 1);

  const renameButton = researchCard.getByRole('button', { name: '改名', exact: true });
  const renameRequestsBefore = calls.requests.filter((entry) => entry.method === 'PATCH').length;
  for (const name of [null, '   ', 'Research', 'x'.repeat(81)]) {
    const dialogEvent = page.waitForEvent('dialog');
    const click = renameButton.click();
    const dialog = await dialogEvent;
    assert.equal(dialog.type(), 'prompt');
    assert.equal(dialog.defaultValue(), 'Research');
    assert.match(dialog.message(), /新的 Profile 名称/u);
    if (name === null) await dialog.dismiss();
    else await dialog.accept(name);
    await click;
  }
  assert.equal(calls.requests.filter((entry) => entry.method === 'PATCH').length, renameRequestsBefore);
  assert.equal(await page.locator('.profile-card[data-profile-id="profile_busy"]').getByRole('button', { name: '改名', exact: true }).isDisabled(), true);

  let finishRename;
  const pendingRename = new Promise((resolve) => { finishRename = resolve; });
  const holdRename = async (route) => {
    if (route.request().method() === 'PATCH') await pendingRename;
    await route.continue();
  };
  await page.route('**/v1/profiles/profile_3', holdRename);
  page.once('dialog', (dialog) => dialog.accept('  Research renamed  '));
  await renameButton.click();
  assert.equal(await renameButton.isDisabled(), true);
  await renameButton.evaluate((node) => node.click());
  finishRename();
  await waitUntil(() => profileById('profile_3')?.name === 'Research renamed', 'Profile rename');
  await researchCard.getByRole('heading', { name: 'Research renamed', exact: true }).waitFor();
  await page.unroute('**/v1/profiles/profile_3', holdRename);
  assert.deepEqual(calls.profileRenames, [{ id: 'profile_3', name: 'Research renamed' }]);
  assert.equal(profileById('profile_3').state, 'closed');
  assert.match(await page.locator('#dashboard-message').textContent(), /Profile 已改名/u);
  checks.push('Profile rename trims names, preserves identity, ignores cancel/empty/unchanged/overlong input, and disables busy or pending actions');

  await checkProxyDialog(page, checks);

  await researchCard.getByRole('button', { name: '设为默认', exact: true }).click();
  await waitUntil(() => profileById('profile_3')?.isDefault === true, 'default Profile change');
  assert.equal(profiles.filter((profile) => profile.isDefault).length, 1);
  await researchCard.getByRole('button', { name: '打开', exact: true }).click();
  await waitUntil(() => profileById('profile_3')?.state === 'open', 'Profile open');
  await researchCard.getByRole('button', { name: '关闭', exact: true }).click();
  await waitUntil(() => profileById('profile_3')?.state === 'closed', 'Profile close');
  assert.deepEqual(calls.profileActions.filter((entry) => entry.id === 'profile_3').map((entry) => entry.action), ['open', 'close']);
  checks.push('Profile creation accepts only a name; default, open, and close update through minimal actions');

  page.once('dialog', (dialog) => dialog.accept());
  await researchCard.getByRole('button', { name: '删除', exact: true }).click();
  await waitUntil(() => !profileById('profile_3'), 'default Profile deletion');
  assert.equal(profiles.filter((profile) => profile.isDefault).length, 1);
  assert.equal(profiles[0].isDefault, true);

  const busyCard = page.locator('.profile-card').filter({ hasText: 'Busy' });
  page.once('dialog', (dialog) => dialog.accept());
  await busyCard.getByRole('button', { name: '删除', exact: true }).click();
  await waitUntil(() => !profileById('profile_busy'), 'busy Profile deletion');
  assert.deepEqual(calls.profileDeletes.at(-1), { id: 'profile_busy', stoppedLiveTask: true });
  checks.push('Profile deletion covers default reassignment and synchronous cleanup of a busy Profile');

  await page.getByRole('button', { name: 'Switch to English', exact: true }).click();
  await page.getByRole('heading', { name: 'Browser Profiles', exact: true }).waitFor();
  const englishRename = page.locator('.profile-card[data-profile-id="profile_work"]').getByRole('button', { name: 'Rename', exact: true });
  const englishDialogEvent = page.waitForEvent('dialog');
  const englishClick = englishRename.click();
  const englishDialog = await englishDialogEvent;
  assert.match(englishDialog.message(), /new Profile name/u);
  assert.equal(englishDialog.defaultValue(), 'Work');
  await englishDialog.accept('Work renamed');
  await englishClick;
  await page.getByRole('heading', { name: 'Work renamed', exact: true }).waitFor();
  assert.match(await page.locator('#dashboard-message').textContent(), /Profile renamed/u);
  await page.setViewportSize({ width: 390, height: 844 });
  const ipSettings = page.locator('#proxy-dialog [data-proxy-panel="settings"]');
  assert.equal(await page.locator('#proxy-dialog').isVisible(), false);
  assert.equal(await ipSettings.locator('input[type="radio"]').count(), 0, 'closed IP dialog must not contain painted mobile controls');
  await page.locator('[data-proxy-settings="profile_work"]').click();
  const openedProxyRadios = await ipSettings.locator('input[type="radio"]').evaluateAll((nodes) => nodes.map((node) => ({
    visible: node.checkVisibility(), labelHeight: node.closest('label')?.getBoundingClientRect().height
  })));
  assert.equal(openedProxyRadios.every((node) => node.visible && node.labelHeight >= 43.5), true, 'painted proxy radio labels must remain 44px touch targets');
  await ipSettings.locator('.proxy-radio').nth(1).click({ position: { x: 10, y: 40 } });
  assert.equal(await ipSettings.locator('[data-proxy-source="static"]').isChecked(), true, '44px label must activate the radio outside its smaller visual circle');
  await ipSettings.locator('.proxy-radio').first().click({ position: { x: 10, y: 40 } });
  const radioHandles = await ipSettings.locator('input[type="radio"]').elementHandles();
  await page.keyboard.press('Escape');
  await page.locator('#proxy-dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.dataset.proxySettings === 'profile_work');
  assert.deepEqual(await Promise.all(radioHandles.map((radio) => radio.evaluate((node) => node.checkVisibility()))), [false, false, false], 'unmounted proxy radios must not count as painted mobile controls');
  const mobile = await page.evaluate(() => ({
    width: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    shortTargets: [...document.querySelectorAll('button, input')]
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return node.checkVisibility() && rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden';
      })
      .filter((node) => node.getBoundingClientRect().height < 43.5)
      .map((node) => node.id || node.textContent.trim())
  }));
  assert.equal(mobile.scrollWidth <= mobile.width, true);
  assert.deepEqual(mobile.shortTargets, []);
  assert.ok(await page.locator('.brand').evaluate((node) => node.getBoundingClientRect().height >= 44));
  assert.equal(await page.locator('.website-link').textContent(), 'NPC Site ↗');
  if (screenshotPath) {
    await page.screenshot({ path: path.join(path.dirname(screenshotPath), 'panel-mobile.png'), fullPage: true });
  }
  await page.keyboard.press('Tab');
  assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
  checks.push('Chinese and English layouts remain keyboard-accessible with 44px targets and no mobile overflow');

  await page.getByRole('button', { name: '切换到中文', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 960 });
  if (screenshotPath) {
    await mkdir(path.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: profilesScreenshotPath, fullPage: true });
  }
  await page.getByRole('button', { name: '任务', exact: true }).click();
  if (screenshotPath) {
    await page.screenshot({ path: screenshotPath, fullPage: true });
  }

  const allowedApi = /^\/v1\/(?:status|cleanup|tasks(?:\/[^/]+(?:\/actions)?)?|profiles(?:\/[^/]+(?:\/actions)?)?)$/u;
  const unexpectedApi = calls.requests.filter((entry) => entry.pathname.startsWith('/v1/') && !allowedApi.test(entry.pathname));
  assert.deepEqual(unexpectedApi, []);
  assert.deepEqual(pageErrors, []);
  checks.push('Dashboard uses only status, task, Profile, and cleanup APIs and raises no page errors');

  const report = {
    ok: true,
    version: packageJson.version,
    browser: 'playwright-chromium',
    checks,
    taskActions: calls.taskActions,
    taskDeletes: calls.taskDeletes,
    profileActions: calls.profileActions,
    profileRenames: calls.profileRenames,
    profileDeletes: calls.profileDeletes,
    cleanupRequests: calls.cleanup,
    screenshots: screenshotPath ? { tasks: screenshotPath, activeTasks: activeTasksScreenshotPath, profiles: profilesScreenshotPath, cleanup: cleanupScreenshotPaths } : null,
    pageErrors
  };
  if (reportPath) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
} catch (error) {
  const failure = {
    ok: false,
    version: packageJson.version,
    browser: 'playwright-chromium',
    checks,
    pageErrors,
    error: { name: error.name, message: error.message, stack: error.stack }
  };
  if (reportPath) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(failure, null, 2)}\n`, { mode: 0o600 });
  }
  process.stderr.write(`${JSON.stringify(failure)}\n`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await closeServer(server).catch(() => {});
}
