use super::*;
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
    mpsc,
};
use std::thread::{self, JoinHandle};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::Win32::Foundation::{HINSTANCE, LRESULT};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Shell::{
    NIF_GUID, NIF_ICON, NIF_MESSAGE, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
    NOTIFYICONIDENTIFIER, Shell_NotifyIconGetRect, Shell_NotifyIconW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, HWND_BROADCAST,
    IDI_APPLICATION, LoadIconW, MSG, PostMessageW, PostQuitMessage, RegisterClassW,
    UnregisterClassW, WNDCLASSW, WS_POPUP,
};
use windows::core::{GUID, PCWSTR};

static TEST_LOCK: Mutex<()> = Mutex::new(());
static ACTIVE_GUID: Mutex<Option<GUID>> = Mutex::new(None);
static REFRESH_COUNT: AtomicUsize = AtomicUsize::new(0);
static RESET_ADDED: AtomicBool = AtomicBool::new(false);
static CALLBACK_DELAY_MS: AtomicU32 = AtomicU32::new(0);
const STOP: u32 = 0x8002;

fn icon_data(window: HWND, guid: GUID) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: window,
        uID: 1,
        uFlags: NIF_GUID | NIF_MESSAGE | NIF_ICON,
        uCallbackMessage: 0x8001,
        guidItem: guid,
        hIcon: unsafe { LoadIconW(None, IDI_APPLICATION) }.unwrap_or_default(),
        ..Default::default()
    }
}

unsafe extern "system" fn window_proc(
    window: HWND,
    message: u32,
    wp: WPARAM,
    lp: LPARAM,
) -> LRESULT {
    if message == STOP {
        unsafe { PostQuitMessage(0) };
        return LRESULT(0);
    }
    if message == unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) } {
        REFRESH_COUNT.fetch_add(1, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(
            CALLBACK_DELAY_MS.load(Ordering::SeqCst) as u64,
        ));
        if let Ok(guid) = ACTIVE_GUID.lock()
            && let Some(guid) = *guid
        {
            let data = icon_data(window, guid);
            let _ = unsafe { Shell_NotifyIconW(NIM_DELETE, &data) };
            RESET_ADDED.store(
                unsafe { Shell_NotifyIconW(NIM_ADD, &data) }.as_bool(),
                Ordering::SeqCst,
            );
        }
        return LRESULT(0);
    }
    unsafe { DefWindowProcW(window, message, wp, lp) }
}

struct Fixture {
    window: usize,
    other: usize,
    guid: GUID,
    duplicate_add: bool,
    thread: Option<JoinHandle<()>>,
}

