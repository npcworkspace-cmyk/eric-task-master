import AppKit

// CI-only foreground fixture. No keystrokes, window contents or other apps'
// titles are read. NSWorkspace activation notifications cover transient changes.
let app = NSApplication.shared
let regular = app.setActivationPolicy(.regular)
let fixture = NSWindow(contentRect: NSRect(x: 80, y: 100, width: 700, height: 440),
                       styleMask: [.titled], backing: .buffered, defer: false)
fixture.title = "Task Master focus test"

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
DispatchQueue.main.async {
    fixture.makeKeyAndOrderFront(nil)
    app.activate(ignoringOtherApps: true)
    let timer = Timer(timeInterval: 0.05, repeats: true) { timer in
        if host.frontmostApplication?.processIdentifier == pid && fixture.isKeyWindow {
            timer.invalidate()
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
        } else if Date() >= deadline {
            let owner = host.frontmostApplication?.bundleIdentifier ?? "none"
            fputs("Focus fixture unavailable: front=\(owner) regular=\(regular) key=\(fixture.isKeyWindow) ownActive=\(app.isActive)\n", stderr)
            exit(1)
        }
    }
    RunLoop.main.add(timer, forMode: .common)
}
app.run()
