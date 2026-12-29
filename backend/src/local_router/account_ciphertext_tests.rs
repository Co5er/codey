use super::*;
use crate::local_router::account_cooldown::{FailoverMode, set_mode};
use crate::local_router::account_failover::tests::ModeGuard;
use crate::local_router::tests::router_config;

pub(in crate::local_router) fn route(account: &str, siwc: bool) -> RouteTarget {
    let (config, provider, _) = router_config("http://127.0.0.1:9/v1".into());
    let mut route = (*RouterSnapshot::from_config(&config).routes[&provider]).clone();
    route.official_account = true;
    route.official_auth = Some(OfficialRouteAuth {
        account_id: account.into(),
        email: None,
        path: PathBuf::new(),
        record_path: PathBuf::new(),
        siwc_path: siwc.then(PathBuf::new),
        accepts_incoming_authorization: false,
    });
    route
}

fn item(text: &str) -> Value {
    json!({"type":"reasoning","encrypted_content":text,
        "summary":[{"type":"summary_text","text":"visible"}]})
}

#[test]
fn digest_queues_are_independent_fifo_and_promotions_are_sticky() {
    let mut ledger = Ledger {
        enabled: true,
        ..Default::default()
    };
    let mark = digest("queues-promoted");
    ledger.remember("a", false, false, &[mark, mark]);
    ledger.remember("a", false, true, &[mark, mark]);
    ledger.remember("a", false, false, &[mark]);
    assert_eq!(ledger.order, [mark]);
    assert_eq!(ledger.switched_order, [mark]);
    assert!(ledger.entries[&mark].switched);
    let ordinary = |i| digest(&format!("queues-ordinary-{i}"));
    for i in 0..=ISSUED_CAPACITY {
        ledger.remember("a", false, false, &[ordinary(i)]);
    }
    assert_eq!(ledger.order.len(), ISSUED_CAPACITY);
    assert_eq!(ledger.order.front(), Some(&ordinary(1)));
    assert!(!ledger.entries.contains_key(&ordinary(0)));
    assert!(ledger.entries.contains_key(&mark));
    for i in 0..SWITCHED_CAPACITY {
        ledger.remember("b", false, true, &[digest(&format!("queues-switched-{i}"))]);
    }
    assert_eq!(ledger.switched_order.len(), SWITCHED_CAPACITY);
    assert!(!ledger.entries.contains_key(&mark));
    assert_eq!(ledger.entries.len(), ISSUED_CAPACITY + SWITCHED_CAPACITY);
    assert_eq!(ledger.issuers, [("a".into(), false), ("b".into(), false)]);

    let key = ordinary(1);
    ledger.remember("b", true, true, &[key]);
    ledger.remember("a", false, false, &[key]);
    assert_eq!(ledger.entries[&key].issuer, AMBIGUOUS);
    for target in [Some(0), Some(1), Some(2), None] {
        assert!(ledger.should_strip(Some(&key), target, true));
        assert!(ledger.should_strip(Some(&key), target, false));
    }
}

#[test]
fn an_old_fifo_slot_cannot_evict_a_digest_reissued_after_both_categories_changed() {
    let mut ledger = Ledger {
        enabled: true,
        ..Default::default()
    };
    let key = digest("fifo-reissued");
    ledger.remember("first", false, false, &[key]);
    ledger.remember("first", false, true, &[key]);
    for i in 0..SWITCHED_CAPACITY {
        ledger.remember(
            "first",
            false,
            true,
            &[digest(&format!("fifo-switched-{i}"))],
        );
    }
    assert!(!ledger.entries.contains_key(&key));
    ledger.remember("second", false, false, &[key]);
    for i in 1..ISSUED_CAPACITY {
        ledger.remember(
            "second",
            false,
            false,
            &[digest(&format!("fifo-ordinary-{i}"))],
        );
    }
    assert!(!ledger.should_strip(Some(&key), ledger.issuer("second", false), true));
    ledger.remember("second", false, false, &[digest("fifo-last")]);
    assert!(!ledger.entries.contains_key(&key));
}

#[test]
fn new_identities_stop_at_the_limit_and_known_identities_can_still_issue() {
    let mut ledger = Ledger {
        enabled: true,
        ..Default::default()
    };
    for i in 0..MAX_ISSUERS {
        ledger.remember(&i.to_string(), false, false, &[digest(&i.to_string())]);
    }
    let key = digest("issuer-cap-after-limit");
    ledger.remember("overflow", false, true, &[key]);
    assert_eq!(ledger.issuers.len(), MAX_ISSUERS);
    assert!(!ledger.entries.contains_key(&key));
    ledger.remember("0", false, true, &[key]);
    assert!(ledger.entries[&key].switched);
}

