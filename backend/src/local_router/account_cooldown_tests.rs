use super::*;
use crate::commands::{AppState, invoke_api};
use crate::local_router::tests::{connect_router_websocket, router_config};
use crate::local_router::{
    LocalRouter, OfficialRouteAuth, RouterSnapshot, RuntimeRouterEndpoint, WebSocketMessage,
    model_alias, parse_responses_websocket_sse_events, read_http_request,
    responses_event_is_terminal, test_http_client,
};
use crate::official_accounts::OfficialAccountStore;
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;

const NOW: u64 = 1_704_067_200;

fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for &(name, value) in pairs {
        headers.insert(name, HeaderValue::from_str(value).unwrap());
    }
    headers
}

fn key(account: &str, channel: Channel, family: &str) -> Key {
    Key {
        account_id: account.to_owned(),
        channel,
        limit_family: family.to_owned(),
    }
}

fn window(percent: f64, resets_at: u64) -> Option<Window> {
    Some(Window {
        used_percent: percent,
        resets_at: Some(resets_at),
    })
}

fn quota(reset: u64) -> Value {
    json!({"type":"usage_limit_reached","message":"The usage limit has been reached","resets_at":reset})
}

fn cause(error: Value) -> Cause {
    classify(&error, &HeaderMap::new(), "default", None, NOW)
}

#[test]
fn classifies_quota_account_and_temporary_failures_without_guessing_from_messages() {
    for ty in ["usage_not_included", "insufficient_quota"] {
        let why = cause(json!({"type":ty,"resets_in_seconds":8}));
        assert_eq!(
            (why.kind, why.until, why.source),
            (Kind::AccountUnavailable, NOW + 1800, "default")
        );
        assert_eq!(why.upstream_type.as_deref(), Some(ty));
    }
    for code in [
        "insufficient_quota",
        "credit_balance_exhausted",
        "organization_usage_limit_exceeded",
    ] {
        let why = cause(json!({"type":"other","code":code}));
        assert_eq!(
            (why.kind, why.until),
            (Kind::AccountUnavailable, NOW + 1800)
        );
        assert_eq!(why.upstream_code.as_deref(), Some(code));
    }
    let why = cause(json!({"type":"usage_limit_reached","code":"insufficient_quota"}));
    assert_eq!((why.kind, why.until), (Kind::QuotaExhausted, NOW + 300));
    for error in [
        Value::Null,
        json!({"code":"rate_limit_exceeded"}),
        json!({"message":"usage_limit_reached"}),
    ] {
        let why = cause(error);
        assert_eq!(
            (why.kind, why.until, why.source),
            (Kind::RateLimited, NOW + 60, "default")
        );
    }
    let long = "限".repeat(200);
    let why = cause(json!({"type":long,"code":long}));
    assert_eq!(why.upstream_type.unwrap().chars().count(), 128);
    assert_eq!(why.upstream_code.unwrap().chars().count(), 128);
    let reached = "Primary".repeat(30);
    let h = headers(&[("x-codex-rate-limit-reached-type", &reached)]);
    let why = classify(&Value::Null, &h, "default", None, NOW);
    assert_eq!(why.reached_type.as_deref(), Some(&reached[..128]));
}

#[test]
fn quota_uses_the_first_valid_deadline_from_all_six_sources() {
    let mut h = headers(&[
        ("x-codex-primary-used-percent", "100.0"),
        ("x-codex-secondary-used-percent", "101.5"),
        ("x-codex-primary-reset-at", "1704067230"),
        ("x-codex-secondary-reset-at", "1704067240"),
        ("retry-after", "50"),
    ]);
    let snapshot = [window(100.0, NOW + 60), window(99.9, NOW + 500)];
    let check = |e: &Value, h: &HeaderMap, family: &str, s: Option<&Windows>, seconds, source| {
        let why = classify(e, h, family, s, NOW);
        assert_eq!(
            (why.kind, why.until - NOW, why.source),
            (Kind::QuotaExhausted, seconds, source)
        );
    };
    let mut error = quota(NOW + 10);
    error["resets_in_seconds"] = json!(20);
    check(&error, &h, "default", Some(&snapshot), 10, "resets_at");
    error["resets_at"] = json!(NOW);
    check(
        &error,
        &h,
        "default",
        Some(&snapshot),
        20,
        "resets_in_seconds",
    );
    error["resets_in_seconds"] = json!(MAX_DELAY + 1);
    check(
        &error,
        &h,
        "default",
        Some(&snapshot),
        40,
        "rate_limit_headers",
    );
    // A full window with an invalid reset must not mask the other valid full window.
    h.insert("x-codex-secondary-reset-at", HeaderValue::from(u64::MAX));
    check(
        &error,
        &h,
        "default",
        Some(&snapshot),
        30,
        "rate_limit_headers",
    );
    check(&error, &h, "other", Some(&snapshot), 50, "retry_after");
    h.insert(
        "x-codex-primary-used-percent",
        HeaderValue::from_static("99.99"),
    );
    check(&error, &h, "default", Some(&snapshot), 50, "retry_after");
    h.insert("retry-after", HeaderValue::from_static("0"));
    check(&error, &h, "default", Some(&snapshot), 60, "usage_snapshot");
    check(&error, &h, "other", Some(&snapshot), 300, "default");
    check(&error, &h, "default", None, 300, "default");
    check(
        &error,
        &h,
        "default",
        Some(&[window(100.0, NOW - 1), None]),
        300,
        "default",
    );
    assert!(valid_until(NOW, NOW + 1));
    assert!(valid_until(NOW, NOW + MAX_DELAY));
    assert!(!valid_until(NOW, NOW));
    assert!(!valid_until(NOW, NOW + MAX_DELAY + 1));
    let error =
        json!({"type":"usage_limit_reached","resets_at":u64::MAX,"resets_in_seconds":u64::MAX});
    check(&error, &h, "default", None, 300, "default");
}

#[test]
fn both_retry_after_formats_support_the_entire_valid_period() {
    for raw in ["3600", "Mon, 01 Jan 2024 01:00:00 GMT"] {
        let h = headers(&[("retry-after", raw)]);
        for error in [Value::Null, quota(0)] {
            let why = classify(&error, &h, "default", None, NOW);
            assert_eq!((why.until, why.source), (NOW + 3600, "retry_after"));
        }
    }
    for raw in [
        "0",
        "-1",
        "Mon, 01 Jan 2024 00:00:00 GMT",
        "2678401",
        "bad",
        "18446744073709551615",
    ] {
        assert_eq!(retry_after(&headers(&[("retry-after", raw)]), NOW), None);
    }
    assert_eq!(
        retry_after(&headers(&[("retry-after", "2678400")]), NOW),
        Some(NOW + MAX_DELAY)
    );
}

#[test]
fn wrapped_ws_errors_use_status_alias_and_numeric_or_string_headers() {
    let event = json!({"type":"error","status_code":429,"error":{"type":"usage_limit_reached",
        "headers":{"X-Codex-Primary-Used-Percent":"100.0","X-Codex-Primary-Reset-At":NOW+300,
                   "x-codex-rate-limit-reached-type":"Primary","Retry-After":"3600"}},
        "headers":{"x-codex-primary-reset-at":"1704067700","retry-after":7200,"authorization":"ignored"}});
    let (error, h) = websocket_error(&event).unwrap();
    let why = classify(error, &h, "default", None, NOW);
    assert_eq!((why.until, why.source), (NOW + 500, "rate_limit_headers"));
    assert_eq!(why.reached_type.as_deref(), Some("Primary"));
    assert_eq!(retry_after(&h, NOW), Some(NOW + 7200));
    assert!(!h.contains_key("authorization"));
    for other in [
        json!({"type":"error","error":quota(NOW+10)}),
        json!({"type":"error","status":503}),
        json!({"type":"response.completed","status":429}),
    ] {
        assert!(websocket_error(&other).is_none());
    }
}

