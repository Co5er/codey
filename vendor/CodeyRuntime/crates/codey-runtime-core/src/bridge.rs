use std::collections::HashMap;
use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, bail};
use futures_util::stream::FuturesUnordered;
use futures_util::{Sink, SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;

pub const BRIDGE_BINDING_NAME: &str = "codexSessionDeleteV2";
const CDP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CDP_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
/// 冷启动期间渲染线程繁忙时 `Page.enable` 可能慢于 Runtime 域（openai/codex#63240）；
/// 单独缩短其预算并在超时/报错时退化为仅当前文档 `Runtime.evaluate`，避免拖垮首轮注入。
const CDP_PAGE_ENABLE_TIMEOUT: Duration = Duration::from_secs(2);
const BRIDGE_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const BRIDGE_MAX_CONCURRENT_READ_HANDLERS: usize = 8;
const BRIDGE_MAX_PENDING_CALLS: usize = 256;

pub type BridgeHandler = Arc<
    dyn Fn(String, Value) -> Pin<Box<dyn Future<Output = anyhow::Result<Value>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug)]
struct PumpEvaluateRequest {
    script: String,
    await_promise: bool,
    reply: oneshot::Sender<anyhow::Result<Value>>,
}

#[must_use = "dropping the handle closes the CDP bridge message pump"]
#[derive(Debug)]
pub struct BridgePumpHandle {
    task: Option<tokio::task::JoinHandle<()>>,
    closing: Arc<AtomicBool>,
    shutdown: Arc<Notify>,
    evaluations: mpsc::Sender<PumpEvaluateRequest>,
    /// `Page.enable` 是否成功并注册了 `Page.addScriptToEvaluateOnNewDocument`。
    page_enabled: bool,
}

impl BridgePumpHandle {
    pub fn persistent_scripts_registered(&self) -> bool {
        self.page_enabled
    }

    pub fn is_finished(&self) -> bool {
        self.evaluations.is_closed()
    }

    /// 消息泵结束时返回，看门狗据此立即重建桥接，不必等下一轮巡检。
    pub async fn finished(&self) {
        self.evaluations.closed().await;
    }

    pub async fn evaluate_script_with_await_promise(
        &self,
        script: &str,
        await_promise: bool,
    ) -> anyhow::Result<Value> {
        self.evaluate_script_with_await_promise_timeout(script, await_promise, CDP_COMMAND_TIMEOUT)
            .await
    }

    pub async fn evaluate_script_with_await_promise_timeout(
        &self,
        script: &str,
        await_promise: bool,
        timeout: Duration,
    ) -> anyhow::Result<Value> {
        let (reply, reply_rx) = oneshot::channel();
        tokio::time::timeout(timeout, async {
            self.evaluations
                .send(PumpEvaluateRequest {
                    script: script.to_owned(),
                    await_promise,
                    reply,
                })
                .await
                .map_err(|_| anyhow::anyhow!("CDP bridge pump closed"))?;
            reply_rx.await.context("CDP bridge pump closed")?
        })
        .await?
    }

    pub async fn close(mut self) {
        self.closing.store(true, Ordering::Release);
        self.shutdown.notify_one();
        if let Some(mut task) = self.task.take()
            && tokio::time::timeout(BRIDGE_CLOSE_TIMEOUT, &mut task)
                .await
                .is_err()
        {
            task.abort();
            let _ = task.await;
        }
    }
}

impl Drop for BridgePumpHandle {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            self.closing.store(true, Ordering::Release);
            self.shutdown.notify_one();
            task.abort();
        }
    }
}

/// 同一 target 上已注册的持久文档脚本标识（按 WebSocket 地址区分目标）。重复
/// 装桥时先注销上一批再注册，否则每次重试或看门狗重建都会让脚本在后续导航里
/// 多执行一遍。标识只在同一 target 上有效；目标销毁后的残项随下次装桥清掉。
const MAX_DOCUMENT_SCRIPT_TARGETS: usize = 32;
const MAX_DOCUMENT_SCRIPTS_PER_TARGET: usize = 64;

#[derive(Default)]
struct DocumentScriptRegistrations(VecDeque<(String, VecDeque<String>)>);

impl DocumentScriptRegistrations {
    fn take(&mut self, target: &str) -> VecDeque<String> {
        self.0
            .iter()
            .position(|(url, _)| url == target)
            .and_then(|index| self.0.remove(index))
            .map(|(_, scripts)| scripts)
            .unwrap_or_default()
    }

    fn remember(&mut self, target: &str, identifiers: impl IntoIterator<Item = String>) {
        let mut scripts = self.take(target);
        for identifier in identifiers {
            if scripts.len() == MAX_DOCUMENT_SCRIPTS_PER_TARGET {
                scripts.pop_front();
            }
            scripts.push_back(identifier);
        }
        if !scripts.is_empty() {
            if self.0.len() == MAX_DOCUMENT_SCRIPT_TARGETS {
                self.0.pop_front();
            }
            self.0.push_back((target.to_owned(), scripts));
        }
    }
}

static DOCUMENT_SCRIPT_REGISTRATIONS: OnceLock<Mutex<DocumentScriptRegistrations>> =
    OnceLock::new();

fn document_script_registrations() -> &'static Mutex<DocumentScriptRegistrations> {
    DOCUMENT_SCRIPT_REGISTRATIONS.get_or_init(Mutex::default)
}

/// addScriptToEvaluateOnNewDocument 的响应带 `result.identifier`；注册一条记
/// 一条，装桥中途失败留下的残项也能被下次装桥完整注销。
fn remember_document_script(websocket_url: &str, response: &Value) {
    let Some(identifier) = response
        .get("result")
        .and_then(|result| result.get("identifier"))
        .and_then(Value::as_str)
    else {
        return;
    };
    document_script_registrations()
        .lock()
        .expect("document script registry poisoned")
        .remember(websocket_url, [identifier.to_string()]);
}

static NEXT_MESSAGE_ID: AtomicU64 = AtomicU64::new(100);

pub fn build_bridge_script(binding_name: &str) -> String {
    build_bridge_script_for_session(binding_name, "")
}

fn build_bridge_script_for_session(binding_name: &str, session_token: &str) -> String {
    let session_token = serde_json::to_string(session_token)
        .expect("serializing a bridge session token cannot fail");
    let binding_name =
        serde_json::to_string(binding_name).expect("serializing a bridge binding name cannot fail");
    let transport = include_str!("bridge_transport.js");
    format!(
        "(() => {{ const bridgeSession = {session_token};\n{transport}({binding_name}, bridgeSession); }})();"
    )
}

pub fn bridge_health_check_script() -> &'static str {
    // Tri-state probe: "busy" means the bridge is installed but the page could
    // not round-trip within the in-page budget, which must not be confused
    // with a missing bridge — reinjecting into a busy renderer adds more work
    // to an already stalled page.
    r#"
(() => {
  const bridge = window.__codexSessionDeleteBridge;
  if (typeof bridge !== "function") return "missing";
  try {
    return Promise.race([
      Promise.resolve(bridge("/backend/health", {})).then((result) => (
        !!result && result.status === "ok" ? "healthy" : "unhealthy"
      )),
      new Promise((resolve) => setTimeout(() => resolve("busy"), 2000)),
    ]);
  } catch (error) {
    return "missing";
  }
})()
"#
}

pub async fn evaluate_script(websocket_url: &str, script: &str) -> anyhow::Result<Value> {
    evaluate_script_with_await_promise(websocket_url, script, false).await
}

