use std::collections::BTreeSet;
use std::fs;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

use super::*;
use crate::commands::{AppState, invoke_api};
use crate::local_router::tests::{
    connect_router_websocket_with_headers, local_websocket_pair, router_config,
};
use crate::local_router::{
    CHATGPT_ACCOUNT_ID_HEADER, LocalRouter, OfficialRouteAuth, RouterSnapshot,
    RuntimeRouterEndpoint, WebSocketMessage, WebSocketRequest, incoming_header, model_alias,
    read_http_request, test_http_client,
};
use crate::official_accounts::{OfficialAccountRecord, OfficialAccountStore, unix_timestamp};

pub(in crate::local_router) struct ModeGuard {
    _lock: tokio::sync::MutexGuard<'static, ()>,
}

impl ModeGuard {
    pub(in crate::local_router) async fn new() -> Self {
        let lock = account_cooldown::MODE_TEST_LOCK.lock().await;
        account_cooldown::set_settings(FailoverMode::Off, BTreeSet::new());
        Self { _lock: lock }
    }
}

impl Drop for ModeGuard {
    fn drop(&mut self) {
        account_cooldown::set_settings(FailoverMode::Off, BTreeSet::new());
    }
}

fn add_account(store: &OfficialAccountStore, id: &str) -> OfficialRouteAuth {
    let record = OfficialAccountRecord::from_auth(
        json!({"auth_mode":"chatgpt","tokens":{"access_token":format!("test-{id}"),"account_id":id}}),
        1,
    )
    .unwrap();
    store.upsert(&record).unwrap();
    let path = store.account_path(id);
    OfficialRouteAuth {
        account_id: id.into(),
        email: None,
        path: path.clone(),
        record_path: path,
        siwc_path: None,
        accepts_incoming_authorization: false,
    }
}

#[tokio::test]
async fn settings_round_trip_recover_damaged_fields_and_clear_memory_only_after_repair() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("default.json");
    let store = OfficialAccountStore::new(dir.path());
    for invalid in [Value::Null, json!({"a":true}), json!("a"), json!(7)] {
        let raw = json!({"defaultAccountId":"primary","failoverMode":"switch","disabledFailoverAccountIds":invalid});
        fs::write(&file, raw.to_string()).unwrap();
        assert_eq!(
            store.default_account_id().unwrap().as_deref(),
            Some("primary")
        );
        assert_eq!(
            store.failover_settings().unwrap(),
            (FailoverMode::Switch, BTreeSet::new())
        );
    }
    let raw = json!({"defaultAccountId":"a","failoverMode":"switch","disabledFailoverAccountIds":["z",null,"  "," a ","z",5]});
    fs::write(&file, raw.to_string()).unwrap();
    store.set_default_account_id(Some("primary")).unwrap();
    let saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(
        saved,
        json!({"defaultAccountId":"primary","failoverMode":"switch","disabledFailoverAccountIds":["a","z"]})
    );
    store.set_failover_mode(FailoverMode::Switch).unwrap();
    fs::write(&file, b"{broken").unwrap();
    assert!(store.set_account_failover_enabled("z", true).is_err());
    assert_eq!(fs::read(&file).unwrap(), b"{broken");
    assert_eq!(
        account_cooldown::query()["disabledAccountIds"],
        json!(["a", "z"])
    );
    store.set_default_account_id(Some("repaired")).unwrap();
    assert_eq!(
        store.failover_settings().unwrap(),
        (FailoverMode::Off, BTreeSet::new())
    );
    assert_eq!(account_cooldown::query()["disabledAccountIds"], json!([]));
    assert_eq!(account_cooldown::query()["mode"], "off");
    let repaired: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
    assert_eq!(
        repaired,
        json!({"defaultAccountId":"repaired","failoverMode":"off"})
    );
}

#[tokio::test]
async fn account_commands_validate_ids_and_booleans_and_publish_sorted_exclusions() {
    const SET: &str = "set_official_account_failover_enabled";
    const MODE: &str = "set_official_account_failover_mode";
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::with_test_store(dir.path()));
    let store = state.official_accounts();
    for id in ["z", "a"] {
        add_account(&store, id);
    }
    for args in [
        json!({}),
        json!({"accountId":"  ","enabled":true}),
        json!({"accountId":"a"}),
        json!({"accountId":"a","enabled":"false"}),
        json!({"accountId":1,"enabled":false}),
    ] {
        assert_eq!(invoke_api(&state, SET, args).await["status"], "failed");
    }
    let missing = invoke_api(&state, SET, json!({"accountId":"missing","enabled":false})).await;
    assert_eq!(missing["status"], "failed");
    assert!(
        missing["message"]
            .as_str()
            .unwrap()
            .contains("找不到官方账号")
    );
    let bad_mode = invoke_api(&state, MODE, json!({"mode":"future"})).await;
    assert!(
        bad_mode["message"]
            .as_str()
            .unwrap()
            .contains("仅支持 off、observe 或 switch")
    );
    for id in ["z", "a"] {
        assert_eq!(
            invoke_api(&state, SET, json!({"accountId":id,"enabled":false})).await["status"],
            "ok"
        );
    }
    let selected = invoke_api(&state, MODE, json!({"mode":"switch"})).await;
    assert_eq!(
        selected,
        json!({"status":"ok","now":selected["now"],"mode":"switch","cooldowns":[],
        "recentlyCleared":[],"disabledAccountIds":["a","z"]})
    );
    let persisted = state.official_accounts().failover_settings().unwrap();
    assert_eq!(
        persisted,
        (
            FailoverMode::Switch,
            BTreeSet::from(["a".into(), "z".into()])
        )
    );
    for (command, args) in [
        ("clear_official_account_cooldown", json!({"accountId":"a"})),
        (MODE, json!({"mode":"off"})),
        ("query_official_account_cooldowns", json!({})),
        (MODE, json!({"mode":"switch"})),
        (SET, json!({"accountId":"missing","enabled":true})),
    ] {
        assert_eq!(
            invoke_api(&state, command, args).await["disabledAccountIds"],
            json!(["a", "z"])
        );
    }
    assert_eq!(
        invoke_api(&state, SET, json!({"accountId":"a","enabled":true})).await["disabledAccountIds"],
        json!(["z"])
    );
    assert_eq!(
        state.official_accounts().failover_settings().unwrap().1,
        BTreeSet::from(["z".into()])
    );
}

#[tokio::test]
async fn removal_commits_default_and_exclusion_together_and_preserves_both_on_error() {
    let _mode = ModeGuard::new().await;
    for default in ["a", "b"] {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let store = OfficialAccountStore::new(dir.path());
        for id in ["a", "b"] {
            add_account(&store, id);
            store.set_account_failover_enabled(id, false).unwrap();
        }
        store.set_default_account_id(Some(default)).unwrap();
        store.set_failover_mode(FailoverMode::Switch).unwrap();
        let file = dir.path().join("default.json");
        let before = fs::read(&file).unwrap();
        fs::create_dir(store.siwc_path("a")).unwrap();
        assert!(store.remove_with_codex_login("a", home.path()).is_err());
        assert!(store.get("a").unwrap().is_some());
        assert_eq!(fs::read(&file).unwrap(), before);
        assert_eq!(
            account_cooldown::query()["disabledAccountIds"],
            json!(["a", "b"])
        );
        fs::remove_dir(store.siwc_path("a")).unwrap();
        let (removed_default, remaining) = store.remove_with_codex_login("a", home.path()).unwrap();
        assert_eq!(removed_default, default == "a");
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "b");
        assert!(store.get("a").unwrap().is_none());
        assert_eq!(
            store.default_account_id().unwrap().as_deref(),
            (default == "b").then_some("b")
        );
        assert_eq!(
            store.failover_settings().unwrap(),
            (FailoverMode::Switch, BTreeSet::from(["b".into()]))
        );
        assert_eq!(
            account_cooldown::query()["disabledAccountIds"],
            json!(["b"])
        );
    }
}

#[test]
fn turn_state_registry_stores_only_digests_and_evicts_in_fifo_order() {
    let mut owners = TurnStateOwners::default();
    let binary = HeaderValue::from_bytes(b"opaque-\xff").unwrap();
    owners.remember(&binary, "a");
    let digest: [u8; 32] = Sha256::digest(binary.as_bytes()).into();
    assert_eq!(owners.issued[0], (digest, "a".to_owned()));
    assert!(!owners.belongs_to_another(&binary, "a"));
    assert!(owners.belongs_to_another(&binary, "b"));
    owners.remember(&binary, "b");
    assert_eq!(owners.issued.len(), 1);
    assert!(!owners.belongs_to_another(&binary, "b"));
    for n in 1..=CAPACITY {
        owners.remember(HeaderValue::from(n as u64), "a");
    }
    assert_eq!(owners.issued.len(), CAPACITY);
    assert!(!owners.belongs_to_another(&binary, "a"));
    assert!(owners.belongs_to_another(HeaderValue::from(1), "b"));
}

#[tokio::test]
async fn switch_observes_http_websocket_success_and_usage_and_off_keeps_exclusions() {
    let _mode = ModeGuard::new().await;
    let id = "usage-reconcile-test";
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let (config, provider, model) = router_config("http://127.0.0.1:9/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let mut route = (*snapshot.routes[&provider]).clone();
    route.official_account = true;
    route.official_auth = Some(add_account(&store, id));
    let now = unix_timestamp();
    account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::from([id.to_owned()]));
    let headers = account_cooldown::capture_http_headers(
        &route,
        reqwest::StatusCode::TOO_MANY_REQUESTS,
        &HeaderMap::new(),
    );
    let error = json!({"type":"usage_limit_reached","resets_at":now + 3600});
    account_cooldown::observe_http_rejection(
        &route,
        &model,
        429,
        headers.as_ref(),
        &serde_json::to_vec(&json!({"error":error})).unwrap(),
    );
    let recorded = account_cooldown::query();
    let hits = recorded["cooldowns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|hit| hit["accountId"] == id)
        .unwrap();
    assert_eq!(hits["until"], now + 3600);
    account_cooldown::reconcile_usage(
        id,
        &json!({"status":"ok","fetchedAt":unix_timestamp()+1,"primary":{"usedPercent":10}}),
    );
    let release = |by: &str| {
        account_cooldown::query()["recentlyCleared"]
            .as_array()
            .unwrap()
            .iter()
            .any(|hit| hit["accountId"] == id && hit["clearedBy"] == by)
    };
    assert!(release("usage"));
    account_cooldown::observe_ws_failure(
        &route,
        &model,
        &json!({"type":"error","status":429,"error":error}),
    );
    account_cooldown::observe_success(&route, &model);
    assert!(release("success"));
    account_cooldown::observe_ws_failure(
        &route,
        &model,
        &json!({"type":"error","status":429,"error":error}),
    );
    account_cooldown::set_mode(FailoverMode::Off);
    let off = account_cooldown::query();
    assert_eq!(off["cooldowns"], json!([]));
    assert_eq!(off["recentlyCleared"], json!([]));
    assert_eq!(off["disabledAccountIds"], json!([id]));
}

async fn managed_router(
    store: &OfficialAccountStore,
    address: std::net::SocketAddr,
    websockets: bool,
) -> (LocalRouter, String, String, String) {
    let (mut config, first, model) = router_config(format!("http://{address}/v1"));
    config.profiles[0].supports_websockets = websockets;
    let mut second = config.profiles[0].clone();
    second.id = "route-b".into();
    second.name = "Second".into();
    config.profiles.push(second);
    config
        .selected_models_by_provider
        .insert("route-b".into(), vec![model.clone()]);
    let config = config.normalize();
    let router = LocalRouter::start(&config).await.unwrap();
    let mut snapshot = RouterSnapshot::from_config(&config);
    for (provider, account) in [(first.as_str(), "guard-a"), ("route-b", "guard-b")] {
        let route = Arc::make_mut(snapshot.routes.get_mut(provider).unwrap());
        route.official_account = true;
        route.official_auth = Some(add_account(store, account));
    }
    snapshot.default_official_provider = Some("route-b".into());
    *router.snapshot.write().unwrap() = Arc::new(snapshot);
    (
        router,
        model_alias(&first, &model),
        model_alias("route-b", &model),
        model,
    )
}

async fn http_turn(
    endpoint: &RuntimeRouterEndpoint,
    model: &str,
    session: &str,
    token: Option<&str>,
) -> (u16, Option<String>) {
    let mut request = test_http_client()
        .post(format!("{}/responses", endpoint.base_url))
        .bearer_auth(&endpoint.token)
        .header("session-id", session)
        .json(&json!({"model":model,"input":"hello","stream":false}))
        .timeout(Duration::from_secs(8));
    if let Some(token) = token {
        request = request.header(TURN_STATE, token);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let issued = response
        .headers()
        .get(TURN_STATE)
        .map(|value| value.to_str().unwrap().to_owned());
    let _body = response.bytes().await.unwrap();
    (status, issued)
}

async fn upstream_http_reply(socket: &mut tokio::net::TcpStream, status: u16, token: Option<&str>) {
    let (status_line, body) = if status == 429 {
        (
            "429 Too Many Requests",
            json!({"error":{"type":"usage_limit_reached","message":"fixture quota"}}),
        )
    } else {
        (
            "200 OK",
            json!({"id":"resp_ok","object":"response","status":"completed","output":[]}),
        )
    };
    let body = body.to_string();
    let header = token
        .map(|value| format!("{TURN_STATE}: {value}\r\n"))
        .unwrap_or_default();
    let response = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{header}Connection: close\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
}

#[tokio::test]
async fn short_rate_limit_returns_the_original_429_once_with_two_official_routes() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let (router, a, _, _) = managed_router(&store, listener.local_addr().unwrap(), false).await;
    let upstream = tokio::spawn(async move {
        for _ in 0..3 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            assert_eq!(
                incoming_header(&request, CHATGPT_ACCOUNT_ID_HEADER),
                Some("guard-a")
            );
            let body = r#"{"error":{"type":"rate_limited","message":"short limit from A"}}"#;
            socket.write_all(format!("HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nRetry-After: 60\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
    });
    let endpoint = router.endpoint();
    for mode in [
        FailoverMode::Off,
        FailoverMode::Observe,
        FailoverMode::Switch,
    ] {
        account_cooldown::set_mode(mode);
        let response = test_http_client()
            .post(format!("{}/responses", endpoint.base_url))
            .bearer_auth(&endpoint.token)
            .json(&json!({"model":a,"input":"hello","stream":false}))
            .timeout(Duration::from_secs(8))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 429);
        assert!(
            response
                .text()
                .await
                .unwrap()
                .contains("short limit from A")
        );
        let payload = account_cooldown::query();
        let hit = payload["cooldowns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|hit| hit["accountId"] == "guard-a");
        if mode == FailoverMode::Off {
            assert!(hit.is_none());
        } else {
            let hit = hit.unwrap();
            assert_eq!(hit["kind"], "rate_limited");
            assert_eq!(hit["source"], "retry_after");
        }
    }
    upstream.await.unwrap();
    router.stop().await.unwrap();
}

#[tokio::test]
async fn http_filters_other_issuers_even_on_bound_followups_and_clears_when_off() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let (router, a, b, bare) = managed_router(&store, listener.local_addr().unwrap(), false).await;
    let endpoint = router.endpoint();
    let upstream = tokio::spawn(async move {
        for (account, expected, status, issued) in [
            ("guard-a", None, 200, Some("issued-a")),
            ("guard-a", None, 429, Some("issued-429-a")),
            ("guard-b", Some("issued-a"), 200, None),
            ("guard-a", Some("issued-a"), 200, None),
            ("guard-b", None, 200, None),
            ("guard-b", None, 200, None),
            ("guard-b", Some("unknown"), 200, None),
            ("guard-a", None, 200, Some("issued-while-off")),
            ("guard-b", Some("issued-a"), 200, None),
            ("guard-b", Some("issued-while-off"), 200, None),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            assert_eq!(
                incoming_header(&request, CHATGPT_ACCOUNT_ID_HEADER),
                Some(account)
            );
            assert_eq!(incoming_header(&request, TURN_STATE), expected);
            upstream_http_reply(&mut socket, status, issued).await;
        }
    });
    account_cooldown::set_mode(FailoverMode::Observe);
    assert_eq!(
        http_turn(&endpoint, &a, "bound-session", None).await,
        (200, Some("issued-a".into()))
    );
    assert_eq!(http_turn(&endpoint, &a, "bound-session", None).await.0, 429);
    assert_eq!(
        http_turn(&endpoint, &b, "bound-session", Some("issued-a"))
            .await
            .0,
        200
    );
    assert_eq!(
        router.bindings.lock().unwrap().routes["session-id:bound-session"].provider_id,
        "route-b"
    );
    // The observed quota 429 would now move A's requests to B before sending; this test
    // covers token ownership only, so A starts the switch phase without a cooldown.
    account_cooldown::clear_account("guard-a");
    account_cooldown::set_mode(FailoverMode::Switch);
    assert_eq!(
        http_turn(&endpoint, &a, "issue-session", Some("issued-a"))
            .await
            .0,
        200
    );
    for (model, token) in [
        (&b, "issued-a"),
        (&bare, "issued-429-a"),
        (&bare, "unknown"),
    ] {
        assert_eq!(
            http_turn(&endpoint, model, "bound-session", Some(token))
                .await
                .0,
            200
        );
    }
    account_cooldown::set_mode(FailoverMode::Off);
    assert_eq!(http_turn(&endpoint, &a, "issue-session", None).await.0, 200);
    account_cooldown::set_mode(FailoverMode::Switch);
    for token in ["issued-a", "issued-while-off"] {
        assert_eq!(
            http_turn(&endpoint, &b, "bound-session", Some(token))
                .await
                .0,
            200
        );
    }
    upstream.await.unwrap();
    router.stop().await.unwrap();
}

#[tokio::test]
#[allow(clippy::result_large_err)] // The tungstenite server handshake callback fixes the error type.
async fn websocket_handshake_preserves_only_the_known_issuing_account_token() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let (router, a, b, _) = managed_router(&store, listener.local_addr().unwrap(), true).await;
    let endpoint = router.endpoint();
    let upstream = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = read_http_request(&mut socket).await.unwrap();
        assert_eq!(
            incoming_header(&request, CHATGPT_ACCOUNT_ID_HEADER),
            Some("guard-a")
        );
        upstream_http_reply(&mut socket, 200, Some("issued-for-socket")).await;
        for (account, keep) in [("guard-a", true), ("guard-b", false)] {
            let (stream, _) = listener.accept().await.unwrap();
            let mut websocket = tokio_tungstenite::accept_hdr_async(
                stream,
                |request: &WebSocketRequest, response| {
                    assert_eq!(request.headers()[CHATGPT_ACCOUNT_ID_HEADER], account);
                    assert_eq!(
                        request
                            .headers()
                            .get(TURN_STATE)
                            .map(|value| value.to_str().unwrap()),
                        keep.then_some("issued-for-socket")
                    );
                    Ok(response)
                },
            )
            .await
            .unwrap();
            let turn = websocket
                .next()
                .await
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&turn).unwrap()["type"],
                "response.create"
            );
            websocket.send(WebSocketMessage::Text(json!({"type":"response.completed","response":{"id":"resp_done","status":"completed","output":[]}}).to_string().into())).await.unwrap();
        }
    });
    account_cooldown::set_mode(FailoverMode::Observe);
    assert_eq!(http_turn(&endpoint, &a, "http-seed", None).await.0, 200);
    account_cooldown::set_mode(FailoverMode::Switch);
    for model in [a, b] {
        let mut socket =
            connect_router_websocket_with_headers(&endpoint, &[(TURN_STATE, "issued-for-socket")])
                .await;
        socket
            .send(WebSocketMessage::Text(
                json!({"type":"response.create","model":model,"input":"hello"})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let event = tokio::time::timeout(Duration::from_secs(8), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&event).unwrap()["type"],
            "response.completed"
        );
        socket.close(None).await.unwrap();
    }
    upstream.await.unwrap();
    router.stop().await.unwrap();
}

#[derive(Clone, Debug)]
struct Seen {
    account: String,
    path: String,
    body: Value,
    turn_state: Option<String>,
    raw_body: Option<Vec<u8>>,
}

/// Loopback upstream shared by every official route; requests are told apart by account
/// (SIWC routes send no account header, only their own bearer token).
struct Upstream {
    seen: Arc<std::sync::Mutex<Vec<Seen>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Upstream {
    fn serve(
        listener: TcpListener,
        reply: impl Fn(&str, &Value) -> String + Send + Sync + 'static,
    ) -> Self {
        Self::serve_with_wire_capture(listener, reply, None)
    }

    fn serve_with_wire_capture(
        listener: TcpListener,
        reply: impl Fn(&str, &Value) -> String + Send + Sync + 'static,
        chunk_size: Option<usize>,
    ) -> Self {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        let task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let Ok(request) = read_http_request(&mut socket).await else {
                    continue;
                };
                let account = incoming_header(&request, CHATGPT_ACCOUNT_ID_HEADER)
                    .or_else(|| {
                        incoming_header(&request, "authorization")
                            .and_then(|value| value.strip_prefix("Bearer siwc-token-"))
                    })
                    .unwrap_or_default()
                    .to_owned();
                let body = serde_json::from_slice::<Value>(&request.body).unwrap_or(Value::Null);
                let response = reply(&account, &body);
                let turn_state = incoming_header(&request, TURN_STATE).map(str::to_owned);
                log.lock().unwrap().push(Seen {
                    account,
                    path: request.path,
                    body,
                    turn_state,
                    raw_body: chunk_size.map(|_| request.body),
                });
                for (index, chunk) in response
                    .as_bytes()
                    .chunks(chunk_size.unwrap_or(usize::MAX))
                    .enumerate()
                {
                    if index > 0 {
                        tokio::time::sleep(Duration::from_millis(2)).await;
                    }
                    if socket.write_all(chunk).await.is_err() {
                        break;
                    }
                }
            }
        });
        Self { seen, task }
    }

    fn accounts(&self) -> Vec<String> {
        let seen = self.seen.lock().unwrap();
        seen.iter().map(|seen| seen.account.clone()).collect()
    }

    fn since(&self, start: usize) -> Vec<Seen> {
        self.seen.lock().unwrap()[start..].to_vec()
    }

    fn last(&self) -> Seen {
        self.seen.lock().unwrap().last().cloned().unwrap()
    }
}

impl Drop for Upstream {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn raw_reply(status: &str, content_type: &str, extra_headers: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n{extra_headers}Connection: close\r\n\r\n{body}",
        body.len()
    )
}

fn error_reply(extra_headers: &str, error: Value) -> String {
    raw_reply(
        "429 Too Many Requests",
        "application/json",
        extra_headers,
        &json!({ "error": error }).to_string(),
    )
}

fn quota_reply(account: &str) -> String {
    error_reply(
        "",
        json!({"type":"usage_limit_reached","message":format!("quota from {account}")}),
    )
}

fn sse_reply(events: &[Value]) -> String {
    let body: String = events
        .iter()
        .map(|event| format!("data: {event}\n\n"))
        .collect();
    raw_reply("200 OK", "text/event-stream", "", &body)
}

fn success_reply(account: &str, body: &Value) -> String {
    let id = format!("resp_{account}");
    if body["stream"] != true {
        let response = json!({"id":id,"object":"response","status":"completed","output":[]});
        return raw_reply("200 OK", "application/json", "", &response.to_string());
    }
    sse_reply(&[
        json!({"type":"response.created","response":{"id":id,"object":"response","status":"in_progress","output":[]}}),
        json!({"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":format!("hello from {account}")}),
        json!({"type":"response.completed","response":{"id":id,"object":"response","status":"completed","output":[]}}),
    ])
}

