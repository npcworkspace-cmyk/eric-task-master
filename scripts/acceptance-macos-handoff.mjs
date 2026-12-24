import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { launchChromeProfile } from '../src/runtime/browser-engine.mjs';
import { bindHandoffWindow, handoffChromeOptions, inspectMacWindow } from '../src/runtime/handoff-window.mjs';

assert.equal(process.platform, 'darwin');
assert.equal(process.env.TASKMASTER_DESKTOP_ACCEPTANCE, '1', 'This test brings an isolated foreground fixture to the desktop');
const exec = promisify(execFile);
const source = relative => fileURLToPath(new URL(relative, import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'taskmaster-handoff-macos-'));
const fixture = join(scratch, 'focus-observer');
const profile = join(scratch, 'profile');
let observer, context, closed;
let stage = 'compile';
try {
  await exec('/usr/bin/swiftc', [source('./macos/observe-focus.swift'), '-o', fixture], { timeout: 120_000 });
  stage = 'desktop-fixture';
  observer = spawn(fixture, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  closed = once(observer, 'close').catch(() => {});
  observer.stdin.on('error', () => {});
  const lines = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    const timer = setTimeout(() => observer.kill(), 15_000);
    try { return (await lines.next()).value; } finally { clearTimeout(timer); }
  };
  assert.equal(await read(), 'ready', 'Interactive foreground fixture must be ready');
  stage = 'launch';
  context = await launchChromeProfile({ chromium }, { userDataDir: profile }, handoffChromeOptions(profile));
  const session = await context.browser().newBrowserCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  await session.detach();
  const owner = processInfo.find(p => p.type === 'browser').id;
  const controller = await bindHandoffWindow(context);
  const page = context.pages()[0];
  const snapshot = async (visible) => {
    const data = await inspectMacWindow(owner);
    assert.equal(data.foreground, observer.pid, 'Keyboard must remain with the foreground fixture');
    assert.equal(data.windows, Number(visible), 'Only the task window may become visible');
    assert.equal(data.behind, true, 'Task window must be below the foreground fixture');
    await delay(300);
    observer.stdin.write('report\n');
    assert.equal(await read(), '0 1', 'No transient app activation or keyboard focus change');
  };
  await snapshot(false);
  stage = 'handoff-without-activation';
  await page.setContent('<input value="original tab">');
  assert.equal(await controller.show(page), 'open-from-dock');
  await snapshot(false);
  stage = 'user-restores-original-window';
  const tab = await context.newCDPSession(page);
  try {
    const { windowId } = await tab.send('Browser.getWindowForTarget');
    // Fixture only: emulate the explicit user's restore, which is not subject
    // to the background focus rule. Production never sends this command.
    await tab.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  } finally { await tab.detach(); }
  await delay(650);
  assert.equal((await inspectMacWindow(owner)).windows, 1);
  // Reset the passive observer after the explicit user step.
  observer.stdin.write('report\n');
  await read();
  stage = 'hide';
  await controller.hide(page);
  await snapshot(false);
  assert.equal(await page.locator('input').inputValue(), 'original tab');
  stage = 'close';
  await context.close();
  context = null;
  await snapshot(false);
  console.log(JSON.stringify({ ok: true, platform: process.platform, arch: process.arch,
    originalTab: true, focusChanges: 0, verified: ['launch', 'handoff-not-activated', 'explicit-restore', 'hide', 'close'] }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, stage, platform: process.platform, arch: process.arch,
    nativeStage: error.nativeStage || undefined }));
  throw error;
} finally {
  if (context) await context.close().catch(() => {});
  if (observer) {
    observer.stdin.end();
    const timer = setTimeout(() => observer.kill(), 3000);
    try { await closed; } finally { clearTimeout(timer); }
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
}
