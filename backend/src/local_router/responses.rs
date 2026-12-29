use super::*;

use crate::route_request_log::RequestInputState;
use serde::de::{DeserializeSeed, SeqAccess};

// Match complete method/path pairs. A new router command must never inherit browser access.
fn request_log_read_allowed(method: &str, path: &str) -> bool {
    method == "POST"
        && matches!(
            path,
            "/codey/api/load_codey_config"
                | "/codey/api/list_official_accounts"
                | "/codey/api/query_route_request_log_models"
                | "/codey/api/query_route_request_logs"
                | "/codey/api/query_route_request_log_stats"
        )
}

fn carries_log_token(name: &str, value: &str, token: &str) -> bool {
    let value = value.trim();
    let provided = if name.eq_ignore_ascii_case(ROUTER_AUTH_HEADER) {
        value
    } else if name.eq_ignore_ascii_case("authorization") {
        let Some(bearer) = value.strip_prefix("Bearer ") else {
            return false;
        };
        bearer
    } else {
        return false;
    };
    !token.is_empty() && constant_time_eq(provided.as_bytes(), token.as_bytes())
}

async fn run_rollout_recovery(
    body: Value,
    permit: Option<OwnedSemaphorePermit>,
    recover: impl FnOnce(&Value) -> rollout_recovery::RolloutRecoveryOutcome + Send + 'static,
) -> (
    Value,
    Option<OwnedSemaphorePermit>,
    rollout_recovery::RolloutRecoveryOutcome,
) {
    use rollout_recovery::{RecoveryUnavailableReason, RolloutRecoveryOutcome};
    // Either owner can outlive the request. The body and its reservation stay together,
    // including when Tokio drops a queued task before it ever starts.
    let original = Arc::new((body, permit));
    let worker = Arc::clone(&original);
    let outcome = tokio::task::spawn_blocking(move || {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| recover(&worker.0))).unwrap_or(
            RolloutRecoveryOutcome::Unavailable(RecoveryUnavailableReason::Panicked),
        )
    })
    .await
    .unwrap_or(RolloutRecoveryOutcome::Unavailable(
        RecoveryUnavailableReason::Cancelled,
    ));
    let (body, permit) = Arc::into_inner(original).expect("rollout worker has finished");
    (body, permit, outcome)
}

const INSPECT_NATIVE_HISTORY: &str = "inspect Responses history with Value";

/// Only routing fields are retained. The full parser validates the rest of the body
/// whenever the visitor encounters history that requires rewriting.
#[derive(Default)]
struct NativeChecks {
    switched: bool,
    history_text_bytes: u64,
    handoff_unsupported: bool,
    third_party: bool,
    official: bool,
    has_reasoning: bool,
    reasoning_ids: Vec<String>,
    reasoning_probe: Option<Value>,
}

impl NativeChecks {
    fn rejects_reasoning_id(&mut self, id: &str) -> bool {
        // The rejection set only exposes a body filter. Reuse one item and its ID buffer.
        let body = self
            .reasoning_probe
            .get_or_insert_with(|| json!({"input":{"type":"reasoning"}}));
        match &mut body["input"]["id"] {
            Value::String(previous) => id.clone_into(previous),
            slot => *slot = Value::String(id.to_owned()),
        }
        if strip_rejected_reasoning_items(body) {
            self.reasoning_probe = None;
            return true;
        }
        false
    }

    fn needs_dom(&mut self, resolved: &RouteSelection, route_changed: bool) -> bool {
        let route = &resolved.route;
        if route_changed
            || resolved.protocol != UpstreamProtocol::OpenAiResponses
            || route.uses_siwc()
            || route.needs_xai_compat(&resolved.upstream_model)
            || (route.official_account && self.official)
            || (!route.official_account && self.third_party)
            || (self.has_reasoning
                && route.should_replay_reasoning_text(
                    ProtocolBridge::NativeResponses,
                    ResponsesRequestKind::Create,
                    false,
                ))
        {
            return true;
        }
        // Consult the live rejection set after route resolution, at the same point as history repair.
        std::mem::take(&mut self.reasoning_ids)
            .iter()
            .any(|id| self.rejects_reasoning_id(id))
    }
}

#[derive(serde::Deserialize)]
struct BorrowedJsonKey<'a>(#[serde(borrow)] Cow<'a, str>);

#[derive(Default, PartialEq)]
enum ToolPairingItem {
    Assistant,
    Output,
    #[default]
    Other,
}

struct NativeField<'a> {
    text_bytes: u64,
    handoff_unsupported: bool,
    contains_encrypted: bool,
    valid_tool_shape: bool,
    valid_text_part: bool,
    legacy_agent_text: bool,
    state: RequestInputState,
    items: u64,
    text: Option<Cow<'a, str>>,
    plain_schema: bool,
    pairing: ToolPairingItem,
}

impl NativeField<'_> {
    fn new(state: RequestInputState) -> Self {
        Self {
            text_bytes: 0,
            handoff_unsupported: false,
            contains_encrypted: false,
            valid_tool_shape: false,
            valid_text_part: false,
            legacy_agent_text: false,
            state,
            items: u64::from(matches!(
                state,
                RequestInputState::String | RequestInputState::Object
            )),
            text: None,
            plain_schema: false,
            pairing: ToolPairingItem::Other,
        }
    }
}

#[derive(Default)]
struct NativeFieldVisitor<'a> {
    depth: u8,
    history_item: bool,
    message_content: bool,
    keep_text: bool,
    check_arguments: bool,
    switched: bool,
    checks: Option<&'a mut NativeChecks>,
}

impl<'de> DeserializeSeed<'de> for NativeFieldVisitor<'_> {
    type Value = NativeField<'de>;
    fn deserialize<D: Deserializer<'de>>(
        self,
        de: D,
    ) -> std::result::Result<Self::Value, D::Error> {
        // Deeply nested extension fields use the regular Value parser and its depth limit.
        if self.depth >= 24 {
            return Err(serde::de::Error::custom("inspect nested field with Value"));
        }
        de.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for NativeFieldVisitor<'_> {
    type Value = NativeField<'de>;
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
        Ok(NativeField::new(RequestInputState::Null))
    }
    fn visit_bool<E>(self, _: bool) -> std::result::Result<Self::Value, E> {
        Ok(NativeField::new(RequestInputState::Other))
    }
    fn visit_u64<E>(self, _: u64) -> std::result::Result<Self::Value, E> {
        Ok(NativeField::new(RequestInputState::Other))
    }
    fn visit_i64<E>(self, _: i64) -> std::result::Result<Self::Value, E> {
        Ok(NativeField::new(RequestInputState::Other))
    }
    fn visit_f64<E>(self, _: f64) -> std::result::Result<Self::Value, E> {
        Ok(NativeField::new(RequestInputState::Other))
    }
    fn visit_borrowed_str<E: serde::de::Error>(
        self,
        text: &'de str,
    ) -> std::result::Result<Self::Value, E> {
        if (self.switched && account_ciphertext::switched(text))
            || (self.check_arguments && json_str_has_duplicate_object_keys(text))
        {
            return Err(E::custom(INSPECT_NATIVE_HISTORY));
        }
        let mut field = NativeField::new(RequestInputState::String);
        field.legacy_agent_text =
            self.message_content && rollout_recovery::legacy_agent_instruction(text);
        field.text_bytes = text.len() as u64;
        field.text = self.keep_text.then_some(Cow::Borrowed(text));
        Ok(field)
    }
    fn visit_str<E: serde::de::Error>(self, text: &str) -> std::result::Result<Self::Value, E> {
        if (self.switched && account_ciphertext::switched(text))
            || (self.check_arguments && json_str_has_duplicate_object_keys(text))
        {
            return Err(E::custom(INSPECT_NATIVE_HISTORY));
        }
        let mut field = NativeField::new(RequestInputState::String);
        field.legacy_agent_text =
            self.message_content && rollout_recovery::legacy_agent_instruction(text);
        field.text_bytes = text.len() as u64;
        field.text = self.keep_text.then(|| Cow::Owned(text.into()));
        Ok(field)
    }
    fn visit_seq<A: SeqAccess<'de>>(
        mut self,
        mut seq: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut field = NativeField::new(RequestInputState::Array);
        field.valid_tool_shape = true;
        field.valid_text_part = true;
        let (mut saw_output, mut gap) = (false, false);
        while let Some(item) = seq.next_element_seed(NativeFieldVisitor {
            depth: self.depth + 1,
            history_item: self.history_item && self.depth == 0,
            message_content: self.message_content,
            checks: self.checks.as_deref_mut(),
            ..Default::default()
        })? {
            field.items += 1;
            field.text_bytes += item.text_bytes;
            field.handoff_unsupported |= item.handoff_unsupported;
            field.contains_encrypted |= item.contains_encrypted;
            field.valid_tool_shape &=
                item.state == RequestInputState::Object && item.valid_tool_shape;
            field.valid_text_part &=
                item.state == RequestInputState::Object && item.valid_text_part;
            field.legacy_agent_text |= item.legacy_agent_text;
            match item.pairing {
                ToolPairingItem::Assistant => {
                    saw_output = false;
                    gap = false;
                }
                ToolPairingItem::Output => {
                    if let Some(checks) = &mut self.checks {
                        checks.third_party |= gap;
                    }
                    saw_output = true;
                }
                ToolPairingItem::Other => gap |= saw_output,
            }
        }
        Ok(field)
    }
    fn visit_map<A: MapAccess<'de>>(
        mut self,
        mut map: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut field = NativeField::new(RequestInputState::Object);
        let (mut kind, mut role, mut id) = (None, None, None);
        let mut complex_schema = false;
        let mut valid_tools = false;
        let mut incomplete = false;
        let mut invalid_declaration_field = false;
        let (mut plain_content, mut text, mut refusal) = (false, false, false);
        while let Some(BorrowedJsonKey(key)) = map.next_key()? {
            if key.starts_with("$serde_json::private::") {
                return Err(serde::de::Error::custom("use serde_json Value semantics"));
            }
            if self.checks.is_some() && key == "encrypted" {
                return Err(serde::de::Error::custom(INSPECT_NATIVE_HISTORY));
            }
            let child = map.next_value_seed(NativeFieldVisitor {
                depth: self.depth + 1,
                history_item: false,
                message_content: (self.history_item && key == "content")
                    || (self.message_content && key == "text"),
                keep_text: matches!(key.as_ref(), "type" | "role" | "id" | "name" | "namespace")
                    || (self.history_item && key == "status"),
                check_arguments: self.checks.is_some() && key == "arguments",
                switched: key == "encrypted_content"
                    && self.checks.as_ref().is_some_and(|checks| checks.switched),
                checks: self.checks.as_deref_mut(),
            })?;
            if handoff_selection::counts_history_field(&key) {
                field.text_bytes += child.text_bytes;
            }
            field.handoff_unsupported |= child.handoff_unsupported;
            field.contains_encrypted |= key == "encrypted_content" || child.contains_encrypted;
            field.legacy_agent_text |= child.legacy_agent_text;
            if self.history_item {
                invalid_declaration_field |= !portable_history::ADDITIONAL_TOOLS_FIELDS
                    .contains(&key.as_ref())
                    || (key == "id"
                        && !matches!(
                            child.state,
                            RequestInputState::Null | RequestInputState::String
                        ));
            }
            if self.history_item
                && key == "status"
                && child.state != RequestInputState::Null
                && child.text.as_deref() != Some("completed")
            {
                incomplete = true;
            }
            if self.checks.is_some()
                && matches!(
                    (key.as_ref(), child.text.as_deref()),
                    (
                        "type",
                        Some(
                            "compaction"
                                | "compaction_trigger"
                                | "item_reference"
                                | "agent_message"
                        )
                    ) | ("name" | "namespace", Some("collaboration"))
                )
            {
                return Err(serde::de::Error::custom(INSPECT_NATIVE_HISTORY));
            }
            match key.as_ref() {
                "type" => kind = child.text,
                "role" => role = child.text,
                "id" => id = child.text,
                "text" => text = child.state == RequestInputState::String,
                "refusal" => refusal = child.state == RequestInputState::String,
                "content" => {
                    plain_content = child.state == RequestInputState::String
                        || (child.state == RequestInputState::Array && child.valid_text_part)
                }
                "tools" => {
                    valid_tools = child.state == RequestInputState::Array && child.valid_tool_shape
                }
                "parameters" | "input_schema" => {
                    if let Some(checks) = &mut self.checks {
                        checks.third_party |= !child.plain_schema;
                    }
                }
                "anyOf" | "oneOf" | "allOf" | "enum" | "const" | "not" => complex_schema = true,
                _ => {}
            }
            if matches!(key.as_ref(), "type" | "id")
                && kind.as_deref() == Some("reasoning")
                && let (Some(checks), Some(id)) = (&mut self.checks, id.as_deref())
                && checks.rejects_reasoning_id(id)
            {
                return Err(serde::de::Error::custom(INSPECT_NATIVE_HISTORY));
            }
        }
        let kind = kind.as_deref();
        field.valid_tool_shape = kind.is_some_and(|t| !t.trim().is_empty());
        field.valid_text_part = handoff_selection::plain_text_part(kind, text, refusal);
        if self.history_item && kind == Some("additional_tools") {
            // Tool schemas are data, not nested Responses history items.
            field.handoff_unsupported = invalid_declaration_field
                || role.as_deref() != Some("developer")
                || !valid_tools
                || field.contains_encrypted;
        } else if self.history_item && matches!(kind, None | Some("message")) {
            field.handoff_unsupported |= !plain_content
                || !matches!(
                    role.as_deref(),
                    Some("assistant" | "user" | "developer" | "system")
                )
                || (role.as_deref() == Some("assistant") && field.legacy_agent_text);
        }
        field.handoff_unsupported |= incomplete;
        field.handoff_unsupported |= self.history_item
            && kind.is_some_and(|kind| !handoff_selection::selectable_item_kind(kind));
        field.handoff_unsupported |= matches!(
            kind,
            Some("input_image" | "input_audio" | "input_file" | "item_reference")
        );
        field.plain_schema = kind == Some("object") && !complex_schema;
        if let Some(checks) = self.checks {
            let prefix = match kind {
                Some("reasoning") => Some("rs"),
                Some("function_call") => Some("fc"),
                Some("message") => Some("msg"),
                _ => None,
            };
            checks.official |= prefix
                .zip(id.as_deref())
                .is_some_and(|(prefix, id)| !id.starts_with(prefix));
            if kind == Some("reasoning") {
                checks.has_reasoning = true;
                if let Some(id) = id {
                    checks.reasoning_ids.push(id.into_owned());
                }
            }
        }
        field.pairing = match kind {
            Some(
                "function_call" | "custom_tool_call" | "tool_search_call" | "web_search_call"
                | "reasoning",
            ) => ToolPairingItem::Assistant,
            Some("message") | None if role.as_deref() == Some("assistant") => {
                ToolPairingItem::Assistant
            }
            Some("function_call_output" | "custom_tool_call_output" | "tool_search_output") => {
                ToolPairingItem::Output
            }
            _ if role.as_deref().map(str::trim) == Some("tool") => ToolPairingItem::Output,
            _ => ToolPairingItem::Other,
        };
        Ok(field)
    }
}

struct NativeMetadata {
    fields: Value,
    summary: RequestBodySummary,
    checks: NativeChecks,
}

impl<'de> Deserialize<'de> for NativeMetadata {
    fn deserialize<D: Deserializer<'de>>(de: D) -> std::result::Result<Self, D::Error> {
        struct TopLevel;
        impl<'de> Visitor<'de> for TopLevel {
            type Value = NativeMetadata;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut fields = serde_json::Map::new();
                let mut summary = RequestBodySummary::from_responses_body(&Value::Null, None);
                let mut checks = NativeChecks {
                    switched: account_ciphertext::tracks_switched(),
                    ..Default::default()
                };
                while let Some(BorrowedJsonKey(key)) = map.next_key()? {
                    if key.starts_with("$serde_json::private::") {
                        return Err(serde::de::Error::custom("use serde_json Value semantics"));
                    }
                    match key.as_ref() {
                        "model"
                        | "stream"
                        | "reasoning"
                        | "reasoning_effort"
                        | "thinking"
                        | "thinking_budget_tokens"
                        | "thinkingBudgetTokens"
                        | "service_tier"
                        | "previous_response_id"
                        | "client_metadata"
                        | "max_output_tokens"
                        | "max_tokens" => {
                            fields.insert(key.into_owned(), map.next_value()?);
                        }
                        name => {
                            let field = map.next_value_seed(NativeFieldVisitor {
                                history_item: name == "input",
                                checks: matches!(name, "input" | "tools").then_some(&mut checks),
                                ..Default::default()
                            })?;
                            if name == "input" {
                                checks.history_text_bytes = field.text_bytes;
                                checks.handoff_unsupported = field.handoff_unsupported
                                    || field.items
                                        > portable_history::PORTABLE_HISTORY_ITEMS as u64;
                                summary.input_state = field.state;
                                summary.input_items = field.items;
                            }
                            if name == PROMPT_CACHE_KEY_BODY_FIELD {
                                fields.insert(key.into_owned(), Value::Null);
                            }
                        }
                    }
                }
                summary.has_previous_response_id = fields
                    .get("previous_response_id")
                    .is_some_and(|value| !value.is_null());
                Ok(NativeMetadata {
                    fields: Value::Object(fields),
                    summary,
                    checks,
                })
            }
        }
        de.deserialize_map(TopLevel)
    }
}

