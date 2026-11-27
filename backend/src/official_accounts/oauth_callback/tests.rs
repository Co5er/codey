use super::super::{
    LoginPhase, LoginSession, LoginSessions, OAUTH_REDIRECT_URI, SIWC_REDIRECT_URI, SiwcLoginPhase,
    SiwcLoginSession, SiwcLoginSessions,
};
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const STATE: &str = "test-state-not-a-real-authorization";
const CLIENT: &str = "oaiapp_test_client";

fn siwc_input() -> (CallbackInput, Receiver) {
    CallbackInput::new(
        STATE.to_string(),
        SIWC_REDIRECT_URI,
        Flow::Siwc { client_id: None },
    )
}

fn receipt(redirect: &str) -> String {
    format!("{redirect}?state={STATE}&code=test-code&client_id={CLIENT}")
}

#[tokio::test]
async fn both_flows_accept_full_receipts_without_a_listener() {
    for (redirect, flow) in [
        (OAUTH_REDIRECT_URI, Flow::Codex),
        (SIWC_REDIRECT_URI, Flow::Siwc { client_id: None }),
    ] {
        let (input, receiver) = CallbackInput::new(STATE.to_string(), redirect, flow);
        input.submit_url(&receipt(redirect)).unwrap();
        let values = input
            .complete(None, receiver, |params| async move { Ok(params) })
            .await
            .unwrap();
        assert_eq!(values["code"], "test-code");
        assert_eq!(values["client_id"], CLIENT);
    }
}

#[test]
fn rejects_wrong_address_state_and_duplicate_parameters_without_consuming() {
    let (input, mut receiver) = siwc_input();
    let good = receipt(SIWC_REDIRECT_URI);
    for invalid in [
        good.replace("127.0.0.1", "example.com"),
        good.replace("127.0.0.1", "localhost"),
        good.replace("http:", "https:"),
        good.replace(":1455/", ":1456/"),
        good.replace("/auth/callback", "/auth/callback-extra"),
        good.replace("127.0.0.1", "user@127.0.0.1"),
        format!("{good}#fragment"),
        good.replace(STATE, "different-session"),
        format!("{good}&state={STATE}"),
        format!("{good}&st%61te={STATE}"),
        format!("{good}&code=second"),
        format!("{good}&client_id={CLIENT}"),
        format!("{good}&error=access_denied"),
        format!("{SIWC_REDIRECT_URI}?state={STATE}"),
        "test-code".to_string(),
        " ".to_string(),
        format!("{good}\nignored"),
        "x".repeat(MAX_CALLBACK_REQUEST_BYTES + 1),
    ] {
        let message = input.submit_url(&invalid).unwrap_err().to_string();
        assert!(!message.contains("test-code"));
        assert!(!message.contains(STATE));
        assert!(receiver.try_recv().is_err());
    }
    input.submit_url(&good).unwrap();
    assert!(receiver.try_recv().is_ok());
}

#[tokio::test]
async fn preserves_url_encoding_and_allows_empty_error_alongside_code() {
    let (input, receiver) = siwc_input();
    input
        .submit_url(&format!(
            "{SIWC_REDIRECT_URI}?state={STATE}&code=a%2Bb%2Fc%3D&client_id={CLIENT}&error="
        ))
        .unwrap();
    let code = input
        .complete(None, receiver, |params| async move {
            Ok(params["code"].clone())
        })
        .await
        .unwrap();
    assert_eq!(code, "a+b/c=");
}

#[test]
fn requires_issued_client_for_registration_and_binds_reauthorization() {
    let (registration, mut receiver) = siwc_input();
    let no_client = format!("{SIWC_REDIRECT_URI}?state={STATE}&code=test-code");
    assert!(registration.submit_url(&no_client).is_err());
    registration
        .submit_url(&receipt(SIWC_REDIRECT_URI))
        .unwrap();
    assert!(receiver.try_recv().is_ok());

    let (reauthorization, mut receiver) = CallbackInput::new(
        STATE.to_string(),
        SIWC_REDIRECT_URI,
        Flow::Siwc {
            client_id: Some(CLIENT.to_string()),
        },
    );
    assert!(
        reauthorization
            .submit_url(&receipt(SIWC_REDIRECT_URI).replace(CLIENT, "oaiapp_wrong"))
            .is_err()
    );
    reauthorization.submit_url(&no_client).unwrap();
    assert!(receiver.try_recv().is_ok());
}

#[test]
fn cancellation_and_expiration_reject_even_previously_cloned_inputs() {
    let (input, _receiver) = siwc_input();
    let cloned = input.clone();
    input.cancel();
    assert!(cloned.submit_url(&receipt(SIWC_REDIRECT_URI)).is_err());

    let (mut expired, mut receiver) = siwc_input();
    Arc::get_mut(&mut expired.rules).unwrap().deadline = Instant::now() - Duration::from_secs(1);
    assert!(expired.submit_url(&receipt(SIWC_REDIRECT_URI)).is_err());
    assert!(receiver.try_recv().is_err());
}

