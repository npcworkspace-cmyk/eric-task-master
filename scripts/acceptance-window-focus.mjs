#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { VERSION } from '../src/contracts.mjs';
import { probeChromeProfileUsage } from '../src/lib/process-tree.mjs';
import { launchChromeProfile } from '../src/runtime/browser-engine.mjs';
import { createNativeChrome } from '../src/runtime/native-chrome.mjs';
import { bindHandoffWindow, handoffChromeOptions } from '../src/runtime/handoff-window.mjs';

// Manual Windows acceptance only. No foreground fixture, global keystrokes, titles,
// clipboard, network fixtures or dependency on which other window the user selects.
function observe() {
  const script = fileURLToPath(new URL('./windows/observe-focus.ps1', import.meta.url));
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.on('error', () => {}); // EOF and the exit code are checked independently.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function read() {
    const timer = setTimeout(() => child.kill(), 15_000);
    try {
      const { done, value } = await lines.next();
      if (done) throw new Error('Observer failed');
      return value;
    } finally { clearTimeout(timer); }
  }
  return {
    async ready() {
      if (await read() !== 'ready') throw new Error('Hooks not ready');
    },
    bind(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('No browser process');
      child.stdin.write(String(pid) + '\n');
    },
    async report() {
      child.stdin.write('report\n');
      return JSON.parse(await read());
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3_000);
      try { return await closed; } finally { clearTimeout(timer); }
    }
  };
}

async function automatedPid(context) {
  const session = await context.browser().newBrowserCDPSession();
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    const roots = processInfo.filter(proc => proc.type === 'browser');
    if (roots.length !== 1) throw new Error('Ambiguous browser owner');
    return roots[0].id;
  } finally { await session.detach(); }
}

async function exercise(context, stage) {
  context.setDefaultTimeout(5_000);
  const page = context.pages()[0];
  await stage('type', async () => {
    await page.setContent('<input><button onclick="window.open(\'about:blank\', \'focusFixture\', ' +
      '\'popup,width=350,height=220\')">open</button>' +
      '<a href="about:blank" target="_blank">link</a>');
    await page.locator('input').pressSequentially('test', { delay: 30 });
    return await page.locator('input').inputValue() === 'test';
  });
  await stage('press', async () => {
    await page.locator('input').press('Backspace');
    return await page.locator('input').inputValue() === 'tes';
  });
  for (const [name, selector] of [['newTab', null], ['window.open', 'button'], ['target=_blank', 'a']]) {
    let opened;
    await stage(name, async () => {
      opened = selector ? (await Promise.all([
        context.waitForEvent('page'), page.locator(selector).click()
      ]))[0] : await context.newPage();
      await opened.waitForLoadState('domcontentloaded');
      return opened !== page && !opened.isClosed();
    });
    await stage(name + '.close', async () => {
      if (!opened || opened === page) return false;
      await opened.close();
      return opened.isClosed() && !page.isClosed();
    });
  }
}

async function verify(mode) {
  const native = mode === 'native', takeOver = mode === 'handoff';
  const directory = await mkdtemp(path.join(tmpdir(), 'TaskMaster-focus-'));
  const profile = { userDataDir: directory };
  const result = { ok: false, stages: {} };
  const observer = observe();
  let browser;
  let current = 'observer';
  async function stage(name, operation, settle = 250) {
    current = name;
    let completed = false;
    try { completed = (await operation()) === true; } catch { /* Report by phase without browser logs. */ }
    await sleep(settle);
    const counts = await observer.report();
    // EVENT_OBJECT_FOCUS can also mean background DOM accessibility focus.
    // A transient foreground event alone fails, even if gone at the next sample.
    const ok = completed && counts.samples > 0 && counts.foregroundEvents === 0 &&
      counts.foregroundSamples === 0 && counts.keyboardSamples === 0 &&
      (!native || name !== 'window.open' || counts.windows > result.stages['newTab.close'].windows) &&
      (name === 'close' || !native && name !== 'reveal' ? counts.windows === 0 : counts.windows > 0) &&
      (!native || name !== 'launch' || counts.windows === counts.minimized);
    result.stages[name] = { ok, completed, ...counts };
  }
  try {
    await observer.ready(); // Both global hooks must be active before either launch.
    current = 'launch';
    if (native) {
      browser = await createNativeChrome(profile);
      await browser.ready();
      observer.bind(browser.pid);
    } else {
      browser = await launchChromeProfile({ chromium }, profile,
        takeOver ? handoffChromeOptions(directory) : {});
      observer.bind(await automatedPid(browser));
    }
    let handoff;
    await stage('launch', async () => {
      if (takeOver) handoff = await bindHandoffWindow(browser);
      return true;
    }, 1_200);
    if (handoff) {
      const page = browser.pages()[0];
      await page.setContent('<input value="same task">');
      await stage('reveal', async () => { await handoff.show(page); return !page.isClosed(); });
      await stage('hide', async () => { await handoff.hide(page); return await page.locator('input').inputValue() === 'same task'; });
    }
    if (!native && !takeOver) await exercise(browser, stage);
    await stage('close', async () => {
      const closed = await browser.close();
      if (native && !closed) return false;
      browser = null;
      return true;
    });
  } catch (error) { result.failedAt = current; result.error = error.message; }
  finally {
    if (browser) await browser.close().catch(() => {});
    result.observerStopped = await observer.close();
    result.profileInactive = await probeChromeProfileUsage(directory).catch(() => 'unknown') === 'inactive';
    if (result.profileInactive) {
      await rm(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
    }
  }
  result.ok = !result.failedAt && result.observerStopped && result.profileInactive &&
    Object.values(result.stages).every(stage => stage.ok);
  return result;
}

const report = { ok: false, version: VERSION };
if (process.platform === 'win32') {
  for (const mode of ['automated', 'native', 'handoff']) {
    try { report[mode] = await verify(mode); }
    catch { report[mode] = { ok: false, failedAt: 'fixtureOrCleanup' }; }
  }
  report.ok = ['automated', 'native', 'handoff'].every(mode => report[mode].ok);
} else report.error = 'WINDOWS_REQUIRED';
process.stdout.write(JSON.stringify(report) + '\n');
if (!report.ok) process.exitCode = 1;
