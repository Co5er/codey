//! 只读 Codex 会话索引与用量事件。缓存不包含消息、登录凭据或原始响应 ID。
use super::super::{DAY_MS, unix_timestamp_ms};
use super::{
    LONG_CONTEXT_INPUT_TOKENS, RouteRequestLogQuotaGroup as Group, SQLITE_FILE_NAME,
    WINDOW_START_SKEW_MS, open_query_connection,
};
use crate::official_accounts::OfficialAccountStore;
use crate::sqlite_util::table_columns;
use codey_runtime_core::codex_sqlite::codex_session_db_paths_from_home;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

const MAX_SESSIONS: usize = 1024;
const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_LINE: u64 = 2 * 1024 * 1024;
const MAX_EVENTS: usize = 100_000;

#[cfg(test)]
#[path = "quota_native_tests.rs"]
mod tests;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeUsage {
    pub groups: Vec<Group>,
    pub unassigned_groups: Vec<Group>,
    pub partial: bool,
}

struct Event {
    at: u64,
    account: Option<String>,
    response: Option<String>,
    model: String,
    tier: Option<String>,
    input: Option<u64>,
    output: Option<u64>,
    total: u64,
    read: u64,
    write: u64,
}

#[derive(Default)]
struct Session {
    events: Vec<Event>,
    partial: bool,
}

type FileKey = (PathBuf, String, u64, SystemTime);
type Cache = HashMap<FileKey, Arc<Session>>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

fn text<'a>(payload: &'a Value, field: &str) -> Option<&'a str> {
    payload[field]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256)
}

fn account_for(payload: &Value, scoped: Option<&str>) -> Option<String> {
    let mut id = scoped;
    for key in ["account_id", "chatgpt_account_id"] {
        if !payload[key].is_null() {
            let explicit = text(payload, key)?;
            if id.is_some_and(|bound| bound != explicit) {
                return None;
            }
            id = Some(explicit);
        }
    }
    id.map(str::to_owned)
}

