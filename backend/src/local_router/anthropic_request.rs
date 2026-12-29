use super::*;

#[cfg(test)]
pub(crate) fn responses_to_anthropic_messages_body(body: &Value) -> Result<Value> {
    Ok(responses_to_anthropic_messages_request(body)?.body)
}

pub(crate) fn responses_to_anthropic_messages_request(
    body: &Value,
) -> Result<ConvertedResponsesRequest> {
    // Reuse the normalized Chat message representation so Responses message,
    // image, function-call and function-result variants have one parser. The
    // second stage below changes only the Anthropic-specific wire semantics.
    let ConvertedResponsesRequest {
        body: chat,
        tool_bridge,
        chat_reasoning_summaries: _,
    } = responses_to_chat_completions_request_with_tool_image_mode(
        body,
        ToolOutputImageMode::InlineContentBlocks,
    )?;
    let mut chat = match chat {
        Value::Object(chat) => chat,
        _ => anyhow::bail!("Responses 请求无法归一化为消息对象"),
    };
    for unsupported in [
        "presence_penalty",
        "frequency_penalty",
        "seed",
        "logit_bias",
        "logprobs",
        "top_logprobs",
        "web_search_options",
    ] {
        if chat.contains_key(unsupported) {
            anyhow::bail!("Anthropic Messages 不支持 Responses 字段 {unsupported}");
        }
    }
    if let Some(response_format) = chat.get("response_format")
        && response_format.get("type").and_then(Value::as_str) != Some("text")
    {
        anyhow::bail!("Anthropic Messages 暂不支持当前 Responses 结构化输出格式");
    }

    let model = chat
        .get("model")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("缺少 model 字段"))?
        .to_string();
    let mut system = String::new();
    let mut messages = Vec::new();
    let chat_messages = match chat.remove("messages") {
        Some(Value::Array(messages)) => messages,
        _ => Vec::new(),
    };
    for message in chat_messages {
        append_anthropic_message_from_chat(message, &mut system, &mut messages)?;
    }
    if messages.is_empty() {
        anyhow::bail!("缺少可转换为 Anthropic Messages messages 的 input");
    }

    let max_tokens = chat
        .get("max_tokens")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| default_anthropic_max_tokens(&model));
    if max_tokens == 0 {
        anyhow::bail!("max_output_tokens 必须大于 0");
    }
    let requires_adaptive_thinking = claude_requires_adaptive_thinking(&model);
    let mut anthropic = serde_json::Map::from_iter([
        ("model".to_string(), Value::String(model)),
        ("messages".to_string(), Value::Array(messages)),
        ("max_tokens".to_string(), Value::Number(max_tokens.into())),
        (
            "stream".to_string(),
            Value::Bool(chat.get("stream").and_then(Value::as_bool).unwrap_or(false)),
        ),
    ]);
    if !system.is_empty() {
        anthropic.insert("system".to_string(), Value::String(system));
    }
    copy_number_or_string_field(&chat, &mut anthropic, "temperature", "temperature");
    copy_number_or_string_field(&chat, &mut anthropic, "top_p", "top_p");
    if let Some(top_k) = body.get("top_k") {
        if !top_k.is_number() {
            anyhow::bail!("top_k 必须是数字");
        }
        anthropic.insert("top_k".to_string(), top_k.clone());
    }
    if let Some(stop) = chat.get("stop") {
        anthropic.insert(
            "stop_sequences".to_string(),
            anthropic_stop_sequences(stop)?,
        );
    }
    if let Some(user_id) = chat
        .get("user")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        anthropic.insert("metadata".to_string(), json!({"user_id":user_id}));
    }
    let explicit_thinking = body
        .get("thinking")
        .or_else(|| chat.get("thinking"))
        .filter(|value| !value.is_null());
    if let Some(thinking) = explicit_thinking {
        anthropic.insert("thinking".to_string(), thinking.clone());
    }
    let raw_effort = chat
        .get("reasoning_effort")
        .and_then(Value::as_str)
        .or_else(|| body.get("reasoning_effort").and_then(Value::as_str))
        .or_else(|| body.pointer("/reasoning/effort").and_then(Value::as_str));
    if let Some(raw_effort) = raw_effort {
        let trimmed = raw_effort.trim();
        if trimmed.eq_ignore_ascii_case("none") {
            if requires_adaptive_thinking {
                if explicit_thinking.is_none() {
                    anthropic.insert("thinking".to_string(), json!({"type":"adaptive"}));
                }
                anthropic.insert("output_config".to_string(), json!({"effort":"low"}));
            }
        } else if trimmed.eq_ignore_ascii_case("disabled") {
            if requires_adaptive_thinking && explicit_thinking.is_none() {
                anthropic.insert("thinking".to_string(), json!({"type":"adaptive"}));
            }
        } else if let Some(effort) = normalize_anthropic_effort(trimmed) {
            if explicit_thinking.is_none() {
                anthropic.insert("thinking".to_string(), json!({"type":"adaptive"}));
            }
            anthropic.insert("output_config".to_string(), json!({"effort":effort}));
        }
    }

    let parallel_tool_calls = chat
        .get("parallel_tool_calls")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if let Some(tools) = chat.remove("tools") {
        let converted_tools = chat_tools_to_anthropic_tools(tools)?;
        let mut tool_choice = chat
            .get("tool_choice")
            .map(chat_tool_choice_to_anthropic_tool_choice)
            .transpose()?;
        if tool_choice
            .as_ref()
            .is_some_and(|choice| choice.get("type").and_then(Value::as_str) == Some("none"))
        {
            tool_choice = None;
        } else {
            anthropic.insert("tools".to_string(), converted_tools);
            if !parallel_tool_calls {
                let choice = tool_choice.get_or_insert_with(|| json!({"type":"auto"}));
                choice
                    .as_object_mut()
                    .expect("Anthropic tool choice must be an object")
                    .insert("disable_parallel_tool_use".to_string(), Value::Bool(true));
            }
        }
        if let Some(tool_choice) = tool_choice {
            anthropic.insert("tool_choice".to_string(), tool_choice);
        }
    }
    drop(chat);
    mark_anthropic_prompt_cache(&mut anthropic);
    Ok(ConvertedResponsesRequest {
        body: Value::Object(anthropic),
        tool_bridge,
        chat_reasoning_summaries: Vec::new(),
    })
}

