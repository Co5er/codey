//! Codex scopes renderer state by account, including the cache for local projects.
//! Restore only missing, database-backed local entries while Codex is stopped.
use std::{collections::HashSet, fs, path::Path, time::Duration};

use crate::sha2::{Digest, Sha256};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Map, Value, json};

const STATE: &str = ".codex-global-state.json";
const ACCOUNT_STATE: &str = "electron-account-renderer-state-v1";
const PROJECTS: &str = "local-projects";
const IDS: &str = "app-server-project-id-by-legacy-project-id-by-host";
const DELETIONS: &str = "app-server-pending-project-deletions-by-host";
const MAX_STATE_BYTES: u64 = 32 * 1024 * 1024;

/// The native owner key is SHA256(JSON.stringify([chatgpt_user_id, account_id])).
fn auth_owner(auth: &Value) -> Option<String> {
    if !auth
        .get("auth_mode")?
        .as_str()?
        .eq_ignore_ascii_case("chatgpt")
    {
        return None;
    }
    let tokens = auth.get("tokens")?;
    let token = tokens.get("id_token")?.as_str()?;
    let mut parts = token.split('.');
    parts.next()?;
    let payload = parts.next()?;
    parts.next()?;
    if parts.next().is_some() || payload.len() > 96 * 1024 {
        return None;
    }
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let claims = claims.get("https://api.openai.com/auth")?;
    let user = claims.get("chatgpt_user_id")?.as_str()?.trim();
    let account = claims.get("chatgpt_account_id")?.as_str()?.trim();
    if user.is_empty()
        || account.is_empty()
        || tokens
            .get("account_id")
            .and_then(Value::as_str)
            .is_some_and(|id| id != account)
    {
        return None;
    }
    Some(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&[user, account]).ok()?)
    ))
}

fn object(value: &mut Value) -> Result<&mut Map<String, Value>> {
    if value.is_null() {
        *value = json!({});
    }
    value.as_object_mut().context("本地项目状态格式无效")
}

fn same_roots(cached: &Value, roots: &[String]) -> bool {
    cached.as_array().is_some_and(|paths| {
        paths.len() == roots.len()
            && paths.iter().zip(roots).all(|(left, right)| {
                left.as_str().is_some_and(|left| {
                    if cfg!(windows) {
                        left.replace('/', "\\")
                            .eq_ignore_ascii_case(&right.replace('/', "\\"))
                    } else {
                        left == right
                    }
                })
            })
    })
}