#[test]
fn hits_merge_models_and_only_later_deadlines_replace_the_cause() {
    let mut table = CooldownTable::default();
    let mut insert = |why, model: &str, req: &str, now| {
        table.record(
            key("a", Channel::Codex, "default"),
            why,
            model,
            Some(req.into()),
            now,
        )
    };
    let h = headers(&[("x-codex-rate-limit-reached-type", "PRIMARY")]);
    insert(
        classify(&quota(NOW + 200), &h, "default", None, NOW),
        "first",
        "original",
        NOW,
    );
    insert(cause(Value::Null), "second", "shorter", NOW + 1);
    insert(cause(quota(NOW + 200)), "second", "equal", NOW + 2);
    let e = &table.entries[0];
    assert_eq!(
        (
            e.hits,
            e.set_at,
            e.cause.until,
            e.cause.kind,
            e.cause.source
        ),
        (3, NOW, NOW + 200, Kind::QuotaExhausted, "resets_at")
    );
    assert_eq!(
        (e.cause.reached_type.as_deref(), e.request_id.as_deref()),
        (Some("PRIMARY"), Some("original"))
    );
    assert_eq!(e.models.len(), 2);
    for i in 0..10 {
        table.record(
            key("a", Channel::Codex, "default"),
            cause(json!({"code":"credit_balance_exhausted"})),
            &format!("m{i}"),
            Some(format!("req{i}")),
            NOW + 3,
        );
    }
    let e = &table.entries[0];
    assert_eq!((e.hits, e.set_at, e.models.len()), (13, NOW, 8));
    assert_eq!(
        (e.cause.kind, e.cause.until, e.cause.source),
        (Kind::AccountUnavailable, NOW + 1800, "default")
    );
    assert_eq!(e.cause.upstream_type, None);
    assert_eq!(
        e.cause.upstream_code.as_deref(),
        Some("credit_balance_exhausted")
    );
    assert_eq!(e.cause.reached_type, None);
    assert_eq!(e.request_id.as_deref(), Some("req0"));
}

#[test]
fn success_and_reconciliation_are_scoped_to_their_keys() {
    let mut table = CooldownTable::default();
    for (id, ch, family, model) in [
        ("a", Channel::Codex, "default", "m"),
        ("a", Channel::Codex, "one", "m"),
        ("a", Channel::Codex, "two", "other"),
        ("a", Channel::Siwc, "default", "m"),
        ("b", Channel::Codex, "default", "m"),
    ] {
        table.record(
            key(id, ch, family),
            cause(quota(NOW + 200)),
            model,
            None,
            NOW,
        );
    }
    let limited = [window(50.0, NOW + 100), window(100.0, NOW + 200)];
    table.reconcile("a", NOW, limited, NOW);
    table.reconcile("a", NOW + 1, [None, None], NOW + 1);
    assert_eq!(table.entries.len(), 5);
    let healthy = [window(99.9, NOW + 100), window(99.9, NOW + 200)];
    table.reconcile("a", NOW + 2, limited, NOW + 2);
    table.reconcile("a", NOW + 1, healthy, NOW + 2);
    assert_eq!(table.entries.len(), 5);
    table.reconcile("a", NOW + 3, healthy, NOW + 3);
    assert_eq!(table.entries.len(), 4);
    let released = &table.cleared[0];
    assert_eq!(
        (&released.key, released.cleared_by),
        (&key("a", Channel::Codex, "default"), "usage")
    );
    table.record(
        key("a", Channel::Codex, "default"),
        cause(Value::Null),
        "m",
        None,
        NOW,
    );
    table.reconcile("a", NOW + 4, healthy, NOW + 4);
    assert_eq!(table.entries.len(), 5);
    table.success("a", Channel::Codex, "m", NOW + 5);
    assert_eq!(table.entries.len(), 3);
    assert_eq!(
        table
            .cleared
            .iter()
            .filter(|e| e.cleared_by == "success")
            .count(),
        2
    );
    assert!(table.entries.iter().all(|e| e.key.channel == Channel::Siwc
        || e.key.account_id == "b"
        || e.models.contains("other")));
    assert_eq!(
        limit_family(&headers(&[("x-codex-active-limit", "  FaMiLy  ")])),
        "family"
    );
}

#[test]
fn usage_refresh_cools_exhausted_periods_without_a_request_and_ignores_rounding() {
    let mut table = CooldownTable::default();
    table.set_mode(FailoverMode::Switch);
    table.reconcile("a", NOW, [window(99.9, NOW + 300), None], NOW);
    assert!(table.entries.is_empty());
    let full = [window(100.0, NOW + 300), window(16.0, NOW + 900)];
    table.reconcile("a", NOW + 1, full, NOW + 1);
    assert_eq!(table.entries.len(), 1);
    let entry = &table.entries[0];
    assert_eq!(entry.key, key("a", Channel::Codex, "default"));
    assert_eq!(entry.cause.kind, Kind::QuotaExhausted);
    assert_eq!(entry.switch_until, Some(NOW + 300));
    assert_eq!(entry.hits, 0);
    assert!(entry.models.is_empty());
    table.reconcile("a", NOW + 1, full, NOW + 2);
    table.reconcile(
        "a",
        NOW + 3,
        [window(100.0, NOW + 300), window(100.0, NOW + 900)],
        NOW + 3,
    );
    assert_eq!(table.entries.len(), 1);
    assert_eq!(table.entries[0].switch_until, Some(NOW + 900));
    table.reconcile("a", NOW + 4, [None, window(100.0, NOW + 900)], NOW + 4);
    assert_eq!(table.entries[0].cause.until, NOW + 900);
    table.reconcile("a", NOW + 5, [None, window(23.0, NOW + 900)], NOW + 5);
    assert_eq!(table.entries[0].switch_until, Some(NOW + 300));
    table.reconcile("a", NOW + 6, [window(1.0, NOW + 300), None], NOW + 6);
    assert!(table.entries.is_empty());
    assert_eq!(table.cleared[0].cleared_by, "usage");
}