/// Anthropic 只缓存到带 `cache_control` 的块为止，Responses 请求本身没有
/// 这类标记。固定前缀（工具与系统提示）和当前对话末尾各标一处，下一轮只在
/// 末尾追加内容，可从上一轮写入的位置读取缓存；两处标记低于上限 4。
/// 自动缓存的兼容上游会忽略该字段。
pub(crate) fn mark_anthropic_prompt_cache(anthropic: &mut serde_json::Map<String, Value>) {
    let mark = || json!({"type":"ephemeral"});
    match anthropic.remove("system") {
        Some(Value::String(system)) if !system.is_empty() => {
            let mut block = json!({"type":"text","text":null,"cache_control":mark()});
            block["text"] = system.into();
            anthropic.insert("system".into(), Value::Array(vec![block]));
        }
        other => {
            if let Some(system) = other {
                anthropic.insert("system".into(), system);
            }
            if let Some(tool) = anthropic
                .get_mut("tools")
                .and_then(Value::as_array_mut)
                .and_then(|tools| tools.last_mut())
                .and_then(Value::as_object_mut)
            {
                tool.insert("cache_control".into(), mark());
            }
        }
    }
    let Some(block) = anthropic
        .get_mut("messages")
        .and_then(Value::as_array_mut)
        .and_then(|messages| messages.last_mut())
        .and_then(|message| message.get_mut("content"))
        .and_then(Value::as_array_mut)
        .and_then(|blocks| {
            // 思考块和空文本块不能带缓存标记。
            blocks
                .iter_mut()
                .rev()
                .find(|block| match block.get("type").and_then(Value::as_str) {
                    Some("thinking" | "redacted_thinking") | None => false,
                    Some("text") => block
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.is_empty()),
                    Some(_) => true,
                })
        })
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    block.insert("cache_control".into(), mark());
}

