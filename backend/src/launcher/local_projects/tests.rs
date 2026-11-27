use super::*;

const OWNER: &str = "new-owner";
const IDENTITY: &str = "local:test-home";

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, metadata TEXT, position INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
        CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT);").unwrap();
    db
}

fn add_project(db: &Connection, id: &str, metadata: &str) -> String {
    let root = std::env::temp_dir().join(id).to_string_lossy().into_owned();
    db.execute(
        "INSERT INTO projects VALUES (?1, ?1, ?2, 0, 1, 2)",
        rusqlite::params![id, metadata],
    )
    .unwrap();
    db.execute(
        "INSERT INTO project_roots VALUES (?1, 0, ?2)",
        rusqlite::params![id, root],
    )
    .unwrap();
    root
}

fn old_globals(root: &str) -> Value {
    json!({
        "local-projects": {"legacy": {"id":"legacy","name":"old name","rootPaths":[root],"createdAt":1,"updatedAt":1}},
        IDS: {IDENTITY: {"legacy":"server"}},
        "project-order": ["legacy"],
        "thread-project-assignments": {
            "local-thread":{"projectKind":"local","projectId":"legacy"},
            "cloud-thread":{"projectKind":"cloud","projectId":"legacy"},
            "remote-thread":{"projectKind":"local","projectId":"legacy"}
        },
        "thread-project-membership-host-ids":{"local-thread":"local","remote-thread":"ssh-host"},
        "remote-projects":{"remote":{"secret":"do not copy"}}
    })
}

fn scoped_state(globals: Value, owner: &str) -> Value {
    json!({ACCOUNT_STATE:{"owner":owner,"inactive":{"old-owner":{"atoms":{"account-only":"old"},"globals":globals}}},
        "electron-persisted-atom-state":{"account-only":"current"},"unrelated":"preserve"})
}

#[test]
fn restores_only_local_projects_and_assignments_for_the_current_owner() {
    let db = database();
    let root = add_project(&db, "server", "{}");
    let mut state = scoped_state(old_globals(&root), OWNER);
    let inactive = state[ACCOUNT_STATE]["inactive"].clone();
    assert_eq!(
        merge_local_projects(&mut state, OWNER, IDENTITY, &db, &[]).unwrap(),
        1
    );
    assert_eq!(
        state[PROJECTS]["legacy"]["name"], "server",
        "database name is authoritative"
    );
    assert_eq!(state[IDS][IDENTITY]["legacy"], "server");
    assert_eq!(state["project-order"], json!(["legacy"]));
    assert_eq!(
        state["thread-project-assignments"]
            .as_object()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        state["thread-project-membership-host-ids"]["local-thread"],
        "local"
    );
    assert!(state.get("remote-projects").is_none());
    assert_eq!(state[ACCOUNT_STATE]["inactive"], inactive);
    assert_eq!(
        state["electron-persisted-atom-state"]["account-only"],
        "current"
    );
    let once = state.clone();
    assert_eq!(
        merge_local_projects(&mut state, OWNER, IDENTITY, &db, &[]).unwrap(),
        0
    );
    assert_eq!(state, once);
}

#[test]
fn stages_projects_in_the_target_scope_before_native_account_selection() {
    let db = database();
    let root = add_project(&db, "server", "{}");
    let mut state = scoped_state(old_globals(&root), "another-owner");
    state[ACCOUNT_STATE]["inactive"][OWNER] =
        json!({"atoms":{"keep":"private"},"globals":{"project-order":["existing"],"keep":7}});
    assert_eq!(
        merge_local_projects(&mut state, OWNER, IDENTITY, &db, &[]).unwrap(),
        1
    );
    assert!(
        state.get(PROJECTS).is_none(),
        "active account is not overwritten"
    );
    let target = &state[ACCOUNT_STATE]["inactive"][OWNER];
    assert_eq!(target["atoms"], json!({"keep":"private"}));
    assert_eq!(
        target["globals"]["project-order"],
        json!(["existing", "legacy"])
    );
    assert_eq!(target["globals"]["keep"], 7);
    assert!(target["globals"][PROJECTS]["legacy"].is_object());
}