#[tokio::test]
async fn cooldown_background_writer_persists_the_latest_state_and_rearms() {
    let _guard = MODE_TEST_LOCK.lock().await;
    simulate_restart();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cooldown.json");
    for expected in [true, false] {
        with_table(|table, now| {
            table.path = Some(path.clone());
            if expected {
                let mut cause = cause(quota(NOW + 60));
                cause.until = now + 60;
                table.record(
                    key("kept", Channel::Codex, "default"),
                    cause,
                    "m",
                    None,
                    now,
                );
            } else {
                table.clear_matching(now, "manual", |_| true);
            }
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while lock_table().flush_scheduled {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            saved["entries"].as_array().unwrap().len(),
            usize::from(expected)
        );
    }
    simulate_restart();
}

#[test]
fn cooldown_file_keeps_both_deadlines_and_discards_missing_expired_and_corrupt_data() {
    let dir = tempfile::tempdir().unwrap();
    let store = OfficialAccountStore::new(dir.path().join("accounts"));
    std::fs::create_dir_all(store.account_path("kept").parent().unwrap()).unwrap();
    std::fs::write(store.account_path("kept"), b"{}").unwrap();
    let path = dir.path().join("cooldown.json");
    let mut table = CooldownTable::default();
    let until = NOW + 120;
    table.record(
        key("kept", Channel::Codex, "default"),
        cause(quota(until)),
        "m",
        Some("private-request-id".into()),
        NOW,
    );
    table.record(
        key("kept", Channel::Codex, "default"),
        cause(json!({"type":"insufficient_quota"})),
        "m",
        None,
        NOW + 1,
    );
    table.record(
        key("removed", Channel::Siwc, "default"),
        cause(quota(until)),
        "m",
        None,
        NOW,
    );
    table.reconcile_channel(
        "kept",
        Channel::Siwc,
        NOW + 2,
        [window(100.0, NOW + 300), window(100.0, NOW + 400)],
        NOW + 2,
    );
    storage::save(&path, table.entries).unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("private-request-id"));
    let (restored, prune) = storage::load(&path, &store, NOW + 3).unwrap();
    assert!(prune);
    assert_eq!(restored.len(), 2);
    assert_eq!(restored[0].last_seen_at, NOW + 1);
    assert_eq!(restored[0].switch_until, Some(until));
    assert_eq!(restored[0].cause.kind, Kind::AccountUnavailable);
    assert_eq!(restored[1].usage_resets, [Some(NOW + 300), Some(NOW + 400)]);
    assert!(restored[0].models.contains("m"));
    assert!(restored[0].request_id.is_none());
    let (after_reset, _) = storage::load(&path, &store, NOW + 400).unwrap();
    assert_eq!(after_reset.len(), 1);
    assert_eq!(after_reset[0].switch_until, None);
    assert!(
        storage::load(&path, &store, NOW + 1800)
            .unwrap()
            .0
            .is_empty()
    );
    std::fs::write(&path, b"{broken").unwrap();
    assert!(storage::load(&path, &store, NOW + 3).is_err());
    std::fs::write(&path, br#"{"version":77,"entries":[]}"#).unwrap();
    assert!(storage::load(&path, &store, NOW + 3).is_err());
}

#[tokio::test]
async fn quota_refresh_rejects_stale_failed_and_unconfirmed_data_and_scopes_siwc() {
    let fixture = ModeTest::new().await;
    let id = &fixture.id;
    let now = unix_timestamp();
    let reset = now + 600;
    let mut route = target(&fixture);
    set_mode(FailoverMode::Switch);
    let full =
        json!({"status":"ok","fetchedAt":now-3,"primary":{"usedPercent":100,"resetsAt":reset}});
    for invalid in [
        json!({"status":"error"}),
        json!({"stale":true}),
        json!({"fetchedAt":now-130}),
        json!({"fetchedAt":now+600}),
        json!({"primary":{"usedPercent":100}}),
        json!({"primary":{"usedPercent":100,"resetsAt":now-1}}),
        json!({"primary":{"usedPercent":99.9,"resetsAt":reset}}),
        json!({"primary":{"usedPercent":100,"resetsAt":now + MAX_DELAY + 600}}),
    ] {
        let mut value = full.clone();
        value
            .as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        reconcile_account_usage(id, true, &value);
        assert!(account_entries(&query(), "cooldowns", id).is_empty());
    }
    reconcile_account_usage(id, true, &full);
    let blocked = |route: &RouteTarget| switch_view(|v| v.blocks_model(route, "test")).unwrap();
    assert!(!blocked(&route));
    route.official_auth.as_mut().unwrap().siwc_path = Some(fixture.dir.path().join("siwc.json"));
    assert!(blocked(&route));
    let mut refreshed = json!({"status":"ok","fetchedAt":now-2,"secondary":{"usedPercent":10,"resetsAt":reset+600}});
    reconcile_account_usage(id, true, &refreshed);
    assert!(blocked(&route));
    refreshed["primary"] = json!({"usedPercent":1,"resetsAt":reset});
    refreshed["fetchedAt"] = json!(now - 1);
    reconcile_account_usage(id, true, &refreshed);
    assert!(!blocked(&route));
    reconcile_account_usage(id, true, &full);
    assert!(!blocked(&route));
}

#[test]
fn quota_refresh_respects_independent_windows_at_reset_and_does_not_rewrite_on_cache_hits() {
    let mut table = CooldownTable::default();
    table.set_mode(FailoverMode::Switch);
    let full = [window(100.0, NOW + 300), window(100.0, NOW + 900)];
    table.reconcile("a", NOW, full, NOW);
    table.dirty = false;
    table.reconcile("a", NOW, full, NOW + 1);
    table.reconcile("a", NOW + 2, full, NOW + 2);
    assert!(!table.dirty);
    table.reconcile("a", NOW + 3, [None, window(10.0, NOW + 900)], NOW + 3);
    assert_eq!(table.entries[0].switch_until, Some(NOW + 300));
    assert_eq!(table.entries[0].cause.until, NOW + 300);
    assert!(table.dirty);
    table.clear_matching(NOW + 300, "expired", |e| e.cause.until <= NOW + 300);
    assert!(table.entries.is_empty());
    assert_eq!(table.cleared[0].cleared_by, "expired");
}

#[test]
fn usage_reconciliation_requires_a_snapshot_newer_than_the_last_hit() {
    let account = "usage-after-last-hit";
    let healthy = [window(97.0, NOW + 600), None];
    for prior_hit in [None, Some(NOW)] {
        let mut table = CooldownTable::default();
        let quota_key = || key(account, Channel::Codex, "default");
        if let Some(at) = prior_hit {
            table.record(quota_key(), cause(quota(NOW + 600)), "m", None, at);
        }
        table.record(quota_key(), cause(quota(NOW + 300)), "m", None, NOW + 10);
        for fetched_at in [NOW, NOW + 5, NOW + 10] {
            table.reconcile(account, fetched_at, healthy, NOW + 20);
            assert_eq!(table.snapshots.back().unwrap().1, fetched_at);
            assert_eq!(table.entries.len(), 1);
            assert!(table.cleared.is_empty());
        }
        table.reconcile(account, NOW + 11, healthy, NOW + 20);
        assert!(table.entries.is_empty());
        assert_eq!(table.cleared.len(), 1);
        assert_eq!(table.cleared[0].cleared_by, "usage");
    }
}

#[test]
fn a_longer_record_of_another_kind_does_not_hide_an_exhausted_quota() {
    let (config, provider, _) = router_config("http://127.0.0.1:9/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let mut route = (*snapshot.routes[&provider]).clone();
    route.official_account = true;
    route.official_auth = Some(OfficialRouteAuth {
        account_id: "a".into(),
        email: None,
        path: "unused.json".into(),
        record_path: "unused.json".into(),
        siwc_path: None,
        accepts_incoming_authorization: false,
    });
    let blocks =
        |table: &CooldownTable, now: u64| SwitchView { table, now }.blocks_model(&route, "m");
    let workspace = headers(&[(
        "x-codex-rate-limit-reached-type",
        "workspace_member_usage_limit_reached",
    )]);
    let unavailable = || cause(json!({"type":"insufficient_quota"}));
    let workspace_quota = || classify(&quota(NOW + 1800), &workspace, "default", None, NOW);
    let own_quota = || cause(quota(NOW + 600));
    let record = |table: &mut CooldownTable, why: Cause, request: &str, at: u64| {
        let key = key("a", Channel::Codex, "default");
        table.record(key, why, "m", Some(request.into()), at);
    };
    let seeded = |longer: Cause| {
        let mut table = CooldownTable::default();
        record(&mut table, longer, "longer", NOW);
        assert!(!blocks(&table, NOW));
        record(&mut table, own_quota(), "own", NOW + 1);
        table
    };
    for (table, visible) in [
        (
            seeded(unavailable()),
            json!({"kind":"account_unavailable","source":"default",
                "upstreamType":"insufficient_quota","reachedType":null}),
        ),
        (
            seeded(workspace_quota()),
            json!({"kind":"quota_exhausted","source":"resets_at",
                "upstreamType":"usage_limit_reached","reachedType":"workspace_member_usage_limit_reached"}),
        ),
    ] {
        // Only the later deadline is visible, in the same shape as any other record.
        let mut expected = json!({"accountId":"a","channel":"codex","limitFamily":"default",
            "until":NOW+1800,"setAt":NOW,"upstreamCode":null,"models":["m"],"requestId":"longer","hits":2});
        expected
            .as_object_mut()
            .unwrap()
            .extend(visible.as_object().unwrap().clone());
        assert_eq!(table.payload(NOW + 1)["cooldowns"], json!([expected]));
        // The account's own quota still switches accounts until its own deadline.
        assert!(blocks(&table, NOW + 1));
        assert!(blocks(&table, NOW + 599));
        assert!(!blocks(&table, NOW + 600));
    }
    // A later record of another kind does not hide an earlier own quota either.
    let mut table = CooldownTable::default();
    record(&mut table, own_quota(), "own", NOW);
    record(&mut table, unavailable(), "longer", NOW + 1);
    assert_eq!(table.entries[0].cause.kind, Kind::AccountUnavailable);
    assert!(blocks(&table, NOW + 1));
    // A newer usage snapshot ends the hidden quota but keeps the unrelated record.
    let healthy = [window(10.0, NOW + 600), None];
    let mut table = seeded(unavailable());
    table.reconcile("a", NOW + 2, healthy, NOW + 2);
    assert_eq!(table.entries.len(), 1);
    assert_eq!(table.entries[0].cause.kind, Kind::AccountUnavailable);
    assert!(table.cleared.is_empty());
    assert!(!blocks(&table, NOW + 2));
    record(&mut table, own_quota(), "again", NOW + 3);
    assert!(blocks(&table, NOW + 3));
    // A visible exhausted quota of the workspace is released with it as before.
    let mut table = seeded(workspace_quota());
    table.reconcile("a", NOW + 2, healthy, NOW + 2);
    assert!(table.entries.is_empty());
    assert_eq!(table.cleared[0].cleared_by, "usage");
    // Success, manual release and expiry remove the whole key.
    let mut table = seeded(unavailable());
    table.success("a", Channel::Codex, "m", NOW + 2);
    assert!(table.entries.is_empty() && !blocks(&table, NOW + 2));
    let mut table = seeded(unavailable());
    table.clear_matching(NOW + 2, "manual", |e| e.key.account_id == "a");
    assert!(table.entries.is_empty() && !blocks(&table, NOW + 2));
    let mut table = seeded(unavailable());
    table.clear_matching(NOW + 1800, "expired", |e| e.cause.until <= NOW + 1800);
    assert!(table.entries.is_empty());
}

#[test]
fn capacity_expiry_and_release_history_are_bounded() {
    let mut table = CooldownTable::default();
    for i in 0..=CAPACITY {
        let account = format!("a{i:03}");
        table.record(
            key(&account, Channel::Codex, "default"),
            cause(quota(NOW + 1 + i as u64)),
            "m",
            None,
            NOW,
        );
        table.reconcile(&account, NOW, [None, None], NOW);
    }
    assert_eq!(table.entries.len(), CAPACITY);
    assert!(!table.entries.iter().any(|e| e.key.account_id == "a000"));
    assert_eq!(table.snapshots.len(), CAPACITY);
    assert!(table.snapshots.iter().all(|(id, _, _)| id != "a000"));
    table.clear_matching(NOW + 80, "expired", |e| e.cause.until <= NOW + 80);
    assert!(table.entries.iter().all(|e| e.cause.until > NOW + 80));
    assert_eq!(table.cleared.len(), HISTORY_CAPACITY);
    assert!(
        table
            .cleared
            .iter()
            .all(|e| e.cleared_by == "expired" && e.cleared_at == NOW + 80)
    );
    table.success("a200", Channel::Codex, "m", NOW + 81);
    let payload = table.payload(NOW + 81);
    assert_eq!(
        payload["recentlyCleared"][0],
        json!({"accountId":"a200","channel":"codex","limitFamily":"default",
        "kind":"quota_exhausted","plannedUntil":NOW+201,"clearedAt":NOW+81,"clearedBy":"success"})
    );
    assert_eq!(
        payload["recentlyCleared"].as_array().unwrap().len(),
        HISTORY_CAPACITY
    );
}

struct ModeTest {
    _guard: tokio::sync::MutexGuard<'static, ()>,
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    id: String,
}

impl ModeTest {
    async fn new() -> Self {
        let guard = MODE_TEST_LOCK.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::with_test_store(dir.path()));
        set_settings(FailoverMode::Off, BTreeSet::new());
        Self {
            _guard: guard,
            dir,
            state,
            id: crate::uuid::Uuid::new_v4().to_string(),
        }
    }

    fn auth(&self) -> OfficialRouteAuth {
        let path = self.dir.path().join("auth.json");
        std::fs::write(&path, json!({"auth_mode":"chatgpt","tokens":{"access_token":"test-access","account_id":self.id}}).to_string()).unwrap();
        OfficialRouteAuth {
            account_id: self.id.clone(),
            email: None,
            path: path.clone(),
            record_path: path,
            siwc_path: None,
            accepts_incoming_authorization: false,
        }
    }

    async fn router(&self, url: String, ws: bool, official: bool) -> (LocalRouter, String, String) {
        let (mut config, provider, _) = router_config(url);
        let model = format!("model-{}", self.id);
        config
            .selected_models_by_provider
            .insert(provider.clone(), vec![model.clone()]);
        config.profiles[0].supports_websockets = ws;
        let router = LocalRouter::start(&config).await.unwrap();
        if official {
            let mut snapshot = RouterSnapshot::from_config(&config);
            let route = Arc::make_mut(snapshot.routes.get_mut(&provider).unwrap());
            route.official_account = true;
            route.official_auth = Some(self.auth());
            *router.snapshot.write().unwrap() = Arc::new(snapshot);
        }
        (router, model_alias(&provider, &model), model)
    }

    async fn command(&self, name: &str, args: Value) -> Value {
        invoke_api(&self.state, name, args).await
    }
}

impl Drop for ModeTest {
    fn drop(&mut self) {
        set_settings(FailoverMode::Off, BTreeSet::new());
    }
}

fn account_entries<'a>(payload: &'a Value, list: &str, id: &str) -> Vec<&'a Value> {
    payload[list]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["accountId"] == id)
        .collect()
}

