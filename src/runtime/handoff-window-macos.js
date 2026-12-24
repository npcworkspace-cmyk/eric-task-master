// Read-only desktop proof; window changes go through Chrome's private pipe.
ObjC.import('AppKit');
ObjC.import('CoreGraphics');

function run([owner]) {
  const pid = Number(owner);
  const front = Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier);
  const raw = $.CGWindowListCopyWindowInfo(17, 0); // onscreen, excluding desktop, front to back
  let list;
  try { list = ObjC.castRefToObject(raw); } catch { list = raw; }
  if (!list || list.isNil() || !front || !Number.isSafeInteger(pid) || pid < 1) throw Error('No interactive macOS desktop');
  const own = [];
  let frontIndex = -1;
  for (let i = 0; i < list.count; i++) {
    const window = list.objectAtIndex(i);
    const ownerPID = ObjC.unwrap(window.objectForKey('kCGWindowOwnerPID'));
    if (ownerPID !== front && ownerPID !== pid ||
        ObjC.unwrap(window.objectForKey('kCGWindowLayer')) !== 0) continue;
    const size = ObjC.deepUnwrap(window.objectForKey('kCGWindowBounds'));
    if (!size || size.Width < 200 || size.Height < 120) continue;
    if (ownerPID === front && frontIndex < 0) frontIndex = i;
    if (ownerPID === pid) own.push({ i, id: ObjC.unwrap(window.objectForKey('kCGWindowNumber')) });
  }
  return JSON.stringify({ foreground: front, windows: own.length, window: own[0]?.id,
    behind: !own.length || frontIndex < 0 || own[0].i > frontIndex });
}
