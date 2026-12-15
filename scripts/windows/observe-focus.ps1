$ErrorActionPreference = 'Stop'
# Passive, out-of-context hooks. No message window, UI Automation, keyboard hook or user input.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class FocusObserver {
    const uint Foreground = 3, ObjectFocus = 0x8005, SkipOwnProcess = 2;
    delegate void EventHandler(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);
    delegate bool WindowHandler(IntPtr hwnd, IntPtr data);
    static readonly EventHandler OnEvent = Observe;
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module,
        EventHandler callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint process);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo info);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowHandler visit, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool PeekMessageW(out Message msg, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref Message msg);
    [StructLayout(LayoutKind.Sequential)]
    struct Message {
        public IntPtr hwnd; public uint message; public UIntPtr wp; public IntPtr lp;
        public uint time; public int x, y; public uint reserved;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct GuiInfo {
        public uint size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }

    // The browser PID is only known after launch. Retain counts (never titles, handles
    // or event streams) per owner from the ready barrier; then discard unrelated counts.
    class Counts { public int foregroundEvents, focusEvents, foregroundSamples, keyboardSamples; }
    static readonly Dictionary<uint, Counts> byOwner = new Dictionary<uint, Counts>();
    static uint target;
    static int samples;
    static uint Owner(IntPtr hwnd) {
        uint pid = 0;
        if (hwnd != IntPtr.Zero) GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }
    static Counts ForWindow(IntPtr hwnd) {
        uint pid = Owner(hwnd);
        if (pid == 0 || (target != 0 && target != pid)) return null;
        Counts value;
        if (!byOwner.TryGetValue(pid, out value)) byOwner[pid] = value = new Counts();
        return value;
    }
    static void Sample() {
        IntPtr foreground = GetForegroundWindow();
        Counts front = ForWindow(foreground);
        if (front != null) front.foregroundSamples++;
        // Thread zero queries actual foreground keyboard focus. An accessibility
        // notification from a background document is not by itself system focus.
        GuiInfo gui = new GuiInfo { size = (uint)Marshal.SizeOf(typeof(GuiInfo)) };
        if (!GetGUIThreadInfo(0, ref gui)) return;
        if (foreground != IntPtr.Zero) samples++;
        Counts keyboard = ForWindow(gui.focus);
        if (keyboard != null) keyboard.keyboardSamples++;
    }
    static void Observe(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time) {
        Counts hit = ForWindow(hwnd);
        if (hit != null) {
            if (evt == Foreground) hit.foregroundEvents++;
            if (evt == ObjectFocus) hit.focusEvents++;
        }
        Sample();
    }
    static void Report() {
        Counts hit;
        if (!byOwner.TryGetValue(target, out hit)) hit = new Counts();
        int windows = 0, minimized = 0;
        if (!EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
            if (Owner(hwnd) == target && IsWindowVisible(hwnd)) {
                windows++;
                if (IsIconic(hwnd)) minimized++;
            }
            return true;
        }, IntPtr.Zero)) throw new InvalidOperationException();
        Console.WriteLine("{\"windows\":" + windows + ",\"minimized\":" + minimized + ",\"samples\":" + samples +
            ",\"foregroundEvents\":" + hit.foregroundEvents + ",\"focusEvents\":" + hit.focusEvents +
            ",\"foregroundSamples\":" + hit.foregroundSamples + ",\"keyboardSamples\":" + hit.keyboardSamples + "}");
        byOwner.Clear();
        samples = 0;
    }

    public static void Run() {
        var commands = new ConcurrentQueue<string>();
        var input = new Thread(delegate() {
            string line;
            while ((line = Console.ReadLine()) != null) commands.Enqueue(line);
            commands.Enqueue("end");
        }) { IsBackground = true };
        IntPtr front = SetWinEventHook(Foreground, Foreground, IntPtr.Zero, OnEvent, 0, 0, SkipOwnProcess);
        IntPtr focus = SetWinEventHook(ObjectFocus, ObjectFocus, IntPtr.Zero, OnEvent, 0, 0, SkipOwnProcess);
        try {
            if (front == IntPtr.Zero || focus == IntPtr.Zero) throw new InvalidOperationException();
            input.Start();
            Console.WriteLine("ready");
            for (;;) {
                Message msg;
                while (PeekMessageW(out msg, IntPtr.Zero, 0, 0, 1)) DispatchMessageW(ref msg);
                Sample();
                string command;
                if (commands.TryDequeue(out command)) {
                    if (command == "end") break;
                    if (target == 0) {
                        target = UInt32.Parse(command);
                        if (target == 0) throw new InvalidOperationException();
                        Counts hit;
                        byOwner.TryGetValue(target, out hit);
                        byOwner.Clear();
                        if (hit != null) byOwner[target] = hit;
                    } else if (command == "report") Report();
                    else throw new InvalidOperationException();
                }
                Thread.Sleep(5);
            }
        } finally {
            if (focus != IntPtr.Zero) UnhookWinEvent(focus);
            if (front != IntPtr.Zero) UnhookWinEvent(front);
        }
    }
}
'@
[FocusObserver]::Run()