fn parse_session(
    path: &Path,
    session_id: &str,
    size: u64,
    limit: usize,
) -> std::io::Result<Session> {
    let file = std::fs::File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file.take(size));
    let mut line = Vec::new();
    let mut result = Session::default();
    let mut own = false;
    let mut account = None;
    let mut model = String::new();
    let mut tier = None;
    let mut modern = false;
    let mut totals = HashSet::new();
    loop {
        line.clear();
        let n = (&mut reader).take(MAX_LINE).read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        let oversized = n as u64 == MAX_LINE && !line.ends_with(b"\n");
        if oversized {
            reader.skip_until(b'\n')?;
        }
        // 跳过正文和工具输出，筛选后仍按 JSON 类型和会话 ID 校验。
        let prefix = &line[..line.len().min(512)];
        if ![
            "session_meta",
            "turn_context",
            "token_usage_record",
            "token_count",
        ]
        .iter()
        .any(|s| memchr::memmem::find(prefix, s.as_bytes()).is_some())
        {
            continue;
        }
        let Some(record) = (!oversized)
            .then(|| serde_json::from_slice::<Value>(&line).ok())
            .flatten()
        else {
            if memchr::memmem::find(prefix, b"session_meta").is_some() {
                own = false;
            }
            result.partial = true;
            continue;
        };
        let payload = &record["payload"];
        let kind = text(&record, "type");
        if kind == Some("session_meta") {
            own = text(payload, "id").or_else(|| text(payload, "session_id")) == Some(session_id)
                && text(payload, "model_provider") == Some("openai")
                && text(payload, "session_id").is_none_or(|id| id == session_id);
            account = (own && payload["account_scoped"] == true)
                .then(|| text(payload, "creator_account_id").map(str::to_owned))
                .flatten();
            model.clear();
            tier = None;
            continue;
        }
        if !own
            || ["thread_id", "session_id"]
                .iter()
                .any(|key| text(payload, key).is_some_and(|v| v != session_id))
            || text(payload, "model_provider").is_some_and(|v| v != "openai")
        {
            continue;
        }
        if kind == Some("turn_context") {
            model = text(payload, "model").unwrap_or_default().to_owned();
            tier = text(payload, "service_tier").map(str::to_owned);
            continue;
        }
        let detailed = kind == Some("token_usage_record");
        let usage = if detailed {
            &payload["usage"]
        } else if !modern && kind == Some("event_msg") && payload["type"] == "token_count" {
            &payload["info"]["last_token_usage"]
        } else {
            continue;
        };
        let input = usage["input_tokens"].as_u64();
        let output = usage["output_tokens"].as_u64();
        let total = usage["total_tokens"].as_u64().unwrap_or_else(|| {
            input
                .unwrap_or_default()
                .saturating_add(output.unwrap_or_default())
        });
        if total == 0 {
            continue;
        }
        let Some(at) = text(&record, "timestamp")
            .and_then(|s| crate::chrono::DateTime::parse_from_rfc3339(s).ok())
            .and_then(|t| u64::try_from(t.timestamp_millis()).ok())
        else {
            result.partial = true;
            continue;
        };
        // 新格式会紧接着重复写 token_count，且累计值可因压缩改变，不能把两路相加。
        let response = text(payload, "response_id").map(crate::fs_util::sha256_hex_str);
        if detailed && !modern {
            result.events.clear();
            totals.clear();
            modern = true;
        }
        if response.is_none() {
            let cumulative = if detailed {
                &payload["thread_token_usage"]
            } else {
                &payload["info"]["total_token_usage"]
            };
            let Some(value) = cumulative["total_tokens"].as_u64() else {
                result.partial = true;
                continue;
            };
            if !totals.insert(value) {
                continue;
            }
        }
        if result.events.len() >= limit {
            result.partial = true;
            break;
        }
        let name = text(payload, "model").unwrap_or(&model);
        let name = name.strip_prefix("openai/").unwrap_or(name);
        if name.contains('/') {
            continue;
        }
        let input_count = input.unwrap_or_default();
        let read = usage["cached_input_tokens"]
            .as_u64()
            .unwrap_or_default()
            .min(input_count);
        let write = usage["cache_write_input_tokens"]
            .as_u64()
            .unwrap_or_default()
            .min(input_count - read);
        result.events.push(Event {
            at,
            account: account_for(payload, account.as_deref()),
            response,
            model: if name.is_empty() {
                "未知模型".into()
            } else {
                name.to_ascii_lowercase()
            },
            tier: text(payload, "service_tier")
                .map(str::to_owned)
                .or_else(|| tier.clone()),
            input,
            output,
            total,
            read,
            write,
        });
    }
    Ok(result)
}