/// Every account except `healthy` reports its own period quota as exhausted.
fn quota_except(healthy: &'static str) -> impl Fn(&str, &Value) -> String + Send + Sync + 'static {
    move |account, body| {
        if account == healthy {
            success_reply(account, body)
        } else {
            quota_reply(account)
        }
    }
}

const ROUTE_IDS: [&str; 4] = ["route-a", "route-b", "route-c", "route-d"];

/// Official routes over one loopback upstream, one stored account each.
async fn official_router(
    store: &OfficialAccountStore,
    address: std::net::SocketAddr,
    accounts: &[&str],
    default: usize,
    logs: Option<&std::path::Path>,
) -> (LocalRouter, Vec<String>, String) {
    official_router_with(store, address, accounts, default, logs, false).await
}

async fn official_router_with(
    store: &OfficialAccountStore,
    address: std::net::SocketAddr,
    accounts: &[&str],
    default: usize,
    logs: Option<&std::path::Path>,
    websockets: bool,
) -> (LocalRouter, Vec<String>, String) {
    let (mut config, first, model) = router_config(format!("http://{address}/v1"));
    config.profiles[0].supports_websockets = websockets;
    let mut providers = vec![first];
    for (index, id) in ROUTE_IDS.iter().enumerate().take(accounts.len()).skip(1) {
        let mut profile = config.profiles[0].clone();
        profile.id = (*id).into();
        profile.name = format!("Account {index}");
        config.profiles.push(profile);
        config
            .selected_models_by_provider
            .insert((*id).into(), vec![model.clone()]);
        providers.push((*id).into());
    }
    if logs.is_some() {
        config.route_request_log.enabled = true;
        config.route_request_log.backend = crate::config::RouteRequestLogBackend::Sqlite;
    }
    let config = config.normalize();
    let router = match logs {
        Some(root) => LocalRouter::start_with_logger(
            &config,
            Arc::new(RouteRequestLogController::with_root(root.to_path_buf())),
        )
        .await
        .unwrap(),
        None => LocalRouter::start(&config).await.unwrap(),
    };
    let mut snapshot = RouterSnapshot::from_config(&config);
    for (provider, account) in providers.iter().zip(accounts) {
        let route = Arc::make_mut(snapshot.routes.get_mut(provider).unwrap());
        route.official_account = true;
        route.official_auth = Some(add_account(store, account));
    }
    snapshot.default_official_provider = Some(providers[default].clone());
    *router.snapshot.write().unwrap() = Arc::new(snapshot);
    let aliases = providers
        .iter()
        .map(|provider| model_alias(provider, &model))
        .collect();
    (router, aliases, model)
}

async fn send_turn(
    endpoint: &RuntimeRouterEndpoint,
    body: &Value,
    session: Option<&str>,
    token: Option<&str>,
) -> (u16, String) {
    let mut request = test_http_client()
        .post(format!("{}/responses", endpoint.base_url))
        .bearer_auth(&endpoint.token)
        .json(body)
        .timeout(Duration::from_secs(30));
    if let Some(session) = session {
        request = request.header("session-id", session);
    }
    if let Some(token) = token {
        request = request.header(TURN_STATE, token);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    (status, response.text().await.unwrap())
}

fn turn(model: &str, input: Value, stream: bool) -> Value {
    json!({"model":model,"input":input,"stream":stream})
}

fn bound(router: &LocalRouter, session: &str) -> Option<String> {
    let bindings = router.bindings.lock().unwrap();
    bindings
        .routes
        .get(&format!("session-id:{session}"))
        .map(|binding| binding.provider_id.clone())
}

fn cooldown_kinds(account: &str) -> Vec<Value> {
    account_cooldown::query()["cooldowns"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|hit| hit["accountId"] == account)
        .map(|hit| hit["kind"].clone())
        .collect()
}

async fn websocket_turn(endpoint: &RuntimeRouterEndpoint, model: &str) -> Vec<Value> {
    let mut socket = connect_router_websocket_with_headers(endpoint, &[]).await;
    let request = json!({"type":"response.create","model":model,"input":"hello"});
    socket
        .send(WebSocketMessage::Text(request.to_string().into()))
        .await
        .unwrap();
    let mut events = Vec::new();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(10), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let WebSocketMessage::Text(text) = message else {
            continue;
        };
        let event = serde_json::from_str::<Value>(&text).unwrap();
        let terminal = matches!(
            event["type"].as_str(),
            Some("response.completed" | "response.failed" | "error")
        );
        events.push(event);
        if terminal {
            break;
        }
    }
    socket.close(None).await.unwrap();
    events
}

fn reject_with(
    route: &RouteTarget,
    model: &str,
    error: Value,
    headers: &[(&'static str, &'static str)],
) -> RejectionHit {
    let mut raw = HeaderMap::new();
    for (name, value) in headers {
        raw.insert(*name, HeaderValue::from_static(value));
    }
    let captured =
        account_cooldown::capture_http_headers(route, reqwest::StatusCode::TOO_MANY_REQUESTS, &raw);
    let body = json!({ "error": error }).to_string();
    account_cooldown::observe_http_rejection(route, model, 429, captured.as_ref(), body.as_bytes())
        .unwrap()
}

fn official_route(
    snapshot: &RouterSnapshot,
    provider: &str,
    store: &OfficialAccountStore,
    account: &str,
) -> RouteTarget {
    let mut route = (*snapshot.routes[provider]).clone();
    route.official_account = true;
    route.official_auth = Some(add_account(store, account));
    route
}
#[tokio::test]
async fn period_quota_and_depleted_workspace_credits_trigger_failover() {
    let now = 10_000;
    assert!(triggers_failover(Kind::QuotaExhausted, now + 1, None, now));
    assert!(triggers_failover(
        Kind::QuotaExhausted,
        now + 1,
        Some("primary_window"),
        now
    ));
    let depleted = Some(" Workspace_owner_credits_depleted ");
    assert!(triggers_failover(
        Kind::QuotaExhausted,
        now + 1,
        depleted,
        now
    ));
    assert!(!triggers_failover(Kind::QuotaExhausted, now, depleted, now));
    assert!(!triggers_failover(
        Kind::RateLimited,
        now + 60,
        depleted,
        now
    ));
    for reached in [
        "workspace_member_usage_limit_reached",
        " WORKSPACE_owner_usage_limit_reached ",
        "workspace_owner_credits_depleted_other",
    ] {
        assert!(!triggers_failover(
            Kind::QuotaExhausted,
            now + 1,
            Some(reached),
            now
        ));
    }
    assert!(!triggers_failover(Kind::QuotaExhausted, now, None, now));
    assert!(!triggers_failover(
        Kind::AccountUnavailable,
        now + 1800,
        None,
        now
    ));
    for until in [now + 1, now + 180, now + 7 * 86_400] {
        assert!(!triggers_failover(Kind::RateLimited, until, None, now));
    }
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let (config, provider, model) = router_config("http://127.0.0.1:9/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let route = official_route(&snapshot, &provider, &store, "classified");
    account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::new());
    let workspace = [(
        "x-codex-rate-limit-reached-type",
        "workspace_member_usage_limit_reached",
    )];
    for (error, headers, triggers) in [
        (json!({"type":"usage_limit_reached"}), &[][..], true),
        (json!({"type":"usage_limit_reached"}), &workspace[..], false),
        (
            json!({"type":"rate_limited"}),
            &[("retry-after", "180")][..],
            false,
        ),
        (json!({"type":"insufficient_quota"}), &[][..], false),
        (json!({"code":"credit_balance_exhausted"}), &[][..], false),
    ] {
        let hit = reject_with(&route, &model, error.clone(), headers);
        assert_eq!(hit.triggers_failover, triggers, "{error}");
    }
    account_cooldown::set_mode(FailoverMode::Off);
    let captured = account_cooldown::capture_http_headers(
        &route,
        reqwest::StatusCode::TOO_MANY_REQUESTS,
        &HeaderMap::new(),
    );
    assert!(
        account_cooldown::observe_http_rejection(
            &route,
            &model,
            429,
            captured.as_ref(),
            br#"{"error":{"type":"usage_limit_reached"}}"#,
        )
        .is_none()
    );
}

#[tokio::test]
async fn cooldown_restart_skips_exhausted_accounts_before_sending_and_persists_manual_clear() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    struct IsolatedStore;
    impl Drop for IsolatedStore {
        fn drop(&mut self) {
            account_cooldown::simulate_restart();
        }
    }
    let _isolate = IsolatedStore;
    let config = dir.path().join("config.json");
    let store = OfficialAccountStore::for_config_path(&config);
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, success_reply);
    let (router, aliases, model) =
        official_router(&store, address, &["quota-a", "quota-b", "quota-c"], 0, None).await;
    store.set_failover_mode(FailoverMode::Switch).unwrap();
    let restart = || {
        account_cooldown::simulate_restart();
        let (mode, disabled) = store.failover_settings().unwrap();
        account_cooldown::initialize(&config, mode, disabled);
    };
    restart();
    let now = unix_timestamp();
    let usage = json!({"status":"ok","fetchedAt":now,
        "primary":{"usedPercent":100,"resetsAt":now+7200},
        "secondary":{"usedPercent":16,"resetsAt":now+86400}});
    account_cooldown::reconcile_usage("quota-a", &usage);
    let route_b = router.snapshot.read().unwrap().routes["route-b"].clone();
    assert!(
        reject_with(
            &route_b,
            &model,
            json!({"type":"usage_limit_reached","resets_at":now+300}),
            &[]
        )
        .triggers_failover
    );
    assert!(upstream.accounts().is_empty());
    restart();
    assert_eq!(cooldown_kinds("quota-a"), [json!("quota_exhausted")]);
    assert_eq!(cooldown_kinds("quota-b"), [json!("quota_exhausted")]);
    let body = turn(&aliases[0], json!("hello"), false);
    let (status, response) = send_turn(&router.endpoint(), &body, None, None).await;
    assert_eq!(status, 200, "{response}");
    assert_eq!(upstream.accounts(), ["quota-c"]);
    assert_eq!(upstream.last().body["model"], model);
    account_cooldown::clear_account("quota-a");
    account_cooldown::reconcile_usage("quota-a", &usage);
    assert!(cooldown_kinds("quota-a").is_empty());
    restart();
    assert!(cooldown_kinds("quota-a").is_empty());
    assert!(!cooldown_kinds("quota-b").is_empty());
    let (status, response) = send_turn(&router.endpoint(), &body, None, None).await;
    assert_eq!(status, 200, "{response}");
    assert_eq!(upstream.accounts(), ["quota-c", "quota-a"]);
    store.set_failover_mode(FailoverMode::Off).unwrap();
    store.set_failover_mode(FailoverMode::Switch).unwrap();
    restart();
    assert!(cooldown_kinds("quota-b").is_empty());
    account_cooldown::reconcile_usage("quota-c", &usage);
    assert_eq!(cooldown_kinds("quota-c"), [json!("quota_exhausted")]);
    store
        .remove_with_codex_login("quota-c", dir.path())
        .unwrap();
    assert!(cooldown_kinds("quota-c").is_empty());
    add_account(&store, "quota-c");
    restart();
    assert!(cooldown_kinds("quota-c").is_empty());
    router.stop().await.unwrap();
}

#[tokio::test]
async fn candidates_put_the_default_account_first_then_keep_saved_route_order() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let (mut config, first, model) = router_config("http://127.0.0.1:9/v1".into());
    for id in [
        "route-b",
        "route-c",
        "route-d",
        "third-party",
        "siwc",
        "other-model",
        "same-account",
    ] {
        let mut profile = config.profiles[0].clone();
        profile.id = id.into();
        config.profiles.push(profile);
        let selected = if id == "other-model" {
            "another-model".to_string()
        } else {
            model.clone()
        };
        config
            .selected_models_by_provider
            .insert(id.into(), vec![selected]);
    }
    let config = config.normalize();
    let mut snapshot = RouterSnapshot::from_config(&config);
    for (provider, account) in [
        (first.as_str(), "acct-a"),
        ("route-b", "acct-b"),
        ("route-c", "acct-c"),
        ("route-d", "acct-d"),
        ("siwc", "acct-s"),
        ("other-model", "acct-m"),
        ("same-account", "acct-c"),
    ] {
        let route = Arc::make_mut(snapshot.routes.get_mut(provider).unwrap());
        route.official_account = true;
        let mut auth = add_account(&store, account);
        if provider == "siwc" {
            auth.siwc_path = Some(dir.path().join("siwc.json"));
        }
        route.official_auth = Some(auth);
    }
    snapshot.default_official_provider = Some("route-d".into());
    let primary = snapshot
        .target_for_route_model(&first, &model, &model)
        .unwrap();
    let order = |disabled: &[&str]| {
        account_cooldown::set_settings(
            FailoverMode::Switch,
            disabled.iter().map(|id| (*id).to_owned()).collect(),
        );
        account_cooldown::switch_view(|view| {
            candidates(&snapshot, &primary, view, false)
                .into_iter()
                .map(|candidate| {
                    assert_eq!(candidate.upstream_model, model);
                    assert_eq!(candidate.requested_model, primary.requested_model);
                    candidate.provider_id
                })
                .collect::<Vec<_>>()
        })
        .unwrap()
    };
    // Third-party, other-channel, model-less and duplicate-account routes never qualify.
    assert_eq!(order(&[]), ["route-d", "route-b", "route-c"]);
    assert_eq!(order(&["acct-b"]), ["route-d", "route-c"]);
    assert_eq!(order(&["acct-d", "acct-c"]), ["route-b"]);
    account_cooldown::set_mode(FailoverMode::Observe);
    assert!(account_cooldown::switch_view(|_| ()).is_none());
}

#[tokio::test]
async fn pre_send_and_in_flight_cooldown_matching_follow_the_limit_family() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let (config, provider, _) = router_config("http://127.0.0.1:9/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let family = official_route(&snapshot, &provider, &store, "family");
    let default = official_route(&snapshot, &provider, &store, "default");
    let short = official_route(&snapshot, &provider, &store, "short");
    let workspace = official_route(&snapshot, &provider, &store, "workspace");
    let mut other_channel = official_route(&snapshot, &provider, &store, "default");
    other_channel.official_auth.as_mut().unwrap().siwc_path = Some(dir.path().join("siwc.json"));
    account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::new());
    let quota = json!({"type":"usage_limit_reached"});
    let hit = reject_with(
        &family,
        "m1",
        quota.clone(),
        &[("x-codex-active-limit", "codex-other")],
    );
    assert_eq!(hit.limit_family, "codex_other");
    assert_eq!(
        reject_with(&default, "m1", quota.clone(), &[]).limit_family,
        "default"
    );
    reject_with(
        &short,
        "m1",
        json!({"type":"rate_limited"}),
        &[("retry-after", "180")],
    );
    reject_with(
        &workspace,
        "m1",
        quota,
        &[(
            "x-codex-rate-limit-reached-type",
            "workspace_member_usage_limit_reached",
        )],
    );
    account_cooldown::switch_view(|view| {
        // Before sending, a non-default family blocks only the models it was hit on,
        // unless another active entry on the same channel links another model to that family.
        assert!(view.blocks_model(&family, "m1"));
        assert!(view.blocks_model(&family, "M1"));
        assert!(!view.blocks_model(&family, "m2"));
        assert!(view.blocks_family(&family, "codex_other"));
        assert!(!view.blocks_family(&family, "default"));
        // The default family blocks every model before sending.
        assert!(view.blocks_model(&default, "m2"));
        assert!(view.blocks_family(&default, "default"));
        assert!(!view.blocks_family(&default, "codex_other"));
        for quiet in [&short, &workspace, &other_channel] {
            assert!(!view.blocks_model(quiet, "m1"));
            assert!(!view.blocks_family(quiet, "default"));
        }
    })
    .unwrap();
    // Once a second account hits the same non-default family on m2, pre-send knows m2 shares
    // `codex_other` and blocks `family` for m2 too without affecting unrelated models or channels.
    let peer = official_route(&snapshot, &provider, &store, "peer");
    reject_with(
        &peer,
        "m2",
        json!({"type":"usage_limit_reached"}),
        &[("x-codex-active-limit", "codex-other")],
    );
    account_cooldown::switch_view(|view| {
        assert!(view.blocks_model(&family, "m2"));
        assert!(!view.blocks_model(&family, "m3"));
        assert!(!view.blocks_model(&other_channel, "m2"));
    })
    .unwrap();
}

#[tokio::test]
async fn ported_bodies_drop_source_ciphertext_and_reject_source_only_history() {
    let _mode = ModeGuard::new().await;
    let target = account_ciphertext::tests::route("ported-target", false);
    let mut body = json!({"model":"source-model","input":[
        {"type":"compaction","id":"cmp_1","encrypted_content":"native-compaction-opaque"},
        {"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]},
        {"type":"reasoning","id":"rs_prior","summary":[{"type":"summary_text","text":"visible plan"}],"encrypted_content":"secret-from-a"},
        {"type":"message","role":"assistant","content":[{"type":"output_text","text":"earlier"}]},
    ]});
    port_to_account(&mut body, &target, "target-model", None).unwrap();
    assert_eq!(body["model"], "target-model");
    assert_eq!(body["input"][0]["type"], "compaction");
    assert_eq!(
        body["input"][0]["encrypted_content"],
        "native-compaction-opaque"
    );
    assert!(!body.to_string().contains("secret-from-a"));
    assert_eq!(body["input"][2]["summary"][0]["text"], "visible plan");
    for (field, value) in [
        (
            "input",
            json!([{"type":"compaction","encrypted_content":""}]),
        ),
        ("input", json!([{"type":"item_reference","id":"msg_prior"}])),
        ("previous_response_id", json!("resp_prior")),
        (
            "input",
            json!([{"type":"additional_tools","tools":[{"type":"function","name":"f","encrypted_content":"x"}]}]),
        ),
    ] {
        let mut body = json!({"model":"source-model","input":"next"});
        body[field] = value.clone();
        assert_eq!(
            port_to_account(&mut body, &target, "target-model", None),
            Err("context_not_portable"),
            "{value}"
        );
    }
}

struct Idle {
    started: bool,
}

impl ResponsesDownstream for Idle {
    fn event_stream_started(&self) -> bool {
        self.started
    }

    async fn write_error(
        &mut self,
        _: u16,
        _: &str,
        _: String,
        _: Option<&RouteTarget>,
    ) -> Result<()> {
        Ok(())
    }

    async fn write_json(&mut self, _: u16, _: &Value) -> Result<()> {
        Ok(())
    }

    async fn start_event_stream(&mut self) -> Result<()> {
        Ok(())
    }

    async fn write_event(&mut self, _: &Value) -> Result<()> {
        Ok(())
    }

    async fn finish_event_stream(&mut self) -> Result<()> {
        Ok(())
    }

    async fn proxy_response_with_probe(
        &mut self,
        _: reqwest::Response,
        _: Option<&RouteRequestLogProbe>,
    ) -> Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn in_flight_checks_run_in_the_documented_order() {
    let _mode = ModeGuard::new().await;
    account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::new());
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let (config, provider, model) = router_config("http://127.0.0.1:9/v1".into());
    let mut snapshot = RouterSnapshot::from_config(&config);
    let route = Arc::make_mut(snapshot.routes.get_mut(&provider).unwrap());
    route.official_account = true;
    route.official_auth = Some(add_account(&store, "next"));
    let candidate = snapshot
        .target_for_route_model(&provider, &model, &model)
        .unwrap();
    let quota = RejectionHit {
        limit_family: "default".into(),
        kind: Kind::QuotaExhausted,
        until: unix_timestamp() + 60,
        triggers_failover: true,
    };
    let short = RejectionHit {
        kind: Kind::RateLimited,
        triggers_failover: false,
        ..quota.clone()
    };
    let plan = |edit: fn(&mut Plan)| {
        let mut plan = Plan {
            source: "first".into(),
            tried: vec!["first".into()],
            candidates: vec![candidate.clone()],
            portable: true,
            ..Plan::default()
        };
        edit(&mut plan);
        plan
    };
    let reason = |plan: Plan, started: bool, hit: Option<&RejectionHit>, retained: bool| {
        plan.choose(&Idle { started }, hit, retained).unwrap_err()
    };
    let quota_hit = Some(&quota);
    assert_eq!(
        reason(plan(|_| {}), true, quota_hit, true),
        "downstream_started"
    );
    assert_eq!(
        reason(plan(|_| {}), false, Some(&short), true),
        "not_account_quota"
    );
    assert_eq!(reason(plan(|_| {}), false, None, true), "not_account_quota");
    assert_eq!(
        reason(
            plan(|plan| plan.lifecycle_blocked = true),
            false,
            Some(&short),
            true
        ),
        "not_account_quota"
    );
    assert_eq!(
        reason(
            plan(|plan| {
                plan.lifecycle_blocked = true;
                plan.source_disabled = true;
            }),
            false,
            quota_hit,
            true
        ),
        "lifecycle_plugin_active"
    );
    assert_eq!(
        reason(
            plan(|plan| plan.source_disabled = true),
            false,
            quota_hit,
            true
        ),
        "source_account_disabled"
    );
    assert_eq!(
        reason(
            plan(|plan| plan.tried.extend(["x".into(), "y".into()])),
            false,
            quota_hit,
            true
        ),
        "attempt_limit_reached"
    );
    assert_eq!(
        reason(
            plan(|plan| plan.tried.push("next".into())),
            false,
            quota_hit,
            true
        ),
        "no_available_candidate"
    );
    assert_eq!(
        reason(plan(|plan| plan.portable = false), false, quota_hit, true),
        "context_not_portable"
    );
    assert_eq!(
        reason(plan(|_| {}), false, quota_hit, false),
        "body_too_large"
    );
    let selected = plan(|_| {})
        .choose(&Idle { started: false }, quota_hit, true)
        .unwrap();
    assert_eq!(selected.provider_id, provider);
    account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::from(["next".into()]));
    assert_eq!(
        reason(plan(|_| {}), false, quota_hit, true),
        "no_available_candidate"
    );
}

#[tokio::test]
async fn automatic_switch_strips_unknown_tokens_and_registers_them_to_the_source() {
    let _mode = ModeGuard::new().await;
    account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::new());
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let (config, provider, _) = router_config("http://127.0.0.1:9/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let target = official_route(&snapshot, &provider, &store, "target");
    let source = official_route(&snapshot, &provider, &store, "source");
    let stripped = |route: &RouteTarget, failover: Option<&str>| {
        let mut headers = HeaderMap::new();
        headers.insert(TURN_STATE, HeaderValue::from_static("pre-restart"));
        isolate_turn_state(route, &mut headers, failover);
        !headers.contains_key(TURN_STATE)
    };
    assert!(!stripped(&target, None));
    assert!(stripped(&target, Some("source")));
    assert!(stripped(&target, None));
    assert!(!stripped(&source, None));
}
#[tokio::test]
async fn off_and_observe_deliver_a_quota_429_once_and_bind_before_sending() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("guard-b"));
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    for (mode, session) in [
        (FailoverMode::Off, "off-session"),
        (FailoverMode::Observe, "observe-session"),
    ] {
        account_cooldown::set_mode(mode);
        let before = upstream.accounts().len();
        let body = turn(&aliases[0], json!("hello"), false);
        let (status, text) = send_turn(&endpoint, &body, Some(session), None).await;
        assert_eq!(status, 429);
        assert!(text.contains("quota from guard-a"), "{text}");
        assert_eq!(upstream.accounts()[before..], ["guard-a"]);
        // The binding is still written before sending, exactly as without this feature.
        assert_eq!(bound(&router, session).as_deref(), Some("route-a"));
        assert_eq!(
            cooldown_kinds("guard-a").is_empty(),
            mode == FailoverMode::Off
        );
    }
    router.stop().await.unwrap();
}