#[tokio::test]
async fn duplicate_submissions_exchange_exactly_once() {
    let (input, receiver) = siwc_input();
    let mut tasks = Vec::new();
    for _ in 0..16 {
        let input = input.clone();
        tasks.push(tokio::spawn(async move {
            input.submit_url(&receipt(SIWC_REDIRECT_URI)).is_ok()
        }));
    }
    let mut accepted = 0;
    for task in tasks {
        accepted += usize::from(task.await.unwrap());
    }
    assert_eq!(accepted, 1);
    let calls = AtomicUsize::new(0);
    input
        .complete(None, receiver, |_| async {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(input.submit_url(&receipt(SIWC_REDIRECT_URI)).is_err());
}

#[tokio::test]
async fn denied_authorization_never_exchanges_or_echoes_untrusted_details() {
    let (input, receiver) = siwc_input();
    input.submit_url(&format!("{SIWC_REDIRECT_URI}?state={STATE}&error=access_denied&error_description=SECRET_CALLBACK_VALUE")).unwrap();
    let error = input
        .complete(None, receiver, |_| async {
            panic!("denied authorization must not exchange");
            #[allow(unreachable_code)]
            Ok::<(), anyhow::Error>(())
        })
        .await
        .unwrap_err();
    assert!(!error.to_string().contains("SECRET_CALLBACK_VALUE"));
    assert!(error.to_string().contains("拒绝"));
}

async fn request(address: std::net::SocketAddr, target: &str) -> String {
    let mut socket = TcpStream::connect(address).await.unwrap();
    socket
        .write_all(
            format!("GET {target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
    let mut response = String::new();
    tokio::time::timeout(Duration::from_secs(2), socket.read_to_string(&mut response))
        .await
        .unwrap()
        .unwrap();
    response
}

#[tokio::test]
async fn browser_rejects_bad_callbacks_then_uses_the_same_exchange() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (input, receiver) = siwc_input();
    let retained = input.clone();
    let task = tokio::spawn(async move {
        input
            .complete(Some(listener), receiver, |params| async move {
                Ok(params["code"].clone())
            })
            .await
    });
    for target in [
        format!("/auth/callback-extra?state={STATE}&code=test-code&client_id={CLIENT}"),
        format!("/auth/callback?state=wrong&code=test-code&client_id={CLIENT}"),
        format!("/auth/callback?state={STATE}&code=test-code&code=other&client_id={CLIENT}"),
    ] {
        let response = request(address, &target).await;
        assert!(response.starts_with("HTTP/1.1 4"));
    }
    let response = request(
        address,
        &format!("/auth/callback?state={STATE}&code=test-code&client_id={CLIENT}"),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 200"));
    assert_eq!(task.await.unwrap().unwrap(), "test-code");
    assert!(retained.submit_url(&receipt(SIWC_REDIRECT_URI)).is_err());
}

#[tokio::test]
async fn manual_callback_is_not_blocked_by_a_stalled_browser_connection() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (input, receiver) = siwc_input();
    let worker = input.clone();
    let task = tokio::spawn(async move {
        worker
            .complete(Some(listener), receiver, |_| async { Ok(()) })
            .await
    });
    let _idle = TcpStream::connect(address).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    input.submit_url(&receipt(SIWC_REDIRECT_URI)).unwrap();
    tokio::time::timeout(Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn a_browser_callback_in_exchange_cannot_be_replayed_manually() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let (input, receiver) = siwc_input();
    let worker = input.clone();
    let (entered_tx, entered_rx) = oneshot::channel();
    let (finish_tx, finish_rx) = oneshot::channel();
    let task = tokio::spawn(async move {
        worker
            .complete(Some(listener), receiver, |_| async move {
                entered_tx.send(()).unwrap();
                finish_rx.await.unwrap();
                Ok(())
            })
            .await
    });
    let browser = tokio::spawn(async move {
        request(
            address,
            &format!("/auth/callback?state={STATE}&code=test-code&client_id={CLIENT}"),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .unwrap()
        .unwrap();
    assert!(input.submit_url(&receipt(SIWC_REDIRECT_URI)).is_err());
    finish_tx.send(()).unwrap();
    task.await.unwrap().unwrap();
    assert!(browser.await.unwrap().starts_with("HTTP/1.1 200"));
}

#[tokio::test]
async fn occupied_callback_port_still_allows_manual_completion() {
    let occupied = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = occupied.local_addr().unwrap().port();
    let (listener, warning) = optional_listener(super::super::bind_callback_listener(port).await);
    assert!(listener.is_none());
    assert!(warning.unwrap().contains("粘贴回执"));
    let (input, receiver) = siwc_input();
    input.submit_url(&receipt(SIWC_REDIRECT_URI)).unwrap();
    input
        .complete(listener, receiver, |_| async { Ok(()) })
        .await
        .unwrap();
}

#[tokio::test]
async fn stopping_either_session_waits_for_the_port_to_be_released() {
    for siwc in [false, true] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let (callback, _receiver) = siwc_input();
        let retained = callback.clone();
        let task = tokio::spawn(async move {
            let _ = listener.accept().await;
        });
        if siwc {
            let mut sessions = SiwcLoginSessions::default();
            sessions.insert(
                "id".into(),
                SiwcLoginSession {
                    auth_url: String::new(),
                    account_id: "account".into(),
                    callback_warning: None,
                    callback,
                    created_at: Instant::now(),
                    phase: Arc::new(Mutex::new(SiwcLoginPhase::Waiting)),
                    task,
                },
            );
            sessions.cancel_all().await;
            assert!(sessions.get("id").is_none());
        } else {
            let mut sessions = LoginSessions::default();
            sessions.insert(
                "id".into(),
                LoginSession {
                    auth_url: String::new(),
                    callback_warning: None,
                    callback,
                    created_at: Instant::now(),
                    phase: Arc::new(Mutex::new(LoginPhase::Waiting)),
                    task,
                },
            );
            sessions.cancel_all().await;
            assert!(sessions.get("id").is_none());
        }
        assert!(retained.submit_url(&receipt(SIWC_REDIRECT_URI)).is_err());
        let rebound = TcpListener::bind(address).await.unwrap();
        drop(rebound);
    }
}