// 索引只指向最新一段。分页会话的早期文件可能在其他日期目录，首段不带分段后缀。
// 文件名只用于发现候选，使用前仍由 parse_session 检查会话头与每条事件的身份。
fn append_segments(home: &Path, files: &mut Vec<(String, PathBuf)>, partial: &mut bool) {
    let paged: HashSet<String> = files
        .iter()
        .filter_map(|(id, path)| {
            let (base, _) = path.file_stem()?.to_str()?.rsplit_once('_')?;
            (id.len() == 36 && base.ends_with(id)).then(|| id.clone())
        })
        .collect();
    if paged.is_empty() {
        return;
    }
    let mut dirs = vec![home.join("sessions"), home.join("archived_sessions")];
    let mut remaining = 50_000;
    while let Some(dir) = dirs.pop() {
        if !dir
            .symlink_metadata()
            .is_ok_and(|m| m.is_dir() && !crate::fs_util::is_symlink_or_reparse_point(&m))
        {
            continue;
        }
        let Ok(entries) = dir.read_dir() else {
            *partial = true;
            continue;
        };
        for entry in entries {
            if remaining == 0 || files.len() >= MAX_SESSIONS {
                *partial = true;
                return;
            }
            remaining -= 1;
            let Ok(entry) = entry else {
                *partial = true;
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                dirs.push(entry.path());
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(stem) = name
                .to_str()
                .and_then(|s| s.strip_prefix("rollout-"))
                .and_then(|s| s.strip_suffix(".jsonl"))
            else {
                continue;
            };
            let base = stem.split_once('_').map_or(stem, |(base, _)| base);
            if let Some(id) = base.get(base.len().saturating_sub(36)..)
                && paged.contains(id)
            {
                files.push((id.to_owned(), entry.path()));
            }
        }
    }
}

fn sessions(
    home: &Path,
    from: u64,
    partial: &mut bool,
) -> anyhow::Result<Vec<(String, Arc<Session>)>> {
    let home = home.canonicalize()?;
    let mut guard = CACHE
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let since = from / 1000;
    for db in codex_session_db_paths_from_home(&home) {
        if !db.is_file() {
            continue;
        }
        if !db.canonicalize().is_ok_and(|p| p.starts_with(&home)) {
            *partial = true;
            continue;
        }
        let Ok(connection) = open_query_connection(&db) else {
            *partial = true;
            continue;
        };
        // 目录发现也会返回仅有 local_thread_catalog 的库，不能阻断后面的会话索引。
        let columns = table_columns(&connection, "threads")?;
        if !["id", "rollout_path", "updated_at", "model_provider"]
            .iter()
            .all(|k| columns.contains(*k))
        {
            continue;
        }
        let mut stmt = connection.prepare(
            "SELECT id,rollout_path FROM threads WHERE updated_at>=?1
            AND model_provider='openai' ORDER BY updated_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map((since, MAX_SESSIONS + 1), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, name) = row?;
            if !seen.insert(id.clone()) {
                continue;
            }
            if files.len() >= MAX_SESSIONS {
                *partial = true;
                break;
            }
            files.push((id, home.join(name)));
        }
    }
    append_segments(&home, &mut files, partial);
    let mut visited = HashSet::new();
    let mut used = 0;
    let mut events = 0;
    let mut list = Vec::new();
    for (id, path) in files {
        let Ok(path) = path.canonicalize() else {
            *partial = true;
            continue;
        };
        if !visited.insert((id.clone(), path.clone())) {
            continue;
        }
        if !(path.starts_with(home.join("sessions"))
            || path.starts_with(home.join("archived_sessions")))
            || path.extension().is_none_or(|ext| ext != "jsonl")
            || !path.is_file()
        {
            *partial = true;
            continue;
        }
        let Ok(meta) = path.metadata() else {
            *partial = true;
            continue;
        };
        let size = meta.len();
        if size > MAX_BYTES - used || events >= MAX_EVENTS {
            *partial = true;
            continue;
        }
        used += size;
        let key = (path.clone(), id.clone(), size, meta.modified()?);
        let session = if let Some(s) = guard.get(&key) {
            Arc::clone(s)
        } else {
            let Ok(s) = parse_session(&path, &id, size, MAX_EVENTS - events) else {
                *partial = true;
                continue;
            };
            Arc::new(s)
        };
        if session.events.len() > MAX_EVENTS - events {
            *partial = true;
            break;
        }
        events += session.events.len();
        *partial |= session.partial;
        if !session.partial && !guard.contains_key(&key) {
            guard.retain(|(p, _, _, _), _| p != &path);
            if guard.len() >= MAX_SESSIONS
                || guard.values().map(|s| s.events.len()).sum::<usize>() + session.events.len()
                    > MAX_EVENTS
            {
                guard.clear();
            }
            guard.insert(key, Arc::clone(&session));
        }
        list.push((id, session));
    }
    Ok(list)
}

type Routed = HashMap<(String, u64, u64), Vec<u64>>;

// 会话可以在不同入口继续。只排除同一会话、用量相同且完成时间接近的路由记录。
fn routed(root: &Path, from: u64, to: u64, ids: &HashSet<&str>) -> anyhow::Result<Routed> {
    let mut result = HashMap::new();
    let path = root.join(SQLITE_FILE_NAME);
    if ids.is_empty() || !path.is_file() {
        return Ok(result);
    }
    let connection = open_query_connection(&path)?;
    let columns = table_columns(&connection, "route_request_logs")?;
    if !columns.contains("codex_session_id") {
        return Ok(result);
    }
    let duration = if columns.contains("total_duration_ms") {
        "COALESCE(total_duration_ms,0)"
    } else {
        "0"
    };
    let mut stmt = connection.prepare(&format!(
        "SELECT codex_session_id, input_tokens, output_tokens, timestamp_unix_ms + {duration}
         FROM route_request_logs WHERE timestamp_unix_ms >= ?1 AND timestamp_unix_ms < ?2
         AND codex_session_id IS NOT NULL AND input_tokens >= 0 AND output_tokens >= 0"
    ))?;
    let mut rows = stmt.query((
        from.saturating_sub(super::MAX_WINDOW_DURATION_LOOKBACK_MS),
        to,
    ))?;
    let mut matched = 0;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let id = id.strip_prefix("local:").unwrap_or(&id);
        if !ids.contains(id) {
            continue;
        }
        matched += 1;
        anyhow::ensure!(matched <= MAX_EVENTS, "路由去重记录过多");
        let key = (id.to_owned(), row.get(1)?, row.get(2)?);
        result.entry(key).or_insert_with(Vec::new).push(row.get(3)?);
    }
    Ok(result)
}

