use std::fmt::Write as _;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::hmac;

use super::portable_history::{contains_encrypted, validate_additional_tools};
use super::rollout_recovery::HistoryBoundary;
pub(super) use super::rollout_recovery::is_handoff_user_turn;
use super::*;

pub(super) const MIN_BODY_TOKENS: usize = 1_024;
const MAX_HOST_BYTES: usize = 512 * 1024;
pub(super) const TITLE: &str = "Codey portable handoff v2\nThrough turn t";
const PRIOR_CONTEXT: &str = "Prior compaction context: ";
const LIST: &str = "mcp__codey_history__list_turns";
const READ: &str = "mcp__codey_history__read_turn";

#[derive(Clone, Debug)]
pub(super) struct HandoffTarget {
    provider: String,
    config: [u8; 32],
    model: String,
}

impl HandoffTarget {
    pub(super) fn new(route: &RouteTarget, model: &str) -> Self {
        Self {
            provider: route.provider_id.clone(),
            config: route.context_config,
            model: model.to_owned(),
        }
    }

    pub(super) fn matches(&self, target: &RouteSelection) -> bool {
        self.provider == target.provider_id
            && self.config == target.route.context_config
            && model_id::equal(&self.model, &target.upstream_model)
    }
}

#[derive(Clone, Debug, Default)]
pub(super) struct HistoryObservation {
    pub(super) text_bytes: u64,
    pub(super) unsupported: bool,
    pub(super) rejected_target: Option<HandoffTarget>,
    // 与绑定一同更新、淘汰，每个线程只记一份已拒绝的明文历史。
    pub(super) plain_rejection: Option<(HandoffTarget, PlainHandoffInputs)>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct PlainHandoffInputs {
    pub(super) history_end: u64,
    pub(super) budget: u64,
    pub(super) threshold: u64,
    pub(super) target_window: Option<u64>,
}

#[derive(Clone)]
pub(super) struct RolloutHint {
    pub(super) source: Option<String>,
    pub(super) text_bytes: u64,
    pub(super) selectable: bool,
    pub(super) opaque: bool,
}

#[derive(Default)]
struct RolloutMetadata {
    hint: std::sync::OnceLock<Option<RolloutHint>>,
    native_source: std::sync::OnceLock<Option<String>>,
}

// Sidecar entries expire with P3-1's bounded, identity-checked index. Neither
// a routing estimate nor a live byte length can authorize a recall handle.
type CachedHint = (
    std::sync::Weak<rollout_recovery::RolloutIndex>,
    Arc<RolloutMetadata>,
);

pub(super) struct HandoffRollouts {
    index: Arc<Mutex<rollout_recovery::RolloutIndexCache>>,
    hints: Mutex<Vec<CachedHint>>,
}

#[derive(Default)]
pub(super) struct RolloutProbe {
    pub(super) boundary: HistoryBoundary,
    pub(super) history_end: u64,
    pub(super) hint: Option<RolloutHint>,
    metadata: Option<Arc<RolloutMetadata>>,
}

impl RolloutProbe {
    pub(super) fn native_source(&self, home: &Path, thread: &str) -> Result<Option<String>> {
        if self.hint.as_ref().is_some_and(|h| !h.opaque) {
            return Ok(None);
        }
        let Some(cache) = &self.metadata else {
            return crate::session_model::native_compaction_source(home, thread);
        };
        if let Some(cached) = cache.native_source.get() {
            return Ok(cached.clone());
        }
        let source = crate::session_model::native_compaction_source(home, thread)?;
        Ok(cache.native_source.get_or_init(|| source).clone())
    }
}

impl HandoffRollouts {
    pub(super) fn new(index: Arc<Mutex<rollout_recovery::RolloutIndexCache>>) -> Self {
        Self {
            index,
            hints: Mutex::new(Vec::new()),
        }
    }

    pub(super) fn inspect(&self, home: &Path, thread: &str, need_hint: bool) -> RolloutProbe {
        let Ok(rollout) =
            rollout_recovery::open_indexed_rollout(home, &self.index, thread, 0, &|| false)
        else {
            return RolloutProbe::default();
        };
        let Ok(end) = rollout.complete_end() else {
            return RolloutProbe::default();
        };
        let key = Arc::downgrade(&rollout.index);
        let metadata = {
            let mut hints = self
                .hints
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            hints.retain(|(cached, _)| cached.strong_count() != 0);
            if let Some((_, found)) = hints.iter().find(|(cached, _)| cached.ptr_eq(&key)) {
                found.clone()
            } else {
                let entry = Arc::new(RolloutMetadata::default());
                hints.push((key, Arc::clone(&entry)));
                entry
            }
        };
        let hint = need_hint
            .then(|| {
                metadata
                    .hint
                    .get_or_init(|| rollout_hint(home, thread, end))
                    .clone()
            })
            .flatten();
        let Ok(boundary) = rollout.history_boundary() else {
            return RolloutProbe::default();
        };
        RolloutProbe {
            boundary,
            history_end: rollout.index.history_end,
            hint,
            metadata: Some(metadata),
        }
    }
}

fn rollout_hint(home: &Path, thread: &str, end: u64) -> Option<RolloutHint> {
    use crate::session_model::{
        BoundedRolloutReader, COMPACTION_ROLLOUT_LINE_BYTES, RolloutIdentity, resolve_rollout_path,
    };
    use std::io::{BufReader, Read};
    let path = resolve_rollout_path(home, thread).ok()??;
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BoundedRolloutReader::with_line_limit(
        BufReader::new(file.take(end)),
        COMPACTION_ROLLOUT_LINE_BYTES,
    );
    let mut identity = RolloutIdentity::default();
    let mut hint = RolloutHint {
        source: None,
        text_bytes: 0,
        selectable: true,
        opaque: false,
    };
    let mut turn_model = None;
    let mut item_count = 0;
    while let Some(line) = reader.next_checked_line().ok()? {
        let record: Value = serde_json::from_str(line).ok()?;
        identity.observe(&record, thread).ok()?;
        let payload = &record["payload"];
        match record["type"].as_str()? {
            "turn_context" => turn_model = payload["model"].as_str().map(str::to_owned),
            "response_item" => {
                item_count += 1;
                hint.opaque |= portable_history::is_opaque_compaction(payload);
                hint.selectable &= item_count <= portable_history::PORTABLE_HISTORY_ITEMS
                    && selectable_item(payload);
                hint.text_bytes += history_text_bytes(payload);
                if turn_model.is_some() && is_handoff_user_turn(payload) {
                    hint.source.clone_from(&turn_model);
                }
            }
            "compacted" => {
                let items = payload["replacement_history"].as_array()?;
                item_count = items.len();
                hint.opaque = items.iter().any(portable_history::is_opaque_compaction);
                hint.text_bytes = items.iter().map(history_text_bytes).sum();
                hint.selectable = selectable_history(items, false);
            }
            "event_msg"
                if matches!(
                    payload["type"].as_str(),
                    Some("thread_rolled_back" | "thread_rollback")
                ) =>
            {
                return None;
            }
            _ => {}
        }
    }
    identity.require_owner().ok()?;
    Some(hint)
}

// Trigger estimates use the gateway benchmark's four UTF-8 bytes per token.
// Capacity checks below use the stricter byte upper bound across model families.
pub(super) fn history_text_bytes(value: &Value) -> u64 {
    match value {
        Value::String(s) => s.len() as u64,
        Value::Array(items) => items.iter().map(history_text_bytes).sum(),
        Value::Object(map) => map
            .iter()
            .filter(|(key, _)| counts_history_field(key))
            .map(|(_, v)| history_text_bytes(v))
            .sum(),
        _ => 0,
    }
}

pub(super) fn counts_history_field(key: &str) -> bool {
    !matches!(
        key,
        "id" | "role" | "type" | "status" | "call_id" | "encrypted_content"
    )
}

fn previous_handoff_turn(text: &str, thread: &str, token: &str) -> Option<usize> {
    let ordinal = text.strip_prefix(TITLE)?.lines().next()?.parse().ok()?;
    if text.len() > 65_536 {
        return None;
    }
    let (body, suffix) = text.rsplit_once("\nturn_checkpoint=")?;
    let tag = URL_SAFE_NO_PAD.decode(suffix.lines().next()?).ok()?;
    hmac::verify(&checkpoint_key(thread, token), body.as_bytes(), &tag).ok()?;
    Some(ordinal)
}

// Unlike a recall handle this authenticates the local summary itself, including
// its ordinals. It also works on host-bound threads with no readable rollout.
fn checkpoint_key(thread: &str, token: &str) -> hmac::Key {
    let mut ctx = hmac::Context::with_key(&history_mcp::handoff_key(token));
    ctx.update(b"codey-handoff-summary-v2\0");
    ctx.update(thread.as_bytes());
    hmac::Key::new(hmac::HMAC_SHA256, ctx.sign().as_ref())
}

// Session declarations are retained once per role and kind. Native events stay in
// their original position inside a turn and do not consume a rollout turn number.
fn context_tag(text: &str, tags: &[&'static str]) -> Option<&'static str> {
    let (tag, body) = text.trim().strip_prefix('<')?.split_once('>')?;
    let name = tags
        .iter()
        .copied()
        .find(|name| tag.eq_ignore_ascii_case(name))?;
    let (content, closing) = body.rsplit_once("</")?;
    let nested_close = content.split("</").skip(1).any(|s| {
        s.split_once('>')
            .is_some_and(|(tag, _)| tag.eq_ignore_ascii_case(name))
    });
    (closing.strip_suffix('>')?.eq_ignore_ascii_case(name) && !nested_close).then_some(name)
}

fn session_text_kind(text: &str) -> Option<&'static str> {
    let text = text.trim();
    let heading_prefix = "# AGENTS.md instructions";
    if text
        .get(..heading_prefix.len())
        .is_some_and(|s| s.eq_ignore_ascii_case(heading_prefix))
        && let Some((heading, body)) = text.split_once('\n')
        && (heading.trim_end().eq_ignore_ascii_case(heading_prefix)
            || heading[heading_prefix.len()..]
                .get(..5)
                .is_some_and(|s| s.eq_ignore_ascii_case(" for ")))
        && context_tag(body, &["INSTRUCTIONS"]).is_some()
    {
        return Some("INSTRUCTIONS");
    }
    context_tag(
        text,
        &[
            "environment_context",
            "INSTRUCTIONS",
            "user_instructions",
            "skills_instructions",
            "plugins_instructions",
            "apps_instructions",
            "environments_instructions",
            "permissions instructions",
            "collaboration_mode",
            "recommended_plugins",
        ],
    )
}

fn event_text(text: &str) -> bool {
    let text = text.trim();
    context_tag(
        text,
        &[
            "user_shell_command",
            "subagent_notification",
            "agent_message_board_notification",
            "skill",
            "turn_aborted",
            "current_time_reminder",
            "model_switch",
            "goal_context",
        ],
    )
    .is_some()
        || ["<external_", "<codex_internal_context", "<hook_prompt"]
            .iter()
            .any(|tag| {
                text.get(..tag.len())
                    .is_some_and(|s| s.eq_ignore_ascii_case(tag))
            })
        || (text.starts_with('<') && text.contains("hook_run_id"))
        || text.starts_with(
            "Warning: The maximum number of unified exec processes you can keep open is",
        )
        || text.starts_with(
            "Warning: Your account was flagged for potentially high-risk cyber activity",
        )
        || (text.starts_with("Warning: apply_patch was requested via ")
            && text.ends_with("Use the apply_patch tool instead of exec_command."))
}

fn item_texts(item: &Value) -> impl Iterator<Item = &str> {
    let content = if item.is_string() {
        item
    } else {
        &item["content"]
    };
    content.as_str().into_iter().chain(
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["text"].as_str()),
    )
}

pub(crate) fn advance_handoff_turn(ordinal: usize, item: &Value) -> Option<usize> {
    ordinal.checked_add(usize::from(is_handoff_user_turn(item)))
}

fn host_kind<'a>(role: &'a str, text: &str) -> Option<&'a str> {
    if event_text(text) {
        return None;
    }
    session_text_kind(text).or_else(|| {
        matches!(role, "system" | "developer").then(|| {
            context_tag(
                text,
                &[
                    "managed_developer_instructions",
                    "multi_agent_role",
                    "multi_agent_mode",
                    "personality_spec",
                    "tools",
                ],
            )
            .unwrap_or(role)
        })
    })
}