impl Fixture {
    fn new(orphan: bool, duplicate: bool, legacy_class: bool) -> Self {
        REFRESH_COUNT.store(0, Ordering::SeqCst);
        RESET_ADDED.store(false, Ordering::SeqCst);
        CALLBACK_DELAY_MS.store(0, Ordering::SeqCst);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let guid = GUID::from_u128(
            0x5be14be280bd45c2a030000000000000 ^ nonce ^ std::process::id() as u128,
        );
        *ACTIVE_GUID.lock().unwrap() = orphan.then_some(guid);
        let (ready_tx, ready_rx) = mpsc::channel();
        let thread = thread::spawn(move || {
            let mut windows = Vec::new();
            let mut classes = Vec::new();
            let instance = HINSTANCE(unsafe { GetModuleHandleW(None) }.unwrap().0);
            let tray_class = if legacy_class {
                w!("Electron_NotifyIconHostWindow")
            } else {
                w!("OwlElectron_NotifyIconHostWindow")
            };
            let ordinary_class = w!("CodeyTrayRecoveryTestWindow");
            let result = (|| -> Result<()> {
                for class in [tray_class, ordinary_class] {
                    let spec = WNDCLASSW {
                        lpfnWndProc: Some(window_proc),
                        hInstance: instance,
                        lpszClassName: class,
                        ..Default::default()
                    };
                    ensure!(
                        unsafe { RegisterClassW(&spec) } != 0,
                        "test window class registration"
                    );
                    classes.push(class);
                }
                let create = |class: PCWSTR| unsafe {
                    CreateWindowExW(
                        Default::default(),
                        class,
                        w!(""),
                        WS_POPUP,
                        0,
                        0,
                        0,
                        0,
                        None,
                        None,
                        instance,
                        None,
                    )
                };
                if orphan {
                    let old = create(tray_class)?;
                    windows.push(old);
                    ensure!(
                        unsafe { Shell_NotifyIconW(NIM_ADD, &icon_data(old, guid)) }.as_bool(),
                        "initial test tray registration"
                    );
                    // Same observable state as a forced exit: dead HWND and no NIM_DELETE.
                    unsafe { DestroyWindow(old) }?;
                    windows.pop();
                }
                let window = create(tray_class)?;
                windows.push(window);
                let other = create(ordinary_class)?;
                windows.push(other);
                if duplicate {
                    windows.push(create(tray_class)?);
                }
                let duplicate_add = orphan
                    && unsafe { Shell_NotifyIconW(NIM_ADD, &icon_data(window, guid)) }.as_bool();
                if orphan {
                    ensure!(
                        unsafe { Shell_NotifyIconW(NIM_MODIFY, &icon_data(window, guid)) }
                            .as_bool(),
                        "orphan still accepts image modifications"
                    );
                }
                ready_tx
                    .send(Ok((window.0 as usize, other.0 as usize, duplicate_add)))
                    .unwrap();
                let mut msg = MSG::default();
                loop {
                    let code = unsafe { GetMessageW(&mut msg, None, 0, 0) }.0;
                    if code <= 0 {
                        break;
                    }
                    unsafe { DispatchMessageW(&msg) };
                }
                Ok(())
            })();
            if let Some(&window) = windows.first()
                && orphan
            {
                let _ = unsafe { Shell_NotifyIconW(NIM_DELETE, &icon_data(window, guid)) };
            }
            for window in windows {
                let _ = unsafe { DestroyWindow(window) };
            }
            for class in classes {
                let _ = unsafe { UnregisterClassW(class, instance) };
            }
            if let Err(error) = result {
                let _ = ready_tx.send(Err(format!("{error:#}")));
            }
        });
        let (window, other, duplicate_add) = ready_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap();
        Self {
            window,
            other,
            guid,
            duplicate_add,
            thread: Some(thread),
        }
    }

    fn hwnd(&self) -> HWND {
        HWND(self.window as *mut _)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = unsafe { PostMessageW(self.hwnd(), STOP, WPARAM(0), LPARAM(0)) };
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
        *ACTIVE_GUID.lock().unwrap() = None;
        CALLBACK_DELAY_MS.store(0, Ordering::SeqCst);
    }
}

fn current_target() -> ProcessTarget {
    ProcessTarget::open(std::process::id(), &std::env::current_exe().unwrap()).unwrap()
}

#[test]
fn restart_rebinds_an_orphaned_guid_instead_of_trusting_get_rect() {
    let _lock = TEST_LOCK.lock().unwrap();
    let fixture = Fixture::new(true, false, false);
    assert!(
        !fixture.duplicate_add,
        "must reproduce the stale GUID registration"
    );
    let id = NOTIFYICONIDENTIFIER {
        cbSize: std::mem::size_of::<NOTIFYICONIDENTIFIER>() as u32,
        guidItem: fixture.guid,
        ..Default::default()
    };
    assert!(
        unsafe { Shell_NotifyIconGetRect(&id) }.is_ok(),
        "orphan can still have a rectangle"
    );
    assert_eq!(
        refresh_when_ready(&current_target(), Duration::from_secs(3)).unwrap(),
        RefreshOutcome::Requested
    );
    assert_eq!(REFRESH_COUNT.load(Ordering::SeqCst), 1);
    assert!(
        RESET_ADDED.load(Ordering::SeqCst),
        "replacement must successfully register"
    );
    let rect = unsafe { Shell_NotifyIconGetRect(&id) }.unwrap();
    assert!(rect.right > rect.left && rect.bottom > rect.top);
}