fn assert_quota(payload: &Value, id: &str, until: u64, model: &str, hits: u64) {
    let entries = account_entries(payload, "cooldowns", id);
    assert_eq!(entries.len(), 1, "{payload}");
    let e = entries[0];
    assert!(e["requestId"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(e["setAt"].as_u64().unwrap() <= payload["now"].as_u64().unwrap());
    assert_eq!(
        *e,
        json!({"accountId":id,"channel":"codex","limitFamily":"default","kind":"quota_exhausted",
        "until":until,"setAt":e["setAt"],"source":"resets_at","upstreamType":"usage_limit_reached","upstreamCode":null,
        "reachedType":null,"models":[model],"requestId":e["requestId"],"hits":hits})
    );
}

fn assert_success_release(id: &str, until: u64) {
    let payload = query();
    assert!(account_entries(&payload, "cooldowns", id).is_empty());
    let cleared = account_entries(&payload, "recentlyCleared", id);
    assert_eq!(cleared.len(), 1, "{payload}");
    let e = cleared[0];
    assert_eq!(
        *e,
        json!({"accountId":id,"channel":"codex","limitFamily":"default","kind":"quota_exhausted",
        "plannedUntil":until,"clearedAt":e["clearedAt"],"clearedBy":"success"})
    );
}

fn stable_terminal(mut event: Value) -> Value {
    assert_eq!(event["type"], "response.failed", "{event}");
    let response = event["response"].as_object_mut().unwrap();
    assert!(response.remove("id").unwrap().as_str().is_some());
    assert!(response.remove("created_at").unwrap().is_number());
    if let Some(id) = response
        .get_mut("error")
        .unwrap()
        .pointer_mut("/codey/requestId")
    {
        assert_request_id(id.as_str().unwrap());
        *id = json!("<request-id>");
    }
    event
}

fn assert_request_id(id: &str) {
    assert_eq!(id.len(), 32);
    assert!(id.bytes().all(|byte| byte.is_ascii_hexdigit()));
}

fn stable_text_error(bytes: &[u8]) -> String {
    let body = std::str::from_utf8(bytes).unwrap();
    let (message, tail) = body.rsplit_once("；请求 ID：").unwrap();
    assert_request_id(tail.strip_suffix("）\n").unwrap());
    format!("{message}；请求 ID：<request-id>）\n")
}

async fn http_turn(endpoint: &RuntimeRouterEndpoint, model: &str, stream: bool) -> (u16, Vec<u8>) {
    let response = test_http_client()
        .post(format!("{}/responses", endpoint.base_url))
        .bearer_auth(&endpoint.token)
        .json(&json!({"model":model,"input":"same request","stream":stream}))
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .unwrap();
    (
        response.status().as_u16(),
        response.bytes().await.unwrap().to_vec(),
    )
}

fn http_terminal(bytes: &[u8]) -> Value {
    parse_responses_websocket_sse_events(std::str::from_utf8(bytes).unwrap())
        .unwrap()
        .into_iter()
        .last()
        .unwrap()
}

#[tokio::test]
async fn http_router_records_only_in_observe_and_keeps_http_results_and_attempt_counts() {
    let fixture = ModeTest::new().await;
    let until = unix_timestamp() + 3600;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let recover = Arc::new(AtomicBool::new(false));
    let count = calls.clone();
    let success = recover.clone();
    let upstream = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _request = read_http_request(&mut socket).await.unwrap();
            count.fetch_add(1, Ordering::Relaxed);
            let (status, body) = if success.load(Ordering::Relaxed) {
                (
                    "200 OK",
                    json!({"id":"resp-ok","object":"response","status":"completed","output":[]}),
                )
            } else {
                ("429 Too Many Requests", json!({"error":quota(until)}))
            };
            let body = body.to_string();
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        }
    });
    let (router, alias, model) = fixture.router(url.clone(), false, true).await;
    let endpoint = router.endpoint();
    let mut results = Vec::new();
    for mode in [FailoverMode::Off, FailoverMode::Observe] {
        set_mode(mode);
        let before = calls.load(Ordering::Relaxed);
        let (status, bytes) = http_turn(&endpoint, &alias, true).await;
        assert_eq!(status, 200);
        let terminal = stable_terminal(http_terminal(&bytes));
        let (raw_status, body) = http_turn(&endpoint, &alias, false).await;
        assert_eq!(raw_status, 429);
        assert_eq!(calls.load(Ordering::Relaxed) - before, 2);
        results.push((status, terminal, raw_status, stable_text_error(&body)));
        let payload = query();
        if mode == FailoverMode::Off {
            assert!(account_entries(&payload, "cooldowns", &fixture.id).is_empty());
        } else {
            assert_quota(&payload, &fixture.id, until, &model, 2);
        }
    }
    assert_eq!(results[0], results[1]);
    recover.store(true, Ordering::Relaxed);
    assert_eq!(http_turn(&endpoint, &alias, false).await.0, 200);
    assert_success_release(&fixture.id, until);
    router.stop().await.unwrap();

    recover.store(false, Ordering::Relaxed);
    let (third_party, alias, model) = fixture.router(url, false, false).await;
    assert_eq!(
        http_turn(&third_party.endpoint(), &alias, false).await.0,
        429
    );
    assert!(
        query()["cooldowns"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| !e["models"].as_array().unwrap().iter().any(|v| v == &model))
    );
    assert_eq!(calls.load(Ordering::Relaxed), 6);
    third_party.stop().await.unwrap();
    upstream.abort();
}

type ClientWebSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn ws_turn(endpoint: &RuntimeRouterEndpoint, model: &str) -> ClientWebSocket {
    let mut socket = connect_router_websocket(endpoint).await;
    socket
        .send(WebSocketMessage::Text(
            json!({"type":"response.create","model":model,"input":"same request"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    socket
}

async fn next_ws_event(socket: &mut ClientWebSocket) -> Value {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            match socket.next().await.unwrap().unwrap() {
                WebSocketMessage::Text(text) => {
                    return serde_json::from_str(text.as_ref()).unwrap();
                }
                WebSocketMessage::Close(frame) => panic!("closed before event: {frame:?}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn websocket_router_keeps_frames_and_attempt_counts_and_clears_on_the_first_delta_once() {
    let fixture = ModeTest::new().await;
    let until = unix_timestamp() + 3600;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let finish = Arc::new(tokio::sync::Notify::new());
    let finish_upstream = finish.clone();
    let upstream = tokio::spawn(async move {
        for turn in 0..3 {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
            let request = socket.next().await.unwrap().unwrap().into_text().unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&request).unwrap()["type"],
                "response.create"
            );
            count.fetch_add(1, Ordering::Relaxed);
            let event = if turn < 2 {
                json!({"type":"error","status":429,"error":quota(until),"headers":{"x-codex-primary-used-percent":"100.0"}})
            } else {
                socket
                    .send(WebSocketMessage::Text(
                        json!({"type":"response.output_text.delta","delta":"started"})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
                finish_upstream.notified().await;
                json!({"type":"response.completed","response":{"id":"resp-ok","status":"completed","output":[]}})
            };
            socket
                .send(WebSocketMessage::Text(event.to_string().into()))
                .await
                .unwrap();
        }
    });
    let (router, alias, model) = fixture.router(url, true, true).await;
    let endpoint = router.endpoint();
    let mut events = Vec::new();
    for mode in [FailoverMode::Off, FailoverMode::Observe] {
        set_mode(mode);
        let before = calls.load(Ordering::Relaxed);
        let mut socket = ws_turn(&endpoint, &alias).await;
        let terminal = next_ws_event(&mut socket).await;
        assert!(responses_event_is_terminal(&terminal));
        events.push(stable_terminal(terminal));
        assert_eq!(calls.load(Ordering::Relaxed) - before, 1);
        let payload = query();
        if mode == FailoverMode::Off {
            assert!(account_entries(&payload, "cooldowns", &fixture.id).is_empty());
        } else {
            assert_quota(&payload, &fixture.id, until, &model, 1);
        }
        socket.close(None).await.unwrap();
    }
    assert_eq!(events[0], events[1]);
    let mut socket = ws_turn(&endpoint, &alias).await;
    assert_eq!(
        next_ws_event(&mut socket).await["type"],
        "response.output_text.delta"
    );
    assert_success_release(&fixture.id, until);
    // A concurrent rejection after the first delta must survive later events of this turn.
    let route = router
        .snapshot
        .read()
        .unwrap()
        .routes
        .values()
        .next()
        .unwrap()
        .clone();
    observe_ws_failure(
        &route,
        &model,
        &json!({"type":"error","status":429,"error":quota(until)}),
    );
    finish.notify_one();
    assert_eq!(
        next_ws_event(&mut socket).await["type"],
        "response.completed"
    );
    assert_eq!(account_entries(&query(), "cooldowns", &fixture.id).len(), 1);
    assert_eq!(calls.load(Ordering::Relaxed), 3);
    socket.close(None).await.unwrap();
    upstream.await.unwrap();
    router.stop().await.unwrap();
}

fn target(fixture: &ModeTest) -> RouteTarget {
    let (config, provider, _) = router_config("http://127.0.0.1:9/v1".into());
    let snapshot = RouterSnapshot::from_config(&config);
    let mut route = (*snapshot.routes[&provider]).clone();
    route.official_account = true;
    route.official_auth = Some(fixture.auth());
    route
}

#[tokio::test]
async fn websocket_metadata_preserves_hits_until_a_response_is_accepted() {
    const METADATA: [&str; 4] = [
        "keepalive",
        "codex.rate_limits",
        "response.rate_limits.updated",
        "session.updated",
    ];
    let fixture = ModeTest::new().await;
    let until = unix_timestamp() + 3600;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let finish = Arc::new(tokio::sync::Notify::new());
    let finish_upstream = finish.clone();
    let upstream = tokio::spawn(async move {
        for reject in [true, false] {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
            let _request = socket.next().await.unwrap().unwrap();
            for ty in METADATA {
                let frame = json!({"type":ty}).to_string();
                socket
                    .send(WebSocketMessage::Text(frame.into()))
                    .await
                    .unwrap();
            }
            let terminal = if reject {
                json!({"type":"error","status":429,"error":quota(until)})
            } else {
                let created = json!({"type":"response.created","response":{"id":"resp-accepted","status":"in_progress"}});
                socket
                    .send(WebSocketMessage::Text(created.to_string().into()))
                    .await
                    .unwrap();
                finish_upstream.notified().await;
                json!({"type":"response.completed","response":{"id":"resp-accepted","status":"completed","output":[]}})
            };
            socket
                .send(WebSocketMessage::Text(terminal.to_string().into()))
                .await
                .unwrap();
        }
    });
    let (router, alias, model) = fixture.router(url, true, true).await;
    let route = target(&fixture);
    let rejection = json!({"type":"error","status":429,"error":quota(until)});
    set_mode(FailoverMode::Observe);
    observe_ws_failure(&route, &model, &rejection);
    let initial = query();
    let set_at = &account_entries(&initial, "cooldowns", &fixture.id)[0]["setAt"];
    for expected in ["response.failed", "response.created"] {
        let mut socket = ws_turn(&router.endpoint(), &alias).await;
        for ty in METADATA {
            assert_eq!(next_ws_event(&mut socket).await["type"], ty);
        }
        assert_eq!(next_ws_event(&mut socket).await["type"], expected);
        if expected == "response.failed" {
            let payload = query();
            let entries = account_entries(&payload, "cooldowns", &fixture.id);
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0]["hits"], 2);
            assert_eq!(&entries[0]["setAt"], set_at);
            assert!(account_entries(&payload, "recentlyCleared", &fixture.id).is_empty());
        } else {
            assert_success_release(&fixture.id, until);
            observe_ws_failure(&route, &model, &rejection);
            finish.notify_one();
            assert_eq!(
                next_ws_event(&mut socket).await["type"],
                "response.completed"
            );
            let payload = query();
            assert_eq!(account_entries(&payload, "cooldowns", &fixture.id).len(), 1);
            assert_eq!(
                account_entries(&payload, "recentlyCleared", &fixture.id).len(),
                1
            );
        }
        socket.close(None).await.unwrap();
    }
    upstream.await.unwrap();
    router.stop().await.unwrap();
}

#[tokio::test]
async fn disabled_hooks_non_429s_and_third_party_websocket_errors_have_no_effect() {
    let fixture = ModeTest::new().await;
    let mut route = target(&fixture);
    let until = unix_timestamp() + 3600;
    let raw_headers = headers(&[
        ("retry-after", "900"),
        ("authorization", "secret"),
        ("x-codex-primary-window-minutes", "60"),
    ]);
    let body = json!({"error":quota(until)}).to_string();
    let wrapped = json!({"type":"error","status":429,"error":quota(until)});
    let snapshot = json!({"status":"ok","fetchedAt":unix_timestamp(),"primary":{"usedPercent":100.0,"resetsAt":until}});
    let rejected = reqwest::StatusCode::TOO_MANY_REQUESTS;
    assert!(capture_http_headers(&route, rejected, &raw_headers).is_none());
    observe_http_rejection(&route, "f", 429, Some(&raw_headers), body.as_bytes());
    observe_ws_failure(&route, "f", &wrapped);
    observe_success(&route, "f");
    reconcile_usage(&fixture.id, &snapshot);
    assert_eq!(query()["cooldowns"], json!([]));
    assert_eq!(query()["recentlyCleared"], json!([]));
    with_table(|t, _| assert!(t.snapshots.is_empty()));
    set_mode(FailoverMode::Observe);
    for status in [
        reqwest::StatusCode::OK,
        reqwest::StatusCode::SERVICE_UNAVAILABLE,
    ] {
        assert!(capture_http_headers(&route, status, &raw_headers).is_none());
    }
    let selected = capture_http_headers(&route, rejected, &raw_headers).unwrap();
    assert_eq!(selected.len(), 2);
    assert!(!selected.contains_key("authorization"));
    observe_http_rejection(&route, "f", 503, Some(&selected), body.as_bytes());
    observe_ws_failure(&route, "f", &json!({"type":"error","error":quota(until)}));
    assert!(account_entries(&query(), "cooldowns", &fixture.id).is_empty());
    observe_http_rejection(&route, "f", 429, Some(&selected), b"not json");
    let payload = query();
    let e = account_entries(&payload, "cooldowns", &fixture.id)[0];
    assert_eq!(e["kind"], "rate_limited");
    assert_eq!(e["source"], "retry_after");
    assert_eq!(
        e["until"].as_u64().unwrap() - e["setAt"].as_u64().unwrap(),
        900
    );
    clear_account(&fixture.id);
    route.official_auth = None;
    assert!(capture_http_headers(&route, rejected, &raw_headers).is_none());
    observe_ws_failure(&route, &fixture.id, &wrapped);
    assert!(
        query()["cooldowns"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| !e["models"].as_array().unwrap().contains(&json!(fixture.id)))
    );
    reconcile_usage(&fixture.id, &snapshot);
    with_table(|t, _| assert!(t.snapshots.iter().any(|(id, _, _)| id == &fixture.id)));
    set_mode(FailoverMode::Off);
    let payload = query();
    assert_eq!(payload["cooldowns"], json!([]));
    assert_eq!(payload["recentlyCleared"], json!([]));
    with_table(|t, _| assert!(t.snapshots.is_empty()));
}

#[tokio::test]
async fn active_limit_aliases_share_headers_and_reconcile_only_the_default_family() {
    let fixture = ModeTest::new().await;
    let route = target(&fixture);
    set_mode(FailoverMode::Observe);
    let now = unix_timestamp();
    let full =
        json!({"status":"ok","fetchedAt":now,"primary":{"usedPercent":100,"resetsAt":now+7200}});
    reconcile_usage(&fixture.id, &full);
    let mut event = json!({"type":"error","status":429,"error":{"type":"usage_limit_reached"},
        "headers":{"x-codex-primary-used-percent":100}});
    for (i, alias) in [
        None,
        Some(""),
        Some("  "),
        Some("codex"),
        Some("CODEX"),
        Some(" codex "),
    ]
    .into_iter()
    .enumerate()
    {
        if let Some(value) = alias {
            event["headers"]["x-codex-active-limit"] = value.into();
        }
        let until = now + 600 + i as u64;
        event["headers"]["x-codex-primary-reset-at"] = until.into();
        observe_ws_failure(&route, "m", &event);
        let payload = query();
        let entries = account_entries(&payload, "cooldowns", &fixture.id);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["limitFamily"], "default");
        assert_eq!(entries[0]["source"], "rate_limit_headers");
        assert_eq!(entries[0]["until"], until);
        assert_eq!(entries[0]["hits"], i + 1);
    }
    for alias in ["codex_other", "codex-other"] {
        event["headers"] = json!({"x-codex-active-limit":alias});
        observe_ws_failure(&route, "m", &event);
    }
    let healthy =
        json!({"status":"ok","fetchedAt":unix_timestamp()+1,"primary":{"usedPercent":97}});
    reconcile_usage(&fixture.id, &healthy);
    let payload = query();
    let entries = account_entries(&payload, "cooldowns", &fixture.id);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["limitFamily"], "codex_other");
    assert_eq!(entries[0]["hits"], 2);
    assert_eq!(entries[0]["source"], "default");
    let cleared = account_entries(&payload, "recentlyCleared", &fixture.id);
    assert_eq!(cleared.len(), 1);
    assert_eq!(cleared[0]["limitFamily"], "default");
    assert_eq!(cleared[0]["clearedBy"], "usage");
}

#[tokio::test]
async fn usage_fallback_and_reconciliation_only_use_successful_snapshots() {
    let fixture = ModeTest::new().await;
    let mut route = target(&fixture);
    set_mode(FailoverMode::Observe);
    let now = unix_timestamp();
    let until = now + 3600;
    let full =
        json!({"status":"ok","fetchedAt":now,"secondary":{"usedPercent":100.0,"resetsAt":until}});
    reconcile_usage(&fixture.id, &full);
    let snapshot = query();
    let confirmed = account_entries(&snapshot, "cooldowns", &fixture.id);
    assert_eq!(confirmed.len(), 1);
    assert_eq!(confirmed[0]["source"], "usage_snapshot");
    assert_eq!(confirmed[0]["until"], until);
    assert_eq!(confirmed[0]["hits"], 0);
    let wrapped = json!({"type":"error","status":429,"error":{"type":"usage_limit_reached"}});
    observe_ws_failure(&route, "m", &wrapped);
    route.official_auth.as_mut().unwrap().siwc_path = Some(fixture.dir.path().join("siwc.json"));
    observe_ws_failure(&route, "m", &wrapped);
    let payload = query();
    let entries = account_entries(&payload, "cooldowns", &fixture.id);
    assert_eq!(entries.len(), 2);
    assert!(
        entries
            .iter()
            .all(|e| e["until"] == until && e["source"] == "usage_snapshot")
    );
    let mut healthy = json!({"status":"ok","stale":true,"fetchedAt":unix_timestamp()+1,"primary":{"usedPercent":99.5}});
    reconcile_usage(&fixture.id, &healthy);
    healthy["stale"] = false.into();
    healthy["status"] = "error".into();
    reconcile_usage(&fixture.id, &healthy);
    assert_eq!(account_entries(&query(), "cooldowns", &fixture.id).len(), 2);
    healthy["status"] = "ok".into();
    reconcile_usage(&fixture.id, &healthy);
    let payload = query();
    assert_eq!(
        account_entries(&payload, "cooldowns", &fixture.id)[0]["channel"],
        "siwc"
    );
    let cleared = account_entries(&payload, "recentlyCleared", &fixture.id);
    assert_eq!(cleared.len(), 1);
    assert_eq!(cleared[0]["channel"], "codex");
    assert_eq!(cleared[0]["clearedBy"], "usage");
}

#[tokio::test]
async fn default_account_and_mode_round_trip_independently_including_legacy_values() {
    let fixture = ModeTest::new().await;
    let store = fixture.state.official_accounts();
    let reopened = || OfficialAccountStore::for_config_path(fixture.state.store.path());
    assert_eq!(store.failover_settings().unwrap().0, FailoverMode::Off);
    store.set_default_account_id(Some(&fixture.id)).unwrap();
    store.set_failover_mode(FailoverMode::Observe).unwrap();
    assert_eq!(
        reopened().failover_settings().unwrap().0,
        FailoverMode::Observe
    );
    assert_eq!(
        reopened().default_account_id().unwrap().as_ref(),
        Some(&fixture.id)
    );
    store.set_default_account_id(None).unwrap();
    assert_eq!(
        reopened().failover_settings().unwrap().0,
        FailoverMode::Observe
    );
    let file = fixture
        .dir
        .path()
        .join(crate::official_accounts::ACCOUNTS_DIR_NAME)
        .join("default.json");
    let read_json = || serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(
        read_json(),
        json!({"defaultAccountId":null,"failoverMode":"observe"})
    );
    for mode in [
        None,
        Some(json!("future_mode")),
        Some(json!(42)),
        Some(Value::Null),
        Some(json!({"future":true})),
    ] {
        let mut raw = json!({"defaultAccountId":fixture.id});
        if let Some(mode) = mode {
            raw["failoverMode"] = mode;
        }
        std::fs::write(&file, raw.to_string()).unwrap();
        assert_eq!(reopened().failover_settings().unwrap().0, FailoverMode::Off);
        assert_eq!(
            reopened().default_account_id().unwrap().as_ref(),
            Some(&fixture.id)
        );
    }
    store.set_failover_mode(FailoverMode::Off).unwrap();
    assert_eq!(
        read_json(),
        json!({"defaultAccountId":fixture.id,"failoverMode":"off"})
    );
}

#[tokio::test]
async fn only_a_default_account_write_repairs_an_unreadable_default_file() {
    let fixture = ModeTest::new().await;
    let store = fixture.state.official_accounts();
    let file = fixture
        .dir
        .path()
        .join(crate::official_accounts::ACCOUNTS_DIR_NAME)
        .join("default.json");
    store.set_failover_mode(FailoverMode::Observe).unwrap();
    let other = tempfile::tempdir().unwrap();
    let _other_state = AppState::with_test_store(other.path());
    assert_eq!(query()["mode"], "observe");

    let invalid = b"{broken json";
    std::fs::write(&file, invalid).unwrap();
    let error = store.set_failover_mode(FailoverMode::Off).unwrap_err();
    assert_eq!(error.to_string(), "默认官方账号记录格式无效");
    assert_eq!(std::fs::read(&file).unwrap(), invalid);
    assert_eq!(query()["mode"], "observe");

    store.set_default_account_id(Some(&fixture.id)).unwrap();
    assert_eq!(
        store.default_account_id().unwrap().as_ref(),
        Some(&fixture.id)
    );
    assert_eq!(store.failover_settings().unwrap().0, FailoverMode::Off);
    assert_eq!(query()["mode"], "off");

    let dir = other.path().join("accounts");
    let unreadable = dir.join("default.json");
    std::fs::create_dir_all(&unreadable).unwrap();
    let error = OfficialAccountStore::new(dir)
        .set_failover_mode(FailoverMode::Observe)
        .unwrap_err();
    assert_eq!(error.to_string(), "读取默认官方账号记录失败");
    assert!(unreadable.is_dir());
}

#[tokio::test]
async fn commands_validate_arguments_clear_one_account_and_expire_on_access() {
    let fixture = ModeTest::new().await;
    const SET: &str = "set_official_account_failover_mode";
    const QUERY: &str = "query_official_account_cooldowns";
    const CLEAR: &str = "clear_official_account_cooldown";
    let off = fixture.command(QUERY, json!({})).await;
    assert_eq!(
        off,
        json!({"status":"ok","mode":"off","now":off["now"],"cooldowns":[],"recentlyCleared":[],"disabledAccountIds":[]})
    );
    assert!(off["now"].is_u64());
    for (name, args) in [
        (SET, json!({})),
        (SET, json!({"mode":"future_mode"})),
        (SET, json!({"mode":4})),
        (CLEAR, json!({"accountId":" "})),
        (CLEAR, json!({})),
    ] {
        assert_eq!(fixture.command(name, args).await["status"], "failed");
    }
    assert_eq!(fixture.command(QUERY, json!({})).await["mode"], "off");
    let on = fixture.command(SET, json!({"mode":"observe"})).await;
    assert_eq!(
        on,
        json!({"status":"ok","mode":"observe","now":on["now"],"cooldowns":on["cooldowns"],"recentlyCleared":on["recentlyCleared"],"disabledAccountIds":[]})
    );
    let mut route = target(&fixture);
    let until = unix_timestamp() + 1800;
    let event = json!({"type":"error","status_code":429,"error":quota(until)});
    observe_ws_failure(&route, "m", &event);
    let mut family = event.clone();
    family["headers"] = json!({"x-codex-active-limit":" Other "});
    observe_ws_failure(&route, "m", &family);
    let second = format!("{}-2", fixture.id);
    route.official_auth.as_mut().unwrap().account_id = second.clone();
    observe_ws_failure(&route, "m", &event);
    let visible = fixture.command(QUERY, json!({})).await;
    assert_eq!(account_entries(&visible, "cooldowns", &fixture.id).len(), 2);
    let visible = fixture
        .command(CLEAR, json!({"accountId":fixture.id}))
        .await;
    assert_eq!(visible["status"], "ok");
    assert!(account_entries(&visible, "cooldowns", &fixture.id).is_empty());
    assert_eq!(account_entries(&visible, "cooldowns", &second).len(), 1);
    let cleared = account_entries(&visible, "recentlyCleared", &fixture.id);
    assert_eq!(cleared.len(), 2);
    for e in cleared {
        assert_eq!(
            *e,
            json!({"accountId":fixture.id,"channel":"codex","limitFamily":e["limitFamily"],"kind":"quota_exhausted",
            "plannedUntil":until,"clearedAt":visible["now"],"clearedBy":"manual"})
        );
    }
    // Seed the clock boundary directly, then go through the same query as the frontend.
    with_table(|t, now| {
        let mut why = cause(Value::Null);
        why.until = now;
        t.record(
            key(&fixture.id, Channel::Codex, "default"),
            why,
            "m",
            None,
            now - 60,
        );
    });
    let expired = fixture.command(QUERY, json!({})).await;
    assert!(account_entries(&expired, "cooldowns", &fixture.id).is_empty());
    assert_eq!(
        account_entries(&expired, "recentlyCleared", &fixture.id)[0]["clearedBy"],
        "expired"
    );
    let off = fixture.command(SET, json!({"mode":"off"})).await;
    assert_eq!(
        off,
        json!({"status":"ok","mode":"off","now":off["now"],"cooldowns":[],"recentlyCleared":[],"disabledAccountIds":[]})
    );
    let file = fixture
        .dir
        .path()
        .join(crate::official_accounts::ACCOUNTS_DIR_NAME)
        .join("default.json");
    std::fs::write(&file, "invalid JSON").unwrap();
    assert_eq!(
        fixture.command(SET, json!({"mode":"observe"})).await["status"],
        "failed"
    );
    assert_eq!(fixture.command(QUERY, json!({})).await["mode"], "off");
}

#[tokio::test]
async fn siwc_subscription_sharing_usage_limit_records_quota_cooldown_across_http_sse_and_ws() {
    let fixture = ModeTest::new().await;
    set_mode(FailoverMode::Switch);
    let mut route = target(&fixture);
    route.official_auth.as_mut().unwrap().siwc_path = Some(fixture.dir.path().join("siwc.json"));
    let now = unix_timestamp();
    let snapshot_reset = now + 3600;
    reconcile_usage(
        &fixture.id,
        &json!({
            "status": "ok",
            "fetchedAt": now,
            "primary": {"usedPercent": 100.0, "resetsAt": snapshot_reset},
            "secondary": {"usedPercent": 40.0, "resetsAt": now + 86400}
        }),
    );

    // HTTP 403 SIWC Subscription Sharing usage limit records QuotaExhausted using snapshot reset.
    let body = serde_json::to_vec(&json!({
        "error": {
            "type": "invalid_request_error",
            "code": "subscription_sharing_usage_limit_exceeded",
            "message": "The ChatGPT user has reached their Subscription Sharing usage limit."
        }
    }))
    .unwrap();
    let captured = capture_http_headers(&route, reqwest::StatusCode::FORBIDDEN, &HeaderMap::new())
        .expect("SIWC 4xx headers are captured");
    let hit = observe_http_rejection(&route, "gpt-6.2-astra", 403, Some(&captured), &body)
        .expect("SIWC 403 usage limit is observed");
    assert_eq!(hit.kind, Kind::QuotaExhausted);
    assert_eq!(hit.until, snapshot_reset);
    assert!(hit.triggers_failover);
    clear_account(&fixture.id);

    // HTTP 200 SSE response.failed on SIWC records cooldown and blocks pre-send.
    let sse_failure = json!({
        "type": "response.failed",
        "response": {
            "status": "failed",
            "error": {
                "type": "invalid_request_error",
                "code": "invalid_prompt",
                "message": "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead."
            }
        }
    });
    let hit = scoping_sse(Arc::new(route.clone()), "gpt-6.2-astra".into(), async {
        observe_current_sse_failure(&sse_failure)
    })
    .await
    .expect("SIWC SSE response.failed is observed");
    assert_eq!(hit.kind, Kind::QuotaExhausted);
    assert_eq!(hit.until, snapshot_reset);
    assert!(hit.triggers_failover);
    assert!(switch_view(|view| view.blocks_model(&route, "gpt-6.2-astra")).unwrap());
    clear_account(&fixture.id);

    // WS response.failed on SIWC records cooldown as well, while Codex channel ignores non-429s.
    let ws_hit = observe_ws_failure(&route, "gpt-6.2-astra", &sse_failure)
        .expect("SIWC WS response.failed is observed");
    assert_eq!(ws_hit.kind, Kind::QuotaExhausted);
    assert!(ws_hit.triggers_failover);

    let codex_route = target(&fixture);
    assert!(observe_ws_failure(&codex_route, "gpt-6.2-astra", &sse_failure).is_none());
    assert!(
        observe_http_rejection(
            &codex_route,
            "gpt-6.2-astra",
            403,
            Some(&HeaderMap::new()),
            &body
        )
        .is_none()
    );
}