#[tokio::test]
async fn switch_pre_skips_a_cooling_primary_for_http_and_websocket_requests() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("guard-b"));
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Observe);
    let body = turn(&aliases[0], json!("hello"), false);
    assert_eq!(send_turn(&endpoint, &body, None, None).await.0, 429);
    account_cooldown::set_mode(FailoverMode::Switch);
    let (status, text) = send_turn(&endpoint, &body, Some("pre-http"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("resp_guard-b"), "{text}");
    assert_eq!(bound(&router, "pre-http").as_deref(), Some("route-b"));
    assert_eq!(
        router.session_usage_provider("pre-http").as_deref(),
        Some("route-b")
    );
    assert_eq!(router.session_usage_provider("other-thread"), None);
    let events = websocket_turn(&endpoint, &aliases[0]).await;
    let last = events.last().unwrap();
    assert_eq!(last["type"], "response.completed", "{events:?}");
    assert_eq!(last["response"]["id"], "resp_guard-b");
    // A served only the observed request; both switched requests went straight to B.
    assert_eq!(upstream.accounts(), ["guard-a", "guard-b", "guard-b"]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn switch_retries_a_zero_output_quota_429_on_the_next_account() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("guard-b"));
    // route-b holds the default account, so A is selected through its explicit alias.
    let (router, aliases, model) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let input = json!([
        {"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]},
        {"type":"reasoning","id":"rs_prior","summary":[{"type":"summary_text","text":"visible plan"}],"encrypted_content":"secret-from-a"},
        {"type":"message","role":"assistant","content":[{"type":"output_text","text":"earlier"}]},
        {"type":"message","role":"user","content":[{"type":"input_text","text":"next"}]}
    ]);
    for stream in [false, true] {
        account_cooldown::clear_account("guard-a");
        let session = format!("retry-{stream}");
        let before = upstream.accounts().len();
        let body = turn(&aliases[0], input.clone(), stream);
        let (status, text) = send_turn(&endpoint, &body, Some(&session), None).await;
        assert_eq!(status, 200, "{text}");
        assert!(text.contains("resp_guard-b"), "{text}");
        assert!(!text.contains("quota from guard-a"), "{text}");
        if stream {
            assert!(text.contains("hello from guard-b"), "{text}");
            assert!(text.contains("response.completed"), "{text}");
        }
        let seen = upstream.since(before);
        let accounts: Vec<_> = seen.iter().map(|seen| seen.account.as_str()).collect();
        assert_eq!(accounts, ["guard-a", "guard-b"]);
        assert!(seen[0].body.to_string().contains("secret-from-a"));
        let ported = seen[1].body.to_string();
        assert!(!ported.contains("secret-from-a"), "{ported}");
        assert!(ported.contains("visible plan"), "{ported}");
        assert_eq!(seen[1].body["model"], model);
        assert_eq!(seen[1].body["stream"], stream);
        assert_eq!(cooldown_kinds("guard-a"), [json!("quota_exhausted")]);
        assert_eq!(bound(&router, &session).as_deref(), Some("route-b"));
    }
    router.stop().await.unwrap();
}

#[tokio::test]
async fn exhausted_plus_then_depleted_team_reach_the_next_account_and_stay_cooling() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| match account {
        "plus" => error_reply(
            "x-codex-active-limit: premium\r\n",
            json!({"type":"usage_limit_reached","plan_type":"plus","resets_in_seconds":600}),
        ),
        "team" => error_reply(
            "x-codex-active-limit: premium\r\nx-codex-rate-limit-reached-type: workspace_owner_credits_depleted\r\n",
            json!({"type":"usage_limit_reached","plan_type":"team","resets_in_seconds":3600}),
        ),
        _ => success_reply(account, body),
    });
    let (router, aliases, model) =
        official_router(&store, address, &["plus", "team", "ready"], 0, None).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let endpoint = router.endpoint();
    let body = turn(&model, json!("hello"), true);
    let (status, text) = send_turn(&endpoint, &body, Some("two-limits"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("hello from ready"), "{text}");
    assert_eq!(upstream.accounts(), ["plus", "team", "ready"]);
    assert_eq!(bound(&router, "two-limits").as_deref(), Some("route-c"));
    let body = turn(&aliases[1], json!("next"), false);
    let (status, text) = send_turn(&endpoint, &body, None, None).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(upstream.accounts(), ["plus", "team", "ready", "ready"]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn non_quota_429s_reach_the_client_once_in_switch_mode() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "guard-b" {
            return success_reply(account, body);
        }
        match body["input"].as_str().unwrap_or_default() {
            "rate" => error_reply(
                "Retry-After: 180\r\n",
                json!({"type":"rate_limited","message":"rate from guard-a"}),
            ),
            "plan" => error_reply(
                "",
                json!({"type":"insufficient_quota","message":"plan from guard-a"}),
            ),
            _ => error_reply(
                "x-codex-rate-limit-reached-type: workspace_member_usage_limit_reached\r\n",
                json!({"type":"usage_limit_reached","message":"workspace from guard-a"}),
            ),
        }
    });
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    for (marker, kind) in [
        ("rate", "rate_limited"),
        ("plan", "account_unavailable"),
        ("workspace", "quota_exhausted"),
    ] {
        // Each case starts clean: the table keeps only the longest deadline per family.
        account_cooldown::clear_account("guard-a");
        let body = turn(&aliases[0], json!(marker), false);
        let (status, text) = send_turn(&endpoint, &body, None, None).await;
        assert_eq!(status, 429);
        assert!(text.contains(&format!("{marker} from guard-a")), "{text}");
        assert_eq!(cooldown_kinds("guard-a"), [json!(kind)]);
    }
    assert_eq!(upstream.accounts(), ["guard-a", "guard-a", "guard-a"]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn account_exclusions_stop_switching_out_of_and_into_an_account() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("guard-b"));
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    let body = turn(&aliases[0], json!("hello"), false);
    // The second request of each pair also covers the pre-send path while A is cooling.
    for (excluded, clear) in [
        ("guard-a", true),
        ("guard-a", false),
        ("guard-b", true),
        ("guard-b", false),
    ] {
        if clear {
            account_cooldown::clear_account("guard-a");
        }
        account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::from([excluded.into()]));
        let (status, text) = send_turn(&endpoint, &body, None, None).await;
        assert_eq!(status, 429, "{excluded}");
        assert!(text.contains("quota from guard-a"), "{text}");
    }
    assert_eq!(upstream.accounts(), ["guard-a"; 4]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn source_only_history_keeps_the_first_accounts_429_before_and_during_sending() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "guard-b" || body["input"] == "seed" {
            success_reply(account, body)
        } else {
            quota_reply(account)
        }
    });
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let seed = turn(&aliases[0], json!("seed"), false);
    assert_eq!(send_turn(&endpoint, &seed, Some("keep"), None).await.0, 200);
    assert_eq!(bound(&router, "keep").as_deref(), Some("route-a"));
    let variants = [
        turn(
            &aliases[0],
            json!([{"type":"message","role":"user","content":"hi"},{"type":"compaction","encrypted_content":""}]),
            false,
        ),
        turn(
            &aliases[0],
            json!([{"type":"item_reference","id":"msg_prior"},{"type":"message","role":"user","content":"hi"}]),
            false,
        ),
        json!({"model":aliases[0],"previous_response_id":"resp_prior","input":"next","stream":false}),
    ];
    for body in &variants {
        account_cooldown::clear_account("guard-a");
        let (status, text) = send_turn(&endpoint, body, Some("keep"), None).await;
        assert_eq!(status, 429, "{body}");
        assert!(text.contains("quota from guard-a"), "{text}");
        assert_eq!(bound(&router, "keep").as_deref(), Some("route-a"));
    }
    // With A now cooling, the pre-send skip keeps these requests on A as well.
    for body in &variants {
        let (status, text) = send_turn(&endpoint, body, Some("keep"), None).await;
        assert_eq!(status, 429, "{body}");
        assert!(text.contains("quota from guard-a"), "{text}");
        assert_eq!(bound(&router, "keep").as_deref(), Some("route-a"));
    }
    assert_eq!(upstream.accounts(), ["guard-a"; 7]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn four_quota_429s_try_three_accounts_and_cooling_accounts_get_one_request() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, _| quota_reply(account));
    let accounts = ["guard-a", "guard-b", "guard-c", "guard-d"];
    let (router, aliases, model) = official_router(&store, address, &accounts, 0, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let bare = turn(&model, json!("hello"), false);
    let (status, text) = send_turn(&endpoint, &bare, None, None).await;
    assert_eq!(status, 429);
    assert!(text.contains("quota from guard-a"), "{text}");
    assert_eq!(upstream.accounts(), ["guard-a", "guard-b", "guard-c"]);
    let last = turn(&aliases[3], json!("hello"), false);
    let (status, text) = send_turn(&endpoint, &last, None, None).await;
    assert_eq!(status, 429);
    assert!(text.contains("quota from guard-d"), "{text}");
    // Every account is cooling now: the primary is used once and its 429 is returned.
    let (status, text) = send_turn(&endpoint, &bare, None, None).await;
    assert_eq!(status, 429);
    assert!(text.contains("quota from guard-a"), "{text}");
    assert_eq!(
        upstream.accounts(),
        ["guard-a", "guard-b", "guard-c", "guard-d", "guard-a"]
    );
    router.stop().await.unwrap();
}

#[tokio::test]
async fn failover_snapshot_32_mib_is_inclusive_and_respects_the_shared_budget() {
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let (config, provider, model) = router_config("http://127.0.0.1:9/v1".into());
    let mut snapshot = RouterSnapshot::from_config(&config);
    Arc::make_mut(snapshot.routes.get_mut(&provider).unwrap()).official_auth =
        Some(add_account(&store, "snapshot-next"));
    let mut plan = Plan {
        candidates: vec![
            snapshot
                .target_for_route_model(&provider, &model, &model)
                .unwrap(),
        ],
        portable: true,
        ..Plan::default()
    };
    const LIMIT: usize = 32 * 1024 * 1024;
    let body = Bytes::from(vec![0; LIMIT + 1]);
    let permits = LIMIT / REQUEST_BODY_BUDGET_UNIT_BYTES;
    let budget = Arc::new(Semaphore::new(permits));
    assert!(plan.retain(&body, &budget).is_none());
    let retained = plan.retain(&body.slice(..LIMIT), &budget).unwrap();
    assert_eq!(budget.available_permits(), 0);
    assert!(plan.retain(&body.slice(..1), &budget).is_none());
    drop(retained);
    assert_eq!(budget.available_permits(), permits);
}

fn enable_compaction(router: &LocalRouter, accounts: &[&str]) {
    let mut snapshot = router.snapshot.write().unwrap();
    for target in Arc::make_mut(&mut snapshot).routes.values_mut() {
        Arc::make_mut(target).supports_remote_compaction = accounts.contains(&account_id(target));
    }
}

fn compact_output(account: &str) -> Value {
    json!({"type":"compaction","id":"cmp_1","encrypted_content":format!("compact-{account}")})
}

fn compact_stream(account: &str) -> String {
    let item = compact_output(account);
    sse_reply(&[
        json!({"type":"response.output_item.done","output_index":0,"item":item}),
        json!({"type":"response.completed","response":{"id":format!("resp-{account}"),
            "object":"response","status":"completed","output":[item]}}),
    ])
}

#[tokio::test]
async fn compaction_follows_the_last_official_turn_and_keeps_explicit_selection() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if is_compaction_request(body, ResponsesRequestKind::Create) {
            compact_stream(account)
        } else {
            success_reply(account, body)
        }
    });
    let accounts = ["team", "current"];
    let (router, aliases, model) = official_router(&store, address, &accounts, 0, None).await;
    enable_compaction(&router, &accounts);
    account_cooldown::set_mode(FailoverMode::Switch);
    let endpoint = router.endpoint();
    let session = Some("follow");
    let first = turn(&aliases[1], user_input("first"), false);
    assert_eq!(send_turn(&endpoint, &first, session, None).await.0, 200);
    assert_eq!(bound(&router, "follow").as_deref(), Some("route-b"));
    let input = json!([{"role":"user","content":"first"},{"type":"compaction_trigger"}]);
    for (selector, target) in [(&model, "current"), (&aliases[0], "team")] {
        let body = turn(selector, input.clone(), true);
        let (status, text) = send_turn(&endpoint, &body, session, None).await;
        assert_eq!(status, 200, "{text}");
        assert_eq!(upstream.last().account, target);
        assert!(text.contains(&format!("compact-{target}")), "{text}");
    }
    router.stop().await.unwrap();
}

#[tokio::test]
async fn compaction_failover_v2_retries_team_429_and_binds_the_validated_winner() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, _| match account {
        "team" => error_reply(
            "x-codex-rate-limit-reached-type: workspace_owner_credits_depleted\r\n",
            json!({"type":"usage_limit_reached","plan_type":"team","resets_in_seconds":3600}),
        ),
        _ => compact_stream(account),
    });
    let (router, _, model) =
        official_router(&store, address, &["team", "no-compact", "ready"], 0, None).await;
    enable_compaction(&router, &["team", "ready"]);
    account_cooldown::set_mode(FailoverMode::Switch);
    let endpoint = router.endpoint();
    let input = json!([
        {"role":"user","content":"hello"},
        {"type":"reasoning","summary":[{"type":"summary_text","text":"visible"}],
         "encrypted_content":"private-to-team"},
        {"type":"compaction_trigger"}
    ]);
    let body = turn(&model, input, true);
    let (status, text) = send_turn(&endpoint, &body, Some("compact-retry"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("compact-ready"), "{text}");
    assert_eq!(upstream.accounts(), ["team", "ready"]);
    let last = upstream.last();
    assert_eq!(last.path, "/v1/responses");
    assert!(!last.body.to_string().contains("private-to-team"));
    assert!(last.body.to_string().contains("visible"));
    assert!(is_compaction_request(
        &last.body,
        ResponsesRequestKind::Create
    ));
    assert_eq!(bound(&router, "compact-retry").as_deref(), Some("route-c"));
    let window = json!({"input":[compact_output("ready"),{"role":"user","content":"again"}]});
    let winner = official_route_of(&router, "ready");
    let source = official_route_of(&router, "team");
    {
        let cache = router.portable_history_cache.upgrade().unwrap();
        let mut cache = cache.lock().unwrap();
        let restored = cache.restore("thread-id:compact-retry", &winner, &model, &window);
        assert!(restored.is_some(), "missing winner checkpoint");
        assert!(
            cache
                .restore("thread-id:compact-retry", &source, &model, &window)
                .is_none()
        );
    }
    let (status, text) = send_turn(&endpoint, &body, Some("fresh-compact"), None).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(upstream.accounts(), ["team", "ready", "ready"]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn compaction_failover_ws_expands_a_delta_and_continues_on_the_winner() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if !is_compaction_request(body, ResponsesRequestKind::Create) {
            return success_reply(account, body);
        }
        if account == "first" {
            quota_reply(account)
        } else {
            compact_stream(account)
        }
    });
    let accounts = ["first", "second"];
    let (router, _, model) = official_router(&store, address, &accounts, 0, None).await;
    enable_compaction(&router, &accounts);
    account_cooldown::set_mode(FailoverMode::Switch);
    let mut socket = connect_router_websocket_with_headers(
        &router.endpoint(),
        &[("thread-id", "compact-ws"), ("session-id", "compact-ws")],
    )
    .await;
    let first = ws_turn(
        &mut socket,
        create(&model, None, user_input("initial task")),
    )
    .await;
    assert_eq!(response_id(&first), "resp_first");
    let trigger = json!([{"type":"compaction_trigger"}]);
    let done = ws_turn(&mut socket, create(&model, Some("resp_first"), trigger)).await;
    assert_eq!(response_id(&done), "resp-second", "{done}");
    let retry = upstream.last().body;
    assert!(retry.get("previous_response_id").is_none());
    assert!(retry.to_string().contains("initial task"));
    assert_eq!(
        router.session_usage_provider("compact-ws").as_deref(),
        Some("route-b")
    );
    let next = ws_turn(
        &mut socket,
        create(&model, Some("resp-second"), user_input("continue")),
    )
    .await;
    assert_eq!(response_id(&next), "resp_second", "{next}");
    assert!(upstream.last().body.to_string().contains("compact-second"));
    assert_eq!(upstream.accounts(), ["first", "first", "second", "second"]);
    socket.close(None).await.unwrap();
    router.stop().await.unwrap();
}

#[tokio::test]
async fn compaction_failover_rejects_unsafe_history_and_does_not_commit_invalid_output() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if !is_compaction_request(body, ResponsesRequestKind::Create) {
            return success_reply(account, body);
        }
        if account == "source" {
            quota_reply(account)
        } else {
            raw_reply(
                "200 OK",
                "application/json",
                "",
                r#"{"id":"invalid","output":[]}"#,
            )
        }
    });
    let accounts = ["source", "broken"];
    let (router, _, model) = official_router(&store, address, &accounts, 0, None).await;
    enable_compaction(&router, &accounts);
    account_cooldown::set_mode(FailoverMode::Switch);
    let session = Some("reject-compact");
    let endpoint = router.endpoint();
    let first = turn(&model, user_input("hi"), false);
    assert_eq!(send_turn(&endpoint, &first, session, None).await.0, 200);
    for item in [
        json!({"type":"item_reference","id":"ref_a"}),
        json!({"type":"compaction","encrypted_content":""}),
    ] {
        account_cooldown::clear_account("source");
        let unsafe_body = turn(&model, json!([item,{"type":"compaction_trigger"}]), true);
        let start = upstream.accounts().len();
        let (status, _) = send_turn(&endpoint, &unsafe_body, session, None).await;
        assert_eq!(status, 429);
        assert_eq!(upstream.accounts()[start..], ["source"]);
    }
    account_cooldown::clear_account("source");
    let safe = turn(
        &model,
        json!([{"role":"user","content":"hi"},{"type":"compaction_trigger"}]),
        true,
    );
    let _ = send_turn(&endpoint, &safe, session, None).await;
    assert_eq!(upstream.last().account, "broken");
    assert_eq!(bound(&router, "reject-compact").as_deref(), Some("route-a"));
    router.stop().await.unwrap();
}

#[tokio::test]
async fn compaction_failover_legacy_keeps_the_compact_endpoint() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, _| {
        match account {
        "full" => quota_reply(account),
        _ => raw_reply("200 OK", "application/json", "",
            &json!({"id":"cmp_1","object":"response.compaction","output":[compact_output(account)]}).to_string()),
    }
    });
    let accounts = ["full", "available"];
    let (router, _, model) = official_router(&store, address, &accounts, 0, None).await;
    enable_compaction(&router, &accounts);
    account_cooldown::set_mode(FailoverMode::Switch);
    let endpoint = router.endpoint();
    let response = test_http_client()
        .post(format!("{}/responses/compact", endpoint.base_url))
        .bearer_auth(&endpoint.token)
        .header("session-id", "legacy-compact")
        .json(&json!({"model":model, "input":user_input("hello")}))
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let text = response.text().await.unwrap();
    assert_eq!(status, 200, "{text}");
    assert_eq!(upstream.accounts(), ["full", "available"]);
    assert!(
        upstream
            .since(0)
            .iter()
            .all(|request| request.path == "/v1/responses/compact")
    );
    assert_eq!(bound(&router, "legacy-compact").as_deref(), Some("route-b"));
    router.stop().await.unwrap();
}

#[tokio::test]
async fn failover_snapshot_32_mib_allows_a_full_nine_mib_retry() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("ready"));
    let (router, _, model) = official_router(&store, address, &["full", "ready"], 0, None).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let bytes = 9 * 1024 * 1024;
    let body = turn(&model, Value::String("a".repeat(bytes)), false);
    let (status, text) = send_turn(&router.endpoint(), &body, None, None).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(upstream.accounts(), ["full", "ready"]);
    assert_eq!(upstream.last().body["input"].as_str().unwrap().len(), bytes);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn failover_snapshot_32_mib_retries_a_large_websocket_turn_without_truncation() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, _| vec![ws_quota(account)],
        |account, _, turn| sse_success(account, turn),
    );
    let (router, _, model) =
        official_router_with(&store, address, &["full", "ready"], 0, None, true).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let input = user_input(&"a".repeat(9 * 1024 * 1024));
    let body = create(&model, None, input);
    let (events, seen) = fresh_ws_turn(&router.endpoint(), &upstream, body).await;
    assert_eq!(seen, ["ws:full", "http:ready"]);
    assert_eq!(events.last().unwrap()["type"], "response.completed");
    let sent = upstream.since(1);
    assert_eq!(
        sent[0].body["input"][0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .len(),
        9 * 1024 * 1024
    );
    router.stop().await.unwrap();
}

#[tokio::test]
async fn oversized_bodies_skip_the_same_turn_retry_but_still_pre_skip() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("guard-b"));
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let large = "x".repeat(MAX_FAILOVER_SNAPSHOT_BYTES + 1024 * 1024);
    let body = turn(&aliases[0], json!(large), false);
    let (status, text) = send_turn(&endpoint, &body, None, None).await;
    assert_eq!(status, 429);
    assert!(text.contains("quota from guard-a"), "{text}");
    assert_eq!(upstream.accounts(), ["guard-a"]);
    let (status, text) = send_turn(&endpoint, &body, None, None).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(upstream.accounts(), ["guard-a", "guard-b"]);
    assert_eq!(
        upstream.last().body["input"].as_str().map(str::len),
        Some(large.len())
    );
    router.stop().await.unwrap();
}

#[tokio::test]
async fn failures_after_downstream_output_are_not_retried() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "guard-b" {
            return success_reply(account, body);
        }
        sse_reply(&[
            json!({"type":"response.created","response":{"id":"resp_cut","object":"response","status":"in_progress","output":[]}}),
            json!({"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"partial from guard-a"}),
            json!({"type":"response.failed","response":{"id":"resp_cut","object":"response","status":"failed","output":[],"error":{"code":"usage_limit_reached","message":"quota after output"}}}),
        ])
    });
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let body = turn(&aliases[0], json!("hello"), true);
    let (status, text) = send_turn(&endpoint, &body, None, None).await;
    assert_eq!(status, 200);
    assert!(text.contains("partial from guard-a"), "{text}");
    assert!(text.contains("response.failed"), "{text}");
    assert_eq!(upstream.accounts(), ["guard-a"]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn automatic_switches_strip_unregistered_turn_state_for_the_rest_of_the_turn() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "guard-a" && body["input"] == "quota" {
            quota_reply(account)
        } else {
            success_reply(account, body)
        }
    });
    let (router, aliases, _) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    let ask = |alias: usize, input: &str| turn(&aliases[alias], json!(input), false);
    account_cooldown::set_mode(FailoverMode::Observe);
    assert_eq!(
        send_turn(&endpoint, &ask(0, "quota"), None, None).await.0,
        429
    );
    account_cooldown::set_mode(FailoverMode::Switch);
    // The pre-send switch drops the unregistered token and assigns it to A.
    for (alias, token, forwarded) in [
        (0, "pre-restart", None),
        (1, "pre-restart", None),
        (1, "fresh", Some("fresh")),
    ] {
        let (status, _) = send_turn(&endpoint, &ask(alias, "hello"), None, Some(token)).await;
        assert_eq!(status, 200);
        let seen = upstream.last();
        assert_eq!(seen.account, "guard-b");
        assert_eq!(seen.turn_state.as_deref(), forwarded, "{token}");
    }
    account_cooldown::clear_account("guard-a");
    let (status, _) = send_turn(&endpoint, &ask(0, "hello"), None, Some("pre-restart")).await;
    assert_eq!(status, 200);
    assert_eq!(upstream.last().account, "guard-a");
    assert_eq!(upstream.last().turn_state.as_deref(), Some("pre-restart"));
    // The same-turn switch forwards the unknown token to A only.
    account_cooldown::clear_account("guard-a");
    let before = upstream.accounts().len();
    let (status, _) = send_turn(&endpoint, &ask(0, "quota"), None, Some("in-flight")).await;
    assert_eq!(status, 200);
    let seen = upstream.since(before);
    assert_eq!(seen[0].account, "guard-a");
    assert_eq!(seen[0].turn_state.as_deref(), Some("in-flight"));
    assert_eq!(seen[1].account, "guard-b");
    assert_eq!(seen[1].turn_state, None);
    let (status, _) = send_turn(&endpoint, &ask(1, "hello"), None, Some("in-flight")).await;
    assert_eq!(status, 200);
    assert_eq!(upstream.last().turn_state, None);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn failover_and_skip_reasons_are_marked_in_the_request_log() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "guard-b" {
            success_reply(account, body)
        } else if body["input"] == "rate" {
            error_reply(
                "Retry-After: 30\r\n",
                json!({"type":"rate_limited","message":"rate from guard-a"}),
            )
        } else {
            quota_reply(account)
        }
    });
    let accounts = ["guard-a", "guard-b"];
    let (router, aliases, _) =
        official_router(&store, address, &accounts, 1, Some(logs.path())).await;
    let endpoint = router.endpoint();
    let incomplete_compaction = json!([{"type":"message","role":"user","content":"hi"},{"type":"compaction","encrypted_content":""}]);
    for (input, excluded, clear, status) in [
        (json!("rate"), None, false, 429),
        (incomplete_compaction, None, false, 429),
        (json!("quota"), Some("guard-a"), false, 429),
        (json!("quota"), Some("guard-b"), true, 429),
        (json!("quota"), None, true, 200),
    ] {
        if clear {
            account_cooldown::clear_account("guard-a");
        }
        let excluded = excluded.into_iter().map(str::to_owned).collect();
        account_cooldown::set_settings(FailoverMode::Switch, excluded);
        let body = turn(&aliases[0], input, false);
        let (code, text) = send_turn(&endpoint, &body, None, None).await;
        assert_eq!(code, status, "{text}");
    }
    assert_eq!(
        upstream.accounts(),
        [
            "guard-a", "guard-a", "guard-a", "guard-a", "guard-a", "guard-b"
        ]
    );
    router.stop().await.unwrap();
    let items = crate::route_request_log::query_route_request_logs(
        logs.path(),
        crate::config::RouteRequestLogBackend::Sqlite,
        crate::route_request_log::RouteRequestLogQuery::default(),
    )
    .unwrap()
    .items;
    let mut reasons: Vec<_> = items
        .iter()
        .map(|item| item.fallback_reason.clone().unwrap_or_default())
        .collect();
    reasons.sort();
    assert_eq!(
        reasons,
        [
            "official_account_failover",
            "official_account_failover_skip_context_not_portable",
            "official_account_failover_skip_no_available_candidate",
            "official_account_failover_skip_not_account_quota",
            "official_account_failover_skip_source_account_disabled",
        ]
    );
    let switched = items
        .iter()
        .find(|item| item.fallback_reason.as_deref() == Some("official_account_failover"))
        .unwrap();
    assert_eq!(switched.official_account_id.as_deref(), Some("guard-b"));
    assert_eq!(switched.status, "succeeded");
    let attempts: Vec<_> = switched
        .upstream_attempts
        .iter()
        .map(|attempt| (attempt.status_code, attempt.outcome))
        .collect();
    assert_eq!(
        attempts,
        [
            (Some(429), AttemptOutcome::Rejected),
            (Some(200), AttemptOutcome::Succeeded)
        ]
    );
}

