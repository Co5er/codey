use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use super::*;
use crate::codex_config::history_mcp::{CODEY_HISTORY_MCP_SERVER_ID, bearer_token};
use rollout_recovery::{HistoryBoundary, HistoryReadIssue};

const LIST_LIMIT: usize = 32;
const LIST_PAGE_BYTES: usize = 10_000;
const FILENAME_EXTENSIONS: &[&str] = &[
    "rs", "toml", "md", "json", "jsonl", "js", "jsx", "ts", "tsx", "py", "rb", "go", "c", "cc",
    "cpp", "h", "hpp", "java", "kt", "cs", "swift", "sh", "ps1", "yaml", "yml", "xml", "html",
    "css", "sql", "txt", "log", "csv", "lock", "ini", "cfg",
];
const READ_LIMIT: usize = 16_384;
const MAX_RPC_BYTES: usize = 64 * 1024;
const HANDOFF_KEY: &[u8] = b"codey-history-handoff-v1:";
const CURSOR_KEY: &[u8] = b"codey-history-cursor-v1:";
const SESSION_KEY: &[u8] = b"codey-history-session-v1:";
static READERS: Semaphore = Semaphore::const_new(2);

fn key(domain: &[u8], token: &str) -> hmac::Key {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    hasher.update(token.as_bytes());
    let bytes = hasher.finalize();
    hmac::Key::new(hmac::HMAC_SHA256, &bytes)
}

pub(super) fn handoff_key(token: &str) -> hmac::Key {
    key(HANDOFF_KEY, token)
}

fn sign(key: &hmac::Key, bytes: &[u8]) -> String {
    let tag = hmac::sign(key, bytes);
    format!(
        "v1.{}.{}",
        URL_SAFE_NO_PAD.encode(bytes),
        URL_SAFE_NO_PAD.encode(tag.as_ref())
    )
}

fn verified(key: &hmac::Key, value: &str) -> Option<Vec<u8>> {
    if value.len() > 2048 {
        return None;
    }
    let (payload, tag) = value.strip_prefix("v1.")?.split_once('.')?;
    let payload = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let tag = URL_SAFE_NO_PAD.decode(tag).ok()?;
    hmac::verify(key, &payload, &tag).ok()?;
    Some(payload)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Handoff {
    t: String,
    e: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    n: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    p: Option<String>,
}

/// The exclusive end includes the final record's newline. Zero has no disclosure boundary.
pub(super) fn sign_handoff_handle(
    thread: &str,
    boundary: &HistoryBoundary,
    router_token: &str,
) -> Option<String> {
    let user_turns = boundary.user_turns?;
    (boundary.end > 0).then(|| {
        let payload = Handoff {
            t: thread.to_owned(),
            e: boundary.end,
            n: Some(user_turns),
            p: boundary.prefix.clone(),
        };
        sign(
            &handoff_key(router_token),
            &serde_json::to_vec(&payload).expect("serializable handoff"),
        )
    })
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    thread: String,
    ceiling: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    n: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    p: Option<String>,
    // None denotes list_turns; its anchor is the last record of the previous page.
    turn: Option<String>,
    anchor: String,
    offset: usize,
}

fn decode<T: DeserializeOwned>(key: &hmac::Key, value: &str) -> Option<T> {
    serde_json::from_slice(&verified(key, value)?).ok()
}

fn normalize_turn_id(mut id: String) -> String {
    // Older pages used 't' followed by the 43-character SHA-256 fingerprint.
    if id.len() == 44 && id.starts_with('t') {
        id.replace_range(..1, "m_");
    }
    id
}

fn text_parts(content: &Value) -> impl Iterator<Item = &str> + Clone {
    content
        .as_str()
        .into_iter()
        .chain(content.as_array().into_iter().flatten().filter_map(|part| {
            match part["type"].as_str()? {
                "input_text" | "output_text" | "text" => part["text"].as_str(),
                "refusal" => part["refusal"].as_str(),
                _ => None,
            }
        }))
}

fn file_paths<'a>(parts: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut found = Vec::new();
    for part in parts {
        for word in part.split(|c: char| c.is_whitespace() || "'\"`<>[](){}|,;".contains(c)) {
            let mut path = word.trim_end_matches(['.', ':']);
            while let Some((prefix, number)) = path.rsplit_once(':')
                && !number.is_empty()
                && number.bytes().all(|c| c.is_ascii_digit())
            {
                path = prefix;
            }
            if path.len() > 256 || path.contains("://") || path.chars().any(char::is_control) {
                continue;
            }
            let is_path = if let Some((root, rest)) = path.split_once(['/', '\\']) {
                !rest.is_empty() && (!root.contains('.') || root.starts_with('.'))
            } else {
                matches!(path, "Dockerfile" | "Makefile" | ".env" | ".gitignore")
                    || path.rsplit_once('.').is_some_and(|(stem, ext)| {
                        !stem.is_empty()
                            && FILENAME_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str())
                    })
            };
            if is_path && !found.contains(&path) {
                found.push(path);
                if found.len() == 8 {
                    return found;
                }
            }
        }
    }
    found
}

fn host_thread(meta: &Value) -> Option<&str> {
    if meta.get("threadId").is_none() {
        eprintln!(
            "codey_history rejected tools/call: host omitted params._meta.threadId. Check whether this Codex host version still supplies it."
        );
        return None;
    }
    let thread = meta["threadId"].as_str()?;
    if thread.is_empty()
        || thread.len() > 128
        || !thread
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    if let Some(metadata) = meta.get(TURN_METADATA_HEADER) {
        let decoded;
        let metadata = if let Some(raw) = metadata.as_str() {
            decoded = serde_json::from_str::<Value>(raw).ok()?;
            &decoded
        } else {
            metadata
        };
        if let Some(id) = metadata.as_object()?.get("thread_id")
            && id.as_str() != Some(thread)
        {
            return None;
        }
    }
    Some(thread)
}

struct Query {
    thread: String,
    boundary: HistoryBoundary,
    turn: Option<String>,
    limit: usize,
    cursor: Option<Cursor>,
    cursor_key: hmac::Key,
}