fn host_message(item: &Value) -> bool {
    let Some(role @ ("user" | "system" | "developer")) = item["role"].as_str() else {
        return false;
    };
    let mut parts = item_texts(item).peekable();
    if item["content"]
        .as_array()
        .is_some_and(|p| p.iter().any(|v| !v["text"].is_string()))
    {
        return false;
    }
    parts.peek().is_some() && parts.all(|s| host_kind(role, s).is_some())
}

fn selectable_item(item: &Value) -> bool {
    if item
        .get("status")
        .is_some_and(|s| !s.is_null() && s != "completed")
    {
        return false;
    }
    match item.get("type").map_or(Some("message"), Value::as_str) {
        Some("message") => {
            matches!(
                item["role"].as_str(),
                Some("user" | "assistant" | "developer" | "system")
            ) && plain_text(&item["content"])
                && !(item["role"] == "assistant"
                    && item_texts(item).any(rollout_recovery::legacy_agent_instruction))
        }
        Some(kind @ ("function_call" | "custom_tool_call")) => {
            item["name"].as_str().is_some_and(|s| !s.trim().is_empty())
                && item[if kind == "function_call" {
                    "arguments"
                } else {
                    "input"
                }]
                .is_string()
        }
        Some("function_call_output" | "custom_tool_call_output") => plain_text(&item["output"]),
        Some("additional_tools") => validate_additional_tools(item).is_some(),
        Some("compaction") => item["encrypted_content"]
            .as_str()
            .is_some_and(|s| s.starts_with(CODEY_SUMMARY_PREFIX)),
        Some("reasoning" | "compaction_trigger") => true,
        _ => false,
    }
}

#[derive(Default)]
struct ToolCalls<'a> {
    seen: HashSet<&'a str>,
    pending: HashMap<&'a str, bool>,
}

impl<'a> ToolCalls<'a> {
    fn observe(&mut self, item: &'a Value) -> Option<()> {
        match item["type"].as_str() {
            Some(kind @ ("function_call" | "custom_tool_call")) => {
                let id = item["call_id"].as_str()?;
                if id.trim().is_empty() || !self.seen.insert(id) {
                    return None;
                }
                self.pending.insert(id, kind == "function_call");
            }
            Some(kind @ ("function_call_output" | "custom_tool_call_output"))
                if self.pending.remove(item["call_id"].as_str()?)
                    != Some(kind == "function_call_output") =>
            {
                return None;
            }
            _ => {}
        }
        Some(())
    }
}

pub(super) fn selectable_history(items: &[Value], incremental: bool) -> bool {
    let mut calls = ToolCalls::default();
    items.len() <= portable_history::PORTABLE_HISTORY_ITEMS
        && items
            .iter()
            .all(|item| selectable_item(item) && (incremental || calls.observe(item).is_some()))
        && calls.pending.is_empty()
}

pub(super) fn selectable_item_kind(kind: &str) -> bool {
    matches!(
        kind,
        "message"
            | "function_call"
            | "function_call_output"
            | "custom_tool_call"
            | "custom_tool_call_output"
            | "additional_tools"
            | "reasoning"
            | "compaction"
            | "compaction_trigger"
    )
}
pub(super) fn plain_text_part(kind: Option<&str>, text: bool, refusal: bool) -> bool {
    match kind {
        Some("input_text" | "text" | "output_text") => text,
        Some("refusal") => refusal,
        _ => false,
    }
}

fn plain_text(value: &Value) -> bool {
    value.is_string()
        || value.as_array().is_some_and(|parts| {
            parts.iter().all(|p| {
                plain_text_part(
                    p["type"].as_str(),
                    p["text"].is_string(),
                    p["refusal"].is_string(),
                )
            })
        })
}

// Keep native host messages outside the encoded user summary so their roles survive restore.
fn native_host(item: &Value) -> Value {
    let mut message = item.clone();
    message["type"] = "message".into();
    if message["content"].is_string() {
        let text = message["content"].take();
        message["content"] = json!([{"type":"input_text","text":text}]);
    }
    message
}

struct Turn {
    id: usize,
    start: usize,
    partial: bool,
    // A user message can arrive between parallel calls and their outputs.
    can_cut: bool,
}

#[derive(Default)]
struct Transcript<'a> {
    items: Vec<Cow<'a, Value>>,
    turns: Vec<Turn>,
    host: Vec<&'a Value>,
    prior_context: Vec<Cow<'a, Value>>,
    prior_rows: Vec<(usize, String)>,
    prior_through: Option<usize>,
}