fn official_route_of(router: &LocalRouter, account: &str) -> Arc<RouteTarget> {
    router
        .snapshot
        .read()
        .unwrap()
        .routes
        .values()
        .find(|route| account_id(route) == account)
        .cloned()
        .unwrap()
}

fn cooldown_entries(account: &str) -> Vec<Value> {
    account_cooldown::query()["cooldowns"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|hit| hit["accountId"] == account)
        .cloned()
        .collect()
}

fn logged_items(root: &std::path::Path) -> Vec<crate::route_request_log::RouteRequestLogQueryItem> {
    crate::route_request_log::query_route_request_logs(
        root,
        crate::config::RouteRequestLogBackend::Sqlite,
        crate::route_request_log::RouteRequestLogQuery::default(),
    )
    .unwrap()
    .items
}

#[test]
fn failover_marks_end_with_the_next_binding_write_and_stay_bounded() {
    let mut bindings = RouteBindings::default();
    let keys = ["thread-id:marked".to_owned()];
    bindings.remember(&keys, "route-b", true);
    let marked = bindings.routes[&keys[0]].clone();
    bindings
        .failover
        .remember(vec![marked.generation], &bindings.routes);
    assert!(committed_by_failover(&bindings, Some(&marked)));
    assert!(!committed_by_failover(&bindings, None));
    // Any later write of the key, even for the same account, is an ordinary binding.
    bindings.remember(&keys, "route-b", true);
    let rewritten = bindings.routes[&keys[0]].clone();
    assert!(!committed_by_failover(&bindings, Some(&rewritten)));
    let stale = (0..=MAX_ROUTE_BINDINGS as u64)
        .map(|generation| generation + 1_000_000)
        .collect();
    bindings.failover.remember(stale, &bindings.routes);
    assert!(bindings.failover.0.is_empty());
}

#[tokio::test]
async fn a_longer_record_of_another_kind_keeps_pre_skipping_until_the_quota_is_released() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("guard-b"));
    let (router, aliases, model) =
        official_router(&store, address, &["guard-a", "guard-b"], 1, None).await;
    let endpoint = router.endpoint();
    let route_a = official_route_of(&router, "guard-a");
    let body = turn(&aliases[0], json!("hello"), false);
    let mut shape = [
        "accountId",
        "channel",
        "hits",
        "kind",
        "limitFamily",
        "models",
        "reachedType",
        "requestId",
        "setAt",
        "source",
        "until",
        "upstreamCode",
        "upstreamType",
    ];
    shape.sort_unstable();
    let workspace = [(
        "x-codex-rate-limit-reached-type",
        "workspace_member_usage_limit_reached",
    )];
    account_cooldown::set_mode(FailoverMode::Switch);
    for (longer, headers, kind) in [
        (
            json!({"type":"insufficient_quota"}),
            &[][..],
            "account_unavailable",
        ),
        (
            json!({"type":"usage_limit_reached","resets_in_seconds":1800}),
            &workspace[..],
            "quota_exhausted",
        ),
    ] {
        account_cooldown::clear_account("guard-a");
        let now = unix_timestamp();
        assert!(!reject_with(&route_a, &model, longer, headers).triggers_failover);
        // The account's own quota resets sooner, so the visible record stays the longer one.
        let own = json!({"type":"usage_limit_reached","resets_in_seconds":600});
        assert!(reject_with(&route_a, &model, own, &[]).triggers_failover);
        let visible = cooldown_entries("guard-a");
        assert_eq!(visible.len(), 1, "{visible:?}");
        let mut keys: Vec<_> = visible[0]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, shape);
        assert_eq!(visible[0]["kind"], kind);
        assert_eq!(visible[0]["hits"], 2);
        assert!(visible[0]["until"].as_u64().unwrap() >= now + 1800);
        let before = upstream.accounts().len();
        let (status, text) = send_turn(&endpoint, &body, None, None).await;
        assert_eq!(status, 200, "{text}");
        assert_eq!(upstream.accounts()[before..], ["guard-b"], "{kind}");
        if kind == "account_unavailable" {
            // A newer usage snapshot ends the quota and keeps the unrelated record.
            account_cooldown::reconcile_usage(
                "guard-a",
                &json!({"status":"ok","fetchedAt":unix_timestamp() + 1,"primary":{"usedPercent":10}}),
            );
            let kept = cooldown_entries("guard-a");
            assert_eq!(kept.len(), 1, "{kept:?}");
            assert_eq!(kept[0]["kind"], kind);
        } else {
            account_cooldown::clear_account("guard-a");
        }
        // A is used again, and its 429 still moves the turn to B.
        let before = upstream.accounts().len();
        let (status, text) = send_turn(&endpoint, &body, None, None).await;
        assert_eq!(status, 200, "{text}");
        assert_eq!(
            upstream.accounts()[before..],
            ["guard-a", "guard-b"],
            "{kind}"
        );
    }
    router.stop().await.unwrap();
}

fn siwc_auth(dir: &std::path::Path, account: &str) -> OfficialRouteAuth {
    let path = dir.join(format!("{account}-siwc.json"));
    let credential = crate::official_accounts::SiwcFileCredential {
        client_id: "oaiapp-test".into(),
        access_token: format!("siwc-token-{account}"),
        refresh_token: String::new(),
        expires_at: u64::MAX,
        earliest_refresh_at: None,
        saved_at: 1,
        proxy_url: None,
        invalid_reason: None,
    };
    fs::write(&path, serde_json::to_vec(&credential).unwrap()).unwrap();
    OfficialRouteAuth {
        account_id: account.into(),
        email: None,
        path: path.clone(),
        record_path: path.clone(),
        siwc_path: Some(path),
        accepts_incoming_authorization: false,
    }
}

fn candidate_rejections(account: &str) -> Vec<u16> {
    CANDIDATE_REJECTIONS
        .lock()
        .unwrap()
        .iter()
        .filter(|(seen, _)| seen == account)
        .map(|(_, status)| *status)
        .collect()
}

#[tokio::test]
async fn candidate_errors_deliver_the_first_quota_429_and_still_mark_siwc_rejections() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account.ends_with("-a") {
            return quota_reply(account);
        }
        let (status, kind) = if body["input"] == "server" {
            ("500 Internal Server Error", "server")
        } else {
            ("401 Unauthorized", "auth")
        };
        let error = json!({"error":{"message":format!("{kind} error from {account}")}});
        raw_reply(status, "application/json", "", &error.to_string())
    });
    let (router, aliases, _) =
        official_router(&store, address, &["m2-a", "m2-b"], 1, Some(logs.path())).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    for marker in ["server", "auth"] {
        // A has no cooldown, so its 429 moves the turn to B within the request.
        account_cooldown::clear_account("m2-a");
        let before = upstream.accounts().len();
        let body = turn(&aliases[0], json!(marker), false);
        let (status, text) = send_turn(&endpoint, &body, None, None).await;
        assert_eq!(status, 429, "{marker}: {text}");
        assert!(text.contains("quota from m2-a"), "{text}");
        assert!(!text.contains("from m2-b"), "{text}");
        assert_eq!(upstream.accounts()[before..], ["m2-a", "m2-b"]);
    }
    assert_eq!(candidate_rejections("m2-b"), [500, 401]);
    router.stop().await.unwrap();
    let items = logged_items(logs.path());
    assert_eq!(items.len(), 2);
    for item in &items {
        assert_eq!(
            item.fallback_reason.as_deref(),
            Some("official_account_failover_skip_candidate_unavailable")
        );
        assert_eq!(item.official_account_id.as_deref(), Some("m2-a"));
    }

    // A SIWC candidate's 401 still marks its direct credential while A's 429 is delivered.
    let (router, aliases, _) =
        official_router(&store, address, &["m2-siwc-a", "m2-siwc-b"], 1, None).await;
    {
        let mut guard = router.snapshot.write().unwrap();
        for route in Arc::make_mut(&mut guard).routes.values_mut() {
            let route = Arc::make_mut(route);
            let account = account_id(route).to_owned();
            route.official_auth = Some(siwc_auth(dir.path(), &account));
            assert!(route.uses_siwc());
        }
    }
    let before = upstream.accounts().len();
    let body = turn(&aliases[0], json!("auth"), false);
    let (status, text) = send_turn(&router.endpoint(), &body, None, None).await;
    assert_eq!(status, 429, "{text}");
    assert!(text.contains("quota from m2-siwc-a"), "{text}");
    assert_eq!(upstream.accounts()[before..], ["m2-siwc-a", "m2-siwc-b"]);
    assert_eq!(candidate_rejections("m2-siwc-b"), [401]);
    router.stop().await.unwrap();
}

#[derive(Default)]
struct Recorded {
    probe: Option<RouteRequestLogProbe>,
    status: Option<u16>,
}

impl ResponsesDownstream for Recorded {
    fn request_log_probe(&self) -> Option<&RouteRequestLogProbe> {
        self.probe.as_ref()
    }

    async fn write_error(
        &mut self,
        status: u16,
        _: &str,
        _: String,
        _: Option<&RouteTarget>,
    ) -> Result<()> {
        self.status = Some(status);
        Ok(())
    }

    async fn write_json(&mut self, status: u16, _: &Value) -> Result<()> {
        self.status = Some(status);
        Ok(())
    }

    async fn start_event_stream(&mut self) -> Result<()> {
        Ok(())
    }

    async fn write_event(&mut self, _: &Value) -> Result<()> {
        Ok(())
    }

    async fn finish_event_stream(&mut self) -> Result<()> {
        Ok(())
    }

    async fn proxy_response_with_probe(
        &mut self,
        response: reqwest::Response,
        _: Option<&RouteRequestLogProbe>,
    ) -> Result<()> {
        self.status = Some(response.status().as_u16());
        response.bytes().await?;
        Ok(())
    }
}

/// Sends one turn on the calling task, where a task-local test plugin is visible.
async fn direct_turn(
    server: &RouterServer,
    log: &RouteRequestLogController,
    model: &str,
    request_id: &str,
) -> Option<u16> {
    let probe = log
        .begin(|producer| {
            producer.begin(RouteRequestLogStart {
                request_id,
                started_at: std::time::Instant::now(),
                request_protocol: RequestProtocol::Http,
                request_kind: "responses",
                requested_model: model,
                reasoning_effort: None,
                thinking_budget_tokens: None,
                codex_session_id: None,
                codex_session_is_parent: false,
            })
        })
        .unwrap();
    let mut downstream = Recorded {
        probe: Some(probe.clone()),
        status: None,
    };
    let body = json!({"model":model,"input":"hello","stream":false});
    let encoded = serde_json::to_vec(&body).unwrap();
    let request = HttpRequest {
        method: "POST".into(),
        path: "/v1/responses".into(),
        headers: Vec::new(),
        body: Vec::new(),
        _body_budget_permit: None,
    };
    server
        .proxy_parsed_responses_inner(
            request,
            body,
            Some(encoded),
            ResponsesRequestKind::Create,
            &mut downstream,
        )
        .await
        .unwrap();
    if downstream.status == Some(200) {
        probe.finish_success();
    } else {
        probe.finish_failed();
    }
    downstream.status
}

#[tokio::test]
async fn lifecycle_plugins_keep_failover_inert_and_record_why() {
    use crate::codey_plugins::lifecycle::{TestPlugin, with_test_plugins};
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, quota_except("plugin-b"));
    // The router supplies the official snapshot and the request log; turns run on this task
    // because the test plugin snapshot is task-local.
    let (router, aliases, _) = official_router(
        &store,
        address,
        &["plugin-a", "plugin-b"],
        1,
        Some(logs.path()),
    )
    .await;
    let (config, _, _) = router_config(format!("http://{address}/v1"));
    let server = crate::local_router::lifecycle_tests::test_server(&config);
    *server.snapshot.write().unwrap() = Arc::clone(&router.snapshot.read().unwrap());
    let plugin = || {
        vec![TestPlugin::new("failover-test", |_, _| {
            Ok(json!({"action":"continue"}))
        })]
    };
    let log = router.request_log.as_ref();
    let a = aliases[0].as_str();
    account_cooldown::set_mode(FailoverMode::Switch);
    // A has no cooldown yet: its quota 429 is delivered as it is.
    let status =
        with_test_plugins(plugin(), direct_turn(&server, log, a, "plugin-in-flight")).await;
    assert_eq!(status, Some(429));
    // A cools down now, and the request still goes to A.
    let status = with_test_plugins(plugin(), direct_turn(&server, log, a, "plugin-pre-send")).await;
    assert_eq!(status, Some(429));
    for (mode, request_id) in [
        (FailoverMode::Off, "plugin-off"),
        (FailoverMode::Observe, "plugin-observe"),
    ] {
        account_cooldown::set_mode(mode);
        let status = with_test_plugins(plugin(), direct_turn(&server, log, a, request_id)).await;
        assert_eq!(status, Some(429));
    }
    // Without the plugin, the same cooling primary is skipped.
    account_cooldown::set_mode(FailoverMode::Switch);
    assert_eq!(direct_turn(&server, log, a, "no-plugin").await, Some(200));
    assert_eq!(
        upstream.accounts(),
        ["plugin-a", "plugin-a", "plugin-a", "plugin-a", "plugin-b"]
    );
    router.stop().await.unwrap();
    let items = logged_items(logs.path());
    let reason = |request_id: &str| {
        items
            .iter()
            .find(|item| item.request_id == request_id)
            .unwrap_or_else(|| panic!("missing {request_id}"))
            .fallback_reason
            .clone()
    };
    let skipped = Some("official_account_failover_skip_lifecycle_plugin_active".to_owned());
    assert_eq!(reason("plugin-in-flight"), skipped);
    assert_eq!(reason("plugin-pre-send"), skipped);
    assert_eq!(reason("plugin-off"), None);
    assert_eq!(reason("plugin-observe"), None);
    assert_eq!(
        reason("no-plugin").as_deref(),
        Some("official_account_failover")
    );
}

fn ciphertext(account: &str) -> String {
    format!("secret-from-{account}")
}

#[derive(Clone, Debug)]
struct WsSeen {
    account: String,
    connection: usize,
    body: Value,
}

/// Upstream WebSocket shared by every official route. Each turn completes with a reasoning
/// item whose summary and ciphertext name the account that produced it.
struct WsUpstream {
    seen: Arc<std::sync::Mutex<Vec<WsSeen>>>,
    task: tokio::task::JoinHandle<()>,
}

impl WsUpstream {
    fn serve(listener: TcpListener) -> Self {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        let task = tokio::spawn(async move {
            let mut connections = 0;
            while let Ok((stream, _)) = listener.accept().await {
                connections += 1;
                tokio::spawn(Self::connection(stream, connections, Arc::clone(&log)));
            }
        });
        Self { seen, task }
    }

    #[allow(clippy::result_large_err)] // The tungstenite server handshake callback fixes the error type.
    async fn connection(
        stream: tokio::net::TcpStream,
        connection: usize,
        log: Arc<std::sync::Mutex<Vec<WsSeen>>>,
    ) {
        let mut account = String::new();
        let accepted =
            tokio_tungstenite::accept_hdr_async(stream, |request: &WebSocketRequest, response| {
                account = request
                    .headers()
                    .get(CHATGPT_ACCOUNT_ID_HEADER)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned();
                Ok(response)
            })
            .await;
        let Ok(mut socket) = accepted else {
            return;
        };
        while let Some(Ok(message)) = socket.next().await {
            let WebSocketMessage::Text(text) = message else {
                continue;
            };
            let body = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
            let turn = {
                let mut seen = log.lock().unwrap();
                seen.push(WsSeen {
                    account: account.clone(),
                    connection,
                    body,
                });
                seen.iter().filter(|seen| seen.account == account).count()
            };
            let event = json!({"type":"response.completed","response":{
            "id":format!("resp-{account}-{turn}"),"status":"completed","output":[
                {"type":"reasoning","id":format!("rs_{account}_{turn}"),
                    "summary":[{"type":"summary_text","text":format!("plan from {account}")}],
                    "encrypted_content":ciphertext(&account)},
                {"type":"message","role":"assistant",
                    "content":[{"type":"output_text","text":format!("answer from {account}")}]}
            ]}});
            if socket
                .send(WebSocketMessage::Text(event.to_string().into()))
                .await
                .is_err()
            {
                return;
            }
        }
    }

    fn since(&self, start: usize) -> Vec<WsSeen> {
        self.seen.lock().unwrap()[start..].to_vec()
    }
}

impl Drop for WsUpstream {
    fn drop(&mut self) {
        self.task.abort();
    }
}

type ClientSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

/// Two official accounts on routes with the official Codex address, so account changes take
/// the official replay path. Turns travel over the loopback upstream WebSocket; an HTTP
/// fallback would reach a closed local port, never the real service.
async fn official_websocket_router(
    store: &OfficialAccountStore,
    address: std::net::SocketAddr,
) -> (LocalRouter, String, String, String, Arc<RouteTarget>) {
    let (router, a, b, model) = managed_router(store, address, true).await;
    {
        let mut guard = router.snapshot.write().unwrap();
        for route in Arc::make_mut(&mut guard).routes.values_mut() {
            let route = Arc::make_mut(route);
            route.upstream_url = Ok("https://chatgpt.com/backend-api/codex/responses".into());
            route.upstream_proxy = Some("http://127.0.0.1:9".into());
            assert!(route.is_official_responses_endpoint());
        }
    }
    let route_a = official_route_of(&router, "guard-a");
    (router, a, b, model, route_a)
}

async fn ws_turn(socket: &mut ClientSocket, body: Value) -> Value {
    socket
        .send(WebSocketMessage::Text(body.to_string().into()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let WebSocketMessage::Text(text) = socket.next().await.unwrap().unwrap() else {
                continue;
            };
            let event = serde_json::from_str::<Value>(&text).unwrap();
            if matches!(
                event["type"].as_str(),
                Some("response.completed" | "response.failed" | "error")
            ) {
                return event;
            }
        }
    })
    .await
    .unwrap()
}

fn user_input(text: &str) -> Value {
    json!([{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}])
}

fn create(model: &str, previous: Option<&str>, input: Value) -> Value {
    let mut body = json!({"type":"response.create","model":model,"input":input});
    if let Some(previous) = previous {
        body["previous_response_id"] = json!(previous);
    }
    body
}

fn response_id(event: &Value) -> String {
    event["response"]["id"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn exhaust_quota(route: &RouteTarget, model: &str) {
    let hit = reject_with(route, model, json!({"type":"usage_limit_reached"}), &[]);
    assert!(hit.triggers_failover);
}

#[tokio::test]
async fn websocket_failover_keeps_target_continuations_and_ports_the_first_request_back() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = WsUpstream::serve(listener);
    let (router, a, _, model, route_a) = official_websocket_router(&store, address).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let mut socket =
        connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", "ws-failover")])
            .await;
    let first = ws_turn(&mut socket, create(&a, None, user_input("first"))).await;
    assert_eq!(response_id(&first), "resp-guard-a-1", "{first}");
    exhaust_quota(&route_a, &model);
    // The first switch expands the socket's own history for B.
    let switched = ws_turn(
        &mut socket,
        create(&a, Some("resp-guard-a-1"), user_input("second")),
    )
    .await;
    assert_eq!(response_id(&switched), "resp-guard-b-1", "{switched}");
    // While A cools down, the thread continues on B's own upstream connection.
    let continued = ws_turn(
        &mut socket,
        create(&a, Some("resp-guard-b-1"), user_input("third")),
    )
    .await;
    assert_eq!(response_id(&continued), "resp-guard-b-2", "{continued}");
    // A is released: the first request back is ported like the switch itself.
    account_cooldown::clear_account("guard-a");
    let returned = ws_turn(
        &mut socket,
        create(&a, Some("resp-guard-b-2"), user_input("fourth")),
    )
    .await;
    assert_eq!(response_id(&returned), "resp-guard-a-2", "{returned}");
    // The binding written for A is an ordinary one, so the thread simply continues on A.
    let resumed = ws_turn(
        &mut socket,
        create(&a, Some("resp-guard-a-2"), user_input("fifth")),
    )
    .await;
    assert_eq!(response_id(&resumed), "resp-guard-a-3", "{resumed}");
    socket.close(None).await.unwrap();
    let seen = upstream.since(0);
    let accounts: Vec<_> = seen.iter().map(|seen| seen.account.as_str()).collect();
    assert_eq!(
        accounts,
        ["guard-a", "guard-b", "guard-b", "guard-a", "guard-a"]
    );
    let text: Vec<_> = seen.iter().map(|seen| seen.body.to_string()).collect();
    let previous = |index: usize| {
        seen[index]
            .body
            .get("previous_response_id")
            .and_then(Value::as_str)
    };
    // B receives the full history with A's reasoning reduced to its summary.
    assert_eq!(previous(1), None);
    assert!(text[1].contains("first") && text[1].contains("plan from guard-a"));
    assert!(!text[1].contains(&ciphertext("guard-a")), "{}", text[1]);
    // The next turn reuses B's connection and carries only the new input.
    assert_eq!(seen[2].connection, seen[1].connection);
    assert_eq!(previous(2), Some("resp-guard-b-1"));
    assert!(!text[2].contains("first") && !text[2].contains("plan from"));
    // Back on A, a new connection gets B's reasoning only as summaries.
    assert_ne!(seen[3].connection, seen[0].connection);
    assert_ne!(seen[3].connection, seen[1].connection);
    assert_eq!(previous(3), None);
    assert!(text[3].contains("plan from guard-b") && text[3].contains("fourth"));
    assert!(!text[3].contains(&ciphertext("guard-b")), "{}", text[3]);
    assert_eq!(seen[4].connection, seen[3].connection);
    assert_eq!(previous(4), Some("resp-guard-a-2"));
    router.stop().await.unwrap();
}

#[tokio::test]
async fn leaving_an_automatic_switch_drops_its_ciphertext_after_mode_changes_and_warmups() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = WsUpstream::serve(listener);
    let (router, a, _, model, route_a) = official_websocket_router(&store, address).await;
    let endpoint = router.endpoint();
    for variant in ["observe", "off", "warmup"] {
        account_cooldown::set_mode(FailoverMode::Switch);
        exhaust_quota(&route_a, &model);
        let thread = format!("leave-{variant}");
        let mut socket =
            connect_router_websocket_with_headers(&endpoint, &[("thread-id", thread.as_str())])
                .await;
        let switched = ws_turn(&mut socket, create(&a, None, user_input("first"))).await;
        let target = response_id(&switched);
        assert!(target.starts_with("resp-guard-b-"), "{variant}: {switched}");
        let mut next = create(&a, Some(target.as_str()), user_input("next"));
        match variant {
            "observe" => account_cooldown::set_mode(FailoverMode::Observe),
            "off" => account_cooldown::set_mode(FailoverMode::Off),
            // A warm-up never switches accounts, so it goes to the cooling primary.
            _ => next["generate"] = json!(false),
        }
        let before = upstream.since(0).len();
        let back = ws_turn(&mut socket, next).await;
        assert_eq!(back["type"], "response.completed", "{variant}: {back}");
        let seen = upstream.since(before);
        assert_eq!(seen.len(), 1, "{variant}");
        assert_eq!(seen[0].account, "guard-a", "{variant}");
        let text = seen[0].body.to_string();
        assert!(text.contains("plan from guard-b"), "{variant}: {text}");
        assert!(!text.contains(&ciphertext("guard-b")), "{variant}: {text}");
        socket.close(None).await.unwrap();
    }
    router.stop().await.unwrap();
}