fn append_anthropic_message_from_chat(
    mut message: Value,
    system: &mut String,
    messages: &mut Vec<Value>,
) -> Result<()> {
    let message = message.as_object_mut().context("归一化消息必须是对象")?;
    let role = message.remove("role").unwrap_or_default();
    let role = role.as_str().context("归一化消息缺少 role")?;
    let content = message.remove("content").unwrap_or_default();
    let (role, blocks) = if role == "system" {
        let text = match content {
            Value::String(text) => text,
            other => chat_message_content_text(&other),
        };
        if text.is_empty() {
            return Ok(());
        }
        if messages.is_empty() {
            if system.is_empty() {
                *system = text;
            } else {
                system.push_str("\n\n");
                system.push_str(&text);
            }
            return Ok(());
        }
        // 对话中途插入的 developer/system 通知必须留在原时序位置，
        // 避免提升到顶层 system[0] 导致整个历史 Prompt Cache 失效并篡改上下文时序。
        ("user", vec![anthropic_text_block(Value::String(text))])
    } else if role == "tool" {
        let call_id = message
            .get("tool_call_id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .context("tool 消息缺少 tool_call_id")?;
        let mut block = json!({"type":"tool_result","tool_use_id":call_id,"content":null});
        block["content"] = match content {
            Value::String(_) => content,
            Value::Array(_) => Value::Array(chat_content_to_anthropic_blocks(content, true)?),
            other => json_value_as_chat_string(Some(&other))
                .unwrap_or_default()
                .into(),
        };
        ("user", vec![block])
    } else {
        if !matches!(role, "user" | "assistant") {
            anyhow::bail!("Anthropic Messages 不支持消息角色 {role}");
        }
        let mut blocks = chat_content_to_anthropic_blocks(content, role == "user")?;
        if let Some(tool_calls) = message.remove("tool_calls") {
            let Value::Array(calls) = tool_calls else {
                anyhow::bail!("tool_calls 必须是数组")
            };
            for mut call in calls {
                let call = call.as_object_mut().context("tool_call 必须是对象")?;
                let id = call.remove("id").unwrap_or_default();
                let id = id
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .context("tool_call 缺少 id")?;
                let function = call
                    .get_mut("function")
                    .and_then(Value::as_object_mut)
                    .context("tool_call 缺少 function")?;
                let arguments = function.remove("arguments");
                let name = function
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.is_empty())
                    .context("tool_call.function 缺少 name")?;
                let mut block = json!({"type":"tool_use","id":id,"name":name});
                block["input"] = parse_anthropic_tool_input(arguments)?;
                blocks.push(block);
            }
        }
        (role, blocks)
    };
    if blocks.is_empty() {
        return Ok(());
    }
    if let Some(last) = messages.last_mut()
        && last.get("role").and_then(Value::as_str) == Some(role)
    {
        last.get_mut("content")
            .and_then(Value::as_array_mut)
            .context("Anthropic message.content 必须是数组")?
            .extend(blocks);
    } else {
        let mut message = json!({"role":role});
        message["content"] = Value::Array(blocks);
        messages.push(message);
    }
    Ok(())
}

fn anthropic_text_block(text: Value) -> Value {
    let mut block = json!({"type":"text"});
    block["text"] = text;
    block
}