impl<'a> Transcript<'a> {
    fn read(body: &'a Value, thread: &str, token: &str) -> Option<Self> {
        for key in ["previous_response_id", "conversation", "prompt"] {
            if body
                .get(key)
                .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
            {
                return None;
            }
        }
        validate_cross_route_context(body).ok()?;
        let mut transcript = Self::default();
        let input = body.get("input")?;
        if let Some(text) = input.as_str() {
            if let Some(previous) = previous_handoff_turn(text, thread, token) {
                transcript.restore_prior(text, previous)?;
                return Some(transcript);
            }
            if !is_handoff_user_turn(input) {
                return None;
            }
            transcript.turns.push(Turn {
                id: 1,
                start: 0,
                partial: false,
                can_cut: true,
            });
            transcript.items.push(Cow::Borrowed(input));
            return Some(transcript);
        }
        let (history, _) = portable_history::request_history(body)?;
        let mut calls = ToolCalls::default();
        let mut last_turn = 0usize;
        for item in history {
            if !selectable_item(item) {
                return None;
            }
            calls.observe(item)?;
            let kind = item.get("type").map_or(Some("message"), Value::as_str)?;
            let clean = match kind {
                "additional_tools" => {
                    transcript.host.push(item);
                    continue;
                }
                "message"
                | "function_call"
                | "custom_tool_call"
                | "function_call_output"
                | "custom_tool_call_output" => Cow::Borrowed(item),
                "reasoning" => {
                    let mut clean = Value::Object(
                        item.as_object()?
                            .iter()
                            .filter(|(k, _)| k.as_str() != "encrypted_content")
                            .map(|(k, v)| (k.clone(), v.clone()))
                            .collect(),
                    );
                    if matches!(port_reasoning_item(&mut clean), HistoryItemRewrite::Drop) {
                        continue;
                    }
                    Cow::Owned(clean)
                }
                "compaction" => Cow::Owned(codey_summary_message(item).ok()??),
                _ => return None,
            };
            if contains_encrypted(&clean) {
                return None;
            }
            if kind == "message" && host_message(&clean) {
                transcript.host.push(item);
                continue;
            }
            if clean["role"] == "user" {
                let text = clean["content"]
                    .as_str()
                    .or_else(|| clean.pointer("/content/0/text").and_then(Value::as_str));
                if let Some(previous) = text.and_then(|s| previous_handoff_turn(s, thread, token)) {
                    // A previously installed V2 summary represents all turns through this ordinal.
                    if !transcript.turns.is_empty() {
                        return None;
                    }
                    transcript.restore_prior(text?, previous)?;
                    last_turn = previous;
                    continue;
                } else if text.is_some_and(|s| s.starts_with(TITLE)) {
                    // Only an authenticated V2 package can supply turn ordinals.
                    return None;
                }
                if kind == "compaction" {
                    // The decoded user role is for provider compatibility. The rollout has no turn here.
                    if transcript.turns.is_empty() {
                        transcript.prior_context.append(&mut transcript.items);
                    }
                    transcript.prior_context.push(clean);
                    continue;
                }
                let next = advance_handoff_turn(last_turn, &clean)?;
                if next != last_turn {
                    transcript.turns.push(Turn {
                        id: next,
                        start: if transcript.turns.is_empty() {
                            0
                        } else {
                            transcript.items.len()
                        },
                        partial: false,
                        can_cut: calls.pending.is_empty(),
                    });
                    last_turn = next;
                }
            }
            transcript.items.push(clean);
        }
        if transcript.turns.is_empty() && !transcript.prior_context.is_empty() {
            transcript.prior_context.append(&mut transcript.items);
        }
        (calls.pending.is_empty()
            && !(transcript.turns.is_empty() && transcript.prior_context.is_empty()))
        .then_some(transcript)
    }

    fn restore_prior(&mut self, text: &str, last: usize) -> Option<()> {
        if text.len() > 65_536 || !self.items.is_empty() || !self.prior_context.is_empty() {
            return None;
        }
        let (body, _) = text.split_once("\nRecall original turns:")?;
        let mut section = "";
        let mut previous = 0;
        let mut pending = HashSet::new();
        let mut ids = HashSet::new();
        for line in body.lines().skip(3) {
            if matches!(
                line,
                "Recent complete turns:" | "Latest user task (partial turn):"
            ) {
                if section.is_empty() {
                    previous = 0;
                }
                section = line;
            } else if let Some(json) = line
                .strip_prefix(PRIOR_CONTEXT)
                .filter(|_| section.is_empty())
            {
                let item = serde_json::from_str(json).ok()?;
                if contains_encrypted(&item) {
                    return None;
                }
                self.prior_context.push(Cow::Owned(item));
            } else if section.is_empty() {
                let (id, _) = line.strip_prefix('t')?.split_once(" user: ")?;
                let id = id.parse::<usize>().ok()?;
                if id <= previous || id > last || !ids.insert(id) {
                    return None;
                }
                self.prior_rows.push((id, line.to_owned() + "\n"));
                previous = id;
            } else if let Some(number) = line.strip_prefix('t') {
                let id = number.parse::<usize>().ok()?;
                if id <= previous || id > last || !ids.insert(id) {
                    return None;
                }
                self.turns.push(Turn {
                    id,
                    start: self.items.len(),
                    can_cut: pending.is_empty(),
                    partial: section.starts_with("Latest user task"),
                });
                previous = id;
            } else {
                self.turns.last()?;
                let item: Value = serde_json::from_str(line).ok()?;
                if contains_encrypted(&item) {
                    return None;
                }
                let paired = match item["type"].as_str() {
                    Some("function_call" | "custom_tool_call") => {
                        pending.insert(item["call_id"].as_str()?.to_owned())
                    }
                    Some("function_call_output" | "custom_tool_call_output") => {
                        pending.remove(item["call_id"].as_str()?)
                    }
                    _ => true,
                };
                if !paired {
                    return None;
                }
                self.items.push(Cow::Owned(item));
            }
        }
        let covers_last = if previous == 0 {
            !self.prior_context.is_empty()
        } else {
            previous == last
        };
        if !pending.is_empty() || !covers_last {
            return None;
        }
        self.prior_through = Some(last);
        Some(())
    }

    fn latest_task(&self, pos: usize, room: usize) -> Option<String> {
        let turn = &self.turns[pos];
        let items = &self.items[turn.start..self.end(pos)];
        let user = items.iter().position(|item| is_handoff_user_turn(item))?;
        let item = &items[user];
        let heading = format!("Latest user task (partial turn):\nt{}\n", turn.id);
        let max = room.checked_sub(heading.len() + 1)?;
        // 已截断的任务仍可能在新线路上继续执行。先为后续进展留位，再按剩余空间截取任务。
        let progress = if turn.partial {
            let task_room = bounded_json_bytes(item.as_ref(), 160).unwrap_or(160);
            Self::partial_progress(&items[user + 1..], max.saturating_sub(task_room))
        } else {
            String::new()
        };
        let max = max - progress.len();
        if !item.is_string()
            && history_text_bytes(item) <= max as u64
            && bounded_json_bytes(item.as_ref(), max).is_ok()
        {
            return Some(format!("{heading}{}\n{progress}", item.as_ref()));
        }
        let truncated = " [truncated; see recall instructions below]";
        let mut left =
            max.checked_sub(r#"{"role":"user","content":""}"#.len() + truncated.len())?;
        let mut excerpt = String::new();
        let mut cut = false;
        'parts: for (i, part) in item_texts(item).enumerate() {
            for c in (i != 0).then_some('\n').into_iter().chain(part.chars()) {
                // Cost of this character in a compact JSON string.
                let size = match c {
                    '"' | '\\' | '\n' | '\r' | '\t' | '\x08' | '\x0c' => 2,
                    c if c <= '\x1f' => 6,
                    c => c.len_utf8(),
                };
                if size > left {
                    cut = true;
                    break 'parts;
                }
                excerpt.push(c);
                left -= size;
            }
        }
        if cut {
            excerpt.push_str(truncated);
        }
        Some(format!(
            "{heading}{}\n{progress}",
            json!({"role":"user","content":excerpt})
        ))
    }

