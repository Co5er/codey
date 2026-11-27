use super::tests::{
    connect_router_websocket, connect_router_websocket_with_headers, router_config,
};
use super::*;

fn completed(id: &str, output: Value) -> Value {
    json!({"type":"response.completed","response":{"id":id,"status":"completed","output":output}})
}

async fn terminal(socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>) -> Value {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let message = socket.next().await.unwrap().unwrap();
            if let WebSocketMessage::Text(text) = message {
                let event: Value = serde_json::from_str(&text).unwrap();
                if responses_event_is_terminal(&event) || event["type"] == "error" {
                    return event;
                }
            }
        }
    })
    .await
    .unwrap()
}

async fn send(socket: &mut WebSocketStream<MaybeTlsStream<TcpStream>>, body: Value) -> Value {
    socket
        .send(WebSocketMessage::Text(body.to_string().into()))
        .await
        .unwrap();
    terminal(socket).await
}

fn fixture_auth(dir: &Path, account: &str) -> OfficialRouteAuth {
    let path = dir.join(format!("{account}.json"));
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
    std::fs::write(&path, serde_json::to_vec(&credential).unwrap()).unwrap();
    OfficialRouteAuth {
        account_id: account.into(),
        email: None,
        path: path.clone(),
        record_path: path.clone(),
        siwc_path: Some(path),
        accepts_incoming_authorization: false,
    }
}

async fn siwc_router(
    address: std::net::SocketAddr,
    dir: &Path,
    enabled: bool,
) -> (LocalRouter, String) {
    // Only loopback endpoints and synthetic credentials are used in these tests.
    let (mut config, provider, model) = router_config(format!("http://{address}/v1"));
    config.profiles[0].supports_websockets = enabled;
    let router = LocalRouter::start(&config).await.unwrap();
    let mut snapshot = RouterSnapshot::from_config(&config);
    let route = Arc::make_mut(snapshot.routes.get_mut(&provider).unwrap());
    route.official_account = true;
    route.official_auth = Some(fixture_auth(dir, "a"));
    *router.snapshot.write().unwrap() = Arc::new(snapshot);
    (router, model_alias(&provider, &model))
}

fn assert_siwc_headers(headers: &HeaderMap) {
    assert_eq!(headers[AUTHORIZATION], "Bearer siwc-token-a");
    for name in [
        "openai-beta",
        "originator",
        CHATGPT_ACCOUNT_ID_HEADER,
        "x-codex-turn-state",
    ] {
        assert!(!headers.contains_key(name), "unexpected header {name}");
    }
}

fn agent_report() -> Value {
    json!({"type":"agent_message","id":"amsg-report","author":"/root/worker","recipient":"/root",
        "content":[{"type":"input_text","text":"Message Type: FINAL_ANSWER\nPayload: preserved worker result"}]})
}