#[derive(Default)]
struct HttpBodyMetadata {
    projection: Option<(RequestBodySummary, NativeChecks)>,
    precompressed_zstd: Option<Bytes>,
}

impl HttpBodyMetadata {
    fn take_wire_zstd(&mut self, encoding: &RequestEncoding<'_>, original: bool) -> Option<Bytes> {
        self.precompressed_zstd.take().filter(|_| {
            original
                && should_passthrough_native_responses(
                    encoding.bridge,
                    encoding.requested_model,
                    encoding.upstream_model,
                    encoding.body_mutated,
                )
        })
    }
}

async fn inspect_responses_body(
    bytes: Vec<u8>,
    permit: Option<OwnedSemaphorePermit>,
    project_native: bool,
) -> Result<(
    Vec<u8>,
    serde_json::Result<Value>,
    HttpBodyMetadata,
    Option<OwnedSemaphorePermit>,
)> {
    let large = bytes.len() >= REQUEST_JSON_OFFLOAD_BYTES;
    let inspect = move || {
        if project_native
            && let Ok(meta) = serde_json::from_slice::<NativeMetadata>(&bytes)
            && !has_codey_synthetic_previous_response_id(&meta.fields)
        {
            let metadata = HttpBodyMetadata {
                projection: Some((meta.summary, meta.checks)),
                precompressed_zstd: None,
            };
            return (bytes, Ok(meta.fields), metadata, permit);
        }
        // Use the original parser for non-objects, syntax diagnostics and history-dependent work.
        let body = serde_json::from_slice(&bytes);
        (bytes, body, HttpBodyMetadata::default(), permit)
    };
    if large {
        tokio::task::spawn_blocking(inspect)
            .await
            .context("等待大型 Responses JSON 解析任务失败")
    } else {
        Ok(inspect())
    }
}

