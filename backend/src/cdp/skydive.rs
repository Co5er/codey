//! Portable Windows has no execution alias. Keep a single local settings channel
//! per renderer, tied to the bridge lifetime and to the active desktop account.
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use codey_runtime_core::bridge::{BridgeHandler, evaluate_script_with_await_promise_timeout};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::time::{sleep, timeout};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Pipes::GetNamedPipeClientProcessId;

pub(super) const EXE: &str = "resources/skydive/Skydive.exe";
const CLI: &str = "resources/codex.exe";
// Desktop 26.1218.6710.0. Recheck the private protocol before adding another build.
const SKY_SHA: &str = "889a934f2d68cb5109c9bd70bc2dc812cd0b8c76342bd1e9e2c909fa94f7366a";
const CLI_SHA: &str = "354298e06c4272b6e5413bfd0554bc8f35e7862bc0dabe432909948964751beb";
const MAX_FRAME: usize = 512 * 1024;
const ACCOUNT_ERROR: &str = "当前 Codex 账号未启用 Skydive 或登录状态已变化";
const PIPE_ERROR: &str = "Skydive 设置通道已关闭，请重新打开";
type Pipe = BufReader<NamedPipeServer>;
type Ack = oneshot::Sender<Result<()>>;

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Login {
    #[serde(rename = "userID")]
    user: String,
    #[serde(rename = "accountID")]
    account: String,
    #[serde(rename = "sdkKey")]
    sdk: String,
}

async fn login(ws: &str, consume: bool) -> Result<Login> {
    // Codey's CDP evaluator leaves returnByValue unset. An object would only
    // yield a remote handle. Never put the returned identity into bridge logs.
    let script = if consume {
        "JSON.stringify(window.__codeyPortableSkydive?.(true))"
    } else {
        "JSON.stringify(window.__codeyPortableSkydive?.(false))"
    };
    let response =
        evaluate_script_with_await_promise_timeout(ws, script, false, Duration::from_secs(2))
            .await
            .map_err(|_| anyhow::anyhow!(ACCOUNT_ERROR))?;
    let login: Login = super::runtime_value(&response)
        .and_then(Value::as_str)
        .filter(|s| s.len() <= 2048)
        .and_then(|s| serde_json::from_str(s).ok())
        .context(ACCOUNT_ERROR)?;
    ensure!(
        [&login.user, &login.account, &login.sdk]
            .iter()
            .all(|s| !s.trim().is_empty() && s.len() <= 256),
        ACCOUNT_ERROR
    );
    Ok(login)
}

struct Verified {
    exe: PathBuf,
    cli: PathBuf,
    _files: [std::fs::File; 2],
}