#[tokio::test]
async fn manual_same_model_switch_keeps_ciphertext_in_switch_mode() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = WsUpstream::serve(listener);
    let (router, a, b, _, _) = official_websocket_router(&store, address).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let mut socket =
        connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", "manual")]).await;
    let first = ws_turn(&mut socket, create(&a, None, user_input("first"))).await;
    let source = response_id(&first);
    assert!(source.starts_with("resp-guard-a-"), "{first}");
    let switched = ws_turn(
        &mut socket,
        create(&b, Some(source.as_str()), user_input("second")),
    )
    .await;
    assert_eq!(switched["type"], "response.completed", "{switched}");
    socket.close(None).await.unwrap();
    let seen = upstream.since(0);
    let accounts: Vec<_> = seen.iter().map(|seen| seen.account.as_str()).collect();
    assert_eq!(accounts, ["guard-a", "guard-b"]);
    assert_eq!(seen[1].body.get("previous_response_id"), None);
    // The manual switch still lets the upstream validate A's ciphertext.
    let text = seen[1].body.to_string();
    assert!(text.contains(&ciphertext("guard-a")), "{text}");
    router.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_pre_skip_leaves_a_non_portable_continuation_on_the_primary() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = WsUpstream::serve(listener);
    let (router, a, _, model, route_a) = official_websocket_router(&store, address).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let mut socket =
        connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", "keep")]).await;
    // Encrypted tool declarations can only be read by the account that issued them.
    let mut input = user_input("first");
    input.as_array_mut().unwrap().insert(
        0,
        json!({"type":"additional_tools","role":"developer",
            "tools":[{"type":"function","name":"lookup","encrypted_content":"tools-from-a"}]}),
    );
    let first = ws_turn(&mut socket, create(&a, None, input)).await;
    assert_eq!(response_id(&first), "resp-guard-a-1", "{first}");
    exhaust_quota(&route_a, &model);
    let kept = ws_turn(
        &mut socket,
        create(&a, Some("resp-guard-a-1"), user_input("second")),
    )
    .await;
    assert_eq!(response_id(&kept), "resp-guard-a-2", "{kept}");
    socket.close(None).await.unwrap();
    let seen = upstream.since(0);
    let accounts: Vec<_> = seen.iter().map(|seen| seen.account.as_str()).collect();
    assert_eq!(accounts, ["guard-a", "guard-a"]);
    // Nothing was ported for B: A gets the original continuation, or its own history with
    // its ciphertext when the socket had to reconnect.
    let body = &seen[1].body;
    match body.get("previous_response_id") {
        Some(previous) => assert_eq!(previous, "resp-guard-a-1"),
        None => {
            let text = body.to_string();
            assert!(text.contains(&ciphertext("guard-a")), "{text}");
            assert!(text.contains("tools-from-a"), "{text}");
        }
    }
    router.stop().await.unwrap();
}

#[derive(Clone, Debug)]
struct MixedSeen {
    websocket: bool,
    account: String,
    connection: usize,
    body: Value,
    turn_state: Option<String>,
}

type WsScript = Arc<dyn Fn(&str, &Value, usize) -> Vec<Value> + Send + Sync>;
type HttpScript = Arc<dyn Fn(&str, &Value, usize) -> String + Send + Sync>;

/// A WebSocket script frame that holds the remaining frames until the client's next message,
/// the forwarded interrupt, arrives.
const WAIT_FOR_CLIENT: &str = "test.wait_for_client";

/// One loopback upstream for every official route that serves WebSocket upgrades and HTTP
/// requests on the same address. Scripts receive the account, the request body and how many
/// requests that account has received, this one included.
struct MixedUpstream {
    seen: Arc<std::sync::Mutex<Vec<MixedSeen>>>,
    task: tokio::task::JoinHandle<()>,
}

impl MixedUpstream {
    fn serve(
        listener: TcpListener,
        ws: impl Fn(&str, &Value, usize) -> Vec<Value> + Send + Sync + 'static,
        http: impl Fn(&str, &Value, usize) -> String + Send + Sync + 'static,
    ) -> Self {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        let ws: WsScript = Arc::new(ws);
        let http: HttpScript = Arc::new(http);
        let task = tokio::spawn(async move {
            let mut connections = 0;
            while let Ok((stream, _)) = listener.accept().await {
                connections += 1;
                tokio::spawn(mixed_connection(
                    stream,
                    connections,
                    Arc::clone(&log),
                    Arc::clone(&ws),
                    Arc::clone(&http),
                ));
            }
        });
        Self { seen, task }
    }

    fn len(&self) -> usize {
        self.seen.lock().unwrap().len()
    }

    fn since(&self, start: usize) -> Vec<MixedSeen> {
        self.seen.lock().unwrap()[start..].to_vec()
    }

    /// `ws:account` or `http:account` for every request since `start`.
    fn requests(&self, start: usize) -> Vec<String> {
        self.since(start)
            .into_iter()
            .map(|seen| {
                let transport = if seen.websocket { "ws" } else { "http" };
                format!("{transport}:{}", seen.account)
            })
            .collect()
    }

    async fn wait_for(&self, count: usize) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while self.len() < count {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }
}

impl Drop for MixedUpstream {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn request_account(header: impl Fn(&str) -> Option<String>) -> String {
    header(CHATGPT_ACCOUNT_ID_HEADER)
        .or_else(|| {
            header("authorization")
                .and_then(|value| value.strip_prefix("Bearer siwc-token-").map(str::to_owned))
        })
        .unwrap_or_default()
}

fn record_seen(log: &std::sync::Mutex<Vec<MixedSeen>>, seen: MixedSeen) -> usize {
    let mut log = log.lock().unwrap();
    let account = seen.account.clone();
    log.push(seen);
    log.iter().filter(|seen| seen.account == account).count()
}

async fn mixed_connection(
    stream: tokio::net::TcpStream,
    connection: usize,
    log: Arc<std::sync::Mutex<Vec<MixedSeen>>>,
    ws: WsScript,
    http: HttpScript,
) {
    // The request head tells a WebSocket upgrade from an HTTP request without consuming it.
    let mut head = [0_u8; 8192];
    let upgrade = loop {
        let Ok(read) = stream.peek(&mut head).await else {
            return;
        };
        if read == 0 {
            return;
        }
        let text = String::from_utf8_lossy(&head[..read]).to_ascii_lowercase();
        if text.contains("\r\n\r\n") || read == head.len() {
            break text.contains("upgrade: websocket");
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    };
    if upgrade {
        mixed_websocket(stream, connection, log, ws).await;
    } else {
        mixed_http(stream, connection, log, http).await;
    }
}

async fn mixed_http(
    mut stream: tokio::net::TcpStream,
    connection: usize,
    log: Arc<std::sync::Mutex<Vec<MixedSeen>>>,
    http: HttpScript,
) {
    let Ok(request) = read_http_request(&mut stream).await else {
        return;
    };
    let account = request_account(|name| incoming_header(&request, name).map(str::to_owned));
    let body = serde_json::from_slice::<Value>(&request.body).unwrap_or(Value::Null);
    let seen = MixedSeen {
        websocket: false,
        account: account.clone(),
        connection,
        body: body.clone(),
        turn_state: incoming_header(&request, TURN_STATE).map(str::to_owned),
    };
    let turn = record_seen(&log, seen);
    let _ = stream
        .write_all(http(&account, &body, turn).as_bytes())
        .await;
}

#[allow(clippy::result_large_err)] // The tungstenite server handshake callback fixes the error type.
async fn mixed_websocket(
    stream: tokio::net::TcpStream,
    connection: usize,
    log: Arc<std::sync::Mutex<Vec<MixedSeen>>>,
    ws: WsScript,
) {
    let mut identity = (String::new(), None);
    // Exercise the router's real snapshot boundary, not tungstenite's 16 MiB default frame cap.
    let accepted = tokio_tungstenite::accept_hdr_async_with_config(
        stream,
        |request: &WebSocketRequest, response| {
            let header = |name: &str| {
                request
                    .headers()
                    .get(name)
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned)
            };
            identity = (request_account(header), header(TURN_STATE));
            Ok(response)
        },
        Some(downstream_websocket_config()),
    )
    .await;
    let Ok(mut socket) = accepted else {
        return;
    };
    let (account, turn_state) = identity;
    while let Some(Ok(message)) = socket.next().await {
        let WebSocketMessage::Text(text) = message else {
            continue;
        };
        let body = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        let seen = MixedSeen {
            websocket: true,
            account: account.clone(),
            connection,
            body: body.clone(),
            turn_state: turn_state.clone(),
        };
        let turn = record_seen(&log, seen);
        for frame in ws(&account, &body, turn) {
            if frame["type"] == WAIT_FOR_CLIENT {
                if !matches!(socket.next().await, Some(Ok(WebSocketMessage::Text(_)))) {
                    return;
                }
                continue;
            }
            if socket
                .send(WebSocketMessage::Text(frame.to_string().into()))
                .await
                .is_err()
            {
                return;
            }
        }
    }
}

/// The wrapped 429 an upstream WebSocket returns for an exhausted period quota.
fn ws_quota(account: &str) -> Value {
    json!({"type":"error","status":429,
        "error":{"type":"usage_limit_reached","message":format!("quota from {account}"),
            "resets_in_seconds":3600},
        "headers":{"x-codex-primary-used-percent":"100.0"}})
}

fn completed_response(account: &str, turn: usize) -> Value {
    json!({"type":"response.completed","response":{
    "id":format!("resp-{account}-{turn}"),"object":"response","status":"completed","output":[
        {"type":"reasoning","id":format!("rs_{account}_{turn}"),
            "summary":[{"type":"summary_text","text":format!("plan from {account}")}],
            "encrypted_content":ciphertext(account)},
        {"type":"message","role":"assistant",
            "content":[{"type":"output_text","text":format!("answer from {account}")}]}
    ]}})
}

/// A streamed success whose events and response id name the account that produced it.
fn sse_success(account: &str, turn: usize) -> String {
    let id = format!("resp-{account}-{turn}");
    sse_reply(&[
        json!({"type":"response.created","response":{"id":id,"object":"response","status":"in_progress","output":[]}}),
        json!({"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":format!("hello from {account}")}),
        completed_response(account, turn),
    ])
}

fn reasoning_history(labels: &[&str]) -> Value {
    Value::Array(
        labels
            .iter()
            .map(|label| completed_response(label, 1)["response"]["output"][0].take())
            .collect(),
    )
}

fn assert_reasoning_history(body: &Value, expected: &[(&str, bool)]) {
    for (index, &(label, kept)) in expected.iter().enumerate() {
        let mut item = completed_response(label, 1)["response"]["output"][0].take();
        if !kept {
            item.as_object_mut().unwrap().remove("encrypted_content");
        }
        assert_eq!(
            body["input"][index], item,
            "reasoning item {index} for {label}"
        );
    }
}

async fn issue_reasoning_item(route: &RouteTarget, item: &Value, switched: bool) {
    account_ciphertext::issuing(
        account_ciphertext::Issuer::of(route, false, switched),
        async {
            account_ciphertext::observe_event(
                &json!({"type":"response.output_item.done","item":item}),
            );
        },
    )
    .await;
}

async fn check_large_ciphertext_on_same_turn_retry() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (a, b) = ("large-hash-a", "large-hash-b");
    let upstream = Upstream::serve(listener, quota_except(b));
    let (router, aliases, model) = official_router(&store, address, &[a, b], 1, None).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let target = official_route_of(&router, b);
    let mut input = reasoning_history(&["large-ordinary", "large-switched", "large-unknown"]);
    // The ordinary B item survives the first send, so both the request filter and
    // port_body's blocking worker have at least the offload threshold left to hash.
    input[0]["encrypted_content"] = "b".repeat(REQUEST_JSON_OFFLOAD_BYTES).into();
    issue_reasoning_item(&target, &input[0], false).await;
    issue_reasoning_item(&target, &input[1], true).await;

    let (status, reply) = send_turn(
        &router.endpoint(),
        &turn(&aliases[0], input.clone(), true),
        None,
        None,
    )
    .await;
    assert_eq!(status, 200, "{reply}");
    assert!(reply.contains("response.completed"));
    assert_eq!(upstream.accounts(), [a, b]);
    let seen = upstream.since(0);
    // A drops the switched item. On retry B keeps its large item and also drops the unknown one.
    input[1]
        .as_object_mut()
        .unwrap()
        .remove("encrypted_content");
    assert_eq!(seen[0].body, turn(&model, input.clone(), true));
    input[2]
        .as_object_mut()
        .unwrap()
        .remove("encrypted_content");
    assert_eq!(seen[1].body, turn(&model, input, true));
    router.stop().await.unwrap();
}

