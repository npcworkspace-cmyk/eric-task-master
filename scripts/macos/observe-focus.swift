import AppKit

// CI-only foreground fixture. No keystrokes, window contents or other apps'
// titles are read. NSWorkspace activation notifications cover transient changes.
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = NSWindow(contentRect: NSRect(x: 80, y: 100, width: 700, height: 440),
                       styleMask: [.titled], backing: .buffered, defer: false)
fixture.title = "Task Master focus test"
fixture.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)

let host = NSWorkspace.shared
let pid = ProcessInfo.processInfo.processIdentifier
var changes = 0
let listener = host.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { note in
    if let active = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
       active.processIdentifier != pid {
        changes += 1
    }
}

let deadline = Date().addingTimeInterval(8)
while (host.frontmostApplication?.processIdentifier != pid || !fixture.isKeyWindow) && Date() < deadline {
    RunLoop.main.run(until: Date().addingTimeInterval(0.025))
}
guard host.frontmostApplication?.processIdentifier == pid, fixture.isKeyWindow else {
    fputs("No interactive macOS desktop or foreground fixture\n", stderr)
    exit(1)
}
changes = 0
print("ready"); fflush(stdout)
DispatchQueue.global().async {
    while let command = readLine() {
        DispatchQueue.main.sync {
            if command == "report" {
                let focused = host.frontmostApplication?.processIdentifier == pid && fixture.isKeyWindow
                print("\(changes) \(focused ? 1 : 0)"); fflush(stdout)
                changes = 0
            }
        }
    }
    DispatchQueue.main.async { exit(0) }
}
app.run()