impl Query {
    fn parse(params: &Value, token: &str) -> Result<Self, &'static str> {
        let thread =
            host_thread(&params["_meta"]).ok_or("Missing or conflicting host thread metadata")?;
        let read = match params["name"].as_str() {
            Some("list_turns") => false,
            Some("read_turn") => true,
            _ => return Err("Unknown history tool"),
        };
        let args = params.get("arguments");
        if let Some(args) = args
            && !args.as_object().is_some_and(|object| {
                object.keys().all(|k| {
                    matches!(k.as_str(), "limit" | "cursor" | "handoff_handle")
                        || (read && k == "turn_id")
                })
            })
        {
            return Err("Invalid tool arguments");
        }
        let field = |name| args.and_then(|v| v.get(name)).filter(|v| !v.is_null());
        let string = |name| {
            field(name)
                .map(|v| v.as_str().ok_or("Expected a string"))
                .transpose()
        };
        let turn = if read {
            let id = string("turn_id")?
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .ok_or("Invalid turn ID")?;
            if id
                .strip_prefix('t')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            {
                return Err(
                    "Invalid turn_id: pass the opaque m_... turn_id returned by list_turns, not a tN turn_label",
                );
            }
            Some(normalize_turn_id(id.to_owned()))
        } else {
            None
        };
        let (default, max) = if read {
            (8192, READ_LIMIT)
        } else {
            (16, LIST_LIMIT)
        };
        let limit = match field("limit") {
            Some(v) => v
                .as_u64()
                .filter(|&n| n > 0)
                .ok_or("Invalid limit")?
                .min(max as u64) as usize,
            None => default,
        };
        let cursor_key = key(CURSOR_KEY, token);
        let cursor = string("cursor")?
            .map(|s| {
                decode::<Cursor>(&cursor_key, s)
                    .map(|mut c| {
                        c.turn = c.turn.map(normalize_turn_id);
                        c.anchor = normalize_turn_id(c.anchor);
                        c
                    })
                    .filter(|c| c.thread == thread && c.turn == turn && c.offset > 0)
                    .ok_or("Invalid cursor for this request")
            })
            .transpose()?;
        let cursor_boundary = cursor.as_ref().map(|c| HistoryBoundary {
            end: c.ceiling,
            user_turns: c.n,
            prefix: c.p.clone(),
        });
        let boundary = match field("handoff_handle") {
            None => cursor_boundary.unwrap_or_default(),
            Some(value) => {
                let handle = value
                    .as_str()
                    .and_then(|s| decode::<Handoff>(&handoff_key(token), s))
                    .filter(|h| h.t == thread && h.e > 0)
                    .ok_or("Invalid handoff handle for this thread")?;
                let boundary = HistoryBoundary {
                    end: handle.e,
                    user_turns: handle.n,
                    prefix: handle.p,
                };
                if cursor_boundary.is_some_and(|b| b != boundary) {
                    return Err("Invalid cursor for this handoff");
                }
                boundary
            }
        };
        Ok(Self {
            thread: thread.to_owned(),
            boundary,
            turn,
            cursor,
            cursor_key,
            limit,
        })
    }

    fn next_cursor(&self, anchor: String, offset: usize) -> String {
        let cursor = Cursor {
            thread: self.thread.clone(),
            ceiling: self.boundary.end,
            n: self.boundary.user_turns,
            p: self.boundary.prefix.clone(),
            turn: self.turn.clone(),
            anchor,
            offset,
        };
        sign(
            &self.cursor_key,
            &serde_json::to_vec(&cursor).expect("serializable cursor"),
        )
    }

    fn read_page<'a>(
        &self,
        id: &str,
        role: &str,
        parts: impl Iterator<Item = &'a str> + Clone,
        offset: usize,
    ) -> Result<Value, HistoryReadIssue> {
        let chars = parts.flat_map(str::chars);
        let total = chars.clone().count();
        if offset > 0 && offset >= total {
            return Err(HistoryReadIssue::Unavailable(
                "Turn or cursor is no longer available",
            ));
        }
        let mut chunk = String::new();
        let mut end = offset;
        let mut escaped_bytes = 0;
        for c in chars.skip(offset) {
            // Count bytes in the tool's JSON text too (e.g. a NUL serializes as six bytes).
            escaped_bytes += match c {
                '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
                '\0'..='\u{1f}' => 6,
                _ => c.len_utf8(),
            };
            if chunk.len() + c.len_utf8() > self.limit || escaped_bytes > READ_LIMIT {
                break;
            }
            chunk.push(c);
            end += 1;
        }
        if end == offset && offset < total {
            return Err(HistoryReadIssue::Unavailable(
                "Limit cannot fit the next Unicode character. Retry with at least 4 bytes.",
            ));
        }
        let mut result = json!({
            "turn_id": id, "role": role, "chunk": chunk,
            "chunk_bytes": chunk.len(), "chunk_sha256":format!("{:x}", Sha256::digest(chunk.as_bytes())),
            "char_offset": offset, "total_chars": total, "complete": end == total
        });
        if end < total {
            result["next_cursor"] = self.next_cursor(String::new(), end).into();
        }
        Ok(result)
    }

    fn execute(&self, home: &Path, cancelled: impl Fn() -> bool) -> Result<Value, &'static str> {
        let mut retries = 0;
        loop {
            match self.execute_once(home, &cancelled) {
                Err(HistoryReadIssue::TailAppended) if retries < 3 && !cancelled() => {
                    retries += 1;
                    // This runs on the blocking reader, never on a Tokio worker.
                    std::thread::sleep(Duration::from_millis(25));
                }
                result => return result.map_err(|error| error.message()),
            }
        }
    }

    fn execute_once(
        &self,
        home: &Path,
        cancelled: &impl Fn() -> bool,
    ) -> Result<Value, HistoryReadIssue> {
        let offset = self.cursor.as_ref().map_or(0, |c| c.offset);
        let mut total_turns = 0;
        let mut page = Vec::new();
        let mut remaining_bytes = None;
        let mut read = None;
        let mut anchor_matches = self.cursor.is_none();
        let mut visit = |fingerprint, role: &str, turn_ordinal: Option<usize>, content: &Value| {
            let parts = text_parts(content);
            if turn_ordinal.is_none() && parts.clone().next().is_none() {
                return;
            }
            let id = format!("m_{}", URL_SAFE_NO_PAD.encode(fingerprint));
            let position = total_turns;
            total_turns += 1;
            if let Some(wanted) = &self.turn {
                if &id == wanted {
                    read = Some(self.read_page(&id, role, parts, offset));
                }
                return;
            }
            if position + 1 == offset {
                anchor_matches = self.cursor.as_ref().is_some_and(|c| c.anchor == id);
            }
            if position >= offset && page.len() < self.limit && remaining_bytes != Some(0) {
                // A fixed-length fingerprint and a maximum-width offset/count cover any later cursor.
                let remaining = remaining_bytes.get_or_insert_with(|| LIST_PAGE_BYTES - tool_result(json!({
                    "turns":[], "total_turns":usize::MAX, "next_cursor":self.next_cursor(id.clone(), usize::MAX)
                })).to_string().len());
                let mut entry = json!({
                    "turn_id": id, "role": role,
                    "summary_preview": parts.clone().flat_map(str::chars).take(160).collect::<String>(),
                    "approx_tokens": parts.clone().map(str::len).sum::<usize>().div_ceil(4), "file_paths": file_paths(parts)
                });
                if let Some(ordinal) = turn_ordinal {
                    entry["turn_label"] = format!("t{ordinal}").into();
                }
                loop {
                    // Each row and separator appears in both structuredContent and the escaped text block.
                    let text = entry.to_string();
                    let bytes = text.len() + Value::String(text).to_string().len() - 2
                        + 2 * usize::from(!page.is_empty());
                    if bytes <= *remaining {
                        *remaining -= bytes;
                        page.push(entry);
                        break;
                    }
                    if !page.is_empty()
                        || entry["file_paths"]
                            .as_array_mut()
                            .and_then(Vec::pop)
                            .is_none()
                    {
                        *remaining = 0;
                        break;
                    }
                }
            }
        };
        let labels_match = rollout_recovery::visit_history_messages(
            home,
            &self.thread,
            &self.boundary,
            cancelled,
            &mut visit,
        )
        .map_err(|error| {
            error.downcast().unwrap_or(HistoryReadIssue::Unavailable(
                "Rollout unavailable or changed",
            ))
        })?;
        if self.turn.is_some() {
            return read.unwrap_or(Err(HistoryReadIssue::Unavailable(
                "Turn or cursor is no longer available",
            )));
        }
        if !anchor_matches || (offset > 0 && offset >= total_turns) {
            return Err(HistoryReadIssue::Unavailable(
                "List cursor is no longer available",
            ));
        }
        if !labels_match {
            for entry in &mut page {
                entry
                    .as_object_mut()
                    .expect("turn entry")
                    .remove("turn_label");
            }
        }
        let end = offset + page.len();
        let mut result = json!({"total_turns":total_turns});
        if end < total_turns {
            let last = page.last().and_then(|row| row["turn_id"].as_str()).ok_or(
                HistoryReadIssue::Unavailable("History summary exceeds the page budget"),
            )?;
            result["next_cursor"] = self.next_cursor(last.into(), end).into();
        }
        result["turns"] = page.into();
        Ok(result)
    }
}

fn tools_list() -> Value {
    let schema = |name: &str, description, read: bool| {
        let mut props = json!({
            "handoff_handle":{"type":["string","null"],"description":"Signed handoff boundary. A continuation cursor already carries it."},
            "cursor":{"type":["string","null"],"description":"Continuation from the previous page."},
            "limit":{"type":["integer","null"],"minimum":1,"maximum":if read {READ_LIMIT} else {LIST_LIMIT},
                "default":if read {8192} else {16}}
        });
        let mut required = Vec::new();
        if read {
            props["turn_id"] =
                json!({"type":"string","description":"A turn_id returned by list_turns."});
            required.push("turn_id");
        }
        json!({"name":name,"description":description,
            "annotations":{"readOnlyHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","properties":props,"required":required,"additionalProperties":false}})
    };
    json!({"tools":[schema("list_turns","List readable user and assistant messages. Match user turns by turn_label (tN) when present, otherwise by summary_preview. Use the returned turn_id to read a message.",false),
        schema("read_turn","Read exact text. Limit counts UTF-8 bytes (use at least 4 for any character). Offsets count Unicode characters. Verify chunk_bytes and chunk_sha256 before continuing.",true)]})
}