#[tokio::test]
async fn large_ciphertext_on_same_turn_retry_matches_single_thread_expectations() {
    check_large_ciphertext_on_same_turn_retry().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_ciphertext_on_same_turn_retry_matches_on_workers_and_blocking_threads() {
    check_large_ciphertext_on_same_turn_retry().await;
}

#[tokio::test]
async fn http_sse_metadata_turn_state_is_forwarded_only_to_its_issuer() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (a, b) = ("r3-meta-a", "r3-meta-b");
    let token = "r3-stream-only";
    let metadata = json!({"type":"response.metadata","headers":{TURN_STATE:token}});
    let issue = sse_reply(&[metadata.clone(), completed_response(a, 1)]);
    let upstream = Upstream::serve(listener, move |account, body| {
        if body["input"] == "issue" {
            issue.clone()
        } else {
            success_reply(account, body)
        }
    });
    let (router, aliases, _) = official_router(&store, address, &[a, b], 0, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let (status, stream) = send_turn(
        &endpoint,
        &turn(&aliases[0], json!("issue"), true),
        None,
        None,
    )
    .await;
    assert_eq!(status, 200, "{stream}");
    assert!(stream.contains(&format!("data: {metadata}\n\n")));
    assert!(stream.contains("response.completed"));
    assert_eq!(upstream.last().turn_state, None);
    for (alias, expected) in aliases.iter().zip([Some(token), None]) {
        let (status, reply) = send_turn(
            &endpoint,
            &turn(alias, json!("replay"), false),
            None,
            Some(token),
        )
        .await;
        assert_eq!(status, 200, "{reply}");
        assert_eq!(upstream.last().turn_state.as_deref(), expected);
    }
    assert_eq!(upstream.accounts(), [a, a, b]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn full_http_history_follows_the_issuer_across_pre_skips_and_repeated_returns() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream =
        Upstream::serve_with_wire_capture(listener, |account, _| sse_success(account, 1), Some(73));
    let [a, b, c] = ["ledger-http-a", "ledger-http-b", "ledger-http-c"];
    let (router, aliases, model) = official_router(&store, address, &[a, b, c], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let send = |input: Value| {
        let body = turn(&aliases[0], input, true);
        let endpoint = &endpoint;
        async move {
            let (status, stream) = send_turn(endpoint, &body, Some("ledger-http"), None).await;
            assert_eq!(status, 200);
            assert!(stream.contains("response.completed"));
        }
    };
    send(user_input("first")).await;
    exhaust_quota(&official_route_of(&router, a), &model);
    send(reasoning_history(&[a])).await;
    assert_reasoning_history(&upstream.last().body, &[(a, false)]);
    send(reasoning_history(&[a, b])).await;
    assert_reasoning_history(&upstream.last().body, &[(a, false), (b, true)]);
    assert_eq!(upstream.accounts(), [a, b, b]);

    account_cooldown::clear_account(a);
    // A custom gateway still takes the generic cross-route path on the first return.
    send(reasoning_history(&[a, b])).await;
    assert_reasoning_history(&upstream.last().body, &[(a, false), (b, false)]);
    for _ in 0..2 {
        send(reasoning_history(&[a, b])).await;
        assert_reasoning_history(&upstream.last().body, &[(a, true), (b, false)]);
    }

    exhaust_quota(&official_route_of(&router, a), &model);
    exhaust_quota(&official_route_of(&router, b), &model);
    send(reasoning_history(&[a, b])).await;
    assert_reasoning_history(&upstream.last().body, &[(a, false), (b, false)]);
    send(reasoning_history(&[a, b, c])).await;
    assert_reasoning_history(&upstream.last().body, &[(a, false), (b, false), (c, true)]);
    account_cooldown::clear_account(a);
    send(reasoning_history(&[a, b, c])).await;
    send(reasoning_history(&[a, b, c])).await;
    assert_reasoning_history(&upstream.last().body, &[(a, true), (b, false), (c, false)]);
    assert_eq!(upstream.accounts(), [a, b, b, a, a, a, c, c, a, a]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn large_http_history_reuses_wire_bytes_until_input_actually_changes() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve_with_wire_capture(
        listener,
        |account, _| sse_success(account, 1),
        Some(256),
    );
    let a = "ledger-wire-a";
    let b = "ledger-wire-b";
    let (router, aliases, model) = official_router(&store, address, &[a, b], 0, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    exhaust_quota(&official_route_of(&router, a), &model);
    assert_eq!(
        send_turn(
            &endpoint,
            &turn(&aliases[0], json!("issue"), true),
            None,
            None
        )
        .await
        .0,
        200
    );
    assert_eq!(upstream.last().account, b);
    account_cooldown::clear_account(a);
    let padding = "p".repeat(REQUEST_JSON_OFFLOAD_BYTES);
    for (mode, label, strips) in [
        (FailoverMode::Switch, "ledger-wire-unknown", false),
        (FailoverMode::Switch, b, true),
        (FailoverMode::Observe, b, false),
        (FailoverMode::Off, b, false),
        (FailoverMode::Switch, b, false),
    ] {
        account_cooldown::set_mode(mode);
        let item = reasoning_history(&[label])[0].take();
        let raw = format!(
            r#"{{"model":"{model}","input":[ {item},{{"role":"user","content":"\u0061{padding}"}} ],"stream":true,"extra":{{"number":7}}}}"#
        );
        let reply = test_http_client()
            .post(format!("{}/responses", endpoint.base_url))
            .bearer_auth(&endpoint.token)
            .header("content-type", "application/json")
            .body(raw.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status().as_u16(), 200);
        assert!(reply.text().await.unwrap().contains("response.completed"));
        let seen = upstream.last();
        assert_eq!(seen.account, a);
        let wire = seen.raw_body.unwrap();
        if strips {
            let mut expected: Value = serde_json::from_str(&raw).unwrap();
            expected["input"][0]
                .as_object_mut()
                .unwrap()
                .remove("encrypted_content");
            assert_eq!(serde_json::from_slice::<Value>(&wire).unwrap(), expected);
            assert!(memchr::memmem::find(&wire, ciphertext(b).as_bytes()).is_none());
        } else {
            assert!(
                wire == raw.as_bytes(),
                "original input bytes for {mode:?}, {label}"
            );
        }
    }
    router.stop().await.unwrap();
}

/// Trust this self-signed fixture only in the test client. DNS maps the official
/// hostname to the ephemeral listener so the normal upstream compression policy runs.
fn loopback_codex_tls(
    address: std::net::SocketAddr,
) -> (SystemProxyClient, tokio_rustls::TlsAcceptor) {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use rustls::pki_types::PrivatePkcs8KeyDer;

    const CERT: &str = "MIIBYzCCAQigAwIBAgIIWL+r9shT5F0wCgYIKoZIzj0EAwIwITEfMB0GA1UEAxMWQ29kZXkgbG9vcGJhY2sgZml4dHVyZTAgFw0yNDAxMDEwMDAwMDBaGA8yMTI0MDEwMTAwMDAwMFowITEfMB0GA1UEAxMWQ29kZXkgbG9vcGJhY2sgZml4dHVyZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABBHt/Jwd4wYjdFPR7ncDFvl5kT9ywfgnufY81CDnLbQxJv+CBKqQF8+1TymPFwa3/ywaqX6M8TrWMyMHp7aQi8ajKDAmMBYGA1UdEQQPMA2CC2NoYXRncHQuY29tMAwGA1UdEwEB/wQCMAAwCgYIKoZIzj0EAwIDSQAwRgIhAMQje/aRQxndF0eA1BSLv/Lzb4By72RYYorKfNa8QM2pAiEAmRfmT7qtrhfTjrFqMjtAHtiP1iiXSsoyiRA4/PfVEkQ=";
    const TEST_KEY: &str = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgf8cvxVixiESw+QYJQwKAY16eQA3wLHBQn/X8Q51HL2ihRANCAAQR7fycHeMGI3RT0e53Axb5eZE/csH4J7n2PNQg5y20MSb/ggSqkBfPtU8pjxcGt/8sGql+jPE61jMjB6e2kIvG";
    let cert = STANDARD.decode(CERT).unwrap();
    let key = PrivatePkcs8KeyDer::from(STANDARD.decode(TEST_KEY).unwrap());
    let client = server::upstream_http_client_builder()
        .resolve("chatgpt.com", address)
        .add_root_certificate(reqwest::Certificate::from_der(&cert).unwrap())
        .build()
        .unwrap();
    let tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![cert.into()], key.into())
        .unwrap();
    (SystemProxyClient::fixed(client), Arc::new(tls).into())
}

#[tokio::test]
async fn unmanaged_official_http_reuses_zstd_only_when_switched_ciphertext_is_absent() {
    let _mode = ModeGuard::new().await;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let (client, tls) = loopback_codex_tls(listener.local_addr().unwrap());
    let (config, provider, model) =
        router_config(crate::codex_config::CHATGPT_CODEX_BASE_URL.into());
    let mut server = crate::local_router::lifecycle_tests::test_server(&config);
    server.client = client;
    {
        let mut snapshot = server.snapshot.write().unwrap();
        let route = Arc::make_mut(
            Arc::make_mut(&mut snapshot)
                .routes
                .get_mut(&provider)
                .unwrap(),
        );
        route.official_account = true;
        assert!(route.is_official_responses_endpoint() && route.official_auth.is_none());
    }
    account_cooldown::set_mode(FailoverMode::Switch);
    let issuer = account_ciphertext::tests::route("zstd-issuer", false);
    let items = reasoning_history(&["zstd-switched", "zstd-ordinary", "zstd-unknown"]);
    issue_reasoning_item(&issuer, &items[0], true).await;
    issue_reasoning_item(&issuer, &items[1], false).await;
    let downstream = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/v1/responses", downstream.local_addr().unwrap());
    let router_task = tokio::spawn(async move {
        for _ in 0..2 {
            server
                .handle_connection(downstream.accept().await.unwrap().0)
                .await
                .unwrap();
        }
    });
    let upstream = tokio::spawn(async move {
        let mut frames = Vec::new();
        for _ in 0..2 {
            let mut socket = tls
                .accept(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            assert_eq!(request.path, "/backend-api/codex/responses");
            assert_eq!(incoming_header(&request, "content-encoding"), Some("zstd"));
            assert_eq!(
                incoming_header(&request, CHATGPT_ACCOUNT_ID_HEADER),
                Some("zstd-client")
            );
            frames.push(request.body);
            socket
                .write_all(sse_success("zstd-client", 1).as_bytes())
                .await
                .unwrap();
            socket.shutdown().await.unwrap();
        }
        frames
    });
    // A checksum distinguishes the original frame from even a byte-identical JSON recompression.
    let mut compressor = zstd::bulk::Compressor::new(1).unwrap();
    compressor.include_checksum(true).unwrap();
    let mut expected = Vec::new();
    for strip in [false, true] {
        let input = if strip {
            items.clone()
        } else {
            json!([items[1], items[2]])
        };
        let mut body = turn(&model, input, true);
        let frame = compressor
            .compress(&serde_json::to_vec_pretty(&body).unwrap())
            .unwrap();
        let response = test_http_client()
            .post(&url)
            .header(ROUTER_AUTH_HEADER, "test-router")
            .bearer_auth("test-zstd-client")
            .header(CHATGPT_ACCOUNT_ID_HEADER, "zstd-client")
            .header("content-type", "application/json")
            .header("content-encoding", "zstd")
            .body(frame.clone())
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let reply = response.text().await.unwrap();
        assert_eq!(status.as_u16(), 200, "{reply}");
        assert!(reply.contains("response.completed"));
        if strip {
            body["input"][0]
                .as_object_mut()
                .unwrap()
                .remove("encrypted_content");
        }
        expected.push((frame, body, strip));
    }
    let frames = upstream.await.unwrap();
    router_task.await.unwrap();
    assert_eq!(frames.len(), expected.len());
    for (wire, (original, body, stripped)) in frames.into_iter().zip(expected) {
        assert_eq!(wire == original, !stripped);
        let decoded = zstd::stream::decode_all(wire.as_slice()).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&decoded).unwrap(), body);
    }
}

#[tokio::test]
async fn official_websocket_return_and_full_replay_follow_mode_and_manual_switch_rules() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = WsUpstream::serve(listener);
    let (router, alias_a, alias_b, model, route_a) =
        official_websocket_router(&store, address).await;
    let endpoint = router.endpoint();
    let (a, b) = ("guard-a", "guard-b");
    for mode in [
        FailoverMode::Switch,
        FailoverMode::Observe,
        FailoverMode::Off,
    ] {
        account_cooldown::set_mode(FailoverMode::Off);
        account_cooldown::set_mode(FailoverMode::Switch);
        let thread = format!("ledger-ws-{mode:?}");
        let mut socket =
            connect_router_websocket_with_headers(&endpoint, &[("thread-id", &thread)]).await;
        let start = upstream.since(0).len();
        let first = ws_turn(&mut socket, create(&alias_a, None, user_input("first"))).await;
        assert!(response_id(&first).starts_with("resp-guard-a-"));
        exhaust_quota(&route_a, &model);
        let moved = ws_turn(
            &mut socket,
            create(&alias_a, None, reasoning_history(&[a, b])),
        )
        .await;
        assert!(response_id(&moved).starts_with("resp-guard-b-"));
        assert_reasoning_history(&upstream.since(start)[1].body, &[(a, false), (b, false)]);
        let stayed = ws_turn(
            &mut socket,
            create(&alias_a, None, reasoning_history(&[a, b])),
        )
        .await;
        assert!(response_id(&stayed).starts_with("resp-guard-b-"));
        assert_reasoning_history(&upstream.since(start)[2].body, &[(a, false), (b, true)]);
        account_cooldown::clear_account(a);
        account_cooldown::set_mode(mode);
        for _ in 0..2 {
            let back = ws_turn(
                &mut socket,
                create(&alias_a, None, reasoning_history(&[a, b])),
            )
            .await;
            assert!(response_id(&back).starts_with("resp-guard-a-"));
        }
        let seen = upstream.since(start);
        assert_eq!(seen.len(), 5);
        assert_reasoning_history(&seen[3].body, &[(a, mode != FailoverMode::Off), (b, false)]);
        assert_reasoning_history(
            &seen[4].body,
            &[(a, true), (b, mode != FailoverMode::Switch)],
        );
        socket.close(None).await.unwrap();
        if mode == FailoverMode::Switch {
            // A separate thread switches manually while B's marked ciphertext is in the ledger.
            let mut manual = connect_router_websocket_with_headers(
                &endpoint,
                &[("thread-id", "ledger-ws-manual")],
            )
            .await;
            let previous = response_id(
                &ws_turn(&mut manual, create(&alias_a, None, user_input("manual"))).await,
            );
            let back = ws_turn(
                &mut manual,
                create(&alias_b, Some(&previous), user_input("manually selected")),
            )
            .await;
            assert!(response_id(&back).starts_with("resp-guard-b-"));
            assert!(
                upstream
                    .since(start)
                    .last()
                    .unwrap()
                    .body
                    .to_string()
                    .contains(&ciphertext(a))
            );
            manual.close(None).await.unwrap();
        }
    }
    router.stop().await.unwrap();
}

#[tokio::test]
async fn same_turn_retry_collects_http_fallback_outputs_and_stream_issued_turn_state() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (a, b) = ("ledger-mixed-a", "ledger-mixed-b");
    let upstream = MixedUpstream::serve(
        listener,
        |_, _, _| unreachable!(),
        move |account, body, n| match case_of(
            body,
            &[
                "request-direct-json",
                "request-ws-json",
                "request-ws-sse",
                "request-quota",
            ],
        ) {
            marker @ ("request-direct-json" | "request-ws-json") => {
                let label = if marker == "request-direct-json" {
                    "ledger-direct"
                } else {
                    "ledger-ws-json"
                };
                raw_reply(
                    "200 OK",
                    "application/json",
                    "",
                    &completed_response(label, n)["response"].to_string(),
                )
            }
            "request-ws-sse" => sse_success("ledger-ws-sse", n),
            "request-quota" if account == a => quota_reply(account),
            "request-quota" => sse_reply(&[
                json!({"type":"response.metadata","headers":{"X-Codex-Turn-State":"ledger-mixed-state"}}),
                completed_response("ledger-switched", n),
            ]),
            _ => sse_success(account, n),
        },
    );
    let (router, aliases, model) =
        official_router_with(&store, address, &[a, b], 1, None, false).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    // JSON passed directly to an HTTP client is deliberately outside the observation paths.
    let (status, direct) = send_turn(
        &endpoint,
        &turn(&aliases[1], json!("request-direct-json"), false),
        None,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert!(direct.contains(&ciphertext("ledger-direct")));
    for (marker, label) in [
        ("request-ws-json", "ledger-ws-json"),
        ("request-ws-sse", "ledger-ws-sse"),
    ] {
        let (events, requests) = fresh_ws_turn(
            &endpoint,
            &upstream,
            create(&aliases[1], None, user_input(marker)),
        )
        .await;
        assert_eq!(requests, [format!("http:{b}")]);
        assert!(
            events
                .last()
                .unwrap()
                .to_string()
                .contains(&ciphertext(label))
        );
    }
    assert_eq!(
        send_turn(
            &endpoint,
            &turn(&aliases[0], json!("seed primary"), true),
            None,
            None
        )
        .await
        .0,
        200
    );
    let labels = [
        a,
        "ledger-ws-sse",
        "ledger-ws-json",
        "ledger-direct",
        "ledger-unknown",
    ];
    let mut input = reasoning_history(&labels);
    input
        .as_array_mut()
        .unwrap()
        .push(user_input("request-quota")[0].take());
    let start = upstream.len();
    let mut socket =
        connect_router_websocket_with_headers(&endpoint, &[("thread-id", "ledger-mixed")]).await;
    let moved = ws_events(&mut socket, create(&aliases[0], None, input)).await;
    assert!(
        moved
            .iter()
            .any(|event| event["type"] == "response.metadata")
    );
    assert!(response_id(moved.last().unwrap()).starts_with("resp-ledger-switched-"));
    assert_eq!(
        upstream.requests(start),
        [format!("http:{a}"), format!("http:{b}")]
    );
    let seen = upstream.since(start);
    assert_reasoning_history(&seen[0].body, &labels.map(|id| (id, true)));
    assert_reasoning_history(
        &seen[1].body,
        &[
            (a, false),
            ("ledger-ws-sse", true),
            ("ledger-ws-json", true),
            ("ledger-direct", false),
            ("ledger-unknown", false),
        ],
    );

    let mut replay = create(
        &aliases[0],
        None,
        reasoning_history(&[a, "ledger-switched"]),
    );
    replay["client_metadata"] = json!({"x-codex-turn-state":"ledger-mixed-state"});
    assert_eq!(
        ws_turn(&mut socket, replay.clone()).await["type"],
        "response.completed"
    );
    let kept = upstream.since(start + 2);
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].account, b);
    assert_reasoning_history(&kept[0].body, &[(a, false), ("ledger-switched", true)]);
    assert_eq!(
        kept[0].body["client_metadata"][TURN_STATE],
        "ledger-mixed-state"
    );
    socket.close(None).await.unwrap();

    account_cooldown::clear_account(a);
    let (_, requests) = fresh_ws_turn(&endpoint, &upstream, replay).await;
    assert_eq!(requests, [format!("http:{a}")]);
    let back = upstream.since(start + 3);
    assert_reasoning_history(&back[0].body, &[(a, true), ("ledger-switched", false)]);
    assert!(back[0].body["client_metadata"].get(TURN_STATE).is_none());
    exhaust_quota(&official_route_of(&router, b), &model);
    let (_, requests) = fresh_ws_turn(
        &endpoint,
        &upstream,
        create(&aliases[1], None, reasoning_history(&labels)),
    )
    .await;
    assert_eq!(requests, [format!("http:{a}")]);
    assert_reasoning_history(
        &upstream.since(start + 4)[0].body,
        &[
            (a, true),
            ("ledger-ws-sse", false),
            ("ledger-ws-json", false),
            ("ledger-direct", false),
            ("ledger-unknown", false),
        ],
    );
    router.stop().await.unwrap();
}

#[tokio::test]
async fn item_delivered_before_a_failed_stream_stays_bound_to_its_issuer() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (a, b) = ("ledger-failed-a", "ledger-failed-b");
    let upstream = MixedUpstream::serve(
        listener,
        |_, _, _| unreachable!(),
        move |account, _, n| match (account, n) {
            (_, 1) if account == a => quota_reply(a),
            (_, 1) if account == b => sse_reply(&[
                json!({"type":"response.output_item.done","output_index":0,"item":reasoning_history(&[b])[0]}),
                json!({"type":"response.failed","response":{"id":"resp-ledger-failed","status":"failed","output":[],
                    "error":{"code":"server_error","message":"fixture"}}}),
            ]),
            _ => success_reply(account, &json!({"stream":true})),
        },
    );
    let (router, aliases, _) = official_router_with(&store, address, &[a, b], 1, None, false).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let (events, requests) = fresh_ws_turn(
        &endpoint,
        &upstream,
        create(&aliases[0], None, user_input("fail")),
    )
    .await;
    assert_eq!(requests, [format!("http:{a}"), format!("http:{b}")]);
    assert!(
        events
            .iter()
            .any(|event| event["item"]["encrypted_content"] == ciphertext(b))
    );
    assert_eq!(events.last().unwrap()["type"], "response.failed");
    let replay = turn(&aliases[0], reasoning_history(&[b]), true);
    assert_eq!(
        send_turn(&endpoint, &replay, Some("ledger-failed-kept"), None)
            .await
            .0,
        200
    );
    assert_reasoning_history(&upstream.since(2)[0].body, &[(b, true)]);
    account_cooldown::clear_account(a);
    assert_eq!(
        send_turn(&endpoint, &replay, Some("ledger-failed-stripped"), None)
            .await
            .0,
        200
    );
    assert_reasoning_history(&upstream.since(3)[0].body, &[(b, false)]);
    assert_eq!(
        upstream.requests(2),
        [format!("http:{b}"), format!("http:{a}")]
    );
    router.stop().await.unwrap();
}

/// Sends one turn and returns every event up to its terminal one.
async fn ws_events(socket: &mut ClientSocket, body: Value) -> Vec<Value> {
    socket
        .send(WebSocketMessage::Text(body.to_string().into()))
        .await
        .unwrap();
    next_events(socket).await
}

async fn next_events(socket: &mut ClientSocket) -> Vec<Value> {
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut events = Vec::new();
        loop {
            let WebSocketMessage::Text(text) = socket.next().await.unwrap().unwrap() else {
                continue;
            };
            let event = serde_json::from_str::<Value>(&text).unwrap();
            let terminal = matches!(
                event["type"].as_str(),
                Some("response.completed" | "response.failed" | "error")
            );
            events.push(event);
            if terminal {
                return events;
            }
        }
    })
    .await
    .unwrap()
}

/// Events of one turn without the parts that differ between two runs.
fn stable_events(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .cloned()
        .map(|mut event| {
            if let Some(response) = event.get_mut("response").and_then(Value::as_object_mut) {
                response.remove("id");
                response.remove("created_at");
            }
            if let Some(id) = event.pointer_mut("/response/error/codey/requestId") {
                *id = json!("<request-id>");
            }
            event
        })
        .collect()
}

fn fallback_reasons(root: &std::path::Path) -> Vec<String> {
    let mut reasons: Vec<_> = logged_items(root)
        .into_iter()
        .filter_map(|item| item.fallback_reason)
        .collect();
    reasons.sort();
    reasons
}

#[tokio::test]
async fn websocket_team_credit_429_switches_before_output_and_respects_exclusions() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |_, _, _| {
            vec![json!({
                "type":"error","status_code":429,
                "error":{"type":"usage_limit_reached","plan_type":"team","resets_in_seconds":3600},
                "headers":{"X-Codex-Rate-Limit-Reached-Type":"workspace_owner_credits_depleted",
                    "X-Codex-Active-Limit":"premium","X-Codex-Primary-Used-Percent":"100"}
            })]
        },
        |account, _, n| sse_success(account, n),
    );
    let (router, aliases, _) = official_router_with(
        &store,
        address,
        &["team", "excluded", "ready"],
        1,
        None,
        true,
    )
    .await;
    account_cooldown::set_settings(FailoverMode::Switch, BTreeSet::from(["excluded".into()]));
    let body = create(&aliases[0], None, json!("hello"));
    let (events, seen) = fresh_ws_turn(&router.endpoint(), &upstream, body).await;
    assert_eq!(seen, ["ws:team", "http:ready"]);
    assert_eq!(events.last().unwrap()["type"], "response.completed");
    assert_eq!(
        cooldown_entries("team")[0]["reachedType"],
        "workspace_owner_credits_depleted"
    );
    router.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_first_event_quota_429_switches_the_turn_to_the_next_account_over_http() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, turn| match account {
            "ws-a" => vec![ws_quota(account)],
            _ => vec![completed_response(account, turn)],
        },
        |account, _, turn| match account {
            "ws-a" => quota_reply(account),
            _ => sse_success(account, turn),
        },
    );
    let (router, aliases, model) = official_router_with(
        &store,
        address,
        &["ws-a", "ws-b"],
        1,
        Some(logs.path()),
        true,
    )
    .await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let mut socket =
        connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", "ws-switch")])
            .await;
    let input = json!([
        {"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]},
        {"type":"reasoning","id":"rs_prior","summary":[{"type":"summary_text","text":"visible plan"}],
            "encrypted_content":ciphertext("ws-a")},
        {"type":"message","role":"assistant","content":[{"type":"output_text","text":"earlier"}]},
        {"type":"message","role":"user","content":[{"type":"input_text","text":"next"}]}
    ]);
    let mut request = create(&aliases[0], None, input);
    request["generate"] = json!(true);
    let events = ws_events(&mut socket, request).await;
    socket.close(None).await.unwrap();
    // The client sees only the target account's turn.
    let text = serde_json::to_string(&events).unwrap();
    assert_eq!(
        events.last().unwrap()["type"],
        "response.completed",
        "{text}"
    );
    assert_eq!(response_id(events.last().unwrap()), "resp-ws-b-1");
    assert_eq!(
        router.session_usage_provider("ws-switch").as_deref(),
        Some("route-b")
    );
    assert!(text.contains("hello from ws-b"), "{text}");
    assert!(!text.contains("ws-a"), "{text}");
    assert_eq!(upstream.requests(0), ["ws:ws-a", "http:ws-b"]);
    let ported = &upstream.since(1)[0].body;
    for field in ["previous_response_id", "generate", "type"] {
        assert!(ported.get(field).is_none(), "{field}: {ported}");
    }
    assert_eq!(ported["stream"], true);
    assert_eq!(ported["model"], model);
    let ported = ported.to_string();
    assert!(!ported.contains(&ciphertext("ws-a")), "{ported}");
    assert!(ported.contains("visible plan"), "{ported}");
    {
        let bindings = router.bindings.lock().unwrap();
        let binding = &bindings.routes["thread-id:ws-switch"];
        assert_eq!(binding.provider_id, "route-b");
        assert!(committed_by_failover(&bindings, Some(binding)));
    }
    let entries = cooldown_entries("ws-a");
    assert_eq!(entries.len(), 1, "{entries:?}");
    assert_eq!(entries[0]["hits"], 1);
    router.stop().await.unwrap();
    let items = logged_items(logs.path());
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(
        item.fallback_reason.as_deref(),
        Some("official_account_failover")
    );
    assert_eq!(item.official_account_id.as_deref(), Some("ws-b"));
    assert_eq!(item.status, "succeeded");
    let attempts: Vec<_> = item
        .upstream_attempts
        .iter()
        .map(|attempt| (attempt.transport, attempt.status_code, attempt.outcome))
        .collect();
    assert_eq!(
        attempts,
        [
            (
                UpstreamTransport::WebSocket,
                Some(429),
                AttemptOutcome::Rejected
            ),
            (
                UpstreamTransport::HttpSse,
                Some(200),
                AttemptOutcome::Succeeded
            )
        ]
    );
}

#[tokio::test]
async fn websocket_switch_moves_this_sockets_history_to_the_target_for_the_next_turn() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, turn| match account {
            "cont-a" if turn > 1 => vec![ws_quota(account)],
            _ => vec![completed_response(account, turn)],
        },
        |account, _, turn| match account {
            "cont-a" => quota_reply(account),
            _ => sse_success(account, turn),
        },
    );
    let (router, aliases, _) =
        official_router_with(&store, address, &["cont-a", "cont-b"], 1, None, true).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let a = aliases[0].as_str();
    let mut socket =
        connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", "ws-continue")])
            .await;
    let first = ws_turn(&mut socket, create(a, None, user_input("first"))).await;
    assert_eq!(response_id(&first), "resp-cont-a-1", "{first}");
    let switched = ws_turn(
        &mut socket,
        create(a, Some("resp-cont-a-1"), user_input("second")),
    )
    .await;
    assert_eq!(response_id(&switched), "resp-cont-b-1", "{switched}");
    // A is cooling now, and the thread continues on B from the history this socket moved.
    let continued = ws_turn(
        &mut socket,
        create(a, Some("resp-cont-b-1"), user_input("third")),
    )
    .await;
    assert_eq!(response_id(&continued), "resp-cont-b-2", "{continued}");
    socket.close(None).await.unwrap();
    assert_eq!(
        upstream.requests(0),
        ["ws:cont-a", "ws:cont-a", "http:cont-b", "ws:cont-b"]
    );
    let seen = upstream.since(0);
    assert_eq!(seen[1].connection, seen[0].connection);
    assert_eq!(seen[1].body["previous_response_id"], "resp-cont-a-1");
    // B receives the socket's whole history with A's reasoning reduced to its summary.
    let ported = seen[2].body.to_string();
    assert!(
        seen[2].body.get("previous_response_id").is_none(),
        "{ported}"
    );
    for expected in ["first", "plan from cont-a", "answer from cont-a", "second"] {
        assert!(ported.contains(expected), "{expected}: {ported}");
    }
    assert!(!ported.contains(&ciphertext("cont-a")), "{ported}");
    // The next turn reconnects to B with the history recorded under B.
    let resumed = seen[3].body.to_string();
    assert!(
        seen[3].body.get("previous_response_id").is_none(),
        "{resumed}"
    );
    for expected in [
        "first",
        "second",
        "plan from cont-b",
        "answer from cont-b",
        "third",
    ] {
        assert!(resumed.contains(expected), "{expected}: {resumed}");
    }
    assert!(!resumed.contains(&ciphertext("cont-a")), "{resumed}");
    router.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_switch_ports_the_sockets_history_into_the_collaboration_alias() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    // The upstream sees the reserved namespace only under its alias.
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, turn| match (account, turn) {
            ("alias-a", 1) => vec![json!({"type":"response.completed","response":{
            "id":"resp-alias-a-1","object":"response","status":"completed","output":[
                {"type":"function_call","id":"fc_collab","namespace":"agents",
                    "name":"followup_task","call_id":"call_collab",
                    "arguments":"{\"target\":\"worker\",\"message\":\"hi\"}"}
            ]}})],
            ("alias-a", _) => vec![ws_quota(account)],
            _ => vec![completed_response(account, turn)],
        },
        |account, _, turn| sse_success(account, turn),
    );
    let (router, aliases, _) =
        official_router_with(&store, address, &["alias-a", "alias-b"], 1, None, true).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let a = aliases[0].as_str();
    let tools = json!([{"type":"namespace","name":"collaboration","tools":[
        {"type":"function","name":"followup_task","parameters":{"type":"object","properties":{
            "target":{"type":"string"},"message":{"type":"string"}}}}]}]);
    let mut socket =
        connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", "ws-alias")])
            .await;
    let mut request = create(a, None, user_input("first"));
    request["tools"] = tools.clone();
    let first = ws_turn(&mut socket, request).await;
    // The client and this socket's history keep the call in Codex's own namespace.
    assert_eq!(
        first["response"]["output"][0]["namespace"], "collaboration",
        "{first}"
    );
    let mut request = create(
        a,
        Some("resp-alias-a-1"),
        json!([
            {"type":"function_call_output","call_id":"call_collab","output":"sent"},
            {"type":"message","role":"user","content":[{"type":"input_text","text":"second"}]}
        ]),
    );
    request["tools"] = tools;
    let switched = ws_turn(&mut socket, request).await;
    assert_eq!(response_id(&switched), "resp-alias-b-1", "{switched}");
    socket.close(None).await.unwrap();
    assert_eq!(
        upstream.requests(0),
        ["ws:alias-a", "ws:alias-a", "http:alias-b"]
    );
    // B gets the history expanded from this socket renamed into the alias, like the tools.
    let ported = &upstream.since(2)[0].body;
    let text = ported.to_string();
    let call = ported["input"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "function_call" && item["call_id"] == "call_collab")
        .unwrap_or_else(|| panic!("{text}"));
    assert_eq!(call["namespace"], "agents", "{text}");
    assert_eq!(ported["tools"][0]["name"], "agents", "{text}");
    assert!(!text.contains("\"collaboration\""), "{text}");
    router.stop().await.unwrap();
}

