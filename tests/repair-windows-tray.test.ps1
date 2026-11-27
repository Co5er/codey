#requires -Version 7.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\repair-windows-tray.ps1')
Initialize-CodeyTrayApi

function Assert-Tray($Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
function Assert-TrayRefused([scriptblock]$Action) {
    try { & $Action } catch { return }
    throw 'Expected unsafe or unknown target to be refused'
}
# Owned hidden windows only: no messages are sent to the user's apps or Explorer.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
public sealed class CodeyTrayTestWindows : IDisposable {
    delegate IntPtr WndProc(IntPtr hwnd, uint message, UIntPtr wp, IntPtr lp);
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct WindowClass {
        public uint Style; public IntPtr Proc; public int ClassExtra, WindowExtra;
        public IntPtr Instance, Icon, Cursor, Background;
        public string Menu, Name;
    }
    [StructLayout(LayoutKind.Sequential)] struct Message {
        public IntPtr Window; public uint Id; public UIntPtr Wp; public IntPtr Lp;
        public uint Time; public int X, Y; public uint Private;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern ushort RegisterClass(ref WindowClass c);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool UnregisterClass(string name, IntPtr instance);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateWindowEx(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr data);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr DefWindowProc(IntPtr hwnd, uint m, UIntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern uint RegisterWindowMessage(string name);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetMessage(out Message m, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr DispatchMessage(ref Message m);
    [DllImport("user32.dll")] static extern void PostQuitMessage(int exit);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr hwnd, uint m, UIntPtr w, IntPtr l);
    readonly ManualResetEventSlim ready = new ManualResetEventSlim();
    readonly Thread thread;
    readonly WndProc proc;
    readonly uint refresh = RegisterWindowMessage("TaskbarCreated");
    readonly ConcurrentDictionary<long,int> messages = new ConcurrentDictionary<long,int>();
    Exception failure;
    public long First, Second, Other;
    public int Count(long hwnd) => messages.TryGetValue(hwnd, out int value) ? value : 0;
    public CodeyTrayTestWindows() {
        proc = WindowProc;
        thread = new Thread(Run) { IsBackground=true };
        thread.Start();
        if (!ready.Wait(5000)) throw new TimeoutException("Test window setup timed out");
        if (failure != null) throw new Exception("Test window setup failed", failure);
    }
    IntPtr WindowProc(IntPtr h, uint m, UIntPtr w, IntPtr l) {
        if (m == refresh) { messages.AddOrUpdate(h.ToInt64(), 1, (_, old) => old+1); return new IntPtr(1); }
        if (m == 0x8002) { PostQuitMessage(0); return IntPtr.Zero; }
        return DefWindowProc(h,m,w,l);
    }
    void Run() {
        var instance = GetModuleHandle(null);
        string tray = "Electron_NotifyIconHostWindow", other = "CodeyTrayRepairTestOther";
        try {
            foreach (var name in new[]{tray,other}) {
                var wc = new WindowClass { Proc=Marshal.GetFunctionPointerForDelegate(proc), Instance=instance, Name=name };
                if (RegisterClass(ref wc)==0) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            First=Create(tray,instance); Second=Create(tray,instance); Other=Create(other,instance);
            ready.Set();
            int result;
            while ((result=GetMessage(out Message message,IntPtr.Zero,0,0))>0) DispatchMessage(ref message);
            if (result<0) throw new Win32Exception(Marshal.GetLastWin32Error());
        } catch (Exception e) { failure=e; ready.Set(); }
        finally {
            foreach (long hwnd in new[]{First,Second,Other}) if(hwnd!=0) DestroyWindow(new IntPtr(hwnd));
            UnregisterClass(tray,instance); UnregisterClass(other,instance);
        }
    }
    static long Create(string name, IntPtr instance) {
        var hwnd=CreateWindowEx(0,name,"",0x80000000,0,0,0,0,IntPtr.Zero,IntPtr.Zero,instance,IntPtr.Zero);
        if(hwnd==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        return hwnd.ToInt64();
    }
    public void Dispose() {
        if(First!=0) PostMessage(new IntPtr(First),0x8002,UIntPtr.Zero,IntPtr.Zero);
        if(!thread.Join(5000)) throw new TimeoutException("Test window cleanup timed out");
        ready.Dispose();
        if(failure!=null) throw new Exception("Test window loop failed",failure);
    }
}
'@
$testWindows = [CodeyTrayTestWindows]::new()
try {
    $found = [Codey.TrayRepair]::Find([uint32]$PID)
    Assert-Tray ($found -contains $testWindows.First -and $found -contains $testWindows.Second) 'Both owned tray windows must be found'
    Assert-Tray ($found -notcontains $testWindows.Other) 'Ordinary app windows must be excluded'
    Assert-Tray ([Codey.TrayRepair]::IsTrayClass('OwlElectron_NotifyIconHostWindow')) 'Current host tray class must be supported'
    Assert-TrayRefused { [Codey.TrayRepair]::Refresh(0, [uint32]$PID) }
    Assert-TrayRefused { [Codey.TrayRepair]::Refresh(-1, [uint32]$PID) }
    Assert-TrayRefused { [Codey.TrayRepair]::Refresh($testWindows.First, 0) }
    Assert-TrayRefused { [Codey.TrayRepair]::Refresh($testWindows.First, [uint32]($PID + 1)) }
    Assert-TrayRefused { [Codey.TrayRepair]::Refresh($testWindows.Other, [uint32]$PID) }
    Assert-Tray ($testWindows.Count($testWindows.First) -eq 0) 'Rejected targets must not receive messages'
    [Codey.TrayRepair]::Refresh($testWindows.First, [uint32]$PID)
    Assert-Tray ($testWindows.Count($testWindows.First) -eq 1) 'Refresh message must reach selected tray window'
    Assert-Tray ($testWindows.Count($testWindows.Second) -eq 0) 'Refresh must not broadcast to other tray windows'
    Assert-Tray ($testWindows.Count($testWindows.Other) -eq 0) 'Refresh must not reach ordinary windows'
    Write-Host 'PASS: tray classes, PID ownership, null/broadcast/ordinary window refusal, bounded unicast delivery'
} finally { $testWindows.Dispose() }
Write-Host 'ALL TRAY REPAIR TESTS PASSED'
