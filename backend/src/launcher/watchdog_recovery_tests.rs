use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::sync::atomic::AtomicUsize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{Message, handshake::server::Request};

#[derive(Clone, Copy)]
enum ProbeBehavior {
    Reply,
    Stall,
    CloseBridge,
    NestedBinding,
}

struct MockCdpState {
    discovery_available: AtomicBool,
    healthy: AtomicBool,
    generation: AtomicUsize,
    discovery_requests: AtomicUsize,
    health_checks: AtomicUsize,
    ws_connections: AtomicUsize,
    bridge_probes: AtomicUsize,
    diagnostic_probes: AtomicUsize,
    rejected_upgrades: AtomicUsize,
    injections: AtomicUsize,
    close_bridges: tokio::sync::Notify,
}

struct MockCdp {
    port: u16,
    state: Arc<MockCdpState>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for MockCdp {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl MockCdp {
    async fn start() -> Self {
        Self::with_probes(ProbeBehavior::Reply).await
    }

    async fn with_probes(probes: ProbeBehavior) -> Self {
        let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = http_listener.local_addr().unwrap().port();
        let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_address = ws_listener.local_addr().unwrap();
        let state = Arc::new(MockCdpState {
            discovery_available: AtomicBool::new(true),
            healthy: AtomicBool::new(true),
            generation: AtomicUsize::new(0),
            discovery_requests: AtomicUsize::new(0),
            health_checks: AtomicUsize::new(0),
            ws_connections: AtomicUsize::new(0),
            bridge_probes: AtomicUsize::new(0),
            diagnostic_probes: AtomicUsize::new(0),
            rejected_upgrades: AtomicUsize::new(0),
            injections: AtomicUsize::new(0),
            close_bridges: tokio::sync::Notify::new(),
        });
        let http_state = state.clone();
        let http_task = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            loop {
                let (mut socket, _) = http_listener.accept().await.unwrap();
                let state = http_state.clone();
                connections.spawn(async move {
                    let mut request = [0; 4096];
                    let length = socket.read(&mut request).await.unwrap();
                    // The independent asset patch service asks for a browser
                    // endpoint. This fixture only exposes the renderer under test.
                    if request[..length].starts_with(b"GET /json/version ") {
                        let _ = socket
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                        return;
                    }
                    state.discovery_requests.fetch_add(1, Ordering::SeqCst);
                    let (status, body) = if state.discovery_available.load(Ordering::SeqCst) {
                        let generation = state.generation.load(Ordering::SeqCst);
                        (
                            "200 OK",
                            serde_json::json!([{
                                "id": format!("page-{generation}"),
                                "type": "page",
                                "title": "Codex",
                                "url": "app://-/index.html",
                                "webSocketDebuggerUrl": format!("ws://{ws_address}/devtools/page/{generation}"),
                            }])
                            .to_string(),
                        )
                    } else {
                        ("503 Service Unavailable", String::new())
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len(),
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
                while connections.try_join_next().is_some() {}
            }
        });
        let ws_state = state.clone();
        let ws_task = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            loop {
                let (socket, _) = ws_listener.accept().await.unwrap();
                let state = ws_state.clone();
                connections.spawn(async move {
                    let mut path = String::new();
                    #[allow(
                        clippy::result_large_err,
                        reason = "tungstenite 握手回调要求直接返回 HTTP 响应，无法改用装箱错误"
                    )]
                    let Ok(mut socket) = tokio_tungstenite::accept_hdr_async(
                        socket,
                        |request: &Request, response| {
                            path = request.uri().path().to_string();
                            let generation = state.generation.load(Ordering::SeqCst);
                            if path != format!("/devtools/page/{generation}") {
                                state.rejected_upgrades.fetch_add(1, Ordering::SeqCst);
                                return Err(
                                    tokio_tungstenite::tungstenite::http::Response::builder()
                                        .status(404)
                                        .body(None)
                                        .unwrap(),
                                );
                            }
                            Ok(response)
                        },
                    )
                    .await
                    else {
                        return;
                    };
                    let mut bridge = false;
                    let mut bridge_session = String::new();
                    state.ws_connections.fetch_add(1, Ordering::SeqCst);
                    loop {
                        // Dropping the socket without a close frame mimics
                        // Codex resetting the persistent bridge connection.
                        let message = tokio::select! {
                            message = socket.next() => message,
                            _ = state.close_bridges.notified(), if bridge => return,
                        };
                        let Some(Ok(message)) = message else {
                            return;
                        };
                        if message.is_close() {
                            let _ = socket.close(None).await;
                            return;
                        }
                        let Ok(text) = message.to_text() else {
                            continue;
                        };
                        let command: serde_json::Value = serde_json::from_str(text).unwrap();
                        if command["id"] == 7
                            && let Some(source) = command["params"]["expression"].as_str()
                            && let Some((_, suffix)) = source.split_once("const bridgeSession = ")
                        {
                            bridge_session =
                                serde_json::from_str(suffix.split_once(';').unwrap().0).unwrap();
                        }
                        let is_health_check = command["method"] == "Runtime.evaluate"
                            && command["params"]["expression"]
                                == codey_runtime_core::bridge::bridge_health_check_script();
                        if is_health_check {
                            if bridge {
                                state.bridge_probes.fetch_add(1, Ordering::SeqCst);
                            } else {
                                state.diagnostic_probes.fetch_add(1, Ordering::SeqCst);
                            }
                            match probes {
                                ProbeBehavior::CloseBridge if bridge => return,
                                ProbeBehavior::Stall if bridge => continue,
                                ProbeBehavior::Stall => {
                                    // A successful upgrade followed by silence. The client
                                    // drops this independent socket when its deadline expires.
                                    let _ = socket.next().await;
                                    state.health_checks.fetch_add(1, Ordering::SeqCst);
                                    return;
                                }
                                ProbeBehavior::NestedBinding if bridge => {
                                    complete_nested_binding(&mut socket, &bridge_session).await;
                                }
                                _ => {}
                            }
                        }
                        let result = match command["method"].as_str() {
                            Some("Runtime.addBinding") => {
                                bridge = true;
                                state.injections.fetch_add(1, Ordering::SeqCst);
                                serde_json::json!({})
                            }
                            Some("Page.addScriptToEvaluateOnNewDocument") => {
                                serde_json::json!({"identifier": command["id"].to_string()})
                            }
                            Some("Runtime.evaluate") => {
                                let value = if is_health_check {
                                    let current_path = format!(
                                        "/devtools/page/{}",
                                        state.generation.load(Ordering::SeqCst)
                                    );
                                    if state.healthy.load(Ordering::SeqCst) && path == current_path
                                    {
                                        "healthy".to_string()
                                    } else {
                                        "unhealthy".to_string()
                                    }
                                } else {
                                    serde_json::json!({
                                        "href": "app://-/index.html",
                                        "bridge": true,
                                        "overlay": true,
                                    })
                                    .to_string()
                                };
                                serde_json::json!({"result": {"type": "string", "value": value}})
                            }
                            _ => serde_json::json!({}),
                        };
                        if socket
                            .send(Message::Text(
                                serde_json::json!({"id": command["id"], "result": result})
                                    .to_string()
                                    .into(),
                            ))
                            .await
                            .is_err()
                        {
                            return;
                        }
                        if is_health_check {
                            if bridge {
                                // Fence the health reply before advancing the mock clock.
                                let ping = Message::Ping(Default::default());
                                if socket.send(ping).await.is_err() {
                                    return;
                                }
                                if !matches!(socket.next().await, Some(Ok(Message::Pong(_)))) {
                                    return;
                                }
                            } else {
                                let _ = socket.next().await;
                            }
                            state.health_checks.fetch_add(1, Ordering::SeqCst);
                            if !bridge {
                                return;
                            }
                        }
                    }
                });
                while connections.try_join_next().is_some() {}
            }
        });
        Self {
            port,
            state,
            tasks: vec![http_task, ws_task],
        }
    }

    async fn bridge_only_watchdog(&self) -> InjectionWatchdog {
        // Exclude startup request-gate diagnostics from steady-state WS counts.
        let target = codey_runtime_core::cdp::list_targets(self.port)
            .await
            .unwrap()
            .pop()
            .unwrap();
        let url = target.web_socket_debugger_url.unwrap();
        let handler = cdp::bridge_handler(|path, _| async move {
            assert_eq!(path, "/backend/health");
            json!({"status": "ok"})
        });
        let pump = codey_runtime_core::bridge::install_bridge(
            &url,
            codey_runtime_core::bridge::BRIDGE_BINDING_NAME,
            handler.clone(),
            &[],
        )
        .await
        .unwrap();
        spawn_injection_watchdog(
            cdp::InjectedTarget::new(url.into(), pump, Arc::from([])),
            self.port,
            handler,
            cdp::prepare_injection_scripts(false, &[]),
        )
    }

    async fn watchdog(&self) -> InjectionWatchdog {
        let scripts = cdp::prepare_injection_scripts(false, &[]);
        let handler = cdp::bridge_handler(|_, _| async { serde_json::Value::Null });
        let initial = cdp::retry_inject_with_scripts(
            self.port,
            handler.clone(),
            &scripts,
            cdp::InjectionRetrySource::Startup,
            None,
        )
        .await
        .expect("initial mock renderer injection");
        let watchdog = spawn_injection_watchdog(initial, self.port, handler, scripts);
        // Let the spawned task register its initial timer before pausing time.
        tokio::time::sleep(Duration::from_millis(10)).await;
        watchdog
    }
}