    fn partial_progress(items: &[Cow<'_, Value>], mut room: usize) -> String {
        let mut start = items.len();
        let mut outputs = 0usize;
        for (i, item) in items.iter().enumerate().rev() {
            let Ok(bytes) = bounded_json_bytes(item.as_ref(), room.saturating_sub(1)) else {
                break;
            };
            room -= bytes + 1;
            match item["type"].as_str() {
                Some("function_call_output" | "custom_tool_call_output") => outputs += 1,
                Some("function_call" | "custom_tool_call") => {
                    let Some(rest) = outputs.checked_sub(1) else {
                        break;
                    };
                    outputs = rest;
                }
                _ => {}
            }
            // Transcript::read 已验证配对，只能在没有悬空工具结果的边界截取后缀。
            if outputs == 0 {
                start = i;
            }
        }
        let mut progress = String::new();
        for item in &items[start..] {
            writeln!(progress, "{}", item.as_ref()).expect("write to String");
        }
        progress
    }

    fn retained_host(&self) -> Result<(Vec<Value>, usize), Rejection> {
        // Codex accumulates tools across declarations, including repeated namespaces.
        // Replay the last identical declaration. The host item ID is regenerated below.
        let declaration_key = |item: &'a Value| (&item["role"], &item["tools"], item.get("status"));
        let mut declarations = HashMap::new();
        let mut latest = HashMap::new();
        for (i, item) in self.host.iter().enumerate() {
            if item["type"] == "additional_tools" {
                declarations.insert(declaration_key(item), i);
                continue;
            }
            let role = item["role"].as_str().unwrap();
            for (part, text) in item_texts(item).enumerate() {
                latest.insert((role, host_kind(role, text).unwrap()), (i, part));
            }
        }
        let mut output = Vec::new();
        let mut bytes = 0usize;
        for (i, item) in self.host.iter().enumerate() {
            let role = item["role"].as_str().unwrap();
            let keep = |part: usize, text: &str| {
                let kind = host_kind(role, text).unwrap();
                let (message, last_part) = latest[&(role, kind)];
                message == i && (kind == role || last_part == part)
            };
            let remaining = MAX_HOST_BYTES.saturating_sub(bytes);
            // Count before cloning so an old, superseded multi-megabyte part is never copied.
            let mut value = if item["type"] == "additional_tools" {
                if declarations[&declaration_key(item)] != i {
                    continue;
                }
                let tools = &item["tools"];
                bounded_json_bytes(tools, remaining)
                    .map_err(|_| Rejection::new("host_context_limit", MAX_HOST_BYTES as u64))?;
                let mut declaration = json!({"type":"additional_tools","role":role,"tools":tools});
                if let Some(status) = item.get("status") {
                    declaration["status"] = status.clone();
                }
                declaration
            } else if !item_texts(item).enumerate().any(|(p, s)| keep(p, s)) {
                continue;
            } else if let Some(parts) = item["content"].as_array() {
                let kept: Vec<_> = parts
                    .iter()
                    .enumerate()
                    .filter_map(|(i, p)| keep(i, p["text"].as_str().unwrap()).then_some(p))
                    .collect();
                let content_bytes = bounded_json_bytes(&kept, remaining)
                    .map_err(|_| Rejection::new("host_context_limit", MAX_HOST_BYTES as u64))?;
                let fields: BTreeMap<_, _> = item
                    .as_object()
                    .unwrap()
                    .iter()
                    .filter(|(key, _)| key.as_str() != "content")
                    .collect();
                bounded_json_bytes(&fields, remaining - content_bytes)
                    .map_err(|_| Rejection::new("host_context_limit", MAX_HOST_BYTES as u64))?;
                let mut message: serde_json::Map<_, _> = fields
                    .into_iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                message.insert("type".into(), "message".into());
                message.insert(
                    "content".into(),
                    Value::Array(kept.into_iter().cloned().collect()),
                );
                Value::Object(message)
            } else {
                bounded_json_bytes(*item, remaining)
                    .map_err(|_| Rejection::new("host_context_limit", MAX_HOST_BYTES as u64))?;
                native_host(item)
            };
            value["id"] = format!("item_codey_{}", output.len()).into();
            bytes += bounded_json_bytes(&value, remaining)
                .map_err(|_| Rejection::new("host_context_limit", MAX_HOST_BYTES as u64))?
                + 16;
            if bytes > MAX_HOST_BYTES {
                return Err(Rejection::new("host_context_limit", bytes as u64));
            }
            output.push(value);
        }
        Ok((output, bytes))
    }

    fn end(&self, turn: usize) -> usize {
        self.turns
            .get(turn + 1)
            .map_or(self.items.len(), |next| next.start)
    }

    fn full_turn(&self, pos: usize, max: usize) -> Option<String> {
        let turn = &self.turns[pos];
        if turn.partial {
            return None;
        }
        let mut bytes = format!("t{}\n", turn.id).into_bytes();
        for item in &self.items[turn.start..self.end(pos)] {
            let room = max.checked_sub(bytes.len() + 1)?;
            // Large tool output can be declined from its length without serializing its contents.
            if history_text_bytes(item) > room as u64 {
                return None;
            }
            if let Some(text) = item.as_str() {
                #[derive(serde::Serialize)]
                struct UserMessage<'a> {
                    role: &'static str,
                    content: &'a str,
                }
                let user = UserMessage {
                    role: "user",
                    content: text,
                };
                bounded_json_bytes(&user, room).ok()?;
                serde_json::to_writer(&mut bytes, &user).ok()?;
            } else {
                bounded_json_bytes(item.as_ref(), room).ok()?;
                serde_json::to_writer(&mut bytes, item.as_ref()).ok()?;
            }
            bytes.push(b'\n');
        }
        String::from_utf8(bytes).ok()
    }

    fn index_row(&self, pos: usize) -> String {
        let turn = &self.turns[pos];
        let items = &self.items[turn.start..self.end(pos)];
        let mut summary = String::new();
        let mut paths = Vec::new();
        for item in items {
            let mut observe = |text: &str| {
                if summary.is_empty() && is_handoff_user_turn(item) {
                    for word in text.split_whitespace() {
                        if !summary.is_empty() {
                            summary.push(' ');
                        }
                        let remaining = 96usize.saturating_sub(summary.len());
                        let end = word.floor_char_boundary(remaining.min(word.len()));
                        summary.push_str(&word[..end]);
                        if end < word.len() || summary.len() >= 95 {
                            break;
                        }
                    }
                }
                // Bound index work even for a single multi-megabyte tool transcript.
                let prefix = &text[..text.floor_char_boundary(text.len().min(2048))];
                if paths.len() == 3
                    || !(prefix.contains('/') || prefix.contains('\\') || prefix.contains('.'))
                {
                    return;
                }
                let delimiter = |c: char| {
                    c.is_whitespace()
                        || matches!(
                            c,
                            '"' | '\'' | '\x60' | ',' | '(' | ')' | '[' | ']' | '{' | '}' | '='
                        )
                };
                let complete = if prefix.len() == text.len() {
                    prefix
                } else {
                    &prefix[..prefix.rfind(delimiter).unwrap_or(0)]
                };
                for word in complete.split(delimiter) {
                    add_path(&mut paths, word.trim_end_matches(['.', ':', ';']), false);
                    if paths.len() == 3 {
                        break;
                    }
                }
            };
            if let Some(text) = item.as_str() {
                observe(text);
                continue;
            }
            if let Some(content) = item.get("content").or_else(|| item.get("output")) {
                if let Some(s) = content.as_str() {
                    observe(s);
                }
                if let Some(parts) = content.as_array() {
                    for p in parts {
                        if let Some(s) = p["text"].as_str() {
                            observe(s);
                        }
                    }
                }
            }
            if let Some(s) = item["input"].as_str() {
                observe(s);
            }
            if let Some(args) = item["arguments"].as_str().filter(|s| s.len() <= 8192)
                && let Ok(value) = serde_json::from_str::<Value>(args)
            {
                argument_paths(&mut paths, &value, false);
            }
        }
        let mut row = format!("t{} user: {}", turn.id, summary);
        if !paths.is_empty() {
            write!(row, " [{}]", paths.join(", ")).unwrap();
        }
        row.push('\n');
        row
    }
}

fn without_emphasis(word: &str) -> &str {
    ["**", "__", "*", "_"]
        .into_iter()
        .find_map(|s| word.strip_prefix(s)?.strip_suffix(s))
        .unwrap_or(word)
}

fn add_path(paths: &mut Vec<String>, path: &str, declared: bool) {
    let path = if declared {
        path
    } else {
        let word = without_emphasis(path);
        let without_line = word
            .rsplit_once(':')
            .filter(|(_, line)| !line.is_empty() && line.bytes().all(|b| b.is_ascii_digit()))
            .map_or(word, |(p, _)| p);
        without_emphasis(without_line)
    };
    if paths.len() >= 3
        || path.is_empty()
        || path.len() > 160
        || path.contains("://")
        || (!declared && path.eq_ignore_ascii_case("node.js"))
        || path.chars().any(char::is_control)
        || paths.iter().any(|p| p == path)
    {
        return;
    }
    let qualified = ["/", "./", "../", ".\\", "..\\", "\\\\"]
        .iter()
        .any(|p| path.starts_with(p))
        || path
            .as_bytes()
            .get(1..3)
            .is_some_and(|p| p == b":\\" || p == b":/");
    let filename = path.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty()
            && matches!(
                ext,
                "rs" | "js"
                    | "ts"
                    | "tsx"
                    | "jsx"
                    | "py"
                    | "go"
                    | "json"
                    | "toml"
                    | "md"
                    | "yaml"
                    | "yml"
                    | "txt"
                    | "sh"
                    | "ps1"
                    | "css"
                    | "html"
            )
    });
    if declared || (qualified && path.trim_matches(['/', '\\', '.']).len() > 1) || filename {
        paths.push(path.to_owned());
    }
}