/// The marker of the test case a request belongs to, read from anywhere in its body.
fn case_of(body: &Value, cases: &[&'static str]) -> &'static str {
    let text = body.to_string();
    cases
        .iter()
        .copied()
        .find(|case| text.contains(case))
        .unwrap_or_default()
}

fn rejected_previous_response() -> Value {
    json!({"type":"error","status":400,"error":{
        "type":"invalid_request_error","code":"unsupported_persisted_item_context",
        "param":"previous_response_id","message":"Rustponses cannot replay persisted state"
    }})
}

#[tokio::test]
async fn persisted_context_resets_client_once_without_account_or_tool_replay() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let call =
        json!({"type":"custom_tool_call","name":"exec","call_id":"call-once","input":"fixture"});
    let result =
        json!({"type":"custom_tool_call_output","call_id":"call-once","output":"already done"});
    let output = call.clone();
    let upstream = MixedUpstream::serve(
        listener,
        move |account, _, turn| match turn {
            1 => vec![json!({"type":"response.completed","response":{
                "id":"resp-tool","status":"completed","output":[output]
            }})],
            2 => vec![
                json!({"type":"codex.rate_limits","rate_limits":{}}),
                rejected_previous_response(),
            ],
            4 => vec![rejected_previous_response()],
            _ => vec![completed_response(account, turn)],
        },
        |account, _, turn| sse_success(account, turn),
    );
    let (router, aliases, model) = official_router_with(
        &store,
        address,
        &["replay-a", "replay-b"],
        1,
        Some(logs.path()),
        true,
    )
    .await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let endpoint = router.endpoint();
    let mut socket =
        connect_router_websocket_with_headers(&endpoint, &[("session-id", "replay-test")]).await;
    let request = |prev: Option<&str>, items: Value| {
        let mut req = create(&aliases[0], prev, items);
        req["reasoning"] = json!({"effort":"max"});
        req
    };
    let first = ws_turn(&mut socket, request(None, user_input("task"))).await;
    assert_eq!(response_id(&first), "resp-tool");
    let mut delta = request(Some("resp-tool"), json!([result]));
    delta["stream_id"] = json!("stream-reset");
    let events = ws_events(&mut socket, delta.clone()).await;
    assert_eq!(events.len(), 2, "{events:?}");
    assert_eq!(events[0]["type"], "codex.rate_limits");
    let reset = &events[1];
    assert_eq!(reset["type"], "error", "{events:?}");
    assert_eq!(reset["error"]["code"], "previous_response_not_found");
    assert_eq!(reset["stream_id"], "stream-reset");
    assert_eq!(upstream.len(), 2);
    // A stale client resubmitting the rejected id must not cause an implicit HTTP replay.
    let stale = ws_turn(&mut socket, delta).await;
    assert_eq!(stale["type"], "response.failed", "{stale}");
    assert_eq!(upstream.len(), 2);
    let full = request(None, json!([user_input("task")[0], call, result]));
    let recovered = ws_turn(&mut socket, full.clone()).await;
    assert_eq!(response_id(&recovered), "resp-replay-a-3", "{recovered}");
    let seen = upstream.since(0);
    assert_eq!(seen[0].connection, seen[1].connection);
    assert_ne!(seen[1].connection, seen[2].connection);
    assert_eq!(seen[1].body["previous_response_id"], "resp-tool");
    assert!(seen[2].body.get("previous_response_id").is_none());
    assert_eq!(seen[2].body["input"], full["input"]);
    assert!(
        seen.iter()
            .all(|s| s.body["model"] == model && s.body["reasoning"]["effort"] == "max")
    );
    // A full request rejected with the same upstream error remains terminal.
    let terminal = ws_turn(&mut socket, full).await;
    assert_eq!(terminal["type"], "response.failed", "{terminal}");
    assert_eq!(upstream.requests(0), ["ws:replay-a"; 4]);
    socket.close(None).await.unwrap();
    router.stop().await.unwrap();
    assert!(
        fallback_reasons(logs.path())
            .iter()
            .any(|s| s == "websocket_full_input_requested")
    );
}

#[tokio::test]
async fn persisted_context_client_rebuild_follows_the_current_failover_account() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, turn| match (account, turn) {
            ("prior", _) => vec![ws_quota(account)],
            // An opaque item makes local HTTP replay unsafe. Only the client has the full input.
            ("current", 2) => vec![json!({"type":"response.completed","response":{
                "id":"resp-hidden","status":"completed","output":[
                    {"type":"reasoning","id":"rs_empty","summary":[]}
                ]
            }})],
            ("current", 3) => vec![rejected_previous_response()],
            _ => vec![completed_response(account, turn)],
        },
        |account, _, turn| sse_success(account, turn),
    );
    let (router, aliases, model) = official_router_with(
        &store,
        address,
        &["prior", "current", "spare"],
        0,
        None,
        true,
    )
    .await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let session = [("thread-id", "ws-rebuild-bound-account")];
    let endpoint = router.endpoint();
    let mut socket = connect_router_websocket_with_headers(&endpoint, &session).await;
    let a = &aliases[0];
    let switched = ws_turn(&mut socket, create(a, None, user_input("first"))).await;
    assert_eq!(response_id(&switched), "resp-current-1", "{switched}");
    let next = ws_turn(
        &mut socket,
        create(a, Some("resp-current-1"), user_input("second")),
    )
    .await;
    assert_eq!(response_id(&next), "resp-hidden", "{next}");
    let reset = ws_turn(
        &mut socket,
        create(a, Some("resp-hidden"), user_input("third")),
    )
    .await;
    assert_eq!(
        reset["error"]["code"], "previous_response_not_found",
        "{reset}"
    );
    socket.close(None).await.unwrap();
    let mut socket = connect_router_websocket_with_headers(&endpoint, &session).await;
    let mut full = user_input("first");
    full.as_array_mut().unwrap().extend([
        user_input("second")[0].clone(),
        user_input("third")[0].clone(),
    ]);
    let recovered = ws_turn(&mut socket, create(a, None, full.clone())).await;
    assert_eq!(response_id(&recovered), "resp-current-4", "{recovered}");
    assert_eq!(
        upstream.requests(0),
        [
            "ws:prior",
            "http:current",
            "ws:current",
            "ws:current",
            "ws:current"
        ]
    );
    let seen = upstream.since(0);
    assert_eq!(seen[3].body["previous_response_id"], "resp-hidden");
    assert!(seen[4].body.get("previous_response_id").is_none());
    assert_eq!(seen[4].body["input"], full);
    assert_eq!(seen[4].body["model"], model);
    socket.close(None).await.unwrap();
    router.stop().await.unwrap();
}

#[tokio::test]
async fn persisted_context_never_resets_after_execution_or_unknown_event() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, turn| {
            if turn % 2 == 1 {
                return vec![completed_response(account, turn)];
            }
            let mut rejection = rejected_previous_response();
            let prefix = match turn {
                2 => json!({"type":"response.created","response":{"id":"started"}}),
                4 => {
                    json!({"type":"response.output_item.added","item":{"type":"custom_tool_call","call_id":"call-started"}})
                }
                6 => json!({"type":"response.output_text.delta","delta":"partial"}),
                8 => json!({"type":"unknown.event"}),
                10 => json!({"type":"codex.rate_limits","usage":{"output_tokens":1}}),
                12 => {
                    rejection["item"] = json!({"type":"function_call"});
                    return vec![rejection];
                }
                14 => {
                    rejection["tool_calls"] = json!([{"id":"executed"}]);
                    return vec![rejection];
                }
                16 => {
                    rejection["response_id"] = json!("already-created");
                    return vec![rejection];
                }
                _ => unreachable!(),
            };
            vec![prefix, rejection]
        },
        |account, _, turn| sse_success(account, turn),
    );
    let (router, aliases, _) =
        official_router_with(&store, address, &["guard-a", "guard-b"], 1, None, true).await;
    let endpoint = router.endpoint();
    for case in 1..=8 {
        let mut socket = connect_router_websocket_with_headers(&endpoint, &[]).await;
        let first = ws_turn(&mut socket, create(&aliases[0], None, user_input("task"))).await;
        let rejected = ws_turn(
            &mut socket,
            create(&aliases[0], Some(&response_id(&first)), user_input("next")),
        )
        .await;
        assert_eq!(
            rejected["type"], "response.failed",
            "case {case}: {rejected}"
        );
        assert_eq!(upstream.len(), case * 2);
        socket.close(None).await.unwrap();
    }
    router.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_429s_after_any_event_or_without_own_quota_stay_and_match_observe() {
    const CASES: [&str; 9] = [
        "case-metadata",
        "case-created",
        "case-delta",
        "case-interrupt",
        "case-rate",
        "case-short-rate",
        "case-long-rate",
        "case-plan",
        "case-workspace",
    ];
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, body, turn| {
            if account != "stay-a" {
                return vec![completed_response(account, turn)];
            }
            let quota = ws_quota(account);
            match case_of(body, &CASES) {
                "case-metadata" => [
                    "keepalive",
                    "codex.rate_limits",
                    "response.rate_limits.updated",
                    "session.updated",
                ]
                .into_iter()
                .map(|ty| json!({"type":ty}))
                .chain([quota])
                .collect(),
                "case-created" => vec![
                    json!({"type":"response.created","response":{"id":"resp-stay","status":"in_progress","output":[]}}),
                    quota,
                ],
                "case-delta" => vec![
                    json!({"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"partial from stay-a"}),
                    quota,
                ],
                "case-interrupt" => vec![json!({"type":WAIT_FOR_CLIENT}), quota],
                "case-rate" => vec![json!({"type":"error","status":429,
                    "error":{"type":"rate_limited","message":"rate from stay-a"},
                    "headers":{"retry-after":"120"}})],
                // A rate limit never switches, however short or long it lasts.
                "case-short-rate" => vec![json!({"type":"error","status":429,
                    "error":{"type":"rate_limited","message":"short limit from stay-a"},
                    "headers":{"retry-after":"1"}})],
                "case-long-rate" => vec![json!({"type":"error","status":429,
                    "error":{"type":"rate_limited","message":"long limit from stay-a"},
                    "headers":{"retry-after":"2592000"}})],
                "case-plan" => vec![json!({"type":"error","status":429,
                    "error":{"type":"insufficient_quota","message":"plan from stay-a"}})],
                _ => vec![json!({"type":"error","status":429,
                    "error":{"type":"usage_limit_reached","message":"workspace from stay-a"},
                    "headers":{"x-codex-rate-limit-reached-type":"workspace_member_usage_limit_reached"}})],
            }
        },
        |account, _, turn| sse_success(account, turn),
    );
    let (router, aliases, _) = official_router_with(
        &store,
        address,
        &["stay-a", "stay-b"],
        1,
        Some(logs.path()),
        true,
    )
    .await;
    let endpoint = router.endpoint();
    for case in CASES {
        let mut outputs = Vec::new();
        for mode in [FailoverMode::Observe, FailoverMode::Switch] {
            account_cooldown::set_mode(mode);
            account_cooldown::clear_account("stay-a");
            let before = upstream.len();
            let mut socket = connect_router_websocket_with_headers(&endpoint, &[]).await;
            let request = create(&aliases[0], None, user_input(case));
            let events = if case == "case-interrupt" {
                socket
                    .send(WebSocketMessage::Text(request.to_string().into()))
                    .await
                    .unwrap();
                upstream.wait_for(before + 1).await;
                socket
                    .send(WebSocketMessage::Text(
                        json!({"type":"response.interrupt"}).to_string().into(),
                    ))
                    .await
                    .unwrap();
                next_events(&mut socket).await
            } else {
                ws_events(&mut socket, request).await
            };
            socket.close(None).await.unwrap();
            assert_eq!(events.last().unwrap()["type"], "response.failed", "{case}");
            assert_eq!(upstream.requests(before), ["ws:stay-a"], "{case} {mode:?}");
            outputs.push(stable_events(&events));
        }
        assert_eq!(outputs[0], outputs[1], "{case}");
    }
    router.stop().await.unwrap();
    let mut expected = vec!["official_account_failover_skip_downstream_started"; 4];
    expected.extend(["official_account_failover_skip_not_account_quota"; 5]);
    assert_eq!(fallback_reasons(logs.path()), expected);
}

/// One turn on a fresh socket, with the upstream requests it caused.
async fn fresh_ws_turn(
    endpoint: &RuntimeRouterEndpoint,
    upstream: &MixedUpstream,
    body: Value,
) -> (Vec<Value>, Vec<String>) {
    let before = upstream.len();
    let mut socket = connect_router_websocket_with_headers(endpoint, &[]).await;
    let events = ws_events(&mut socket, body).await;
    socket.close(None).await.unwrap();
    (events, upstream.requests(before))
}

#[tokio::test]
async fn given_up_websocket_switches_deliver_the_first_429_exactly_as_observe_does() {
    const CASES: [&str; 6] = [
        "case-excluded",
        "case-cooling",
        "case-portable",
        "case-large",
        "case-server",
        "case-limit",
    ];
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    // Candidates answer with a request id of their own, which the log must not keep.
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, _| vec![ws_quota(account)],
        |account, body, turn| match case_of(body, &CASES) {
            "case-server" => raw_reply(
                "500 Internal Server Error",
                "application/json",
                &format!("x-request-id: req-{account}\r\n"),
                &json!({"error":{"message":format!("server error from {account}")}}).to_string(),
            ),
            "case-limit" => error_reply(
                &format!("x-request-id: req-{account}\r\n"),
                json!({"type":"usage_limit_reached","message":format!("quota from {account}")}),
            ),
            _ => sse_success(account, turn),
        },
    );
    let accounts = ["fid-a", "fid-b", "fid-c"];
    let (router, aliases, model) =
        official_router_with(&store, address, &accounts, 1, Some(logs.path()), true).await;
    let endpoint = router.endpoint();
    let route_b = official_route_of(&router, "fid-b");
    let route_c = official_route_of(&router, "fid-c");
    for case in CASES {
        let mut input = user_input(case);
        match case {
            // Encrypted tool declarations can only be read by the account that issued them.
            "case-portable" => input.as_array_mut().unwrap().insert(
                0,
                json!({"type":"additional_tools","role":"developer",
                    "tools":[{"type":"function","name":"lookup","encrypted_content":"tools-from-a"}]}),
            ),
            "case-large" => input.as_array_mut().unwrap().push(json!({"type":"message",
                "role":"user","content":[{"type":"input_text",
                    "text":"x".repeat(MAX_FAILOVER_SNAPSHOT_BYTES + 1024)}]})),
            _ => {}
        }
        let mut request = create(&aliases[0], None, input);
        request["stream_id"] = json!("fid-stream");
        let mut outputs = Vec::new();
        for mode in [FailoverMode::Observe, FailoverMode::Switch] {
            let excluded = if case == "case-excluded" && mode == FailoverMode::Switch {
                BTreeSet::from(["fid-b".to_owned(), "fid-c".to_owned()])
            } else {
                BTreeSet::new()
            };
            account_cooldown::set_settings(mode, excluded);
            for account in accounts {
                account_cooldown::clear_account(account);
            }
            if case == "case-cooling" && mode == FailoverMode::Switch {
                exhaust_quota(&route_b, &model);
                exhaust_quota(&route_c, &model);
            }
            let (events, requests) = fresh_ws_turn(&endpoint, &upstream, request.clone()).await;
            let terminal = events.last().unwrap();
            assert_eq!(terminal["type"], "response.failed", "{case} {mode:?}");
            assert_eq!(terminal["stream_id"], "fid-stream", "{case} {mode:?}");
            let expected: &[&str] = match (mode, case) {
                (FailoverMode::Switch, "case-server") => &["ws:fid-a", "http:fid-b"],
                (FailoverMode::Switch, "case-limit") => &["ws:fid-a", "http:fid-b", "http:fid-c"],
                _ => &["ws:fid-a"],
            };
            assert_eq!(requests, expected, "{case} {mode:?}");
            // The replay never records the first account's cooldown a second time.
            let entries = cooldown_entries("fid-a");
            assert_eq!(entries.len(), 1, "{case} {mode:?}: {entries:?}");
            assert_eq!(entries[0]["hits"], 1, "{case} {mode:?}");
            outputs.push(stable_events(&events));
        }
        assert_eq!(outputs[0], outputs[1], "{case}");
    }
    router.stop().await.unwrap();
    let items = logged_items(logs.path());
    let skipped: Vec<_> = items
        .iter()
        .filter(|item| item.fallback_reason.is_some())
        .collect();
    // The log points back at the first account in every case.
    assert!(
        skipped
            .iter()
            .all(|item| item.official_account_id.as_deref() == Some("fid-a"))
    );
    assert_eq!(
        fallback_reasons(logs.path()),
        [
            "official_account_failover_skip_attempt_limit_reached",
            "official_account_failover_skip_body_too_large",
            "official_account_failover_skip_candidate_unavailable",
            "official_account_failover_skip_context_not_portable",
            "official_account_failover_skip_no_available_candidate",
            "official_account_failover_skip_no_available_candidate",
        ]
    );
    // After candidates were sent, their attempts end first with their own status (an ended
    // attempt with an HTTP error is logged as rejected); the request then reports the first
    // account's 429 without any candidate's request id.
    let attempts = |reason: &str| {
        let item = skipped
            .iter()
            .find(|item| item.fallback_reason.as_deref() == Some(reason))
            .unwrap_or_else(|| panic!("missing {reason}"));
        assert_eq!(item.upstream_status_code, Some(429), "{reason}");
        assert_eq!(item.upstream_request_id, None, "{reason}");
        item.upstream_attempts
            .iter()
            .map(|attempt| (attempt.transport, attempt.status_code, attempt.outcome))
            .collect::<Vec<_>>()
    };
    let rejected = |transport, status| (transport, Some(status), AttemptOutcome::Rejected);
    let ws_429 = rejected(UpstreamTransport::WebSocket, 429);
    assert_eq!(
        attempts("official_account_failover_skip_candidate_unavailable"),
        [ws_429, rejected(UpstreamTransport::HttpSse, 500)]
    );
    assert_eq!(
        attempts("official_account_failover_skip_attempt_limit_reached"),
        [
            ws_429,
            rejected(UpstreamTransport::HttpSse, 429),
            rejected(UpstreamTransport::HttpSse, 429)
        ]
    );
}

/// One downstream WebSocket turn run on `server`, with the events the client receives.
async fn server_ws_turn(server: &RouterServer, request_id: &str, body: Value) -> Vec<Value> {
    server_ws_turn_with_headers(server, request_id, body, Vec::new()).await
}

async fn server_ws_turn_with_headers(
    server: &RouterServer,
    request_id: &str,
    body: Value,
    headers: Vec<(String, String)>,
) -> Vec<Value> {
    let (socket, mut peer) = local_websocket_pair().await;
    let mut downstream = WebSocketResponsesDownstream::new(socket);
    let request = HttpRequest {
        method: "POST".into(),
        path: "/v1/responses".into(),
        headers,
        body: Vec::new(),
        _body_budget_permit: None,
    };
    ROUTER_REQUEST_ID
        .scope(
            request_id.to_owned(),
            server.proxy_parsed_responses(
                request,
                body,
                None,
                None,
                ResponsesRequestKind::Create,
                &mut downstream,
            ),
        )
        .await
        .unwrap();
    next_events(&mut peer).await
}

#[tokio::test]
async fn returning_to_an_official_endpoint_without_a_managed_identity_still_strips_ciphertext() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = WsUpstream::serve(listener);
    let (router, alias, _, model, route_a) = official_websocket_router(&store, address).await;
    let (config, _, _) = router_config(format!("http://{address}/v1"));
    // This server uses a nonexistent test login file. The legacy endpoint takes the
    // fixture identity from the request, while managed endpoints use their fixture store.
    let mut server = crate::local_router::lifecycle_tests::test_server(&config);
    server.snapshot = Arc::clone(&router.snapshot);
    let headers = vec![
        ("thread-id".into(), "ledger-legacy".into()),
        ("authorization".into(), "Bearer test-legacy".into()),
        (CHATGPT_ACCOUNT_ID_HEADER.into(), "ledger-legacy".into()),
    ];
    account_cooldown::set_mode(FailoverMode::Switch);
    exhaust_quota(&route_a, &model);
    let events = server_ws_turn_with_headers(
        &server,
        "ledger-legacy-switch",
        turn(&alias, user_input("switch"), true),
        headers.clone(),
    )
    .await;
    assert!(response_id(events.last().unwrap()).starts_with("resp-guard-b-"));
    {
        let mut snapshot = server.snapshot.write().unwrap();
        let route = Arc::make_mut(
            Arc::make_mut(&mut snapshot)
                .routes
                .get_mut(&route_a.provider_id)
                .unwrap(),
        );
        route.official_auth = None;
        assert!(route.is_official_responses_endpoint());
    }
    account_cooldown::set_mode(FailoverMode::Off);
    let events = server_ws_turn_with_headers(
        &server,
        "ledger-legacy-return",
        turn(
            &alias,
            reasoning_history(&["guard-b", "ledger-legacy-unknown"]),
            true,
        ),
        headers,
    )
    .await;
    assert!(response_id(events.last().unwrap()).starts_with("resp-ledger-legacy-"));
    let seen = upstream.since(0);
    assert_eq!(seen.len(), 2);
    assert_reasoning_history(
        &seen[1].body,
        &[("guard-b", false), ("ledger-legacy-unknown", false)],
    );
    router.stop().await.unwrap();
}

#[tokio::test]
async fn a_websocket_switch_without_budget_for_the_staged_history_keeps_the_first_429() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, _| vec![ws_quota(account)],
        |account, _, turn| sse_success(account, turn),
    );
    let (router, aliases, _) = official_router_with(
        &store,
        address,
        &["stage-a", "stage-b"],
        1,
        Some(logs.path()),
        true,
    )
    .await;
    // Turns run on a server whose request body budget the test sets; the router supplies the
    // official snapshot and the request log.
    let (config, _, _) = router_config(format!("http://{address}/v1"));
    let mut server = crate::local_router::lifecycle_tests::test_server(&config);
    *server.snapshot.write().unwrap() = Arc::clone(&router.snapshot.read().unwrap());
    server.request_log = Arc::clone(&router.request_log);
    let mut turns = Vec::new();
    // A small body takes one budget unit for the retained copy and one for porting; the
    // history staged for the target takes a third.
    for (mode, permits, request_id) in [
        (FailoverMode::Observe, 2, "stage-observe"),
        (FailoverMode::Switch, 2, "stage-short"),
        (FailoverMode::Switch, 3, "stage-enough"),
    ] {
        account_cooldown::set_mode(mode);
        account_cooldown::clear_account("stage-a");
        server.request_body_budget = Arc::new(Semaphore::new(permits));
        let before = upstream.len();
        let body = json!({"model":aliases[0],"input":user_input("staged")});
        let events = server_ws_turn(&server, request_id, body).await;
        // Every reservation of the turn is returned.
        assert_eq!(
            server.request_body_budget.available_permits(),
            permits,
            "{request_id}"
        );
        let expected: &[&str] = match permits {
            2 => &["ws:stage-a"],
            _ => &["ws:stage-a", "http:stage-b"],
        };
        assert_eq!(upstream.requests(before), expected, "{request_id}");
        let entries = cooldown_entries("stage-a");
        assert_eq!(entries.len(), 1, "{request_id}: {entries:?}");
        assert_eq!(entries[0]["hits"], 1, "{request_id}");
        turns.push(events);
    }
    // Without budget for the staged history the client receives exactly what observe delivers.
    assert_eq!(turns[1].last().unwrap()["type"], "response.failed");
    assert_eq!(stable_events(&turns[0]), stable_events(&turns[1]));
    assert_eq!(response_id(turns[2].last().unwrap()), "resp-stage-b-1");
    router.stop().await.unwrap();
    assert_eq!(
        fallback_reasons(logs.path()),
        [
            "official_account_failover",
            "official_account_failover_skip_body_too_large"
        ]
    );
}