async fn complete_nested_binding(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    session: &str,
) {
    for mut payload in [
        json!({"type":"document"}),
        json!({"id":"watchdog-probe", "path":"/backend/health", "payload":{}}),
    ] {
        payload["sessionId"] = session.into();
        payload["docId"] = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into();
        let event = json!({"method":"Runtime.bindingCalled", "params":{
            "name":codey_runtime_core::bridge::BRIDGE_BINDING_NAME, "executionContextId":9,
            "payload":payload.to_string()
        }});
        socket
            .send(Message::Text(event.to_string().into()))
            .await
            .unwrap();
    }
    let frame = socket.next().await.unwrap().unwrap();
    let reply: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(reply["method"], "Runtime.evaluate");
    assert_eq!(reply["params"]["contextId"], 9);
    assert_eq!(
        reply["params"]["expression"],
        r#"window.__codexSessionDeleteResolve("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "watchdog-probe", {"status":"ok"})"#
    );
    let ack = json!({"id":reply["id"], "result":{}});
    socket
        .send(Message::Text(ack.to_string().into()))
        .await
        .unwrap();
}

// Keep the executor runnable while the clock is paused so socket and blocking
// log IO cannot cause Tokio to automatically skip a watchdog deadline.
struct ManualClock(tokio::task::JoinHandle<()>);

