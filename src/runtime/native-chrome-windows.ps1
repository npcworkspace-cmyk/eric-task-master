$ErrorActionPreference = 'Stop'
# Launch only our own interactive browser without activating its first window.
# Keep the original process handle for the full lifetime: no PID lookup after exit.
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class NativeChrome {
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public uint size;
        public IntPtr reserved, desktop, title;
        public uint x, y, width, height, columns, rows, fill, flags;
        public ushort show, reservedSize;
        public IntPtr reservedData, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child {
        public IntPtr process, thread;
        public int pid, tid;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string executable, StringBuilder command, IntPtr processAttrs,
        IntPtr threadAttrs, bool inheritHandles, uint flags, IntPtr env, IntPtr cwd, ref Startup startup, out Child child);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    public static void Run(string executable, string command) {
        const uint STARTF_USESHOWWINDOW = 1, WAIT_TIMEOUT = 258;
        const ushort SW_SHOWMINNOACTIVE = 7;
        var info = new Startup { size = (uint)Marshal.SizeOf(typeof(Startup)), flags = STARTF_USESHOWWINDOW, show = SW_SHOWMINNOACTIVE };
        Child child;
        if (!CreateProcessW(executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0,
            IntPtr.Zero, IntPtr.Zero, ref info, out child)) throw new InvalidOperationException();
        CloseHandle(child.thread);
        try {
            // The dedicated pipe closes on a supervisor request or parent exit.
            var stopping = new ManualResetEventSlim();
            var control = new Thread(delegate() {
                try { Console.WriteLine(child.pid); Console.ReadLine(); }
                catch (IOException) { }
                finally { stopping.Set(); }
            }) { IsBackground = true };
            control.Start();
            using (var browser = Process.GetProcessById(child.pid)) {
                while (WaitForSingleObject(child.process, 250) == WAIT_TIMEOUT) {
                    if (!stopping.IsSet) continue;
                    try {
                        browser.Refresh();
                        browser.CloseMainWindow();
                    } catch (InvalidOperationException) { }
                }
            }
        } finally {
            CloseHandle(child.process);
        }
    }
}
'@
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$launch = [Console]::ReadLine() | ConvertFrom-Json
[NativeChrome]::Run($launch.executable, $launch.command)
