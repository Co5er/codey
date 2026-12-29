use super::*;
use rusqlite::Connection;
use serde_json::json;
use std::fs;
use std::io::Write;

fn append(path: &Path, records: Vec<Value>) {
    let mut file = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(path)
        .unwrap();
    for record in records {
        writeln!(file, "{record}").unwrap();
    }
}

fn meta(id: &str, scoped: bool) -> Value {
    json!({"type":"session_meta","payload":{"id":id,"model_provider":"openai",
        "creator_account_id":"remote","account_scoped":scoped}})
}

fn event(id: &str, rid: &str) -> Value {
    json!({"type":"token_usage_record","timestamp":"2026-01-01T00:00:01.000Z","payload":{
        "model":"gpt-6.3-astra","response_id":rid,"thread_id":id,"session_id":id,
        "usage":{"input_tokens":300000,"output_tokens":7,"cached_input_tokens":1200,
            "cache_write_input_tokens":99,"reasoning_output_tokens":4,"total_tokens":300007}
    }})
}

fn legacy(total: u64) -> Value {
    json!({"type":"event_msg","timestamp":"2026-01-01T00:00:01Z","payload":{
        "type":"token_count","info":{"total_token_usage":{"total_tokens":total},
            "last_token_usage":{"input_tokens":30,"output_tokens":10,"total_tokens":40}}
    }})
}

fn fixture(dir: &Path) -> (OfficialAccountStore, PathBuf) {
    let accounts = dir.join("accounts");
    fs::create_dir_all(&accounts).unwrap();
    fs::write(
        accounts.join("local.json"),
        json!({"id":"local","accountId":"remote","addedAt":1,"auth":{}}).to_string(),
    )
    .unwrap();
    let session = dir.join("archived_sessions").join("rollout-test.jsonl");
    fs::create_dir_all(session.parent().unwrap()).unwrap();
    let db = Connection::open(dir.join("state_5.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, model_provider TEXT, updated_at INTEGER);
    INSERT INTO threads VALUES('s','archived_sessions/rollout-test.jsonl','openai',strftime('%s','now'));").unwrap();
    (OfficialAccountStore::new(accounts), session)
}
const AT: u64 = 1767225601000;

#[test]
fn native_quota_reads_paged_history_across_days_and_skips_unrelated_databases() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (accounts, _) = fixture(root);
    const ID: &str = "019cca62-ec6c-7000-aaa1-f0ee9a985caf";
    let other = "019cca62-ec6c-7000-aaa1-f0ee9a985cab";
    fs::create_dir_all(root.join("sqlite")).unwrap();
    Connection::open(root.join("sqlite/codex-dev.db"))
        .unwrap()
        .execute_batch("CREATE TABLE local_thread_catalog(id TEXT)")
        .unwrap();
    for (day, suffix, response) in [
        ("01", "", "a"),
        ("02", "_page2", "b"),
        ("03", "_page3", "c"),
    ] {
        let dir = root.join("sessions/2026/01").join(day);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("rollout-day-{ID}{suffix}.jsonl"));
        append(
            &file,
            vec![meta(ID, true), event(ID, response), event(ID, "shared")],
        );
        if day == "03" {
            Connection::open(root.join("state_5.sqlite"))
                .unwrap()
                .execute(
                    "UPDATE threads SET id=?1,rollout_path=?2",
                    (ID, file.to_str().unwrap()),
                )
                .unwrap();
            append(
                &dir.join(format!("rollout-day-{ID}_foreign.jsonl")),
                vec![meta(other, true), event(ID, "foreign")],
            );
        }
    }
    let usage = collect(root, root, &accounts, None, AT, AT + 1).unwrap();
    assert_eq!(usage.groups[0].calls, 4);
    assert!(!usage.partial);
}

