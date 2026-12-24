// JXA runs in the logged-in desktop through /usr/bin/osascript. It uses no
// Apple Events, synthetic input, accessibility permission or screen capture.
ObjC.import('AppKit');
ObjC.import('CoreGraphics');

function run([action, owner, stamp = '', anchor = '']) {
  const desktop = $.NSWorkspace.sharedWorkspace;
  const front = () => Number(desktop.frontmostApplication.processIdentifier) || 0;
  const windows = (onscreen) => {
    // CGWindowListOption: exclude desktop elements, plus onscreen only when requested.
    const raw = $.CGWindowListCopyWindowInfo(16 | Number(onscreen), 0);
    if (!front()) throw Error('No interactive macOS desktop');
    let list;
    try { list = ObjC.castRefToObject(raw); } catch { list = raw; }
    if (!list || list.isNil()) throw Error('No interactive macOS desktop');
    const result = [];
    for (let i = 0; i < list.count; i++) {
      const window = list.objectAtIndex(i);
      if (ObjC.unwrap(window.objectForKey('kCGWindowLayer')) !== 0) continue;
      const size = ObjC.deepUnwrap(window.objectForKey('kCGWindowBounds'));
      if (size && size.Width >= 200 && size.Height >= 120) {
        result.push({
          kCGWindowOwnerPID: ObjC.unwrap(window.objectForKey('kCGWindowOwnerPID')),
          kCGWindowNumber: ObjC.unwrap(window.objectForKey('kCGWindowNumber'))
        });
      }
    }
    return result;
  };
  const pid = Number(owner);
  if (action === 'inspect') {
    const list = windows(true);
    const index = list.findIndex(w => w.kCGWindowOwnerPID === pid);
    const foreground = front();
    const frontIndex = list.findIndex(w => w.kCGWindowOwnerPID === foreground);
    return JSON.stringify({ foreground, windows: list.filter(w => w.kCGWindowOwnerPID === pid).length,
      behind: index < 0 || frontIndex < 0 || index > frontIndex });
  }
  if (!['hide', 'show'].includes(action) || !Number.isSafeInteger(pid) || pid < 1) throw Error('Invalid request');
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (app.isNil() || app.isTerminated) throw Error('Chrome owner exited');
  const bundle = ObjC.unwrap(app.bundleIdentifier);
  if (bundle !== 'com.google.Chrome') throw Error('Unexpected app bundle: ' + (bundle || 'none'));
  const processStarted = () => {
    // Direct child launch via Playwright's pipe need not have an AppKit
    // launchDate. Read only the exact browser PID's kernel process start time.
    const task = $.NSTask.alloc.init;
    const pipe = $.NSPipe.pipe;
    task.launchPath = '/bin/ps';
    task.arguments = ['-p', String(pid), '-o', 'lstart='];
    task.environment = { LC_ALL: 'C', TZ: 'UTC' };
    task.standardOutput = pipe;
    task.launch;
    const data = pipe.fileHandleForReading.readDataToEndOfFile;
    task.waitUntilExit;
    const started = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)).trim();
    if (task.terminationStatus !== 0 || !/^[A-Za-z0-9 :]+$/.test(started)) throw Error('Chrome owner exited');
    return started.replace(/[^A-Za-z0-9]/g, '');
  };
  const launched = processStarted();
  if (stamp && stamp !== launched) throw Error('Chrome owner changed');
  const owned = () => windows(false).filter(w => w.kCGWindowOwnerPID === pid);
  let matches = owned();
  for (let i = 0; i < 20 && !matches.length && !anchor; i++) {
    $.NSRunLoop.mainRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
    matches = owned();
  }
  const window = matches[0]?.kCGWindowNumber;
  if (matches.length !== 1 || !window || anchor && String(window) !== anchor) throw Error('Window owner changed');
  if (app.isTerminated || processStarted() !== launched) throw Error('Chrome owner changed');
  if (action === 'show' && front() === pid) throw Error('Task Chrome is already active');
  const foreground = front();
  const show = action === 'show';
  if (show) { if (app.isHidden && !app.unhide) throw Error('Chrome did not unhide'); }
  else if (!app.isHidden && !app.hide) throw Error('Chrome did not hide');
  for (let i = 0; i < 40; i++) {
    const list = windows(true);
    const ownIndex = list.findIndex(w => w.kCGWindowNumber === window && w.kCGWindowOwnerPID === pid);
    if (!show && ownIndex === -1) return launched + ' ' + window;
    if (show) {
      if (front() === pid || app.isActive) break;
      const frontIndex = list.findIndex(w => w.kCGWindowOwnerPID === foreground);
      if (ownIndex >= 0 && (frontIndex < 0 || ownIndex > frontIndex)) return launched + ' ' + window;
    }
    $.NSRunLoop.mainRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  }
  if (show && !app.isHidden) void app.hide;
  throw Error('Could not prove the requested window visibility without activation');
}