#[tokio::test]
async fn websocket_switches_without_candidates_or_with_a_rejected_siwc_candidate_keep_the_429() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, _| vec![ws_quota(account)],
        |account, _, _| {
            let error = json!({"error":{"message":format!("auth error from {account}")}});
            raw_reply(
                "401 Unauthorized",
                "application/json",
                "",
                &error.to_string(),
            )
        },
    );
    // A single official account has no candidate at all.
    let (router, aliases, _) =
        official_router_with(&store, address, &["solo-a"], 0, None, true).await;
    let mut outputs = Vec::new();
    for mode in [FailoverMode::Observe, FailoverMode::Switch] {
        account_cooldown::set_mode(mode);
        account_cooldown::clear_account("solo-a");
        let request = create(&aliases[0], None, user_input("alone"));
        let (events, requests) = fresh_ws_turn(&router.endpoint(), &upstream, request).await;
        assert_eq!(requests, ["ws:solo-a"]);
        outputs.push(stable_events(&events));
    }
    assert_eq!(outputs[0], outputs[1]);
    router.stop().await.unwrap();

    // A SIWC candidate's 401 is still observed while the first account's 429 is delivered.
    let (router, aliases, _) =
        official_router_with(&store, address, &["ws-siwc-a", "ws-siwc-b"], 1, None, true).await;
    {
        let mut guard = router.snapshot.write().unwrap();
        for route in Arc::make_mut(&mut guard).routes.values_mut() {
            let route = Arc::make_mut(route);
            let account = account_id(route).to_owned();
            route.official_auth = Some(siwc_auth(dir.path(), &account));
            assert!(route.uses_siwc() && route.supports_websockets);
        }
    }
    let mut outputs = Vec::new();
    for mode in [FailoverMode::Observe, FailoverMode::Switch] {
        account_cooldown::set_mode(mode);
        account_cooldown::clear_account("ws-siwc-a");
        let request = create(&aliases[0], None, user_input("siwc"));
        let (events, requests) = fresh_ws_turn(&router.endpoint(), &upstream, request).await;
        let expected: &[&str] = match mode {
            FailoverMode::Switch => &["ws:ws-siwc-a", "http:ws-siwc-b"],
            _ => &["ws:ws-siwc-a"],
        };
        assert_eq!(requests, expected, "{mode:?}");
        outputs.push(stable_events(&events));
    }
    assert_eq!(outputs[0], outputs[1]);
    assert_eq!(candidate_rejections("ws-siwc-b"), [401]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn a_given_up_websocket_switch_keeps_the_sockets_history_for_either_account() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, body, turn| {
            if account == "keep-a" && body.to_string().contains("second") {
                vec![ws_quota(account)]
            } else {
                vec![completed_response(account, turn)]
            }
        },
        |account, _, _| {
            let error = json!({"error":{"message":format!("server error from {account}")}});
            raw_reply(
                "500 Internal Server Error",
                "application/json",
                "",
                &error.to_string(),
            )
        },
    );
    let (router, aliases, _) =
        official_router_with(&store, address, &["keep-a", "keep-b"], 1, None, true).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let a = aliases[0].as_str();
    for release in [true, false] {
        account_cooldown::clear_account("keep-a");
        let thread = format!("keep-{release}");
        let mut socket =
            connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", &thread)])
                .await;
        let first = ws_turn(&mut socket, create(a, None, user_input("first"))).await;
        let source = response_id(&first);
        assert!(source.starts_with("resp-keep-a-"), "{first}");
        // B fails, so the client receives A's 429 and retries from the same response.
        let failed = ws_turn(
            &mut socket,
            create(a, Some(source.as_str()), user_input("second")),
        )
        .await;
        assert_eq!(failed["type"], "response.failed", "{failed}");
        if release {
            account_cooldown::clear_account("keep-a");
        }
        let before = upstream.len();
        let retried = ws_turn(
            &mut socket,
            create(a, Some(source.as_str()), user_input("third")),
        )
        .await;
        assert_eq!(retried["type"], "response.completed", "{retried}");
        socket.close(None).await.unwrap();
        let seen = upstream.since(before);
        assert_eq!(seen.len(), 1);
        assert!(seen[0].websocket);
        let text = seen[0].body.to_string();
        assert!(seen[0].body.get("previous_response_id").is_none(), "{text}");
        assert!(text.contains("first") && text.contains("third"), "{text}");
        assert!(text.contains("answer from keep-a"), "{text}");
        assert!(!text.contains("second"), "{text}");
        if release {
            // Back on A, the socket reconnects with A's own history.
            assert_eq!(seen[0].account, "keep-a");
            assert!(text.contains(&ciphertext("keep-a")), "{text}");
        } else {
            // A is still cooling: the same history is expanded for B before sending.
            assert_eq!(seen[0].account, "keep-b");
            assert!(!text.contains(&ciphertext("keep-a")), "{text}");
        }
    }
    router.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_requests_over_http_switch_in_the_same_turn_and_continue_on_the_target() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, turn| vec![completed_response(account, turn)],
        |account, _, turn| match account {
            "http-a" => quota_reply(account),
            _ => sse_success(account, turn),
        },
    );
    // These routes do not support upstream WebSockets, so every turn falls back to HTTP.
    let (router, aliases, _) =
        official_router_with(&store, address, &["http-a", "http-b"], 1, None, false).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let a = aliases[0].as_str();
    let mut socket =
        connect_router_websocket_with_headers(&router.endpoint(), &[("thread-id", "ws-http")])
            .await;
    let switched = ws_turn(&mut socket, create(a, None, user_input("first"))).await;
    assert_eq!(response_id(&switched), "resp-http-b-1", "{switched}");
    assert_eq!(upstream.requests(0), ["http:http-a", "http:http-b"]);
    {
        let bindings = router.bindings.lock().unwrap();
        let binding = &bindings.routes["thread-id:ws-http"];
        assert_eq!(binding.provider_id, "route-b");
        assert!(committed_by_failover(&bindings, Some(binding)));
    }
    let continued = ws_turn(
        &mut socket,
        create(a, Some("resp-http-b-1"), user_input("second")),
    )
    .await;
    assert_eq!(response_id(&continued), "resp-http-b-2", "{continued}");
    let seen = upstream.since(2);
    assert_eq!(upstream.requests(2), ["http:http-b"]);
    let text = seen[0].body.to_string();
    assert!(seen[0].body.get("previous_response_id").is_none(), "{text}");
    for expected in ["first", "answer from http-b", "second"] {
        assert!(text.contains(expected), "{expected}: {text}");
    }
    // A warm-up is still answered locally without any upstream request.
    let mut warmup = create(a, None, user_input("warm"));
    warmup["generate"] = json!(false);
    let warmed = ws_turn(&mut socket, warmup).await;
    assert_eq!(warmed["type"], "response.completed", "{warmed}");
    assert_eq!(warmed["response"]["output"], json!([]));
    assert_eq!(upstream.len(), 3);
    socket.close(None).await.unwrap();
    router.stop().await.unwrap();
}

/// A 2xx stream that ends without completing: a `response.failed` event, or a body cut off
/// before its declared length.
fn failing_stream(account: &str, failure: &str) -> String {
    let id = format!("resp-{account}-1");
    let created = json!({"type":"response.created","response":{"id":id,"object":"response","status":"in_progress","output":[]}});
    if failure == "failed" {
        return sse_reply(&[
            created,
            json!({"type":"response.failed","response":{"id":id,"object":"response",
                "status":"failed","output":[],
                "error":{"code":"server_error","message":format!("stream failed on {account}")}}}),
        ]);
    }
    let body = format!("data: {created}\n\n");
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len() + 4096
    )
}

#[tokio::test]
async fn a_target_failing_after_its_2xx_lets_the_retry_skip_the_cooling_first_account() {
    let _mode = ModeGuard::new().await;
    // With upstream WebSockets the switch starts from the first event's 429; without them,
    // from the HTTP fallback of the downstream WebSocket request.
    for websockets in [true, false] {
        for failure in ["failed", "cut"] {
            let case = format!("websockets={websockets} {failure}");
            let dir = tempfile::tempdir().unwrap();
            let store = OfficialAccountStore::new(dir.path());
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let address = listener.local_addr().unwrap();
            let upstream = MixedUpstream::serve(
                listener,
                |account, _, turn| match account {
                    "roll-a" if turn > 1 => vec![ws_quota(account)],
                    _ => vec![completed_response(account, turn)],
                },
                move |account, _, turn| match (account, turn) {
                    ("roll-a", 1) => sse_success(account, turn),
                    ("roll-a", _) => quota_reply(account),
                    ("roll-b", 1) => failing_stream(account, failure),
                    _ => sse_success(account, turn),
                },
            );
            for account in ["roll-a", "roll-b"] {
                account_cooldown::clear_account(account);
            }
            let (router, aliases, _) =
                official_router_with(&store, address, &["roll-a", "roll-b"], 1, None, websockets)
                    .await;
            account_cooldown::set_mode(FailoverMode::Switch);
            let a = aliases[0].as_str();
            let mut socket = connect_router_websocket_with_headers(
                &router.endpoint(),
                &[("thread-id", "ws-rollback")],
            )
            .await;
            let first = ws_turn(&mut socket, create(a, None, user_input("first"))).await;
            assert_eq!(response_id(&first), "resp-roll-a-1", "{case}: {first}");
            // A's quota moves the turn to B, whose stream fails after its 2xx.
            let failed = ws_turn(
                &mut socket,
                create(a, Some("resp-roll-a-1"), user_input("second")),
            )
            .await;
            assert_eq!(failed["type"], "response.failed", "{case}: {failed}");
            assert!(
                !failed.to_string().contains("quota from"),
                "{case}: {failed}"
            );
            // The retry from A's last response still expands from this socket's history and
            // moves to B before sending; the cooling A gets no further request.
            let retried = ws_turn(
                &mut socket,
                create(a, Some("resp-roll-a-1"), user_input("second")),
            )
            .await;
            assert_eq!(response_id(&retried), "resp-roll-b-2", "{case}: {retried}");
            socket.close(None).await.unwrap();
            let transport = if websockets { "ws" } else { "http" };
            assert_eq!(
                upstream.requests(0),
                [
                    format!("{transport}:roll-a"),
                    format!("{transport}:roll-a"),
                    "http:roll-b".to_owned(),
                    format!("{transport}:roll-b"),
                ],
                "{case}"
            );
            let resent = &upstream.since(3)[0].body;
            let text = resent.to_string();
            assert!(
                resent.get("previous_response_id").is_none(),
                "{case}: {text}"
            );
            for expected in ["first", "answer from roll-a", "second"] {
                assert!(text.contains(expected), "{case} {expected}: {text}");
            }
            assert!(!text.contains(&ciphertext("roll-a")), "{case}: {text}");
            router.stop().await.unwrap();
        }
    }
}

#[tokio::test]
async fn deferred_bindings_of_new_threads_survive_concurrent_binding_writes() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let shared: Arc<std::sync::OnceLock<Arc<Mutex<RouteBindings>>>> = Arc::default();
    let other = Arc::clone(&shared);
    let upstream = Upstream::serve(listener, move |account, body| {
        // Another thread writes its binding while this response is outstanding.
        other.get().unwrap().lock().unwrap().remember(
            &[format!("thread-id:other-{account}")],
            "route-a",
            true,
        );
        if account == "bind-a" && body["input"] == "quota" {
            quota_reply(account)
        } else {
            success_reply(account, body)
        }
    });
    let (router, aliases, _) =
        official_router(&store, address, &["bind-a", "bind-b"], 1, None).await;
    shared.set(Arc::clone(&router.bindings)).unwrap();
    account_cooldown::set_mode(FailoverMode::Switch);
    for (input, thread, provider, marked) in [
        ("quota", "switched", "route-b", true),
        ("hello", "stayed", "route-a", false),
    ] {
        account_cooldown::clear_account("bind-a");
        let response = test_http_client()
            .post(format!("{}/responses", router.endpoint().base_url))
            .bearer_auth(&router.endpoint().token)
            .header("thread-id", thread)
            .json(&turn(&aliases[0], json!(input), false))
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{thread}");
        let bindings = router.bindings.lock().unwrap();
        let binding = &bindings.routes[&format!("thread-id:{thread}")];
        assert_eq!(binding.provider_id, provider, "{thread}");
        assert_eq!(
            committed_by_failover(&bindings, Some(binding)),
            marked,
            "{thread}"
        );
    }
    assert_eq!(upstream.accounts(), ["bind-a", "bind-b", "bind-a"]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_turn_state_stays_with_its_issuer_across_a_same_turn_switch() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = MixedUpstream::serve(
        listener,
        |account, _, turn| {
            let metadata = |token: &str| json!({"type":"response.metadata","headers":{"x-codex-turn-state":token}});
            match (account, turn) {
                ("ts-a", 1) => vec![metadata("token-a"), completed_response(account, turn)],
                ("ts-a", _) => vec![ws_quota(account)],
                ("ts-b", 2) => vec![metadata("token-b"), completed_response(account, turn)],
                _ => vec![completed_response(account, turn)],
            }
        },
        |account, _, turn| match account {
            "ts-a" => quota_reply(account),
            _ => sse_success(account, turn),
        },
    );
    let (router, aliases, _) =
        official_router_with(&store, address, &["ts-a", "ts-b"], 1, None, true).await;
    account_cooldown::set_mode(FailoverMode::Switch);
    let a = aliases[0].as_str();
    let mut socket = connect_router_websocket_with_headers(
        &router.endpoint(),
        &[("thread-id", "turn-state"), (TURN_STATE, "token-a")],
    )
    .await;
    let carrying = |previous: Option<&str>, text: &str, token: &str| {
        let mut body = create(a, previous, user_input(text));
        body["client_metadata"] = json!({"x-codex-turn-state": token});
        body
    };
    let first = ws_turn(&mut socket, carrying(None, "first", "token-a")).await;
    assert_eq!(response_id(&first), "resp-ts-a-1", "{first}");
    let switched = ws_turn(
        &mut socket,
        carrying(Some("resp-ts-a-1"), "second", "token-a"),
    )
    .await;
    assert_eq!(response_id(&switched), "resp-ts-b-1", "{switched}");
    // B issues its own token over its upstream WebSocket.
    let issued = ws_turn(
        &mut socket,
        carrying(Some("resp-ts-b-1"), "third", "token-a"),
    )
    .await;
    assert_eq!(response_id(&issued), "resp-ts-b-2", "{issued}");
    let kept = ws_turn(
        &mut socket,
        carrying(Some("resp-ts-b-2"), "fourth", "token-b"),
    )
    .await;
    assert_eq!(response_id(&kept), "resp-ts-b-3", "{kept}");
    socket.close(None).await.unwrap();
    assert_eq!(
        upstream.requests(0),
        ["ws:ts-a", "ws:ts-a", "http:ts-b", "ws:ts-b", "ws:ts-b"]
    );
    let seen = upstream.since(0);
    let body_token = |index: usize| {
        seen[index]
            .body
            .pointer("/client_metadata/x-codex-turn-state")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    // A receives its own token in the handshake and in the request body.
    assert_eq!(seen[0].turn_state.as_deref(), Some("token-a"));
    assert_eq!(body_token(1).as_deref(), Some("token-a"));
    // Neither B's HTTP retry nor B's upstream WebSocket receives A's token.
    assert_eq!(seen[2].turn_state, None);
    assert_eq!(body_token(2), None);
    assert_eq!(seen[3].turn_state, None);
    assert_eq!(body_token(3), None);
    // The token B issued in a WebSocket event stays with B during the automatic switch.
    assert_eq!(body_token(4).as_deref(), Some("token-b"));
    router.stop().await.unwrap();
}

#[tokio::test]
async fn a_refused_return_from_an_automatic_switch_is_marked_in_every_mode() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, success_reply);
    let (router, aliases, model) =
        official_router(&store, address, &["back-a", "back-b"], 1, Some(logs.path())).await;
    // Official endpoints take the replay path that ports the first request back; nothing is
    // sent in this test, and the dead proxy keeps any mistake away from the real service.
    let snapshot = {
        let mut guard = router.snapshot.write().unwrap();
        for route in Arc::make_mut(&mut guard).routes.values_mut() {
            let route = Arc::make_mut(route);
            route.upstream_url = Ok("https://chatgpt.com/backend-api/codex/responses".into());
            route.upstream_proxy = Some("http://127.0.0.1:9".into());
            assert!(route.is_official_responses_endpoint());
        }
        Arc::clone(&guard)
    };
    let target = snapshot
        .target_for_route_model("route-b", &model, &model)
        .unwrap();
    let keys = ["session-id:refused-return".to_owned()];
    {
        let mut bindings = router.bindings.lock().unwrap();
        bindings.remember_resolved(&keys, &target, true, false, None);
        let generation = bindings.routes[&keys[0]].generation;
        let stored = &mut *bindings;
        stored.failover.remember(vec![generation], &stored.routes);
    }
    let body = turn(
        &aliases[0],
        json!([{"type":"item_reference","id":"msg_prior"},{"type":"message","role":"user","content":"hi"}]),
        false,
    );
    for mode in [FailoverMode::Off, FailoverMode::Switch] {
        account_cooldown::set_mode(mode);
        let (status, text) =
            send_turn(&router.endpoint(), &body, Some("refused-return"), None).await;
        assert_eq!(status, 400, "{mode:?}: {text}");
        assert!(text.contains("context_not_portable"), "{text}");
    }
    assert!(upstream.accounts().is_empty());
    router.stop().await.unwrap();
    assert_eq!(
        fallback_reasons(logs.path()),
        ["official_account_failover_skip_context_not_portable"; 2]
    );
}

#[tokio::test]
async fn a_websocket_return_without_the_sockets_own_history_is_marked_in_every_mode() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, success_reply);
    let (router, aliases, model) = official_router(
        &store,
        address,
        &["ws-back-a", "ws-back-b"],
        1,
        Some(logs.path()),
    )
    .await;
    // Official endpoints take the replay path that ports the first request back; nothing is
    // sent in this test, and the dead proxy keeps any mistake away from the real service.
    let snapshot = {
        let mut guard = router.snapshot.write().unwrap();
        for route in Arc::make_mut(&mut guard).routes.values_mut() {
            let route = Arc::make_mut(route);
            route.upstream_url = Ok("https://chatgpt.com/backend-api/codex/responses".into());
            route.upstream_proxy = Some("http://127.0.0.1:9".into());
            assert!(route.is_official_responses_endpoint());
        }
        Arc::clone(&guard)
    };
    let target = snapshot
        .target_for_route_model("route-b", &model, &model)
        .unwrap();
    let keys = ["session-id:refused-websocket".to_owned()];
    {
        let mut bindings = router.bindings.lock().unwrap();
        bindings.remember_resolved(&keys, &target, true, false, None);
        let generation = bindings.routes[&keys[0]].generation;
        let stored = &mut *bindings;
        stored.failover.remember(vec![generation], &stored.routes);
    }
    for mode in [FailoverMode::Off, FailoverMode::Switch] {
        account_cooldown::set_mode(mode);
        // A new socket never observed B's response, so it cannot port that history back.
        let mut socket = connect_router_websocket_with_headers(
            &router.endpoint(),
            &[("session-id", "refused-websocket")],
        )
        .await;
        let refused = ws_turn(
            &mut socket,
            create(&aliases[0], Some("resp-from-b"), user_input("back")),
        )
        .await;
        socket.close(None).await.unwrap();
        assert_eq!(refused["type"], "response.failed", "{mode:?}: {refused}");
        let text = refused.to_string();
        assert!(text.contains("context_not_portable"), "{mode:?}: {text}");
    }
    assert!(upstream.accounts().is_empty());
    router.stop().await.unwrap();
    assert_eq!(
        fallback_reasons(logs.path()),
        ["official_account_failover_skip_context_not_portable"; 2]
    );
}

#[tokio::test]
async fn complete_native_compaction_switches_automatically_and_returns_cleanly() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "cmp-a" && !body["input"].to_string().contains("\"return\"") {
            quota_reply(account)
        } else {
            success_reply(account, body)
        }
    });
    let (router, aliases, _) = official_router(&store, address, &["cmp-a", "cmp-b"], 1, None).await;
    let endpoint = router.endpoint();
    account_cooldown::set_mode(FailoverMode::Switch);
    let compacted = turn(
        &aliases[0],
        json!([
            {"type":"compaction","id":"cmp_1","encrypted_content":"opaque-native-compaction"},
            {"type":"message","role":"user","content":"continue"}
        ]),
        false,
    );
    // In-flight failover on A -> B preserves complete native compaction.
    let (status, text) = send_turn(&endpoint, &compacted, Some("cmp-session"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("resp_cmp-b"), "{text}");
    assert_eq!(upstream.accounts(), ["cmp-a", "cmp-b"]);
    // Pre-skip while A is cooling also moves straight to B.
    let (status, text) = send_turn(&endpoint, &compacted, Some("cmp-session"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("resp_cmp-b"), "{text}");
    assert_eq!(upstream.accounts(), ["cmp-a", "cmp-b", "cmp-b"]);
    // Once A recovers, returning to A with complete native compaction also succeeds.
    account_cooldown::clear_account("cmp-a");
    let return_body = turn(
        &aliases[0],
        json!([
            {"type":"compaction","id":"cmp_1","encrypted_content":"opaque-native-compaction"},
            {"type":"message","role":"user","content":"return"}
        ]),
        false,
    );
    let (status, text) = send_turn(&endpoint, &return_body, Some("cmp-session"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("resp_cmp-a"), "{text}");
    assert_eq!(upstream.accounts(), ["cmp-a", "cmp-b", "cmp-b", "cmp-a"]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn siwc_http_403_subscription_sharing_limit_switches_in_flight() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "siwc-403-a" {
            raw_reply(
                "403 Forbidden",
                "application/json",
                "",
                &json!({
                    "error": {
                        "type": "invalid_request_error",
                        "code": "subscription_sharing_usage_limit_exceeded",
                        "message": "The ChatGPT user has reached their Subscription Sharing usage limit."
                    }
                })
                .to_string(),
            )
        } else {
            success_reply(account, body)
        }
    });
    let (router, aliases, _) = official_router_with(
        &store,
        address,
        &["siwc-403-a", "siwc-403-b"],
        1,
        None,
        false,
    )
    .await;
    {
        let mut guard = router.snapshot.write().unwrap();
        for (provider, account) in [("route-a", "siwc-403-a"), ("route-b", "siwc-403-b")] {
            let route = Arc::make_mut(Arc::make_mut(&mut guard).routes.get_mut(provider).unwrap());
            route.official_auth = Some(siwc_auth(dir.path(), account));
            assert!(route.uses_siwc());
        }
    }
    account_cooldown::set_mode(FailoverMode::Switch);
    let endpoint = router.endpoint();
    let body = turn(&aliases[0], json!("hello"), false);
    let (status, text) = send_turn(&endpoint, &body, Some("siwc-403"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("resp_siwc-403-b"), "{text}");
    assert_eq!(upstream.accounts(), ["siwc-403-a", "siwc-403-b"]);
    assert_eq!(cooldown_kinds("siwc-403-a"), [json!("quota_exhausted")]);
    router.stop().await.unwrap();
}

#[tokio::test]
async fn siwc_subscription_sharing_limit_over_http_sse_cools_account_and_pre_skips_next_turn() {
    let _mode = ModeGuard::new().await;
    let dir = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Upstream::serve(listener, |account, body| {
        if account == "siwc-a" {
            sse_reply(&[json!({
                "type": "response.failed",
                "response": {
                    "id": "resp_siwc_limit",
                    "status": "failed",
                    "output": [],
                    "error": {
                        "type": "invalid_request_error",
                        "code": "subscription_sharing_usage_limit_exceeded",
                        "message": "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead."
                    }
                }
            })])
        } else {
            success_reply(account, body)
        }
    });
    let (router, aliases, _) = official_router_with(
        &store,
        address,
        &["siwc-a", "siwc-b"],
        1,
        Some(logs.path()),
        false,
    )
    .await;
    {
        let mut guard = router.snapshot.write().unwrap();
        for (provider, account) in [("route-a", "siwc-a"), ("route-b", "siwc-b")] {
            let route = Arc::make_mut(Arc::make_mut(&mut guard).routes.get_mut(provider).unwrap());
            route.official_auth = Some(siwc_auth(dir.path(), account));
            assert!(route.uses_siwc());
        }
    }
    account_cooldown::set_mode(FailoverMode::Switch);
    let endpoint = router.endpoint();
    let first = turn(&aliases[0], json!("hello"), true);
    let (status, text) = send_turn(&endpoint, &first, Some("siwc-sse"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("insufficient_quota"), "{text}");
    assert!(!text.contains("invalid_prompt"), "{text}");
    assert_eq!(cooldown_kinds("siwc-a"), [json!("quota_exhausted")]);

    // Next turn pre-skips the cooled SIWC account and succeeds on siwc-b.
    let second = turn(&aliases[0], json!("retry"), false);
    let (status, text) = send_turn(&endpoint, &second, Some("siwc-sse"), None).await;
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("resp_siwc-b"), "{text}");
    assert_eq!(upstream.accounts(), ["siwc-a", "siwc-b"]);
    router.stop().await.unwrap();
}