impl ManualClock {
    fn pause() -> Self {
        tokio::time::pause();
        Self(tokio::spawn(async {
            loop {
                tokio::task::yield_now().await;
            }
        }))
    }
}

impl Drop for ManualClock {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn wait_until(mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !condition() {
        assert!(
            Instant::now() < deadline,
            "mock CDP operation did not settle"
        );
        tokio::task::yield_now().await;
    }
}

async fn tick_health(mock: &MockCdp, interval: Duration) {
    let previous = mock.state.health_checks.load(Ordering::SeqCst);
    // Tokio rounds timer deadlines to milliseconds; include that resolution.
    tokio::time::advance(interval + Duration::from_millis(1)).await;
    wait_until(|| mock.state.health_checks.load(Ordering::SeqCst) > previous).await;
    tokio::task::yield_now().await;
}

async fn fail_reinjection(mock: &MockCdp, watchdog: &InjectionWatchdog, interval: Duration) {
    let previous = watchdog.statuses.read().await.clone();
    let discoveries = mock.state.discovery_requests.load(Ordering::SeqCst);
    tick_health(mock, interval).await;
    wait_until(|| mock.state.discovery_requests.load(Ordering::SeqCst) > discoveries).await;
    tokio::time::advance(cdp::PREFETCH_BUDGET + Duration::from_millis(1)).await;
    wait_until(|| {
        watchdog
            .statuses
            .try_read()
            .is_ok_and(|current| !Arc::ptr_eq(&current, &previous))
    })
    .await;
}

async fn enter_backoff(mock: &MockCdp, watchdog: &InjectionWatchdog) {
    mock.state
        .discovery_available
        .store(false, Ordering::SeqCst);
    mock.state.healthy.store(false, Ordering::SeqCst);
    // The live pump first needs two unhealthy verdicts to start recovery.
    tick_health(mock, CDP_WATCHDOG_INTERVAL).await;
    for _ in 0..CDP_WATCHDOG_ENDPOINT_LOSS_LIMIT {
        fail_reinjection(mock, watchdog, CDP_WATCHDOG_INTERVAL).await;
    }
    assert!(
        !watchdog.task.is_finished(),
        "endpoint loss stopped recovery"
    );
    assert!(watchdog.statuses.read().await.iter().all(|status| {
        status.error.as_deref() == Some("Codex 调试连接暂时不可用，Codey 将继续自动恢复")
    }));
}

async fn stop_watchdog(watchdog: InjectionWatchdog) {
    let started = tokio::time::Instant::now();
    watchdog.shutdown.send(()).expect("watchdog still running");
    wait_until(|| watchdog.task.is_finished()).await;
    watchdog.task.await.unwrap();
    assert_eq!(
        tokio::time::Instant::now(),
        started,
        "shutdown waited for a timer"
    );
}

// Keep process-wide log paths and deduplication independent of other tests.
fn rerun_with_isolated_logs() -> bool {
    const CHILD: &str = "CODEY_WATCHDOG_LOG_TEST";
    let thread = std::thread::current();
    let name = thread.name().unwrap();
    if std::env::var(CHILD).as_deref() == Ok(name) {
        return false;
    }
    let logs = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", name, "--nocapture"])
        .env(CHILD, name)
        .env("CODEY_APP_STATE_DIR", logs.path())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    true
}

fn log_records(path: PathBuf) -> Vec<Value> {
    match std::fs::read_to_string(path) {
        Ok(text) => text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => panic!("reading watchdog log: {error}"),
    }
}

fn assert_reported_health(health: InjectionHealth) {
    use codey_runtime_core::diagnostic_log::{diagnostic_log_path, flush_diagnostic_log};
    flush_diagnostic_log().unwrap();
    assert!(log_records(diagnostic_log_path()).iter().any(|record| {
        record["event"] == "bridge.health_changed" && record["detail"]["health"] == health.as_str()
    }));
}

async fn begin_bridge_probe(mock: &MockCdp, number: usize) {
    tokio::time::advance(CDP_WATCHDOG_INTERVAL + Duration::from_millis(1)).await;
    wait_until(|| mock.state.bridge_probes.load(Ordering::SeqCst) == number).await;
}

#[tokio::test]
async fn cdp_watchdog_rebuilds_after_three_independently_confirmed_probe_timeouts() {
    let mock = MockCdp::with_probes(ProbeBehavior::Stall).await;
    let watchdog = mock.bridge_only_watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;

    for number in 1..=3 {
        begin_bridge_probe(&mock, number).await;
        tokio::time::advance(Duration::from_millis(5001)).await;
        wait_until(|| mock.state.diagnostic_probes.load(Ordering::SeqCst) == number).await;
        assert_eq!(mock.state.ws_connections.load(Ordering::SeqCst), 1 + number);
        assert_eq!(mock.state.injections.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_millis(5001)).await;
        wait_until(|| mock.state.health_checks.load(Ordering::SeqCst) == number).await;
        if number < 3 {
            assert_eq!(mock.state.discovery_requests.load(Ordering::SeqCst), 1);
        }
    }
    wait_until(|| mock.state.injections.load(Ordering::SeqCst) == 2).await;
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_rediscovers_replaced_target_on_first_probe_timeout_and_404() {
    if rerun_with_isolated_logs() {
        return;
    }
    let mock = MockCdp::with_probes(ProbeBehavior::Stall).await;
    let watchdog = mock.bridge_only_watchdog().await;
    let old_url = watchdog.websocket_url.read().await.clone();
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    mock.state.generation.store(1, Ordering::SeqCst);
    begin_bridge_probe(&mock, 1).await;
    tokio::time::advance(Duration::from_millis(5001)).await;
    wait_until(|| {
        watchdog
            .websocket_url
            .try_read()
            .is_ok_and(|url| url.ends_with("/devtools/page/1"))
    })
    .await;
    assert_eq!(mock.state.rejected_upgrades.load(Ordering::SeqCst), 1);
    assert_eq!(mock.state.injections.load(Ordering::SeqCst), 2);
    assert_reported_health(InjectionHealth::TargetUnavailable);
    assert!(
        log_records(error_log::error_log_path())
            .iter()
            .any(|record| {
                record["event"] == "injection_health_check_failed"
                    && record["context"]["websocketUrl"] == old_url.as_ref()
                    && record["context"]["requiresTargetRediscovery"] == true
            })
    );
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_rebuilds_when_pump_closes_during_probe_without_health_error() {
    if rerun_with_isolated_logs() {
        return;
    }
    let mock = MockCdp::with_probes(ProbeBehavior::CloseBridge).await;
    let watchdog = mock.bridge_only_watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    begin_bridge_probe(&mock, 1).await;
    wait_until(|| mock.state.injections.load(Ordering::SeqCst) == 2).await;
    assert_eq!(mock.state.diagnostic_probes.load(Ordering::SeqCst), 0);
    assert_reported_health(InjectionHealth::BridgeClosed);
    assert!(
        log_records(error_log::error_log_path())
            .iter()
            .all(|record| { record["event"] != "injection_health_check_failed" })
    );
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_closed_pump_waits_between_failed_discoveries() {
    let mock = MockCdp::start().await;
    let watchdog = mock.bridge_only_watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    mock.state
        .discovery_available
        .store(false, Ordering::SeqCst);
    let mut discoveries = mock.state.discovery_requests.load(Ordering::SeqCst);
    mock.state.close_bridges.notify_waiters();
    for loss in 1..=CDP_WATCHDOG_ENDPOINT_LOSS_LIMIT {
        let previous = watchdog.statuses.read().await.clone();
        wait_until(|| mock.state.discovery_requests.load(Ordering::SeqCst) > discoveries).await;
        tokio::time::advance(cdp::PREFETCH_BUDGET + Duration::from_millis(1)).await;
        wait_until(|| {
            watchdog
                .statuses
                .try_read()
                .is_ok_and(|s| !Arc::ptr_eq(&s, &previous))
        })
        .await;
        discoveries = mock.state.discovery_requests.load(Ordering::SeqCst);
        let interval = if loss == CDP_WATCHDOG_ENDPOINT_LOSS_LIMIT {
            CDP_WATCHDOG_ENDPOINT_RETRY_INTERVAL
        } else {
            CDP_WATCHDOG_INTERVAL
        };
        tokio::time::advance(interval - Duration::from_millis(1)).await;
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            mock.state.discovery_requests.load(Ordering::SeqCst),
            discoveries
        );
        tokio::time::advance(Duration::from_millis(2)).await;
    }
    wait_until(|| mock.state.discovery_requests.load(Ordering::SeqCst) > discoveries).await;
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_handles_nested_health_binding_on_the_same_websocket() {
    if rerun_with_isolated_logs() {
        return;
    }
    let mock = MockCdp::with_probes(ProbeBehavior::NestedBinding).await;
    let watchdog = mock.bridge_only_watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    tick_health(&mock, CDP_WATCHDOG_INTERVAL).await;
    assert_reported_health(InjectionHealth::Healthy);
    assert_eq!(mock.state.ws_connections.load(Ordering::SeqCst), 1);
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_reuses_one_websocket_for_three_steady_state_probes() {
    let mock = MockCdp::start().await;
    let watchdog = mock.bridge_only_watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    assert_eq!(mock.state.ws_connections.load(Ordering::SeqCst), 1);
    assert_eq!(CDP_WATCHDOG_INTERVAL, Duration::from_secs(30));
    for expected in 1..=3 {
        tick_health(&mock, CDP_WATCHDOG_INTERVAL).await;
        assert_eq!(mock.state.health_checks.load(Ordering::SeqCst), expected);
        assert_eq!(mock.state.ws_connections.load(Ordering::SeqCst), 1);
    }
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_recovers_after_repeated_endpoint_loss_and_resets_interval() {
    let mock = MockCdp::start().await;
    let watchdog = mock.watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    enter_backoff(&mock, &watchdog).await;

    let checks = mock.state.health_checks.load(Ordering::SeqCst);
    tokio::time::advance(CDP_WATCHDOG_INTERVAL).await;
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
    assert_eq!(mock.state.health_checks.load(Ordering::SeqCst), checks);
    // Complete a fourth failed recovery cycle beyond the old terminal limit.
    fail_reinjection(
        &mock,
        &watchdog,
        CDP_WATCHDOG_ENDPOINT_RETRY_INTERVAL - CDP_WATCHDOG_INTERVAL,
    )
    .await;
    assert!(!watchdog.task.is_finished());

    mock.state.generation.store(1, Ordering::SeqCst);
    mock.state.healthy.store(true, Ordering::SeqCst);
    mock.state.discovery_available.store(true, Ordering::SeqCst);
    tick_health(&mock, CDP_WATCHDOG_ENDPOINT_RETRY_INTERVAL).await;
    wait_until(|| {
        watchdog
            .websocket_url
            .try_read()
            .is_ok_and(|url| url.ends_with("/devtools/page/1"))
    })
    .await;
    assert_eq!(mock.state.injections.load(Ordering::SeqCst), 2);
    // Wait for closing the previous pump before advancing the next interval.
    for _ in 0..1000 {
        tokio::task::yield_now().await;
    }
    tick_health(&mock, CDP_WATCHDOG_INTERVAL).await;
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_rebuilds_a_closed_bridge_pump_without_waiting_for_the_interval() {
    let mock = MockCdp::start().await;
    let watchdog = mock.watchdog().await;
    let initial_target = watchdog.websocket_url.read().await.clone();
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;

    mock.state.close_bridges.notify_waiters();
    // The binding counter increments before injection finishes. Wait for the
    // replacement target to be published before advancing the paused clock.
    wait_until(|| {
        watchdog
            .websocket_url
            .try_read()
            .is_ok_and(|current| !Arc::ptr_eq(&current, &initial_target))
    })
    .await;
    assert_eq!(mock.state.injections.load(Ordering::SeqCst), 2);
    assert_eq!(mock.state.health_checks.load(Ordering::SeqCst), 0);
    for _ in 0..1000 {
        tokio::task::yield_now().await;
    }
    tick_health(&mock, CDP_WATCHDOG_INTERVAL).await;
    assert_eq!(mock.state.injections.load(Ordering::SeqCst), 2);
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_confirms_an_unhealthy_bridge_without_waiting_a_full_interval() {
    let mock = MockCdp::start().await;
    let watchdog = mock.watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;

    mock.state.healthy.store(false, Ordering::SeqCst);
    tick_health(&mock, CDP_WATCHDOG_INTERVAL).await;
    assert_eq!(mock.state.injections.load(Ordering::SeqCst), 1);
    tick_health(&mock, CDP_WATCHDOG_UNHEALTHY_CONFIRM_INTERVAL).await;
    wait_until(|| mock.state.injections.load(Ordering::SeqCst) == 2).await;
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_healthy_target_resets_backoff_without_reinjection() {
    let mock = MockCdp::start().await;
    let watchdog = mock.watchdog().await;
    let initial_statuses = watchdog.statuses.read().await.clone();
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    enter_backoff(&mock, &watchdog).await;

    mock.state.healthy.store(true, Ordering::SeqCst);
    tick_health(&mock, CDP_WATCHDOG_ENDPOINT_RETRY_INTERVAL).await;
    wait_until(|| {
        watchdog
            .statuses
            .try_read()
            .is_ok_and(|current| Arc::ptr_eq(&current, &initial_statuses))
    })
    .await;
    tick_health(&mock, CDP_WATCHDOG_INTERVAL).await;
    assert_eq!(mock.state.injections.load(Ordering::SeqCst), 1);
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_shutdown_cancels_backoff_wait() {
    let mock = MockCdp::start().await;
    let watchdog = mock.watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    enter_backoff(&mock, &watchdog).await;
    stop_watchdog(watchdog).await;
}

#[tokio::test]
async fn cdp_watchdog_shutdown_cancels_active_recovery() {
    let mock = MockCdp::start().await;
    let watchdog = mock.watchdog().await;
    let _clock = ManualClock::pause();
    tokio::task::yield_now().await;
    enter_backoff(&mock, &watchdog).await;
    let discoveries = mock.state.discovery_requests.load(Ordering::SeqCst);
    tick_health(&mock, CDP_WATCHDOG_ENDPOINT_RETRY_INTERVAL).await;
    wait_until(|| mock.state.discovery_requests.load(Ordering::SeqCst) > discoveries).await;
    stop_watchdog(watchdog).await;
}