type Groups = BTreeMap<(String, Option<String>, bool), Group>;

fn accumulate(groups: &mut Groups, event: &Event) {
    let long = event.input.unwrap_or_default() > LONG_CONTEXT_INPUT_TOKENS;
    let key = (event.model.clone(), event.tier.clone(), long);
    let group = groups.entry(key).or_insert_with(|| Group {
        model: event.model.clone(),
        requested_service_tier: event.tier.clone(),
        long_context: long,
        ..Group::default()
    });
    for (sum, value) in [
        (&mut group.calls, 1),
        (&mut group.input_tokens, event.input.unwrap_or_default()),
        (&mut group.output_tokens, event.output.unwrap_or_default()),
        (&mut group.total_tokens, event.total),
        (&mut group.cached_input_tokens, event.read),
        (&mut group.cache_creation_input_tokens, event.write),
        (
            &mut group.missing_usage,
            u64::from(event.input.is_none() || event.output.is_none()),
        ),
    ] {
        *sum = sum.saturating_add(value);
    }
}

fn collect(
    home: &Path,
    root: &Path,
    accounts: &OfficialAccountStore,
    filter: Option<&str>,
    from: u64,
    to: u64,
) -> anyhow::Result<NativeUsage> {
    let mut result = NativeUsage::default();
    let sessions = sessions(home, from, &mut result.partial)?;
    if sessions.is_empty() {
        return Ok(result);
    }
    let mut identities = HashMap::new();
    for account in accounts.list()? {
        if let Some(key) = account.account_id.filter(|s| !s.is_empty()) {
            identities
                .entry(key)
                .and_modify(|v| *v = None)
                .or_insert(Some(account.id));
        }
    }
    let mut groups = Groups::new();
    let mut unassigned = Groups::new();
    let mut responses = HashSet::new();
    let ids = sessions.iter().map(|(id, _)| id.as_str()).collect();
    let mut logged = routed(root, from, to, &ids)?;
    for (id, session) in &sessions {
        for event in &session.events {
            if event.at < from || event.at >= to {
                continue;
            }
            if let Some(rid) = &event.response
                && !responses.insert(rid)
            {
                continue;
            }
            if let (Some(input), Some(output)) = (event.input, event.output)
                && let Some(times) = logged.get_mut(&(id.clone(), input, output))
                && let Some(pos) = times
                    .iter()
                    .position(|t| t.abs_diff(event.at) <= WINDOW_START_SKEW_MS)
            {
                times.swap_remove(pos);
                continue;
            }
            let matched = event
                .account
                .as_ref()
                .and_then(|a| identities.get(a))
                .and_then(|v| v.as_deref());
            match matched {
                Some(owner) if filter.is_none_or(|f| f == owner) => accumulate(&mut groups, event),
                None if filter.is_none() => accumulate(&mut unassigned, event),
                _ => {}
            }
        }
    }
    result.groups = groups.into_values().collect();
    result.unassigned_groups = unassigned.into_values().collect();
    Ok(result)
}

pub(crate) fn query_native_quota_usage(
    root: &Path,
    accounts: &OfficialAccountStore,
    window: Option<(&str, u64, u64)>,
) -> NativeUsage {
    let now = unix_timestamp_ms();
    let (filter, from, to) = window.map_or(
        (None, now.saturating_sub(7 * DAY_MS), now),
        |(id, start, end)| (Some(id), start.saturating_sub(WINDOW_START_SKEW_MS), end),
    );
    collect(
        crate::codex_config::codex_home(),
        root,
        accounts,
        filter,
        from,
        to,
    )
    .unwrap_or_else(|_| NativeUsage {
        partial: true,
        ..Default::default()
    })
}