async fn reply(
    stream: &mut TcpStream,
    status: u16,
    session: Option<&str>,
    json: Option<&Value>,
) -> Result<()> {
    let body = json
        .map(serde_json::to_vec)
        .transpose()?
        .unwrap_or_default();
    let session = session
        .map(|s| format!("mcp-session-id: {s}\r\n"))
        .unwrap_or_default();
    let allow = if status == 405 { "allow: POST\r\n" } else { "" };
    let headers = format!(
        "HTTP/1.1 {status} {}\r\n{session}{allow}content-type: application/json\r\ncache-control: no-store\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        reason_phrase(status),
        body.len()
    );
    write_all_with_timeout(stream, headers.as_bytes(), "writing MCP headers").await?;
    write_all_with_timeout(stream, &body, "writing MCP response").await?;
    Ok(())
}

fn header<'a>(request: &'a HttpRequest, name: &str) -> Option<&'a str> {
    let mut values = request
        .headers
        .iter()
        .filter(|(key, _)| key.eq_ignore_ascii_case(name));
    let value = values.next()?.1.trim();
    values.next().is_none().then_some(value)
}

fn rpc_error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

fn tool_result(data: Value) -> Value {
    json!({"content":[{"type":"text","text":data.to_string()}],"structuredContent":data})
}

async fn call_tool(server: &RouterServer, params: &Value) -> Result<Value, &'static str> {
    let query = Query::parse(params, &server.token)?;
    #[cfg(test)]
    if std::env::var_os("CODEY_BENCH_HISTORY_CALLS").is_some() {
        // Reached only after HTTP bearer verification and validation of the host thread and handle.
        println!(
            "HISTORY_CALL {}",
            json!({"tool":params["name"],"threadId":query.thread,"ceiling":query.boundary.end})
        );
    }
    let permit = tokio::time::timeout(Duration::from_millis(500), READERS.acquire())
        .await
        .map_err(|_| "History reader busy. Retry.")?
        .map_err(|_| "History reader unavailable")?;
    let (_, home) = server.rollout_recovery_context();
    let (lifetime, active) = oneshot::channel::<()>();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        query.execute(
            home.as_deref()
                .unwrap_or_else(|| crate::codex_config::codex_home()),
            || lifetime.is_closed(),
        )
    })
    .await
    .unwrap_or(Err("History reader unavailable"));
    drop(active);
    result
}