#[test]
fn skips_deleted_cloud_conflicting_and_changed_projects() {
    for scenario in [
        "missing-db",
        "cloud-cache",
        "cloud-db",
        "retired",
        "pending-delete",
        "target-tombstone",
        "target-existing",
        "changed-root",
        "other-home",
    ] {
        let db = database();
        let root = add_project(
            &db,
            "server",
            if scenario == "cloud-db" {
                r#"{"chatgpt.backing":"account-specific"}"#
            } else {
                "{}"
            },
        );
        let mut globals = old_globals(&root);
        match scenario {
            "missing-db" => {
                db.execute("DELETE FROM projects", []).unwrap();
            }
            "cloud-cache" => {
                globals[PROJECTS]["legacy"]["chatGptBacking"] = json!({"accountId":"other"})
            }
            "retired" => {
                globals[PROJECTS]["legacy"]["retiredChatGptBacking"] = json!({"accountId":"other"})
            }
            "pending-delete" => {
                globals[DELETIONS] =
                    json!({IDENTITY:{"legacy":{"projectId":"server","deleteAfterMs":0}}})
            }
            "changed-root" => globals[PROJECTS]["legacy"]["rootPaths"] = json!(["different"]),
            "other-home" => globals[IDS] = json!({"local:elsewhere":{"legacy":"server"}}),
            _ => {}
        }
        let mut state = scoped_state(globals, OWNER);
        if scenario == "target-tombstone" {
            state[IDS] = json!({IDENTITY:{"legacy":"server"}});
        }
        if scenario == "target-existing" {
            state[PROJECTS] = json!({"legacy":{"name":"keep current"}});
        }
        let before = state.clone();
        assert_eq!(
            merge_local_projects(&mut state, OWNER, IDENTITY, &db, &[]).unwrap(),
            0,
            "{scenario}"
        );
        assert_eq!(state, before, "{scenario}");
    }
}

#[test]
fn existing_target_assignments_are_never_replaced() {
    let db = database();
    let root = add_project(&db, "server", "{}");
    let mut state = scoped_state(old_globals(&root), OWNER);
    state["thread-project-assignments"] =
        json!({"local-thread":{"projectKind":"local","projectId":"other"}});
    merge_local_projects(&mut state, OWNER, IDENTITY, &db, &[]).unwrap();
    assert_eq!(
        state["thread-project-assignments"]["local-thread"]["projectId"],
        "other"
    );
}

fn auth(user: &str, account: &str) -> Value {
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({"https://api.openai.com/auth":{"chatgpt_user_id":user,"chatgpt_account_id":account}})).unwrap());
    json!({"auth_mode":"chatgpt","tokens":{"account_id":account,"id_token":format!("header.{payload}.signature")}})
}

