import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const helper = name => fileURLToPath(new URL(name, import.meta.url));
export const supportsWindowHandoff = platform => ['darwin', 'win32'].includes(platform);

function unavailable(message) {
  return Object.assign(new Error(message), { code: 'HANDOFF_WINDOW_UNAVAILABLE' });
}

export function handoffChromeOptions(directory) {
  // Keep the existing private Playwright pipe and Chrome sandbox. Skipping
  // Playwright's default startup page lets us create it without activation.
  return { headless: false, timeout: 15_000, ignoreDefaultArgs: true, viewport: null,
    args: ['--remote-debugging-pipe', '--no-startup-window', '--no-first-run',
      '--enable-automation', '--disable-backgrounding-occluded-windows', `--user-data-dir=${directory}`] };
}

export async function bindHandoffWindow(context) {
  let owner;
  const move = async (action) => {
    try {
      const mac = process.platform === 'darwin';
      const command = mac ? '/usr/bin/osascript' : 'powershell.exe';
      const prefix = mac ? ['-l', 'JavaScript', helper('./handoff-window-macos.js')] :
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper('./handoff-window.ps1')];
      const { stdout } = await exec(command, [...prefix, action, String(owner.pid), owner.stamp, owner.window],
        { windowsHide: true, timeout: 5_000, maxBuffer: 4096 });
      const [stamp, hwnd] = stdout.trim().split(' ');
      if (!(mac ? /^[A-Za-z0-9]{12,32}$/u : /^\d+$/u).test(stamp) || !/^\d+$/u.test(hwnd)) throw new Error();
      owner.stamp = stamp;
      owner.window = hwnd;
    } catch (cause) {
      const failure = unavailable('Could not verify the visibility of the original task Chrome window');
      // Keep the native helper's command line and paths out of public receipts.
      // Only the isolated desktop acceptance prints this diagnostic.
      failure.nativeStage = String(cause.stderr || cause.code || '').slice(0, 480);
      throw failure;
    }
  };
  // This CDP session is on the worker-launched Chrome's private Playwright
  // pipe (no debugging port); never accept a PID or window handle from a caller.
  if (!supportsWindowHandoff(process.platform)) {
    throw Object.assign(new Error('Window handoff requires Windows or macOS'), { code: 'HANDOFF_WINDOW_UNSUPPORTED' });
  }
  const session = await context.browser().newBrowserCDPSession();
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    const roots = processInfo.filter(p => p.type === 'browser' && Number.isSafeInteger(p.id) && p.id > 0);
    if (roots.length !== 1) throw new Error('Cannot identify the task Chrome process');
    const empty = process.platform === 'darwin' ? '' : '0';
    owner = { pid: roots[0].id, stamp: empty, window: empty };
    if (context.pages().length) throw new Error('Unexpected Chrome startup window');
    // focus:false is backed by the Chrome version tested by the focus gate.
    // CDP can ignore unknown fields on old browsers; don't attempt that there.
    const version = context.browser().version();
    if (!(Number(version.split('.')[0]) >= 146)) {
      throw Object.assign(new Error('Window handoff requires Chrome 146 or newer'), { code: 'HANDOFF_WINDOW_UNSUPPORTED' });
    }
    const [page] = await Promise.all([
      context.waitForEvent('page', { timeout: 5_000 }),
      session.send('Target.createTarget', { url: 'about:blank', focus: false })
    ]);
    const anchor = await windowId(page);
    await move('hide');
    const boundMove = async (action, target) => {
      if (await windowId(target) !== anchor) {
        throw unavailable('Verification tab is not in the original task window');
      }
      await move(action);
    };
    return { show: target => boundMove('show', target), hide: target => boundMove('hide', target) };
  } finally {
    await session.detach();
  }

  async function windowId(page) {
    const cdp = await context.newCDPSession(page);
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      if (!Number.isSafeInteger(windowId)) throw new Error('No original task window');
      return windowId;
    } finally { await cdp.detach(); }
  }
}