#[test]
fn native_quota_uses_per_response_account_and_deduplicates_overlapping_route() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (accounts, path) = fixture(root);
    append(
        &path,
        vec![
            meta("foreign", true),
            event("s", "before"),
            meta("s", true),
            json!({"type":"turn_context","payload":{"model":"gpt-6.3-astra","service_tier":"priority"}}),
            legacy(40),
            event("s", "1"),
            event("s", "1"),
            legacy(41),
            event("foreign", "2"),
            event("s", "3"),
        ],
    );
    let get = |id| collect(root, root, &accounts, id, AT, AT + 100).unwrap();
    let result = get(Some("local"));
    assert_eq!(result.groups.len(), 1);
    let group = &result.groups[0];
    assert_eq!(
        (group.calls, group.total_tokens, group.output_tokens),
        (2, 600014, 14)
    );
    assert!(group.long_context);
    assert_eq!(group.requested_service_tier.as_deref(), Some("priority"));
    assert_eq!(group.cached_input_tokens, 2400);
    assert_eq!(group.cache_creation_input_tokens, 198);
    assert!(get(Some("other")).groups.is_empty());
    assert!(
        collect(root, root, &accounts, None, AT - 100, AT)
            .unwrap()
            .groups
            .is_empty()
    );
    let db = Connection::open(root.join(SQLITE_FILE_NAME)).unwrap();
    db.execute_batch("CREATE TABLE route_request_logs(codex_session_id TEXT,input_tokens INTEGER,output_tokens INTEGER,
        timestamp_unix_ms INTEGER,total_duration_ms INTEGER);
        INSERT INTO route_request_logs VALUES ('local:s',300000,7,1767225600000,1000),
        ('other',300000,7,1767225600000,1000);").unwrap();
    assert_eq!(get(Some("local")).groups[0].calls, 1);
    append(&path, vec![event("s", "more")]);
    assert_eq!(get(Some("local")).groups[0].calls, 2);
}

#[test]
fn native_quota_does_not_guess_unscoped_unknown_or_ambiguous_accounts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (accounts, path) = fixture(root);
    let mut mismatch = event("s", "2");
    mismatch["payload"]["account_id"] = json!("different");
    append(
        &path,
        vec![
            meta("s", false),
            event("s", "1"),
            meta("s", true),
            mismatch,
            event("s", "3"),
        ],
    );
    let get = |id| collect(root, root, &accounts, id, AT, AT + 1).unwrap();
    assert_eq!(get(Some("local")).groups[0].calls, 1);
    assert!(get(Some("local")).unassigned_groups.is_empty());
    assert_eq!(get(None).unassigned_groups[0].calls, 2);
    fs::write(
        root.join("accounts").join("second.json"),
        json!({"id":"second","accountId":"remote","addedAt":2,"auth":{}}).to_string(),
    )
    .unwrap();
    assert!(get(Some("local")).groups.is_empty());
    assert_eq!(get(None).unassigned_groups[0].calls, 3);
}

#[test]
fn native_quota_legacy_counts_increments_only_and_rejects_untrusted_paths() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (accounts, path) = fixture(root);
    append(
        &path,
        vec![
            meta("s", true),
            json!({"type":"turn_context","payload":{"model":"gpt-6.2-sol"}}),
            legacy(100),
            legacy(100),
            legacy(140),
        ],
    );
    let get = || collect(root, root, &accounts, Some("local"), AT, AT + 1).unwrap();
    let result = get();
    assert_eq!(result.groups[0].total_tokens, 80);
    assert_eq!(result.groups[0].model, "gpt-6.2-sol");
    let db = Connection::open(root.join("state_5.sqlite")).unwrap();
    db.execute_batch("UPDATE threads SET model_provider='codey_router'")
        .unwrap();
    assert!(get().groups.is_empty());
    fs::copy(&path, root.join("other.jsonl")).unwrap();
    db.execute_batch("UPDATE threads SET model_provider='openai',rollout_path='other.jsonl'")
        .unwrap();
    assert!(get().groups.is_empty());
    assert!(get().partial);
}