pub async fn evaluate_script_with_await_promise(
    websocket_url: &str,
    script: &str,
    await_promise: bool,
) -> anyhow::Result<Value> {
    evaluate_script_with_await_promise_timeout(
        websocket_url,
        script,
        await_promise,
        CDP_COMMAND_TIMEOUT,
    )
    .await
}

pub async fn evaluate_script_with_await_promise_timeout(
    websocket_url: &str,
    script: &str,
    await_promise: bool,
    timeout: Duration,
) -> anyhow::Result<Value> {
    let socket = connect_cdp_websocket(websocket_url).await?;
    let mut session = CdpSession::new(socket);
    let response = session
        .send_command_with_timeout(
            1,
            "Runtime.evaluate",
            runtime_evaluate_params_with_await_promise(script, await_promise),
            timeout,
        )
        .await?;
    ensure_runtime_evaluate_succeeded(response)
}

pub async fn install_bridge(
    websocket_url: &str,
    binding_name: &str,
    handler: BridgeHandler,
    new_document_scripts: &[String],
) -> anyhow::Result<BridgePumpHandle> {
    install_bridge_with_options(
        websocket_url,
        binding_name,
        handler,
        new_document_scripts,
        BridgeInstallOptions::default(),
    )
    .await
    .map(|(pump, _)| pump)
}

#[derive(Default)]
pub struct BridgeInstallOptions<'a> {
    /// 装桥后在同一会话上执行的就绪探针，省掉校验阶段的额外连接与会话。探针
    /// 只作确认：执行失败返回 `None`，不影响已装好的桥接。
    pub readiness_probe: Option<&'a str>,
}

/// Accumulate before rounding to milliseconds, including stages cancelled mid-await.
#[derive(Default)]
pub struct StageDuration {
    micros: AtomicU64,
}

impl StageDuration {
    #[must_use]
    pub fn measure(&self) -> impl Drop + '_ {
        struct Measurement<'a>(&'a StageDuration, tokio::time::Instant);
        impl Drop for Measurement<'_> {
            fn drop(&mut self) {
                self.0
                    .micros
                    .fetch_add(self.1.elapsed().as_micros() as u64, Ordering::Relaxed);
            }
        }
        Measurement(self, tokio::time::Instant::now())
    }

    pub fn as_millis(&self) -> u64 {
        self.micros.load(Ordering::Relaxed) / 1000
    }
}

#[derive(Default)]
pub struct BridgeInstallTimings {
    pub attach: StageDuration,
    pub eval: StageDuration,
    pub probe: StageDuration,
}

// Preserve existing callers that construct BridgeInstallOptions with a struct literal.
pub struct MeasuredBridgeOptions<'a> {
    options: BridgeInstallOptions<'a>,
    timings: Option<&'a BridgeInstallTimings>,
}

impl<'a> BridgeInstallOptions<'a> {
    pub fn with_timings(self, timings: &'a BridgeInstallTimings) -> MeasuredBridgeOptions<'a> {
        MeasuredBridgeOptions {
            options: self,
            timings: Some(timings),
        }
    }
}

pub async fn install_bridge_with_options(
    websocket_url: &str,
    binding_name: &str,
    handler: BridgeHandler,
    new_document_scripts: &[String],
    options: BridgeInstallOptions<'_>,
) -> anyhow::Result<(BridgePumpHandle, Option<Value>)> {
    install_bridge_with_timings(
        websocket_url,
        binding_name,
        handler,
        new_document_scripts,
        MeasuredBridgeOptions {
            options,
            timings: None,
        },
    )
    .await
}

pub async fn install_bridge_with_timings(
    websocket_url: &str,
    binding_name: &str,
    handler: BridgeHandler,
    new_document_scripts: &[String],
    MeasuredBridgeOptions { options, timings }: MeasuredBridgeOptions<'_>,
) -> anyhow::Result<(BridgePumpHandle, Option<Value>)> {
    let attach = timings.map(|t| t.attach.measure());
    // 桥接连接启用了 Runtime 域，页面大型 console.* 帧可能超过默认的 16 MiB 上限，
    // 放宽到 64 MiB 防止单条大控制台输出炸断整条桥接消息泵。
    let socket = connect_cdp_websocket_for_bulk_transfer(websocket_url, 64 * 1024 * 1024).await?;
    let session_token = format!("bridge-{}", crate::std_ext::uuid::Uuid::new_v4());
    let mut session = CdpSession::new(socket)
        .with_handler(handler)
        .with_binding_session(binding_name, session_token.clone());

    // 重复装桥先注销同一 target 上的旧持久脚本：注册标识没有枚举接口，只能由
    // 上一次装桥记下。注销失败不阻断安装，残项随下次装桥再清。
    let stale_registrations = document_script_registrations()
        .lock()
        .expect("document script registry poisoned")
        .take(websocket_url);

    // 流水线发送独立的 Runtime 会话初始化命令（不开启 Debugger/DOM/Network 等重型域，
    // 并显式将异步调用栈深度设为 0，规避 rspack 海量 chunk 下的调试器开销）。
    session
        .send_pipelined_commands(vec![
            (1, "Runtime.enable", json!({}), true),
            (
                2,
                "Runtime.setAsyncCallStackDepth",
                json!({ "maxDepth": 0 }),
                false,
            ),
            (
                3,
                "Runtime.removeBinding",
                json!({ "name": binding_name }),
                true,
            ),
            (
                4,
                "Runtime.addBinding",
                json!({ "name": binding_name }),
                true,
            ),
        ])
        .await?;

    // 文档脚本只在启用了 Page 域的会话上随新文档执行；冷启动若 Page.enable 超时或失败，
    // 保留旧注册标识待后续重装清理，同时继续通过 Runtime.evaluate 完成当前文档装桥。
    let mut page_commands = Vec::with_capacity(1 + stale_registrations.len());
    page_commands.push((5, "Page.enable", json!({}), true));
    for identifier in &stale_registrations {
        page_commands.push((
            next_message_id(),
            "Page.removeScriptToEvaluateOnNewDocument",
            json!({ "identifier": identifier }),
            false,
        ));
    }
    let page_enabled = match session
        .send_pipelined_commands_with_timeout(page_commands, CDP_PAGE_ENABLE_TIMEOUT)
        .await
    {
        Ok(_) => true,
        Err(error) => {
            if !stale_registrations.is_empty() {
                document_script_registrations()
                    .lock()
                    .expect("document script registry poisoned")
                    .remember(websocket_url, stale_registrations);
            }
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "bridge.page_enable_skipped",
                json!({
                    "message": format!("{error:#}"),
                    "websocketUrl": websocket_url,
                }),
            );
            false
        }
    };

    drop(attach);
    let eval = timings.map(|t| t.eval.measure());
    let bridge_script = build_bridge_script_for_session(binding_name, &session_token);
    if page_enabled {
        let mut bridge_responses = session
            .send_pipelined_commands(vec![
                (
                    6,
                    "Page.addScriptToEvaluateOnNewDocument",
                    json!({ "source": bridge_script }),
                    false,
                ),
                (
                    7,
                    "Runtime.evaluate",
                    runtime_evaluate_params(&bridge_script),
                    true,
                ),
            ])
            .await?;
        remember_document_script(websocket_url, &bridge_responses[0]);
        ensure_runtime_evaluate_succeeded(
            bridge_responses.pop().expect("bridge evaluate response"),
        )?;
    } else {
        let eval_response = session
            .send_command(
                7,
                "Runtime.evaluate",
                runtime_evaluate_params(&bridge_script),
            )
            .await?;
        ensure_runtime_evaluate_succeeded(eval_response)?;
    }

