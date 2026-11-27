//! Rebind the host's tray after launch. A forced exit can leave a GUID registered
//! to a dead window: NIM_ADD then fails while NIM_MODIFY/GetRect still succeed.
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use windows::Win32::Foundation::{BOOL, HANDLE, HWND, LPARAM, WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    QueryFullProcessImageNameW, WaitForSingleObject,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowW, GetClassNameW, GetWindowThreadProcessId, RegisterWindowMessageW,
    SMTO_ABORTIFHUNG, SMTO_BLOCK, SMTO_ERRORONEXIT, SendMessageTimeoutW,
};
use windows::core::{PWSTR, w};

const READY_TIMEOUT: Duration = Duration::from_secs(15);
const WINDOW_SETTLE: Duration = Duration::from_millis(500);
const POLL_MS: u32 = 100;
const MESSAGE_TIMEOUT_MS: u32 = 1500;

struct ProcessTarget {
    // Keeping the original kernel handle avoids following a reused PID after exit.
    handle: OwnedHandle,
    process_id: u32,
}

impl ProcessTarget {
    fn open(process_id: u32, expected_executable: &Path) -> Result<Self> {
        ensure!(process_id != 0, "托盘恢复缺少宿主进程身份");
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                process_id,
            )
        }
        .context("打开托盘宿主进程失败")?;
        let target = Self {
            handle: unsafe { OwnedHandle::from_raw_handle(handle.0) },
            process_id,
        };
        let mut buffer = vec![0u16; 32768];
        let mut length = buffer.len() as u32;
        unsafe {
            QueryFullProcessImageNameW(
                target.raw(),
                Default::default(),
                PWSTR(buffer.as_mut_ptr()),
                &mut length,
            )
        }
        .context("读取托盘宿主路径失败")?;
        let actual = PathBuf::from(OsString::from_wide(&buffer[..length as usize]));
        ensure!(
            codey_runtime_core::windows_process_paths_equal(&actual, expected_executable),
            "托盘宿主路径与本次启动目标不一致"
        );
        Ok(target)
    }

    fn raw(&self) -> HANDLE {
        HANDLE(self.handle.as_raw_handle())
    }

    fn exited(&self, timeout_ms: u32) -> Result<bool> {
        match unsafe { WaitForSingleObject(self.raw(), timeout_ms) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => bail!("无法确认托盘宿主进程状态"),
        }
    }
}

/// Capture identity before scheduling; recovery is bounded and never blocks launch.
pub(super) fn schedule_startup_refresh(process_id: Option<u32>, app_dir: &Path) {
    let Some(process_id) = process_id else { return };
    let executable = codey_runtime_core::app_paths::build_codex_executable(app_dir);
    let target = ProcessTarget::open(process_id, &executable);
    let _worker = tokio::task::spawn_blocking(move || {
        let started = Instant::now();
        let result = target.and_then(|target| refresh_when_ready(&target, READY_TIMEOUT));
        let detail = match result {
            Ok(outcome) => serde_json::json!({
                "processId": process_id, "status": outcome.status(), "elapsedMs": started.elapsed().as_millis(),
            }),
            Err(error) => serde_json::json!({
                "processId": process_id, "status": "failed", "error": format!("{error:#}"),
                "elapsedMs": started.elapsed().as_millis(),
            }),
        };
        let _ = codey_runtime_core::diagnostic_log::append_diagnostic_log(
            "launcher.windows_tray_refresh",
            detail,
        );
    });
}

#[derive(Debug, PartialEq, Eq)]
enum RefreshOutcome {
    Requested,
    ProcessExited,
    NotReady,
}

impl RefreshOutcome {
    fn status(&self) -> &'static str {
        match self {
            Self::Requested => "refresh_requested",
            Self::ProcessExited => "process_exited",
            Self::NotReady => "window_not_ready",
        }
    }
}

fn refresh_when_ready(target: &ProcessTarget, timeout: Duration) -> Result<RefreshOutcome> {
    let deadline = Instant::now() + timeout;
    let mut candidate = None;
    while Instant::now() < deadline {
        if target.exited(0)? {
            return Ok(RefreshOutcome::ProcessExited);
        }
        let windows = find_tray_windows(target.process_id)?;
        ensure!(windows.len() <= 1, "发现多个宿主托盘窗口，取消自动恢复");
        if let Some(&window) = windows.first() {
            let (previous, since) = candidate.get_or_insert((window, Instant::now()));
            if *previous != window {
                *previous = window;
                *since = Instant::now();
            }
            if since.elapsed() >= WINDOW_SETTLE
                && unsafe { FindWindowW(w!("Shell_TrayWnd"), None) }.is_ok()
            {
                refresh_owned_window(target, HWND(window as *mut _))?;
                return Ok(RefreshOutcome::Requested);
            }
        } else {
            candidate = None;
        }
        if target.exited(POLL_MS)? {
            return Ok(RefreshOutcome::ProcessExited);
        }
    }
    Ok(RefreshOutcome::NotReady)
}

fn matches_tray_window(window: HWND, process_id: u32) -> bool {
    if window.is_invalid() || process_id == 0 {
        return false;
    }
    let mut owner = 0;
    unsafe {
        GetWindowThreadProcessId(window, Some(&mut owner));
    }
    if owner != process_id {
        return false;
    }
    let mut name = [0u16; 128];
    let length = unsafe { GetClassNameW(window, &mut name) };
    if length <= 0 {
        return false;
    }
    matches!(
        String::from_utf16_lossy(&name[..length as usize]).as_str(),
        "Electron_NotifyIconHostWindow" | "OwlElectron_NotifyIconHostWindow"
    )
}

struct WindowSearch {
    process_id: u32,
    windows: Vec<usize>,
}

unsafe extern "system" fn collect_window(window: HWND, data: LPARAM) -> BOOL {
    let search = unsafe { &mut *(data.0 as *mut WindowSearch) };
    if matches_tray_window(window, search.process_id) {
        search.windows.push(window.0 as usize);
    }
    BOOL(1)
}

fn find_tray_windows(process_id: u32) -> Result<Vec<usize>> {
    let mut search = WindowSearch {
        process_id,
        windows: Vec::new(),
    };
    unsafe { EnumWindows(Some(collect_window), LPARAM(&mut search as *mut _ as isize)) }
        .context("枚举宿主托盘窗口失败")?;
    Ok(search.windows)
}

fn refresh_owned_window(target: &ProcessTarget, window: HWND) -> Result<()> {
    ensure!(!target.exited(0)?, "托盘宿主已退出");
    ensure!(
        matches_tray_window(window, target.process_id),
        "托盘窗口身份已改变"
    );
    unsafe { FindWindowW(w!("Shell_TrayWnd"), None) }.context("Windows 任务栏尚未就绪")?;
    let message = unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) };
    ensure!(message != 0, "无法注册托盘恢复消息");
    // Only the host can safely delete/re-add its signed GUID with its cached icon.
    // GetRect alone can see a dead instance's registration, so do this once per launch.
    let delivered = unsafe {
        SendMessageTimeoutW(
            window,
            message,
            WPARAM(0),
            LPARAM(0),
            SMTO_BLOCK | SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
            MESSAGE_TIMEOUT_MS,
            None,
        )
    };
    ensure!(delivered.0 != 0, "托盘恢复消息失败或超时");
    Ok(())
}

#[cfg(test)]
mod tests;