fn chat_content_to_anthropic_blocks(content: Value, allow_images: bool) -> Result<Vec<Value>> {
    match content {
        Value::Null => Ok(Vec::new()),
        Value::String(ref text) if text.is_empty() => Ok(Vec::new()),
        Value::String(_) => Ok(vec![anthropic_text_block(content)]),
        Value::Array(parts) => {
            let mut blocks = Vec::with_capacity(parts.len());
            for mut part in parts {
                let part = part
                    .as_object_mut()
                    .context("消息 content 条目必须是对象")?;
                match part.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let text = part
                            .remove("text")
                            .filter(Value::is_string)
                            .context("text content 缺少 text")?;
                        blocks.push(anthropic_text_block(text));
                    }
                    Some("image_url") if allow_images => {
                        let url = part
                            .remove("image_url")
                            .context("image_url content 缺少 image_url")?;
                        let mut block = json!({"type":"image"});
                        block["source"] = chat_image_url_to_anthropic_source(url)?;
                        blocks.push(block);
                    }
                    Some("image_url") => anyhow::bail!("Anthropic Messages 只允许用户消息包含图片"),
                    Some(part_type) => {
                        anyhow::bail!("消息 content 类型 {part_type} 不能转换为 Anthropic Messages")
                    }
                    None => anyhow::bail!("消息 content 条目缺少 type"),
                }
            }
            Ok(blocks)
        }
        _ => anyhow::bail!("消息 content 必须是字符串或数组"),
    }
}

fn chat_image_url_to_anthropic_source(image_url: Value) -> Result<Value> {
    let mut url = match image_url {
        Value::String(url) => url,
        Value::Object(mut object) => match object.remove("url") {
            Some(Value::String(url)) => url,
            _ => anyhow::bail!("image_url 缺少 url"),
        },
        _ => anyhow::bail!("image_url 必须是字符串或对象"),
    };
    if let Some(data) = url.strip_prefix("data:") {
        let (media_type, data) = data
            .split_once(";base64,")
            .context("Anthropic 图片 data URL 必须使用 base64")?;
        if !matches!(
            media_type,
            "image/jpeg" | "image/png" | "image/gif" | "image/webp"
        ) {
            anyhow::bail!("Anthropic Messages 不支持图片类型 {media_type}");
        }
        if data.is_empty() {
            anyhow::bail!("Anthropic 图片 data URL 缺少数据");
        }
        let mut source = json!({"type":"base64","media_type":media_type});
        url.drain(..url.len() - data.len());
        source["data"] = url.into();
        return Ok(source);
    }
    let parsed = reqwest::Url::parse(&url).context("图片 URL 格式无效")?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        anyhow::bail!("Anthropic 图片 URL 必须是 HTTP(S) 或 base64 data URL");
    }
    let mut source = json!({"type":"url"});
    source["url"] = url.into();
    Ok(source)
}

fn parse_anthropic_tool_input(arguments: Option<Value>) -> Result<Value> {
    let input = match arguments {
        None | Some(Value::Null) => json!({}),
        Some(Value::String(arguments)) if arguments.trim().is_empty() => json!({}),
        Some(Value::String(arguments)) => {
            serde_json::from_str(&arguments).context("工具调用 arguments 不是有效 JSON")?
        }
        Some(value) => value,
    };
    if !input.is_object() {
        anyhow::bail!("Anthropic tool_use.input 必须是 JSON 对象");
    }
    Ok(input)
}