    for script in new_document_scripts {
        let eval_id = next_message_id();
        if page_enabled {
            let add_id = next_message_id();
            let mut responses = session
                .send_pipelined_commands(vec![
                    (
                        add_id,
                        "Page.addScriptToEvaluateOnNewDocument",
                        json!({ "source": script }),
                        false,
                    ),
                    (
                        eval_id,
                        "Runtime.evaluate",
                        runtime_evaluate_params(script),
                        true,
                    ),
                ])
                .await?;
            remember_document_script(websocket_url, &responses[0]);
            ensure_runtime_evaluate_succeeded(responses.pop().expect("script evaluate response"))?;
        } else {
            let eval_response = session
                .send_command(eval_id, "Runtime.evaluate", runtime_evaluate_params(script))
                .await?;
            ensure_runtime_evaluate_succeeded(eval_response)?;
        }
    }

    drop(eval);
    let probe_timer = timings
        .filter(|_| options.readiness_probe.is_some())
        .map(|t| t.probe.measure());
    let probe = match options.readiness_probe {
        Some(script) => session
            .send_command(
                next_message_id(),
                "Runtime.evaluate",
                runtime_evaluate_params(script),
            )
            .await
            .and_then(ensure_runtime_evaluate_succeeded)
            .ok(),
        None => None,
    };
    drop(probe_timer);

    Ok((
        spawn_bridge_pump(session, websocket_url, page_enabled),
        probe,
    ))
}

fn spawn_bridge_pump(
    session: CdpSession<ConnectedCdpSocket>,
    websocket_url: &str,
    page_enabled: bool,
) -> BridgePumpHandle {
    let closing = Arc::new(AtomicBool::new(false));
    let shutdown = Arc::new(Notify::new());
    let task_closing = Arc::clone(&closing);
    let task_shutdown = Arc::clone(&shutdown);
    let task_websocket_url = websocket_url.to_owned();
    let (evaluations, requests) = mpsc::channel(4);
    let task = tokio::spawn(async move {
        if let Err(error) = run_bridge_pump(session, task_closing, task_shutdown, requests).await {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "bridge.pump_failed",
                json!({
                    "message": format!("{error:#}"),
                    "websocketUrl": task_websocket_url,
                }),
            );
        }
    });

    BridgePumpHandle {
        task: Some(task),
        closing,
        shutdown,
        evaluations,
        page_enabled,
    }
}

pub fn runtime_evaluate_params(script: &str) -> Value {
    runtime_evaluate_params_with_await_promise(script, false)
}

pub fn runtime_evaluate_params_with_await_promise(script: &str, await_promise: bool) -> Value {
    json!({
        "expression": script,
        "awaitPromise": await_promise,
        "allowUnsafeEvalBlockedByCSP": true,
    })
}

pub fn resolve_bridge_expression(
    doc_id: &str,
    request_id: &str,
    result: &Value,
) -> anyhow::Result<String> {
    Ok(format!(
        "window.__codexSessionDeleteResolve({}, {}, {})",
        serde_json::to_string(doc_id)?,
        serde_json::to_string(request_id)?,
        serde_json::to_string(result)?,
    ))
}

pub fn reject_bridge_expression(
    doc_id: &str,
    request_id: &str,
    message: &str,
) -> anyhow::Result<String> {
    Ok(format!(
        "window.__codexSessionDeleteReject({}, {}, {})",
        serde_json::to_string(doc_id)?,
        serde_json::to_string(request_id)?,
        serde_json::to_string(message)?,
    ))
}

pub type ConnectedCdpSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

pub async fn connect_cdp_websocket(websocket_url: &str) -> anyhow::Result<ConnectedCdpSocket> {
    connect_cdp_websocket_with_config(websocket_url, None).await
}

/// 传输整份渲染资产的连接：Chromium 把每条 CDP 消息作为单个 WebSocket 帧发送，
/// 十几 MB 的 bundle 经 base64 后会超过默认的 16 MiB 帧上限而断开连接。
pub async fn connect_cdp_websocket_for_bulk_transfer(
    websocket_url: &str,
    max_message_bytes: usize,
) -> anyhow::Result<ConnectedCdpSocket> {
    let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(max_message_bytes))
        .max_frame_size(Some(max_message_bytes));
    connect_cdp_websocket_with_config(websocket_url, Some(config)).await
}

async fn connect_cdp_websocket_with_config(
    websocket_url: &str,
    config: Option<tokio_tungstenite::tungstenite::protocol::WebSocketConfig>,
) -> anyhow::Result<ConnectedCdpSocket> {
    let candidates = cdp_websocket_connect_candidates(websocket_url);
    // 候选共享原来的连接总预算，避免回退把单轮代价翻倍后吃掉启动注入窗口。
    let attempt_timeout = cdp_connect_attempt_timeout(candidates.len());
    let mut last_error = None;
    for candidate in &candidates {
        // The TLS-capable handshake future is large even for loopback ws://.
        // Keep it out of every enclosing startup future: their nested poll
        // frames can otherwise exhaust the Windows main thread's 1 MiB stack.
        let connect = Box::pin(connect_async_with_config(candidate.as_str(), config, false));
        match tokio::time::timeout(attempt_timeout, connect).await {
            Ok(Ok((socket, _))) => return Ok(socket),
            Ok(Err(error)) => {
                last_error =
                    Some(anyhow::Error::new(error).context("failed to connect CDP websocket"));
            }
            Err(_) => {
                last_error = Some(anyhow::anyhow!(
                    "timed out connecting CDP websocket after {}s",
                    CDP_CONNECT_TIMEOUT.as_secs()
                ));
            }
        }
    }

    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("CDP websocket address is empty")))
}

fn cdp_connect_attempt_timeout(candidate_count: usize) -> Duration {
    CDP_CONNECT_TIMEOUT / candidate_count.max(1) as u32
}

/// Chromium 的 `/json` 会把请求用的 Host 原样写进 `webSocketDebuggerUrl`，而
/// Codey 枚举 CDP 时优先使用 `localhost`（Chromium 150+ 拒绝 IP 字面量 Host），
/// 于是拿到的地址通常是 `ws://localhost:<port>/devtools/page/<id>`。
/// `connect_async` 对一个主机名只按解析顺序逐个尝试、每个地址没有独立超时：若
/// 排在前面的是被安全软件静默丢弃的回环 IPv6，它会一直挂到预算耗尽而轮不到
/// `127.0.0.1`，表现就是 HTTP 列表可达但 WebSocket 连不上（HTTP 侧已显式枚举
/// 三个回环地址，因此不受影响）。这里把回环别名展开成显式候选，先用回环 IPv4
/// 直连，再退回原始主机名。
fn cdp_websocket_connect_candidates(websocket_url: &str) -> Vec<String> {
    let trimmed = websocket_url.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return vec![trimmed.to_string()];
    };
    let (authority, path) = match rest.find(['/', '?', '#']) {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    let authority = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let (host, port) = split_authority_host_port(authority);
    let mut candidates = Vec::with_capacity(2);
    if is_loopback_alias(host) {
        let port = port.map_or(String::new(), |port| format!(":{port}"));
        candidates.push(format!("{scheme}://127.0.0.1{port}{path}"));
    }
    candidates.push(trimmed.to_string());
    candidates.dedup();
    candidates
}