fn verify(app: &Path) -> Result<Verified> {
    use ring::digest;
    use std::io::Read;
    use std::os::windows::fs::OpenOptionsExt;
    let root = app.canonicalize().context("找不到当前 Codex 目录")?;
    let check = |path: &str, expected: &str| -> Result<std::fs::File> {
        let file = root.join(path);
        ensure!(
            file.is_file() && file.canonicalize().ok().as_ref() == Some(&file),
            "Skydive 或 Codex CLI 路径异常"
        );
        // Keep each executable open for reading only while the companion uses it.
        let mut handle = std::fs::File::options()
            .read(true)
            .share_mode(1)
            .open(file)
            .context("读取 Skydive 或 Codex CLI 失败")?;
        let mut hash = digest::Context::new(&digest::SHA256);
        let mut buf = [0; 64 * 1024];
        loop {
            let n = handle.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        let actual: String = hash
            .finish()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        ensure!(
            actual == expected,
            "此版 Skydive 或 Codex CLI 尚未适配，请核对便携版文件"
        );
        Ok(handle)
    };
    Ok(Verified {
        exe: app.join(EXE),
        cli: app.join(CLI),
        _files: [check(EXE, SKY_SHA)?, check(CLI, CLI_SHA)?],
    })
}

fn random_hex<const N: usize>() -> Result<String> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow::anyhow!("无法创建 Skydive 设置通道"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

// read_until is cancel safe. Retain a partial line across select! iterations and
// count those bytes toward the bound even if another branch won the last poll.
async fn frame(reader: &mut (impl AsyncBufRead + Unpin), buf: &mut Vec<u8>) -> Result<()> {
    let left = (MAX_FRAME + 1).saturating_sub(buf.len());
    let n = reader
        .take(left as u64)
        .read_until(b'\n', buf)
        .await
        .context(PIPE_ERROR)?;
    ensure!(
        n > 0 && buf.len() <= MAX_FRAME && buf.pop() == Some(b'\n'),
        PIPE_ERROR
    );
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    Ok(())
}

async fn send(pipe: &mut Pipe, data: Value) -> Result<()> {
    let mut bytes = data.to_string().into_bytes();
    bytes.push(b'\n');
    timeout(Duration::from_secs(2), pipe.get_mut().write_all(&bytes))
        .await
        .context(PIPE_ERROR)?
        .context(PIPE_ERROR)
}

async fn open_window(pipe: &mut Pipe) -> Result<()> {
    send(pipe, json!({"sequence":0,"open":true,"sidebar":false})).await
}

async fn message(pipe: &mut Pipe, buf: &mut Vec<u8>) -> Result<bool> {
    frame(pipe, buf).await?;
    let reply = serde_json::from_slice::<Value>(buf).ok();
    buf.clear();
    let Some(reply) = reply.filter(|r| r.get("event").is_none()) else {
        return Ok(false);
    };
    let Some(seq) = reply["sequence"].as_i64() else {
        return Ok(false);
    };
    if seq < -1 && reply["measureLauncher"] == true {
        // A standalone launch has no sidebar anchor.
        send(pipe, json!({"sequence":seq})).await?;
    }
    ensure!(
        !reply["error"].as_str().is_some_and(|s| !s.is_empty()),
        "Skydive 报告设置错误"
    );
    Ok(seq == -1 && reply["visible"].is_boolean())
}

async fn attach(pipe: &mut Pipe, pid: u32, token: &str, ws: &str, account: &Login) -> Result<()> {
    pipe.get_ref().connect().await.context(PIPE_ERROR)?;
    let mut peer = 0;
    // SAFETY: the server owns the live HANDLE for this call.
    unsafe { GetNamedPipeClientProcessId(HANDLE(pipe.get_ref().as_raw_handle()), &mut peer) }
        .context(PIPE_ERROR)?;
    ensure!(peer == pid, "Skydive 进程验证失败");
    let mut buf = Vec::new();
    frame(pipe, &mut buf).await?;
    ensure!(buf == token.as_bytes(), "Skydive 通道验证失败");
    buf.clear();
    ensure!(login(ws, false).await? == *account, ACCOUNT_ERROR);
    send(pipe, json!({"sequence":0,"login":account})).await?;
    // During onboarding the launcher reports visible=false even with a setup window.
    while !message(pipe, &mut buf).await? {}
    open_window(pipe).await
}

struct Session {
    account: Arc<Login>,
    reopen: mpsc::Sender<Ack>,
    task: tokio::task::JoinHandle<()>,
}

async fn serve(
    mut pipe: Pipe,
    mut child: Child,
    ws: Arc<str>,
    account: Arc<Login>,
    mut requests: mpsc::Receiver<Ack>,
) {
    let mut buf = Vec::new();
    let mut check = tokio::time::interval(Duration::from_secs(10));
    check.tick().await;
    loop {
        tokio::select! {
            _ = child.wait() => return,
            reply = message(&mut pipe, &mut buf) => if reply.is_err() { break; },
            request = requests.recv() => {
                let Some(ack) = request else { break };
                let result = open_window(&mut pipe).await;
                let failed = result.is_err();
                let _ = ack.send(result);
                if failed { break; }
            }
            _ = check.tick() => {
                if login(&ws, false).await.ok().as_ref() != Some(account.as_ref()) {break;}
            }
        }
    }
    // Closing the settings socket is the native shutdown signal.
    drop(pipe);
    let _ = child.wait().await;
}

async fn start(app: PathBuf, ws: Arc<str>, account: Arc<Login>) -> Result<Session> {
    let guards = tokio::task::spawn_blocking(move || verify(&app))
        .await
        .context("Skydive 校验失败")??;
    let path = format!(r"\\.\pipe\codex-skydive-{}", random_hex::<16>()?);
    let secret = random_hex::<32>()?;
    let server = ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .max_instances(1)
        .create(&path)
        .context(PIPE_ERROR)?;
    let mut pipe = BufReader::new(server);
    let mut cmd = Command::new(&guards.exe);
    cmd.current_dir(guards.exe.parent().context(PIPE_ERROR)?)
        .env_clear();
    for key in [
        "SystemRoot",
        "SystemDrive",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "TEMP",
        "TMP",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let mut child = cmd
        .env("CODEX_HOME", crate::codex_config::codex_home())
        .env("CODEX_CLI_PATH", &guards.cli)
        .env("SKYDIVE_SETTINGS_SOCKET", path)
        .env("SKYDIVE_SETTINGS_TOKEN", &secret)
        .creation_flags(codey_runtime_core::windows_create_no_window())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .context("启动便携版 Skydive 失败")?;
    let pid = child.id().context(PIPE_ERROR)?;
    tokio::select! {
        _ = child.wait() => anyhow::bail!("Skydive 在启动时提前退出"),
        result = timeout(Duration::from_secs(7), attach(&mut pipe,pid,&secret,&ws,&account)) => {
            result.context("Skydive 设置握手超时")??;
        }
    }
    sleep(Duration::from_millis(450)).await;
    ensure!(child.try_wait()?.is_none(), "Skydive 打开窗口时退出");
    let (reopen, requests) = mpsc::channel(1);
    let owner = account.clone();
    let task = tokio::spawn(async move {
        serve(pipe, child, ws, owner, requests).await;
        drop(guards);
    });
    Ok(Session {
        account,
        reopen,
        task,
    })
}

async fn open(current: &Mutex<Option<Session>>, app: PathBuf, ws: Arc<str>) -> Result<()> {
    let mut current = current.lock().await;
    let account = login(&ws, true).await?;
    if let Some(session) = current.as_ref()
        && !session.task.is_finished()
        && *session.account == account
        && !session.reopen.is_closed()
    {
        let (ack, rx) = oneshot::channel();
        session
            .reopen
            .send(ack)
            .await
            .map_err(|_| anyhow::anyhow!(PIPE_ERROR))?;
        return timeout(Duration::from_secs(4), rx)
            .await
            .context(PIPE_ERROR)?
            .context(PIPE_ERROR)?;
    }
    if let Some(old) = current.take() {
        drop(old.reopen);
        timeout(Duration::from_secs(4), old.task)
            .await
            .context("旧 Skydive 尚未退出")?
            .context(PIPE_ERROR)?;
    }
    *current = Some(start(app, ws, Arc::new(account)).await?);
    Ok(())
}

pub(super) fn bridge(next: BridgeHandler, ws: Arc<str>, app: PathBuf) -> BridgeHandler {
    let current = Arc::new(Mutex::new(None));
    Arc::new(move |path, payload| {
        if path != "/skydive/open" {
            return next(path, payload);
        }
        let (current, app, ws) = (current.clone(), app.clone(), ws.clone());
        Box::pin(async move {
            Ok(match open(&current, app, ws).await {
                Ok(()) => json!({"status":"ok"}),
                Err(e) => json!({"status":"failed","message":e.to_string()}),
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::windows::named_pipe::ClientOptions;

    #[tokio::test]
    async fn identity_uses_cdp_string_values_and_rejects_missing_account() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for (click, data) in [
                (true, json!({"userID":"u","accountID":"a","sdkKey":"s"})),
                (false, json!({"userID":"u","sdkKey":"s"})),
                (false, Value::Null),
            ] {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                let message = socket.next().await.unwrap().unwrap();
                let request: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                assert_eq!(request["method"], "Runtime.evaluate");
                assert_eq!(
                    request["params"]["expression"],
                    format!("JSON.stringify(window.__codeyPortableSkydive?.({click}))")
                );
                let response = json!({"id":request["id"],"result":{"result":{
                    "type":"string","value":data.to_string()
                }}});
                socket
                    .send(Message::text(response.to_string()))
                    .await
                    .unwrap();
            }
        });
        assert_eq!(login(&url, true).await.unwrap().account, "a");
        assert!(login(&url, false).await.is_err());
        assert!(login(&url, false).await.is_err());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn frames_are_bounded_and_line_delimited() {
        let mut bytes = &b"hello\r\nnext\nlast"[..];
        let mut buf = Vec::new();
        frame(&mut bytes, &mut buf).await.unwrap();
        assert_eq!(buf, b"hello");
        buf.clear();
        frame(&mut bytes, &mut buf).await.unwrap();
        assert_eq!(buf, b"next");
        buf.clear();
        assert!(frame(&mut bytes, &mut buf).await.is_err());
        buf.resize(MAX_FRAME, 0);
        assert!(frame(&mut &b"x\n"[..], &mut buf).await.is_err());
        assert_eq!(buf.len(), MAX_FRAME + 1);
    }

    #[test]
    fn only_portable_scripts_add_launcher_and_unverified_files_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let mut prepared = super::super::prepare_injection_scripts(true, true, true, &[]);
        let original = prepared.clone();
        prepared.enable_portable_skydive(dir.path());
        assert!(prepared.portable_skydive.is_none());
        let file = dir.path().join(EXE);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"placeholder").unwrap();
        assert!(verify(dir.path()).is_err());
        prepared.enable_portable_skydive(dir.path());
        prepared.enable_portable_skydive(dir.path());
        assert_eq!(prepared.scripts.len(), original.scripts.len() + 1);
        assert!(prepared.scripts.last().unwrap().contains("/skydive/open"));
        assert!(original.portable_skydive.is_none());
    }

    #[tokio::test]
    async fn pipe_requires_both_known_pid_and_handshake_before_login() {
        for (pid, expected) in [(0, "进程验证失败"), (std::process::id(), "通道验证失败")]
        {
            let name = format!(r"\\.\pipe\codey-test-{}", random_hex::<16>().unwrap());
            let mut server = BufReader::new(
                ServerOptions::new()
                    .first_pipe_instance(true)
                    .create(&name)
                    .unwrap(),
            );
            let mut client = ClientOptions::new().open(&name).unwrap();
            client.write_all(b"bogus\n").await.unwrap();
            let account = Login {
                user: "u".into(),
                account: "a".into(),
                sdk: "s".into(),
            };
            let err = timeout(
                Duration::from_secs(2),
                attach(&mut server, pid, "test", "", &account),
            )
            .await
            .unwrap()
            .unwrap_err();
            assert!(err.to_string().contains(expected));
        }
    }

    #[tokio::test]
    async fn other_calls_are_forwarded_without_opening_skydive() {
        let next: BridgeHandler = Arc::new(|_, args| Box::pin(async move { Ok(args) }));
        let handler = bridge(next, Arc::from(""), PathBuf::new());
        let payload = json!({"name":"foo"});
        assert_eq!(
            handler("/session/stats".into(), payload.clone())
                .await
                .unwrap(),
            payload
        );
    }
}