fn chat_tools_to_anthropic_tools(tools: Value) -> Result<Value> {
    let Value::Array(tools) = tools else {
        anyhow::bail!("tools 必须是数组")
    };
    let mut converted = Vec::with_capacity(tools.len());
    for mut tool in tools {
        let tool = tool.as_object_mut().context("tool 条目必须是对象")?;
        if tool.get("type").and_then(Value::as_str) != Some("function") {
            anyhow::bail!("Anthropic Messages 只支持 Responses function 工具");
        }
        let function = tool
            .get_mut("function")
            .and_then(Value::as_object_mut)
            .context("function tool 缺少 function")?;
        let name = function
            .remove("name")
            .filter(|value| value.as_str().is_some_and(|name| !name.is_empty()))
            .context("function tool 缺少 name")?;
        let input_schema = function
            .remove("parameters")
            .unwrap_or_else(|| json!({"type":"object","properties":{}}));
        if !input_schema.is_object() {
            anyhow::bail!("function tool.parameters 必须是 JSON Schema 对象");
        }
        let mut converted_tool = serde_json::Map::from_iter([
            ("name".to_string(), name),
            ("input_schema".to_string(), input_schema),
        ]);
        if let Some(description) = function.remove("description").filter(Value::is_string) {
            converted_tool.insert("description".to_string(), description);
        }
        converted.push(Value::Object(converted_tool));
    }
    Ok(Value::Array(converted))
}

pub(crate) fn chat_tool_choice_to_anthropic_tool_choice(tool_choice: &Value) -> Result<Value> {
    match tool_choice {
        Value::String(choice) => match choice.as_str() {
            "auto" => Ok(json!({"type":"auto"})),
            "required" => Ok(json!({"type":"any"})),
            "none" => Ok(json!({"type":"none"})),
            _ => anyhow::bail!("Anthropic Messages 不支持 tool_choice={choice}"),
        },
        Value::Object(object) => {
            let name = object
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| anyhow::anyhow!("function tool_choice 缺少 name"))?;
            Ok(json!({"type":"tool","name":name}))
        }
        _ => anyhow::bail!("tool_choice 必须是字符串或 function 对象"),
    }
}

pub(crate) fn anthropic_stop_sequences(stop: &Value) -> Result<Value> {
    match stop {
        Value::String(stop) => Ok(Value::Array(vec![Value::String(stop.clone())])),
        Value::Array(stops) if stops.iter().all(Value::is_string) => {
            Ok(Value::Array(stops.clone()))
        }
        _ => anyhow::bail!("stop 必须是字符串或字符串数组"),
    }
}

pub(crate) fn normalize_anthropic_effort(effort: &str) -> Option<&'static str> {
    let effort = effort.trim();
    // `minimal` 已不再作为界面档位提供，但旧会话和自定义档位的 value 仍可能带上
    // 它；它按最低推理强度处理，不能落入高强度；`none` 单独由调用方按模型代际处理。
    if effort.eq_ignore_ascii_case("low") || effort.eq_ignore_ascii_case("minimal") {
        Some("low")
    } else if effort.eq_ignore_ascii_case("medium") {
        Some("medium")
    } else if effort.eq_ignore_ascii_case("high") {
        Some("high")
    } else if effort.eq_ignore_ascii_case("max")
        || effort.eq_ignore_ascii_case("xhigh")
        || effort.eq_ignore_ascii_case("ultra")
        || effort.eq_ignore_ascii_case("persistent")
    {
        Some("max")
    } else {
        None
    }
}

pub(crate) fn responses_text_format_to_chat_response_format(format: &Value) -> Result<Value> {
    let object = format
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("text.format 必须是对象"))?;
    match object.get("type").and_then(Value::as_str) {
        Some("text") => Ok(json!({"type":"text"})),
        Some("json_object") => Ok(json!({"type":"json_object"})),
        Some("json_schema") => {
            let name = object
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .ok_or_else(|| anyhow::anyhow!("text.format.json_schema 缺少 name"))?;
            let schema = object
                .get("schema")
                .ok_or_else(|| anyhow::anyhow!("text.format.json_schema 缺少 schema"))?;
            let mut json_schema = serde_json::Map::from_iter([
                ("name".to_string(), Value::String(name.to_string())),
                ("schema".to_string(), schema.clone()),
            ]);
            for field in ["description", "strict"] {
                if let Some(value) = object.get(field) {
                    json_schema.insert(field.to_string(), value.clone());
                }
            }
            Ok(json!({
                "type": "json_schema",
                "json_schema": Value::Object(json_schema),
            }))
        }
        Some(format_type) => {
            anyhow::bail!("Responses text.format 类型 {format_type} 不能转换为 Chat Completions")
        }
        None => anyhow::bail!("text.format 缺少 type"),
    }
}