fn merge_local_projects(
    state: &mut Value,
    owner: &str,
    identity: &str,
    db: &Connection,
    recovery_states: &[Value],
) -> Result<usize> {
    let Some(accounts) = state.get(ACCOUNT_STATE).and_then(Value::as_object) else {
        return Ok(0);
    };
    let active = accounts.get("owner").and_then(Value::as_str) == Some(owner);
    let mut target = if active {
        state.clone()
    } else {
        accounts
            .get("inactive")
            .and_then(|inactive| inactive.get(owner))
            .and_then(|entry| entry.get("globals"))
            .cloned()
            .unwrap_or_else(|| json!({}))
    };
    ensure!(target.is_object(), "目标账号项目状态格式无效");
    let mut scopes = vec![state.clone()];
    scopes.extend(
        accounts
            .get("inactive")
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(|inactive| inactive.values())
            .filter_map(|entry| entry.get("globals").cloned()),
    );
    // Native recovery can replace both the main state and its .bak with an empty
    // cache. Independent Codey snapshots retain the local IDs and memberships.
    for snapshot in recovery_states {
        scopes.push(snapshot.clone());
        scopes.extend(
            snapshot
                .get(ACCOUNT_STATE)
                .and_then(|accounts| accounts.get("inactive"))
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|inactive| inactive.values())
                .filter_map(|entry| entry.get("globals").cloned()),
        );
    }
    let deleted: HashSet<String> = scopes
        .iter()
        .filter_map(|scope| scope.get(DELETIONS)?.get(identity)?.as_object())
        .flat_map(|entries| entries.values())
        .filter_map(|entry| entry.get("projectId")?.as_str().map(str::to_owned))
        .collect();
    let mut restored = HashSet::new();
    let mut ordered = Vec::new();
    for scope in &scopes {
        let Some(projects) = scope.get(PROJECTS).and_then(Value::as_object) else {
            continue;
        };
        for (legacy_id, cached) in projects {
            if legacy_id.starts_with("g-p-") || cached.get("id").and_then(Value::as_str) != Some(legacy_id)
                || ["chatGptBacking", "chatGptBackingCreation", "retiredChatGptBacking", "chatGptBackingRecoveryPending"]
                    .iter().any(|key| cached.get(*key).is_some_and(|value| !value.is_null()))
                || target.get(PROJECTS).and_then(|entries| entries.get(legacy_id)).is_some()
                // A mapping without a visible entry can mean an intentional removal.
                || target.get(IDS).and_then(|hosts| hosts.get(identity)).and_then(|ids| ids.get(legacy_id)).is_some()
            {
                continue;
            }
            let Some(server_id) = scope
                .get(IDS)
                .and_then(|hosts| hosts.get(identity))
                .and_then(|ids| ids.get(legacy_id))
                .and_then(Value::as_str)
            else {
                continue;
            };
            if deleted.contains(server_id) {
                continue;
            }
            let row = db.query_row("SELECT name, metadata, position, created_at_ms, updated_at_ms FROM projects WHERE id = ?1", [server_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?, row.get::<_, i64>(3)?, row.get::<_, i64>(4)?))
            }).optional()?;
            let Some((name, metadata, position, created, updated)) = row else {
                continue;
            };
            let metadata: Value = serde_json::from_str(&metadata)?;
            // Unknown metadata may carry a cloud association; do not infer ownership.
            if !metadata.as_object().is_some_and(|fields| {
                fields
                    .keys()
                    .all(|key| matches!(key.as_str(), "appearance.color" | "appearance.marker"))
            }) {
                continue;
            }
            let roots = db
                .prepare("SELECT path FROM project_roots WHERE project_id = ?1 ORDER BY position")?
                .query_map([server_id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if roots.is_empty()
                || !roots.iter().all(|root| Path::new(root).is_absolute())
                || !cached
                    .get("rootPaths")
                    .is_some_and(|cached| same_roots(cached, &roots))
            {
                continue;
            }
            object(&mut target[PROJECTS])?.insert(legacy_id.clone(), json!({
                "id": legacy_id, "name": name, "rootPaths": roots, "createdAt": created, "updatedAt": updated,
            }));
            object(&mut target[IDS])?;
            object(&mut target[IDS][identity])?
                .insert(legacy_id.clone(), Value::String(server_id.to_owned()));
            restored.insert(legacy_id.clone());
            ordered.push((position, legacy_id.clone()));
        }
    }
    if restored.is_empty() {
        return Ok(0);
    }
    ordered.sort();
    let mut order = target
        .get("project-order")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for (_, id) in ordered {
        if !order.iter().any(|value| value.as_str() == Some(&id)) {
            order.push(json!(id));
        }
    }
    target["project-order"] = Value::Array(order);
    for scope in &scopes {
        if let Some(assignments) = scope
            .get("thread-project-assignments")
            .and_then(Value::as_object)
        {
            for (thread, assignment) in assignments {
                if assignment.get("projectKind").and_then(Value::as_str) == Some("local")
                    && assignment
                        .get("projectId")
                        .and_then(Value::as_str)
                        .is_some_and(|id| restored.contains(id))
                    && scope
                        .get("thread-project-membership-host-ids")
                        .and_then(|hosts| hosts.get(thread))
                        .and_then(Value::as_str)
                        .is_none_or(|host| host == "local")
                    && target
                        .get("thread-project-assignments")
                        .and_then(|entries| entries.get(thread))
                        .is_none()
                {
                    object(&mut target["thread-project-assignments"])?
                        .insert(thread.clone(), assignment.clone());
                    object(&mut target["thread-project-membership-host-ids"])?
                        .entry(thread.clone())
                        .or_insert(json!("local"));
                }
            }
        }
    }
    if active {
        for key in [
            PROJECTS,
            IDS,
            "project-order",
            "thread-project-assignments",
            "thread-project-membership-host-ids",
        ] {
            if let Some(value) = target.get(key) {
                state[key] = value.clone();
            }
        }
    } else {
        object(&mut state[ACCOUNT_STATE]["inactive"])?;
        let entry = &mut state[ACCOUNT_STATE]["inactive"][owner];
        object(entry)?.entry("atoms").or_insert(json!({}));
        entry["globals"] = target;
    }
    Ok(restored.len())
}