#[tokio::test]
async fn filtering_distinguishes_account_channel_mode_and_unknown_history() {
    let _mode = ModeGuard::new().await;
    set_mode(FailoverMode::Observe);
    let a = route("rules-a", false);
    let b = route("rules-b", false);
    let siwc = route("rules-a", true);
    let observe = |route: &RouteTarget, value: &'static str, auto| {
        issuing(Issuer::of(route, false, auto), async move {
            observe_response(&json!({"output":[item(value)]}));
        })
    };
    observe(&b, "rules-manual-b", true).await;
    assert!(!switched("rules-manual-b"));
    set_mode(FailoverMode::Switch);
    let mut body = json!({"input":item("rules-manual-b")});
    let original = body.clone();
    assert!(!filter(&mut body, &a, false));
    assert_eq!(body, original);
    observe(&a, "rules-a-own", true).await;
    observe(&siwc, "rules-a-siwc", true).await;
    observe(&b, "rules-b-switched", true).await;
    assert!(tracks_switched());
    let mut own = item("rules-a-own");
    own["content"] = json!([{"type":"reasoning_text","text":"private but readable"}]);
    let unknown = item("rules-unknown");
    let mut visible = unknown.clone();
    visible.as_object_mut().unwrap().remove("encrypted_content");
    let history = json!({"input":[own, item("rules-a-siwc"), item("rules-b-switched"),
        item("rules-manual-b"), unknown, {"type":"reasoning","encrypted_content":"rules-empty"},
        {"type":"reasoning","content":[{"type":"reasoning_text","text":"plain only"}]},
        {"type":"message","role":"user","content":"hello"}]});
    let mut moved = history.clone();
    assert!(filter(&mut moved, &a, true));
    assert_eq!(moved["input"][0], own);
    assert_eq!(
        &moved["input"].as_array().unwrap()[1..5],
        vec![visible.clone(); 4]
    );
    assert_eq!(moved["input"][5]["summary"][0]["text"], "plain only");
    assert_eq!(moved["input"][6], history["input"][7]);
    assert!(!filter(&mut moved, &a, true));
    let mut ordinary = history.clone();
    assert!(filter(&mut ordinary, &a, false));
    let mut expected = history.clone();
    expected["input"][1] = visible.clone();
    expected["input"][2] = visible;
    assert_eq!(ordinary, expected);
    assert!(!filter(&mut ordinary, &a, false));

    let mut single = json!({"input":{"type":"reasoning","encrypted_content":"rules-only"}});
    assert!(filter(&mut single, &a, true));
    assert_eq!(single["input"], json!([]));
    let mut back = json!({"input":own});
    assert!(!filter(&mut back, &a, true));
    assert_eq!(back["input"], own);
    assert!(filter(&mut back, &siwc, true));
    assert!(back["input"].get("encrypted_content").is_none());

    let mut legacy = a.clone();
    legacy.official_auth = None;
    let legacy_history = json!({"input":[item("rules-a-own"), item("rules-manual-b"), unknown]});
    let mut legacy_return = legacy_history.clone();
    assert!(filter(&mut legacy_return, &legacy, true));
    let summary = json!({"type":"reasoning","summary":[{"type":"summary_text","text":"visible"}]});
    assert_eq!(legacy_return["input"], json!([summary, summary, summary]));

    let mut third_party = a.clone();
    third_party.official_account = false;
    for own_only in [false, true] {
        let mut external = history.clone();
        assert!(!filter(&mut external, &third_party, own_only));
        assert_eq!(external, history);
    }
    set_mode(FailoverMode::Observe);
    let mut observed_legacy = legacy_history.clone();
    assert!(!filter(&mut observed_legacy, &legacy, false));
    assert_eq!(observed_legacy, legacy_history);
    let mut unchanged = history.clone();
    assert!(!filter(&mut unchanged, &a, false));
    assert_eq!(unchanged, history);
    set_mode(FailoverMode::Switch);
    assert!(tracks_switched());
    let stale = Issuer::of(&a, false, true);
    set_mode(FailoverMode::Off);
    assert!(!filter(&mut observed_legacy, &legacy, false));
    assert_eq!(observed_legacy, legacy_history);
    issuing(stale, async {
        observe_response(&json!({"output":[item("rules-late")]}))
    })
    .await;
    assert_eq!(SWITCHED.load(Ordering::Acquire), 0);
    assert!(ledger().entries.is_empty());
    assert!(ledger().issuers.is_empty());
    assert!(Issuer::of(&a, false, false).is_none());
    assert!(filter(&mut unchanged, &a, true));
    assert!(unchanged["input"][0].get("encrypted_content").is_none());
    set_mode(FailoverMode::Switch);
    assert!(!tracks_switched());
    assert!(ledger().entries.is_empty());
    assert!(Issuer::of(&a, true, false).is_none());
}

