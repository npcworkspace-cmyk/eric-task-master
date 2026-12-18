import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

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

test('portable Skill keeps normal tasks in a compact entrypoint and links its three optional guides', async () => {
  const skillRoot = new URL('../skills/eric-task-master/', import.meta.url);
  const entries = (await readdir(skillRoot, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(entries, ['LICENSE', 'SKILL.md']);

  const skill = await readFile(new URL('SKILL.md', skillRoot), 'utf8');
  assert.match(skill, /^---\nname: eric-task-master\n/);
  const links = [...skill.matchAll(/\[[^\]]+\]\((references\/[^)\s]+)\)/gu)].map(([, href]) => href).sort();
  assert.deepEqual(links, ['references/deploy.md', 'references/live.md', 'references/scripts.md']);
  const [deploy, live, scripts] = await Promise.all(links.map(file => readFile(new URL(file, skillRoot), 'utf8')));
  for (const verb of ['open URL', 'see OP_ID', 'do OP_ID', 'close OP_ID']) assert.ok(skill.includes('taskmaster ' + verb));
  assert.doesNotMatch(skill, /ops begin|ops explore|ops execute|run JOB/u);
  assert.match(live, /taskmaster ops open URL/u);
  assert.match(live, /ops handoff/u);
  for (const token of ['id','items','result.actions','state=ready','blocked','uncertain','receipt COMMAND_ID','changed'])
    assert.ok(skill.includes(token), token);
  assert.doesNotMatch(skill, /result\.(observation\.)?items/u);
  assert.match(live, /ops stop OP_ID/u);
  assert.match(scripts, /taskmaster run \.\/job\.mjs/u);
  assert.match(scripts, /taskmaster follow TASK_ID/u);
  assert.match(scripts, /taskmaster stop TASK_ID/u);
  assert.match(scripts, /taskmaster resume TASK_ID/u);
  assert.match(scripts, /taskmaster delete TASK_ID/u);
  assert.match(skill, /不预检/u);
  assert.match(deploy, /For a new Agent or Skill update, locate the existing application/u);
  assert.match(deploy, /install\/update only this Skill/u);
  assert.match(deploy, /Never stop the shared Manager to install or update an Agent Skill/u);
  assert.match(deploy, /--state-dir ABSOLUTE_DIRECTORY/u);
  assert.doesNotMatch(skill, /npm ci|scripts\/bootstrap\.mjs|find-launcher\.ps1/u);
  assert.match(deploy, /node scripts\/bootstrap\.mjs --skill-dir "ABSOLUTE_AGENT_SKILLS_PARENT"/u);
  assert.match(deploy, /taskmaster doctor --json/u);
  assert.match(deploy, /taskmaster smoke --json/u);
  assert.match(deploy, /<SKILL_ROOT>\/scripts\/find-launcher\.ps1/u);
  assert.ok((await readFile(new URL('scripts/find-launcher.ps1', skillRoot), 'utf8')).length > 0);
  assert.match(deploy, /macOS `\/usr\/local\/bin\/taskmaster`; Linux `\/usr\/bin\/taskmaster`/u);
  assert.match(live, /ops bind-bit ID/u);
  assert.match(live, /sites review/u);
  assert.match(live, /collectionBlocked/u);
  assert.match(scripts, /export async function run\(/u);
  assert.match(scripts, /manualResumeRequired/u);
  const guides = [skill, deploy, live, scripts].join('\n');
  assert.doesNotMatch(guides, /task type|surface-probe|full-human|journey|ephemeral|https?:\/\/example\.com\b/iu);
  assert.ok(skill.length <= 1000 && skill.split(/\r?\n/u).length <= 25, 'Skill entrypoint should stay cheap to read');
});

test('deployment guides reuse the Manager and leave Playwright version selection to the bundle', async () => {
  const [english, chinese, installers] = await Promise.all([
    text('README.md'), text('README.zh-CN.md'), text('docs/INSTALLERS.md')
  ]);
  assert.match(english, /Reuse the existing installation/u);
  assert.match(english, /only add or update its Task Master Skill/u);
  assert.match(chinese, /继续用现有安装/u);
  assert.match(chinese, /只给它安装或更新任务大师 Skill/u);
  for (const guide of [english, chinese]) {
    assert.match(guide, /https:\/\/github\.com\/npcworkspace-cmyk\/eric-task-master\/releases\/latest/u);
    assert.match(guide, /git clone --depth 1 --branch main https:\/\/github\.com\/npcworkspace-cmyk\/eric-task-master\.git/u);
    assert.match(guide, /node scripts\/bootstrap\.mjs/u);
  }
  assert.match(installers, /A working launcher means the Manager is already deployed/u);
  assert.match(installers, /Do not install another Manager, overwrite `config\.json`, or recreate Profiles/u);
  assert.doesNotMatch(`${english}\n${chinese}`, /Playwright\s+\d+\.\d+/u);
});

test('cleanup is one accessible dialog with opt-in historical output and matching-preview confirmation', async () => {
  const [html, source, css, acceptance] = await Promise.all([
    text('dashboard/index.html'), text('dashboard/dashboard.js'), text('dashboard/styles.css'),
    text('scripts/dashboard-acceptance.mjs')
  ]);
  assert.equal([...html.matchAll(/<dialog\b/gu)].length, 1);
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
  assert.match(source, /timeoutMs > 0 \? setTimeout/u);
  assert.equal((source.match(/requestTimeoutMs: 0/gu) || []).length, 2, 'only cleanup requests disable the fixed mutation timeout');
  assert.match(source, /syncCleanupStatus\(state\.manager\)/u);
  assert.match(source, /operation\.id === cleanup\.ignoredOperationId/u);
  assert.match(source, /ui\.closeCleanup\.disabled = false/u);
  assert.match(source, /'cleanup\.open': '清理空间'/u);
  assert.match(source, /'cleanup\.open': 'Clean up space'/u);
  assert.match(source, /'cleanup\.freed': '已清理文件大小'/u);
  assert.match(source, /'cleanup\.freed': 'Deleted file size'/u);
  assert.match(source, /cleanup\.reason\.BROWSER_OPEN/u);
  assert.match(css, /\.cleanup-dialog::backdrop/u);
  assert.match(css, /max-height: calc\(100dvh - 32px\)/u);
  assert.match(css, /\.cleanup-option[^}]+min-height: 44px/u);
  for (const evidence of ['historicalOutputPresent', 'previewHeld', 'failPreview', 'failExecution', 'cleanupScreenshotPaths',
    'fastForward(65_000)', 'disconnectedDeletions', 'cleanup_external']) {
    assert.ok(acceptance.includes(evidence), `Browser acceptance must cover ${evidence}`);
  }
});