#[test]
fn owner_matches_native_account_hash_and_rejects_mismatched_credentials() {
    let mut login = auth("user", "account");
    assert_eq!(
        auth_owner(&login),
        Some(format!("{:x}", Sha256::digest(br#"["user","account"]"#)))
    );
    login["tokens"]["account_id"] = json!("different");
    assert_eq!(auth_owner(&login), None);
    assert_eq!(auth_owner(&json!({"auth_mode":"apikey"})), None);
}

#[test]
fn stopped_startup_restore_backs_up_original_and_does_not_write_database() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let db_path = home.join("state_5.sqlite");
    let db = database();
    let root = add_project(&db, "server", "{}");
    // VACUUM INTO yields a standalone fixture without requiring the backup feature.
    db.execute("VACUUM INTO ?1", [db_path.to_str().unwrap()])
        .unwrap();
    let login = auth("user", "account");
    let owner = auth_owner(&login).unwrap();
    let mut globals = old_globals(&root);
    globals[IDS] = json!({format!("local:{}",home.display()):{"legacy":"server"}});
    let state = scoped_state(globals, &owner);
    let original = serde_json::to_vec(&state).unwrap();
    fs::write(home.join(STATE), &original).unwrap();
    fs::write(home.join("auth.json"), serde_json::to_vec(&login).unwrap()).unwrap();
    let database_bytes = fs::read(&db_path).unwrap();
    assert_eq!(restore(home).unwrap(), 1);
    assert_eq!(fs::read(&db_path).unwrap(), database_bytes);
    let backup = fs::read_dir(home.join("backups_state/codey-local-projects"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(fs::read(backup.join(STATE)).unwrap(), original);
    assert_eq!(restore(home).unwrap(), 0);
    fs::write(home.join(STATE), b"{broken").unwrap();
    assert!(
        restore(home).is_ok(),
        "a valid independent backup is available"
    );
    assert!(serde_json::from_slice::<Value>(&fs::read(home.join(STATE)).unwrap()).is_ok());
}

#[test]
#[ignore = "requires the sanitized local incident fixture"]
fn local_incident_fixture_restores_five_projects() {
    let path = std::env::var("CODEY_PROJECT_RECOVERY_FIXTURE").expect("fixture path");
    let fixture: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    let db = database();
    for row in fixture["projects"].as_array().unwrap() {
        db.execute(
            "INSERT INTO projects VALUES (?1,?2,?3,?4,?5,?6)",
            rusqlite::params![
                row["id"].as_str(),
                row["name"].as_str(),
                row["metadata"].as_str(),
                row["position"].as_i64(),
                row["created_at_ms"].as_i64(),
                row["updated_at_ms"].as_i64()
            ],
        )
        .unwrap();
    }
    for row in fixture["roots"].as_array().unwrap() {
        db.execute(
            "INSERT INTO project_roots VALUES (?1,?2,?3)",
            rusqlite::params![
                row["project_id"].as_str(),
                row["position"].as_i64(),
                row["path"].as_str()
            ],
        )
        .unwrap();
    }
    let mut state = fixture["state"].clone();
    assert_eq!(
        merge_local_projects(
            &mut state,
            fixture["owner"].as_str().unwrap(),
            fixture["identity"].as_str().unwrap(),
            &db,
            &[]
        )
        .unwrap(),
        5
    );
    assert_eq!(state[PROJECTS].as_object().unwrap().len(), 5);
    assert_eq!(
        state["thread-project-assignments"]
            .as_object()
            .unwrap()
            .len(),
        fixture["expectedAssignments"].as_u64().unwrap() as usize
    );
    assert_eq!(
        merge_local_projects(
            &mut state,
            fixture["owner"].as_str().unwrap(),
            fixture["identity"].as_str().unwrap(),
            &db,
            &[]
        )
        .unwrap(),
        0
    );
}

fn write_disk_fixture(home: &Path, state: &Value) -> Value {
    let db = database();
    let root = add_project(&db, "server", "{}");
    db.execute(
        "VACUUM INTO ?1",
        [home.join("state_5.sqlite").to_str().unwrap()],
    )
    .unwrap();
    fs::write(home.join(STATE), serde_json::to_vec(state).unwrap()).unwrap();
    fs::write(
        home.join("auth.json"),
        serde_json::to_vec(&auth("user", "account")).unwrap(),
    )
    .unwrap();
    let mut saved = scoped_state(old_globals(&root), "previous-owner");
    saved[ACCOUNT_STATE]["inactive"]["old-owner"]["globals"][IDS] =
        json!({format!("local:{}",home.display()):{"legacy":"server"}});
    saved
}

#[test]
fn restores_from_independent_backup_after_native_cache_was_reset() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let current = json!({ACCOUNT_STATE:{"owner":"desktop-owner","inactive":{}},PROJECTS:{},"unrelated":"keep current"});
    let saved = write_disk_fixture(home, &current);
    let backup_dir = home.join("backups_state/codey-local-projects/100");
    fs::create_dir_all(&backup_dir).unwrap();
    fs::write(backup_dir.join(STATE), serde_json::to_vec(&saved).unwrap()).unwrap();
    let db_before = fs::read(home.join("state_5.sqlite")).unwrap();
    assert_eq!(
        restore(home).unwrap(),
        2,
        "restore both native and next-login local cache"
    );
    let restored: Value = serde_json::from_slice(&fs::read(home.join(STATE)).unwrap()).unwrap();
    assert!(restored[PROJECTS]["legacy"].is_object());
    let next_owner = auth_owner(&auth("user", "account")).unwrap();
    assert!(
        restored[ACCOUNT_STATE]["inactive"][next_owner]["globals"][PROJECTS]["legacy"].is_object()
    );
    assert!(
        restored[ACCOUNT_STATE]["inactive"]
            .get("old-owner")
            .is_none(),
        "do not import another account's atoms/cloud state"
    );
    assert_eq!(restored["unrelated"], "keep current");
    assert_eq!(fs::read(home.join("state_5.sqlite")).unwrap(), db_before);
    let once = fs::read(home.join(STATE)).unwrap();
    assert_eq!(restore(home).unwrap(), 0);
    assert_eq!(fs::read(home.join(STATE)).unwrap(), once);
}

#[test]
fn preserves_corrupt_original_and_recovers_from_last_valid_backup() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let saved = write_disk_fixture(home, &json!({}));
    let backup_dir = home.join("backups_state/codey-local-projects/100");
    fs::create_dir_all(&backup_dir).unwrap();
    fs::write(backup_dir.join(STATE), serde_json::to_vec(&saved).unwrap()).unwrap();
    let broken = vec![0_u8; 128];
    fs::write(home.join(STATE), &broken).unwrap();
    fs::write(home.join(format!("{STATE}.bak")), &broken).unwrap();
    assert!(restore(home).unwrap() > 0);
    let restored: Value = serde_json::from_slice(&fs::read(home.join(STATE)).unwrap()).unwrap();
    assert!(restored[PROJECTS]["legacy"].is_object());
    assert!(
        fs::read_dir(home.join("backups_state/codey-local-projects"))
            .unwrap()
            .any(|entry| {
                fs::read(entry.unwrap().path().join(STATE)).ok().as_ref() == Some(&broken)
            }),
        "preserve the corrupt file before replacement"
    );
}

#[test]
fn corrupt_state_without_a_valid_backup_is_preserved_with_a_clear_error() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    write_disk_fixture(home, &json!({}));
    fs::write(home.join(STATE), b"{broken").unwrap();
    let error = restore(home).unwrap_err();
    assert!(error.to_string().contains(STATE));
    assert_eq!(fs::read(home.join(STATE)).unwrap(), b"{broken");
}

#[test]
#[ignore = "requires the sanitized local incident fixture"]
fn reset_incident_fixture_restores_projects_and_memberships_to_both_scopes() {
    let path = std::env::var("CODEY_PROJECT_RECOVERY_FIXTURE").expect("fixture path");
    let fixture: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let db = database();
    for row in fixture["projects"].as_array().unwrap() {
        db.execute(
            "INSERT INTO projects VALUES (?1,?2,?3,?4,?5,?6)",
            rusqlite::params![
                row["id"].as_str(),
                row["name"].as_str(),
                row["metadata"].as_str(),
                row["position"].as_i64(),
                row["created_at_ms"].as_i64(),
                row["updated_at_ms"].as_i64()
            ],
        )
        .unwrap();
    }
    for row in fixture["roots"].as_array().unwrap() {
        db.execute(
            "INSERT INTO project_roots VALUES (?1,?2,?3)",
            rusqlite::params![
                row["project_id"].as_str(),
                row["position"].as_i64(),
                row["path"].as_str()
            ],
        )
        .unwrap();
    }
    db.execute(
        "VACUUM INTO ?1",
        [home.join("state_5.sqlite").to_str().unwrap()],
    )
    .unwrap();
    let mut backup = fixture["state"].clone();
    let identity = format!("local:{}", home.display());
    let old_identity = fixture["identity"].as_str().unwrap();
    if let Some(accounts) = backup[ACCOUNT_STATE]["inactive"].as_object_mut() {
        for account in accounts.values_mut() {
            for key in [IDS, DELETIONS] {
                if let Some(hosts) = account["globals"][key].as_object_mut()
                    && let Some(value) = hosts.remove(old_identity)
                {
                    hosts.insert(identity.clone(), value);
                }
            }
        }
    }
    let backup_dir = home.join("backups_state/codey-local-projects/100");
    fs::create_dir_all(&backup_dir).unwrap();
    fs::write(backup_dir.join(STATE), serde_json::to_vec(&backup).unwrap()).unwrap();
    let current = json!({ACCOUNT_STATE:{"owner":"desktop-owner","inactive":{}},PROJECTS:{},"preserve":"current"});
    fs::write(home.join(STATE), serde_json::to_vec(&current).unwrap()).unwrap();
    fs::write(
        home.join("auth.json"),
        serde_json::to_vec(&auth("user", "account")).unwrap(),
    )
    .unwrap();
    assert_eq!(restore(home).unwrap(), 10);
    let result: Value = serde_json::from_slice(&fs::read(home.join(STATE)).unwrap()).unwrap();
    let next_owner = auth_owner(&auth("user", "account")).unwrap();
    for scope in [
        &result,
        &result[ACCOUNT_STATE]["inactive"][next_owner]["globals"],
    ] {
        assert_eq!(scope[PROJECTS].as_object().unwrap().len(), 5);
        assert_eq!(
            scope["thread-project-assignments"]
                .as_object()
                .unwrap()
                .len(),
            55
        );
    }
    assert_eq!(result["preserve"], "current");
    assert_eq!(restore(home).unwrap(), 0);
}