#[tokio::test]
async fn collectors_agree_on_decoded_output_and_ignore_unrelated_or_malformed_fields() {
    let _mode = ModeGuard::new().await;
    let route = route("collector", false);
    let output = json!([item("collector+/"), 3, {"type":"reasoning","encrypted_content":false},
        {"type":"reasoning","encrypted_content":""},
        {"type":"compaction","encrypted_content":"collector-compaction"},
        {"type":"agent_message","content":[item("collector-agent")]},
        {"type":"reasoning","summary":[{"encrypted_content":"collector-nested"}]}]);
    for source in [
        "item-value",
        "item-frame",
        "terminal-value",
        "terminal-frame",
        "response",
    ] {
        set_mode(FailoverMode::Off);
        set_mode(FailoverMode::Switch);
        issuing(Issuer::of(&route, false, true), async {
            let frame = |event: Value| {
                let raw = event.to_string().replace("collector+/", r"collector\u002b\/");
                observe_frame(event["type"].as_str().unwrap(), &raw);
            };
            let failed = json!({"type":"response.failed","response":{"output":[item("collector-failed")]}});
            observe_event(&failed);
            frame(failed);
            observe_frame("response.output_item.done", r#"{"encrypted_content": "#);
            for ty in ["response.output_item.added", "response.output_item.done"] {
                for item in output.as_array().unwrap() {
                    let event = json!({"type":ty,"item":item,"tools":[item],"response":{"output":[{"type":"reasoning","encrypted_content":"collector-echo"}]}});
                    match source {
                        "item-value" => observe_event(&event),
                        "item-frame" => frame(event),
                        _ => {}
                    }
                }
            }
            for ty in ["response.completed", "response.incomplete"] {
                let event = json!({"type":ty,"response":{"output":output},"item":item("collector-echo")});
                match source {
                    "terminal-value" => observe_event(&event),
                    "terminal-frame" => frame(event),
                    "response" => observe_response(&event["response"]),
                    _ => {}
                }
            }
        }).await;
        let ledger = ledger();
        assert_eq!(ledger.entries.len(), 1, "{source}");
        assert_eq!(ledger.switched_order, [digest("collector+/")], "{source}");
        assert_eq!(ledger.entries[&digest("collector+/")].issuer, 0);
    }
}

#[tokio::test]
async fn observation_budget_applies_to_whole_events_and_frames_before_registration() {
    let _mode = ModeGuard::new().await;
    set_mode(FailoverMode::Switch);
    let route = route("budget", false);
    let limit = "z".repeat(MAX_OBSERVED_BYTES);
    let event = json!({"type":"response.completed","response":{"output":[item("budget-first"),item(&limit)]}});
    issuing(Issuer::of(&route, false, false), async {
        observe_event(&event);
        observe_frame("response.completed", &event.to_string());
        assert!(ledger().entries.is_empty());
        observe_response(&json!({"output":[item(&limit)]}));
    })
    .await;
    assert_eq!(ledger().entries.len(), 1);
}

#[tokio::test]
async fn metadata_frames_and_events_record_the_actual_issuer() {
    let _mode = ModeGuard::new().await;
    set_mode(FailoverMode::Switch);
    let a = route("meta-a", false);
    let b = route("meta-b", false);
    issuing(Issuer::of(&a, false, false), async {
        observe_event(
            &json!({"type":"response.metadata","headers":{"X-Codex-Turn-State":"meta-event"}}),
        );
        reissue(&b);
        observe_frame(
            "response.metadata",
            r#"{"type":"response.metadata","headers":{"x-CODEX-Turn-State":"meta-frame"}}"#,
        );
    })
    .await;
    for (target, kept, stripped) in [
        (&a, "meta-event", "meta-frame"),
        (&b, "meta-frame", "meta-event"),
    ] {
        for (token, expected) in [(kept, true), (stripped, false)] {
            let mut headers = HeaderMap::new();
            headers.insert("x-codex-turn-state", HeaderValue::from_static(token));
            account_failover::isolate_turn_state(target, &mut headers, None);
            assert_eq!(headers.contains_key("x-codex-turn-state"), expected);
        }
    }
}