test('NPC and Media Bridge copy stay below the work area with native expanded possibilities and aligned READMEs', async () => {
  const [html, source, english, chinese, acceptance] = await Promise.all([
    text('dashboard/index.html'), text('dashboard/dashboard.js'), text('README.md'),
    text('README.zh-CN.md'), text('scripts/dashboard-acceptance.mjs')
  ]);
  assert.match(html, /<aside\b[^>]*id="panel-intro"[^>]*aria-labelledby="panel-intro-title"/u);
  assert.ok(html.indexOf('id="panel-intro"') > html.indexOf('id="profiles-error"'));
  assert.ok(html.indexOf('id="panel-intro"') < html.indexOf('id="dashboard-message"'));
  for (const [id, url] of [
    ['panel-npc-link', 'https://www.npctech.site/'],
    ['panel-media-link', 'https://npcpressbridge.com/']
  ]) {
    const link = [...html.matchAll(/<a\b[^>]*>/gu)].map((match) => match[0])
      .find((tag) => tag.includes(`id="${id}"`));
    assert.ok(link);
    assert.ok(link.includes(`href="${url}"`));
    assert.match(link, /target="_blank"/u);
    assert.match(link, /rel="(?=[^"]*noopener)(?=[^"]*noreferrer)[^"]+"/u);
  }
  const details = html.match(/<details\b[^>]*id="panel-possibilities"[^>]*>/u)?.[0];
  assert.ok(details);
  assert.match(details, /\sopen(?:\s|=|>)/u);
  assert.match(html, /<summary\b[^>]*id="panel-possibilities-title"/u);
  assert.match(html, /媒介桥 · npcpressbridge\.com ↗/u);
  assert.match(html, /发挥你的想象力/u);
  assert.match(html, /网页上能做的事，基本都可以/u);
  assert.match(source, /Use your imagination/u);
  assert.match(source, /Press Bridge · npcpressbridge\.com ↗/u);
  for (const guide of [english, chinese]) {
    const links = [...guide.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/gu)];
    assert.ok(links.some(([, href]) => new URL(href, 'https://github.com/').href === 'https://npcpressbridge.com/'));
  }
  assert.match(chinese, /## 能做什么/u);
  assert.match(english, /## What you can do/u);
  assert.ok(acceptance.includes('checkPanelBrand'));
  assert.ok(acceptance.includes('externalRequests'));
});