fn assert_agent_report_replayed(body: &Value) {
    let input = body["input"].as_array().unwrap();
    assert!(input.iter().all(|item| item["type"] != "agent_message"));
    let reports = input
        .iter()
        .filter(|item| {
            item.get("content")
                .and_then(Value::as_array)
                .is_some_and(|parts| {
                    parts
                        .iter()
                        .any(|part| part["text"] == agent_report()["content"][0]["text"])
                })
        })
        .collect::<Vec<_>>();
    assert_eq!(
        reports.len(),
        1,
        "worker result must be preserved exactly once"
    );
    assert_eq!(reports[0]["role"], "assistant");
    assert_eq!(reports[0]["type"], "message");
    assert!(
        reports[0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("/root/worker")
    );
    assert!(reports[0].get("id").is_none());
}

#[tokio::test]
#[allow(clippy::result_large_err)] // tungstenite 的握手回调固定使用 HTTP Response 错误类型。
async fn siwc_websocket_reuses_connection_and_restores_history_after_reconnect_and_http_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let call = json!({"type":"function_call","id":"fc1","call_id":"call1","name":"local","arguments":"{}"});
    let result = json!({"type":"function_call_output","call_id":"call1","output":"done"});
    let (closed_tx, closed_rx) = oneshot::channel();
    let output_call = call.clone();
    let expected_result = result.clone();
    let upstream = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws =
            tokio_tungstenite::accept_hdr_async(stream, |request: &WebSocketRequest, response| {
                assert_siwc_headers(request.headers());
                Ok(response)
            })
            .await
            .unwrap();
        for round in 0..2 {
            let WebSocketMessage::Text(text) = ws.next().await.unwrap().unwrap() else {
                panic!("expected create")
            };
            let body: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(body["type"], "response.create");
            assert_eq!(body["store"], false);
            assert!(body.get("stream").is_none());
            assert!(body.get("temperature").is_none());
            assert!(body.get("conversation").is_none());
            if round == 0 {
                assert!(body.get("previous_response_id").is_none());
                assert_agent_report_replayed(&body);
            } else {
                assert_eq!(body["previous_response_id"], "resp-first");
                assert_eq!(body["input"], json!([expected_result]));
            }
            ws.send(WebSocketMessage::Text(
                completed(
                    if round == 0 {
                        "resp-first"
                    } else {
                        "resp-second"
                    },
                    if round == 0 {
                        json!([output_call])
                    } else {
                        json!([])
                    },
                )
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        }
        ws.close(None).await.unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(5), ws.next()).await;
        closed_tx.send(()).unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        let WebSocketMessage::Text(text) = ws.next().await.unwrap().unwrap() else {
            panic!("expected restored create")
        };
        let body: Value = serde_json::from_str(&text).unwrap();
        assert!(body.get("previous_response_id").is_none());
        assert_agent_report_replayed(&body);
        let history = body["input"].as_array().unwrap();
        assert!(
            history
                .iter()
                .any(|item| item["content"] == "original task")
        );
        assert!(history.iter().any(|item| item == &output_call));
        assert!(history.iter().any(|item| item == &expected_result));
        ws.send(WebSocketMessage::Text(
            completed("resp-reconnected", json!([])).to_string().into(),
        ))
        .await
        .unwrap();
        let WebSocketMessage::Text(text) = ws.next().await.unwrap().unwrap() else {
            panic!("expected continuation")
        };
        let body: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(body["previous_response_id"], "resp-reconnected");
        ws.send(WebSocketMessage::Text(
            json!({"type":"error","error":{
                "type":"invalid_request_error", "code":"unsupported_persisted_item_context",
                "message":"Persisted context cannot be replayed"
            }})
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let (mut http, _) = listener.accept().await.unwrap();
        let request = read_http_request(&mut http).await.unwrap();
        assert_eq!(request.method, "POST");
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body["store"], false);
        assert_eq!(body["stream"], true);
        assert!(body.get("previous_response_id").is_none());
        assert!(body.get("temperature").is_none());
        assert_agent_report_replayed(&body);
        let history = body["input"].as_array().unwrap();
        assert!(history.iter().any(|item| item == &output_call));
        assert!(history.iter().any(|item| item == &expected_result));
        let response = format!("data: {}\n\n", completed("resp-http", json!([])));
        http.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
    });
    let (router, model) = siwc_router(address, dir.path(), true).await;
    let headers = [
        ("session-id", "siwc-ws-test"),
        ("originator", "codex"),
        ("x-codex-turn-state", "private"),
    ];
    let mut client = connect_router_websocket_with_headers(&router.endpoint(), &headers).await;
    let first = send(
        &mut client,
        json!({"type":"response.create","model":model,
            "input":[{"role":"user","content":"original task"},agent_report()], "temperature":1,
            "tools":[{"type":"function","name":"local","parameters":{"type":"object"}}]
        }),
    )
    .await;
    assert_eq!(first["response"]["id"], "resp-first", "{first}");
    let second = send(
        &mut client,
        json!({"type":"response.create","model":model,
        "previous_response_id":"resp-first","input":[result]}),
    )
    .await;
    assert_eq!(second["response"]["id"], "resp-second", "{second}");
    closed_rx.await.unwrap();
    client.close(None).await.unwrap();
    let mut client = connect_router_websocket_with_headers(&router.endpoint(), &headers).await;
    let restored = send(&mut client, json!({"type":"response.create","model":model,
        "previous_response_id":"resp-second","input":[{"role":"user","content":"after reconnect"}]})).await;
    assert_eq!(restored["response"]["id"], "resp-reconnected", "{restored}");
    let fallback = send(&mut client, json!({"type":"response.create","model":model,
        "previous_response_id":"resp-reconnected","input":[{"role":"user","content":"after rejection"}], "temperature":1})).await;
    assert_eq!(fallback["response"]["id"], "resp-http", "{fallback}");
    tokio::time::timeout(Duration::from_secs(8), upstream)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn siwc_websocket_handshake_rejection_falls_back_to_sanitized_http() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = read_http_request(&mut stream).await.unwrap();
        assert_eq!(request.method, "GET");
        stream
            .write_all(
                b"HTTP/1.1 426 Upgrade Required\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        drop(stream);
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = read_http_request(&mut stream).await.unwrap();
        assert_eq!(request.method, "POST");
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body["store"], false);
        assert_eq!(body["stream"], true);
        assert_agent_report_replayed(&body);
        for field in ["temperature", "conversation", "previous_response_id"] {
            assert!(body.get(field).is_none());
        }
        let response = format!("data: {}\n\n", completed("resp-fallback", json!([])));
        stream.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
    });
    let (router, model) = siwc_router(address, dir.path(), true).await;
    let mut client = connect_router_websocket(&router.endpoint()).await;
    let event = send(&mut client, json!({"type":"response.create","model":model,
        "input":[{"role":"user","content":"task"},agent_report()],"temperature":1,"conversation":"old","store":true})).await;
    assert_eq!(event["response"]["id"], "resp-fallback", "{event}");
    tokio::time::timeout(Duration::from_secs(8), upstream)
        .await
        .unwrap()
        .unwrap();
}