#[test]
fn refuses_invalid_foreign_and_ordinary_windows() {
    let _lock = TEST_LOCK.lock().unwrap();
    let fixture = Fixture::new(false, false, false);
    let target = current_target();
    assert!(refresh_owned_window(&target, HWND::default()).is_err());
    assert!(refresh_owned_window(&target, HWND_BROADCAST).is_err());
    assert!(refresh_owned_window(&target, HWND(fixture.other as *mut _)).is_err());
    let mut wrong_owner = current_target();
    wrong_owner.process_id = std::process::id().wrapping_add(1);
    assert!(refresh_owned_window(&wrong_owner, fixture.hwnd()).is_err());
    assert_eq!(REFRESH_COUNT.load(Ordering::SeqCst), 0);
    assert!(ProcessTarget::open(0, &std::env::current_exe().unwrap()).is_err());
    assert!(
        ProcessTarget::open(
            std::process::id(),
            Path::new("C:/not-the-launched-host.exe")
        )
        .is_err()
    );
}

#[test]
fn refuses_ambiguous_tray_windows_without_broadcasting() {
    let _lock = TEST_LOCK.lock().unwrap();
    let _fixture = Fixture::new(false, true, false);
    assert!(refresh_when_ready(&current_target(), Duration::from_secs(1)).is_err());
    assert_eq!(REFRESH_COUNT.load(Ordering::SeqCst), 0);
}

#[test]
fn supports_the_standard_electron_tray_class() {
    let _lock = TEST_LOCK.lock().unwrap();
    let _fixture = Fixture::new(false, false, true);
    assert_eq!(
        refresh_when_ready(&current_target(), Duration::from_secs(3)).unwrap(),
        RefreshOutcome::Requested
    );
    assert_eq!(REFRESH_COUNT.load(Ordering::SeqCst), 1);
}

#[test]
fn missing_tray_window_has_a_bounded_readiness_wait() {
    let _lock = TEST_LOCK.lock().unwrap();
    let started = Instant::now();
    assert_eq!(
        refresh_when_ready(&current_target(), Duration::from_millis(150)).unwrap(),
        RefreshOutcome::NotReady
    );
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn unresponsive_tray_does_not_hang_launch_or_retry() {
    let _lock = TEST_LOCK.lock().unwrap();
    let fixture = Fixture::new(false, false, false);
    CALLBACK_DELAY_MS.store(MESSAGE_TIMEOUT_MS + 1000, Ordering::SeqCst);
    let started = Instant::now();
    assert!(refresh_owned_window(&current_target(), fixture.hwnd()).is_err());
    assert!(started.elapsed() < Duration::from_millis(u64::from(MESSAGE_TIMEOUT_MS + 750)));
    assert_eq!(REFRESH_COUNT.load(Ordering::SeqCst), 1);
}

#[test]
fn exited_process_handle_prevents_retargeting_a_reused_pid() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let _lock = TEST_LOCK.lock().unwrap();
    let fixture = Fixture::new(false, false, false);
    let executable =
        PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe");
    let mut child = Command::new(&executable)
        .args(["/d", "/c", "pause"])
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let target = ProcessTarget::open(child.id(), &executable);
    child.kill().unwrap();
    child.wait().unwrap();
    let mut target = target.unwrap();
    // A reused PID could now name our window, but the retained process handle is dead.
    target.process_id = std::process::id();
    assert_eq!(
        refresh_when_ready(&target, Duration::from_secs(1)).unwrap(),
        RefreshOutcome::ProcessExited
    );
    assert!(refresh_owned_window(&target, fixture.hwnd()).is_err());
    assert_eq!(REFRESH_COUNT.load(Ordering::SeqCst), 0);
}