const ANTHROPIC_CONTEXT_1M_MARKER: &[u8] = b"[1m]";
const ANTHROPIC_CONTEXT_1M_BETA: &str = "context-1m-2025-08-07";

/// Claude 客户端用模型名末尾的 `[1m]` 表示百万上下文。Anthropic 不接受这个
/// 标记，发送前去掉；调用方再补 context-1m beta。没有标记或去掉后为空则不动。
pub(crate) fn strip_anthropic_context_1m_model_field(body: &mut Value) -> bool {
    let Some(stripped) = body
        .get("model")
        .and_then(Value::as_str)
        .and_then(strip_anthropic_context_1m_model)
        .map(str::to_string)
    else {
        return false;
    };
    let Some(body) = body.as_object_mut() else {
        return false;
    };
    body.insert("model".to_string(), Value::String(stripped));
    true
}

pub(crate) fn strip_anthropic_context_1m_model(model: &str) -> Option<&str> {
    let trimmed = model.trim_end();
    let bytes = trimmed.as_bytes();
    if bytes.len() < ANTHROPIC_CONTEXT_1M_MARKER.len()
        || !bytes[bytes.len() - ANTHROPIC_CONTEXT_1M_MARKER.len()..]
            .eq_ignore_ascii_case(ANTHROPIC_CONTEXT_1M_MARKER)
    {
        return None;
    }
    let stripped = trimmed[..trimmed.len() - ANTHROPIC_CONTEXT_1M_MARKER.len()].trim_end();
    (!stripped.is_empty()).then_some(stripped)
}