#[test]
fn siwc_websocket_identity_isolates_accounts_and_recovers_same_account_token_refresh() {
    let dir = tempfile::tempdir().unwrap();
    let (config, provider, model) = router_config("http://127.0.0.1:1/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let mut route = (*snapshot.routes[&provider]).clone();
    route.official_account = true;
    route.official_auth = Some(fixture_auth(dir.path(), "a"));
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer first"));
    let first = UpstreamWebSocketAuthIdentity::for_route(&route, &headers);
    let mut history = NativeResponsesHistory::default();
    history.prepare_for_route(
        &route,
        first,
        &mut json!({"model":model,"input":[{"role":"user","content":"task"}]}),
    );
    history.observe(&completed("resp-a", json!([])));
    headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer refreshed"));
    let refreshed = UpstreamWebSocketAuthIdentity::for_route(&route, &headers);
    assert_ne!(first.authorization, refreshed.authorization);
    assert_eq!(first.account_id, refreshed.account_id);
    assert!(!headers.contains_key(CHATGPT_ACCOUNT_ID_HEADER));
    let mut next = json!({"model":model,"previous_response_id":"resp-a","input":[{"role":"user","content":"continue"}]});
    let owner = history.prepare_for_route(&route, refreshed, &mut next);
    assert!(history.restore(owner, &mut next).unwrap());
    assert!(next.get("previous_response_id").is_none());
    assert_eq!(next["input"].as_array().unwrap().len(), 2);
    route.official_auth = Some(fixture_auth(dir.path(), "b"));
    let other = UpstreamWebSocketAuthIdentity::for_route(&route, &headers);
    assert_ne!(refreshed.account_id, other.account_id);
}

#[tokio::test]
async fn siwc_websocket_disabled_uses_http_without_a_handshake() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = read_http_request(&mut stream).await.unwrap();
        assert_eq!(request.method, "POST");
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(body["stream"], true);
        assert_eq!(body["store"], false);
        let response = format!("data: {}\n\n", completed("resp-disabled", json!([])));
        stream.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
    });
    let (router, model) = siwc_router(address, dir.path(), false).await;
    let mut client = connect_router_websocket(&router.endpoint()).await;
    let event = send(
        &mut client,
        json!({"type":"response.create","model":model,
        "input":[{"role":"user","content":"task"}]}),
    )
    .await;
    assert_eq!(event["response"]["id"], "resp-disabled", "{event}");
    tokio::time::timeout(Duration::from_secs(8), upstream)
        .await
        .unwrap()
        .unwrap();
}