fn is_loopback_alias(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host == "[::1]" || host == "::1"
}

fn split_authority_host_port(authority: &str) -> (&str, Option<&str>) {
    if let Some(rest) = authority.strip_prefix('[') {
        return match rest.split_once(']') {
            Some((host, tail)) => (
                &authority[..host.len() + 2],
                tail.strip_prefix(':').filter(|port| !port.is_empty()),
            ),
            None => (authority, None),
        };
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() && !port.is_empty() => (host, Some(port)),
        _ => (authority, None),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct BridgeDocument {
    session_id: String,
    context_id: u32,
    doc_id: String,
}

struct BridgeCall {
    document: BridgeDocument,
    request_id: String,
    path: String,
    payload: Value,
}

struct BridgeCompletion {
    document: BridgeDocument,
    request_id: String,
    result: Result<Value, String>,
}

enum ParsedBridgeDispatch {
    Install(BridgeDocument),
    Retire(BridgeDocument),
    Call(BridgeCall),
}

type BridgeCallFuture = Pin<Box<dyn Future<Output = BridgeCompletion> + Send>>;

#[derive(Default)]
struct BridgeQueue {
    active: Option<BridgeDocument>,
    pending_concurrent: VecDeque<BridgeCall>,
    pending_serial: VecDeque<BridgeCall>,
    ready: VecDeque<BridgeCompletion>,
    concurrent: FuturesUnordered<BridgeCallFuture>,
    serial: FuturesUnordered<BridgeCallFuture>,
}

impl BridgeQueue {
    fn handle_event(&mut self, message: Value, binding_name: &str, session: Option<&str>) {
        // This connection attaches directly to a page. A flattened child target
        // has a separate CDP session and may reuse the same context numbers.
        if message.get("sessionId").is_some() {
            return;
        }
        match message["method"].as_str() {
            Some("Runtime.executionContextsCleared") => *self = Self::default(),
            Some("Runtime.executionContextDestroyed") => {
                if self.active.as_ref().is_some_and(|doc| {
                    message["params"]["executionContextId"].as_u64() == Some(doc.context_id.into())
                }) {
                    *self = Self::default();
                }
            }
            Some("Runtime.bindingCalled") => {
                let Some(dispatch) = parse_bridge_binding_call(message, binding_name, session)
                else {
                    return;
                };
                match dispatch {
                    ParsedBridgeDispatch::Install(document) => {
                        if self.active.as_ref() != Some(&document) {
                            *self = Self {
                                active: Some(document),
                                ..Self::default()
                            };
                        }
                    }
                    ParsedBridgeDispatch::Retire(document) => {
                        if self.active.as_ref() == Some(&document) {
                            *self = Self::default();
                        }
                    }
                    ParsedBridgeDispatch::Call(call) => {
                        // Only an explicit install may advance the generation. A delayed
                        // call from the old document must never make it active again.
                        if self.active.as_ref() != Some(&call.document) {
                            return;
                        }
                        if self.pending_concurrent.len() + self.pending_serial.len()
                            >= BRIDGE_MAX_PENDING_CALLS
                        {
                            self.ready.push_back(BridgeCompletion {
                                document: call.document,
                                request_id: call.request_id,
                                result: Err("Codey 桥接请求排队已满，请稍后重试".to_string()),
                            });
                        } else if bridge_path_can_run_concurrently(&call.path) {
                            self.pending_concurrent.push_back(call);
                        } else {
                            self.pending_serial.push_back(call);
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

fn is_bridge_event(text: &str) -> bool {
    text.contains("Runtime.bindingCalled")
        || text.contains("Runtime.executionContextDestroyed")
        || text.contains("Runtime.executionContextsCleared")
}

fn parse_bridge_binding_call(
    message: Value,
    binding_name: &str,
    binding_session: Option<&str>,
) -> Option<ParsedBridgeDispatch> {
    let params = message.get("params")?;
    if params.get("name")?.as_str()? != binding_name || message.get("sessionId").is_some() {
        return None;
    }
    let context_id = u32::try_from(params.get("executionContextId")?.as_u64()?).ok()?;
    if context_id == 0 {
        return None;
    }
    // Never synthesize a rejection from a partially parsed, unauthenticated payload.
    let mut parsed: Value = serde_json::from_str(params.get("payload")?.as_str()?).ok()?;
    let session_id = parsed.get("sessionId")?.as_str()?;
    if binding_session.is_some_and(|expected| session_id != expected) {
        return None;
    }
    let doc_id = parsed.get("docId")?.as_str()?;
    if doc_id.len() != 32 || !doc_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let document = BridgeDocument {
        session_id: session_id.into(),
        context_id,
        doc_id: doc_id.into(),
    };
    match parsed.get("type") {
        Some(kind) if kind == "document" => return Some(ParsedBridgeDispatch::Install(document)),
        Some(kind) if kind == "retire" => return Some(ParsedBridgeDispatch::Retire(document)),
        Some(_) => return None,
        None => {}
    }
    let request_id = parsed.get("id")?.as_str()?.to_owned();
    let path = parsed.get("path")?.as_str()?.to_owned();
    if request_id.is_empty() || path.is_empty() {
        return None;
    }
    Some(ParsedBridgeDispatch::Call(BridgeCall {
        document,
        request_id,
        path,
        payload: parsed
            .get_mut("payload")
            .map(Value::take)
            .unwrap_or_else(|| json!({})),
    }))
}

async fn run_bridge_pump(
    session: CdpSession<ConnectedCdpSocket>,
    closing: Arc<AtomicBool>,
    shutdown: Arc<Notify>,
    mut requests: mpsc::Receiver<PumpEvaluateRequest>,
) -> anyhow::Result<()> {
    let CdpSession {
        socket,
        mut binding_calls,
        handler,
        binding_session,
        binding_name,
        ..
    } = session;
    let Some(handler) = handler else {
        return Ok(());
    };
    let (mut writer, mut reader) = socket.split();
    let mut queue = BridgeQueue::default();
    let mut pending_evals = HashMap::<u64, oneshot::Sender<anyhow::Result<Value>>>::new();
    let mut stream_open = true;

    while let Some(message) = binding_calls.pop_front() {
        queue.handle_event(message, &binding_name, binding_session.as_deref());
    }

    loop {
        while queue.concurrent.len() < BRIDGE_MAX_CONCURRENT_READ_HANDLERS {
            let Some(call) = queue.pending_concurrent.pop_front() else {
                break;
            };
            queue
                .concurrent
                .push(execute_bridge_call(Arc::clone(&handler), call));
        }
        if queue.serial.is_empty()
            && let Some(call) = queue.pending_serial.pop_front()
        {
            queue
                .serial
                .push(execute_bridge_call(Arc::clone(&handler), call));
        }

        if let Some(completion) = queue.ready.pop_front() {
            if queue.active.as_ref() == Some(&completion.document) {
                send_bridge_completion(&mut writer, completion).await?;
            }
            continue;
        }
        if closing.load(Ordering::Acquire) {
            break;
        }
        if !stream_open
            && queue.concurrent.is_empty()
            && queue.serial.is_empty()
            && queue.pending_concurrent.is_empty()
            && queue.pending_serial.is_empty()
        {
            break;
        }

        tokio::select! {
            _ = shutdown.notified() => {
                if closing.load(Ordering::Acquire) {
                    break;
                }
            }
            completion = queue.concurrent.next(), if !queue.concurrent.is_empty() => {
                if let Some(completion) = completion {
                    queue.ready.push_back(completion);
                }
            }
            completion = queue.serial.next(), if !queue.serial.is_empty() => {
                if let Some(completion) = completion {
                    queue.ready.push_back(completion);
                }
            }
            Some(request) = requests.recv(), if stream_open => {
                // Keep the binding queue bounded. The caller's deadline also covers waiting
                // for capacity; a late reply to a cancelled evaluation has no recipient.
                pending_evals.retain(|_, reply| !reply.is_closed());
                if request.reply.is_closed() {
                    continue;
                }
                let id = next_message_id();
                let params = runtime_evaluate_params_with_await_promise(
                    &request.script,
                    request.await_promise,
                );
                pending_evals.insert(id, request.reply);
                send_pump_evaluate(&mut writer, id, params).await?;
            }
            // 始终持续排空 Chromium 的 WS 帧，避免排队满 256 时停读 reader 引发 TCP 全双工死锁；
            // 只解析桥接事件、执行上下文销毁通知和在途 Runtime.evaluate 的响应。
            message = reader.next(), if stream_open => {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        let may_match_pending_eval =
                            !pending_evals.is_empty() && text.contains("\"id\"");
                        if !may_match_pending_eval && !is_bridge_event(&text) {
                            continue;
                        }
                        let value = serde_json::from_str::<Value>(&text)
                            .context("failed to parse CDP message")?;
                        if let Some(id) = value["id"].as_u64()
                            && let Some(reply) = pending_evals.remove(&id)
                        {
                            let result = command_result(value, "Runtime.evaluate", id)
                                .and_then(ensure_runtime_evaluate_succeeded);
                            let _ = reply.send(result);
                        } else {
                            queue.handle_event(value, &binding_name, binding_session.as_deref());
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        stream_open = false;
                        requests.close();
                        while requests.try_recv().is_ok() {}
                        pending_evals.clear();
                    }
                    Some(Ok(_)) => {}
                    Some(Err(error)) => {
                        return Err(error).context("failed to read CDP websocket message");
                    }
                }
            }
        }
    }

    let _ = writer.close().await;
    Ok(())
}

fn bridge_path_can_run_concurrently(path: &str) -> bool {
    matches!(
        path,
        "/settings/get"
            | "/codex-model-catalog"
            | "/backend/status"
            | "/backend/health"
            | "/account/usage"
            | "/session/stats"
            | "/session/timestamps"
            | "/session/model"
            | "/session/portable-compaction/status"
            | "/internal/codey/settings-overlay/load"
            | "/internal/codey/session-tools/load"
            | "/api/check_for_updates"
            | "/api/get_storage_cleanup_scan_progress"
            | "/api/cancel_storage_cleanup_scan"
            | "/session/wake-watcher"
            | "/plugins/list"
    )
}

fn execute_bridge_call(handler: BridgeHandler, call: BridgeCall) -> BridgeCallFuture {
    Box::pin(async move {
        let result = handler(call.path, call.payload)
            .await
            .map_err(|error| error.to_string());
        BridgeCompletion {
            document: call.document,
            request_id: call.request_id,
            result,
        }
    })
}

async fn send_bridge_completion<S>(
    writer: &mut S,
    completion: BridgeCompletion,
) -> anyhow::Result<()>
where
    S: Sink<Message> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    let BridgeCompletion {
        document,
        request_id,
        result,
    } = completion;
    let (expression, failure_event) = match result {
        Ok(result) => (
            resolve_bridge_expression(&document.doc_id, &request_id, &result)?,
            "bridge.resolve_failed",
        ),
        Err(message) => (
            reject_bridge_expression(&document.doc_id, &request_id, &message)?,
            "bridge.reject_failed",
        ),
    };
    let message_id = next_message_id();
    let mut params = runtime_evaluate_params(&expression);
    params["contextId"] = document.context_id.into();
    let sent = send_pump_evaluate(writer, message_id, params).await;
    if let Err(error) = &sent {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            failure_event,
            json!({
                "request_id": request_id,
                "message_id": message_id,
                "message": error.to_string(),
            }),
        );
    }
    sent.with_context(|| format!("failed to send bridge response for request {request_id}"))
}

async fn send_pump_evaluate<S>(writer: &mut S, id: u64, params: Value) -> anyhow::Result<()>
where
    S: Sink<Message> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    let command = json!({"id": id, "method": "Runtime.evaluate", "params": params});
    tokio::time::timeout(
        CDP_COMMAND_TIMEOUT,
        writer.send(Message::Text(command.to_string().into())),
    )
    .await
    .context("timed out writing CDP bridge command")??;
    Ok(())
}

struct CdpSession<S> {
    socket: S,
    responses: HashMap<u64, Value>,
    binding_calls: VecDeque<Value>,
    handler: Option<BridgeHandler>,
    binding_session: Option<String>,
    binding_name: String,
}

impl<S> CdpSession<S>
where
    S: SinkExt<Message>
        + StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + Unpin
        + Send,
    <S as futures_util::Sink<Message>>::Error: std::error::Error + Send + Sync + 'static,
{
    fn new(socket: S) -> Self {
        Self {
            socket,
            responses: HashMap::new(),
            binding_calls: VecDeque::new(),
            handler: None,
            binding_session: None,
            binding_name: BRIDGE_BINDING_NAME.into(),
        }
    }

    fn with_handler(mut self, handler: BridgeHandler) -> Self {
        self.handler = Some(handler);
        self
    }

    fn with_binding_session(mut self, binding_name: &str, session_token: String) -> Self {
        self.binding_name = binding_name.into();
        self.binding_session = Some(session_token);
        self
    }

    async fn send_command(
        &mut self,
        message_id: u64,
        method: &str,
        params: Value,
    ) -> anyhow::Result<Value> {
        self.send_command_with_timeout(message_id, method, params, CDP_COMMAND_TIMEOUT)
            .await
    }

    /// 批量流水线发送一组独立命令：一次 flush 发出全部帧，再按发送顺序依次收齐应答。
    /// `required == false` 的命令失败时忽略错误继续收齐后续应答。
    async fn send_pipelined_commands(
        &mut self,
        commands: Vec<(u64, &'static str, Value, bool)>,
    ) -> anyhow::Result<Vec<Value>> {
        self.send_pipelined_commands_with_timeout(commands, CDP_COMMAND_TIMEOUT)
            .await
    }

    async fn send_pipelined_commands_with_timeout(
        &mut self,
        commands: Vec<(u64, &'static str, Value, bool)>,
        timeout: Duration,
    ) -> anyhow::Result<Vec<Value>> {
        let deadline = tokio::time::Instant::now() + timeout;
        for (message_id, method, params, _) in &commands {
            tokio::time::timeout_at(
                deadline,
                self.socket.feed(Message::Text(
                    json!({
                        "id": message_id,
                        "method": method,
                        "params": params,
                    })
                    .to_string()
                    .into(),
                )),
            )
            .await
            .with_context(|| {
                format!(
                    "timed out waiting for CDP command {method} id {message_id} send after {}ms",
                    timeout.as_millis()
                )
            })?
            .with_context(|| format!("failed to send CDP command {method} id {message_id}"))?;
        }
        tokio::time::timeout_at(deadline, self.socket.flush())
            .await
            .with_context(|| {
                format!(
                    "timed out flushing pipelined CDP commands after {}ms",
                    timeout.as_millis()
                )
            })?
            .context("failed to flush pipelined CDP commands")?;

        let mut results = Vec::with_capacity(commands.len());
        for (message_id, method, _, required) in commands {
            let response = tokio::time::timeout_at(
                deadline,
                self.wait_for_id(message_id, method.to_string()),
            )
            .await
            .with_context(|| {
                format!(
                    "timed out waiting for CDP command {method} id {message_id} response after {}ms",
                    timeout.as_millis()
                )
            })?;
            match response {
                Ok(value) => results.push(value),
                Err(_) if !required => results.push(Value::Null),
                Err(error) => return Err(error),
            }
        }
        Ok(results)
    }

    async fn send_command_with_timeout(
        &mut self,
        message_id: u64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> anyhow::Result<Value> {
        let deadline = tokio::time::Instant::now() + timeout;
        tokio::time::timeout_at(
            deadline,
            self.socket.send(Message::Text(
                json!({
                    "id": message_id,
                    "method": method,
                    "params": params,
                })
                .to_string()
                .into(),
            )),
        )
        .await
        .with_context(|| {
            format!(
                "timed out waiting for CDP command {method} id {message_id} send after {}ms",
                timeout.as_millis()
            )
        })?
        .with_context(|| format!("failed to send CDP command {method} id {message_id}"))?;

        tokio::time::timeout_at(deadline, self.wait_for_id(message_id, method.to_string()))
            .await
            .with_context(|| {
                format!(
                    "timed out waiting for CDP command {method} id {message_id} response after {}ms",
                    timeout.as_millis()
                )
            })?
    }

    async fn wait_for_id(&mut self, message_id: u64, method: String) -> anyhow::Result<Value> {
        loop {
            if let Some(response) = self.responses.remove(&message_id) {
                return command_result(response, &method, message_id);
            }

            let Some(message) = self.next_message().await? else {
                bail!("CDP websocket closed before response for {method} id {message_id}");
            };

            if let Some(response_id) = message.get("id").and_then(Value::as_u64) {
                if response_id == message_id {
                    return command_result(message, &method, message_id);
                }
                self.responses.insert(response_id, message);
            }
        }
    }

    async fn next_message(&mut self) -> anyhow::Result<Option<Value>> {
        let Some(message) = self.socket.next().await else {
            return Ok(None);
        };
        let message = message.context("failed to read CDP websocket message")?;
        let Message::Text(text) = message else {
            return Ok(Some(json!({})));
        };
        let value: Value = serde_json::from_str(&text).context("failed to parse CDP message")?;

        if matches!(
            value["method"].as_str(),
            Some(
                "Runtime.bindingCalled"
                    | "Runtime.executionContextDestroyed"
                    | "Runtime.executionContextsCleared"
            )
        ) {
            self.binding_calls.push_back(value);
            return Ok(Some(json!({})));
        }

        Ok(Some(value))
    }
}

fn command_result(response: Value, method: &str, message_id: u64) -> anyhow::Result<Value> {
    if let Some(error) = response.get("error") {
        bail!("CDP command {method} id {message_id} failed: {error}");
    }
    Ok(response)
}

fn ensure_runtime_evaluate_succeeded(response: Value) -> anyhow::Result<Value> {
    if let Some(exception) = response
        .get("result")
        .and_then(|result| result.get("exceptionDetails"))
    {
        bail!("Runtime.evaluate raised an exception: {exception}");
    }
    Ok(response)
}

fn next_message_id() -> u64 {
    NEXT_MESSAGE_ID.fetch_add(1, Ordering::Relaxed) + 1
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{Context as TaskContext, Poll};

    use futures_util::Stream;
    use tokio_tungstenite::tungstenite::Error as WebSocketError;

    type SocketStep<T> = Pin<Box<dyn Future<Output = Result<T, WebSocketError>> + Send>>;

    #[tokio::test]
    async fn bridge_pump_routes_nested_binding_and_discards_late_evaluation_replies() {
        type ServerSocket = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;
        async fn receive(socket: &mut ServerSocket) -> Value {
            let frame = socket.next().await.unwrap().unwrap();
            serde_json::from_str(frame.to_text().unwrap()).unwrap()
        }
        async fn send(socket: &mut ServerSocket, frame: Value) {
            socket
                .send(Message::Text(frame.to_string().into()))
                .await
                .unwrap();
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (client, mut socket) = tokio::join!(connect_cdp_websocket(&url), async {
            tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap()
        });
        let session = CdpSession::new(client.unwrap()).with_handler(Arc::new(|path, _| {
            Box::pin(async move {
                assert_eq!(path, "/backend/health");
                Ok(json!({"status":"ok"}))
            })
        }));
        let pump = spawn_bridge_pump(session, &url, true);
        // Cancel only once the renderer has the request. Its eventual error reply
        // must not complete the following health probe.
        let stale = tokio::select! {
            frame = receive(&mut socket) => frame,
            result = pump.evaluate_script_with_await_promise("stalled", false) => {
                panic!("stalled request finished before reaching the renderer: {result:?}")
            }
        };
        assert_eq!(stale["params"]["expression"], "stalled");
        let renderer = async {
            let probe = receive(&mut socket).await;
            assert_eq!(probe["params"]["expression"], bridge_health_check_script());
            assert_eq!(probe["params"]["awaitPromise"], true);
            send(
                &mut socket,
                json!({"id":stale["id"], "error":{"message":"late"}}),
            )
            .await;
            send(&mut socket, binding(7, DOC, json!({"type":"document"}))).await;
            send(
                &mut socket,
                binding(7, DOC, json!({"id":"callback","path":"/backend/health"})),
            )
            .await;
            let completion = receive(&mut socket).await;
            assert_eq!(completion["params"]["contextId"], 7);
            assert!(
                completion["params"]["expression"]
                    .as_str()
                    .unwrap()
                    .contains(DOC)
            );
            assert!(
                completion["params"]["expression"]
                    .as_str()
                    .unwrap()
                    .contains("__codexSessionDeleteResolve")
            );
            assert_ne!(completion["id"], probe["id"]);
            send(&mut socket, json!({"id":completion["id"], "result":{}})).await;
            send(
                &mut socket,
                json!({"id":probe["id"], "result":{"result":{"value":"healthy"}}}),
            )
            .await;
            let failing = receive(&mut socket).await;
            send(
                &mut socket,
                json!({"id":failing["id"], "result":{"exceptionDetails":{"text":"fixture"}}}),
            )
            .await;
            let _pending = receive(&mut socket).await;
            socket.close(None).await.unwrap();
        };
        let caller = async {
            let result = pump
                .evaluate_script_with_await_promise(bridge_health_check_script(), true)
                .await
                .unwrap();
            assert_eq!(result["result"]["result"]["value"], "healthy");
            let error = pump
                .evaluate_script_with_await_promise("throws", false)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("fixture"));
            let error = pump
                .evaluate_script_with_await_promise("disconnect", false)
                .await
                .unwrap_err();
            assert_eq!(error.to_string(), "CDP bridge pump closed");
            assert!(pump.is_finished());
        };
        tokio::time::timeout(Duration::from_secs(8), async {
            tokio::join!(renderer, caller)
        })
        .await
        .unwrap();
        pump.close().await;
    }

    #[test]
    fn document_scripts_bound_targets_and_identifiers_and_remove_empty_entries() {
        let mut registrations = DocumentScriptRegistrations::default();
        for i in 0..MAX_DOCUMENT_SCRIPT_TARGETS {
            registrations.remember(&i.to_string(), [i.to_string()]);
        }
        registrations.remember(
            "0",
            (0..=MAX_DOCUMENT_SCRIPTS_PER_TARGET).map(|i| i.to_string()),
        );
        registrations.remember("new", ["script".into()]);
        assert_eq!(registrations.0.len(), MAX_DOCUMENT_SCRIPT_TARGETS);
        assert!(registrations.take("1").is_empty());
        let scripts = registrations.take("0");
        assert_eq!(scripts.len(), MAX_DOCUMENT_SCRIPTS_PER_TARGET);
        assert_eq!(scripts.front().unwrap(), "1");
        assert_eq!(registrations.0.len(), MAX_DOCUMENT_SCRIPT_TARGETS - 1);
        registrations.remember("empty", []);
        assert_eq!(registrations.0.len(), MAX_DOCUMENT_SCRIPT_TARGETS - 1);
    }

    struct ControlledSocket {
        send_ready: SocketStep<()>,
        send_flush: SocketStep<()>,
        response: Option<SocketStep<Message>>,
        sent: Vec<Message>,
    }

    impl ControlledSocket {
        fn new(response: Value) -> Self {
            Self {
                send_ready: Box::pin(async { Ok(()) }),
                send_flush: Box::pin(async { Ok(()) }),
                response: Some(Box::pin(async move {
                    Ok(Message::Text(response.to_string().into()))
                })),
                sent: Vec::new(),
            }
        }
    }

    impl Sink<Message> for ControlledSocket {
        type Error = WebSocketError;

        fn poll_ready(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            self.send_ready.as_mut().poll(cx)
        }

        fn start_send(mut self: Pin<&mut Self>, message: Message) -> Result<(), Self::Error> {
            self.sent.push(message);
            Ok(())
        }

        fn poll_flush(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            self.send_flush.as_mut().poll(cx)
        }

        fn poll_close(
            self: Pin<&mut Self>,
            _cx: &mut TaskContext<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }
    }

    impl Stream for ControlledSocket {
        type Item = Result<Message, WebSocketError>;

        fn poll_next(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
        ) -> Poll<Option<Self::Item>> {
            let Some(response) = self.response.as_mut() else {
                return Poll::Ready(None);
            };
            match response.as_mut().poll(cx) {
                Poll::Ready(result) => {
                    self.response = None;
                    Poll::Ready(Some(result))
                }
                Poll::Pending => Poll::Pending,
            }
        }
    }

    #[tokio::test]
    async fn command_send_times_out_when_readiness_or_flush_never_completes() {
        for pending_flush in [false, true] {
            let mut socket = ControlledSocket::new(json!({ "id": 7, "result": {} }));
            if pending_flush {
                socket.send_flush = Box::pin(std::future::pending());
            } else {
                socket.send_ready = Box::pin(std::future::pending());
            }
            let mut session = CdpSession::new(socket);
            let error = tokio::time::timeout(
                Duration::from_secs(2),
                session.send_command_with_timeout(
                    7,
                    "Runtime.evaluate",
                    json!({}),
                    Duration::from_millis(50),
                ),
            )
            .await
            .expect("command budget must also bound a pending send")
            .expect_err("pending send must time out before reading the response");

            assert_eq!(
                error.to_string(),
                "timed out waiting for CDP command Runtime.evaluate id 7 send after 50ms"
            );
            assert!(
                error
                    .downcast_ref::<tokio::time::error::Elapsed>()
                    .is_some()
            );
            assert_eq!(session.socket.sent.len(), usize::from(pending_flush));
            assert!(session.socket.response.is_some());
        }
    }

    #[tokio::test]
    async fn command_send_and_response_share_one_deadline() {
        let mut socket = ControlledSocket::new(json!({ "id": 7, "result": {} }));
        socket.send_flush = Box::pin(async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            Ok(())
        });
        socket.response = Some(Box::pin(async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            Ok(Message::Text(
                json!({ "id": 7, "result": {} }).to_string().into(),
            ))
        }));
        let mut session = CdpSession::new(socket);

        let error = tokio::time::timeout(
            Duration::from_secs(2),
            session.send_command_with_timeout(
                7,
                "Runtime.evaluate",
                json!({}),
                Duration::from_millis(250),
            ),
        )
        .await
        .expect("command must finish within its shared budget")
        .expect_err("send and response delays must not each receive the full budget");

        assert_eq!(
            error.to_string(),
            "timed out waiting for CDP command Runtime.evaluate id 7 response after 250ms"
        );
        assert!(
            error
                .downcast_ref::<tokio::time::error::Elapsed>()
                .is_some()
        );
        assert_eq!(session.socket.sent.len(), 1);
        assert!(session.socket.response.is_some());
    }

    #[tokio::test]
    async fn command_with_shared_deadline_returns_normal_response() {
        let response = json!({ "id": 7, "result": { "value": true } });
        let mut session = CdpSession::new(ControlledSocket::new(response.clone()));
        let params = json!({ "expression": "true" });

        let result = session
            .send_command_with_timeout(
                7,
                "Runtime.evaluate",
                params.clone(),
                Duration::from_secs(1),
            )
            .await
            .expect("normal response should succeed");

        assert_eq!(result, response);
        assert_eq!(session.socket.sent.len(), 1);
        let Message::Text(command) = &session.socket.sent[0] else {
            panic!("CDP command should be sent as text");
        };
        assert_eq!(
            serde_json::from_str::<Value>(command).unwrap(),
            json!({ "id": 7, "method": "Runtime.evaluate", "params": params })
        );
    }

    #[tokio::test]
    async fn command_with_shared_deadline_preserves_send_error_source() {
        let mut socket = ControlledSocket::new(json!({ "id": 7, "result": {} }));
        socket.send_flush = Box::pin(async {
            Err(WebSocketError::Io(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "controlled send failure",
            )))
        });
        let mut session = CdpSession::new(socket);

        let error = session
            .send_command_with_timeout(7, "Runtime.evaluate", json!({}), Duration::from_secs(1))
            .await
            .expect_err("send error should be propagated");

        assert_eq!(
            error.to_string(),
            "failed to send CDP command Runtime.evaluate id 7"
        );
        assert!(matches!(
            error.downcast_ref::<WebSocketError>(),
            Some(WebSocketError::Io(_))
        ));
        assert_eq!(error.root_cause().to_string(), "controlled send failure");
    }

    #[tokio::test]
    async fn command_with_shared_deadline_preserves_read_error_source() {
        let mut socket = ControlledSocket::new(json!({ "id": 7, "result": {} }));
        socket.response = Some(Box::pin(async {
            Err(WebSocketError::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "controlled read failure",
            )))
        }));
        let mut session = CdpSession::new(socket);

        let error = session
            .send_command_with_timeout(7, "Runtime.evaluate", json!({}), Duration::from_secs(1))
            .await
            .expect_err("read error should be propagated");

        assert_eq!(error.to_string(), "failed to read CDP websocket message");
        assert!(matches!(
            error.downcast_ref::<WebSocketError>(),
            Some(WebSocketError::Io(_))
        ));
        assert_eq!(error.root_cause().to_string(), "controlled read failure");
    }

    #[tokio::test]
    async fn command_with_shared_deadline_preserves_cdp_error() {
        let mut session = CdpSession::new(ControlledSocket::new(json!({
            "id": 7,
            "error": { "code": -32000, "message": "Runtime disabled" },
        })));

        let error = session
            .send_command_with_timeout(7, "Runtime.evaluate", json!({}), Duration::from_secs(1))
            .await
            .expect_err("CDP error should be propagated");

        let message = error.to_string();
        assert!(
            message.contains("CDP command Runtime.evaluate id 7 failed:"),
            "{message}"
        );
        assert!(message.contains("Runtime disabled"), "{message}");
        assert!(message.contains("-32000"), "{message}");
    }

    #[test]
    fn cdp_connect_future_keeps_handshake_off_the_startup_stack() {
        // Construct, but do not poll: this must not open a socket or need a runtime.
        let connect = connect_cdp_websocket("ws://127.0.0.1:9229/devtools/page/test");
        let bytes = std::mem::size_of_val(&connect);
        assert!(
            bytes <= 1024,
            "CDP connect future embeds handshake state: {bytes} bytes"
        );
    }

    #[test]
    fn loopback_websocket_aliases_expand_to_ipv4_first() {
        assert_eq!(
            cdp_websocket_connect_candidates("ws://localhost:9229/devtools/page/ABC"),
            [
                "ws://127.0.0.1:9229/devtools/page/ABC",
                "ws://localhost:9229/devtools/page/ABC",
            ]
        );
        assert_eq!(
            cdp_websocket_connect_candidates("ws://[::1]:9229/devtools/page/ABC"),
            [
                "ws://127.0.0.1:9229/devtools/page/ABC",
                "ws://[::1]:9229/devtools/page/ABC",
            ]
        );
        assert_eq!(
            cdp_websocket_connect_candidates("ws://localhost/devtools/page/ABC"),
            [
                "ws://127.0.0.1/devtools/page/ABC",
                "ws://localhost/devtools/page/ABC",
            ]
        );
    }

    #[test]
    fn explicit_websocket_hosts_stay_single_candidate() {
        for url in [
            "ws://127.0.0.1:9229/devtools/page/ABC",
            "wss://codex.example/devtools/page/ABC",
        ] {
            let candidates = cdp_websocket_connect_candidates(url);
            assert_eq!(candidates, [url], "{url} must be tried as written");
        }
    }

    #[test]
    fn websocket_connect_candidates_share_one_connect_budget() {
        assert_eq!(cdp_connect_attempt_timeout(0), CDP_CONNECT_TIMEOUT);
        assert_eq!(cdp_connect_attempt_timeout(1), CDP_CONNECT_TIMEOUT);
        assert_eq!(cdp_connect_attempt_timeout(2), CDP_CONNECT_TIMEOUT / 2);
    }

    const DOC: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const NEW_DOC: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn binding(context: u32, doc_id: &str, mut body: Value) -> Value {
        body["sessionId"] = "session".into();
        body["docId"] = doc_id.into();
        json!({"method":"Runtime.bindingCalled","params":{
            "name":BRIDGE_BINDING_NAME, "executionContextId":context, "payload":body.to_string()
        }})
    }

    #[test]
    fn bridge_binding_requires_a_complete_session_context_and_document() {
        let parse =
            |message| parse_bridge_binding_call(message, BRIDGE_BINDING_NAME, Some("session"));
        let body = json!({"id":"1","path":"/settings/get"});
        let valid = binding(7, DOC, body.clone());
        assert!(matches!(
            parse(valid.clone()),
            Some(ParsedBridgeDispatch::Call(_))
        ));
        for key in ["sessionId", "docId", "id", "path"] {
            let mut event = valid.clone();
            let mut payload: Value =
                serde_json::from_str(event["params"]["payload"].as_str().unwrap()).unwrap();
            payload.as_object_mut().unwrap().remove(key);
            event["params"]["payload"] = payload.to_string().into();
            assert!(parse(event).is_none(), "{key}");
        }
        let mut child = valid.clone();
        child["sessionId"] = "different-cdp-session".into();
        assert!(parse(child).is_none());
        assert!(
            parse_bridge_binding_call(valid.clone(), BRIDGE_BINDING_NAME, Some("other")).is_none()
        );
        assert!(
            parse_bridge_binding_call(valid.clone(), "wrong-binding", Some("session")).is_none()
        );
        let mut missing_context = valid;
        missing_context["params"]
            .as_object_mut()
            .unwrap()
            .remove("executionContextId");
        assert!(parse(missing_context).is_none());
        assert!(parse(binding(0, DOC, body.clone())).is_none());
        assert!(parse(binding(7, "invalid", body)).is_none());
    }

    #[test]
    fn document_switch_clears_queued_running_and_ready_calls_and_rejects_stale_contexts() {
        let mut queue = BridgeQueue::default();
        let event = |q: &mut BridgeQueue, message| {
            q.handle_event(message, BRIDGE_BINDING_NAME, Some("session"))
        };
        let install = json!({"type":"document"});
        let body = json!({"id":"1", "path":"/settings/set"});
        event(&mut queue, binding(7, DOC, install.clone()));
        event(&mut queue, binding(7, DOC, body.clone()));
        assert_eq!(queue.pending_serial.len(), 1);
        queue.serial.push(Box::pin(std::future::pending()));
        queue.concurrent.push(Box::pin(std::future::pending()));
        queue.ready.push_back(BridgeCompletion {
            document: queue.active.clone().unwrap(),
            request_id: "1".into(),
            result: Ok(Value::Null),
        });
        event(&mut queue, binding(7, NEW_DOC, install.clone()));
        assert!(
            queue.pending_serial.is_empty()
                && queue.serial.is_empty()
                && queue.concurrent.is_empty()
        );
        assert!(queue.ready.is_empty());
        event(&mut queue, binding(7, DOC, body.clone()));
        event(&mut queue, binding(8, NEW_DOC, body.clone()));
        event(&mut queue, binding(7, DOC, json!({"type":"retire"})));
        assert!(queue.pending_serial.is_empty());
        event(&mut queue, binding(7, NEW_DOC, body.clone()));
        assert_eq!(queue.pending_serial.len(), 1);
        event(
            &mut queue,
            json!({"method":"Runtime.executionContextDestroyed","params":{"executionContextId":7}}),
        );
        assert!(queue.active.is_none() && queue.pending_serial.is_empty());
        event(&mut queue, binding(7, NEW_DOC, body));
        assert!(queue.pending_serial.is_empty());
        event(&mut queue, binding(9, DOC, install));
        event(
            &mut queue,
            json!({"method":"Runtime.executionContextsCleared"}),
        );
        assert!(queue.active.is_none());
    }

    #[test]
    fn update_checks_and_scan_controls_bypass_the_serial_lane() {
        let mut queue = BridgeQueue::default();
        queue.handle_event(
            binding(7, DOC, json!({"type":"document"})),
            BRIDGE_BINDING_NAME,
            Some("session"),
        );
        for (id, path) in [
            ("update-check", "/api/check_for_updates"),
            ("scan", "/api/scan_storage_cleanup"),
            ("progress", "/api/get_storage_cleanup_scan_progress"),
            ("cancel", "/api/cancel_storage_cleanup_scan"),
            ("settings", "/settings/set"),
        ] {
            queue.handle_event(
                binding(7, DOC, json!({"id":id,"path":path})),
                BRIDGE_BINDING_NAME,
                Some("session"),
            );
        }
        assert_eq!(
            queue
                .pending_concurrent
                .iter()
                .map(|call| call.request_id.as_str())
                .collect::<Vec<_>>(),
            ["update-check", "progress", "cancel"]
        );
        assert_eq!(
            queue
                .pending_serial
                .iter()
                .map(|call| call.request_id.as_str())
                .collect::<Vec<_>>(),
            ["scan", "settings"]
        );
        assert!(queue.ready.is_empty());
    }
}