pub(crate) fn ensure_anthropic_context_1m_beta(headers: &mut HeaderMap) {
    let name = HeaderName::from_static("anthropic-beta");
    let Some(existing) = headers.get(&name).and_then(|value| value.to_str().ok()) else {
        headers.insert(name, HeaderValue::from_static(ANTHROPIC_CONTEXT_1M_BETA));
        return;
    };
    if existing
        .split(',')
        .any(|part| part.trim().eq_ignore_ascii_case(ANTHROPIC_CONTEXT_1M_BETA))
    {
        return;
    }
    let value = if existing.trim().is_empty() {
        ANTHROPIC_CONTEXT_1M_BETA.to_string()
    } else {
        format!("{existing}, {ANTHROPIC_CONTEXT_1M_BETA}")
    };
    if let Ok(value) = HeaderValue::from_str(&value) {
        headers.insert(name, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anthropic_conversion_moves_long_content_and_keeps_tool_pairing_and_cache_markers() {
        let long = " log".repeat(75_000);
        let body = json!({"model":"claude-opus-4-6","instructions":"system","reasoning":{"effort":"xhigh"},
            "parallel_tool_calls":false,"tool_choice":"required","stop":["end"],"user":" Alice ","top_k":3,
            "tools":[{"type":"function","name":"read","parameters":{"type":"object"}}],
            "input":[{"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,YQ=="}]},
            {"type":"function_call","name":"read","call_id":"a","arguments":"{}"},
            {"type":"function_call","name":"read","call_id":"b","arguments":"{}"},
            {"type":"function_call_output","call_id":"a","output":long},
            {"role":"developer","content":"keep going"},
            {"type":"function_call_output","call_id":"b","output":"ok"}]});
        let converted = responses_to_anthropic_messages_body(&body).unwrap();
        assert_eq!(
            converted["system"][0],
            json!({"type":"text","text":"system","cache_control":{"type":"ephemeral"}})
        );
        assert_eq!(
            converted["messages"][0]["content"][0]["source"],
            json!({"type":"base64","media_type":"image/png","data":"YQ=="})
        );
        assert_eq!(converted["messages"][1]["content"][0]["id"], "a");
        assert_eq!(converted["messages"][1]["content"][1]["id"], "b");
        let results = &converted["messages"][2]["content"];
        assert_eq!(results[0]["content"], long);
        assert_eq!(
            results[1],
            json!({"type":"tool_result","tool_use_id":"b","content":"ok"})
        );
        assert_eq!(
            results[2],
            json!({"type":"text","text":"keep going","cache_control":{"type":"ephemeral"}})
        );
        assert_eq!(
            converted["tool_choice"],
            json!({"type":"any","disable_parallel_tool_use":true})
        );
        assert_eq!(converted["metadata"]["user_id"], "Alice");
        assert_eq!(converted["stop_sequences"], json!(["end"]));
        assert_eq!(converted["thinking"]["type"], "adaptive");
        assert_eq!(converted["output_config"]["effort"], "max");
        assert_eq!(converted["top_k"], 3);
        for (field, value, error) in [
            (
                "seed",
                json!(1),
                "Anthropic Messages 不支持 Responses 字段 seed",
            ),
            (
                "text",
                json!({"format":{"type":"json_object"}}),
                "Anthropic Messages 暂不支持当前 Responses 结构化输出格式",
            ),
        ] {
            let mut body = body.clone();
            body[field] = value;
            assert_eq!(
                responses_to_anthropic_messages_body(&body)
                    .unwrap_err()
                    .to_string(),
                error
            );
        }
        // The long tool result keeps its allocation while being wrapped and appended.
        let message = json!({"role":"tool","tool_call_id":"a","content":long});
        let pointer = message["content"].as_str().unwrap().as_ptr();
        let mut messages = vec![];
        append_anthropic_message_from_chat(message, &mut String::new(), &mut messages).unwrap();
        assert_eq!(
            messages[0]["content"][0]["content"]
                .as_str()
                .unwrap()
                .as_ptr(),
            pointer
        );
    }

    #[test]
    fn anthropic_model_strips_only_the_bracket_context_marker() {
        let mut body = json!({"model": "claude-sonnet-4-5[1m] "});
        assert!(strip_anthropic_context_1m_model_field(&mut body));
        assert_eq!(body["model"], "claude-sonnet-4-5");
        assert!(!strip_anthropic_context_1m_model_field(&mut body));
        assert!(strip_anthropic_context_1m_model("claude-opus-4-6-1m").is_none());
        assert!(strip_anthropic_context_1m_model("[1m]").is_none());
        assert_eq!(
            strip_anthropic_context_1m_model("claude-fable-5[1M]"),
            Some("claude-fable-5")
        );
    }

    #[test]
    fn anthropic_context_1m_beta_is_appended_once() {
        let mut headers = HeaderMap::new();
        ensure_anthropic_context_1m_beta(&mut headers);
        assert_eq!(
            headers.get("anthropic-beta").unwrap(),
            "context-1m-2025-08-07"
        );
        headers.insert(
            HeaderName::from_static("anthropic-beta"),
            HeaderValue::from_static("prompt-caching-2024-07-31"),
        );
        ensure_anthropic_context_1m_beta(&mut headers);
        ensure_anthropic_context_1m_beta(&mut headers);
        assert_eq!(
            headers.get("anthropic-beta").unwrap(),
            "prompt-caching-2024-07-31, context-1m-2025-08-07"
        );
    }

    #[test]
    fn anthropic_effort_writes_adaptive_thinking_and_handles_none_by_generation() {
        for (raw, expected) in [
            ("minimal", "low"),
            ("low", "low"),
            ("medium", "medium"),
            ("high", "high"),
            ("xhigh", "max"),
            ("ultra", "max"),
            ("max", "max"),
            ("persistent", "max"),
        ] {
            let anthropic = responses_to_anthropic_messages_body(&json!({
                "model": "claude-sonnet-4-5",
                "input": "hello",
                "reasoning": {"effort": raw},
                "max_output_tokens": 16_000,
            }))
            .unwrap();
            assert_eq!(
                anthropic["thinking"],
                json!({"type": "adaptive"}),
                "effort={raw}"
            );
            assert_eq!(
                anthropic["output_config"],
                json!({"effort": expected}),
                "effort={raw}"
            );
        }

        // 显式自带 thinking 时不覆盖原字段。
        let explicit = responses_to_anthropic_messages_body(&json!({
            "model": "claude-opus-4-6",
            "input": "hello",
            "thinking": {"type": "enabled", "budget_tokens": 4096},
            "reasoning": {"effort": "high"},
            "max_output_tokens": 16_000,
        }))
        .unwrap();
        assert_eq!(
            explicit["thinking"],
            json!({"type": "enabled", "budget_tokens": 4096})
        );
        assert_eq!(explicit["output_config"], json!({"effort": "high"}));

        // 强制自适应思考代际在 effort="none" 时降级为 adaptive + low，避免 400。
        for mandatory_model in [
            "claude-opus-5.5",
            "claude-sonnet-5-5",
            "claude-opus-4-6",
            "claude-sonnet-4.6",
            "claude-4-6-opus",
            "claude-fable-5",
            "claude-mythos",
            "relay/claude-opus-5[1m]",
        ] {
            assert!(
                claude_requires_adaptive_thinking(mandatory_model),
                "{mandatory_model}"
            );
            for none_variant in ["none", "NONE", " none "] {
                let anthropic = responses_to_anthropic_messages_body(&json!({
                    "model": mandatory_model,
                    "input": "hello",
                    "reasoning": {"effort": none_variant},
                }))
                .unwrap();
                assert_eq!(
                    anthropic["thinking"],
                    json!({"type": "adaptive"}),
                    "{mandatory_model} {none_variant}"
                );
                assert_eq!(
                    anthropic["output_config"],
                    json!({"effort": "low"}),
                    "{mandatory_model} {none_variant}"
                );
            }
        }

        // 可关闭思考型号在 effort="none" 时不写 thinking 与 output_config，绝不反向抬升为 high。
        for optional_model in [
            "claude-sonnet-4-5",
            "claude-opus-4-5",
            "claude-opus-4-1-20250805",
            "claude-3-7-sonnet-20250219",
            "claude-haiku-4-5",
            "claude-sonnet-test",
            "deepseek-v4",
        ] {
            assert!(
                !claude_requires_adaptive_thinking(optional_model),
                "{optional_model}"
            );
            let anthropic = responses_to_anthropic_messages_body(&json!({
                "model": optional_model,
                "input": "hello",
                "reasoning": {"effort": "none"},
            }))
            .unwrap();
            assert!(
                anthropic.get("thinking").is_none(),
                "{optional_model}: {anthropic}"
            );
            assert!(
                anthropic.get("output_config").is_none(),
                "{optional_model}: {anthropic}"
            );
        }

        // persistent 模式在 Responses 线上传 effort="disabled"；强制自适应思考模型只开 adaptive，不写非法 effort。
        let adaptive_disabled = responses_to_anthropic_messages_body(&json!({
            "model": "claude-opus-4-6",
            "input": "hello",
            "reasoning": {"effort": "disabled"},
        }))
        .unwrap();
        assert_eq!(adaptive_disabled["thinking"], json!({"type": "adaptive"}));
        assert!(adaptive_disabled.get("output_config").is_none());

        let optional_disabled = responses_to_anthropic_messages_body(&json!({
            "model": "claude-sonnet-4-5",
            "input": "hello",
            "reasoning": {"effort": "disabled"},
        }))
        .unwrap();
        assert!(optional_disabled.get("thinking").is_none());
        assert!(optional_disabled.get("output_config").is_none());
    }
}
