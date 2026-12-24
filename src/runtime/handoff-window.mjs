import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const helper = name => fileURLToPath(new URL(name, import.meta.url));
export const supportsWindowHandoff = platform => ['darwin', 'win32'].includes(platform);

export async function inspectMacWindow(pid) {
  const { stdout } = await exec('/usr/bin/osascript', ['-l', 'JavaScript', helper('./handoff-window-macos.js'),
    String(pid)], { timeout: 3500, maxBuffer: 4096 });
  return JSON.parse(stdout);
}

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
  const mac = process.platform === 'darwin';
  let nativeWindow;
  const move = async (action, target, anchor) => {
    try {
      if (mac) {
        const before = await inspectMacWindow(owner.pid);
        if (before.windows > 1 || (before.windows && nativeWindow && before.window !== nativeWindow) ||
            action === 'show' && before.foreground === owner.pid) throw new Error('Unexpected Chrome window or focus');
        nativeWindow ??= before.window;
        const cdp = await context.newCDPSession(target);
        try {
          await cdp.send('Browser.setWindowBounds', { windowId: anchor,
            bounds: { windowState: action === 'show' ? 'normal' : 'minimized' } });
        } finally { await cdp.detach(); }
        let proof;
        for (let i = 0; i < 8; i++) {
          proof = await inspectMacWindow(owner.pid);
          if (action === 'hide' && proof.windows === 0) return;
          if (action === 'show' && proof.foreground === owner.pid) break;
          if (action === 'show' && proof.windows === 1 && Number.isSafeInteger(proof.window) &&
              (!nativeWindow || proof.window === nativeWindow) && proof.behind) {
            nativeWindow ??= proof.window;
            return;
          }
          await delay(120);
        }
        throw new Error('Desktop did not confirm ' + action + ': ' + JSON.stringify({
          windows: proof?.windows, active: proof?.foreground === owner.pid, behind: proof?.behind,
          sameWindow: !nativeWindow || proof?.window === nativeWindow
        }));
      }
      const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
        '-ExecutionPolicy', 'Bypass', '-File', helper('./handoff-window.ps1'), action, String(owner.pid), owner.stamp, owner.window],
        { windowsHide: true, timeout: 5_000, maxBuffer: 4096 });
      const [stamp, hwnd] = stdout.trim().split(' ');
      if (!/^\d+$/u.test(stamp) || !/^\d+$/u.test(hwnd)) throw new Error();
      owner.stamp = stamp;
      owner.window = hwnd;
    } catch (cause) {
      const failure = unavailable('Could not verify the visibility of the original task Chrome window');
      // Keep the native helper's command line and paths out of public receipts.
      // Only the isolated desktop acceptance prints this diagnostic.
      failure.nativeStage = String(cause.stderr || cause.code || cause.message || '').slice(0, 480);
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
    owner = { pid: roots[0].id, stamp: '0', window: '0' };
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
    await move('hide', page, anchor);
    const boundMove = async (action, target) => {
      if (await windowId(target) !== anchor) {
        throw unavailable('Verification tab is not in the original task window');
      }
      await move(action, target, anchor);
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