fn parse_state(bytes: &[u8]) -> Result<Value> {
    let state: Value = serde_json::from_slice(bytes)?;
    ensure!(state.is_object(), "Codex 状态必须是 JSON 对象");
    Ok(state)
}

fn recovery_states(home: &Path) -> Vec<Value> {
    let mut paths = vec![home.join(format!("{STATE}.bak"))];
    let backup_root = home.join("backups_state/codey-local-projects");
    if let Ok(entries) = fs::read_dir(backup_root) {
        let mut snapshots = entries
            .filter_map(|entry| {
                let entry = entry.ok()?;
                if !entry.file_type().ok()?.is_dir() {
                    return None;
                }
                let timestamp = entry.file_name().to_str()?.parse::<u128>().ok()?;
                Some((timestamp, entry.path().join(STATE)))
            })
            .collect::<Vec<_>>();
        snapshots.sort_by_key(|snapshot| std::cmp::Reverse(snapshot.0));
        paths.extend(snapshots.into_iter().take(8).map(|(_, path)| path));
    }
    paths
        .into_iter()
        .filter_map(|path| {
            let metadata = fs::symlink_metadata(&path).ok()?;
            if !metadata.is_file() || metadata.len() > MAX_STATE_BYTES {
                return None;
            }
            parse_state(&fs::read(path).ok()?).ok()
        })
        .collect()
}

/// Call only after prepare_codex_for_launch has stopped the native state writer.
pub(super) fn restore(home: &Path) -> Result<usize> {
    let state_path = home.join(STATE);
    if !state_path.is_file() || !home.join("auth.json").is_file() {
        return Ok(0);
    }
    let auth: Value = serde_json::from_slice(&fs::read(home.join("auth.json"))?)
        .context("读取 auth.json 的本地项目归属失败")?;
    let Some(owner) = auth_owner(&auth) else {
        return Ok(0);
    };
    ensure!(
        fs::metadata(&state_path)?.len() <= MAX_STATE_BYTES,
        "Codex 状态文件超出本地项目恢复上限"
    );
    let original = fs::read(&state_path)?;
    let snapshots = recovery_states(home);
    let (mut state, replaced_corrupt_state) = match parse_state(&original) {
        Ok(state) => (state, false),
        Err(error) => (
            snapshots
                .first()
                .cloned()
                .with_context(|| format!("{STATE} 损坏且无有效本地备份：{error}"))?,
            true,
        ),
    };
    let mut databases = fs::read_dir(home)?
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let version = path
                .file_name()?
                .to_str()?
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?
                .parse::<u32>()
                .ok()?;
            path.is_file().then_some((version, path))
        })
        .collect::<Vec<_>>();
    databases.sort_by_key(|(version, _)| *version);
    let Some((_, database)) = databases.last() else {
        return Ok(0);
    };
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(1))?;
    let tables: i64 = db.query_row("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('projects', 'project_roots')", [], |row| row.get(0))?;
    if tables != 2 {
        return Ok(0);
    }
    // A desktop session may retain a different login from auth.json (for example
    // a CLI refresh). Prepare both existing desktop and next-login local caches.
    let mut owners = vec![owner];
    if let Some(active) = state
        .get(ACCOUNT_STATE)
        .and_then(|accounts| accounts.get("owner"))
        .and_then(Value::as_str)
        .filter(|active| !owners.iter().any(|owner| owner == active))
    {
        owners.push(active.to_owned());
    }
    let mut restored = 0;
    for owner in owners {
        restored += merge_local_projects(
            &mut state,
            &owner,
            &format!("local:{}", home.display()),
            &db,
            &snapshots,
        )?;
    }
    if restored == 0 && !replaced_corrupt_state {
        return Ok(0);
    }
    let backup =
        crate::fs_util::unique_timestamp_dir(&home.join("backups_state/codey-local-projects"));
    fs::create_dir_all(&backup)?;
    crate::fs_util::atomic_write_private(&backup.join(STATE), &original)?;
    // Catch an unexpected external writer instead of overwriting its changes.
    ensure!(
        fs::read(&state_path)? == original,
        "Codex 状态被其它进程修改，已保留备份并跳过本地项目恢复"
    );
    crate::fs_util::atomic_write_private(&state_path, &serde_json::to_vec(&state)?)?;
    Ok(restored)
}

#[cfg(test)]
mod tests;