pub(super) async fn handle(
    server: &RouterServer,
    stream: &mut TcpStream,
    pending: PendingHttpRequest,
) -> Result<()> {
    let enabled = || {
        server
            .snapshot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .portable_handoff_v2
    };
    if !enabled() {
        return reply(stream, 404, None, None).await;
    }
    if !header(&pending.request, "authorization")
        .and_then(|s| s.strip_prefix("Bearer "))
        .is_some_and(|s| constant_time_eq(s.as_bytes(), bearer_token(&server.token).as_bytes()))
    {
        return reply(stream, 401, None, None).await;
    }
    if pending.request.method != "POST" {
        return reply(stream, 405, None, None).await;
    }
    if pending.content_length > MAX_RPC_BYTES {
        return reply(stream, 413, None, None).await;
    }
    let Some(request) = server.read_admitted_request_body(stream, pending).await? else {
        return Ok(());
    };
    let Ok(rpc) = serde_json::from_slice::<Value>(&request.body) else {
        return reply(
            stream,
            400,
            None,
            Some(&rpc_error(&Value::Null, -32700, "Parse error")),
        )
        .await;
    };
    let id = &rpc["id"];
    let method = rpc["method"].as_str();
    if rpc["jsonrpc"] != "2.0"
        || method.is_none()
        || (rpc.get("id").is_some() && !(id.is_string() || id.is_number()))
    {
        return reply(
            stream,
            400,
            None,
            Some(&rpc_error(&Value::Null, -32600, "Invalid request")),
        )
        .await;
    }
    let session_key = key(SESSION_KEY, &server.token);
    if method != Some("initialize") {
        let Some(session) = header(&request, "mcp-session-id") else {
            return reply(
                stream,
                400,
                None,
                Some(&rpc_error(id, -32001, "Missing MCP session ID")),
            )
            .await;
        };
        if !verified(&session_key, session).is_some_and(|nonce| nonce.len() == 16) {
            return reply(
                stream,
                404,
                None,
                Some(&rpc_error(id, -32001, "Invalid MCP session")),
            )
            .await;
        }
    }
    if id.is_null() {
        return reply(stream, 202, None, None).await;
    }
    let mut session = None;
    let result = match method {
        Some("initialize") => {
            session = Some(sign(&session_key, Uuid::new_v4().as_bytes()));
            json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},
                "serverInfo":{"name":CODEY_HISTORY_MCP_SERVER_ID,"version":env!("CARGO_PKG_VERSION")}})
        }
        Some("ping") => json!({}),
        Some("tools/list") => tools_list(),
        Some("tools/call") => {
            let output = call_tool(server, &rpc["params"]).await;
            if !enabled() {
                return reply(stream, 404, None, None).await;
            }
            match output {
                Ok(data) => tool_result(data),
                Err(message) => json!({"isError":true,"content":[{"type":"text","text":message}]}),
            }
        }
        _ => {
            return reply(
                stream,
                200,
                None,
                Some(&rpc_error(id, -32601, "Method not found")),
            )
            .await;
        }
    };
    reply(
        stream,
        200,
        session.as_deref(),
        Some(&json!({"jsonrpc":"2.0","id":id,"result":result})),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    const THREAD: &str = "11111111-1111-4111-8111-111111111111";
    const SIBLING: &str = "22222222-2222-4222-8222-222222222222";
    const TOKEN: &str = "history-test-bearer";

    fn message(role: &str, content: Value) -> Value {
        json!({"type":"response_item","payload":{"type":"message","role":role,"content":content}})
    }

    fn write(home: &Path, thread: &str, records: &[Value]) -> PathBuf {
        let dir = home.join("sessions");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-fixture-{thread}.jsonl"));
        let mut f = fs::File::create(&path).unwrap();
        for record in
            std::iter::once(&json!({"type":"session_meta","payload":{"id":thread}})).chain(records)
        {
            writeln!(f, "{record}").unwrap();
        }
        path
    }

    fn call(home: &Path, thread: &str, name: &str, args: Value) -> Result<Value, &'static str> {
        Query::parse(
            &json!({"name":name,"arguments":args,"_meta":{"threadId":thread}}),
            TOKEN,
        )?
        .execute(home, || false)
    }

    fn handle_for(thread: &str, end: u64) -> String {
        let payload = serde_json::to_vec(&json!({"t":thread,"e":end})).unwrap();
        // Independent producer following the P3-2 wire contract.
        let digest =
            Sha256::digest([b"codey-history-handoff-v1:".as_slice(), TOKEN.as_bytes()].concat());
        let tag = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, &digest), &payload);
        format!(
            "v1.{}.{}",
            URL_SAFE_NO_PAD.encode(&payload),
            URL_SAFE_NO_PAD.encode(tag)
        )
    }

    #[test]
    fn history_mcp_unicode_pages_reassemble_twenty_native_messages() {
        let home = tempfile::tempdir().unwrap();
        let cases = [
            ("".into(), 1), ("a".into(), 1), ("ab".into(), 1),
            ("中文分页边界".repeat(3), 3), ("🦀🐉🚀".repeat(5), 5),
            ("👩🏽‍💻👨‍👩‍👧‍👦".repeat(3), 4), ("e\u{301}à\u{308}".repeat(7), 3),
            ("🇨🇳🇸🇬".repeat(3), 4), ("αβγ русский हिन्दी".repeat(4), 7),
            ("  \t\r\nz \n\n".repeat(6), 4), ("汉\0a\u{10ffff}".repeat(4), 4),
            ("\u{60}\u{60}\u{60}rust\nfn main() {\n    println!(\"中🦀\");\n}\n\u{60}\u{60}\u{60}".into(), 5),
            ("\u{60}\u{60}\u{60}js\r\nconst f = () => '🚀';\r\n\u{60}\u{60}\u{60}\r\n".into(), 8),
            ("Error: fixture\n    at 函数 (src/app.js:28:7)\n".repeat(220), 1987),
            ("x".repeat(8191), 8192), ("界".repeat(8192), 8192),
            ("界".repeat(8193), 8192), ("🙂".repeat(16383), 16384),
            ("🙂".repeat(16384), 16384), ("🙂".repeat(16385), 50000)
        ];
        for (original, limit) in cases {
            let split = original
                .char_indices()
                .nth(original.chars().count() / 2)
                .map_or(original.len(), |(i, _)| i);
            let parts = json!([{"type":"output_text","text":&original[..split]},
                {"type":"reasoning","encrypted_content":"CIPHER"},{"type":"output_text","text":&original[split..]}]);
            write(home.path(), THREAD, &[message("assistant", parts)]);
            let listed = call(home.path(), THREAD, "list_turns", json!({})).unwrap();
            let entry = &listed["turns"][0];
            assert_eq!(entry["approx_tokens"], original.len().div_ceil(4));
            assert_eq!(
                entry["summary_preview"],
                original.chars().take(160).collect::<String>()
            );
            let mut args = json!({"turn_id":entry["turn_id"],"limit":limit});
            let mut restored = String::new();
            loop {
                let page = call(home.path(), THREAD, "read_turn", args.clone()).unwrap();
                assert_eq!(page["char_offset"], restored.chars().count());
                assert_eq!(page["total_chars"], original.chars().count());
                assert_eq!(page["role"], "assistant");
                let chunk = page["chunk"].as_str().unwrap();
                assert!(chunk.len() <= limit.min(16384));
                assert_eq!(page["chunk_bytes"], chunk.len());
                assert_eq!(
                    page["chunk_sha256"],
                    format!("{:x}", Sha256::digest(chunk.as_bytes()))
                );
                if restored.is_empty() && original.starts_with('🙂') {
                    assert_eq!(chunk.len(), READ_LIMIT);
                }
                restored.push_str(chunk);
                if page["complete"] == true {
                    assert!(page.get("next_cursor").is_none());
                    break;
                }
                assert!(!chunk.is_empty());
                args["cursor"] = page["next_cursor"].clone();
            }
            assert_eq!(restored.as_bytes(), original.as_bytes());
        }
    }

    #[test]
    fn history_mcp_list_pages_handles_limits_and_scoped_cursors() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let paths = (0..10)
            .map(|n| format!("src/f{n}.rs"))
            .collect::<Vec<_>>()
            .join(" ");
        let records = (0..35)
            .map(|n| {
                message(
                    "user",
                    json!(if n == 0 {
                        format!("{n} {paths}")
                    } else {
                        n.to_string()
                    }),
                )
            })
            .collect::<Vec<_>>();
        let path = write(home, THREAD, &records);
        write(home, SIBLING, &[message("user", json!("sibling private"))]);
        let list = |args| call(home, THREAD, "list_turns", args);
        assert_eq!(
            list(json!({})).unwrap()["turns"].as_array().unwrap().len(),
            16
        );
        let cap = fs::metadata(&path).unwrap().len();
        let handle = handle_for(THREAD, cap);
        let first = list(json!({"limit":99,"handoff_handle":handle})).unwrap();
        assert_eq!(first["total_turns"], 35);
        let entries = first["turns"].as_array().unwrap();
        assert!((16..=LIST_LIMIT).contains(&entries.len()));
        assert!(tool_result(first.clone()).to_string().len() <= LIST_PAGE_BYTES);
        assert_eq!(
            list(json!({"limit":LIST_LIMIT,"handoff_handle":handle})).unwrap(),
            first
        );
        assert_eq!(entries[0]["file_paths"].as_array().unwrap().len(), 8);
        let next = &first["next_cursor"];
        let page = list(json!({"cursor":next,"handoff_handle":handle})).unwrap();
        assert_eq!(page["turns"].as_array().unwrap().len(), 35 - entries.len());
        assert!(page.get("next_cursor").is_none());
        assert_eq!(list(json!({"cursor":next})).unwrap(), page);
        assert_eq!(
            list(json!({"cursor":next,"handoff_handle":null})).unwrap(),
            page
        );
        assert!(list(json!({"cursor":next,"handoff_handle":handle_for(THREAD,cap-1)})).is_err());
        assert!(list(json!({"handoff_handle":handle_for(THREAD,0)})).is_err());
        let signed = |end| {
            sign_handoff_handle(
                THREAD,
                &HistoryBoundary {
                    end,
                    user_turns: Some(35),
                    ..Default::default()
                },
                TOKEN,
            )
        };
        assert!(signed(0).is_none());
        let signed = signed(cap).unwrap();
        assert_eq!(
            list(json!({"handoff_handle":signed,"limit":99})).unwrap()["turns"],
            first["turns"]
        );
        let (encoded, _) = signed.strip_prefix("v1.").unwrap().split_once('.').unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.decode(encoded).unwrap(),
            format!(r#"{{"t":"{THREAD}","e":{cap},"n":35}}"#).as_bytes()
        );
        assert!(
            list(json!({"handoff_handle":handle_for(THREAD,cap+1)}))
                .unwrap_err()
                .contains("without handoff_handle")
        );
        assert!(list(json!({"cursor":"invalid"})).is_err());
        let id = &entries[0]["turn_id"];
        assert!(call(home, SIBLING, "read_turn", json!({"turn_id":id})).is_err());
        assert!(
            call(
                home,
                SIBLING,
                "list_turns",
                json!({"handoff_handle":handle})
            )
            .is_err()
        );
        let read = |args| call(home, THREAD, "read_turn", args);
        assert!(id.as_str().unwrap().starts_with("m_"));
        let legacy_id = id.as_str().unwrap().replacen("m_", "t", 1);
        assert_eq!(
            read(json!({"turn_id":legacy_id})).unwrap(),
            read(json!({"turn_id":id})).unwrap()
        );
        let old_cursor = decode::<Cursor>(&key(CURSOR_KEY, TOKEN), next.as_str().unwrap()).unwrap();
        let old_cursor = json!({"thread":THREAD,"ceiling":cap,"turn":null,"offset":old_cursor.offset,
            "anchor":old_cursor.anchor.replacen("m_", "t", 1)});
        let old_cursor = sign(
            &key(CURSOR_KEY, TOKEN),
            &serde_json::to_vec(&old_cursor).unwrap(),
        );
        assert_eq!(list(json!({"cursor":old_cursor})).unwrap(), page);
        for label in ["t1", "t23"] {
            let error = read(json!({"turn_id": label})).unwrap_err();
            assert!(
                error.contains("m_... turn_id returned by list_turns")
                    && error.contains("turn_label")
            );
        }
        assert!(read(json!({"turn_id":id,"cursor":next,"handoff_handle":handle})).is_err());
        let chunk = read(json!({"turn_id":id,"limit":1})).unwrap();
        assert!(
            read(json!({"turn_id":entries[1]["turn_id"],"cursor":chunk["next_cursor"]})).is_err()
        );
        let out_of_bounds = Cursor {
            thread: THREAD.into(),
            ceiling: 0,
            n: None,
            p: None,
            turn: Some(id.as_str().unwrap().into()),
            anchor: String::new(),
            offset: usize::MAX,
        };
        let invalid = sign(
            &key(CURSOR_KEY, TOKEN),
            &serde_json::to_vec(&out_of_bounds).unwrap(),
        );
        assert!(read(json!({"turn_id":id,"cursor":invalid})).is_err());
        let (_, sig) = handle.rsplit_once('.').unwrap();
        let forged = format!(
            "v1.{}.{sig}",
            URL_SAFE_NO_PAD.encode(format!(r#"{{"t":"{THREAD}","e":1}}"#))
        );
        for bad in [forged, format!("{handle}A"), "bad".to_owned()] {
            assert!(list(json!({"handoff_handle":bad})).is_err());
        }
        writeln!(
            fs::OpenOptions::new().append(true).open(path).unwrap(),
            "{}",
            message("user", json!("later"))
        )
        .unwrap();
        assert_eq!(
            list(json!({"handoff_handle":handle})).unwrap()["total_turns"],
            35
        );
        assert_eq!(list(json!({})).unwrap()["total_turns"], 36);
        assert_eq!(list(json!({"cursor":next})).unwrap(), page);
    }

    #[test]
    fn history_mcp_nullable_arguments_preserve_defaults_and_signed_page_boundaries() {
        let home = tempfile::tempdir().unwrap();
        let path = write(
            home.path(),
            THREAD,
            &[
                message("user", json!("first")),
                message("user", json!("second")),
                json!({"type":"response_item","payload":{"type":"agent_message","message":"agent reply"}}),
            ],
        );
        let boundary = HistoryBoundary {
            end: fs::metadata(path).unwrap().len(),
            user_turns: Some(3),
            ..Default::default()
        };
        let handle = sign_handoff_handle(THREAD, &boundary, TOKEN).unwrap();
        let list = |args| call(home.path(), THREAD, "list_turns", args);
        let nulls = json!({"handoff_handle":null,"cursor":null,"limit":null});
        assert_eq!(list(nulls.clone()).unwrap(), list(json!({})).unwrap());
        let page = list(json!({"handoff_handle":handle,"cursor":null,"limit":1})).unwrap();
        assert_eq!(page["turns"][0]["turn_label"], "t1");
        let next = &page["next_cursor"];
        assert_eq!(
            list(json!({"cursor":next,"handoff_handle":null,"limit":null})).unwrap(),
            list(json!({"cursor":next,"handoff_handle":handle})).unwrap()
        );
        let id = &page["turns"][0]["turn_id"];
        let read = |mut args: Value| {
            args["turn_id"] = id.clone();
            call(home.path(), THREAD, "read_turn", args)
        };
        assert_eq!(read(nulls).unwrap(), read(json!({})).unwrap());
        let page = read(json!({"handoff_handle":handle,"cursor":null,"limit":1})).unwrap();
        let next = &page["next_cursor"];
        assert_eq!(
            read(json!({"cursor":next,"handoff_handle":null,"limit":null})).unwrap(),
            read(json!({"cursor":next,"handoff_handle":handle})).unwrap()
        );
        for invalid in [json!(0), json!([]), json!(""), json!("invalid")] {
            for field in ["handoff_handle", "cursor", "limit"] {
                assert!(list(json!({field:invalid})).is_err(), "{field}");
            }
        }
    }

    #[test]
    fn history_mcp_turn_labels_match_repeated_v2_handoff_on_the_same_rollout() {
        let home = tempfile::tempdir().unwrap();
        let user = |text: &str| json!({"type":"message","role":"user","content":text});
        let v1 = json!({"type":"compaction","encrypted_content":format!("{CODEY_SUMMARY_PREFIX}{}",URL_SAFE_NO_PAD.encode("prior context"))});
        let items = vec![
            user("<environment_context>cwd</environment_context>"),
            json!({"type":"additional_tools","role":"developer","tools":[{"type":"function","name":"logs"}]}),
            v1,
            user("first task"),
            json!({"type":"message","role":"assistant","content":"answer"}),
            user("<user_shell_command>echo hello</user_shell_command>"),
            user("second task"),
        ];
        let select = |input: &[Value], end| {
            handoff_selection::select(
                &json!({"input":input}),
                32768,
                4096,
                THREAD,
                end,
                TOKEN,
                "model",
            )
            .unwrap()
        };
        let prior = select(&items, HistoryBoundary::default());
        let mut records: Vec<_> = items
            .iter()
            .map(|p| json!({"type":"response_item","payload":p}))
            .collect();
        records.push(json!({"type":"compacted","payload":{"replacement_history":prior["output"]}}));
        // Some hosts also record a decoded summary as a user message.
        let v2 = prior["output"].as_array().unwrap().last().unwrap();
        records.push(
            json!({"type":"response_item","payload":codey_summary_message(v2).unwrap().unwrap()}),
        );
        let third = user("third task");
        records.push(json!({"type":"response_item","payload":third}));
        write(home.path(), THREAD, &records);
        let mut input = prior["output"].as_array().unwrap().clone();
        input.push(third);
        let boundary = handoff_selection::HandoffRollouts::new(Arc::default())
            .inspect(home.path(), THREAD, false)
            .boundary;
        let selected = select(&input, boundary);
        let summary = codey_summary_message(selected["output"].as_array().unwrap().last().unwrap())
            .unwrap()
            .unwrap();
        let text = summary["content"][0]["text"].as_str().unwrap();
        let (_, handle) = text.rsplit_once("handoff_handle=").unwrap();
        let listed = call(
            home.path(),
            THREAD,
            "list_turns",
            json!({"handoff_handle":handle}),
        )
        .unwrap();
        let entries = listed["turns"].as_array().unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[1]["role"], "assistant");
        assert!(entries[1].get("turn_label").is_none());
        let labels: Vec<_> = entries
            .iter()
            .filter_map(|row| {
                Some((
                    row["turn_label"].as_str()?,
                    row["summary_preview"].as_str()?,
                ))
            })
            .collect();
        assert_eq!(
            labels,
            [
                ("t1", "first task"),
                ("t2", "second task"),
                ("t3", "third task")
            ]
        );
        for (label, task) in labels {
            let (_, body) = text.split_once(&format!("\n{label}\n")).unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(body.lines().next().unwrap()).unwrap()["content"],
                task
            );
        }
    }

    #[test]
    fn history_mcp_v1_and_native_inline_compaction_align_sparse_handoff_and_exact_recall() {
        let v1 = json!({"type":"compaction","encrypted_content":format!("{CODEY_SUMMARY_PREFIX}{}",URL_SAFE_NO_PAD.encode("summary of A and B"))});
        let inline = message(
            "user",
            json!(format!(
                "{}summary of A and B",
                rollout_recovery::CODEX_SUMMARY_PREFIX
            )),
        );
        for checkpoint in [v1, inline["payload"].clone()] {
            let home = tempfile::tempdir().unwrap();
            let rollouts = handoff_selection::HandoffRollouts::new(Arc::default());
            let c = message("user", json!("C: verify src/c.rs verbatim"));
            let mut records = vec![
                message("user", json!("A")),
                message("user", json!("rolled back")),
                json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
                message("user", json!("B")),
                json!({"type":"compacted","payload":{"replacement_history":[checkpoint]}}),
            ];
            let mut prior = checkpoint;
            for (ordinal, record) in [(3, c), (4, message("user", json!("D")))] {
                let original = record["payload"].clone();
                records.push(record);
                write(home.path(), THREAD, &records);
                let boundary = rollouts.inspect(home.path(), THREAD, false).boundary;
                assert_eq!(boundary.user_turns, Some(ordinal));
                let selected = handoff_selection::select(
                    &json!({"input":[prior,original]}),
                    32768,
                    4096,
                    THREAD,
                    boundary,
                    TOKEN,
                    "model",
                )
                .unwrap();
                let v2 = selected["output"].as_array().unwrap().last().unwrap();
                let summary = codey_summary_message(v2).unwrap().unwrap();
                let text = summary["content"][0]["text"].as_str().unwrap();
                let label = format!("t{ordinal}");
                assert!(text.starts_with(&format!("{}{ordinal}\n", handoff_selection::TITLE)));
                assert!(text.contains("omitted from index: t1..t2"));
                let (_, turn) = text.split_once(&format!("\n{label}\n")).unwrap();
                assert!(turn.lines().any(|line| {
                    serde_json::from_str::<Value>(line).is_ok_and(|item| item == original)
                }));
                let (_, handle) = text.rsplit_once("\nhandoff_handle=").unwrap();
                let listed = call(
                    home.path(),
                    THREAD,
                    "list_turns",
                    json!({"handoff_handle":handle}),
                )
                .unwrap();
                let entries = listed["turns"].as_array().unwrap();
                assert_eq!(
                    (
                        entries[0]["turn_label"].as_str(),
                        entries[0]["summary_preview"].as_str()
                    ),
                    (Some("t1"), Some("A"))
                );
                assert_eq!(
                    (
                        entries[1]["turn_label"].as_str(),
                        entries[1]["summary_preview"].as_str()
                    ),
                    (Some("t2"), Some("B"))
                );
                let row = entries
                    .iter()
                    .find(|row| row["turn_label"] == label)
                    .unwrap();
                assert_eq!(row["summary_preview"], original["content"]);
                let read = call(
                    home.path(),
                    THREAD,
                    "read_turn",
                    json!({"handoff_handle":handle,"turn_id":row["turn_id"]}),
                )
                .unwrap();
                assert_eq!(read["chunk"], original["content"]);
                records.push(json!({"type":"compacted","payload":{"replacement_history":[v2]}}));
                prior = v2.clone();
            }
        }
    }

    #[test]
    fn history_mcp_physical_deletion_suppresses_labels_across_pages_and_keeps_exact_reads() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let original = "C: read src/c.rs exactly";
        let path = write(
            home,
            THREAD,
            &[
                json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"delete-a"}}),
                message("user", json!("A")),
                json!({"type":"turn_context","payload":{"turn_id":"keep-b"}}),
                message("user", json!("B")),
                message("user", json!(original)),
            ],
        );
        let boundary = handoff_selection::HandoffRollouts::new(Arc::default())
            .inspect(home, THREAD, false)
            .boundary;
        let handle = sign_handoff_handle(THREAD, &boundary, TOKEN).unwrap();
        let legacy = handle_for(THREAD, boundary.end);
        let list = |args| call(home, THREAD, "list_turns", args).unwrap();
        for signed in [&handle, &legacy] {
            assert_eq!(
                list(json!({"handoff_handle":signed}))["turns"][2]["turn_label"],
                "t3"
            );
        }
        assert_eq!(
            crate::message_delete::delete_messages_persistently(home, THREAD, &["delete-a".into()])
                .unwrap()
                .deleted,
            1
        );
        assert_eq!(
            crate::message_delete::reapply_persisted_deletions(home)
                .unwrap()
                .cleared_sessions,
            1
        );
        assert!(fs::metadata(&path).unwrap().len() < boundary.end);
        let first = list(json!({"handoff_handle":handle,"limit":1}));
        assert_eq!(first["total_turns"], 2);
        assert_eq!(first["turns"][0]["summary_preview"], "B");
        assert!(first["turns"][0].get("turn_label").is_none());
        let next = &first["next_cursor"];
        let second = list(json!({"cursor":next}));
        assert_eq!(list(json!({"cursor":next,"handoff_handle":handle})), second);
        assert!(
            call(
                home,
                THREAD,
                "list_turns",
                json!({"cursor":next,"handoff_handle":legacy})
            )
            .is_err()
        );
        let row = &second["turns"][0];
        assert!(row.get("turn_label").is_none());
        assert_eq!(row["role"], "user");
        assert_eq!(row["summary_preview"], original);
        assert_eq!(row["file_paths"], json!(["src/c.rs"]));
        assert_eq!(row["approx_tokens"], original.len().div_ceil(4));
        let read = call(
            home,
            THREAD,
            "read_turn",
            json!({"handoff_handle":handle,"turn_id":row["turn_id"]}),
        )
        .unwrap();
        assert_eq!(read["chunk"], original);

        // D moves inside the old ceiling and restores the count to three.
        let mut writer = fs::OpenOptions::new().append(true).open(path).unwrap();
        writeln!(writer, "{}", message("user", json!("D"))).unwrap();
        writeln!(
            writer,
            "{}",
            json!({"type":"event_msg","payload":{"note":"x".repeat(1024)}})
        )
        .unwrap();
        drop(writer);
        let current = list(json!({"handoff_handle":handle}));
        assert_eq!(current["total_turns"], 3);
        assert_eq!(current["turns"][2]["summary_preview"], "D");
        assert!(
            current["turns"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r.get("turn_label").is_none())
        );
        assert_eq!(
            list(json!({"handoff_handle":legacy}))["turns"][1]["summary_preview"],
            original
        );
    }

    #[test]
    fn history_mcp_bounds_list_text_and_filters_native_context_and_non_paths() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let mut records = vec![
            message(
                "user",
                json!("<environment_context>cwd</environment_context>"),
            ),
            message(
                "user",
                json!([{"type":"input_text","text":"# AGENTS.md instructions for project\n<INSTRUCTIONS>host</INSTRUCTIONS>"},
                {"type":"input_text","text":"<skills_instructions>host</skills_instructions>"}]),
            ),
        ];
        let names = (0..8)
            .map(|n| format!("src\\{}-{n}.rs", "路".repeat(68)))
            .collect::<Vec<_>>();
        for n in 0..35 {
            records.push(message(
                "user",
                json!(format!("{n} {} {}", "\0🦀".repeat(90), names.join(" "))),
            ));
        }
        write(home, THREAD, &records);
        let mut args = json!({"limit":32});
        let mut seen = 0;
        let mut pages = 0;
        loop {
            let result = call(home, THREAD, "list_turns", args.clone()).unwrap();
            assert!(tool_result(result.clone()).to_string().len() <= LIST_PAGE_BYTES);
            assert_eq!(result["total_turns"], 35);
            let entries = result["turns"].as_array().unwrap();
            assert!(!entries.is_empty());
            for entry in entries {
                assert!(
                    entry["summary_preview"]
                        .as_str()
                        .unwrap()
                        .starts_with(&format!("{seen} "))
                );
                assert_eq!(entry["file_paths"], json!(names));
                seen += 1;
            }
            pages += 1;
            let Some(next) = result.get("next_cursor") else {
                break;
            };
            args["cursor"] = next.clone();
        }
        assert_eq!(seen, 35);
        assert!(pages > 2);
        let sample = "e.g v1.2 1.22 github.com github.com/org/repo https://example.org/app.rs Cargo.toml src/lib.rs:10:4 C:\\work\\app.js .env";
        assert_eq!(
            file_paths([sample].into_iter()),
            ["Cargo.toml", "src/lib.rs", "C:\\work\\app.js", ".env"]
        );
        write(home, THREAD, &[message("user", json!("🦀"))]);
        let list = call(home, THREAD, "list_turns", json!({})).unwrap();
        let read = |limit| {
            call(
                home,
                THREAD,
                "read_turn",
                json!({"turn_id":list["turns"][0]["turn_id"],"limit":limit}),
            )
        };
        assert!(read(3).unwrap_err().contains("4 bytes"));
        assert_eq!(read(4).unwrap()["chunk_bytes"], 4);
    }

    #[test]
    fn history_mcp_tail_append_retries_rescan_rollbacks_and_discard_the_old_page() {
        use std::cell::Cell;
        let home = tempfile::tempdir().unwrap();
        let token_count = json!({"type":"event_msg","payload":{"type":"token_count"}});
        let mut records = vec![
            message("user", json!("survives")),
            message("user", json!("rolled text")),
        ];
        records.extend(vec![token_count.clone(); 80]);
        let path = write(home.path(), THREAD, &records);
        let query = Query::parse(
            &json!({"name":"list_turns","_meta":{"threadId":THREAD}}),
            TOKEN,
        )
        .unwrap();
        let checks = Cell::new(0);
        let result = query.execute(home.path(), || {
            checks.set(checks.get() + 1);
            // The snapshot is open and the first pass still has at least 60 records to read.
            if checks.get() == 20 {
                let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
                writeln!(writer, "{token_count}").unwrap();
                writeln!(writer, "{}", json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}})).unwrap();
            }
            false
        }).unwrap();
        assert_eq!(result["total_turns"], 1);
        assert_eq!(result["turns"][0]["summary_preview"], "survives");
        assert!(!result.to_string().contains("rolled text"));
    }

    #[test]
    fn history_mcp_unreadable_deletion_state_discloses_no_page() {
        let home = tempfile::tempdir().unwrap();
        write(
            home.path(),
            THREAD,
            &[message("user", json!("private text"))],
        );
        let id = call(home.path(), THREAD, "list_turns", json!({})).unwrap()["turns"][0]["turn_id"]
            .clone();
        let dir = home.path().join(".codey-message-delete-tombstones-v1");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("bad.json"), b"{").unwrap();
        for result in [
            call(home.path(), THREAD, "list_turns", json!({})),
            call(home.path(), THREAD, "read_turn", json!({"turn_id":id})),
        ] {
            assert_eq!(result.unwrap_err(), "Rollout unavailable or changed");
        }
    }

    #[test]
    fn history_mcp_refilters_deletions_and_rollbacks_beyond_signed_end() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let path = write(
            home,
            THREAD,
            &[
                json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"delete-me"}}),
                message("user", json!("deleted secret")),
                json!({"type":"turn_context","payload":{"turn_id":"keep-me"}}),
                message("user", json!("survives")),
                json!({"type":"response_item","payload":{"type":"reasoning","encrypted_content":"REASONING_SECRET"}}),
                json!({"type":"compacted","payload":{"replacement_history":[{"type":"compaction","encrypted_content":"COMPACTION_SECRET"}]}}),
                message("user", json!("rolled secret")),
            ],
        );
        let list = |args| call(home, THREAD, "list_turns", args);
        let before = list(json!({})).unwrap();
        assert_eq!(before["total_turns"], 3);
        assert!(!before.to_string().contains("_SECRET"));
        let boundary = handoff_selection::HandoffRollouts::new(Arc::default())
            .inspect(home, THREAD, false)
            .boundary;
        let handle = sign_handoff_handle(THREAD, &boundary, TOKEN).unwrap();
        let rolled = &before["turns"][2]["turn_id"];
        let deleted = &before["turns"][0]["turn_id"];
        let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(
            f,
            "{}",
            json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}})
        )
        .unwrap();
        writeln!(f, "{}", message("user", json!("replacement"))).unwrap();
        drop(f);
        let after = list(json!({"handoff_handle":handle})).unwrap();
        assert_eq!(after["total_turns"], 2);
        assert!(
            after["turns"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row.get("turn_label").is_none())
        );
        assert!(!after.to_string().contains("rolled secret"));
        assert!(call(home, THREAD, "read_turn", json!({"turn_id":rolled})).is_err());
        crate::message_delete::delete_messages_persistently(home, THREAD, &["delete-me".into()])
            .unwrap();
        let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(
            writer,
            "{}",
            json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"delete-me"}})
        )
        .unwrap();
        writeln!(writer, "{}", message("user", json!("deleted secret"))).unwrap();
        drop(writer);
        assert!(
            fs::read_to_string(&path)
                .unwrap()
                .contains("deleted secret")
        );
        for denied in [
            list(json!({})),
            call(home, THREAD, "read_turn", json!({"turn_id":deleted})),
        ] {
            assert_eq!(
                denied.unwrap_err(),
                HistoryReadIssue::PendingDeletion.message()
            );
        }
        write(home, SIBLING, &[message("user", json!("still visible"))]);
        assert_eq!(
            call(home, SIBLING, "list_turns", json!({})).unwrap()["total_turns"],
            1
        );
        let replay = crate::message_delete::reapply_persisted_deletions(home).unwrap();
        assert_eq!(replay.cleared_sessions, 1);
        let live = list(json!({})).unwrap().to_string();
        assert!(!live.contains("deleted secret") && !live.contains("rolled secret"));
        assert!(live.contains("survives"));
    }

    #[tokio::test]
    async fn history_mcp_streamable_http_handshake_and_fail_closed_calls() {
        let home = tempfile::tempdir().unwrap();
        let secret = "PRIVATE_HISTORY_原文🦀";
        write(home.path(), THREAD, &[message("user", json!(secret))]);
        let mut config = CodeyConfig {
            portable_handoff_v2: true,
            ..Default::default()
        };
        let router = LocalRouter::start(&config).await.unwrap();
        router.set_history_mcp_test_home(home.path());
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!(
            "{}/mcp/history",
            router.endpoint.base_url.trim_end_matches("/v1")
        );
        let token = &bearer_token(&router.endpoint.token);
        for request in [
            client.get(&url),
            client.get(&url).bearer_auth("incorrect"),
            client.get(&url).bearer_auth(&router.endpoint.token),
            client
                .get(&url)
                .header(ROUTER_AUTH_HEADER, &router.endpoint.token),
            client.get(&url).header(ROUTER_AUTH_HEADER, token),
            client
                .post(format!("{}/responses", router.endpoint.base_url))
                .bearer_auth(token),
            client
                .post(format!("{}/responses", router.endpoint.base_url))
                .header(ROUTER_AUTH_HEADER, token),
        ] {
            assert_eq!(request.send().await.unwrap().status(), 401);
        }
        let address = reqwest::Url::parse(&url)
            .unwrap()
            .socket_addrs(|| None)
            .unwrap()[0];
        let mut socket = TcpStream::connect(address).await.unwrap();
        socket.write_all(format!("POST /mcp/history HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nContent-Length: 65537\r\n\r\n").as_bytes()).await.unwrap();
        // The client never sends the declared body.
        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), socket.read_to_end(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert!(response.starts_with(b"HTTP/1.1 413 "));
        let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}});
        let response = client
            .post(&url)
            .bearer_auth(token)
            .json(&init)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let session = response.headers()["mcp-session-id"]
            .to_str()
            .unwrap()
            .to_owned();
        assert_eq!(
            response.json::<Value>().await.unwrap()["result"]["protocolVersion"],
            "2025-06-18"
        );
        let post = |rpc: Value| {
            client
                .post(&url)
                .bearer_auth(token)
                .header("mcp-session-id", &session)
                .json(&rpc)
                .send()
        };
        assert_eq!(
            post(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
                .await
                .unwrap()
                .status(),
            202
        );
        let probe = client
            .get(&url)
            .bearer_auth(token)
            .header("mcp-session-id", &session)
            .send()
            .await
            .unwrap();
        assert_eq!(probe.status(), 405);
        assert_eq!(probe.headers()["allow"], "POST");
        let ping = json!({"jsonrpc":"2.0","id":8,"method":"ping"});
        for (id, status) in [(None, 400), (Some("invalid-session"), 404)] {
            let mut request = client.post(&url).bearer_auth(token).json(&ping);
            if let Some(id) = id {
                request = request.header("mcp-session-id", id);
            }
            assert_eq!(request.send().await.unwrap().status(), status);
        }
        let rpc = |method: &str, params| {
            post(json!({"jsonrpc":"2.0","id":2,"method":method,"params":params}))
        };
        assert_eq!(
            rpc("ping", json!({}))
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()["result"],
            json!({})
        );
        let listed = rpc("tools/list", json!({}))
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let tools = listed["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["name"], "list_turns");
        assert_eq!(tools[1]["name"], "read_turn");
        assert_eq!(tools[1]["inputSchema"]["required"], json!(["turn_id"]));
        let invoke = |name, args: Value, meta: Value| {
            rpc(
                "tools/call",
                json!({"name":name,"arguments":args,"_meta":meta}),
            )
        };
        for (args, meta) in [
            (json!({"thread_id":THREAD}), Value::Null),
            (json!({}), json!({})),
            (json!({}), json!({"threadId":""})),
            (json!({}), json!({"threadId":"../other"})),
            (
                json!({}),
                json!({"threadId":THREAD,TURN_METADATA_HEADER:{"thread_id":SIBLING}}),
            ),
            (
                json!({}),
                json!({"threadId":THREAD,TURN_METADATA_HEADER:"{"}),
            ),
            (
                json!({}),
                json!({"threadId":THREAD,TURN_METADATA_HEADER:{"thread_id":null}}),
            ),
            (
                json!({}),
                json!({"threadId":THREAD,TURN_METADATA_HEADER:{"thread_id":42}}),
            ),
            (
                json!({}),
                json!({"threadId":THREAD,TURN_METADATA_HEADER:[]}),
            ),
            (
                json!({"_meta":{"threadId":THREAD}}),
                json!({"threadId":SIBLING}),
            ),
            (json!({"cursor":"bad"}), json!({"threadId":THREAD})),
            (json!({"handoff_handle":42}), json!({"threadId":THREAD})),
            (json!({"handoff_handle":"bad"}), json!({"threadId":THREAD})),
        ] {
            let denied = invoke("list_turns", args, meta)
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            assert_eq!(denied["result"]["isError"], true);
            assert!(denied["result"].get("structuredContent").is_none());
            assert!(!denied.to_string().contains(secret));
        }
        for metadata in [json!({"turn_id":"only"}), json!(r#"{"turn_id":"only"}"#)] {
            let result = invoke(
                "list_turns",
                json!({"cursor":null,"limit":null,"handoff_handle":null}),
                json!({"threadId":THREAD,TURN_METADATA_HEADER:metadata}),
            )
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
            assert_eq!(result["result"]["structuredContent"]["total_turns"], 1);
        }
        let meta = json!({"threadId":THREAD,TURN_METADATA_HEADER:serde_json::to_string(&json!({"thread_id":THREAD})).unwrap()});
        let held = READERS.acquire_many(2).await.unwrap();
        let (response, ()) = tokio::join!(invoke("list_turns", json!({}), meta.clone()), async {
            tokio::time::sleep(Duration::from_millis(40)).await;
            drop(held);
        });
        let turns = response.unwrap().json::<Value>().await.unwrap();
        let body = &turns["result"]["structuredContent"];
        assert_eq!(body["total_turns"], 1);
        let read = invoke(
            "read_turn",
            json!({"turn_id":body["turns"][0]["turn_id"]}),
            meta,
        )
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
        assert_eq!(read["result"]["structuredContent"]["chunk"], secret);
        assert_eq!(
            serde_json::from_str::<Value>(read["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap(),
            read["result"]["structuredContent"]
        );
        assert_eq!(
            client
                .delete(&url)
                .bearer_auth(token)
                .header("mcp-session-id", &session)
                .send()
                .await
                .unwrap()
                .status(),
            405
        );
        config.portable_handoff_v2 = false;
        router.update_config(&config);
        assert_eq!(rpc("tools/list", json!({})).await.unwrap().status(), 404);
        router.stop().await.unwrap();
    }

    #[test]
    fn history_mcp_sibling_forks_cannot_exchange_message_ids_or_handles() {
        let home = tempfile::tempdir().unwrap();
        let parent = "33333333-3333-4333-8333-333333333333";
        let mut children = Vec::new();
        for (thread, private) in [(THREAD, "first-fork-only"), (SIBLING, "second-fork-only")] {
            let path = write(home.path(), thread, &[]);
            let mut file = fs::File::create(path).unwrap();
            for row in [
                json!({"type":"session_meta","payload":{"id":thread,"forked_from_id":parent}}),
                json!({"type":"session_meta","payload":{"id":parent}}),
                message("user", json!("inherited")),
                json!({"type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":thread}}),
                message("user", json!(private)),
            ] {
                writeln!(file, "{row}").unwrap();
            }
            let listed = call(home.path(), thread, "list_turns", json!({})).unwrap();
            assert_eq!(listed["total_turns"], 2);
            assert_eq!(listed["turns"][1]["summary_preview"], private);
            children.push(listed["turns"][1]["turn_id"].clone());
        }
        assert!(
            call(
                home.path(),
                THREAD,
                "read_turn",
                json!({"turn_id":children[1]})
            )
            .is_err()
        );
        assert!(
            call(
                home.path(),
                SIBLING,
                "read_turn",
                json!({"turn_id":children[0]})
            )
            .is_err()
        );
        assert!(
            call(
                home.path(),
                SIBLING,
                "list_turns",
                json!({"handoff_handle":handle_for(THREAD,0)})
            )
            .is_err()
        );
    }

    #[test]
    fn history_mcp_rejects_changed_or_oversized_rollouts_without_returning_a_page() {
        use std::io::{Seek, SeekFrom};
        let home = tempfile::tempdir().unwrap();
        let path = write(
            home.path(),
            THREAD,
            &[message("user", json!("later rolled back"))],
        );
        let result = rollout_recovery::visit_history_messages(
            home.path(),
            THREAD,
            &HistoryBoundary::default(),
            &|| false,
            |_, _, _, _| {
                let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
                writeln!(writer,"{}",json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}})).unwrap();
            },
        );
        assert!(result.is_err());
        assert_eq!(
            call(home.path(), THREAD, "list_turns", json!({})).unwrap()["total_turns"],
            0
        );
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(34 * 1024 * 1024).unwrap();
        file.seek(SeekFrom::End(-1)).unwrap();
        file.write_all(b"\n").unwrap();
        assert!(call(home.path(), THREAD, "list_turns", json!({})).is_err());
        file.set_len(256 * 1024 * 1024 + 1).unwrap();
        assert!(call(home.path(), THREAD, "list_turns", json!({})).is_err());
    }

    #[test]
    fn history_mcp_reads_native_rollouts_without_sidecars_or_duplicate_copies() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let path = write(home, THREAD, &[message("user", json!("dormant catalog"))]);
        let db = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL; CREATE TABLE threads (id TEXT, rollout_path TEXT);",
        )
        .unwrap();
        drop(db);
        let entries = || {
            let mut names = fs::read_dir(home)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect::<Vec<_>>();
            names.sort();
            names
        };
        let before = entries();
        let original = fs::read(&path).unwrap();
        assert_eq!(
            call(home, THREAD, "list_turns", json!({})).unwrap()["total_turns"],
            1
        );
        assert_eq!(entries(), before);
        assert_eq!(fs::read(&path).unwrap(), original);
        let archive = home.join("archived_sessions");
        fs::create_dir(&archive).unwrap();
        fs::copy(&path, archive.join(path.file_name().unwrap())).unwrap();
        assert!(call(home, THREAD, "list_turns", json!({})).is_err());
    }

    #[test]
    fn history_mcp_rejects_symlink_to_another_rollout_root() {
        let home = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        write(
            outside.path(),
            THREAD,
            &[message("user", json!("out of bounds"))],
        );
        let source = outside.path().join("sessions");
        let link = home.path().join("sessions");
        #[cfg(unix)]
        std::os::unix::fs::symlink(source, link).unwrap();
        #[cfg(windows)]
        {
            // Directory junctions need no developer-mode symlink privilege.
            let status = std::process::Command::new("cmd")
                .args(["/d", "/c", "mklink", "/j"])
                .arg(&link)
                .arg(&source)
                .stdout(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
        }
        assert!(call(home.path(), THREAD, "list_turns", json!({})).is_err());
    }

    #[test]
    fn history_mcp_rejects_foreign_ownership_and_rollout_path_escape() {
        let home = tempfile::tempdir().unwrap();
        let escaped = tempfile::tempdir().unwrap();
        write(
            home.path(),
            THREAD,
            &[
                message("user", json!("must never leave")),
                json!({"type":"session_meta","payload":{"id":SIBLING}}),
            ],
        );
        assert!(call(home.path(), THREAD, "list_turns", json!({})).is_err());
        let outside = write(
            escaped.path(),
            THREAD,
            &[message("user", json!("outside private"))],
        );
        let db = rusqlite::Connection::open(home.path().join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT, rollout_path TEXT)")
            .unwrap();
        db.execute(
            "INSERT INTO threads VALUES (?1,?2)",
            [THREAD, outside.to_str().unwrap()],
        )
        .unwrap();
        assert!(call(home.path(), THREAD, "list_turns", json!({})).is_err());
    }
}
