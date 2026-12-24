param([ValidateSet('show','hide')][string]$Action,[uint32]$BrowserProcess,[long]$Stamp,[long]$Window)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Collections.Generic;

public static class TaskMasterWindow {
    const uint NoActivate = 0x10, NoSize = 1, NoMove = 2, Hide = 0x80, Show = 0x40;
    delegate bool Visit(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint owner);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder b, int n);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int show);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr hwnd, int index);

    public static long Move(uint pid, long original, bool reveal) {
        var matches = new List<IntPtr>();
        if (!EnumWindows(delegate(IntPtr candidate, IntPtr data) {
            uint owner; GetWindowThreadProcessId(candidate, out owner);
            if (owner == pid) {
                var name = new StringBuilder(256);
                GetClassName(candidate, name, name.Capacity);
                if (name.ToString() == "Chrome_WidgetWin_1" &&
                    (IsWindowVisible(candidate) || original == candidate.ToInt64())) matches.Add(candidate);
            }
            return true;
        }, IntPtr.Zero) || matches.Count != 1) throw new InvalidOperationException();
        var hwnd = matches[0];
        if (original != 0 && original != hwnd.ToInt64()) throw new InvalidOperationException();
        if (!reveal) {
            // Keep the HWND alive rather than minimizing or restarting Chrome.
            if (!SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, NoActivate | NoSize | NoMove | Hide | 4))
                throw new InvalidOperationException();
        } else {
            var front = GetForegroundWindow();
            var behind = front == IntPtr.Zero || front == hwnd ? new IntPtr(1) : front;
            if ((GetWindowLong(behind, -20) & 8) != 0) behind = new IntPtr(1); // Don't enter the topmost band.
            if (IsIconic(hwnd)) {
                if (!ShowWindowAsync(hwnd, 4)) throw new InvalidOperationException(); // SW_SHOWNOACTIVATE
                for (var i = 0; i < 50 && IsIconic(hwnd); i++) Thread.Sleep(20);
            }
            if (!SetWindowPos(hwnd, behind, 0, 0, 0, 0, NoActivate | NoSize | NoMove | Show))
                throw new InvalidOperationException();
        }
        if (IsWindowVisible(hwnd) != reveal || (reveal && IsIconic(hwnd))) throw new InvalidOperationException();
        return hwnd.ToInt64();
    }
}
'@
$chrome = Get-Process -Id $BrowserProcess
[void]$chrome.Handle # Retain this process object through the window operation.
$current = $chrome.StartTime.ToFileTimeUtc()
if ($chrome.ProcessName -ine 'chrome' -or ($Stamp -ne 0 -and $Stamp -ne $current)) { throw 'Chrome owner changed' }
$handle = [TaskMasterWindow]::Move($BrowserProcess, $Window, $Action -eq 'show')
[Console]::WriteLine("$current $handle")