fn argument_paths(paths: &mut Vec<String>, value: &Value, declared: bool) {
    match value {
        Value::String(s) => {
            if declared {
                add_path(paths, s, true);
            } else {
                for word in s.split_whitespace().take(64) {
                    add_path(paths, word.trim_matches(['"', '\'']), false);
                }
            }
        }
        Value::Object(map) => {
            for (key, v) in map {
                argument_paths(
                    paths,
                    v,
                    matches!(
                        key.as_str(),
                        "path" | "file" | "file_path" | "filename" | "workdir" | "paths"
                    ),
                );
            }
        }
        Value::Array(items) => {
            for v in items {
                argument_paths(paths, v, declared);
            }
        }
        _ => {}
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Rejection {
    pub(super) reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) minimum_window_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) minimum_budget_tokens: Option<u64>,
}

impl Rejection {
    pub(super) fn new(reason: &'static str, fixed: u64) -> Self {
        let minimum_budget_tokens =
            (reason == "insufficient_budget").then_some(MIN_BODY_TOKENS as u64);
        Self {
            reason,
            minimum_window_tokens: minimum_budget_tokens.map(|n| fixed.saturating_add(n)),
            minimum_budget_tokens,
        }
    }
    pub(super) fn with_reserve(mut self, reserve: u64) -> Self {
        self.minimum_window_tokens = self
            .minimum_window_tokens
            .map(|n| n.saturating_add(reserve));
        self
    }

    pub(super) fn message(self) -> String {
        let detail = match (
            self.reason,
            self.minimum_window_tokens,
            self.minimum_budget_tokens,
        ) {
            ("insufficient_budget", Some(window), Some(budget)) => {
                format!("最低窗口 {window} tokens，最低正文预算 {budget} tokens。")
            }
            ("host_context_limit", ..) => format!(
                "会话指令与工具声明超过 {} KiB 的本地交接上限。",
                MAX_HOST_BYTES / 1024
            ),
            ("history_changed", ..) => "准备后会话历史已变化。".into(),
            _ => "当前历史无法生成本地交接摘要。".into(),
        };
        format!(
            "本地交接未提交（{}）。{detail}可重新准备切换或使用原线程继续。",
            self.reason
        )
    }
}

pub(super) fn select(
    body: &Value,
    input_limit: u64,
    budget: u64,
    thread: &str,
    boundary: impl Into<HistoryBoundary>,
    token: &str,
    model: &str,
) -> Result<Value, Rejection> {
    let transcript =
        Transcript::read(body, thread, token).ok_or(Rejection::new("unsupported_history", 0))?;
    let (mut output, host_bytes) = transcript.retained_host()?;
    let envelope =
        json!({"type":"message","role":"user","content":[{"type":"input_text","text":""}]});
    let mut fixed = host_bytes as u64 + 16;
    for field in [Some(&envelope), body.get("instructions"), body.get("tools")]
        .into_iter()
        .flatten()
        .filter(|v| !v.is_null())
    {
        fixed = fixed.saturating_add(
            bounded_json_bytes(field, usize::MAX)
                .map_err(|_| Rejection::new("invalid_context_size", fixed))? as u64,
        );
    }
    let limit =
        usize::try_from(input_limit.saturating_sub(fixed).min(budget)).unwrap_or(usize::MAX);
    if limit < MIN_BODY_TOKENS {
        return Err(Rejection::new("insufficient_budget", fixed));
    }
    let text = transcript
        .package(limit, thread, boundary.into(), token)
        .ok_or(Rejection::new("unusable_history", fixed))?;
    let marker = format!(
        "{CODEY_SUMMARY_PREFIX}{}",
        URL_SAFE_NO_PAD.encode(text.as_bytes())
    );
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, &output)
        .map_err(|_| Rejection::new("invalid_host", fixed))?;
    digest.update(text.as_bytes());
    let id = URL_SAFE_NO_PAD.encode(&digest.finalize()[..16]);
    output.push(
        json!({"type":"compaction","id":format!("cmp_codey_{id}"),"encrypted_content":marker}),
    );
    let mut response = json!({"object":"response","id":format!("resp_codey_{id}"),"status":"completed","model":model});
    response["output"] = Value::Array(output);
    validate_compaction_result(&response, true)
        .map_err(|_| Rejection::new("invalid_compaction", fixed))?;
    Ok(response)
}

