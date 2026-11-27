#requires -Version 7.0
[CmdletBinding()]
param([string]$ExecutablePath, [switch]$DiagnoseOnly)

$ErrorActionPreference = 'Stop'

function Initialize-CodeyTrayApi {
    if ('Codey.TrayRepair' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
namespace Codey {
    public static class TrayRepair {
        public delegate bool EnumProc(IntPtr hwnd, IntPtr state);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr state);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint RegisterWindowMessage(string name);
        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, UIntPtr wp, IntPtr lp, uint flags, uint timeout, out UIntPtr result);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string name, string title);
        public static bool IsTrayClass(string name) {
            return name == "Electron_NotifyIconHostWindow" || name == "OwlElectron_NotifyIconHostWindow";
        }
        static bool Matches(IntPtr hwnd, uint pid) {
            if (hwnd == IntPtr.Zero || pid == 0) return false;
            GetWindowThreadProcessId(hwnd, out uint owner);
            var name = new StringBuilder(256);
            GetClassName(hwnd, name, name.Capacity);
            return owner == pid && IsTrayClass(name.ToString());
        }
        public static long[] Find(uint pid) {
            var windows = new List<long>();
            if (!EnumWindows((hwnd, state) => {
                if (Matches(hwnd, pid)) windows.Add(hwnd.ToInt64());
                return true;
            }, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return windows.ToArray();
        }
        public static void Refresh(long handle, uint expectedPid) {
            var hwnd = new IntPtr(handle);
            if (!Matches(hwnd, expectedPid)) throw new InvalidOperationException("Tray window owner or class changed.");
            if (FindWindow("Shell_TrayWnd", null) == IntPtr.Zero)
                throw new InvalidOperationException("Windows taskbar is not ready.");
            uint message = RegisterWindowMessage("TaskbarCreated");
            if (message == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
            // Unicast to the validated tray host only. Never broadcast or restart Explorer.
            if (SendMessageTimeout(hwnd, message, UIntPtr.Zero, IntPtr.Zero, 3, 1500, out _) == IntPtr.Zero)
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Tray refresh failed or timed out.");
        }
    }
}
'@
}

function Get-CodeyTrayTarget {
    param([string]$Path)
    $expected = $null
    if ($Path) {
        $expected = (Resolve-Path -LiteralPath $Path).Path
        if (-not (Test-Path -LiteralPath $expected -PathType Leaf)) { throw '请指定宿主 EXE 文件。' }
    }
    $candidates = @()
    foreach ($item in @(Get-Process -Name Codex,ChatGPT -ErrorAction SilentlyContinue)) {
        try {
            $image = $item.Path
            if (-not $image -or ($expected -and $image -ine $expected)) { continue }
            # Exclude the Codex CLI and unrelated processes with the same name.
            $asar = Join-Path (Split-Path -Parent $image) 'resources\app.asar'
            if (-not (Test-Path -LiteralPath $asar -PathType Leaf)) { continue }
            foreach ($hwnd in [Codey.TrayRepair]::Find([uint32]$item.Id)) {
                $candidates += [pscustomobject]@{
                    ProcessId = $item.Id; ExecutablePath = $image
                    StartedAt = $item.StartTime.ToUniversalTime()
                    WindowHandle = $hwnd
                }
            }
        } catch [System.ComponentModel.Win32Exception] {
            # A process may exit during enumeration. Never target an unknown owner.
            continue
        }
    }
    if ($candidates.Count -eq 0) {
        throw '未找到 Codex/ChatGPT 的托盘窗口；宿主可能已销毁托盘对象，此工具无法重建它。'
    }
    if ($candidates.Count -ne 1) {
        throw '发现多个宿主托盘窗口；请使用 -ExecutablePath 指定需要恢复的宿主 EXE。'
    }
    return $candidates[0]
}

function Invoke-CodeyTrayRepair {
    param([string]$Path, [switch]$ReadOnly)
    Initialize-CodeyTrayApi
    $target = Get-CodeyTrayTarget -Path $Path
    if (-not $ReadOnly) {
        # Recheck identity immediately before sending, including PID reuse.
        $current = Get-Process -Id $target.ProcessId -ErrorAction Stop
        if ($current.Path -ine $target.ExecutablePath -or $current.StartTime.ToUniversalTime() -ne $target.StartedAt) {
            throw '宿主进程已改变，请重新运行。'
        }
        [Codey.TrayRepair]::Refresh($target.WindowHandle, [uint32]$target.ProcessId)
    }
    [pscustomobject]@{
        Time = (Get-Date).ToString('o'); ProcessId = $target.ProcessId
        ExecutablePath = $target.ExecutablePath; WindowHandle = $target.WindowHandle
        RefreshRequested = -not $ReadOnly
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        Invoke-CodeyTrayRepair -Path $ExecutablePath -ReadOnly:$DiagnoseOnly | ConvertTo-Json
        if (-not $DiagnoseOnly) {
            Write-Host '已请求宿主重新注册托盘图标。若仍不可见，请先查看时钟旁的 ^ 隐藏图标区。'
            Write-Host '消息送达不等于图标已恢复；宿主已销毁托盘对象或系统拒绝注册时仍需进一步诊断。'
        }
    } catch {
        Write-Error $_ -ErrorAction Continue
        exit 1
    }
}