struct CompressedRequestBytes {
    bytes: Vec<u8>,
    _permit: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for CompressedRequestBytes {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

async fn decode_http_responses_body(
    request: &mut HttpRequest,
    budget: &Arc<Semaphore>,
) -> Result<(Vec<u8>, Option<Bytes>)> {
    if responses_request_body_encoding(request)? != ResponsesRequestBodyEncoding::Zstd {
        return Ok((decode_responses_request_body(request, budget).await?, None));
    }
    request
        .headers
        .retain(|(key, _)| !key.eq_ignore_ascii_case(CONTENT_ENCODING.as_str()));
    let wire = std::mem::take(&mut request.body);
    let mut permit = request._body_budget_permit.take();
    let pool = Arc::clone(budget);
    let (decoded, permit, compressed) = tokio::task::spawn_blocking(move || -> Result<_> {
        // The decoder's existing working-set reservation covers its temporary wire copy.
        grow_request_body_budget(&mut permit, &pool, wire.capacity())?;
        let (decoded, permit) = decode_zstd_request_body(wire.clone(), &pool, permit)?;
        let units = u32::try_from(wire.capacity().div_ceil(REQUEST_BODY_BUDGET_UNIT_BYTES))?;
        let compressed = pool.try_acquire_many_owned(units).ok().map(|held| {
            Bytes::from_owner(CompressedRequestBytes {
                bytes: wire,
                _permit: held,
            })
        });
        Ok((decoded, permit, compressed))
    })
    .await
    .context("等待 Responses zstd 请求体解压任务失败")??;
    request._body_budget_permit = permit;
    Ok((decoded, compressed))
}

impl RouterServer {
    pub(crate) async fn handle_connection(&self, mut stream: TcpStream) -> Result<()> {
        // 协议探测和读取请求头共用这一次超时。慢客户端不能先占满探测窗口，
        // 再单独占满读头窗口。
        let header_started = Instant::now();
        match probe_responses_websocket(&stream).await? {
            ResponsesWebSocketProbe::Upgrade => {
                return self.handle_responses_websocket(stream).await;
            }
            ResponsesWebSocketProbe::Http => {}
            ResponsesWebSocketProbe::Silent => {
                // 空闲或半开连接不会发出请求，和普通 HTTP 路径的读取超时一样
                // 回一个 408 即可；对端可能已经断开，这里只做尽力回复。
                let _ = write_error_response(
                    &mut stream,
                    408,
                    "request_timeout",
                    "读取本地路由请求超时",
                    None,
                )
                .await;
                return Ok(());
            }
        }
        let header_budget = REQUEST_READ_TIMEOUT.saturating_sub(header_started.elapsed());
        let mut pending =
            match tokio::time::timeout(header_budget, read_http_request_head(&mut stream)).await {
                Ok(Ok(request)) => request,
                Ok(Err(error)) if error.is::<RequestBodyTooLarge>() => {
                    write_error_response(
                        &mut stream,
                        413,
                        "request_too_large",
                        error.to_string(),
                        None,
                    )
                    .await?;
                    return Ok(());
                }
                Ok(Err(error)) => {
                    write_error_response(
                        &mut stream,
                        400,
                        "invalid_http_request",
                        format!("本地路由请求无效：{error:#}"),
                        None,
                    )
                    .await?;
                    return Ok(());
                }
                Err(_) => {
                    write_error_response(
                        &mut stream,
                        408,
                        "request_timeout",
                        "读取本地路由请求超时",
                        None,
                    )
                    .await?;
                    return Ok(());
                }
            };
        let log_reader =
            pending.request.headers.iter().any(|(name, value)| {
                carries_log_token(name, value, &self.endpoint.request_log_token)
            });
        // Check before the app-server, history, and native-resume fast paths and before
        // reading the body, including requests carrying more than one credential.
        if log_reader && !request_log_read_allowed(&pending.request.method, &pending.request.path) {
            write_error_response(
                &mut stream,
                403,
                "request_log_read_only",
                "请求日志页面仅允许只读查询，请在设置控制台执行此操作",
                None,
            )
            .await?;
            return Ok(());
        }
        if pending.request.path == "/healthz" {
            write_json_response(&mut stream, 200, &json!({"status":"ok"})).await?;
            return Ok(());
        }
        // 与本地路由使用同一地址和令牌。没有令牌不会统计。
        if pending.request.method == "POST"
            && pending.request.path == crate::appserver_call::HTTP_PATH
        {
            if !self.authorized(&pending.request) {
                self.record_rejected_request(
                    &pending.request,
                    "http_rejected",
                    401,
                    "invalid_router_token",
                );
                write_error_response(
                    &mut stream,
                    401,
                    "invalid_router_token",
                    "Codey 本地路由认证失败",
                    None,
                )
                .await?;
                return Ok(());
            }
            if crate::appserver_call::call_is_too_large(pending.content_length) {
                write_error_response(
                    &mut stream,
                    413,
                    "request_too_large",
                    "app-server 请求过大",
                    None,
                )
                .await?;
                return Ok(());
            }
            let Some(request) = self
                .read_admitted_request_body(&mut stream, pending)
                .await?
            else {
                return Ok(());
            };
            let (status, body) = crate::appserver_call::handle(&request.body).await;
            write_json_response(&mut stream, status, &body).await?;
            return Ok(());
        }
        if pending.request.method == "GET" && pending.request.path == REQUEST_LOG_PAGE_PATH {
            write_static_response(
                &mut stream,
                "text/html; charset=utf-8",
                REQUEST_LOG_PAGE.as_bytes(),
            )
            .await?;
            return Ok(());
        }
        if pending.request.method == "GET" && pending.request.path == REQUEST_LOG_SCRIPT_PATH {
            write_static_response(
                &mut stream,
                "text/javascript; charset=utf-8",
                REQUEST_LOG_SCRIPT.as_bytes(),
            )
            .await?;
            return Ok(());
        }
        if pending.request.method == "GET" && pending.request.path == REQUEST_LOG_ICON_PATH {
            write_static_response(&mut stream, "image/png", REQUEST_LOG_ICON).await?;
            return Ok(());
        }
        if pending.request.path == "/mcp/history" {
            return history_mcp::handle(self, &mut stream, pending).await;
        }
        let authorized = if let Some((token, path)) = native_inference_path(&pending.request.path) {
            let valid = pending.request.method == "POST"
                && constant_time_eq(token.as_bytes(), self.native_resume_token.as_bytes());
            pending.request.path = path.into();
            valid
        } else {
            log_reader || self.authorized(&pending.request)
        };
        if !authorized {
            self.record_rejected_request(
                &pending.request,
                "http_rejected",
                401,
                "invalid_router_token",
            );
            write_error_response(
                &mut stream,
                401,
                "invalid_router_token",
                "Codey 本地路由认证失败",
                None,
            )
            .await?;
            return Ok(());
        }
        if !Self::is_known_authenticated_endpoint(
            pending.request.method.as_str(),
            pending.request.path.as_str(),
        ) {
            self.record_rejected_request(&pending.request, "http_rejected", 404, "not_found");
            write_error_response(
                &mut stream,
                404,
                "route_not_found",
                format!(
                    "Codey 本地路由不支持 {} {}；常用入口为 POST /v1/responses、POST /v1/responses/compact、GET /v1/models",
                    pending.request.method, pending.request.path
                ),
                None,
            )
            .await?;
            return Ok(());
        }
        let Some(request) = self
            .read_admitted_request_body(&mut stream, pending)
            .await?
        else {
            return Ok(());
        };
        let route_path = request.path.as_str();
        match (request.method.as_str(), route_path) {
            ("GET", "/codey/concurrency") => {
                write_json_response(&mut stream, 200, &self.official_concurrency.status()).await?;
            }
            ("GET", "/v1/models") | ("GET", "/models") => {
                let snapshot = Arc::clone(
                    &self
                        .snapshot
                        .read()
                        .unwrap_or_else(std::sync::PoisonError::into_inner),
                );
                let data = snapshot
                    .model_ids()
                    .iter()
                    .map(|id| json!({"id":id,"object":"model","owned_by":"codey"}))
                    .collect::<Vec<_>>();
                write_json_response(&mut stream, 200, &json!({"object":"list","data":data}))
                    .await?;
                if let Some(probe) = self.begin_basic_request_log(&request, "models") {
                    probe.mark_response_started(200);
                    probe.finish_success();
                }
            }
            ("POST", "/codey/api/query_official_account_usage") => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct UsageQuery {
                    force_refresh: Option<bool>,
                    account_id: Option<String>,
                }
                let args = match serde_json::from_slice::<UsageQuery>(&request.body) {
                    Ok(args) => args,
                    Err(error) => {
                        write_error_response(
                            &mut stream,
                            400,
                            "invalid_usage_query",
                            format!("额度查询参数无效：{error}"),
                            None,
                        )
                        .await?;
                        return Ok(());
                    }
                };
                let requested_account = args
                    .account_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|account_id| !account_id.is_empty());
                let route = {
                    let snapshot = self
                        .snapshot
                        .read()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    match requested_account {
                        Some(account_id) => snapshot
                            .routes
                            .values()
                            .find(|route| {
                                route.official_account
                                    && route
                                        .official_auth
                                        .as_ref()
                                        .is_some_and(|auth| auth.account_id == account_id)
                            })
                            .cloned(),
                        // 没有账号参数时读取默认账号，页头额度要跟客户端登录身份一致。
                        None => snapshot
                            .default_official_provider
                            .as_deref()
                            .and_then(|provider_id| snapshot.routes.get(provider_id))
                            .filter(|route| route.official_account)
                            .cloned(),
                    }
                };
                let value = match route {
                    None => {
                        json!({"status": "unavailable", "reason": "official_account_missing", "message": "当前线路列表中没有可用的官方账号线路"})
                    }
                    Some(route) => {
                        // 每个账号读取自己的凭据文档，额度查询也走该线路的出口代理。
                        if let Some(route_auth) = route
                            .official_auth
                            .as_ref()
                            .filter(|auth| !auth.accepts_incoming_authorization)
                        {
                            let client = self.default_client(&route).await;
                            if let Err(error) = maybe_refresh_non_default_official_account(
                                route_auth,
                                route.upstream_proxy.as_deref(),
                                &self.official_auth_cache,
                                &client,
                                &self.proxied_clients,
                            )
                            .await
                            {
                                record_router_failure_nonblocking(
                                    "official_account_usage_refresh_failed",
                                    "query_official_account_usage",
                                    format!("{error:#}"),
                                    json!({
                                        "routeId": route.provider_id.as_str(),
                                        "requestId": current_router_request_id(),
                                    }),
                                );
                            }
                        }
                        let auth_path = route
                            .official_auth
                            .as_ref()
                            .map(|auth| auth.path.clone())
                            .unwrap_or_else(|| self.official_auth_path.clone());
                        let account_cache =
                            self.account_usage_cache.cache_for_auth_path(&auth_path);
                        let mut cache = account_cache.lock().await;
                        let usage = crate::account_usage::query_snapshot_at(
                            &mut cache,
                            &auth_path,
                            args.force_refresh.unwrap_or(false),
                            route.upstream_proxy.as_deref(),
                        )
                        .await;
                        drop(cache);
                        if let Some(auth) = &route.official_auth {
                            account_cooldown::reconcile_account_usage(
                                &auth.account_id,
                                route.uses_siwc(),
                                &usage,
                            );
                        }
                        usage
                    }
                };
                write_json_response(&mut stream, 200, &value).await?;
            }
            // 系统浏览器里的请求日志页通过本地路由获取账号目录，用于账号筛选和
            // 账号名显示。这里只读取账号文档，避免只读页面同步 Codex 登录状态。
            ("POST", "/codey/api/list_official_accounts") => {
                let store = crate::official_accounts::OfficialAccountStore::for_config_path(
                    &crate::config::default_config_path(),
                );
                let message = match tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
                    // The standalone log filter only needs display labels and local ids.
                    // Never send proxy settings, account identifiers or auth diagnostics.
                    if log_reader {
                        let accounts = store
                            .summaries()?
                            .into_iter()
                            .map(|account| {
                                json!({
                                    "id": account.id,
                                    "routeName": account.route_name,
                                    "isDefault": account.is_default,
                                })
                            })
                            .collect::<Vec<_>>();
                        return Ok(json!({"status": "ok", "accounts": accounts}));
                    }
                    let default_account_id = store.default_account_id()?;
                    Ok(json!({
                        "status": "ok",
                        "accounts": store.summaries()?,
                        "defaultAccountId": default_account_id,
                    }))
                })
                .await
                {
                    Ok(Ok(value)) => {
                        write_json_response(&mut stream, 200, &value).await?;
                        return Ok(());
                    }
                    Ok(Err(error)) => format!("读取官方账号列表失败：{error:#}"),
                    Err(error) => format!("读取官方账号列表任务异常退出：{error}"),
                };
                write_error_response(
                    &mut stream,
                    500,
                    "official_accounts_unavailable",
                    message,
                    None,
                )
                .await?;
            }
            ("POST", "/codey/api/load_codey_config") => {
                let catalog = self
                    .snapshot
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .request_log_catalog
                    .clone();
                write_json_response(&mut stream, 200, &json!({"config": catalog})).await?;
            }
            ("POST", "/codey/api/query_route_request_log_models") => {
                let query = match serde_json::from_slice::<
                    crate::route_request_log::RouteRequestLogModelQuery,
                >(&request.body)
                {
                    Ok(query) => query,
                    Err(error) => {
                        write_error_response(
                            &mut stream,
                            400,
                            "invalid_request_log_query",
                            format!("模型候选查询参数无效：{error}"),
                            None,
                        )
                        .await?;
                        return Ok(());
                    }
                };
                let backend = self
                    .snapshot
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .request_log_backend;
                let root = self.request_log.root().to_path_buf();
                let result = tokio::task::spawn_blocking(move || {
                    crate::route_request_log::query_route_request_log_models(&root, backend, query)
                })
                .await;
                let message = match result {
                    Ok(Ok(page)) => {
                        write_json_response(&mut stream, 200, &serde_json::to_value(page)?).await?;
                        return Ok(());
                    }
                    Ok(Err(error)) => format!("查询模型候选失败：{error:#}"),
                    Err(error) => format!("模型候选查询任务异常退出：{error}"),
                };
                write_error_response(&mut stream, 500, "request_log_query_failed", message, None)
                    .await?;
            }
            (
                "POST",
                "/codey/api/query_route_request_logs" | "/codey/api/query_route_request_log_stats",
            ) => {
                let statistics = route_path.ends_with("query_route_request_log_stats");
                let query = match serde_json::from_slice::<RouteRequestLogQuery>(&request.body) {
                    Ok(query) => query,
                    Err(error) => {
                        write_error_response(
                            &mut stream,
                            400,
                            "invalid_request_log_query",
                            format!("请求日志查询参数无效：{error}"),
                            None,
                        )
                        .await?;
                        return Ok(());
                    }
                };
                let (backend, model_aliases) = {
                    let snapshot = self
                        .snapshot
                        .read()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let aliases = if statistics {
                        crate::route_request_log::RouteRequestLogModelAliases::new(
                            snapshot
                                .aliases
                                .iter()
                                .map(|(alias, target)| (alias.clone(), target.model.clone())),
                            snapshot.raw_models.keys().cloned(),
                            snapshot.model_alias_history.clone(),
                        )
                    } else {
                        Default::default()
                    };
                    (snapshot.request_log_backend, aliases)
                };
                let root = self.request_log.root().to_path_buf();
                match tokio::task::spawn_blocking(move || {
                    let value = if statistics {
                        serde_json::to_value(
                            crate::route_request_log::query_route_request_log_stats_with_model_aliases(
                                &root, backend, query, model_aliases,
                            )?,
                        )
                    } else {
                        serde_json::to_value(crate::route_request_log::query_route_request_logs(
                            &root, backend, query,
                        )?)
                    };
                    value.map_err(anyhow::Error::from)
                })
                .await
                {
                    Ok(Ok(mut page)) => {
                        if statistics {
                            page["recordingHealth"] =
                                serde_json::to_value(self.request_log.health().await)?;
                        }
                        write_json_response(&mut stream, 200, &page).await?;
                    }
                    Ok(Err(error)) => {
                        write_error_response(
                            &mut stream,
                            500,
                            "request_log_query_failed",
                            format!("查询请求日志失败：{error:#}"),
                            None,
                        )
                        .await?;
                    }
                    Err(error) => {
                        write_error_response(
                            &mut stream,
                            500,
                            "request_log_query_failed",
                            format!("请求日志查询任务异常退出：{error}"),
                            None,
                        )
                        .await?;
                    }
                }
            }
            ("POST", "/codey/api/clear_route_request_logs") => {
                write_json_response(
                    &mut stream,
                    200,
                    &serde_json::to_value(self.request_log.clear().await)
                        .context("序列化请求日志清理结果失败")?,
                )
                .await?;
            }
            ("POST", "/v1/responses") | ("POST", "/responses") => {
                self.proxy_responses(request, stream, ResponsesRequestKind::Create)
                    .await?;
            }
            ("POST", "/v1/images/generations")
            | ("POST", "/images/generations")
            | ("POST", "/v1/images/edits")
            | ("POST", "/images/edits") => {
                self.proxy_image_generation(request, stream).await?;
            }
            ("POST", "/v1/responses/compact") | ("POST", "/responses/compact") => {
                self.proxy_responses(request, stream, ResponsesRequestKind::Compact)
                    .await?;
            }
            _ => {
                self.record_rejected_request(&request, "http_rejected", 404, "not_found");
                write_error_response(
                    &mut stream,
                    404,
                    "route_not_found",
                    "Codey 本地路由不支持该路径",
                    None,
                )
                .await?;
            }
        }
        Ok(())
    }

    fn is_known_authenticated_endpoint(method: &str, path: &str) -> bool {
        request_log_read_allowed(method, path)
            || matches!(
                (method, path),
                ("GET", "/codey/concurrency" | "/v1/models" | "/models")
                    | (
                        "POST",
                        "/codey/api/query_official_account_usage"
                            | "/codey/api/clear_route_request_logs"
                            | "/v1/responses"
                            | "/responses"
                            | "/v1/images/generations"
                            | "/images/generations"
                            | "/v1/images/edits"
                            | "/images/edits"
                            | "/v1/responses/compact"
                            | "/responses/compact"
                    )
            )
    }

    /// Waits briefly for request-buffer budget, then reads the body under the
    /// router read timeout. Returns `None` after writing the error response.
    pub(super) async fn read_admitted_request_body(
        &self,
        stream: &mut TcpStream,
        pending: PendingHttpRequest,
    ) -> Result<Option<HttpRequest>> {
        let admission = match acquire_request_body_budget_within(
            &self.request_body_budget,
            pending.content_length,
            REQUEST_BODY_BUDGET_WAIT,
        )
        .await
        {
            Ok(permit) => permit,
            Err(error)
                if error
                    .downcast_ref::<RequestBodyBudgetUnavailable>()
                    .is_some() =>
            {
                write_error_response(
                    stream,
                    503,
                    "router_memory_busy",
                    "Codey 本地路由请求缓冲区已满，请稍后重试",
                    None,
                )
                .await?;
                return Ok(None);
            }
            Err(error) if error.is::<RequestBodyTooLarge>() => {
                write_error_response(stream, 413, "request_too_large", error.to_string(), None)
                    .await?;
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        match tokio::time::timeout(
            REQUEST_READ_TIMEOUT,
            read_http_request_body_with_budget(stream, pending, None),
        )
        .await
        {
            Ok(Ok(mut request)) => {
                request._body_budget_permit = admission;
                Ok(Some(request))
            }
            Ok(Err(error)) => {
                write_error_response(
                    stream,
                    400,
                    "invalid_http_request",
                    format!("本地路由请求无效：{error:#}"),
                    None,
                )
                .await?;
                Ok(None)
            }
            Err(_) => {
                write_error_response(stream, 408, "request_timeout", "读取本地路由请求超时", None)
                    .await?;
                Ok(None)
            }
        }
    }

    pub(crate) async fn proxy_image_generation(
        &self,
        mut request: HttpRequest,
        mut stream: TcpStream,
    ) -> Result<()> {
        let probe = self.begin_basic_request_log(&request, "images_generations");
        let editing = request.path.ends_with("/images/edits");
        let _log_guard = RouteRequestLogGuard::new(probe.clone());
        let mark_error = |status, code: &str| {
            if let Some(probe) = &probe {
                probe.mark_error(status, code);
            }
        };
        let (wire, parsed, permit) = match parse_responses_request_body(
            std::mem::take(&mut request.body),
            request._body_budget_permit.take(),
        )
        .await
        {
            Ok(parsed) => parsed,
            Err(error) => {
                mark_error(500, "request_parse_failed");
                return write_error_response(
                    &mut stream,
                    500,
                    "request_parse_failed",
                    format!("Images 请求解析任务失败：{error:#}"),
                    None,
                )
                .await;
            }
        };
        request._body_budget_permit = permit;
        let image_body_bytes = wire.len();
        request.body = wire;
        let mut body = match parsed {
            Ok(body) if body.is_object() => body,
            Ok(_) => {
                mark_error(400, "invalid_request_body");
                write_error_response(
                    &mut stream,
                    400,
                    "invalid_request_body",
                    "Images 请求体必须是 JSON 对象",
                    None,
                )
                .await?;
                return Ok(());
            }
            Err(error) => {
                mark_error(400, "invalid_request_body");
                write_error_response(
                    &mut stream,
                    400,
                    "invalid_request_body",
                    format!("Images 请求体不是有效 JSON：{error}"),
                    None,
                )
                .await?;
                return Ok(());
            }
        };
        let snapshot = Arc::clone(
            &self
                .snapshot
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        let image_model = body
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if let Some(probe) = &probe {
            probe.record_request_model(&image_model, snapshot.request_model_name(&image_model));
        }
        let explicit_model_alias = snapshot.active_model_alias(&image_model);
        let (route_hint, mut body_mutated) =
            match take_codey_route_metadata(&mut request, &mut body, explicit_model_alias) {
                Ok(extracted) => extracted,
                Err(error) => {
                    mark_error(400, "route_metadata_invalid");
                    write_error_response(
                        &mut stream,
                        400,
                        "route_metadata_invalid",
                        format!("Codey 线路元数据无效：{error:#}"),
                        None,
                    )
                    .await?;
                    return Ok(());
                }
            };
        let mut route_decision = crate::route_request_log::RouteDecision::default();
        let resolved = snapshot.route_for_image_request_observed(
            &image_model,
            route_hint.as_deref(),
            probe
                .as_ref()
                .filter(|probe| probe.records_diagnostics())
                .map(|_| &mut route_decision),
        );
        if let Some(probe) = &probe {
            probe.record_route_decision(route_decision);
        }
        let resolved = match resolved {
            Ok(resolved) => resolved,
            Err(error) => {
                mark_error(404, "route_not_enabled");
                write_error_response(
                    &mut stream,
                    404,
                    "route_not_enabled",
                    format!("图片生成请求没有可用线路：{error:#}"),
                    None,
                )
                .await?;
                return Ok(());
            }
        };
        let route = resolved.route;
        if image_model != resolved.upstream_model {
            body["model"] = Value::String(resolved.upstream_model.clone());
            body_mutated = true;
        }
        if let Some(probe) = &probe {
            probe.resolve_route(
                &route.provider_id,
                &route.route_name,
                route
                    .official_auth
                    .as_ref()
                    .map(|auth| auth.account_id.as_str()),
                &image_model,
                &resolved.upstream_model,
                &route.upstream_authority,
                route.protocol.label(),
                "images",
                false,
            );
        }
        if route.protocol == UpstreamProtocol::AnthropicMessages {
            mark_error(400, "image_generation_not_supported");
            write_error_response(
                &mut stream,
                400,
                "image_generation_not_supported",
                format!(
                    "线路「{}」使用 Anthropic Messages，不能转发 OpenAI Images 请求",
                    route_display_name(&route)
                ),
                Some(&route),
            )
            .await?;
            return Ok(());
        }
        let upstream_base_url = match &route.upstream_url {
            Ok(url) => url,
            Err(error) => {
                mark_error(502, "route_configuration_error");
                write_error_response(
                    &mut stream,
                    502,
                    "route_configuration_error",
                    format!("线路「{}」的 {error}", route_display_name(&route)),
                    Some(&route),
                )
                .await?;
                return Ok(());
            }
        };
        let mut upstream_url = match image_generation_endpoint(upstream_base_url) {
            Ok(url) => url,
            Err(error) => {
                mark_error(502, "route_configuration_error");
                write_error_response(
                    &mut stream,
                    502,
                    "route_configuration_error",
                    format!(
                        "线路「{}」的 Images API URL 无效：{error:#}",
                        route_display_name(&route)
                    ),
                    Some(&route),
                )
                .await?;
                return Ok(());
            }
        };
        if editing {
            upstream_url = format!("{}/edits", upstream_url.trim_end_matches("/generations"));
        }
        let mut admission_downstream = HttpResponsesDownstream::new(stream);
        let admission = {
            let mut observed =
                ObservedResponsesDownstream::new(&mut admission_downstream, probe.clone());
            self.admit_official(&route, &mut observed).await
        };
        stream = admission_downstream.stream;
        let _official_permit = match admission {
            Ok(permit) => permit,
            Err(error) if error.is::<AdmissionEnded>() => return Ok(()),
            Err(error) => return Err(error),
        };
        let headers = match self
            .prepare_upstream_request_headers(&request, &route)
            .await
        {
            Ok(headers) => headers,
            Err((status, code, message)) => {
                mark_error(status, code);
                write_error_response(&mut stream, status, code, message, Some(&route)).await?;
                return Ok(());
            }
        };
        let stream_requested = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
        if let Some(probe) = &probe {
            probe.set_request_protocol(if stream_requested {
                RequestProtocol::Sse
            } else {
                RequestProtocol::Http
            });
        }
        let mut headers = headers;
        // insert 保证只有一个 content-type；在 .headers() 之后用 .header() 会追加重复值。
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Some(probe) = probe.as_ref().filter(|probe| probe.records_diagnostics()) {
            probe.set_upstream_request_headers(&format_upstream_headers(&headers));
        }
        let upstream_client = match self.upstream_client(&route).await {
            Ok(client) => client,
            Err(message) => {
                mark_error(502, "route_configuration_error");
                write_error_response(
                    &mut stream,
                    502,
                    "route_configuration_error",
                    message,
                    Some(&route),
                )
                .await?;
                return Ok(());
            }
        };
        let request_body = if body_mutated {
            drop(std::mem::take(&mut request.body));
            let permit = request._body_budget_permit.take();
            let encode = move || (serde_json::to_vec(&body), permit);
            let (encoded, permit) = if image_body_bytes >= REQUEST_JSON_OFFLOAD_BYTES {
                match tokio::task::spawn_blocking(encode).await {
                    Ok(encoded) => encoded,
                    Err(error) => {
                        mark_error(500, "request_encoding_failed");
                        return write_error_response(
                            &mut stream,
                            500,
                            "request_encoding_failed",
                            format!("Images 上游请求序列化任务失败：{error}"),
                            Some(&route),
                        )
                        .await;
                    }
                }
            } else {
                encode()
            };
            request._body_budget_permit = permit;
            Bytes::from(encoded.context("序列化 Images 上游请求失败")?)
        } else {
            drop(body);
            Bytes::from(request.body)
        };
        let response_header_timeout = if stream_requested {
            UPSTREAM_RESPONSE_HEADER_TIMEOUT
        } else {
            UPSTREAM_NON_STREAM_RESPONSE_HEADER_TIMEOUT
        };
        let operation = if editing {
            codey_plugin_sdk::transport::Operation::ImageEdit
        } else {
            codey_plugin_sdk::transport::Operation::ImageGeneration
        };
        if let Some(probe) = &probe {
            probe.begin_upstream_attempt(
                if stream_requested {
                    UpstreamTransport::HttpSse
                } else {
                    UpstreamTransport::Http
                },
                crate::route_request_log::AttemptTrigger::Initial,
            );
        }
        let response = match send_route_response_headers(
            route.plugin_transport.as_ref(),
            operation,
            &upstream_client,
            &upstream_url,
            &headers,
            request_body,
            response_header_timeout,
            || {},
        )
        .await
        {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                let timeout = error.is_timeout();
                if let Some(probe) = &probe {
                    use crate::route_request_log::{AttemptOutcome, AttemptPhase};
                    probe.finish_upstream_attempt(
                        if timeout {
                            AttemptOutcome::TimedOut
                        } else {
                            AttemptOutcome::Failed
                        },
                        AttemptPhase::ResponseHeaders,
                    );
                }
                let (status, code, message) = if timeout {
                    (
                        504,
                        "upstream_timeout",
                        format!(
                            "Codey 线路「{}」请求图片生成上游超时",
                            route_display_name(&route)
                        ),
                    )
                } else {
                    (
                        424,
                        "upstream_unreachable",
                        format!(
                            "Codey 线路「{}」无法连接图片生成上游",
                            route_display_name(&route)
                        ),
                    )
                };
                mark_error(status, code);
                write_text_error_response(&mut stream, status, code, message).await?;
                return Ok(());
            }
            Err(_) => {
                mark_error(504, "upstream_header_timeout");
                if let Some(probe) = &probe {
                    probe.finish_upstream_attempt(
                        crate::route_request_log::AttemptOutcome::TimedOut,
                        crate::route_request_log::AttemptPhase::ResponseHeaders,
                    );
                }
                write_text_error_response(
                    &mut stream,
                    504,
                    "upstream_header_timeout",
                    format!(
                        "Codey 线路「{}」等待图片生成上游返回响应头超时",
                        route_display_name(&route)
                    ),
                )
                .await?;
                return Ok(());
            }
        };
        if let Some(probe) = &probe {
            if probe.records_diagnostics() {
                probe.set_upstream_response_headers(&format_upstream_response_headers(
                    response.headers(),
                ));
            }
            probe.mark_upstream_headers(
                response.status().as_u16(),
                response
                    .headers()
                    .get("x-request-id")
                    .and_then(|value| value.to_str().ok()),
            );
        }
        let result = write_proxy_response(&mut stream, response, probe.as_ref(), false).await;
        if let Some(probe) = &probe {
            if result.as_ref().err().is_some_and(is_upstream_timeout_error) {
                probe.finish_upstream_attempt(
                    crate::route_request_log::AttemptOutcome::TimedOut,
                    crate::route_request_log::AttemptPhase::ResponseBody,
                );
            }
            if result.is_ok() {
                probe.finish_success();
            } else if result
                .as_ref()
                .err()
                .is_some_and(|error| error.is::<DownstreamClosed>())
            {
                probe.mark_cancelled("downstream_image_response_closed");
                probe.finish_cancelled();
            } else {
                probe.mark_error(502, "upstream_image_response_failed");
                probe.finish_failed();
            }
        }
        result
    }

    fn begin_basic_request_log(
        &self,
        request: &HttpRequest,
        kind: &str,
    ) -> Option<RouteRequestLogProbe> {
        self.request_log
            .begin(|producer| {
                let request_id = current_router_request_id().unwrap_or_default();
                let (session, parent) = request_log_codex_session(request);
                producer.begin(RouteRequestLogStart {
                    request_id: &request_id,
                    started_at: current_router_request_started_at().unwrap_or_else(Instant::now),
                    request_protocol: RequestProtocol::Http,
                    request_kind: kind,
                    requested_model: "",
                    reasoning_effort: None,
                    thinking_budget_tokens: None,
                    codex_session_id: session,
                    codex_session_is_parent: parent,
                })
            })
            .inspect(|probe| probe.set_subagent(request_is_subagent(request)))
    }

    fn record_rejected_request(&self, request: &HttpRequest, kind: &str, status: u16, code: &str) {
        if !matches!(
            request.path.as_str(),
            "/v1/models"
                | "/models"
                | "/v1/responses"
                | "/responses"
                | "/v1/images/generations"
                | "/images/generations"
                | "/v1/images/edits"
                | "/images/edits"
                | "/v1/responses/compact"
                | "/responses/compact"
        ) {
            return;
        }
        if let Some(probe) = self.begin_basic_request_log(request, kind) {
            probe.mark_error(status, code);
            probe.finish_failed();
        }
    }

    pub(crate) async fn prepare_upstream_request_headers(
        &self,
        request: &HttpRequest,
        route: &RouteTarget,
    ) -> std::result::Result<HeaderMap, (u16, &'static str, String)> {
        let prepared_headers = route
            .upstream_headers
            .as_ref()
            .map_err(|error| (502, "route_configuration_error", error.clone()))?;
        let mut headers = HeaderMap::with_capacity(request.headers.len() + prepared_headers.len());
        let connection_scoped = connection_scoped_header_names(
            request
                .headers
                .iter()
                .map(|(name, value)| (name.as_str(), value.as_str())),
        );
        for (name, value) in &request.headers {
            if !connection_scoped
                .iter()
                .any(|scoped| name.eq_ignore_ascii_case(scoped))
                && should_forward_incoming_header(name, route.official_account)
                && let (Ok(name), Ok(value)) = (
                    HeaderName::from_bytes(name.as_bytes()),
                    HeaderValue::from_str(value),
                )
            {
                headers.insert(name, value);
            }
        }
        // 线路覆盖中的空值是删除标记：合并时移除对应请求头，而不是把空值头
        // 原样发到上游。Codey 内部请求 ID 只写入下游响应和本地日志，不随上游
        // 请求外发，避免向上游暴露代理痕迹。
        apply_upstream_headers(&mut headers, prepared_headers);
        if let Some(target) = &route.plugin_transport {
            return plugin_transport::account_headers(target)
                .await
                .map_err(|message| (401, "plugin_account_unavailable", message));
        }
        if route.official_account {
            if let Some(auth) = route.official_auth.as_ref() {
                validate_managed_official_account(auth)
                    .await
                    .map_err(|error| (401, "official_account_unavailable", format!("{error:#}")))?;
            }
            if let Some((siwc_path, account_id)) = route.official_auth.as_ref().and_then(|auth| {
                auth.siwc_path
                    .as_deref()
                    .zip(Some(auth.account_id.as_str()))
            }) {
                // SIWC 直连平面：令牌来自账号的 SIWC 槽位，不接受下游自带的
                // Codex 令牌；backend-api 专属头一律剥掉。
                let default_client = self.default_client(route).await;
                let siwc_auth = resolve_siwc_upstream_auth(
                    siwc_path,
                    account_id,
                    &self.siwc_auth_cache,
                    &default_client,
                    &self.proxied_clients,
                )
                .await
                .map_err(|error| (401, "siwc_auth_unavailable", format!("{error:#}")))?;
                let value = HeaderValue::from_str(&siwc_auth.authorization).map_err(|_| {
                    (
                        401,
                        "siwc_auth_invalid",
                        "官方直连凭据无效，请在账号卡片重新授权".to_string(),
                    )
                })?;
                headers.insert(AUTHORIZATION, value);
                strip_siwc_forbidden_headers(&mut headers);
            } else {
                let official_auth = match &route.official_auth {
                    Some(auth) => {
                        let default_client = self.default_client(route).await;
                        resolve_managed_official_upstream_auth(
                            request,
                            &self.bearer_token,
                            auth,
                            route.upstream_proxy.as_deref(),
                            &self.official_auth_cache,
                            &default_client,
                            &self.proxied_clients,
                        )
                        .await?
                    }
                    None => {
                        resolve_official_upstream_auth(
                            request,
                            &self.bearer_token,
                            &self.official_auth_path,
                            &self.official_auth_cache,
                            true,
                        )
                        .await
                    }
                };
                let official_auth = official_auth.ok_or_else(|| {
                    (
                        401,
                        "openai_auth_missing",
                        "官方账号线路缺少 Codex OpenAI 登录态，请重新登录后重试".to_string(),
                    )
                })?;
                let value = HeaderValue::from_str(&official_auth.authorization).map_err(|_| {
                    (
                        401,
                        "openai_auth_invalid",
                        "官方账号线路的 Codex OpenAI 登录态无效，请重新登录后重试".to_string(),
                    )
                })?;
                headers.insert(AUTHORIZATION, value);
                headers.remove(CHATGPT_ACCOUNT_ID_HEADER);
                if let Some(account_id) = official_auth.account_id.as_deref()
                    && let Ok(value) = HeaderValue::from_str(account_id)
                {
                    headers.insert(HeaderName::from_static(CHATGPT_ACCOUNT_ID_HEADER), value);
                }
            }
        }
        Ok(headers)
    }

    pub(crate) fn authorized(&self, request: &HttpRequest) -> bool {
        request.headers.iter().any(|(name, value)| {
            (name.eq_ignore_ascii_case(ROUTER_AUTH_HEADER)
                && constant_time_eq(value.trim().as_bytes(), self.token.as_bytes()))
                || (name.eq_ignore_ascii_case("authorization")
                    && constant_time_eq(value.trim().as_bytes(), self.bearer_token.as_bytes()))
        })
    }

    // Tungstenite's handshake callback fixes the error type to an HTTP
    // response value; its size is imposed by the external Callback contract.
    #[allow(clippy::result_large_err)]
    pub(crate) async fn handle_responses_websocket(&self, stream: TcpStream) -> Result<()> {
        // 连接总预算覆盖握手与空闲阶段，生成执行预算在每轮选路后获取。
        let handshake_context = Arc::new(Mutex::new(None));
        let captured_context = Arc::clone(&handshake_context);
        let token = self.token.clone();
        let bearer_token = self.bearer_token.clone();
        let log_token = self.endpoint.request_log_token.clone();
        let native_resume_token = self.native_resume_token.clone();
        let request_id = current_router_request_id();
        let websocket_config = downstream_websocket_config();
        let socket = tokio::time::timeout(
            REQUEST_READ_TIMEOUT,
            accept_hdr_async_with_config(
                WebSocketIngress::new(stream, Arc::clone(&self.request_body_budget)),
                move |request: &WebSocketRequest, mut response: WebSocketResponse| {
                    if request.headers().iter().any(|(name, value)| {
                        value
                            .to_str()
                            .is_ok_and(|value| carries_log_token(name.as_str(), value, &log_token))
                    }) {
                        return Err(websocket_handshake_error(
                            WebSocketStatusCode::FORBIDDEN,
                            "请求日志令牌不可用于 WebSocket 推理",
                        ));
                    }
                    let path = request.uri().path();
                    if !responses_websocket_path(path) {
                        return Err(websocket_handshake_error(
                            WebSocketStatusCode::NOT_FOUND,
                            "Codey 本地路由不支持该 WebSocket 路径",
                        ));
                    }
                    let authorized = match native_inference_path(path) {
                        Some((provided, _)) => {
                            constant_time_eq(provided.as_bytes(), native_resume_token.as_bytes())
                        }
                        None => websocket_request_authorized(request, &token, &bearer_token),
                    };
                    if !authorized {
                        return Err(websocket_handshake_error(
                            WebSocketStatusCode::UNAUTHORIZED,
                            "Codey 本地路由 WebSocket 认证失败",
                        ));
                    }
                    *captured_context
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some(WebSocketRequestContext {
                            headers: websocket_forward_headers(request),
                        });
                    if let Some(request_id) = request_id.as_deref()
                        && let Ok(value) = request_id.parse()
                    {
                        response.headers_mut().insert("x-codey-request-id", value);
                    }
                    response.headers_mut().insert(
                        "openai-beta",
                        HeaderValue::from_static(RESPONSES_WEBSOCKET_BETA),
                    );
                    Ok(response)
                },
                Some(websocket_config),
            ),
        )
        .await
        .context("Codey Responses WebSocket 握手超时")?
        .context("Codey Responses WebSocket 握手失败")?;
        let context = handshake_context
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .context("Codey Responses WebSocket 缺少握手上下文")?;
        let mut downstream = WebSocketResponsesDownstream::with_shared_backoffs(
            BudgetedWebSocket::new(socket),
            Arc::clone(&self.websocket_backoffs),
            Arc::clone(&self.request_body_budget),
            Arc::clone(&self.idle_downstreams),
        );
        downstream.native_history = NativeResponsesHistory::with_cache(
            Arc::clone(&self.native_history_cache),
            &context.headers,
        );

        loop {
            let Some(message) = downstream.next_message().await? else {
                break;
            };
            if downstream.handle_steering_message(&message).await? {
                downstream.write_steering_notifications().await?;
                continue;
            }
            if downstream.handle_idle_response_interrupt(&message)? {
                continue;
            }
            let BudgetedWebSocketMessage {
                message,
                parsed_body,
                body_bytes,
                permit: body_budget_permit,
            } = message;
            downstream.clear_stream_id();
            match message {
                WebSocketMessage::Text(text) => {
                    let mut body = match parsed_body.expect("admitted text must have a JSON result")
                    {
                        Ok(Value::Object(body)) => Value::Object(body),
                        Ok(_) => {
                            downstream
                                .write_error(
                                    400,
                                    "invalid_request_body",
                                    "Responses WebSocket 消息必须是 JSON 对象".to_string(),
                                    None,
                                )
                                .await?;
                            continue;
                        }
                        Err(error) => {
                            downstream
                                .write_error(
                                    400,
                                    "invalid_request_body",
                                    format!("Responses WebSocket 消息不是有效 JSON：{error}"),
                                    None,
                                )
                                .await?;
                            continue;
                        }
                    };
                    let request_body_bytes = Some(body_bytes as u64);
                    drop(text);
                    let message_type = body.as_object_mut().and_then(|body| body.remove("type"));
                    if message_type.as_ref().and_then(Value::as_str) != Some("response.create") {
                        // 仅显示有界的协议标识，不把任意字段内容写入错误信息。
                        let received = match message_type.as_ref() {
                            None => "缺少 type 字段".to_string(),
                            Some(Value::String(value))
                                if !value.is_empty()
                                    && value.len() <= 64
                                    && value.bytes().all(|byte| {
                                        byte.is_ascii_alphanumeric()
                                            || matches!(byte, b'.' | b'_' | b'-')
                                    }) =>
                            {
                                format!("收到事件类型 {value}")
                            }
                            Some(Value::String(_)) => "type 不是有效的事件标识".to_string(),
                            Some(_) => "type 字段必须为字符串".to_string(),
                        };
                        downstream
                            .write_error(
                                400,
                                "unsupported_websocket_message",
                                format!(
                                    "Codey Responses WebSocket 支持 response.create、response.steer 和 response.interrupt；{received}"
                                ),
                                None,
                            )
                            .await?;
                        continue;
                    }
                    let stream_id = match responses_websocket_stream_id(&body) {
                        Ok(stream_id) => stream_id,
                        Err(error) => {
                            downstream
                                .write_error(
                                    400,
                                    "invalid_stream_id",
                                    format!("Responses WebSocket stream_id 无效：{error:#}"),
                                    None,
                                )
                                .await?;
                            continue;
                        }
                    };
                    if body
                        .get("stream")
                        .is_some_and(|stream| stream.as_bool() != Some(true))
                    {
                        downstream
                            .write_error(
                                400,
                                "websocket_stream_required",
                                "Responses WebSocket 的 stream 字段只能省略或设为 true".to_string(),
                                None,
                            )
                            .await?;
                        continue;
                    }
                    if body
                        .get("background")
                        .is_some_and(|background| background.as_bool() != Some(false))
                    {
                        downstream
                            .write_error(
                                400,
                                "websocket_background_unsupported",
                                "Responses WebSocket 不支持 background 模式".to_string(),
                                None,
                            )
                            .await?;
                        continue;
                    }
                    if let Some(body) = body.as_object_mut() {
                        // These are HTTP transport fields. The shared proxy
                        // path restores `stream = true` only for an HTTP/SSE
                        // fallback and never forwards either field over WS.
                        body.remove("stream");
                        body.remove("background");
                    }
                    match downstream
                        .steering
                        .begin_request(&mut body, &self.request_body_budget)
                    {
                        Ok(events) => {
                            for event in events {
                                downstream.write_steering_event(&event).await?;
                            }
                        }
                        Err(error) => {
                            // 这次 create 校验失败，不改变仍在等待工具结果的原响应。
                            let mut event = ResponsesFailure::new(
                                400,
                                "steering_required_input",
                                error.to_string(),
                                None,
                            )
                            .normalized_event();
                            downstream.steering.sequence_response_event(&mut event);
                            downstream
                                .write_text(encode_responses_websocket_event(
                                    &event,
                                    stream_id.as_deref(),
                                )?)
                                .await?;
                            continue;
                        }
                    }
                    downstream.set_stream_id(stream_id);
                    let request = HttpRequest {
                        method: "POST".to_string(),
                        path: "/v1/responses".to_string(),
                        headers: context.headers.clone(),
                        body: Vec::new(),
                        _body_budget_permit: body_budget_permit,
                    };
                    let request_id = Uuid::new_v4().simple().to_string();
                    let result = ROUTER_REQUEST_ID
                        .scope(
                            request_id.clone(),
                            ROUTER_REQUEST_STARTED_AT.scope(
                                Instant::now(),
                                self.proxy_parsed_responses(
                                    request,
                                    body,
                                    None,
                                    request_body_bytes,
                                    ResponsesRequestKind::Create,
                                    &mut downstream,
                                ),
                            ),
                        )
                        .await;
                    downstream.adapted_history.clear_pending();
                    downstream.native_history.clear_pending();
                    // On every exit of the request: a same-turn switch whose target never
                    // completed its response gives back the first account's history.
                    downstream.native_history.settle_account_switch();
                    if let Err(error) = result {
                        if error.is::<CompactionInterrupted>() {
                            downstream.finish_compaction_interrupt().await?;
                            continue;
                        }
                        if error.is::<DownstreamClosed>() {
                            // Reading a Close queues tungstenite's close reply.
                            // Drop the proxy future/upstream before flushing it.
                            let _ = tokio::time::timeout(
                                DOWNSTREAM_WRITE_TIMEOUT,
                                downstream.socket.flush(),
                            )
                            .await;
                            break;
                        }
                        record_router_failure_nonblocking(
                            "local_router_websocket_request_failed",
                            "proxy_local_router_websocket_request",
                            format!("{error:#}"),
                            serde_json::json!({ "requestId": request_id }),
                        );
                        if !downstream.terminal_started {
                            let timeout = is_upstream_timeout_error(&error);
                            downstream
                                .write_error(
                                    if timeout { 504 } else { 502 },
                                    if timeout {
                                        "upstream_timeout"
                                    } else {
                                        "websocket_proxy_failed"
                                    },
                                    format!("Codey 本地路由处理请求失败；请求 ID：{request_id}"),
                                    None,
                                )
                                .await?;
                        }
                    }
                    downstream.write_steering_notifications().await?;
                }
                WebSocketMessage::Ping(payload) => downstream.write_pong(payload).await?,
                WebSocketMessage::Pong(_) => {}
                WebSocketMessage::Close(_) => {
                    // Reading a Close already queued tungstenite's reply; sending
                    // another Close fails with SendAfterClosing. Flush the reply.
                    downstream.upstream.take();
                    let _ =
                        tokio::time::timeout(DOWNSTREAM_WRITE_TIMEOUT, downstream.socket.flush())
                            .await;
                    break;
                }
                WebSocketMessage::Binary(_) | WebSocketMessage::Frame(_) => {
                    downstream
                        .write_error(
                            400,
                            "unsupported_websocket_message",
                            "Codey Responses WebSocket 仅接受 JSON 文本消息".to_string(),
                            None,
                        )
                        .await?;
                }
            }
        }
        Ok(())
    }

    pub(crate) async fn proxy_responses(
        &self,
        mut request: HttpRequest,
        stream: TcpStream,
        request_kind: ResponsesRequestKind,
    ) -> Result<()> {
        let wire_bytes = request.body.len();
        let (encoded_body, precompressed_zstd) = match decode_http_responses_body(
            &mut request,
            &self.request_body_budget,
        )
        .await
        {
            Ok(body) => body,
            Err(error) if error.is::<RequestBodyTooLarge>() => {
                let too_large = error.downcast_ref::<RequestBodyTooLarge>().unwrap();
                record_router_failure_nonblocking(
                    "local_router_request_too_large",
                    "decode_responses_request_body",
                    error.to_string(),
                    json!({"requestId": current_router_request_id(), "wireBytes": wire_bytes,
                            "decodedBytesAtLeast": too_large.bytes, "limitBytes": MAX_REQUEST_BYTES}),
                );
                self.record_rejected_request(
                    &request,
                    request_kind.label(),
                    413,
                    "request_too_large",
                );
                HttpResponsesDownstream::new(stream)
                    .write_error(413, "request_too_large", error.to_string(), None)
                    .await?;
                return Ok(());
            }
            Err(error)
                if error
                    .downcast_ref::<RequestBodyBudgetUnavailable>()
                    .is_some() =>
            {
                let mut downstream = HttpResponsesDownstream::new(stream);
                self.record_rejected_request(
                    &request,
                    request_kind.label(),
                    503,
                    "router_memory_busy",
                );
                downstream
                    .write_error(
                        503,
                        "router_memory_busy",
                        "Codey 本地路由请求缓冲区已满，请稍后重试".to_string(),
                        None,
                    )
                    .await?;
                return Ok(());
            }
            Err(error)
                if error
                    .downcast_ref::<UnsupportedRequestContentEncoding>()
                    .is_some() =>
            {
                let mut downstream = HttpResponsesDownstream::new(stream);
                self.record_rejected_request(
                    &request,
                    request_kind.label(),
                    415,
                    "unsupported_content_encoding",
                );
                downstream
                    .write_error(415, "unsupported_content_encoding", error.to_string(), None)
                    .await?;
                return Ok(());
            }
            Err(error) => {
                let mut downstream = HttpResponsesDownstream::new(stream);
                self.record_rejected_request(
                    &request,
                    request_kind.label(),
                    400,
                    "invalid_request_body",
                );
                downstream
                    .write_error(
                        400,
                        "invalid_request_body",
                        format!("Responses 请求体解码失败：{error:#}"),
                        None,
                    )
                    .await?;
                return Ok(());
            }
        };
        let mut downstream = HttpResponsesDownstream::new(stream);
        let project_native = request_kind == ResponsesRequestKind::Create
            && self
                .snapshot
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .routes
                .values()
                .any(|route| route.protocol == UpstreamProtocol::OpenAiResponses);
        let (encoded_body, parsed_body, mut metadata, body_budget_permit) =
            match inspect_responses_body(
                encoded_body,
                request._body_budget_permit.take(),
                project_native,
            )
            .await
            {
                Ok(parsed) => parsed,
                Err(error) => {
                    self.record_rejected_request(
                        &request,
                        request_kind.label(),
                        500,
                        "request_parse_failed",
                    );
                    downstream
                        .write_error(
                            500,
                            "request_parse_failed",
                            format!("Responses 请求解析任务失败：{error:#}"),
                            None,
                        )
                        .await?;
                    return Ok(());
                }
            };
        request._body_budget_permit = body_budget_permit;
        let body = match parsed_body {
            Ok(body) if body.is_object() => body,
            Ok(_) => {
                self.record_rejected_request(
                    &request,
                    request_kind.label(),
                    400,
                    "invalid_request_body",
                );
                downstream
                    .write_error(
                        400,
                        "invalid_request_body",
                        "Responses 请求体必须是 JSON 对象".to_string(),
                        None,
                    )
                    .await?;
                return Ok(());
            }
            Err(error) => {
                self.record_rejected_request(
                    &request,
                    request_kind.label(),
                    400,
                    "invalid_request_body",
                );
                downstream
                    .write_error(
                        400,
                        "invalid_request_body",
                        format!("Responses 请求体不是有效 JSON：{error}"),
                        None,
                    )
                    .await?;
                return Ok(());
            }
        };
        metadata.precompressed_zstd = precompressed_zstd;
        self.proxy_logged_responses(
            request,
            body,
            Some(encoded_body),
            None,
            metadata,
            request_kind,
            &mut downstream,
        )
        .await
    }

    pub(crate) fn proxy_parsed_responses<D>(
        &self,
        request: HttpRequest,
        body: Value,
        encoded_body: Option<Vec<u8>>,
        request_body_bytes: Option<u64>,
        request_kind: ResponsesRequestKind,
        downstream: &mut D,
    ) -> impl std::future::Future<Output = Result<()>>
    where
        D: ResponsesDownstream + ?Sized,
    {
        self.proxy_logged_responses(
            request,
            body,
            encoded_body,
            request_body_bytes,
            HttpBodyMetadata::default(),
            request_kind,
            downstream,
        )
    }

    #[allow(clippy::too_many_arguments)]
    async fn proxy_logged_responses<D: ResponsesDownstream + ?Sized>(
        &self,
        request: HttpRequest,
        body: Value,
        encoded_body: Option<Vec<u8>>,
        request_body_bytes: Option<u64>,
        metadata: HttpBodyMetadata,
        request_kind: ResponsesRequestKind,
        downstream: &mut D,
    ) -> Result<()> {
        downstream.set_streaming_errors(
            request_kind == ResponsesRequestKind::Create
                && !is_compaction_request(&body, request_kind)
                && body.get("stream").and_then(Value::as_bool).unwrap_or(false),
        );
        let probe = self.request_log.begin(|producer| {
            let request_id = current_router_request_id().unwrap_or_default();
            let (codex_session_id, codex_session_is_parent) = request_log_codex_session(&request);
            let downstream_websocket = downstream.is_websocket();
            let stream_requested = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
            let request_protocol = if downstream_websocket {
                RequestProtocol::WebSocket
            } else if stream_requested {
                RequestProtocol::Sse
            } else {
                RequestProtocol::Http
            };
            let requested_model = body
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let reasoning_effort = body
                .pointer("/reasoning/effort")
                .or_else(|| body.get("reasoning_effort"))
                .and_then(Value::as_str);
            let thinking_budget_tokens = [
                "/thinking/budget_tokens",
                "/thinking/budgetTokens",
                "/thinking_budget_tokens",
                "/thinkingBudgetTokens",
            ]
            .into_iter()
            .find_map(|pointer| body.pointer(pointer).and_then(Value::as_u64));
            producer.begin(RouteRequestLogStart {
                request_id: &request_id,
                started_at: current_router_request_started_at().unwrap_or_else(Instant::now),
                request_protocol,
                request_kind: if request_kind == ResponsesRequestKind::Create
                    && is_compaction_request(&body, request_kind)
                {
                    "responses_compact_v2"
                } else {
                    request_kind.label()
                },
                requested_model,
                reasoning_effort,
                thinking_budget_tokens,
                codex_session_id,
                codex_session_is_parent,
            })
        });
        if probe.is_none() {
            return self
                .dispatch_responses(
                    request,
                    body,
                    encoded_body,
                    metadata,
                    request_kind,
                    downstream,
                )
                .await;
        }
        if let Some(probe) = &probe {
            let requested_model = body
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let snapshot = self
                .snapshot
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            probe.record_request_model(
                requested_model,
                snapshot.request_model_name(requested_model),
            );
            probe.set_subagent(request_is_subagent(&request));
            probe.set_requested_service_tier(body.get("service_tier").and_then(Value::as_str));
            let mut summary = metadata
                .projection
                .as_ref()
                .map(|(summary, _)| *summary)
                .unwrap_or_else(|| RequestBodySummary::from_responses_body(&body, None));
            summary.bytes =
                request_body_bytes.or_else(|| encoded_body.as_ref().map(|body| body.len() as u64));
            probe.record_request_body(summary);
        }
        let _request_log_guard = RouteRequestLogGuard::new(probe.clone());
        let mut observed = ObservedResponsesDownstream::new(downstream, probe);
        self.dispatch_responses(
            request,
            body,
            encoded_body,
            metadata,
            request_kind,
            &mut observed,
        )
        .await
    }

    async fn dispatch_responses<D: ResponsesDownstream + ?Sized>(
        &self,
        request: HttpRequest,
        body: Value,
        encoded_body: Option<Vec<u8>>,
        metadata: HttpBodyMetadata,
        kind: ResponsesRequestKind,
        downstream: &mut D,
    ) -> Result<()> {
        if is_compaction_request(&body, kind) {
            drop(metadata);
            return self
                .proxy_with_compaction_budget(request, body, encoded_body, kind, downstream)
                .await;
        }
        Box::pin(self.proxy_request_inner(request, body, encoded_body, metadata, kind, downstream))
            .await
    }

    pub(crate) fn proxy_parsed_responses_inner<D>(
        &self,
        request: HttpRequest,
        body: Value,
        encoded_body: Option<Vec<u8>>,
        request_kind: ResponsesRequestKind,
        downstream: &mut D,
    ) -> impl std::future::Future<Output = Result<()>>
    where
        D: ResponsesDownstream + ?Sized,
    {
        self.proxy_request_inner(
            request,
            body,
            encoded_body,
            HttpBodyMetadata::default(),
            request_kind,
            downstream,
        )
    }

    async fn proxy_request_inner<D: ResponsesDownstream + ?Sized>(
        &self,
        mut request: HttpRequest,
        mut body: Value,
        mut encoded_body: Option<Vec<u8>>,
        mut metadata: HttpBodyMetadata,
        request_kind: ResponsesRequestKind,
        downstream: &mut D,
    ) -> Result<()> {
        let downstream_websocket = downstream.is_websocket();
        let compacting = is_compaction_request(&body, request_kind);
        if downstream_websocket {
            debug_assert_eq!(request_kind, ResponsesRequestKind::Create);
            body.as_object_mut()
                .expect("validated Responses body must remain an object")
                .remove("stream_id");
            // HTTP/SSE is the deterministic fallback for a downstream WS
            // request, so the shared proxy path always asks an HTTP upstream
            // to stream. `stream_id` is local to the downstream Codex socket
            // and is reattached only to events written back to that socket.
            body.as_object_mut()
                .expect("validated Responses body must remain an object")
                .insert("stream".to_string(), Value::Bool(true));
        }
        let snapshot = Arc::clone(
            &self
                .snapshot
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        let requested_model = body
            .as_object()
            .and_then(|body| body.get("model"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        let decision_probe = downstream
            .request_log_probe()
            .filter(|probe| probe.records_diagnostics())
            .cloned();
        let mut route_decision = crate::route_request_log::RouteDecision {
            settings_revision: snapshot.settings_revision,
            ..Default::default()
        };
        let binding_keys = request_binding_keys(&request);
        let (portable_attempt, previous_binding, previous_failover) = {
            let mut bindings = self
                .bindings
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let attempt = PortableAttempt::acquire_locked(
                &mut bindings,
                &self.bindings,
                &request,
                compacting,
                &snapshot,
            );
            let previous_binding = binding_keys
                .iter()
                .find_map(|key| bindings.routes.get(key))
                .cloned();
            let previous_failover =
                account_failover::committed_by_failover(&bindings, previous_binding.as_ref());
            (attempt, previous_binding, previous_failover)
        };
        let mut portable_attempt = match portable_attempt {
            Ok(attempt) => attempt,
            Err(error) => {
                if let Some(probe) = &decision_probe {
                    route_decision.reason =
                        crate::route_request_log::RouteDecisionReason::PortableHandoffUnavailable;
                    probe.record_route_decision(route_decision);
                }
                return downstream
                    .write_error(
                        409,
                        "portable_compaction_unavailable",
                        error.to_string(),
                        None,
                    )
                    .await;
            }
        };
        let model_was_defaulted = requested_model.is_empty();
        route_decision.defaulted_model = model_was_defaulted;
        let model = if model_was_defaulted {
            snapshot.default_model.trim().to_string()
        } else {
            requested_model
        };
        if model.is_empty() {
            if let Some(probe) = &decision_probe {
                route_decision.reason = crate::route_request_log::RouteDecisionReason::MissingModel;
                probe.record_route_decision(route_decision);
            }
            downstream
                .write_error(
                    400,
                    "model_required",
                    "Responses 请求缺少有效的 model 字段".to_string(),
                    None,
                )
                .await?;
            return Ok(());
        }
        if model_was_defaulted {
            body.as_object_mut()
                .expect("validated Responses body must remain an object")
                .insert("model".to_string(), Value::String(model.clone()));
        }
        let explicit_model_alias = (!model_was_defaulted)
            .then(|| snapshot.active_model_alias(&model))
            .flatten();
        let (route_hint, mut body_mutated) =
            match take_codey_route_metadata(&mut request, &mut body, explicit_model_alias) {
                Ok(extracted) => extracted,
                Err(error) => {
                    if let Some(probe) = &decision_probe {
                        route_decision.reason =
                            crate::route_request_log::RouteDecisionReason::InvalidMetadata;
                        probe.record_route_decision(route_decision);
                    }
                    downstream
                        .write_error(
                            400,
                            "route_metadata_invalid",
                            format!("Codey 线路元数据无效：{error:#}"),
                            None,
                        )
                        .await?;
                    return Ok(());
                }
            };
        body_mutated |= model_was_defaulted;
        let portable_target_metadata = match portable_attempt.as_ref() {
            Some(attempt) => attempt.target_metadata(&snapshot).await,
            None => None,
        };
        if let Some(attempt) = portable_attempt.as_mut() {
            let local =
                (snapshot.portable_handoff_v2 || attempt.plain_only).then_some(LocalHandoff {
                    budget: snapshot.portable_handoff_budget_tokens,
                    token: &self.token,
                });
            if local.is_some()
                && downstream_websocket
                && responses_previous_response_id(&body).is_some()
                && let Some(source) = previous_binding.as_ref()
            {
                // Resolve only a continuation belonging to the ticket's source, on this socket.
                let restored = if ProtocolBridge::from_upstream_protocol(attempt.source.protocol)
                    == ProtocolBridge::NativeResponses
                {
                    let requested = body["model"].take();
                    body["model"] = Value::String(attempt.model.clone());
                    let restored =
                        downstream.restore_native_account_switch_context(source, &mut body);
                    body["model"] = requested;
                    restored
                } else {
                    downstream.prepare_adapted_response_context(&mut body)
                };
                if let Ok(true) = restored {
                    encoded_body = None;
                    body_mutated = true;
                }
            }
            let cache = self
                .portable_history_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .snapshot();
            let mut hot = if let Some(local) = local {
                attempt.prepare_local_handoff(
                    local,
                    &body,
                    &cache,
                    portable_target_metadata.as_ref(),
                    &request._body_budget_permit,
                    &self.request_body_budget,
                )
            } else {
                attempt.prepare_target(
                    &mut body,
                    &cache,
                    portable_target_metadata.as_ref(),
                    &mut request._body_budget_permit,
                    &self.request_body_budget,
                )
            };
            drop(cache);
            let mut path = "hot";
            let mut selected = None;
            let mut local_rejection = None;
            let mut status = match hot {
                TargetPreparation::Local(ref mut response) => {
                    selected = Some(response.take());
                    "local"
                }
                TargetPreparation::Prepared => "prepared",
                TargetPreparation::LocalRejected(reason) => {
                    local_rejection = Some(reason);
                    "rejected"
                }
                TargetPreparation::Rejected => "rejected",
                TargetPreparation::CacheMiss { .. } => "cache_miss",
            };
            let mut unavailable = None;
            if let TargetPreparation::CacheMiss { input_limit } = hot
                && let Some(key) = portable_request_key(&request)
                && let Some(thread) = key.strip_prefix("thread-id:")
            {
                path = "cold";
                let thread = thread.to_owned();
                let (index, home) = self.rollout_recovery_context();
                let (worker, _request_alive) = oneshot::channel::<()>();
                let outcome;
                (body, request._body_budget_permit, outcome) = run_rollout_recovery(
                    body,
                    request._body_budget_permit.take(),
                    move |original| {
                        let home = home
                            .as_deref()
                            .unwrap_or_else(|| crate::codex_config::codex_home());
                        rollout_recovery::recover_for_portable_target(
                            home,
                            &index,
                            &thread,
                            original,
                            || worker.is_closed(),
                        )
                    },
                )
                .await;
                match outcome {
                    rollout_recovery::RolloutRecoveryOutcome::Recovered(restoration) => {
                        if let Some(local) = local {
                            match attempt.select_restored_handoff(
                                local,
                                restoration,
                                input_limit,
                                &request._body_budget_permit,
                                &self.request_body_budget,
                            ) {
                                Ok(response) => selected = Some(response),
                                Err(reason) => {
                                    let window = PortableAttempt::effective_window(
                                        portable_target_metadata.as_ref(),
                                    )
                                    .unwrap_or(input_limit);
                                    local_rejection = Some(
                                        reason.with_reserve(window.saturating_sub(input_limit)),
                                    );
                                }
                            }
                            status = if selected.is_some() {
                                "local"
                            } else {
                                "rejected"
                            };
                        } else if let Some(restored) = attempt.prepare_target_with_restoration(
                            restoration,
                            input_limit,
                            &mut request._body_budget_permit,
                            &self.request_body_budget,
                        ) {
                            body = restored;
                            status = "prepared";
                        } else {
                            status = "rejected";
                        }
                    }
                    rollout_recovery::RolloutRecoveryOutcome::Unavailable(reason) => {
                        unavailable = Some(reason);
                        status = "unavailable";
                    }
                }
            }
            let _ = codey_runtime_core::diagnostic_log::append_diagnostic_log(
                "router.portable_handoff",
                json!({"path":path, "outcome":status, "reason":unavailable, "local_rejection":local_rejection}),
            );
            if let Some(mut response) = selected {
                route_decision.reason =
                    crate::route_request_log::RouteDecisionReason::PortableTargetHandoff;
                route_decision.candidate_count = 1;
                if let Some(probe) = decision_probe {
                    probe.record_route_decision(route_decision);
                }
                if request_kind == ResponsesRequestKind::Compact {
                    response["object"] = "response.compaction".into();
                }
                if downstream_websocket
                    || (request_kind == ResponsesRequestKind::Create && body["stream"] == true)
                {
                    write_local_handoff_as_events(downstream, &response).await?;
                } else {
                    downstream.write_json(200, &response).await?;
                }
                attempt.complete();
                return Ok(());
            }
            if attempt.plain_only {
                let reason = local_rejection
                    .unwrap_or_else(|| handoff_selection::Rejection::new("history_changed", 0));
                attempt.reject_plain(reason);
                return downstream
                    .write_error(409, "portable_handoff_rejected", reason.message(), None)
                    .await;
            }
            if attempt.uses_target {
                body_mutated = true;
                encoded_body = None;
            }
        }
        let subagent_request = request_is_subagent(&request);
        // Resolve against the current binding, but do not replace it until the
        // request passes local cross-route history validation.
        let mut resolved = if let Some(attempt) = &portable_attempt {
            route_decision.reason = if attempt.uses_target {
                crate::route_request_log::RouteDecisionReason::PortableTargetHandoff
            } else {
                crate::route_request_log::RouteDecisionReason::PortableSourceHandoff
            };
            route_decision.candidate_count = 1;
            Ok(RouteSelection {
                provider_id: attempt.route().provider_id.clone(),
                protocol: attempt.route().protocol,
                requested_model: model.clone(),
                route: Arc::clone(attempt.route()),
                upstream_model: attempt.upstream_model().to_string(),
                fallback_reason: None,
            })
        } else {
            snapshot.resolve_request_observed(
                RouteRequest {
                    requested_model: &model,
                    route_hint: route_hint.as_deref(),
                    bound_route: previous_binding
                        .as_ref()
                        .map(|binding| binding.provider_id.as_str()),
                },
                (compacting || decision_probe.is_some()).then_some(&mut route_decision),
            )
        };
        if compacting
            && portable_attempt.is_none()
            && let Ok(selected) = &mut resolved
        {
            account_failover::prefer_compaction_binding(
                &snapshot,
                previous_binding.as_ref(),
                selected,
                &mut route_decision,
            );
        }
        if let Some(probe) = decision_probe {
            probe.record_route_decision(route_decision);
        }
        let resolved = match resolved {
            Ok(resolved) => resolved,
            Err(error) => {
                downstream
                    .write_error(404, "model_not_enabled", format!("{error:#}"), None)
                    .await?;
                return Ok(());
            }
        };
        let mut failover = account_failover::AccountFailover::begin(
            &snapshot,
            &resolved,
            &body,
            compacting,
            portable_attempt.is_some(),
            downstream,
        );
        let route_changed = previous_binding.as_ref().is_some_and(|binding| {
            binding.provider_id != resolved.provider_id
                || (!binding.upstream_model.is_empty()
                    && binding.context_config != Some(resolved.route.context_config))
        });
        if metadata.projection.as_mut().is_some_and(|(_, checks)| {
            failover.wants_full_body() || checks.needs_dom(&resolved, route_changed)
        }) {
            let Some(bytes) = encoded_body.take() else {
                return write_incomplete_projected_body(downstream, &resolved.route).await;
            };
            let (bytes, full, permit) =
                match parse_responses_request_body(bytes, request._body_budget_permit.take()).await
                {
                    Ok(parsed) => parsed,
                    Err(error) => {
                        return downstream
                            .write_error(
                                500,
                                "request_parse_failed",
                                format!("Responses 请求解析任务失败：{error:#}"),
                                Some(&resolved.route),
                            )
                            .await;
                    }
                };
            request._body_budget_permit = permit;
            let mut full = match full {
                Ok(body) => body,
                Err(error) => {
                    return downstream
                        .write_error(
                            400,
                            "invalid_request_body",
                            format!("Responses 请求体不是有效 JSON：{error}"),
                            Some(&resolved.route),
                        )
                        .await;
                }
            };
            // Route resolution may already have defaulted the model and stripped client metadata.
            if body_mutated {
                for key in ["model", "client_metadata"] {
                    if let Some(value) = body.get_mut(key) {
                        full[key] = value.take();
                    }
                }
            }
            body = full;
            encoded_body = Some(bytes);
            metadata.projection = None;
        }
        let (resolved, route_changed) = failover.pre_skip(
            resolved,
            route_changed,
            previous_binding.as_ref(),
            downstream,
            &mut body,
            &mut encoded_body,
            &mut body_mutated,
        );
        // Release the separately budgeted wire frame as soon as the destination is known.
        if metadata.precompressed_zstd.is_some()
            && (body_mutated
                || model != resolved.upstream_model
                || resolved.protocol != UpstreamProtocol::OpenAiResponses
                || resolved.route.plugin_transport.is_some()
                || !resolved.route.upstream_url.as_ref().is_ok_and(|url| {
                    reqwest::Url::parse(url).is_ok_and(|url| is_chatgpt_codex_turn(&url))
                }))
        {
            metadata.precompressed_zstd = None;
        }
        let replays_official_history = route_changed
            && !failover.is_auto()
            && previous_binding.as_ref().is_some_and(|binding| {
                binding.can_replay_official_history(
                    &snapshot,
                    &resolved.route,
                    &resolved.upstream_model,
                )
            });
        // A return from automatic failover uses the destination's issuer history.
        let leaving_failover = replays_official_history && previous_failover;
        let official_account_switch = replays_official_history && !previous_failover;
        let verify_replay = snapshot.portable_handoff_v2
            && (official_account_switch
                || (!compacting
                    && previous_binding.as_ref().is_some_and(|binding| {
                        binding.provider_id == resolved.provider_id
                            && binding.context_config == Some(resolved.route.context_config)
                            && !model_id::equal(&binding.upstream_model, &resolved.upstream_model)
                    })));
        if model != resolved.upstream_model {
            body.as_object_mut()
                .expect("validated Responses body must remain an object")
                .insert(
                    "model".to_string(),
                    Value::String(resolved.upstream_model.clone()),
                );
            body_mutated = true;
        }
        let bridge = ProtocolBridge::from_upstream_protocol(resolved.protocol);
        // 原生 Responses 上游可能为模型保留 `collaboration` 命名空间并逐字校验 schema，
        // 先改到空闲的普通命名空间，归一化和摘标记才不会再动到保留 schema；
        // 回包由 COLLABORATION_ALIAS 还原。
        let collaboration_alias = (bridge == ProtocolBridge::NativeResponses)
            .then(|| alias_reserved_collaboration_namespace(&mut body))
            .flatten();
        if collaboration_alias.is_some() {
            body_mutated = true;
            encoded_body = None;
        }
        // 没能改名的请求里 `collaboration` 仍是保留名，其内部 schema 必须逐字保留。
        let collaboration_reserved = bridge == ProtocolBridge::NativeResponses
            && body_has_reserved_collaboration_namespace(&body);
        if bridge == ProtocolBridge::NativeResponses
            && !resolved.route.official_account
            && normalize_responses_tool_parameter_roots(&mut body)
        {
            body_mutated = true;
            encoded_body = None;
        }
        // 官方上游看到协作工具的加密标记就会把任务正文换成只有它能解开的令牌，
        // 第三方子代理线路没有该密钥。摘掉标记让正文以明文返回，跨线路派发才能送达。
        if strip_collaboration_message_encryption(
            &mut body,
            resolved.route.official_account || collaboration_reserved,
        ) {
            body_mutated = true;
            encoded_body = None;
        }
        let stream_requested = body
            .as_object()
            .and_then(|body| body.get("stream"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if let Some(probe) = downstream.request_log_probe() {
            probe.set_request_protocol(if downstream_websocket {
                RequestProtocol::WebSocket
            } else if stream_requested {
                RequestProtocol::Sse
            } else {
                RequestProtocol::Http
            });
            if let Some(reason) = resolved.fallback_reason.as_deref() {
                probe.mark_fallback(reason);
            }
        }
        if let Some(probe) = downstream.request_log_probe() {
            probe.resolve_route(
                &resolved.provider_id,
                &resolved.route.route_name,
                resolved
                    .route
                    .official_auth
                    .as_ref()
                    .map(|auth| auth.account_id.as_str()),
                &resolved.requested_model,
                &resolved.upstream_model,
                &resolved.route.upstream_authority,
                bridge.upstream_protocol().label(),
                bridge.label(),
                subagent_request,
            );
        }
        let native_compaction = compacting
            && portable_attempt.is_none()
            && resolved.route.supports_remote_compaction
            && bridge == ProtocolBridge::NativeResponses;
        // 先确定跳过冷却账号后的实际线路，再为该身份保存完整输入。
        let portable_checkpoint = if native_compaction {
            portable_request_key(&request).and_then(|key| {
                let cache = self
                    .portable_history_cache
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .snapshot();
                cache.capture(&key, &resolved.route, &resolved.upstream_model, &body)
            })
        } else {
            None
        };
        let compaction_phase = match portable_attempt.as_ref() {
            Some(attempt) if attempt.uses_target => GatewayCompactionPhase::TargetRouteHandoff,
            Some(_) => GatewayCompactionPhase::SourceRouteHandoff,
            None => GatewayCompactionPhase::GatewaySummary,
        };
        match restore_codey_compaction_summaries(&mut body) {
            Ok(true) => {
                body_mutated = true;
                encoded_body = None;
            }
            Ok(false) => {}
            Err(error) => {
                return downstream
                    .write_error(
                        400,
                        "context_not_portable",
                        error.to_string(),
                        Some(&resolved.route),
                    )
                    .await;
            }
        }
        if compacting && !native_compaction {
            let preferred_target = portable_target_metadata.as_ref().filter(|_| {
                portable_attempt
                    .as_ref()
                    .is_some_and(|attempt| attempt.uses_target)
            });
            let loaded_metadata;
            let model_metadata = if let Some(target_metadata) = preferred_target {
                Some(target_metadata)
            } else {
                loaded_metadata = load_runtime_context_metadata().await;
                gateway_compaction_model_metadata(
                    &loaded_metadata,
                    &resolved.provider_id,
                    &resolved.upstream_model,
                )
            };
            if let Err(error) = gateway_compaction_output_budget(&body, model_metadata)
                .and_then(|budget| prepare_gateway_compaction(&mut body, budget))
            {
                return downstream
                    .write_error(
                        400,
                        "unsupported_responses_payload",
                        error.to_string(),
                        Some(&resolved.route),
                    )
                    .await;
            }
            body_mutated = true;
            encoded_body = None;
        }
        if bridge != ProtocolBridge::NativeResponses
            && let Err(error) = validate_portable_context(&body)
        {
            return downstream
                .write_error(
                    400,
                    "context_not_portable",
                    error.to_string(),
                    Some(&resolved.route),
                )
                .await;
        }
        downstream.select_route(&resolved.route);
        let mut history_expanded = false;
        if bridge != ProtocolBridge::NativeResponses {
            match downstream.prepare_adapted_response_context(&mut body) {
                Ok(expanded) => history_expanded = expanded,
                Err(error) => {
                    if error.is::<MissingResponseHistory>() {
                        return write_missing_response_history(
                            downstream,
                            &error,
                            &resolved.route,
                            "restore_adapted_response_history",
                        )
                        .await;
                    }
                    downstream
                        .write_error(
                            413,
                            "context_budget_exceeded",
                            error.to_string(),
                            Some(&resolved.route),
                        )
                        .await?;
                    return Ok(());
                }
            }
        }
        let restoring_adapted_history = bridge == ProtocolBridge::NativeResponses
            && has_codey_synthetic_previous_response_id(&body);
        if restoring_adapted_history {
            match downstream.prepare_adapted_response_context(&mut body) {
                Ok(true) => {}
                Err(error) if error.is::<MissingResponseHistory>() => {
                    return write_missing_response_history(
                        downstream,
                        &error,
                        &resolved.route,
                        "restore_adapted_response_history",
                    )
                    .await;
                }
                _ => {
                    return downstream
                        .write_error(
                            400,
                            "context_not_portable",
                            "无法恢复旧线路的会话历史，请重新发送完整上下文；未删除历史引用".into(),
                            Some(&resolved.route),
                        )
                        .await;
                }
            }
            history_expanded = true;
            body_mutated = true;
            // Expansion changed the input too; do not reuse its original raw
            // JSON slice, which would contain only the latest delta.
            encoded_body = None;
            // 展开恢复的历史里仍带着 Codex 侧的 `collaboration` 调用与工具声明，
            // 与请求初次改名后的命名空间保持一致。
            if collaboration_alias
                .as_ref()
                .is_some_and(|alias| alias.alias_history(&mut body))
            {
                encoded_body = None;
            }
            if !resolved.route.official_account {
                normalize_responses_tool_parameter_roots(&mut body);
            }
        }
        if history_expanded {
            match restore_codey_compaction_summaries(&mut body) {
                Ok(true) => {
                    body_mutated = true;
                    encoded_body = None;
                }
                Ok(false) => {}
                Err(error) => {
                    return downstream
                        .write_error(
                            400,
                            "context_not_portable",
                            error.to_string(),
                            Some(&resolved.route),
                        )
                        .await;
                }
            }
        }
        if official_account_switch || leaving_failover {
            match downstream.restore_native_account_switch_context(
                previous_binding.as_ref().expect("validated source binding"),
                &mut body,
            ) {
                Ok(true) => {
                    body_mutated = true;
                    encoded_body = None;
                }
                Ok(false) => {}
                Err(error) => {
                    if leaving_failover {
                        account_failover::record_return_blocked(downstream, &resolved);
                    }
                    return downstream
                        .write_error(
                            400,
                            "context_not_portable",
                            error.to_string(),
                            Some(&resolved.route),
                        )
                        .await;
                }
            }
        }
        let returning_from_official_failover = route_changed
            && previous_failover
            && resolved.route.official_account
            && previous_binding.as_ref().is_some_and(|binding| {
                snapshot
                    .routes
                    .get(&binding.provider_id)
                    .is_some_and(|source| source.official_account)
            });
        let validate_switched_context = if official_account_switch {
            validate_official_account_switch_context
        } else if leaving_failover
            || returning_from_official_failover
            || (failover.is_auto() && resolved.route.official_account)
        {
            validate_official_failover_context
        } else {
            validate_cross_route_context
        };
        if bridge == ProtocolBridge::NativeResponses
            && route_changed
            && let Err(error) = validate_switched_context(&body)
        {
            if leaving_failover {
                account_failover::record_return_blocked(downstream, &resolved);
            }
            return downstream
                .write_error(
                    400,
                    "context_not_portable",
                    error.to_string(),
                    Some(&resolved.route),
                )
                .await;
        }
        // Only a full, restored request can establish portability. An unresolved
        // previous_response_id carries history that is absent from this input.
        let history_portable = portable_compaction::resolved_history_portability(&body);
        let incremental_history = responses_previous_response_id(&body).is_some();
        let observed_history = (snapshot.portable_handoff_v2 && !compacting).then(|| {
            metadata.projection.as_ref().map_or_else(
                || {
                    (
                        handoff_selection::history_text_bytes(&body["input"]),
                        !handoff_selection::selectable_history(
                            input_items(&body),
                            incremental_history,
                        ),
                    )
                },
                |(_, checks)| (checks.history_text_bytes, checks.handoff_unsupported),
            )
        });
        let discard_opaque_reasoning =
            (route_changed && !official_account_switch) || restoring_adapted_history;
        let own_only = resolved.route.official_account
            && !restoring_adapted_history
            && ((failover.is_auto() && route_changed) || leaving_failover);
        if bridge == ProtocolBridge::NativeResponses {
            if account_ciphertext::filter(&mut body, &resolved.route, own_only) {
                body_mutated = true;
                encoded_body = None;
            }
            if prepare_native_responses_body(
                &mut body,
                resolved.route.official_account,
                compacting,
                discard_opaque_reasoning && !own_only,
                None,
            ) {
                body_mutated = true;
                encoded_body = None;
            }
        } else {
            // 历史恢复完成后检查密文任务，避免转换时静默丢失正文。
            if let Err(error) = validate_adapted_agent_payloads(&body) {
                return downstream
                    .write_error(
                        400,
                        "context_not_portable",
                        error.to_string(),
                        Some(&resolved.route),
                    )
                    .await;
            }
            // 第三方线路写入该字段的明文任务仍恢复为可见文本。
            // encoded_body 在非原生线路上只作为大请求异步转换的体积标记，正文本身
            // 以转换结果为准，保留它可以让超大请求继续走异步转换。
            if normalize_encrypted_agent_payloads(&mut body) {
                body_mutated = true;
            }
        }
        let force_upstream_stream = should_force_upstream_streaming(
            bridge,
            request_kind,
            downstream_websocket,
            stream_requested,
        );
        if force_upstream_stream {
            body.as_object_mut()
                .expect("validated Responses body must remain an object")
                .insert("stream".to_string(), Value::Bool(true));
            body_mutated = true;
        }
        let compact_endpoint_compat = native_compaction
            && request_kind == ResponsesRequestKind::Create
            && !resolved.route.official_account
            && resolved.route.remote_compaction_protocol
                == crate::config::RemoteCompactionProtocol::CompactEndpoint;
        let upstream_url = match (request_kind, compact_endpoint_compat) {
            (ResponsesRequestKind::Compact, _) if native_compaction => {
                &resolved.route.upstream_compact_url
            }
            (_, true) => &resolved.route.upstream_compact_url,
            _ => &resolved.route.upstream_url,
        };
        let upstream_url = match upstream_url {
            Ok(upstream_url) => upstream_url.as_str(),
            Err(error) => {
                downstream
                    .write_error(
                        502,
                        "route_configuration_error",
                        format!("线路「{}」的 {error}", route_display_name(&resolved.route)),
                        Some(&resolved.route),
                    )
                    .await?;
                return Ok(());
            }
        };
        let replay_reasoning_summary =
            resolved
                .route
                .should_replay_reasoning_text(bridge, request_kind, compacting);
        // Chat 转换只保留 reasoning_text，summary 会在转换时消失。DeepSeek
        // 要在首次发送时带上摘要，所以先写回明文。这里不丢弃 encoded_body：
        // 非原生线路只拿它判断是否把转换放到阻塞线程，正文以转换结果为准。
        if bridge == ProtocolBridge::ResponsesToChatCompletions
            && replay_reasoning_summary
            && restore_reasoning_text_from_summary(&mut body)
        {
            body_mutated = true;
        }
        // Codex 不发送输出上限。高推理强度在 Claude 网关上会变成超过 8192 的思考预算，
        // 三种协议都会因此被拒。只在客户端省略该字段时按模型补上；输出预留仍只缩减上下文。
        if !compacting
            && !resolved.route.official_account
            && ensure_omitted_reasoning_output_limit(&mut body, bridge)
        {
            // 原生透传的顶层改写包含输出上限，原始字节仍可复用。
            body_mutated = true;
        }
        let PreparedProtocolRequest {
            body: mut upstream_body,
            tool_bridge,
            chat_reasoning_summaries,
            anthropic_context_1m,
        } = match PreparedProtocolRequest::prepare(
            body,
            bridge,
            &resolved.route,
            upstream_url,
            &mut encoded_body,
            &mut body_mutated,
            &mut request._body_budget_permit,
        )
        .await
        {
            Ok(prepared) => prepared,
            Err(error) => {
                return downstream
                    .write_error(
                        error.status,
                        error.code,
                        error.message,
                        Some(&resolved.route),
                    )
                    .await;
            }
        };
        let mut official_permit = match self.admit_official(&resolved.route, downstream).await {
            Ok(permit) => Some(permit),
            Err(error) if error.is::<AdmissionEnded>() => return Ok(()),
            Err(error) => return Err(error),
        };
        let mut headers = match self
            .prepare_upstream_request_headers(&request, &resolved.route)
            .await
        {
            Ok(headers) => headers,
            Err((status, code, message)) => {
                downstream
                    .write_error(status, code, message, Some(&resolved.route))
                    .await?;
                return Ok(());
            }
        };
        if failover.isolate_turn_state(&resolved.route, &mut headers, &mut upstream_body) {
            body_mutated = true;
        }
        // 请求体的模型名已还原为上游模型名，路由提示头里的模型名必须保持一致；
        // HTTP、WebSocket 握手和压缩请求共用这份头。
        align_routing_hint_model(&mut headers, &resolved.upstream_model);
        if anthropic_context_1m {
            if let Some(model) = upstream_body.get("model").and_then(Value::as_str) {
                let model = model.to_string();
                align_routing_hint_model(&mut headers, &model);
            }
            ensure_anthropic_context_1m_beta(&mut headers);
        }
        // Ordinary requests commit after compatibility, conversion and credentials
        // pass local checks. Native compaction waits for validated complete delivery;
        // pending or rejected compaction must keep the original route identity.
        // 自动复核是独立请求，复用主会话标识时也不能更改主会话的线路。
        let auto_review_request =
            model_id::equal(&resolved.upstream_model, CODEX_AUTO_REVIEW_MODEL)
                || resolved.fallback_reason.as_deref() == Some("auto_review_misc_model");
        let mut native_compaction_binding = None;
        if !auto_review_request && portable_attempt.is_none() {
            let refresh_session_binding = !subagent_request
                && incoming_header(&request, "x-codex-parent-thread-id").is_none()
                && (route_hint.is_some() || incoming_header(&request, "thread-id").is_none());
            if failover.defers_binding(refresh_session_binding)
                || native_compaction
                || verify_replay
            {
                native_compaction_binding = Some(PendingNativeCompactionBinding::prepare(
                    &self.bindings,
                    &binding_keys,
                    &resolved,
                    refresh_session_binding,
                ));
            } else {
                let mut bindings = self
                    .bindings
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                bindings.remember_with_handoff_size(
                    &binding_keys,
                    &resolved,
                    refresh_session_binding,
                    false,
                    history_portable,
                    observed_history,
                    incremental_history,
                );
            }
        }
        let cache_key_deleted = resolved
            .route
            .upstream_headers
            .as_ref()
            .is_ok_and(|overrides| {
                [PROMPT_CACHE_KEY_HEADER, PROMPT_CACHE_KEY_COMPAT_HEADER]
                    .iter()
                    .any(|name| overrides.get(*name).is_some_and(HeaderValue::is_empty))
            });
        if bridge == ProtocolBridge::NativeResponses && !cache_key_deleted {
            ensure_native_prompt_cache_key(
                &mut headers,
                &upstream_body,
                &resolved.provider_id,
                upstream_url,
                &resolved.upstream_model,
            );
        }
        let mut lifecycle = request_lifecycle(
            &headers,
            &resolved,
            bridge,
            request_kind,
            stream_requested,
            subagent_request,
        );
        let mut observed = LifecycleDownstream {
            inner: downstream,
            status: None,
            error: None,
        };
        let mut replay_history_rejected = false;
        // 重试只留下还没写进首次请求的摘要。没有摘要时不保留这份列表。
        let chat_reasoning_summaries = (matches!(
            bridge,
            ProtocolBridge::NativeResponses | ProtocolBridge::ResponsesToChatCompletions
        ) && request_kind == ResponsesRequestKind::Create
            && !compacting
            && !resolved.route.official_account
            && chat_reasoning_summaries.iter().any(Option::is_some))
        .then_some(chat_reasoning_summaries);
        let issuer =
            account_ciphertext::Issuer::of(&resolved.route, compacting, failover.is_auto());
        // Box the large delivery future to bound stack use while the scopes retain
        // ownership and drop it with their task-local values installed on cancellation.
        let (result, stream_failure) = account_cooldown::scoping_sse(
            Arc::clone(&resolved.route),
            resolved.upstream_model.clone(),
            account_ciphertext::issuing(issuer, COLLABORATION_ALIAS.scope(collaboration_alias.clone(), CURRENT_LIFECYCLE_FAILURE.scope(std::cell::RefCell::new(None), Box::pin(async {
        let result: Result<()> = async {
        let downstream = &mut observed;
        // Every downstream socket owns its upstream WebSocket cache. Subagents
        // therefore keep incremental `previous_response_id` state on their own
        // upstream connection without sharing the main agent's connection.
        if downstream_websocket
            && request_kind == ResponsesRequestKind::Create
            && stream_requested
            && bridge == ProtocolBridge::NativeResponses
        {
            let mut native_history_restored = false;
            // Lifecycle plugins need response headers, so they skip this
            // attempt. Continuation history is staged on the HTTP fallback.
            // Grok 回包要改工具名和整数参数，不能走原样透传的上游 WebSocket。
            // 历史仍由下面的 HTTP 回退展开。
            if !compacting
                && !lifecycle.is_active()
                && !resolved.route.needs_xai_compat(&resolved.upstream_model)
            {
                let had_previous_response =
                    responses_previous_response_id(&upstream_body).is_some();
                if resolved.route.uses_siwc() {
                    // WS 净化可能在连接失败前已改写正文；回退时不能复用原始字节。
                    body_mutated = true;
                    encoded_body = None;
                }
                let websocket_attempt = failover
                    .websocket(
                        downstream,
                        &resolved,
                        &headers,
                        &mut upstream_body,
                        discard_opaque_reasoning,
                        account_failover::Retry { server: self, request: &request, permit: &mut official_permit, stream_requested, subagent: subagent_request },
                    )
                    .await?;
                let fallback_reason = match websocket_attempt {
                    UpstreamWebSocketAttempt::Completed => return Ok(()),
                    UpstreamWebSocketAttempt::UseHttp(reason) => reason,
                };
                let expanded_during_ws = had_previous_response
                    && responses_previous_response_id(&upstream_body).is_none();
                if matches!(
                    fallback_reason,
                    "websocket_persisted_context_rejected"
                        | "websocket_encrypted_reasoning_rejected"
                        | "websocket_message_too_big"
                ) || expanded_during_ws
                {
                    // 重连可能已展开历史；同轮恢复也必须按恢复后的 HTTP 正文重新编码。
                    body_mutated = true;
                    encoded_body = None;
                }
                if expanded_during_ws {
                    native_history_restored = true;
                }
                if resolved.route.supports_websockets
                    && let Some(probe) = downstream.request_log_probe()
                {
                    probe.mark_fallback(fallback_reason);
                }
            }
            match downstream.prepare_native_http_fallback(
                &resolved.route,
                &headers,
                &mut upstream_body,
            ) {
                Ok(true) => {
                    native_history_restored = true;
                    body_mutated = true;
                    encoded_body = None;
                }
                Ok(false) => {}
                Err(error) => {
                    if error.is::<MissingResponseHistory>() {
                        // 此时尚未生成，或上游已明确拒绝且没有执行迹象。
                        return write_missing_response_history(
                            downstream,
                            &error,
                            &resolved.route,
                            "restore_native_response_history",
                        )
                        .await;
                    }
                    record_router_failure_nonblocking(
                        "local_router_context_not_recoverable",
                        "restore_native_response_history",
                        error.to_string(),
                        json!({"requestId": current_router_request_id(), "routeId": resolved.route.provider_id}),
                    );
                    return downstream
                        .write_error(
                            400,
                            "context_not_recoverable",
                            error.to_string(),
                            Some(&resolved.route),
                        )
                        .await;
                }
            }
            // `generate` 是 Responses WebSocket 的传输层字段:false 表示预热
            // 请求,只暂存上下文换取续接用的 response_id,不要求产出内容。
            // HTTP Responses 不认识该参数,剥掉再发又会把预热变成一次真实
            // 生成,所以回退 HTTP 时由本地应答空响应;其他取值只剥除字段。
            // 应答的 response_id 沿用上游形态:已暂存的历史记在这个 id 下,
            // 客户端续接时由原生历史展开;resp_codey_ 前缀会误触发旧线路
            // 历史恢复,不能用。
            match upstream_body
                .as_object_mut()
                .and_then(|object| object.remove("generate"))
            {
                Some(Value::Bool(false)) => {
                    let model = upstream_body
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or(resolved.upstream_model.as_str());
                    let response = json!({
                        "id": format!("resp_{}", Uuid::new_v4().simple()),
                        "object": "response",
                        "status": "completed",
                        "model": model,
                        "output": [],
                        "usage": {"input_tokens":0,"output_tokens":0,"total_tokens":0},
                    });
                    return downstream.write_json(200, &response).await;
                }
                Some(_) => {
                    body_mutated = true;
                    encoded_body = None;
                }
                None => {}
            }
            // Only re-validate and re-normalize when WS reconnection or HTTP
            // fallback actually expanded history onto `upstream_body`.
            if native_history_restored {
                match restore_codey_compaction_summaries(&mut upstream_body) {
                    Ok(true) => {
                        body_mutated = true;
                        encoded_body = None;
                    }
                    Ok(false) => {}
                    Err(error) => {
                        return downstream
                            .write_error(
                                400,
                                "context_not_portable",
                                error.to_string(),
                                Some(&resolved.route),
                            )
                            .await;
                    }
                }
                if route_changed && let Err(error) = validate_switched_context(&upstream_body) {
                    return downstream
                        .write_error(
                            400,
                            "context_not_portable",
                            error.to_string(),
                            Some(&resolved.route),
                        )
                        .await;
                }
                if !resolved.route.official_account
                    && normalize_responses_tool_parameter_roots(&mut upstream_body)
                {
                    body_mutated = true;
                    encoded_body = None;
                }
                if prepare_native_responses_body(
                    &mut upstream_body,
                    resolved.route.official_account,
                    compacting,
                    discard_opaque_reasoning,
                    collaboration_alias.as_ref(),
                ) {
                    body_mutated = true;
                    encoded_body = None;
                }
                if account_ciphertext::filter(&mut upstream_body, &resolved.route, false) {
                    body_mutated = true;
                    encoded_body = None;
                }
            }
        }
        // 原生请求可能刚被 WebSocket 回退展开，摘要要在这份最终正文上还原。
        // Chat 已在转换前还原；转换后的 messages 里没有 summary，再扫一次没有结果。
        if bridge == ProtocolBridge::NativeResponses
            && replay_reasoning_summary
            && restore_reasoning_text_from_summary(&mut upstream_body)
        {
            body_mutated = true;
            encoded_body = None;
        }
        if compact_endpoint_compat {
            if let Err(error) = adapt_compaction_trigger_to_compact(&mut upstream_body) {
                return downstream
                    .write_error(
                        400,
                        "unsupported_compaction_payload",
                        error.to_string(),
                        Some(&resolved.route),
                    )
                    .await;
            }
            body_mutated = true;
            encoded_body = None;
            headers.insert(
                reqwest::header::ACCEPT,
                HeaderValue::from_static("application/json"),
            );
            if let Some(probe) = downstream.request_log_probe() {
                probe.mark_fallback("compaction_compact_endpoint");
            }
        }
        let xai_response_fix = if !compacting
            && bridge == ProtocolBridge::NativeResponses
            && !resolved.route.official_account
            && resolved.route.needs_xai_compat(&resolved.upstream_model)
        {
            match prepare_xai_native_request(&mut upstream_body) {
                Ok(prepared) => {
                    if prepared.request_changed {
                        body_mutated = true;
                        encoded_body = None;
                    }
                    Some(prepared.response)
                }
                Err(error) => {
                    return downstream
                        .write_error(
                            400,
                            "unsupported_responses_payload",
                            format!(
                                "线路「{}」发往 Grok 前无法整理请求：{error:#}",
                                route_display_name(&resolved.route)
                            ),
                            Some(&resolved.route),
                        )
                        .await;
                }
            }
        } else {
            None
        };
        // SIWC 直连只接受公开 Responses 字段：续接状态、采样参数和托管工具
        // 在这里剥掉。净化改写正文就必须整段重编码，透传字节里残留的字段
        // 不能再发出去。
        if resolved.route.uses_siwc() {
            match sanitize_siwc_responses_request(&mut upstream_body) {
                Ok(true) => {
                    body_mutated = true;
                    encoded_body = None;
                }
                Ok(false) => {}
                Err(error) => return downstream.write_error(
                    400,
                    "siwc_unsupported_agent_message",
                    error.to_string(),
                    Some(&resolved.route),
                ).await,
            }
        }
        let upstream_stream_requested = upstream_body
            .get("stream")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        // insert 保证只有一个 content-type（线路覆盖可能已写入）；在 .headers() 之后
        // 用 .header() 会追加重复值。只在 HTTP 请求上设置，上游 WebSocket 握手已在
        // 此前发起，不携带 content-type。
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        let upstream_client = match self.upstream_client(&resolved.route).await {
            Ok(client) => client,
            Err(message) => {
                return downstream
                    .write_error(
                        502,
                        "route_configuration_error",
                        message,
                        Some(&resolved.route),
                    )
                    .await;
            }
        };
        let encoding = RequestEncoding {
            bridge,
            requested_model: &model,
            upstream_model: &resolved.upstream_model,
            body_mutated,
        };
        if metadata.projection.is_some()
            && (encoded_body.is_none() || bridge != ProtocolBridge::NativeResponses)
        {
            return write_incomplete_projected_body(downstream, &resolved.route).await;
        }
        let precompressed_zstd = metadata.take_wire_zstd(&encoding, encoded_body.is_some());
        let projected_summary = metadata.projection.take().map(|(summary, _)| summary);
        let encoded = encoding.encode(
            &mut request, upstream_body, encoded_body.take(),
            downstream.request_log_probe().filter(|_| projected_summary.is_none()),
        ).await?;
        if let (Some(mut summary), Some(probe)) = (projected_summary, downstream.request_log_probe()) {
            summary.bytes = Some(encoded.body.len() as u64);
            probe.record_upstream_body(summary);
        }
        let execution = HttpExecution {
            server: self,
            resolved: &resolved,
            bridge,
            request_kind,
            compacting,
            native_compaction,
            compaction_phase,
            upstream_url,
            upstream_stream_requested,
        };
        let Some((received, failover_route)) = failover.send(
            &execution, downstream, &mut lifecycle, &upstream_client, &mut headers, HttpPayload { plain: encoded, precompressed_zstd },
            chat_reasoning_summaries.unwrap_or_default(),
            account_failover::Retry { server: self, request: &request, permit: &mut official_permit, stream_requested, subagent: subagent_request },
        ).await? else {
            return Ok(());
        };
        if verify_replay
            && let ReceivedHttpResponse::Rejected { head, body } = &received
            && (400..500).contains(&head.status)
            && let Ok(error) = serde_json::from_slice::<Value>(body) {
            replay_history_rejected = is_context_length_error(&error)
                || matches!(error.pointer("/error/code").and_then(Value::as_str),
                    Some("invalid_encrypted_content" | "invalid_encrypted_output"));
        }
        let portable_checkpoint = if native_compaction && failover_route.is_some() {
            failover.take_compaction_checkpoint()
        } else {
            portable_checkpoint
        };
        ResponseDelivery {
            resolved: failover_route.as_ref().unwrap_or(&resolved),
            bridge,
            request_kind,
            stream_requested,
            compacting,
            native_compaction,
            compact_endpoint_compat,
            compaction_phase,
            tool_bridge: &tool_bridge,
        }.deliver(
            downstream, received, portable_attempt.as_mut(),
            portable_checkpoint.map(|checkpoint| (checkpoint, Arc::clone(&self.portable_history_cache))),
            xai_response_fix,
        ).await
        }.await;
        (result, CURRENT_LIFECYCLE_FAILURE.with(|failure| failure.borrow_mut().take()))
        }))))).await;
        if let Some((status, code)) = stream_failure {
            observed.status = Some(status);
            observed.error = Some(code);
        }
        let result = match result {
            Err(error) if error.is::<crate::codey_plugins::lifecycle::LifecycleError>() => {
                let error = error
                    .downcast::<crate::codey_plugins::lifecycle::LifecycleError>()
                    .expect("checked lifecycle error type");
                observed
                    .write_error(
                        error.status,
                        &error.code,
                        error.message,
                        Some(&resolved.route),
                    )
                    .await
            }
            result => result,
        };
        observed.finish(&mut lifecycle, &result);
        if result.is_ok()
            && observed.error.is_none()
            && observed
                .status
                .is_some_and(|status| (200..300).contains(&status))
            && let Some(binding) = native_compaction_binding.take()
        {
            failover.commit_binding(
                binding,
                &resolved,
                native_compaction,
                history_portable,
                observed_history,
                incremental_history,
                &self.bindings,
                &binding_keys,
            );
        } else if native_compaction_binding.is_some()
            && verify_replay
            && !failover.switched()
            && (replay_history_rejected
                || matches!(
                    observed.error.as_deref(),
                    Some(
                        "invalid_encrypted_content"
                            | "invalid_encrypted_output"
                            | "context_length_exceeded"
                    )
                ))
            && let (Some(source), Some(key)) = (&previous_binding, portable_request_key(&request))
        {
            let mut bindings = self
                .bindings
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if bindings
                .routes
                .get(&key)
                .is_some_and(|b| b.generation == source.generation)
            {
                bindings
                    .handoff_history
                    .entry(key)
                    .or_default()
                    .rejected_target = Some(handoff_selection::HandoffTarget::new(
                    &resolved.route,
                    &resolved.upstream_model,
                ));
            }
        }
        result
    }
}

async fn write_incomplete_projected_body<D: ResponsesDownstream + ?Sized>(
    downstream: &mut D,
    route: &RouteTarget,
) -> Result<()> {
    downstream
        .write_error(
            500,
            "request_body_unavailable",
            "无法从路由元数据重建完整的 Responses 请求体".into(),
            Some(route),
        )
        .await
}

fn format_header_map(
    headers: &reqwest::header::HeaderMap,
    redact_response_cookies: bool,
) -> String {
    let mut output = String::new();
    for (index, (name, value)) in headers.iter().enumerate() {
        if index > 0 {
            output.push('\n');
        }
        let sensitive = value.is_sensitive()
            || is_sensitive_upstream_header(name.as_str())
            || (redact_response_cookies && is_sensitive_upstream_response_header(name.as_str()));
        output.push_str(name.as_str());
        output.push_str(": ");
        output.push_str(if sensitive {
            "[REDACTED]"
        } else {
            value.to_str().unwrap_or("<binary>")
        });
    }
    output
}

pub(crate) fn format_upstream_headers(headers: &reqwest::header::HeaderMap) -> String {
    format_header_map(headers, false)
}

/// 上游响应头的日志文本。沿用请求头的脱敏规则，并额外隐藏响应侧的
/// 会话 Cookie。
pub(crate) fn format_upstream_response_headers(headers: &reqwest::header::HeaderMap) -> String {
    format_header_map(headers, true)
}

fn is_sensitive_upstream_response_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("set-cookie") || name.eq_ignore_ascii_case("set-cookie2")
}

/// 发往上游前找不到续接历史。Codex 收到这个裸错误会丢弃响应链并重发完整输入。
async fn write_missing_response_history<D>(
    downstream: &mut D,
    error: &anyhow::Error,
    route: &RouteTarget,
    operation: &'static str,
) -> Result<()>
where
    D: ResponsesDownstream + ?Sized,
{
    record_router_failure_nonblocking(
        "local_router_previous_response_not_found",
        operation,
        error.to_string(),
        json!({"requestId": current_router_request_id(), "routeId": route.provider_id}),
    );
    if !downstream.is_websocket() {
        return downstream
            .write_error(
                400,
                "previous_response_not_found",
                error.to_string(),
                Some(route),
            )
            .await;
    }
    downstream
        .write_event(&json!({
            "type": "error",
            "status": 400,
            "error": {
                "type": "invalid_request_error",
                "code": "previous_response_not_found",
                "message": error.to_string(),
            },
        }))
        .await
}

#[cfg(test)]
mod native_metadata_tests {
    use super::super::{lifecycle_tests::test_server, tests::router_config};
    use super::*;

    #[tokio::test]
    async fn rollout_recovery_worker_panic_returns_the_source_body_and_its_permit() {
        let original = json!({"input":[{"type":"compaction","encrypted_content":"source-only"}]});
        let pool = Arc::new(Semaphore::new(3));
        let permit = Arc::clone(&pool).try_acquire_many_owned(2).unwrap();
        let (body, permit, outcome) =
            run_rollout_recovery(original.clone(), Some(permit), |_| panic!("fixture")).await;
        assert_eq!(body, original);
        assert_eq!(pool.available_permits(), 1);
        assert!(matches!(
            outcome,
            rollout_recovery::RolloutRecoveryOutcome::Unavailable(
                rollout_recovery::RecoveryUnavailableReason::Panicked
            )
        ));
        drop(permit);
        assert_eq!(pool.available_permits(), 3);
    }

    fn request(body: Vec<u8>) -> HttpRequest {
        HttpRequest {
            method: "POST".into(),
            path: "/v1/responses".into(),
            headers: vec![],
            body,
            _body_budget_permit: None,
        }
    }

    #[tokio::test]
    async fn native_projection_matches_body_shape_and_raw_alias_metadata_rewrite() {
        for input in [
            None,
            Some(Value::Null),
            Some(json!(false)),
            Some(json!("hello")),
            Some(json!({})),
            Some(
                json!([{"role":"user","content":"x".repeat(REQUEST_JSON_OFFLOAD_BYTES)},{"type":"function_call_output","output":"log"}]),
            ),
        ] {
            let mut full = json!({"model":"alias","stream":true,"reasoning":{"effort":"high"},"service_tier":"priority",
                "client_metadata":{(ROUTE_METADATA_KEY):"route-a","keep":1},"instructions":"prefix",
                "tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}]});
            if let Some(input) = input {
                full["input"] = input;
            }
            let bytes = serde_json::to_vec(&full).unwrap();
            let (wire, meta, projected, _) =
                inspect_responses_body(bytes, None, true).await.unwrap();
            let mut meta = meta.unwrap();
            let (summary, checks) = projected.projection.unwrap();
            assert_eq!(
                summary,
                RequestBodySummary::from_responses_body(&full, None)
            );
            assert!(!checks.third_party && !checks.official);
            assert!(
                ["tools", "input", "instructions"]
                    .iter()
                    .all(|name| meta.get(name).is_none())
            );
            let mut req = request(vec![]);
            assert_eq!(
                take_codey_route_metadata(&mut req, &mut meta, None).unwrap(),
                (Some("route-a".into()), true)
            );
            take_codey_route_metadata(&mut req, &mut full, None).unwrap();
            meta["model"] = "upstream".into();
            full["model"] = "upstream".into();
            assert_eq!(
                rewrite_native_responses_encoded_body(&wire, &meta).unwrap(),
                rewrite_native_responses_encoded_body(&wire, &full).unwrap()
            );
        }
    }

    #[tokio::test]
    async fn history_projection_stops_before_large_tail_and_preserves_dom_diagnostics() {
        let tail = " log".repeat(200_000);
        record_rejected_reasoning_item("rs_p2_early_abort");
        for marker in [
            r#""type":"compaction","content":"#,
            r#""encrypted":"#,
            r#""namespace":"collaboration","schema":"#,
            r#""id":"rs_p2_early_abort","type":"reasoning","text":"#,
            r#""type":"reasoning","id":"rs_p2_early_abort","text":"#,
        ] {
            let prefix = format!(r#"{{"model":"native","input":[{{{marker}"#);
            let wire = format!(r#"{prefix}"{tail}"}}]}}"#).into_bytes();
            let mut reader = Cursor::new(&wire);
            let abort = serde_json::from_reader::<_, NativeMetadata>(&mut reader)
                .err()
                .unwrap();
            assert!(abort.to_string().starts_with(INSPECT_NATIVE_HISTORY));
            assert!(reader.position() <= prefix.len() as u64, "{marker}");

            let expected = serde_json::from_slice::<Value>(&wire).unwrap();
            let (mut wire, body, metadata, _) =
                inspect_responses_body(wire, None, true).await.unwrap();
            assert!(metadata.projection.is_none());
            assert_eq!(body.unwrap(), expected);
            wire.pop();
            let expected_error = serde_json::from_slice::<Value>(&wire).unwrap_err();
            let (_, body, _, _) = inspect_responses_body(wire, None, true).await.unwrap();
            assert_eq!(body.unwrap_err().to_string(), expected_error.to_string());
        }
    }

    #[tokio::test]
    async fn projected_body_without_original_bytes_returns_500_before_hydration_or_encoding() {
        for protocol in [
            UPSTREAM_PROTOCOL_OPENAI_RESPONSES,
            UPSTREAM_PROTOCOL_ANTHROPIC_MESSAGES,
        ] {
            let (mut config, _, model) = router_config("http://127.0.0.1:9/v1".into());
            config.profiles[0].upstream_protocol = protocol.into();
            let server = test_server(&config);
            let wire = serde_json::to_vec(&json!({"model":model,"input":"preserve me"})).unwrap();
            let (_, body, metadata, _) = inspect_responses_body(wire, None, true).await.unwrap();
            assert!(metadata.projection.is_some());
            let body = body.unwrap();
            assert!(body.get("input").is_none());

            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let (client, connection) = tokio::join!(
                TcpStream::connect(listener.local_addr().unwrap()),
                listener.accept()
            );
            let mut client = client.unwrap();
            let mut response = String::new();
            let send = async {
                let (writer, _) = connection.unwrap();
                server
                    .proxy_request_inner(
                        request(Vec::new()),
                        body,
                        None,
                        metadata,
                        ResponsesRequestKind::Create,
                        &mut HttpResponsesDownstream::new(writer),
                    )
                    .await
                    .unwrap();
            };
            let ((), read) = tokio::join!(send, client.read_to_string(&mut response));
            read.unwrap();
            assert!(response.starts_with("HTTP/1.1 500"), "{response}");
            assert!(response.contains("request_body_unavailable"), "{response}");
        }
    }

    #[tokio::test]
    async fn native_inspection_preserves_invalid_json_and_non_object_diagnostics() {
        for depth in [32, 140] {
            let nested = format!(r#"{{"input":{}0{}}}"#, "[".repeat(depth), "]".repeat(depth));
            let (_, body, meta, _) = inspect_responses_body(nested.as_bytes().into(), None, true)
                .await
                .unwrap();
            assert!(meta.projection.is_none());
            assert_eq!(
                body.map_err(|e| e.to_string()),
                serde_json::from_str::<Value>(&nested).map_err(|e| e.to_string())
            );
        }
        for wire in [
            br#"{"input":[1e999]}"#.as_slice(),
            br#"{"input":[{"text":"\uD800"}]}"#,
            br#"{"input":[}"#,
            br#"{"input":1}!"#,
            br#"{"$serde_json::private::RawValue":"bad"}"#,
            b"null",
            b"[]",
        ] {
            let (_, result, metadata, _) = inspect_responses_body(wire.into(), None, true)
                .await
                .unwrap();
            assert!(metadata.projection.is_none());
            assert_eq!(
                result.map_err(|e| e.to_string()),
                serde_json::from_slice::<Value>(wire).map_err(|e| e.to_string())
            );
        }
    }

    #[test]
    fn handoff_selection_projected_tool_declarations_match_full_validation() {
        for (declaration, valid) in [
            (
                json!({"type":"additional_tools","role":"developer","tools":[]}),
                true,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[{"type":"namespace","name":"lib","tools":[{"type":"custom","name":"patch"}]}]}),
                true,
            ),
            (
                json!({"type":"additional_tools","role":"user","tools":[]}),
                false,
            ),
            (json!({"type":"additional_tools","tools":[]}), false),
            (
                json!({"type":"additional_tools","role":"developer","tools":{}}),
                false,
            ),
            (json!({"type":"additional_tools","role":"developer"}), false),
            (
                json!({"type":"additional_tools","role":"developer","tools":[{}]}),
                false,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[{"type":"  "}]}),
                false,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[{"type":"function","parameters":{"encrypted_content":null}}]}),
                false,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[],"encrypted_content":"opaque"}),
                false,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[],"status":"in_progress"}),
                false,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[],"future":true}),
                false,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[],"id":17}),
                false,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[],"id":"at_1","status":"completed"}),
                true,
            ),
            (
                json!({"type":"additional_tools","role":"developer","tools":[],"id":null,"status":null}),
                true,
            ),
            (
                json!({"role":"user","content":[{"type":"future_part","text":"visible"}]}),
                false,
            ),
            (
                json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"},{"type":"audio_transcript","text":"words"}]}),
                false,
            ),
            (
                json!({"role":"assistant","content":[{"type":"output_text","text":6}]}),
                false,
            ),
            (
                json!({"role":"assistant","content":[{"type":"refusal","refusal":"declined"}]}),
                true,
            ),
            (
                json!({"role":"assistant","content":[{"type":"output_text","text":r#"{"author":"a","recipient":"b","trigger_turn":1}"#}]}),
                false,
            ),
            (
                json!({"role":"user","content":r#"{"author":"a","recipient":"b","trigger_turn":1}"#}),
                true,
            ),
        ] {
            for input in [declaration.clone(), json!([declaration])] {
                let body = json!({"input":input});
                let projected: NativeMetadata =
                    serde_json::from_slice(&serde_json::to_vec(&body).unwrap()).unwrap();
                assert_eq!(projected.checks.handoff_unsupported, !valid, "{body}");
                assert_eq!(
                    handoff_selection::selectable_history(input_items(&body), false),
                    valid
                );
            }
            let body = json!({"input":[declaration,{"role":"user","content":"task"}]});
            assert_eq!(
                handoff_selection::select(&body, 8192, 2048, "t", 0, "key", "m").is_ok(),
                valid
            );
        }
    }

    #[test]
    fn native_route_switch_and_newly_rejected_reasoning_require_full_history() {
        let (config, _, model) = router_config("http://127.0.0.1:9/v1".into());
        let resolved = RouterSnapshot::from_config(&config)
            .target_for_request(&model, None, None)
            .unwrap();
        let input = br#"{"input":[{"type":"reasoning","id":"rs_p2_native_projection","encrypted_content":"fixture"}]}"#;
        let inspect = || {
            serde_json::from_slice::<NativeMetadata>(input)
                .unwrap()
                .checks
        };
        assert!(!inspect().needs_dom(&resolved, false));
        assert!(inspect().needs_dom(&resolved, true));
        let mut pending = inspect();
        record_rejected_reasoning_item("rs_p2_native_projection");
        assert!(pending.needs_dom(&resolved, false));
    }

    #[tokio::test]
    async fn projection_materializes_only_a_known_switched_ciphertext_in_switch_mode() {
        use account_cooldown::FailoverMode;
        let _mode = account_failover::tests::ModeGuard::new().await;
        let route = account_ciphertext::tests::route("projection-owner", false);
        let raw = br#"{"input":[{"type":"reasoning","encrypted_content":"projection\u002bitem"}]}"#;
        let inspect = |bytes: &[u8]| inspect_responses_body(bytes.to_vec(), None, true);
        account_cooldown::set_mode(FailoverMode::Switch);
        assert!(inspect(raw).await.unwrap().2.projection.is_some());
        account_ciphertext::issuing(account_ciphertext::Issuer::of(&route, false, true), async {
            account_ciphertext::observe_event(&json!({"type":"response.output_item.done",
                "item":{"type":"reasoning","encrypted_content":"projection+item"}}));
        })
        .await;
        for raw in [
            raw.as_slice(),
            br#"{"input":[{"encrypted_content":"projection+item","type":"reasoning"}]}"#,
        ] {
            let (_, body, meta, _) = inspect(raw).await.unwrap();
            assert!(meta.projection.is_none());
            assert_eq!(
                body.unwrap()["input"][0]["encrypted_content"],
                "projection+item"
            );
        }
        assert!(
            inspect(
                br#"{"input":[{"type":"reasoning","encrypted_content":"projection-unknown"}]}"#
            )
            .await
            .unwrap()
            .2
            .projection
            .is_some()
        );
        for mode in [FailoverMode::Observe, FailoverMode::Off] {
            account_cooldown::set_mode(mode);
            assert!(inspect(raw).await.unwrap().2.projection.is_some());
        }
    }

    #[tokio::test]
    async fn native_projection_obeys_official_account_rejection_before_binding() {
        let (config, provider, model) = router_config("http://127.0.0.1:9/v1".into());
        let server = test_server(&config);
        let missing = tempfile::tempdir().unwrap();
        {
            let mut snapshot = server.snapshot.write().unwrap();
            let route = Arc::make_mut(
                Arc::make_mut(&mut snapshot)
                    .routes
                    .get_mut(&provider)
                    .unwrap(),
            );
            route.official_account = true;
            route.official_auth = Some(OfficialRouteAuth {
                account_id: "removed-fixture".into(),
                email: None,
                path: missing.path().join("auth.json"),
                record_path: missing.path().join("removed.json"),
                siwc_path: None,
                accepts_incoming_authorization: false,
            });
        }
        let mut req = request(
            serde_json::to_vec(
                &json!({"model":model,"input":"x".repeat(REQUEST_JSON_OFFLOAD_BYTES)}),
            )
            .unwrap(),
        );
        req.headers
            .push(("thread-id".into(), "test-projection".into()));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (client, connection) = tokio::join!(
            TcpStream::connect(listener.local_addr().unwrap()),
            listener.accept()
        );
        let mut client = client.unwrap();
        let mut wire = String::new();
        let (result, read) = tokio::join!(
            server.proxy_responses(req, connection.unwrap().0, ResponsesRequestKind::Create),
            client.read_to_string(&mut wire)
        );
        result.unwrap();
        read.unwrap();
        assert!(wire.starts_with("HTTP/1.1 401"), "{wire}");
        assert!(wire.contains("official_account_unavailable"));
        assert!(server.bindings.lock().unwrap().routes.is_empty());
    }

    #[tokio::test]
    async fn zstd_original_frame_has_its_own_permit_and_only_matches_unmodified_encoding() {
        let text = br#"{"model":"native","input":"test"}"#;
        let wire = zstd::bulk::compress(text, 1).unwrap();
        let pool = Arc::new(Semaphore::new(10));
        let mut req = request(wire.clone());
        req.headers
            .push(("Content-Encoding".into(), " ZsTd ".into()));
        let (decoded, frame) = decode_http_responses_body(&mut req, &pool).await.unwrap();
        assert_eq!(decoded, text);
        assert_eq!(frame.as_deref(), Some(wire.as_slice()));
        drop(req);
        assert_eq!(pool.available_permits(), 9);
        let mut meta = HttpBodyMetadata::default();
        for (mutated, original) in [(true, true), (false, false), (false, true)] {
            meta.precompressed_zstd = frame.clone();
            let encoding = RequestEncoding {
                bridge: ProtocolBridge::NativeResponses,
                requested_model: "native",
                upstream_model: "native",
                body_mutated: mutated,
            };
            assert_eq!(
                meta.take_wire_zstd(&encoding, original).is_some(),
                !mutated && original
            );
        }
        drop(frame);
        assert_eq!(pool.available_permits(), 10);
    }
}