#[test]
fn siwc_websocket_account_switch_expands_local_history_before_changing_identity() {
    let dir = tempfile::tempdir().unwrap();
    let (config, provider, model) = router_config("http://127.0.0.1:1/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let mut route = (*snapshot.routes[&provider]).clone();
    route.official_account = true;
    route.official_auth = Some(fixture_auth(dir.path(), "a"));
    let source = RouteBinding {
        provider_id: provider,
        generation: 1,
        upstream_model: model.clone(),
        context_config: Some(route.context_config),
        portable: false,
    };
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer account-a"));
    let mut history = NativeResponsesHistory::default();
    history.prepare_for_route(
        &route,
        UpstreamWebSocketAuthIdentity::for_route(&route, &headers),
        &mut json!({"model":model,"input":[{"role":"user","content":"original task"}]}),
    );
    history.observe(&completed("resp-account-a", json!([])));
    let mut next = json!({"model":model,"previous_response_id":"resp-account-a",
        "input":[{"role":"user","content":"resume"}]});
    assert!(
        history
            .restore_for_account_switch(&source, &mut next)
            .unwrap()
    );
    route.provider_id = "account-b".into();
    route.official_auth = Some(fixture_auth(dir.path(), "b"));
    headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer account-b"));
    let owner = history.prepare_for_route(
        &route,
        UpstreamWebSocketAuthIdentity::for_route(&route, &headers),
        &mut next,
    );
    assert!(!history.restore(owner, &mut next).unwrap());
    assert!(next.get("previous_response_id").is_none());
    assert_eq!(next["input"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn siwc_agent_message_http_reencodes_plain_and_compressed_requests() {
    for compressed in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let upstream = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut stream).await.unwrap();
            assert_eq!(request.method, "POST");
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_agent_report_replayed(&body);
            assert_eq!(body["store"], false);
            assert_eq!(body["stream"], true);
            let response = format!("data: {}\n\n", completed("resp-agent-http", json!([])));
            stream.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
        });
        let (router, model) = siwc_router(address, dir.path(), false).await;
        let endpoint = router.endpoint();
        let body = serde_json::to_vec(&json!({"model":model,"stream":true,"store":false,
            "input":[{"role":"user","content":"resume"},agent_report()]}))
        .unwrap();
        let mut request = reqwest::Client::new()
            .post(format!("{}/responses", endpoint.base_url))
            .bearer_auth(&endpoint.token)
            .header(CONTENT_TYPE, "application/json");
        if compressed {
            request = request
                .header(CONTENT_ENCODING, "zstd")
                .body(zstd::stream::encode_all(Cursor::new(body), 3).unwrap());
        } else {
            request = request.body(body);
        }
        let response = request
            .timeout(Duration::from_secs(8))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert!(response.text().await.unwrap().contains("resp-agent-http"));
        tokio::time::timeout(Duration::from_secs(8), upstream)
            .await
            .unwrap()
            .unwrap();
        router.stop().await.unwrap();
    }
}

#[tokio::test]
async fn siwc_agent_message_opaque_history_fails_before_ws_or_http_upstream() {
    use base64::Engine as _;
    let mut bytes = vec![0u8; 73];
    bytes[0] = 0x80;
    let opaque = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    for websocket in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let (router, model) =
            siwc_router(listener.local_addr().unwrap(), dir.path(), websocket).await;
        let mut client = connect_router_websocket(&router.endpoint()).await;
        let event = send(
            &mut client,
            json!({"type":"response.create","model":model,
            "input":[{"type":"agent_message","author":"/root/worker","recipient":"/root",
                "content":[{"type":"encrypted_content","encrypted_content":opaque}]}]}),
        )
        .await;
        assert!(responses_event_is_failure(&event), "{event}");
        assert!(
            event.to_string().contains("siwc_unsupported_agent_message"),
            "{event}"
        );
        assert!(!event.to_string().contains(&opaque));
        assert!(
            tokio::time::timeout(Duration::from_millis(150), listener.accept())
                .await
                .is_err()
        );
        client.close(None).await.unwrap();
        router.stop().await.unwrap();
    }
}