impl Transcript<'_> {
    fn package(
        mut self,
        limit: usize,
        thread: &str,
        boundary: HistoryBoundary,
        token: &str,
    ) -> Option<String> {
        let mut last = self
            .turns
            .last()
            .map_or(self.prior_through.unwrap_or(0), |t| t.id);
        let handle = if let Some(total) = boundary.user_turns
            && boundary.end > 0
            && (total == last || (self.prior_through.is_none() && total > last))
        {
            // A V1 or inline compaction can leave just the suffix of the original turns.
            // Authenticated V2 ordinals already include any omitted prefix.
            let delta = total - last;
            if delta > 0 {
                for turn in &mut self.turns {
                    turn.id += delta;
                }
                last = total;
            }
            history_mcp::sign_handoff_handle(thread, &boundary, token)
        } else {
            None
        };
        let mut text = format!("{TITLE}{last}\n");
        let lookup = if handle.is_some() {
            "Match the index label tN when listed, or use summary_preview"
        } else {
            "Match by summary_preview"
        };
        let handle = handle.map_or_else(String::new, |handle| format!("\nhandoff_handle={handle}"));
        let recall = format!(
            "\nRecall original turns: first call {LIST}(handoff_handle?, cursor?, limit?). {lookup}, then pass the turn_id returned by list_turns to {READ}(turn_id, handoff_handle?, cursor?, limit?). When no handle is supplied, use the current host thread."
        );
        let stats_room = 128 + 10 * last.to_string().len();
        let mut room = limit.checked_sub(
            text.len()
                + stats_room
                + "Recent complete turns:\n".len()
                + recall.len()
                + "\nturn_checkpoint=".len()
                + 43
                + handle.len(),
        )?;
        let mut prior = String::new();
        for item in &self.prior_context {
            room = room.checked_sub(PRIOR_CONTEXT.len() + 1)?;
            room -= bounded_json_bytes(item.as_ref(), room).ok()?;
            writeln!(prior, "{PRIOR_CONTEXT}{item}").ok()?;
        }
        let mut recent = Vec::new();
        let mut current = None;
        let mut skipped = 0..0;
        let mut shown = std::collections::BTreeSet::new();
        let mut first = self.turns.len();
        while first > 0 {
            let mut start = first - 1;
            while start > 0 && !self.turns[start].can_cut {
                start -= 1;
            }
            let mut group = String::new();
            let fits = (start..first).all(|pos| {
                if let Some(full) = self.full_turn(pos, room - group.len()) {
                    group.push_str(&full);
                    true
                } else {
                    false
                }
            });
            if fits {
                room -= group.len();
                shown.extend(self.turns[start..first].iter().map(|t| t.id));
                recent.push(group);
            } else if first == self.turns.len() {
                let task = self.latest_task(first - 1, room)?;
                room = room.checked_sub(task.len())?;
                current = Some(task);
                shown.insert(last);
                skipped = start..first - 1;
            } else {
                break;
            }
            first = start;
        }
        let mut rows = Vec::new();
        let candidates = skipped
            .rev()
            .chain((0..first).rev())
            .map(|pos| (self.turns[pos].id, self.index_row(pos)))
            .chain(self.prior_rows.iter().rev().cloned());
        for (id, row) in candidates {
            if row.len() > room {
                break;
            }
            room -= row.len();
            if shown.insert(id) {
                rows.push((id, row));
            }
        }
        rows.sort_unstable_by_key(|(id, _)| *id);
        let earlier = last - (shown.len() - rows.len());
        let missing = last - shown.len();
        write!(text, "Earlier turns: {earlier}; indexed: {}", rows.len()).ok()?;
        if missing > 0 {
            text.push_str("; omitted from index: ");
            let mut next = 1usize;
            let mut sep = "";
            for id in shown {
                if id > next {
                    write!(text, "{sep}t{next}..t{}", id - 1).ok()?;
                    sep = ", ";
                }
                next = id.saturating_add(1);
            }
            if next <= last {
                write!(text, "{sep}t{next}..t{last}").ok()?;
            }
            write!(text, " ({missing} turns)").ok()?;
        }
        text.push_str(".\n");
        text.push_str(&prior);
        for (_, row) in rows {
            text.push_str(&row);
        }
        if !recent.is_empty() {
            text.push_str("Recent complete turns:\n");
            for group in recent.iter().rev() {
                text.push_str(group);
            }
        }
        if let Some(current) = current {
            text.push_str(&current);
        }
        // Repeated handoffs can produce disjoint gaps. If their exact labels outgrow
        // the reserved statistics space, keep the current task with one exact range.
        let footer_len = recall.len() + "\nturn_checkpoint=".len() + 43 + handle.len();
        if text.len() + footer_len > limit {
            text = format!(
                "{TITLE}{last}\nEarlier turns: {}; indexed: 0",
                last.checked_sub(1)?
            );
            if last > 1 {
                write!(
                    text,
                    "; omitted from index: t1..t{} ({} turns)",
                    last - 1,
                    last - 1
                )
                .ok()?;
            }
            text.push_str(".\n");
            text.push_str(&prior);
            text.push_str(&self.latest_task(
                self.turns.len() - 1,
                limit.checked_sub(text.len() + footer_len)?,
            )?);
        }
        text.push_str(&recall);
        let tag = hmac::sign(&checkpoint_key(thread, token), text.as_bytes());
        write!(
            text,
            "\nturn_checkpoint={}{}",
            URL_SAFE_NO_PAD.encode(tag.as_ref()),
            handle
        )
        .ok()?;
        (text.len() <= limit).then_some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decoded(response: &Value) -> String {
        let item = response["output"].as_array().unwrap().last().unwrap();
        assert!(has_valid_codey_summary_marker(item).unwrap());
        codey_summary_message(item).unwrap().unwrap()["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn deterministic_150k_token_transcript_and_signed_handle() {
        let mut items = vec![
            json!({"role":"developer","content":"Preserve constraints."}),
            json!({"role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for demo\n<INSTRUCTIONS>use Rust</INSTRUCTIONS>"},{"type":"input_text","text":"<environment_context>test</environment_context>"}]}),
        ];
        for t in 1..=30 {
            items.push(
                json!({"role":"user","content":format!("Review src/turn{t}.rs\nthen verify.")}),
            );
            items.push(json!({"type":"function_call","call_id":format!("c{t}"),"name":"read","arguments":r#"{"path":"src/tools only.rs"}"#}));
            items.push(json!({"type":"function_call_output","call_id":format!("c{t}"),"output":"tool log ".repeat(2000)}));
        }
        let tail = [
            json!({"role":"user","content":"完成最后一轮检查。"}),
            json!({"type":"function_call","name":"read","call_id":"parallel-1","arguments":"{}"}),
            json!({"type":"custom_tool_call","name":"edit","call_id":"parallel-2","input":"src/final.rs"}),
            json!({"type":"custom_tool_call_output","call_id":"parallel-2","output":"done\n✓"}),
            json!({"type":"function_call_output","call_id":"parallel-1","output":[{"type":"input_text","text":"raw\nresult"}]}),
            json!({"role":"assistant","content":[{"type":"output_text","text":"checked"}]}),
        ];
        items.push(json!({"type":"reasoning","encrypted_content":"never-send-source-reasoning"}));
        items.extend(tail.clone());
        let mut body = json!({"instructions":"fixed instructions","tools":[{"type":"function","name":"read"}],"input":items});
        let size = body.to_string().len();
        let pad = 600_000usize.checked_sub(size).unwrap();
        if let Value::String(output) = &mut body["input"][4]["output"] {
            output.push_str(&"a".repeat(pad));
        }
        assert_eq!(body.to_string().len(), 600_000);
        let run = || {
            let start = Instant::now();
            let result = select(
                &body,
                128_000,
                16_384,
                "thread-42",
                HistoryBoundary {
                    end: 987,
                    user_turns: Some(31),
                    ..Default::default()
                },
                "fixture-token",
                "target",
            )
            .unwrap();
            (result, start.elapsed())
        };
        let (a, first) = run();
        let (b, second) = run();
        assert_eq!(
            serde_json::to_vec(&a).unwrap(),
            serde_json::to_vec(&b).unwrap()
        );
        let limit = Duration::from_millis(if cfg!(debug_assertions) { 500 } else { 50 });
        assert!(first < limit && second < limit, "{first:?} {second:?}");
        let text = decoded(&a);
        assert!(text.starts_with(&format!("{TITLE}31\n")));
        assert!(text.contains("t1 user: Review src/turn1.rs then verify."));
        assert!(text.contains("[src/turn1.rs, src/tools only.rs]"));
        assert!(!text.contains("never-send-source-reasoning"));
        assert!(text.contains(LIST) && text.contains(READ));
        assert!(text.contains("turn_id returned by list_turns"));
        assert_eq!(a["output"].as_array().unwrap().len(), 3);
        assert!(a["output"][0]["role"] == "developer" && a["output"][1]["role"] == "user");
        let recent = text
            .split_once("Recent complete turns:\n")
            .unwrap()
            .1
            .split_once("\nRecall original")
            .unwrap()
            .0;
        let lines = recent
            .strip_prefix("t31\n")
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(lines, tail);
        let parts = text
            .rsplit_once("handoff_handle=")
            .unwrap()
            .1
            .split('.')
            .collect::<Vec<_>>();
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[0], "v1");
        let payload = URL_SAFE_NO_PAD.decode(parts[1]).unwrap();
        assert_eq!(payload, br#"{"t":"thread-42","e":987,"n":31}"#);
        let key = hmac::Key::new(
            hmac::HMAC_SHA256,
            &Sha256::digest(b"codey-history-handoff-v1:fixture-token"),
        );
        let tag = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        hmac::verify(&key, &payload, &tag).unwrap();
        assert!(hmac::verify(&key, parts[1].as_bytes(), &tag).is_err());
        assert!(hmac::verify(&key, br#"{"t":"thread-43","e":987,"n":31}"#, &tag).is_err());
        let mut next =
            json!({"instructions":body["instructions"],"tools":body["tools"],"input":a["output"]});
        assert!(restore_codey_compaction_summaries(&mut next).unwrap());
        let tokens = next.to_string().len().div_ceil(4);
        assert!(tokens <= 150_000 * 35 / 100);
        if let Some(path) = std::env::var_os("CODEY_HANDOFF_BENCH_RESULT") {
            std::fs::write(path, json!({"input":150000, "restored":tokens, "selection_us":[first.as_micros() as u64,second.as_micros() as u64]}).to_string()).unwrap();
        }
    }

    #[test]
    fn hard_budget_counts_tools_instructions_host_and_refuses_an_unusable_window() {
        let body = json!({"instructions":"a".repeat(711),"tools":[{"name":"x","description":"d".repeat(513)}],
            "input":[{"role":"developer","content":"h".repeat(359)},{"role":"user","content":"work"}]});
        let transcript = Transcript::read(&body, "thread", "token").unwrap();
        let mut expected_host = native_host(transcript.host[0]);
        expected_host["id"] = "item_codey_0".into();
        let fixed = body["instructions"].to_string().len()
            + body["tools"].to_string().len()
            + expected_host.to_string().len()
            + json!({"type":"message","role":"user","content":[{"type":"input_text","text":""}]})
                .to_string()
                .len()
            + 32;
        let run = |input| select(&body, input, 8192, "thread", 0, "token", "m");
        assert_eq!(
            run((fixed + MIN_BODY_TOKENS - 1) as u64)
                .unwrap_err()
                .minimum_window_tokens,
            Some((fixed + MIN_BODY_TOKENS) as u64)
        );
        assert!(decoded(&run((fixed + MIN_BODY_TOKENS) as u64).unwrap()).len() <= MIN_BODY_TOKENS);
        assert!(run(350).is_err());
    }

    #[test]
    fn newest_task_survives_large_tool_output_or_oversized_utf8_user_message() {
        let package = |task: &str| {
            let body = json!({"input":[{"role":"user","content":"older complete"},{"role":"user","content":task},
                {"type":"function_call","name":"read","call_id":"omit-together","arguments":"{}"},
                {"type":"function_call_output","call_id":"omit-together","output":"x".repeat(10000)}]});
            decoded(&select(&body, 65536, 1500, "thread", 0, "key", "m").unwrap())
        };
        let text = package("Keep THIS exact task.");
        assert!(
            text.contains("Latest user task (partial turn):\nt2\n")
                && text.contains("Keep THIS exact task.")
        );
        assert!(text.contains("older complete") && !text.contains("omit-together"));
        assert!(!text.contains("\nhandoff_handle=") && text.contains(LIST) && text.contains(READ));
        let text = package(&"🦀逐字保留\t\n".repeat(900));
        assert!(text.contains("🦀逐字保留") && text.contains("[truncated;") && text.len() <= 1500);
    }

    #[test]
    fn only_latest_session_declarations_are_frontloaded_and_events_keep_their_turn() {
        let msg = |role: &str, content: &str| json!({"role":role,"content":content});
        let event = msg(
            "user",
            "<user_shell_command>keep in sequence</user_shell_command>",
        );
        let env = msg("user", "<environment_context>latest</environment_context>");
        let dev = msg("developer", "new base");
        let user = msg("user", "finish");
        for item in [&event, &env, &dev] {
            assert!(!is_handoff_user_turn(item));
        }
        assert_eq!(advance_handoff_turn(8, &event), Some(8));
        assert_eq!(advance_handoff_turn(8, &user), Some(9));
        let body = json!({"input":[msg("developer",&"superseded".repeat(16000)),msg("user","<environment_context>old</environment_context>"),
            msg("user","begin"),event,msg("assistant","after shell"),dev,env,user]});
        let response = select(&body, 8192, 4096, "t", 0, "key", "m").unwrap();
        let output = response["output"].as_array().unwrap();
        assert_eq!(output.len(), 3);
        assert_eq!(output[0]["content"][0]["text"], "new base");
        assert_eq!(output[1]["content"][0]["text"], env["content"]);
        let text = decoded(&response);
        assert!(text.starts_with(&format!("{TITLE}2\n")));
        assert!(text.find("begin").unwrap() < text.find("keep in sequence").unwrap());
        assert!(text.find("keep in sequence").unwrap() < text.find("after shell").unwrap());
        assert!(!text.contains("new base") && !text.contains("environment_context"));
        let too_large = json!({"input":[msg("developer",&"x".repeat(MAX_HOST_BYTES)), user]});
        assert_eq!(
            select(&too_large, 1_000_000, 4096, "t", 0, "key", "m")
                .unwrap_err()
                .reason,
            "host_context_limit"
        );
    }

    #[test]
    fn additional_tools_preserve_namespace_extensions_and_empty_declarations_in_order() {
        let namespace = |name: &str, description: &str| {
            json!({
                "type":"additional_tools","role":"developer","status":"completed","tools":[{
                    "type":"namespace","name":"workspace","tools":[{"type":"function","name":name,"description":description}]
                }]
            })
        };
        let open = namespace("open", "first");
        let mut search = namespace("search", "search the workspace");
        search["id"] = "i".repeat(MAX_HOST_BYTES).into(); // Replaced with a local ID on replay.
        let updated = namespace("open", "updated");
        let empty = json!({"type":"additional_tools","role":"developer","tools":[]});
        let dev = json!({"role":"developer","content":"Keep constraints"});
        let task = json!({"role":"user","content":"first real task"});
        let body = json!({"input":[open, task, search, dev, empty, updated, open]});
        let oversized = namespace("large", &"x".repeat(MAX_HOST_BYTES));
        let over_limit = json!({"input":[oversized, empty, task]});
        assert_eq!(
            select(&over_limit, 1_000_000, 8192, "t", 0, "key", "m")
                .unwrap_err()
                .reason,
            "host_context_limit"
        );
        let response = select(&body, 8192, 2048, "t", 0, "key", "m").unwrap();
        let output = response["output"].as_array().unwrap();
        let mut expected = vec![search, native_host(&dev), empty, updated, open];
        for (i, item) in expected.iter_mut().enumerate() {
            item["id"] = format!("item_codey_{i}").into();
        }
        assert_eq!(&output[..output.len() - 1], expected);
        let text = decoded(&response);
        assert!(text.contains("Through turn t1\n") && !text.contains("additional_tools"));
    }

    #[test]
    fn additional_tools_with_different_host_ids_replay_once() {
        let first = json!({"type":"additional_tools","id":"at_1","role":"developer","status":"completed",
            "tools":[{"type":"function","name":"list"}]});
        let mut second = first.clone();
        second["id"] = "at_2".into();
        let body = json!({"input":[first,second,{"role":"user","content":"begin"}]});
        let response = select(&body, 8192, 2048, "t", 0, "key", "m").unwrap();
        let output = response["output"].as_array().unwrap();
        assert_eq!(output.len(), 2);
        let mut expected = first;
        expected["id"] = "item_codey_0".into();
        assert_eq!(output[0], expected);
    }

    #[test]
    fn codex_0173_host_declarations_use_the_exact_fixed_budget_without_source_ciphertext() {
        let namespace = |name: &str| {
            json!({
                "type":"additional_tools","role":"developer","tools":[{
                    "type":"namespace","name":name,"description":"Fixture tools","tools":[{
                        "type":"function","name":"read","description":"d".repeat(20 * 1024),
                        "parameters":{"type":"object","properties":{}}
                    }]
                }]
            })
        };
        let message = |role: &str, text: String| {
            json!({
                "type":"message","role":role,"content":[{"type":"input_text","text":text}]
            })
        };
        let skills = format!(
            "<skills_instructions>{}</skills_instructions>",
            "s".repeat(16 * 1024)
        );
        let agents = format!(
            "# AGENTS.md instructions\n<INSTRUCTIONS>{}</INSTRUCTIONS>",
            "a".repeat(10 * 1024)
        );
        let host = [
            namespace("workspace"),
            namespace("search"),
            message("developer", skills),
            message("user", agents),
        ];
        let mut input = host.to_vec();
        input.push(json!({"type":"reasoning","encrypted_content":"source-private-reasoning"}));
        input.push(message("user", "finish the task".into()));
        let body = json!({"instructions":"preserve instructions","tools":[],"input":input});
        let mut expected = host;
        for (i, item) in expected.iter_mut().enumerate() {
            item["id"] = format!("item_codey_{i}").into();
        }
        let host_bytes = expected
            .iter()
            .map(|item| item.to_string().len())
            .sum::<usize>();
        assert!((64 * 1024..72 * 1024).contains(&host_bytes));
        let fixed = host_bytes
            + 16 * (1 + expected.len())
            + message("user", String::new()).to_string().len()
            + body["tools"].to_string().len()
            + body["instructions"].to_string().len();
        let minimum = (fixed + MIN_BODY_TOKENS) as u64;
        let run = |limit| select(&body, limit, 8192, "t", 0, "key", "m");
        let rejection = run(minimum - 1).unwrap_err();
        assert_eq!(rejection.reason, "insufficient_budget");
        assert_eq!(rejection.minimum_window_tokens, Some(minimum));
        let response = run(minimum).unwrap();
        assert_eq!(
            response["output"].as_array().unwrap()[..expected.len()],
            expected
        );
        let mut restored = json!({"input":response["output"]});
        assert!(restore_codey_compaction_summaries(&mut restored).unwrap());
        assert!(!contains_encrypted(&restored));
        let summary = decoded(&response);
        assert!(summary.starts_with(&format!("{TITLE}1\n")) && summary.contains("finish the task"));
        assert!(!summary.contains("source-private-reasoning"));
    }

    #[test]
    fn legacy_agent_instructions_in_assistant_text_fall_back_before_numbering_turns() {
        let directive = r#"  {"author":"a","recipient":"b","trigger_turn":null}"#;
        let task = json!({"role":"user","content":"task"});
        for content in [
            json!(directive),
            json!([{"type":"output_text","text":"intro"},{"type":"output_text","text":directive}]),
        ] {
            let body = json!({"input":[task,{"role":"assistant","content":content},task]});
            assert!(!selectable_history(input_items(&body), false));
            assert_eq!(
                select(&body, 8192, 2048, "t", 0, "key", "m")
                    .unwrap_err()
                    .reason,
                "unsupported_history"
            );
        }
        let ordinary = json!({"role":"assistant","content":r#"{"author":"a","recipient":"b"}"#});
        assert!(selectable_item(&ordinary));
    }

    #[test]
    fn legacy_compaction_context_survives_a_tight_budget_without_consuming_a_turn() {
        let legacy = "Earlier project decisions, including this exact ending.".repeat(3);
        let item = json!({"type":"compaction","encrypted_content":format!("{CODEY_SUMMARY_PREFIX}{}",URL_SAFE_NO_PAD.encode(&legacy))});
        let run =
            |input| select(&json!({"input":input}), 65_536, 1600, "t", 321, "key", "m").unwrap();
        let standalone = run(json!([item]));
        let initial = decoded(&standalone);
        assert!(initial.starts_with(&format!("{TITLE}0\n")) && initial.contains(&legacy));
        assert!(!initial.contains("\nt0\n") && !initial.contains("\nt1 user:"));
        assert_eq!(decoded(&run(standalone["output"].clone())), initial);
        let first = json!({"role":"user","content":"first real task"});
        let second = json!({"role":"user","content":"second real task"});
        for summary in [item, standalone["output"][0].clone()] {
            let text = decoded(&run(
                json!([summary, first, {"role":"assistant","content":"x".repeat(2500)}, second]),
            ));
            assert!(text.starts_with(&format!("{TITLE}2\n")));
            assert!(text.contains(&legacy));
            assert!(text.contains("\nt1 user: first real task\n") && text.contains("\nt2\n"));
            assert!(text.contains("second real task"));
        }
    }

    #[test]
    fn handoff_selection_count_mismatch_uses_previews_and_keeps_authenticated_ordinals() {
        let run = |input: Value, total| {
            select(
                &json!({"input":input}),
                32768,
                4096,
                "t",
                HistoryBoundary {
                    end: 100,
                    user_turns: Some(total),
                    ..Default::default()
                },
                "key",
                "m",
            )
            .unwrap()
        };
        let user = |s| json!({"role":"user","content":s});
        let c = user("C");
        let d = user("D");
        let first = run(json!([c]), 3);
        let mut next = first["output"].as_array().unwrap().clone();
        next.push(d.clone());
        for (summary, last) in [
            (run(json!([c, d]), 1), 2),
            (run(json!(next), 3), 4),
            (run(json!(next), 5), 4),
        ] {
            let text = decoded(&summary);
            assert!(text.starts_with(&format!("{TITLE}{last}\n")));
            assert!(!text.contains("\nhandoff_handle=") && !text.contains("Match the index label"));
            assert!(text.contains("summary_preview"));
        }

        // A V1-only request can represent an entirely omitted prefix before a new user turn.
        let v1 = json!({"type":"compaction","encrypted_content":format!("{CODEY_SUMMARY_PREFIX}{}",URL_SAFE_NO_PAD.encode("prior context"))});
        let prior = run(json!([v1]), 2);
        let text = decoded(&prior);
        assert!(
            text.starts_with(&format!("{TITLE}2\n")) && text.contains("omitted from index: t1..t2")
        );
        let next = run(json!([prior["output"][0], c]), 3);
        let text = decoded(&next);
        assert!(text.contains("\nt3\n") && text.contains("\nhandoff_handle="));
    }

    #[test]
    fn earlier_index_has_utf8_byte_cap_and_only_evidenced_paths() {
        let body = json!({"input":[{"role":"user","content":format!("{} Node.js **src/main.rs:42** \x60src/x.rs\x60","中".repeat(98))}]});
        let row = Transcript::read(&body, "t", "k").unwrap().index_row(0);
        let (preview, paths) = row.trim().split_once(" [").unwrap();
        assert!(preview.strip_prefix("t1 user: ").unwrap().len() <= 96);
        assert_eq!(paths, "src/main.rs, src/x.rs]");
    }

    #[test]
    fn second_handoff_merges_older_ranges_and_preserves_original_turn_numbers() {
        let user = |s: String| json!({"role":"user","content":s});
        let first_input = (1..=42)
            .map(|n| user(format!("task {n} {}", "q".repeat(240))))
            .collect::<Vec<_>>();
        let first = select(
            &json!({"input":first_input}),
            65536,
            1400,
            "same-thread",
            0,
            "key",
            "b",
        )
        .unwrap();
        assert!(decoded(&first).contains("omitted from index: t1..t"));
        for restore in [false, true] {
            let mut second = json!({"input":first["output"]});
            if restore {
                restore_codey_compaction_summaries(&mut second).unwrap();
            }
            second["input"]
                .as_array_mut()
                .unwrap()
                .push(user("new evidence on B".into()));
            let text =
                decoded(&select(&second, 65536, 1200, "same-thread", 897, "key", "c").unwrap());
            assert!(
                text.starts_with(&format!("{TITLE}43\n"))
                    && text.contains("omitted from index: t1..t")
            );
            assert!(text.contains("t43\n") && text.contains("new evidence on B"));
            assert_eq!(text.matches("Codey portable handoff v2").count(), 1);
            assert!(!text.contains("user: Codey portable handoff"));
        }
    }

    #[test]
    fn only_a_signed_turn_checkpoint_can_restore_v2_ordinals() {
        let original = select(
            &json!({"input":"first task"}),
            16_384,
            4096,
            "t",
            HistoryBoundary {
                end: 10,
                user_turns: Some(1),
                ..Default::default()
            },
            "key",
            "b",
        )
        .unwrap();
        let text = decoded(&original);
        assert_eq!(previous_handoff_turn(&text, "t", "key"), Some(1));
        let (body, footer) = text.rsplit_once("\nturn_checkpoint=").unwrap();
        let (_, handle) = footer.split_once("\nhandoff_handle=").unwrap();
        for invalid in [
            format!("{body}\nhandoff_handle={handle}"),
            text.replace("Through turn t1", "Through turn t7"),
        ] {
            let marker = format!("{CODEY_SUMMARY_PREFIX}{}", URL_SAFE_NO_PAD.encode(&invalid));
            for item in [
                json!({"role":"user","content":invalid}),
                json!({"type":"compaction","encrypted_content":marker}),
            ] {
                assert!(
                    Transcript::read(
                        &json!({"input":[item,{"role":"user","content":"next"}]}),
                        "t",
                        "key"
                    )
                    .is_none()
                );
            }
        }
    }

    #[test]
    fn next_handoff_keeps_progress_on_a_partial_turn_without_a_new_user_message() {
        let task = "Continue the existing task. ".repeat(1000);
        let first = select(&json!({"input":task}), 65_536, 1500, "t", 0, "key", "b").unwrap();
        assert!(decoded(&first).contains("[truncated;"));
        let progress = [
            json!({"role":"assistant","content":"I checked the logs on B."}),
            json!({"type":"function_call","name":"read","call_id":"on-b","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"on-b","output":"B found the missing file"}),
        ];
        let mut input = first["output"].as_array().unwrap().clone();
        input.extend_from_slice(&progress);
        let second = select(&json!({"input":input}), 65_536, 1500, "t", 0, "key", "c").unwrap();
        let text = decoded(&second);
        assert!(text.starts_with(&format!("{TITLE}1\n")));
        let partial = text
            .split_once("Latest user task (partial turn):\nt1\n")
            .unwrap()
            .1
            .split_once("\nRecall original turns:")
            .unwrap()
            .0;
        let items: Vec<Value> = partial
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert!(
            items[0]["content"]
                .as_str()
                .unwrap()
                .starts_with("Continue the existing task.")
        );
        assert_eq!(items[1..], progress);
        assert!(text.len() <= 1500);
    }

    #[test]
    fn cross_turn_parallel_tools_are_atomic_and_opaque_or_incomplete_input_fails_closed() {
        let user = json!({"role":"user","content":"open src/main.rs"});
        let call = json!({"type":"function_call","name":"f","call_id":"one","arguments":"{}"});
        let custom = json!({"type":"custom_tool_call","name":"g","call_id":"two","input":"x"});
        let output = json!({"type":"function_call_output","call_id":"one","output":"full"});
        let other = json!({"type":"custom_tool_call_output","call_id":"two","output":"y"});
        let run = |items| select(&json!({"input":items}), 32768, 1200, "t", 0, "key", "m");
        let large = json!({"role":"assistant","content":"z".repeat(3000)});
        let response = run(json!([
            user, call, custom, large, user, other, output, user
        ]))
        .unwrap();
        let text = decoded(&response);
        let recent = text.split_once("Recent complete turns:\n").unwrap().1;
        assert!(recent.starts_with("t3\n"));
        assert!(!recent.contains("call_id"));
        for input in [
            json!([user, call, custom, output]),
            json!([user, other]),
            json!([user, call, other]),
            json!([user,{"type":"compaction","encrypted_content":"source-opaque"}]),
            json!([user,{"type":"compaction","encrypted_content":"codey-summary-v1:bad!"}]),
            json!([{"role":"developer","content":"host","metadata":{"encrypted_content":"nested"}},user]),
        ] {
            assert!(run(input).is_err());
        }
        let compacted = run(json!([user])).unwrap();
        let prior = compacted["output"][0].clone();
        assert!(decoded(&run(json!([prior, user])).unwrap()).starts_with(&format!("{TITLE}2\n")));
    }

    #[test]
    fn complete_plain_history_preflight_shares_item_and_tool_pair_limits() {
        let user = json!({"role":"user","content":"start"});
        let call = json!({"type":"function_call","name":"f","call_id":"c","arguments":"{}"});
        let output = json!({"type":"function_call_output","call_id":"c","output":"done"});
        assert!(selectable_history(
            &[user.clone(), call.clone(), output.clone()],
            false
        ));
        assert!(selectable_history(std::slice::from_ref(&output), true));
        for items in [
            vec![
                user.clone(),
                call.clone(),
                output.clone(),
                call.clone(),
                output.clone(),
            ],
            vec![user.clone(), call],
            vec![user.clone(), output],
            vec![json!({"status":"in_progress","role":"user","content":"partial"})],
            vec![user; portable_history::PORTABLE_HISTORY_ITEMS + 1],
        ] {
            assert!(!selectable_history(&items, false));
            assert!(Transcript::read(&json!({"input":items}), "t", "key").is_none());
        }
    }
}
