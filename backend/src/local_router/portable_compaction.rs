use super::*;

const MAX_PORTABLE_TICKETS: usize = 128;
const MAX_PORTABLE_SOURCE_RETRIES: usize = 128;
const PREPARE_TTL: Duration = Duration::from_secs(120);
const RETAIN_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Debug)]
pub(crate) struct PortableSourceRetry {
    identity: [u8; 32],
    expires_at: Instant,
}

fn remember_source_retry(
    retries: &mut HashMap<String, PortableSourceRetry>,
    key: &str,
    identity: [u8; 32],
    now: Instant,
) {
    retries.retain(|_, retry| retry.expires_at > now);
    if retries.len() >= MAX_PORTABLE_SOURCE_RETRIES
        && !retries.contains_key(key)
        && let Some(oldest) = retries
            .iter()
            .min_by_key(|(_, retry)| retry.expires_at)
            .map(|(key, _)| key.clone())
    {
        retries.remove(&oldest);
    }
    retries.insert(
        key.to_owned(),
        PortableSourceRetry {
            identity,
            expires_at: now + RETAIN_TTL,
        },
    );
}

fn retry_identity(
    source: &RouteTarget,
    source_model: &str,
    target: &RouteTarget,
    target_model: &str,
    generation: u64,
) -> [u8; 32] {
    let mut digest = Sha256::new();
    for text in [
        &source.provider_id,
        source_model,
        &target.provider_id,
        target_model,
    ] {
        digest.update((text.len() as u64).to_be_bytes());
        digest.update(text.as_bytes());
    }
    digest.update(source.context_config);
    digest.update(target.context_config);
    digest.update(generation.to_be_bytes());
    digest.finalize().into()
}

#[derive(Clone, Debug)]
pub(crate) struct PortableTicket {
    rollout_boundary: rollout_recovery::HistoryBoundary,
    plain_inputs: Option<handoff_selection::PlainHandoffInputs>,
    local_rejection: Option<handoff_selection::Rejection>,
    confirmed: bool,
    token: String,
    source: Arc<RouteTarget>,
    model: String,
    target: Arc<RouteTarget>,
    target_model: String,
    generation: u64,
    created: Instant,
    state: &'static str,
    retry_source: bool,
}

impl PortableTicket {
    fn expire(&mut self) {
        if self.state == "prepared" && self.created.elapsed() >= PREPARE_TTL {
            self.state = "expired";
        }
    }
}

// A concrete thread header always wins. A child must never consume a ticket
// registered for its parent through a shared session header.
pub(crate) fn portable_request_key(request: &HttpRequest) -> Option<String> {
    if let Some(thread) = incoming_header(request, "thread-id") {
        return valid_codex_session_id(thread).map(|id| format!("thread-id:{id}"));
    }
    if request_is_subagent(request)
        || incoming_header(request, "x-codex-parent-thread-id").is_some()
    {
        return None;
    }
    incoming_header(request, "session-id")
        .and_then(valid_codex_session_id)
        .map(|id| format!("thread-id:{id}"))
}

impl LocalRouter {
    pub(crate) async fn interrupt_portable_compaction(&self, payload: &Value) -> Result<Value> {
        let thread = payload
            .get("threadId")
            .and_then(Value::as_str)
            .and_then(valid_codex_session_id)
            .context("缺少有效的 threadId")?;
        let key = format!("thread-id:{thread}");
        let operations = {
            let bindings = self
                .bindings
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let operations = bindings
                .compaction_operations
                .values()
                .filter(|operation| operation.thread_key.as_deref() == Some(key.as_str()))
                .cloned()
                .collect::<Vec<_>>();
            for operation in &operations {
                operation.cancel.send_replace(true);
            }
            operations
        };
        // 只等待调用时捕获的操作，新一轮压缩不会被旧停止请求取消。
        tokio::time::timeout(Duration::from_secs(5), async {
            for operation in operations {
                let mut finished = operation.finished.subscribe();
                while !*finished.borrow_and_update() {
                    finished.changed().await.context("压缩取消状态已失效")?;
                }
            }
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("等待压缩请求取消超时，请重试停止操作")??;
        Ok(json!({"status":"ok"}))
    }

    pub(crate) fn portable_compaction(&self, operation: &str, payload: &Value) -> Result<Value> {
        self.portable_compaction_from_home(operation, payload, crate::codex_config::codex_home())
    }

    pub(super) fn portable_compaction_from_home(
        &self,
        operation: &str,
        payload: &Value,
        home: &std::path::Path,
    ) -> Result<Value> {
        let thread = payload
            .get("threadId")
            .and_then(Value::as_str)
            .and_then(valid_codex_session_id)
            .context("缺少有效的 threadId")?;
        let key = format!("thread-id:{thread}");
        let requested_target = if operation == "prepare" {
            Some((
                payload["targetProviderId"]
                    .as_str()
                    .context("缺少 targetProviderId")?,
                payload["targetModel"]
                    .as_str()
                    .context("缺少 targetModel")?,
            ))
        } else {
            None
        };
        let mut probe = handoff_selection::RolloutProbe::default();
        let mut inspected = false;
        let mut native_source = None;
        let mut metadata = None;
        let (snapshot, mut bindings, target_route) = loop {
            let snapshot = self
                .snapshot
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let bindings = self
                .bindings
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some((provider, model)) = requested_target else {
                break (snapshot, bindings, None);
            };
            let target = snapshot.target_for_request(model, Some(provider), None)?;
            let known = bindings.routes.get(&key);
            let inspect = !inspected
                && snapshot.portable_handoff_v2
                && !known.is_some_and(|binding| {
                    binding.provider_id == target.provider_id
                        && binding.context_config == Some(target.route.context_config)
                        && model_id::equal(&binding.upstream_model, &target.upstream_model)
                });
            let restore = known.is_none() && native_source.is_none();
            if !inspect && !restore {
                // Keep both guards through the binding decision when no file I/O is needed.
                break (snapshot, bindings, Some(target));
            }
            let threshold = snapshot.portable_handoff_threshold_tokens;
            let observed_bytes = bindings
                .handoff_history
                .get(&key)
                .map_or(0, |h| h.text_bytes);
            let need_hint =
                known.is_none_or(|b| b.portable && observed_bytes.div_ceil(4) < threshold);
            drop(bindings);
            drop(snapshot);
            if inspect {
                probe = self.handoff_rollouts.inspect(home, thread, need_hint);
                inspected = true;
                if observed_bytes
                    .max(probe.hint.as_ref().map_or(0, |h| h.text_bytes))
                    .div_ceil(4)
                    >= threshold
                {
                    metadata = Some(crate::model_catalog::runtime_context_metadata(home));
                }
            }
            if restore {
                native_source = Some(probe.native_source(home, thread)?);
            }
            // Re-resolve the target and inspect if a binding or V2 setting changed during I/O.
        };
        let restore_source = native_source.flatten();
        let hint = probe.hint;
        for ticket in bindings.portable_tickets.values_mut() {
            ticket.expire();
        }
        if let Some(target_route) = target_route {
            bindings
                .portable_source_retries
                .retain(|_, retry| retry.expires_at > Instant::now());
            bindings.portable_tickets.retain(|_, ticket| {
                ticket.state == "running" || ticket.created.elapsed() < RETAIN_TTL
            });
            anyhow::ensure!(
                !bindings
                    .portable_tickets
                    .get(&key)
                    .is_some_and(|ticket| matches!(ticket.state, "prepared" | "running")),
                "此会话已有可移植摘要正在准备或执行"
            );
            anyhow::ensure!(
                !bindings.compacting.contains(&key)
                    && !bindings
                        .compacting
                        .contains(&format!("session-id:{thread}")),
                "此会话正在压缩，请完成后重试"
            );
            let plain_source = hint
                .as_ref()
                .filter(|h| {
                    snapshot.portable_handoff_v2
                        && !h.opaque
                        && h.selectable
                        && h.text_bytes.div_ceil(4) >= snapshot.portable_handoff_threshold_tokens
                })
                .and_then(|h| h.source.as_deref())
                .filter(|model| model.contains('/'));
            // 文件读取期间可能已有请求确认了活动线路，不能覆盖该绑定。
            if !bindings.routes.contains_key(&key)
                && let Some(source) = restore_source.as_deref().or(plain_source)
            {
                if !source.contains('/') {
                    anyhow::ensure!(
                        target_route.route.is_official_responses_endpoint()
                            && model_id::equal(source, &target_route.upstream_model),
                        "官方压缩历史只能向官方 Responses 通道的相同模型尝试续接；跨供应商前请在原线路生成可移植摘要"
                    );
                    // 没有原账号标识，不伪造源绑定或可移植状态。完整请求交给
                    // 所选官方账号验证；失败仍保留原历史并返回上游错误。
                    return Ok(json!({"status":"ok","required":false}));
                }
                let resolved = snapshot
                    .aliases
                    .contains_key(&model_id::key(source))
                    .then(|| snapshot.target_for_request(source, None, None))
                    .transpose();
                if restore_source.is_none()
                    && !matches!(&resolved, Ok(Some(selection)) if selection.fallback_reason.is_none())
                {
                    return Ok(json!({"status":"ok","required":false}));
                }
                let resolved =
                    resolved?.context("压缩历史的源线路或模型已不可用，请恢复原线路后重试")?;
                anyhow::ensure!(
                    resolved.fallback_reason.is_none(),
                    "压缩历史的源线路已不可用"
                );
                anyhow::ensure!(
                    restore_source.is_none()
                        || ProtocolBridge::from_upstream_protocol(resolved.protocol)
                            == ProtocolBridge::NativeResponses,
                    "压缩历史的源线路协议已变化"
                );
                bindings.remember_resolved(
                    std::slice::from_ref(&key),
                    &resolved,
                    false,
                    restore_source.is_some(),
                    Some(restore_source.is_none()),
                );
            }
            let Some(binding) = bindings.routes.get(&key).cloned() else {
                return Ok(json!({"status":"ok","required":false}));
            };
            let target_window = metadata
                .as_ref()
                .and_then(|m| {
                    portable_model_metadata(
                        m,
                        &snapshot,
                        &target_route.provider_id,
                        &target_route.upstream_model,
                    )
                })
                .as_ref()
                .and_then(|m| PortableAttempt::effective_window(Some(m)));
            let plain_inputs = handoff_selection::PlainHandoffInputs {
                history_end: probe.history_end,
                budget: snapshot.portable_handoff_budget_tokens,
                threshold: snapshot.portable_handoff_threshold_tokens,
                target_window,
            };
            if snapshot.portable_handoff_v2
                && let Some(history) = bindings.handoff_history.get_mut(&key)
                && let Some((target, previous)) = &history.plain_rejection
            {
                if *previous == plain_inputs && target.matches(&target_route) {
                    return Ok(json!({"status":"ok","required":false}));
                }
                history.plain_rejection = None;
            }
            if snapshot.portable_handoff_v2
                && bindings.portable_tickets.get(&key).is_some_and(|ticket| {
                    ticket.confirmed
                        && ticket.generation == binding.generation
                        && ticket.target.provider_id == target_route.provider_id
                        && ticket.target.context_config == target_route.route.context_config
                        && model_id::equal(&ticket.target_model, &target_route.upstream_model)
                })
            {
                return Ok(json!({"status":"ok","required":false}));
            }
            let observation = bindings.handoff_history.get(&key);
            let same_route = binding.provider_id == target_route.provider_id
                && binding.context_config == Some(target_route.route.context_config);
            if same_route && model_id::equal(&binding.upstream_model, &target_route.upstream_model)
            {
                return Ok(json!({"status":"ok","required":false}));
            }
            let rollout_bytes = hint
                .as_ref()
                .filter(|h| {
                    h.source.as_deref().is_some_and(|m| {
                        model_id::equal(
                            m,
                            &model_alias(&binding.provider_id, &binding.upstream_model),
                        )
                    })
                })
                .map_or(0, |h| h.text_bytes);
            let long_plain = snapshot.portable_handoff_v2
                && binding.portable
                && rollout_bytes
                    .max(observation.map_or(0, |h| h.text_bytes))
                    .div_ceil(4)
                    >= snapshot.portable_handoff_threshold_tokens;
            let rejected = snapshot.portable_handoff_v2
                && observation
                    .and_then(|h| h.rejected_target.as_ref())
                    .is_some_and(|target| target.matches(&target_route));
            if long_plain
                && (observation.is_some_and(|h| h.unsupported)
                    || !snapshot
                        .routes
                        .get(&binding.provider_id)
                        .is_some_and(|source| {
                            binding.context_config == Some(source.context_config)
                                && source.models.contains(&binding.upstream_model)
                        })
                    || hint.as_ref().is_some_and(|h| !h.opaque && !h.selectable)
                    || target_window.is_none_or(|w| w <= handoff_selection::MIN_BODY_TOKENS as u64))
            {
                return Ok(json!({"status":"ok","required":false}));
            }
            if !long_plain
                && !rejected
                && (same_route
                    || binding.portable
                    || binding.can_replay_official_history(
                        &snapshot,
                        &target_route.route,
                        &target_route.upstream_model,
                    ))
            {
                return Ok(json!({"status":"ok","required":false}));
            }
            let source = snapshot
                .routes
                .get(&binding.provider_id)
                .context("源线路已不可用，无法生成交接摘要")?;
            if !long_plain
                && !rejected
                && ProtocolBridge::from_upstream_protocol(source.protocol)
                    != ProtocolBridge::NativeResponses
            {
                return Ok(json!({"status":"ok","required":false}));
            }
            anyhow::ensure!(
                !binding.upstream_model.is_empty()
                    && binding.context_config == Some(source.context_config),
                "源线路身份已变化，请恢复原线路后重试"
            );
            anyhow::ensure!(
                bindings.portable_tickets.contains_key(&key)
                    || bindings.portable_tickets.len() < MAX_PORTABLE_TICKETS,
                "可移植摘要任务已满，请稍后重试"
            );
            let token = Uuid::new_v4().to_string();
            let identity = retry_identity(
                source,
                &binding.upstream_model,
                &target_route.route,
                &target_route.upstream_model,
                binding.generation,
            );
            let retry_source = !long_plain
                && bindings
                    .portable_source_retries
                    .get(&key)
                    .is_some_and(|retry| retry.identity == identity);
            if !retry_source {
                bindings.portable_source_retries.remove(&key);
            }
            bindings.portable_tickets.insert(
                key,
                PortableTicket {
                    rollout_boundary: probe.boundary,
                    plain_inputs: long_plain.then_some(plain_inputs),
                    local_rejection: None,
                    confirmed: false,
                    token: token.clone(),
                    source: Arc::clone(source),
                    model: binding.upstream_model.clone(),
                    target: target_route.route,
                    target_model: target_route.upstream_model,
                    generation: binding.generation,
                    created: Instant::now(),
                    state: "prepared",
                    retry_source,
                },
            );
            return Ok(json!({"status":"ok","required":true,"token":token,
                "handoffRoute": if retry_source { "source" } else { "automatic" },
                "sourceProviderId":binding.provider_id,"sourceModel":binding.upstream_model}));
        }
        let token = payload
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .context("缺少 token")?;
        // 清理回复可能丢失；旧凭据已不存在时重复取消成功，不触碰新的凭据。
        if operation == "cancel"
            && bindings
                .portable_tickets
                .get(&key)
                .is_none_or(|ticket| ticket.token != token)
        {
            return Ok(json!({"status":"ok"}));
        }
        let ticket = bindings
            .portable_tickets
            .get(&key)
            .filter(|ticket| ticket.token == token)
            .context("可移植摘要任务不存在或令牌不匹配")?;
        match operation {
            "status" => {
                let mut result = json!({"status":"ok","state":ticket.state});
                if let Some(reason) = ticket.local_rejection {
                    result["rejection"] = json!(reason);
                }
                Ok(result)
            }
            "confirm" => {
                anyhow::ensure!(ticket.state == "completed", "可移植摘要尚未完成");
                let generation = ticket.generation;
                let source = Arc::clone(&ticket.source);
                let model = ticket.model.clone();
                anyhow::ensure!(
                    snapshot
                        .routes
                        .get(&source.provider_id)
                        .is_some_and(|route| {
                            route.context_config == source.context_config
                                && route.models.contains(&model)
                        }),
                    "源线路或模型已变化"
                );
                anyhow::ensure!(
                    snapshot
                        .routes
                        .get(&ticket.target.provider_id)
                        .is_some_and(|route| {
                            route.context_config == ticket.target.context_config
                                && route.models.contains(&ticket.target_model)
                        }),
                    "目标线路或模型已变化，请重新生成摘要"
                );
                let binding = bindings.routes.get_mut(&key).context("源会话绑定已失效")?;
                anyhow::ensure!(
                    binding.generation == generation
                        && binding.provider_id == source.provider_id
                        && binding.upstream_model == model
                        && binding.context_config == Some(source.context_config),
                    "源会话已变化，请重新生成摘要"
                );
                binding.portable = true;
                bindings.handoff_history.remove(&key);
                bindings
                    .portable_tickets
                    .get_mut(&key)
                    .expect("validated ticket")
                    .confirmed = true;
                Ok(json!({"status":"ok"}))
            }
            "cancel" => {
                anyhow::ensure!(
                    matches!(
                        ticket.state,
                        "prepared" | "failed" | "expired" | "completed"
                    ),
                    "可移植摘要仍在执行，请先停止后重试"
                );
                // 清理终态凭据不回滚已确认的历史或线路；失败时保留回源提示。
                if ticket.state != "failed" {
                    bindings.portable_source_retries.remove(&key);
                }
                bindings.portable_tickets.remove(&key);
                Ok(json!({"status":"ok"}))
            }
            _ => anyhow::bail!("未知的可移植摘要操作"),
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub(super) enum TargetPreparation {
    Prepared,
    Local(Value),
    LocalRejected(handoff_selection::Rejection),
    CacheMiss { input_limit: u64 },
    Rejected,
}

#[derive(Clone, Copy)]
pub(super) struct LocalHandoff<'a> {
    pub(super) budget: u64,
    pub(super) token: &'a str,
}

pub(crate) struct PortableAttempt {
    rollout_boundary: rollout_recovery::HistoryBoundary,
    pub(super) plain_only: bool,
    bindings: Arc<Mutex<RouteBindings>>,
    key: String,
    token: String,
    generation: u64,
    pub(crate) source: Arc<RouteTarget>,
    pub(crate) model: String,
    target: Arc<RouteTarget>,
    target_model: String,
    pub(crate) uses_target: bool,
    pub(super) retry_source: bool,
    completed: bool,
}

fn portable_model_metadata(
    metadata: &BTreeMap<String, serde_json::Map<String, Value>>,
    snapshot: &RouterSnapshot,
    provider: &str,
    model: &str,
) -> Option<serde_json::Map<String, Value>> {
    let mut value = gateway_compaction_model_metadata(metadata, provider, model)
        .cloned()
        .map(Value::Object)
        .unwrap_or_else(|| json!({}));
    let alias = model_alias(provider, model);
    if let Some((_, policy)) = snapshot
        .declared_model_contexts
        .iter()
        .find(|(m, _)| model_id::equal(m, &alias))
    {
        crate::model_catalog::apply_model_context(&mut value, Some(policy)).ok()?;
    }
    value.as_object().cloned()
}

impl PortableAttempt {
    #[cfg(test)]
    pub(crate) fn acquire(
        server: &RouterServer,
        request: &HttpRequest,
        compacting: bool,
        snapshot: &RouterSnapshot,
    ) -> Result<Option<Self>> {
        let mut bindings = server
            .bindings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Self::acquire_locked(
            &mut bindings,
            &server.bindings,
            request,
            compacting,
            snapshot,
        )
    }

    pub(crate) fn acquire_locked(
        bindings: &mut RouteBindings,
        bindings_arc: &Arc<Mutex<RouteBindings>>,
        request: &HttpRequest,
        compacting: bool,
        snapshot: &RouterSnapshot,
    ) -> Result<Option<Self>> {
        let Some(key) = portable_request_key(request) else {
            return Ok(None);
        };
        let Some(ticket) = bindings.portable_tickets.get_mut(&key) else {
            return Ok(None);
        };
        ticket.expire();
        if !compacting {
            anyhow::ensure!(
                !matches!(ticket.state, "prepared" | "running"),
                "此会话正在准备可移植摘要，请完成后再发送请求"
            );
            return Ok(None);
        }
        if ticket.state == "completed" {
            return Ok(None);
        }
        anyhow::ensure!(
            ticket.state == "prepared",
            "可移植摘要任务已失效或正在运行，请重新准备"
        );
        let source_matches = bindings.routes.get(&key).is_some_and(|binding| {
            binding.generation == ticket.generation
                && binding.provider_id == ticket.source.provider_id
                && binding.upstream_model == ticket.model
                && binding.context_config == Some(ticket.source.context_config)
        });
        if !source_matches
            || !snapshot
                .routes
                .get(&ticket.source.provider_id)
                .is_some_and(|route| {
                    route.context_config == ticket.source.context_config
                        && route.models.contains(&ticket.model)
                })
        {
            ticket.state = "failed";
            anyhow::bail!("源线路或模型已变化，请重新准备可移植摘要");
        }
        if !snapshot
            .routes
            .get(&ticket.target.provider_id)
            .is_some_and(|route| {
                route.context_config == ticket.target.context_config
                    && route.models.contains(&ticket.target_model)
            })
        {
            ticket.state = "failed";
            anyhow::bail!("目标线路或模型已变化，请重新准备可移植摘要");
        }
        ticket.state = "running";
        let retry_source = std::mem::take(&mut ticket.retry_source)
            && bindings
                .portable_source_retries
                .get(&key)
                .is_some_and(|retry| {
                    retry.expires_at > Instant::now()
                        && retry.identity
                            == retry_identity(
                                &ticket.source,
                                &ticket.model,
                                &ticket.target,
                                &ticket.target_model,
                                ticket.generation,
                            )
                });
        let attempt = Self {
            rollout_boundary: ticket.rollout_boundary.clone(),
            plain_only: ticket.plain_inputs.is_some(),
            bindings: Arc::clone(bindings_arc),
            key,
            token: ticket.token.clone(),
            generation: ticket.generation,
            source: Arc::clone(&ticket.source),
            model: ticket.model.clone(),
            target: Arc::clone(&ticket.target),
            target_model: ticket.target_model.clone(),
            uses_target: false,
            retry_source,
            completed: false,
        };
        if retry_source {
            bindings.portable_source_retries.remove(&attempt.key);
        }
        Ok(Some(attempt))
    }

    pub(super) fn prepare_target(
        &mut self,
        body: &mut Value,
        cache: &PortableHistorySnapshot,
        metadata: Option<&serde_json::Map<String, Value>>,
        permit: &mut Option<OwnedSemaphorePermit>,
        body_budget: &Arc<Semaphore>,
    ) -> TargetPreparation {
        let Some(input_limit) = self.target_input_limit(body, metadata) else {
            return TargetPreparation::Rejected;
        };
        let restoration = match cache.try_restoration(&self.key, &self.source, &self.model, body) {
            Ok(restoration) => restoration,
            Err(RestoreError::CacheMiss) => return TargetPreparation::CacheMiss { input_limit },
            Err(RestoreError::Rejected) => return TargetPreparation::Rejected,
        };
        let Some(restored) =
            self.prepare_target_with_restoration(restoration, input_limit, permit, body_budget)
        else {
            return TargetPreparation::Rejected;
        };
        *body = restored;
        TargetPreparation::Prepared
    }

    fn target_input_limit(
        &self,
        body: &Value,
        metadata: Option<&serde_json::Map<String, Value>>,
    ) -> Option<u64> {
        if self.retry_source {
            return None;
        }
        Self::effective_window(metadata)?
            .checked_sub(gateway_compaction_output_budget(body, metadata).ok()?)
    }

    pub(super) fn effective_window(
        metadata: Option<&serde_json::Map<String, Value>>,
    ) -> Option<u64> {
        let metadata = metadata.filter(|metadata| {
            matches!(
                metadata.get("codey_context_source").and_then(Value::as_str),
                Some("official_catalog" | "user_declared" | "plugin_declared")
            )
        })?;
        let window = metadata
            .get("context_window")
            .and_then(Value::as_u64)
            .filter(|n| *n > 0)?;
        let window = window.saturating_mul(
            metadata
                .get("effective_context_window_percent")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .min(100),
        ) / 100;
        Some(
            metadata
                .get("max_context_window")
                .and_then(Value::as_u64)
                .filter(|limit| *limit > 0)
                .map_or(window, |limit| window.min(limit)),
        )
    }

    pub(super) fn prepare_local_handoff(
        &self,
        local: LocalHandoff<'_>,
        body: &Value,
        cache: &PortableHistorySnapshot,
        metadata: Option<&serde_json::Map<String, Value>>,
        permit: &Option<OwnedSemaphorePermit>,
        body_budget: &Arc<Semaphore>,
    ) -> TargetPreparation {
        use handoff_selection::Rejection;
        if self.retry_source {
            return TargetPreparation::LocalRejected(Rejection::new("source_retry", 0));
        }
        let Some(window) = Self::effective_window(metadata) else {
            return TargetPreparation::LocalRejected(Rejection::new("unknown_target_window", 0));
        };
        let Ok(default_reserve) = gateway_compaction_output_budget(body, metadata) else {
            return TargetPreparation::LocalRejected(Rejection::new("invalid_output_reserve", 0));
        };
        let reserve = ["max_output_tokens", "max_tokens"]
            .iter()
            .filter_map(|key| body.get(key)?.as_u64())
            .max()
            .unwrap_or(default_reserve);
        let input_limit = window.saturating_sub(reserve);
        let response = if input_items(body)
            .iter()
            .any(portable_history::is_opaque_compaction)
        {
            if self.plain_only {
                return TargetPreparation::LocalRejected(Rejection::new(
                    "history_changed",
                    reserve,
                ));
            }
            if input_limit < 1024 {
                return TargetPreparation::LocalRejected(Rejection::new(
                    "insufficient_budget",
                    reserve,
                ));
            }
            match cache.try_restoration(&self.key, &self.source, &self.model, body) {
                Ok(plan) => {
                    self.select_restored_handoff(local, plan, input_limit, permit, body_budget)
                }
                Err(RestoreError::CacheMiss) => {
                    return TargetPreparation::CacheMiss { input_limit };
                }
                Err(RestoreError::Rejected) => Err(Rejection::new("rejected_preimage", 0)),
            }
        } else {
            self.select_handoff(local, body, input_limit)
        };
        match response {
            Ok(value) => TargetPreparation::Local(value),
            Err(reason) => TargetPreparation::LocalRejected(reason.with_reserve(reserve)),
        }
    }

    pub(super) fn select_restored_handoff(
        &self,
        local: LocalHandoff<'_>,
        plan: PortableHistoryRestore<'_>,
        input_limit: u64,
        permit: &Option<OwnedSemaphorePermit>,
        body_budget: &Arc<Semaphore>,
    ) -> Result<Value, handoff_selection::Rejection> {
        let memory = handoff_selection::Rejection::new("restoration_memory_limit", 0);
        let _extra = reserve_request_body_budget_growth(
            permit.as_ref(),
            body_budget,
            plan.request_budget_bytes().ok_or(memory)?,
        )
        .map_err(|_| memory)?;
        self.select_handoff(
            local,
            &plan
                .materialize()
                .ok_or(handoff_selection::Rejection::new("invalid_preimage", 0))?,
            input_limit,
        )
    }

    fn select_handoff(
        &self,
        local: LocalHandoff<'_>,
        body: &Value,
        input_limit: u64,
    ) -> Result<Value, handoff_selection::Rejection> {
        handoff_selection::select(
            body,
            input_limit,
            local.budget,
            self.key
                .strip_prefix("thread-id:")
                .ok_or(handoff_selection::Rejection::new("unknown_thread", 0))?,
            self.rollout_boundary.clone(),
            local.token,
            &self.target_model,
        )
    }

    pub(super) fn prepare_target_with_restoration(
        &mut self,
        restoration: PortableHistoryRestore<'_>,
        input_limit: u64,
        permit: &mut Option<OwnedSemaphorePermit>,
        body_budget: &Arc<Semaphore>,
    ) -> Option<Value> {
        if self.retry_source || restoration.input_token_bound()? > input_limit {
            return None;
        }
        let required_bytes = restoration.request_budget_bytes()?;
        // 新增许可先独立持有；恢复或校验失败时自动归还，原请求预算保持不变。
        let additional_permit =
            reserve_request_body_budget_growth(permit.as_ref(), body_budget, required_bytes)
                .ok()?;
        let restored = restoration.materialize()?;
        if let Some(additional_permit) = additional_permit {
            if let Some(held) = permit.as_mut() {
                held.merge(additional_permit);
            } else {
                *permit = Some(additional_permit);
            }
        }
        self.uses_target = true;
        Some(restored)
    }

    pub(crate) async fn target_metadata(
        &self,
        snapshot: &RouterSnapshot,
    ) -> Option<serde_json::Map<String, Value>> {
        let metadata = load_runtime_context_metadata().await;
        portable_model_metadata(
            &metadata,
            snapshot,
            &self.target.provider_id,
            &self.target_model,
        )
    }

    // 上游拒绝容量估算时，下一次由用户发起的同身份交接只尝试源线路一次。
    pub(crate) fn target_context_rejected(&mut self) {
        if !self.uses_target {
            return;
        }
        let mut bindings = self
            .bindings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !bindings.routes.get(&self.key).is_some_and(|binding| {
            binding.generation == self.generation
                && binding.provider_id == self.source.provider_id
                && binding.upstream_model == self.model
                && binding.context_config == Some(self.source.context_config)
        }) {
            return;
        }
        let identity = retry_identity(
            &self.source,
            &self.model,
            &self.target,
            &self.target_model,
            self.generation,
        );
        if let Some(ticket) = bindings.portable_tickets.get_mut(&self.key)
            && ticket.token == self.token
            && ticket.state == "running"
            && retry_identity(
                &ticket.source,
                &ticket.model,
                &ticket.target,
                &ticket.target_model,
                ticket.generation,
            ) == identity
        {
            // 错误响应尚未写完时，状态查询和失败清理也必须可用。
            // 外层 CompactionGuard 继续阻止并发压缩，直到当前响应处理结束。
            ticket.state = "failed";
            remember_source_retry(
                &mut bindings.portable_source_retries,
                &self.key,
                identity,
                Instant::now(),
            );
        }
    }

    pub(crate) fn route(&self) -> &Arc<RouteTarget> {
        if self.uses_target {
            &self.target
        } else {
            &self.source
        }
    }

    pub(crate) fn upstream_model(&self) -> &str {
        if self.uses_target {
            &self.target_model
        } else {
            &self.model
        }
    }

    pub(crate) fn complete(&mut self) {
        self.completed = true;
    }

    pub(super) fn reject_plain(&self, reason: handoff_selection::Rejection) {
        let mut bindings = self
            .bindings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(ticket) = bindings.portable_tickets.get_mut(&self.key)
            && ticket.token == self.token
            && ticket.state == "running"
            && let Some(inputs) = ticket.plain_inputs
        {
            ticket.local_rejection = Some(reason);
            ticket.state = "failed";
            if bindings
                .routes
                .get(&self.key)
                .is_some_and(|binding| binding.generation == self.generation)
            {
                bindings
                    .handoff_history
                    .entry(self.key.clone())
                    .or_default()
                    .plain_rejection = Some((
                    handoff_selection::HandoffTarget::new(&self.target, &self.target_model),
                    inputs,
                ));
            }
        }
    }
}

impl Drop for PortableAttempt {
    fn drop(&mut self) {
        let mut bindings = self
            .bindings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(ticket) = bindings.portable_tickets.get_mut(&self.key)
            && ticket.token == self.token
            && ticket.state == "running"
        {
            ticket.state = if self.completed {
                "completed"
            } else {
                "failed"
            };
        }
    }
}

// None denotes an unresolved delta; it cannot replace the stored history state.
pub(crate) fn resolved_history_portability(body: &Value) -> Option<bool> {
    if validate_cross_route_history_items(body).is_err() {
        Some(false)
    } else if responses_previous_response_id(body).is_none() {
        Some(true)
    } else {
        None
    }
}

/// 原生压缩完整交付前不修改共享绑定，失败或取消仍沿用原历史的线路身份。
/// 提交时只更新准备后未变化的 key，保留并发请求写入的新绑定。
pub(crate) struct PendingNativeCompactionBinding {
    bindings: Arc<Mutex<RouteBindings>>,
    expected: Vec<(String, Option<u64>)>,
    prepared_generation: u64,
    resolved: RouteSelection,
    refresh_session: bool,
}

impl PendingNativeCompactionBinding {
    pub(crate) fn prepare(
        bindings: &Arc<Mutex<RouteBindings>>,
        keys: &[String],
        resolved: &RouteSelection,
        refresh_session: bool,
    ) -> Self {
        let stored = bindings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let expected = keys
            .iter()
            .map(|key| {
                (
                    key.clone(),
                    stored.routes.get(key).map(|binding| binding.generation),
                )
            })
            .collect();
        Self {
            bindings: Arc::clone(bindings),
            expected,
            prepared_generation: stored.next_generation,
            resolved: resolved.clone(),
            refresh_session,
        }
    }

    pub(crate) fn complete(self) {
        self.commit(true, None, None, false);
    }

    // Keep the generation guards from before the first attempt, even if a 429 changed
    // the destination while a different request for the same thread was in flight.
    pub(super) fn complete_on(mut self, target: Option<RouteSelection>) {
        if let Some(target) = target {
            self.resolved = target;
        }
        self.complete();
    }

    pub(super) fn commit(
        self,
        native: bool,
        portable: Option<bool>,
        bytes: Option<(u64, bool)>,
        incremental: bool,
    ) {
        let mut bindings = self
            .bindings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let keys = self
            .expected
            .into_iter()
            .filter_map(|(key, generation)| {
                let current = bindings.routes.get(&key).map(|binding| binding.generation);
                let unchanged = match generation {
                    Some(generation) => current == Some(generation),
                    // 淘汰后不保留每个 key 的版本；全局版本变化时，无法排除新建后又被淘汰。
                    None => {
                        current.is_none() && bindings.next_generation == self.prepared_generation
                    }
                };
                unchanged.then_some(key)
            })
            .collect::<Vec<_>>();
        bindings.remember_with_handoff_size(
            &keys,
            &self.resolved,
            self.refresh_session,
            native,
            portable,
            bytes,
            incremental,
        );
    }
}

impl RouteBindings {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn remember_with_handoff_size(
        &mut self,
        keys: &[String],
        resolved: &RouteSelection,
        refresh_session: bool,
        native: bool,
        portable: Option<bool>,
        bytes: Option<(u64, bool)>,
        incremental: bool,
    ) {
        let history = bytes.and_then(|(bytes, unsupported)| {
            let key = keys.iter().find(|key| key.starts_with("thread-id:"))?;
            let previous = self.handoff_history.get(key).filter(|_| incremental);
            Some((
                key,
                previous.map_or(0, |h| h.text_bytes).saturating_add(bytes),
                unsupported || previous.is_some_and(|h| h.unsupported),
            ))
        });
        self.remember_resolved(keys, resolved, refresh_session, native, portable);
        if let Some((key, text_bytes, unsupported)) = history {
            self.handoff_history.insert(
                key.clone(),
                handoff_selection::HistoryObservation {
                    text_bytes,
                    unsupported,
                    ..Default::default()
                },
            );
        }
    }

    pub(crate) fn remember_resolved(
        &mut self,
        keys: &[String],
        resolved: &RouteSelection,
        refresh_session: bool,
        native_compaction: bool,
        history_portable: Option<bool>,
    ) {
        let portable = keys
            .iter()
            .map(|key| {
                (
                    key.clone(),
                    self.routes.get(key).is_some_and(|binding| {
                        binding.portable
                            && binding.provider_id == resolved.provider_id
                            && binding.context_config == Some(resolved.route.context_config)
                            && binding.upstream_model == resolved.upstream_model
                    }),
                )
            })
            .collect::<HashMap<_, _>>();
        self.remember(keys, &resolved.provider_id, refresh_session);
        for key in keys {
            if let Some(binding) = self.routes.get_mut(key)
                && binding.provider_id == resolved.provider_id
                && binding.upstream_model.is_empty()
            {
                binding.upstream_model = resolved.upstream_model.clone();
                binding.context_config = Some(resolved.route.context_config);
                binding.portable = !native_compaction
                    && history_portable
                        .unwrap_or_else(|| portable.get(key).copied().unwrap_or(false));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_retry_cache_prunes_expired_then_evicts_the_earliest_expiry() {
        let now = Instant::now();
        let mut retries = HashMap::new();
        for i in 0..MAX_PORTABLE_SOURCE_RETRIES {
            remember_source_retry(
                &mut retries,
                &i.to_string(),
                [0; 32],
                now + Duration::from_millis(i as u64),
            );
        }
        let next = now + Duration::from_secs(1);
        retries.get_mut("2").unwrap().expires_at = next;
        remember_source_retry(&mut retries, "first", [1; 32], next);
        assert!(!retries.contains_key("2"));
        assert!(retries.contains_key("0"));
        remember_source_retry(&mut retries, "second", [2; 32], next);
        assert!(!retries.contains_key("0"));
        assert_eq!(retries.len(), MAX_PORTABLE_SOURCE_RETRIES);
    }

    fn cold_native_history(source: &str, target: &str) -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        let records = [
            json!({"type":"session_meta","payload":{"id":"parent","model_provider":"codey_router"}}),
            json!({"type":"compacted","payload":{
                "replacement_history":[{"type":"compaction","encrypted_content":"source-ciphertext"}],
                "resume_metadata":{"previous_turn_settings":{"model":source}}
            }}),
            json!({"type":"turn_context","payload":{"model":target}}),
        ];
        std::fs::write(
            home.path().join("rollout-parent.jsonl"),
            records
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        let db = rusqlite::Connection::open(home.path().join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads (id TEXT, rollout_path TEXT, model TEXT);")
            .unwrap();
        db.execute(
            "INSERT INTO threads VALUES ('parent','rollout-parent.jsonl',?1)",
            [target],
        )
        .unwrap();
        home
    }

    #[tokio::test]
    async fn official_account_switch_preflight_preserves_native_history_without_source_quota() {
        official_account_preflight(false).await;
    }

    #[tokio::test]
    async fn handoff_selection_official_same_model_direct_replay_until_rejected() {
        official_account_preflight(true).await;
    }

    #[tokio::test]
    async fn official_account_switch_websocket_commits_before_the_next_continuation() {
        let (mut config, upstream, source, target, model) = fixture_config("provider-model").await;
        let home = tempfile::tempdir().unwrap();
        for profile in &mut config.profiles {
            profile.supports_websockets = true;
        }
        config.portable_handoff_v2 = true;
        config.route_request_log.enabled = true;
        config.route_request_log.backend = crate::config::RouteRequestLogBackend::Sqlite;
        let router = LocalRouter::start_with_logger(
            &config,
            Arc::new(RouteRequestLogController::with_root(home.path().to_owned())),
        )
        .await
        .unwrap();
        {
            let mut guard = router.snapshot.write().unwrap();
            let snapshot = Arc::make_mut(&mut guard);
            for account in [&source, &target] {
                let route = Arc::make_mut(snapshot.routes.get_mut(account).unwrap());
                route.official_account = true;
                route.upstream_url = Ok("https://chatgpt.com/backend-api/codex/responses".into());
                route.upstream_proxy = Some("http://127.0.0.1:9".into());
                let path = home.path().join(format!("{account}.json"));
                std::fs::write(
                    &path,
                    json!({"auth_mode":"chatgpt","tokens":{
                        "access_token":format!("fixture-{account}"), "account_id":account
                    }})
                    .to_string(),
                )
                .unwrap();
                route.official_auth = Some(OfficialRouteAuth {
                    account_id: account.clone(),
                    email: None,
                    path: path.clone(),
                    record_path: path,
                    siwc_path: None,
                    accepts_incoming_authorization: false,
                });
            }
        }
        let mock = tokio::spawn(async move {
            for ids in [&["resp-a"][..], &["resp-b1", "resp-b2"], &["rejected"]] {
                let (stream, _) = upstream.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                for &id in ids {
                    let msg = ws.next().await.unwrap().unwrap();
                    let request: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
                    assert_eq!(request["type"], "response.create");
                    if id == "resp-b1" {
                        assert!(request["previous_response_id"].is_null());
                        assert!(request["input"].to_string().contains("seed on A"));
                    } else if id == "resp-b2" {
                        assert_eq!(request["previous_response_id"], "resp-b1");
                    } else if id == "rejected" {
                        assert!(request["previous_response_id"].is_null());
                        assert!(request["input"].to_string().contains("continue on B"));
                    }
                    let event = if id == "rejected" {
                        json!({"type":"error","status":400,"error":{"code":"invalid_encrypted_content","message":"ciphertext rejected"}})
                    } else {
                        json!({"type":"response.completed","response":{"id":id,"status":"completed","output":[]}})
                    };
                    ws.send(WebSocketMessage::Text(event.to_string().into()))
                        .await
                        .unwrap();
                }
            }
        });
        let mut ws = super::super::tests::connect_router_websocket_with_headers(
            &router.endpoint(),
            &[("thread-id", "parent")],
        )
        .await;
        let source_route = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        let mut previous = Value::Null;
        for (account, input, id) in [
            (&source, "seed on A", "resp-a"),
            (&target, "switch to B", "resp-b1"),
            (&target, "continue on B", "resp-b2"),
            (&source, "try A again", "rejected"),
        ] {
            let mut body = json!({"type":"response.create","model":model_alias(account, &model),"input":input});
            if !previous.is_null() {
                body["previous_response_id"] = previous.take();
            }
            ws.send(WebSocketMessage::Text(body.to_string().into()))
                .await
                .unwrap();
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let event: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            let bindings = router.bindings.lock().unwrap();
            let binding = &bindings.routes["thread-id:parent"];
            if id == "rejected" {
                assert_eq!(event["type"], "response.failed", "{event}");
                assert_eq!(event["response"]["error"]["codey"]["httpStatus"], 400);
                assert_eq!(
                    event["response"]["error"]["codey"]["originalCode"],
                    "invalid_encrypted_content"
                );
                assert_eq!(binding.provider_id, target);
                assert!(
                    bindings.handoff_history["thread-id:parent"]
                        .rejected_target
                        .as_ref()
                        .is_some_and(|rejected| rejected.matches(&source_route))
                );
            } else {
                assert_eq!(event["type"], "response.completed", "{id}: {event}");
                assert_eq!(event["response"]["status"], "completed");
                assert_eq!(event["response"]["id"], id);
                assert_eq!(&binding.provider_id, account);
                previous = event["response"]["id"].clone();
            }
        }
        mock.await.unwrap();
        ws.close(None).await.unwrap();
        assert_eq!(
            router
                .portable_compaction_from_home(
                    "prepare",
                    &json!({"threadId":"parent","targetProviderId":source,"targetModel":model}),
                    home.path()
                )
                .unwrap()["required"],
            true
        );
        router.stop().await.unwrap();
        let log = crate::route_request_log::query_route_request_logs(
            home.path(),
            config.route_request_log.backend,
            Default::default(),
        )
        .unwrap();
        let target_turns: Vec<_> = log
            .items
            .iter()
            .filter(|r| r.provider.as_ref() == Some(&target))
            .collect();
        assert_eq!(target_turns.len(), 2);
        for turn in target_turns {
            assert_eq!(turn.request_protocol, "ws");
            assert_eq!(turn.upstream_transport.as_deref(), Some("ws"));
            assert_eq!(turn.status_code, Some(200));
        }
    }

    #[tokio::test]
    async fn handoff_selection_same_route_model_change_replays_until_rejected_or_long() {
        let (router, upstream, _, target, model) = fixture().await;
        let home = tempfile::tempdir().unwrap();
        {
            let mut guard = router.snapshot.write().unwrap();
            let snapshot = Arc::make_mut(&mut guard);
            snapshot.portable_handoff_v2 = true;
            snapshot.portable_handoff_threshold_tokens = 4096;
            Arc::make_mut(snapshot.routes.get_mut(&target).unwrap())
                .models
                .insert(model.clone());
            snapshot
                .raw_models
                .entry(model.clone())
                .or_default()
                .push(AliasTarget {
                    provider_id: target.clone(),
                    model: model.clone(),
                });
        }
        bind_source(&router, &target, &model);
        let prepare = |model: &str| {
            router
                .portable_compaction_from_home(
                    "prepare",
                    &json!({"threadId":"parent","targetProviderId":target,"targetModel":model}),
                    home.path(),
                )
                .unwrap()
        };
        // 原生压缩后的绑定含密文，同线路可先原样尝试。
        assert!(!router.bindings.lock().unwrap().routes["thread-id:parent"].portable);
        assert_eq!(prepare("target-model")["required"], false);
        let mock = tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["input"][0]["encrypted_content"], "native");
            write_json_response(&mut socket, 400, &json!({"error":{"code":"invalid_encrypted_content","message":"incompatible model"}})).await.unwrap();
        });
        let response = post(
            &client(),
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            json!([{"type":"compaction","encrypted_content":"native"}]),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status(), 400);
        mock.await.unwrap();
        assert_eq!(
            router.bindings.lock().unwrap().routes["thread-id:parent"].upstream_model,
            model
        );
        assert_eq!(prepare(&model)["required"], false);
        let rejected = prepare("target-model");
        assert_eq!(rejected["required"], true);
        router
            .portable_compaction(
                "cancel",
                &json!({"threadId":"parent","token":rejected["token"]}),
            )
            .unwrap();
        let resolved = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&target), None)
            .unwrap();
        router.bindings.lock().unwrap().remember_with_handoff_size(
            &["thread-id:parent".into()],
            &resolved,
            false,
            false,
            Some(true),
            Some((20_000, false)),
            false,
        );
        assert_eq!(prepare(&model)["required"], false);
        assert_eq!(prepare("target-model")["required"], true);
        router.stop().await.unwrap();
    }

    async fn official_account_preflight(v2: bool) {
        for siwc in [false, true] {
            let (router, _upstream, source, target, _) = fixture().await;
            {
                let mut snapshot = router.snapshot.write().unwrap();
                let snapshot = Arc::make_mut(&mut snapshot);
                snapshot.portable_handoff_v2 = v2;
                snapshot
                    .raw_models
                    .entry("target-model".into())
                    .or_default()
                    .push(AliasTarget {
                        provider_id: source.clone(),
                        model: "target-model".into(),
                    });
                for id in [&source, &target] {
                    let route = Arc::make_mut(snapshot.routes.get_mut(id).unwrap());
                    route.official_account = true;
                    route.upstream_url =
                        Ok("https://chatgpt.com/backend-api/codex/responses".into());
                    if siwc {
                        route.upstream_url = Ok("https://api.openai.com/v1/responses".into());
                        route.official_auth = Some(OfficialRouteAuth {
                            account_id: id.clone(),
                            email: None,
                            path: PathBuf::new(),
                            record_path: PathBuf::new(),
                            siwc_path: Some(PathBuf::from("fixture-siwc")),
                            accepts_incoming_authorization: false,
                        });
                    }
                    route.models.insert("target-model".into());
                }
            }
            let home = cold_native_history("target-model", "route-b/target-model");
            let path = home.path().join("rollout-parent.jsonl");
            let contents = std::fs::read_to_string(&path)
                .unwrap()
                .replace("codey_router", "openai");
            std::fs::write(&path, &contents).unwrap();
            let payload =
                json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
            assert_eq!(
                router
                    .portable_compaction_from_home("prepare", &payload, home.path())
                    .unwrap()["required"],
                false
            );
            assert!(router.bindings.lock().unwrap().routes.is_empty());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), contents);
            bind_source(&router, &source, "target-model");
            let before = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
            assert_eq!(before.provider_id, source);
            assert_eq!(
                router.portable_compaction("prepare", &payload).unwrap()["required"],
                false
            );
            assert_binding_unchanged(&router, &before);
            assert!(router.bindings.lock().unwrap().portable_tickets.is_empty());
            if v2 {
                let rejected = handoff_selection::HandoffTarget::new(
                    &router.snapshot.read().unwrap().routes[&target],
                    "target-model",
                );
                router
                    .bindings
                    .lock()
                    .unwrap()
                    .handoff_history
                    .entry("thread-id:parent".into())
                    .or_default()
                    .rejected_target = Some(rejected);
                assert_eq!(
                    router.portable_compaction("prepare", &payload).unwrap()["required"],
                    true
                );
            }
            {
                let snapshot = router.snapshot.read().unwrap();
                let route = snapshot.routes[&target].as_ref().clone();
                assert!(!before.can_replay_official_history(&snapshot, &route, "other-model"));
                let mut changed = route.clone();
                changed.upstream_url =
                    Ok("https://example.test/backend-api/codex/responses".into());
                assert!(!before.can_replay_official_history(&snapshot, &changed, "target-model"));
                changed = route.clone();
                changed.official_account = false;
                assert!(!before.can_replay_official_history(&snapshot, &changed, "target-model"));
                changed = route;
                changed.upstream_url = Ok("https://api.openai.com/v1/responses?custom=1".into());
                assert!(!before.can_replay_official_history(&snapshot, &changed, "target-model"));
            }
            router.stop().await.unwrap();
        }
    }

    #[test]
    fn official_account_switch_keeps_ciphertext_but_rejects_incomplete_history() {
        let body = json!({"input":[
            {"type":"compaction","id":"cmp-original","encrypted_content":"original-ciphertext"},
            {"type":"reasoning","id":"rs-original","encrypted_content":"reasoning-ciphertext"},
            {"type":"function_call","call_id":"call-1","name":"read","arguments":"{}"},
            {"type":"function_call_output","call_id":"call-1","output":"saved result"},
            {"role":"user","content":"resume"}
        ]});
        assert!(validate_cross_route_context(&body).is_err());
        assert!(validate_official_account_switch_context(&body).is_ok());
        let mut normalized = body.clone();
        normalize_native_responses_context(&mut normalized, false);
        assert_eq!(normalized, body);
        for invalid in [
            json!({"previous_response_id":"resp-a","input":body["input"]}),
            json!({"input":[{"type":"item_reference","id":"cmp-original"}]}),
            json!({"input":[{"type":"compaction","encrypted_content":""}]}),
            json!({"input":[{"type":"function_call_output","call_id":"missing","output":"result"}]}),
        ] {
            assert!(validate_official_account_switch_context(&invalid).is_err());
        }
    }

    #[tokio::test]
    async fn portable_compaction_cold_native_history_restores_source_before_target() {
        missing_preimage_uses_source(false).await;
    }

    #[tokio::test]
    async fn handoff_selection_missing_both_preimages_uses_source() {
        missing_preimage_uses_source(true).await;
    }

    async fn missing_preimage_uses_source(v2: bool) {
        let (router, upstream, source, target, model) = fixture().await;
        Arc::make_mut(&mut router.snapshot.write().unwrap()).portable_handoff_v2 = v2;
        let source_alias = model_alias(&source, &model);
        let target_alias = model_alias(&target, "target-model");
        let home = cold_native_history(&source_alias, &target_alias);
        let before = std::fs::read(home.path().join("rollout-parent.jsonl")).unwrap();
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepared = router
            .portable_compaction_from_home("prepare", &payload, home.path())
            .unwrap();
        assert_eq!(prepared["required"], true);
        assert_eq!(prepared["sourceProviderId"], source);
        assert_eq!(prepared["sourceModel"], model);
        let upstream_task = tokio::spawn(async move {
            for stage in 0..2 {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                if stage == 0 {
                    assert_eq!(body["model"], "provider-model");
                    assert_eq!(body["input"][0]["encrypted_content"], "source-ciphertext");
                } else {
                    assert_eq!(body["model"], "target-model");
                    assert_eq!(body["input"][0]["content"][0]["text"], "portable handoff");
                    assert!(!body.to_string().contains("source-ciphertext"));
                }
                write_json_response(&mut socket, 200, &json!({"id":"reply","status":"completed",
                    "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"portable handoff"}]}]})).await.unwrap();
            }
        });
        let client = client();
        let response = post(&client, &router, "parent", &target_alias,
            json!([{"type":"compaction","encrypted_content":"source-ciphertext"},{"type":"compaction_trigger"}]))
            .send().await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let result: Value = response.json().await.unwrap();
        router
            .portable_compaction(
                "confirm",
                &json!({"threadId":"parent","token":prepared["token"]}),
            )
            .unwrap();
        assert_eq!(
            post(
                &client,
                &router,
                "parent",
                &target_alias,
                result["output"].clone()
            )
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            200
        );
        upstream_task.await.unwrap();
        assert_eq!(
            std::fs::read(home.path().join("rollout-parent.jsonl")).unwrap(),
            before
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_cold_source_never_falls_back_or_overwrites_active_binding() {
        let (router, _upstream, source, target, model) = fixture().await;
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        for invalid_source in [
            "missing/provider-model".to_string(),
            model_alias(&source, "disabled-model"),
            model.clone(),
        ] {
            let home = cold_native_history(&invalid_source, &model_alias(&target, "target-model"));
            assert!(
                router
                    .portable_compaction_from_home("prepare", &payload, home.path())
                    .is_err()
            );
            assert!(
                !router
                    .bindings
                    .lock()
                    .unwrap()
                    .routes
                    .contains_key("thread-id:parent")
            );
        }
        let home = cold_native_history(
            &model_alias(&source, &model),
            &model_alias(&target, "target-model"),
        );
        bind_source(&router, &target, "target-model");
        assert_eq!(
            router
                .portable_compaction_from_home("prepare", &payload, home.path())
                .unwrap()["required"],
            false
        );
        assert_eq!(
            router.bindings.lock().unwrap().routes["thread-id:parent"].provider_id,
            target
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_source_quota_failure_preserves_route_for_explicit_switch() {
        for native in [false, true] {
            let (router, upstream, source, target, model) =
                fixture_with_target_model("provider-model").await;
            let home = tempfile::tempdir().unwrap();
            let visible = json!({"role":"user","content":"complete visible history"});
            let history = if native {
                json!([
                    {"type":"compaction","encrypted_content":"source-only-ciphertext"},
                    {"role":"user","content":"continue after compaction"}
                ])
            } else {
                json!([visible.clone()])
            };
            let expected_history = history.clone();
            let mock = tokio::spawn(async move {
                for stage in 0..if native { 2 } else { 3 } {
                    let (mut socket, _) = upstream.accept().await.unwrap();
                    let request = read_http_request(&mut socket).await.unwrap();
                    assert_eq!(
                        incoming_header(&request, "authorization"),
                        Some(if stage == 2 {
                            "Bearer sk-target"
                        } else {
                            "Bearer sk-upstream"
                        })
                    );
                    let body: Value = serde_json::from_slice(&request.body).unwrap();
                    assert_eq!(body["model"], "provider-model");
                    if stage > 0 {
                        assert_eq!(body["input"], expected_history);
                    }
                    if stage == 1 {
                        write_json_response(
                            &mut socket,
                            429,
                            &json!({"error":{
                                "code":"usage_limit_reached","message":"source account quota exhausted"
                            }}),
                        )
                        .await
                        .unwrap();
                    } else {
                        let output = if native {
                            json!([{"type":"compaction","encrypted_content":"source-only-ciphertext"}])
                        } else {
                            json!([])
                        };
                        write_json_response(
                            &mut socket,
                            200,
                            &json!({
                                "id":"reply","status":"completed","output":output
                            }),
                        )
                        .await
                        .unwrap();
                    }
                }
            });
            let client = client();
            let first_input = if native {
                json!([visible, {"type":"compaction_trigger"}])
            } else {
                history.clone()
            };
            let first = post(
                &client,
                &router,
                "parent",
                &model_alias(&source, &model),
                first_input,
            )
            .send()
            .await
            .unwrap();
            assert_eq!(first.status().as_u16(), 200);
            let _ = first.bytes().await.unwrap();
            let failed = post(
                &client,
                &router,
                "parent",
                &model_alias(&source, &model),
                history.clone(),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(failed.status().as_u16(), 429);
            let error = failed.text().await.unwrap();
            assert!(error.contains("source account quota exhausted"), "{error}");

            let binding = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
            assert_eq!(binding.provider_id, source);
            assert_eq!(binding.upstream_model, model);
            assert_eq!(binding.portable, !native);
            let prepared = router
                .portable_compaction_from_home(
                    "prepare",
                    &json!({
                        "threadId":"parent","targetProviderId":target,"targetModel":model
                    }),
                    home.path(),
                )
                .unwrap();
            assert_eq!(prepared["required"], native);
            assert_binding_unchanged(&router, &binding);
            if native {
                assert_eq!(prepared["sourceProviderId"], source);
                assert_eq!(prepared["sourceModel"], model);
                let bindings = router.bindings.lock().unwrap();
                let ticket = &bindings.portable_tickets["thread-id:parent"];
                assert_eq!(ticket.source.provider_id, source);
                assert_eq!(ticket.target.provider_id, target);
                assert_eq!(ticket.state, "prepared");
            } else {
                let resumed = post(
                    &client,
                    &router,
                    "parent",
                    &model_alias(&target, &model),
                    history,
                )
                .send()
                .await
                .unwrap();
                assert_eq!(resumed.status().as_u16(), 200);
                let _ = resumed.bytes().await.unwrap();
                assert_eq!(
                    router.bindings.lock().unwrap().routes["thread-id:parent"].provider_id,
                    target
                );
            }
            mock.await.unwrap();
            router.stop().await.unwrap();
        }
    }

    #[test]
    fn cross_route_compaction_trigger_is_an_operation_not_history() {
        let valid = json!({"input":[{"role":"user","content":"full history"},{"type":"compaction_trigger"}]});
        assert!(validate_cross_route_context(&valid).is_ok());
        assert!(validate_portable_context(&valid).is_err());
        for input in [
            json!([{"type":"compaction","encrypted_content":"opaque"},{"type":"compaction_trigger"}]),
            json!([{"type":"compaction_trigger"},{"role":"user","content":"next"}]),
            json!([{"type":"compaction_trigger","encrypted_content":"opaque"}]),
            json!([{"role":"user","content":[{"type":"compaction_trigger"}]}]),
            json!([{"type":"item_reference","id":"old"},{"type":"compaction_trigger"}]),
        ] {
            assert!(validate_cross_route_context(&json!({"input":input})).is_err());
        }
    }

    #[test]
    fn portable_compaction_unrestored_delta_cannot_establish_portability() {
        assert_eq!(
            resolved_history_portability(
                &json!({"input":"next","previous_response_id":"resp-old"})
            ),
            None
        );
        assert_eq!(
            resolved_history_portability(
                &json!({"input":[{"type":"compaction","encrypted_content":"opaque"}],"previous_response_id":"resp-old"})
            ),
            Some(false)
        );
        assert_eq!(
            resolved_history_portability(
                &json!({"input":[{"type":"item_reference","id":"item-old"}]})
            ),
            Some(false)
        );
        assert_eq!(
            resolved_history_portability(&json!({"input":"full history"})),
            Some(true)
        );
    }

    #[tokio::test]
    async fn portable_compaction_cross_route_full_history_can_compact_on_target() {
        let (router, upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let history = json!([{"role":"user","content":"complete visible history"},{"type":"compaction_trigger"}]);
        let expected = history.clone();
        let upstream_task = tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["input"], expected);
            assert_eq!(body["model"], "target-model");
            write_json_response(
                &mut socket,
                200,
                &json!({"id":"native","status":"completed",
                "output":[{"type":"compaction","encrypted_content":"target-ciphertext"}]}),
            )
            .await
            .unwrap();
        });
        let response = post(
            &client(),
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            history,
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        upstream_task.await.unwrap();
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_full_native_history_switch_preserves_messages_and_tools() {
        let (router, upstream, source, target, model) = fixture().await;
        let history = json!([
            {"role":"user","content":"inspect the file"},
            {"type":"function_call","call_id":"call-1","name":"read_file","arguments":"{}"},
            {"type":"function_call_output","call_id":"call-1","output":"file contents"},
            {"role":"assistant","content":[{"type":"output_text","text":"found it"}]}
        ]);
        let expected = history.clone();
        let upstream_task = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["input"], expected);
                write_json_response(&mut socket, 200, &json!({"id":"reply","output":[]}))
                    .await
                    .unwrap();
            }
        });
        let client = client();
        assert_eq!(
            post(
                &client,
                &router,
                "parent",
                &model_alias(&source, &model),
                history.clone()
            )
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            200
        );
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        assert_eq!(
            router.portable_compaction("prepare", &payload).unwrap()["required"],
            false
        );
        assert_eq!(
            post(
                &client,
                &router,
                "parent",
                &model_alias(&target, "target-model"),
                history
            )
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            200
        );
        upstream_task.await.unwrap();
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn failed_native_compaction_preserves_portable_history_and_source_binding() {
        for (status, output) in [
            (429, json!({"error":{"message":"quota exhausted"}})),
            (
                200,
                json!({"id":"invalid","status":"completed","output":[]}),
            ),
        ] {
            let (router, upstream, source, target, model) = fixture().await;
            let source_route = router
                .snapshot
                .read()
                .unwrap()
                .target_for_request(&model, Some(&source), None)
                .unwrap();
            router.bindings.lock().unwrap().remember_resolved(
                &["thread-id:parent".into()],
                &source_route,
                false,
                false,
                Some(true),
            );
            let before = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
            let upstream_task = tokio::spawn(async move {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                assert_eq!(
                    incoming_header(&request, "authorization"),
                    Some("Bearer sk-target")
                );
                write_json_response(&mut socket, status, &output)
                    .await
                    .unwrap();
            });
            let response = post(
                &client(), &router, "parent", &model_alias(&target, "target-model"),
                json!([{"role":"user","content":"complete visible history"},{"type":"compaction_trigger"}]),
            ).send().await.unwrap();
            assert_eq!(
                response.status().as_u16(),
                if status == 200 { 502 } else { status }
            );
            let _ = response.bytes().await.unwrap();
            upstream_task.await.unwrap();
            assert_binding_unchanged(&router, &before);
            assert_eq!(router.portable_compaction("prepare", &json!({
                "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
            })).unwrap()["required"], false);
            assert!(router.bindings.lock().unwrap().portable_tickets.is_empty());
            router.stop().await.unwrap();
        }
    }

    #[tokio::test]
    async fn native_compaction_binding_commit_preserves_later_requests_and_session_rules() {
        let (router, _upstream, source, target, model) = fixture().await;
        let source_route = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        let target_route = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request("target-model", Some(&target), None)
            .unwrap();
        let keys = [
            "thread-id:parent".into(),
            "session-id:parent".into(),
            "thread-id:created-later".into(),
            "thread-id:removed-later".into(),
            "thread-id:new".into(),
        ];
        router.bindings.lock().unwrap().remember_resolved(
            &keys[..2],
            &source_route,
            true,
            false,
            Some(true),
        );
        router.bindings.lock().unwrap().remember_resolved(
            &keys[3..4],
            &source_route,
            false,
            false,
            Some(true),
        );
        let session_before = router.bindings.lock().unwrap().routes[&keys[1]].clone();
        let pending =
            PendingNativeCompactionBinding::prepare(&router.bindings, &keys, &target_route, false);
        assert!(router.bindings.lock().unwrap().routes[&keys[0]].portable);
        router.bindings.lock().unwrap().remember_resolved(
            &[keys[0].clone(), keys[2].clone()],
            &source_route,
            false,
            false,
            Some(true),
        );
        let later = router.bindings.lock().unwrap().routes[&keys[0]].clone();
        let created_later = router.bindings.lock().unwrap().routes[&keys[2]].clone();
        router.bindings.lock().unwrap().routes.remove(&keys[3]);
        pending.complete();
        assert_binding_unchanged(&router, &later);
        {
            let bindings = router.bindings.lock().unwrap();
            assert_eq!(
                bindings.routes[&keys[1]].generation,
                session_before.generation
            );
            assert!(bindings.routes[&keys[1]].portable);
            assert_eq!(
                bindings.routes[&keys[2]].generation,
                created_later.generation
            );
            assert_eq!(bindings.routes[&keys[2]].provider_id, source);
            assert!(!bindings.routes.contains_key(&keys[3]));
            assert!(!bindings.routes.contains_key(&keys[4]));
            assert!(
                bindings
                    .order
                    .contains(&(keys[1].clone(), session_before.generation))
            );
        }
        PendingNativeCompactionBinding::prepare(&router.bindings, &keys[4..], &target_route, false)
            .complete();
        {
            let bindings = router.bindings.lock().unwrap();
            assert_eq!(bindings.routes[&keys[4]].provider_id, target);
            assert!(!bindings.routes[&keys[4]].portable);
        }
        PendingNativeCompactionBinding::prepare(&router.bindings, &keys[..2], &target_route, true)
            .complete();
        for key in &keys[..2] {
            let bindings = router.bindings.lock().unwrap();
            assert_eq!(bindings.routes[key].provider_id, target);
            assert!(!bindings.routes[key].portable);
        }
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn native_compaction_binding_commit_rejects_created_then_evicted_key() {
        let (router, _upstream, source, target, model) = fixture().await;
        let snapshot = router.snapshot.read().unwrap().clone();
        let source_route = snapshot
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        let target_route = snapshot
            .target_for_request("target-model", Some(&target), None)
            .unwrap();
        let keys = ["thread-id:created-then-evicted".into()];
        let pending =
            PendingNativeCompactionBinding::prepare(&router.bindings, &keys, &target_route, false);
        {
            let mut bindings = router.bindings.lock().unwrap();
            bindings.remember_resolved(&keys, &source_route, false, false, Some(true));
            let other_keys = (0..MAX_ROUTE_BINDINGS)
                .map(|index| format!("thread-id:other-{index}"))
                .collect::<Vec<_>>();
            bindings.remember_resolved(&other_keys, &source_route, false, false, Some(true));
            assert!(!bindings.routes.contains_key(&keys[0]));
        }
        let before = router.bindings.lock().unwrap().clone();
        pending.complete();
        {
            let bindings = router.bindings.lock().unwrap();
            assert!(!bindings.routes.contains_key(&keys[0]));
            assert_eq!(bindings.routes.len(), MAX_ROUTE_BINDINGS);
            assert_eq!(bindings.next_generation, before.next_generation);
            assert_eq!(bindings.order, before.order);
            for (key, expected) in &before.routes {
                assert_eq!(bindings.routes[key].generation, expected.generation);
            }
        }
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn native_compaction_existing_binding_commits_after_unrelated_write() {
        let (router, _upstream, source, target, model) = fixture().await;
        let snapshot = router.snapshot.read().unwrap().clone();
        let source_route = snapshot
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        let target_route = snapshot
            .target_for_request("target-model", Some(&target), None)
            .unwrap();
        let keys = ["thread-id:existing".into()];
        router.bindings.lock().unwrap().remember_resolved(
            &keys,
            &source_route,
            false,
            false,
            Some(true),
        );
        let pending =
            PendingNativeCompactionBinding::prepare(&router.bindings, &keys, &target_route, false);
        router.bindings.lock().unwrap().remember_resolved(
            &["thread-id:unrelated".into()],
            &source_route,
            false,
            false,
            Some(true),
        );
        pending.complete();
        {
            let bindings = router.bindings.lock().unwrap();
            assert_eq!(bindings.routes[&keys[0]].provider_id, target);
            assert!(!bindings.routes[&keys[0]].portable);
            assert_eq!(bindings.routes["thread-id:unrelated"].provider_id, source);
            assert!(bindings.routes["thread-id:unrelated"].portable);
        }
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn pending_native_compaction_does_not_mutate_full_binding_cache() {
        let (router, _upstream, source, target, model) = fixture().await;
        let snapshot = router.snapshot.read().unwrap().clone();
        let source_route = snapshot
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        let target_route = snapshot
            .target_for_request("target-model", Some(&target), None)
            .unwrap();
        let mut keys = (0..MAX_ROUTE_BINDINGS)
            .map(|index| format!("thread-id:existing-{index}"))
            .collect::<Vec<_>>();
        router.bindings.lock().unwrap().remember_resolved(
            &keys,
            &source_route,
            false,
            false,
            Some(true),
        );
        let before = router.bindings.lock().unwrap().clone();
        keys = vec![
            keys[0].clone(),
            "session-id:missing".into(),
            "thread-id:missing".into(),
        ];
        let mut pending = Some(PendingNativeCompactionBinding::prepare(
            &router.bindings,
            &keys,
            &target_route,
            true,
        ));
        for prepared in [true, false] {
            let bindings = router.bindings.lock().unwrap();
            assert_eq!(
                bindings.next_generation, before.next_generation,
                "prepared={prepared}"
            );
            assert_eq!(bindings.order, before.order, "prepared={prepared}");
            assert_eq!(bindings.routes.len(), MAX_ROUTE_BINDINGS);
            for (key, expected) in &before.routes {
                let actual = &bindings.routes[key];
                assert_eq!(actual.generation, expected.generation);
                assert_eq!(actual.provider_id, expected.provider_id);
                assert_eq!(actual.upstream_model, expected.upstream_model);
                assert_eq!(actual.context_config, expected.context_config);
                assert_eq!(actual.portable, expected.portable);
            }
            drop(bindings);
            if prepared {
                // 失败、取消和预热退出不调用 complete，也不需要回滚。
                drop(pending.take());
            }
        }
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn cross_route_unresolved_delta_is_rejected_before_native_http_send() {
        let (router, upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        router
            .bindings
            .lock()
            .unwrap()
            .routes
            .get_mut("thread-id:parent")
            .unwrap()
            .portable = true;
        let before = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
        let client = client();
        let response = client
            .post(format!("{}/responses", router.endpoint.base_url))
            .bearer_auth(&router.endpoint.token)
            .header("thread-id", "parent")
            .json(&json!({"model":model_alias(&target,"target-model"),
                "previous_response_id":"source-private-id","input":"new delta"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 400);
        assert_eq!(
            response.json::<Value>().await.unwrap()["error"]["code"],
            "context_not_portable"
        );
        assert_binding_unchanged(&router, &before);
        assert!(
            tokio::time::timeout(Duration::from_millis(30), upstream.accept())
                .await
                .is_err()
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_native_history_can_switch_without_deleted_source_and_strip_reasoning_ciphertext()
     {
        let (router, upstream, source, target, model) = fixture().await;
        let source_route = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        router.bindings.lock().unwrap().remember_resolved(
            &["thread-id:parent".into()],
            &source_route,
            false,
            false,
            Some(true),
        );
        let mut snapshot = router.snapshot.read().unwrap().as_ref().clone();
        snapshot.routes.remove(&source);
        *router.snapshot.write().unwrap() = Arc::new(snapshot);
        assert_eq!(
            router
                .portable_compaction(
                    "prepare",
                    &json!({
                        "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
                    })
                )
                .unwrap()["required"],
            false
        );
        let upstream_task = tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert!(!body.to_string().contains("source-reasoning-secret"));
            assert!(body.to_string().contains("visible reasoning summary"));
            assert!(body.to_string().contains("complete user history"));
            assert!(!body.to_string().contains("compaction_trigger"));
            write_json_response(&mut socket, 200, &json!({"id":"reply","output":[]}))
                .await
                .unwrap();
        });
        let response = post(
            &client(),
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            json!([
                {"role":"user","content":"complete user history"},
                {"type":"reasoning","encrypted_content":"source-reasoning-secret",
                    "summary":[{"type":"summary_text","text":"visible reasoning summary"}]}
            ]),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let _ = response.bytes().await.unwrap();
        upstream_task.await.unwrap();
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_incremental_history_preserves_opaque_state_and_identity() {
        let (router, _upstream, source, target, model) = fixture().await;
        let mut resolved = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        let keys = ["thread-id:parent".into()];
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        for (native, history, expected) in [
            (false, None, false),
            (false, Some(true), true),
            (false, None, true),
            (true, Some(true), false),
            (false, None, false),
            (false, Some(false), false),
            (false, Some(true), true),
        ] {
            router
                .bindings
                .lock()
                .unwrap()
                .remember_resolved(&keys, &resolved, false, native, history);
            assert_eq!(
                router.bindings.lock().unwrap().routes[&keys[0]].portable,
                expected
            );
        }
        resolved.upstream_model = "changed-model".into();
        router
            .bindings
            .lock()
            .unwrap()
            .remember_resolved(&keys, &resolved, false, false, None);
        assert!(!router.bindings.lock().unwrap().routes[&keys[0]].portable);
        assert_eq!(
            router.portable_compaction("prepare", &payload).unwrap()["required"],
            true
        );
        let token = router.bindings.lock().unwrap().portable_tickets[&keys[0]]
            .token
            .clone();
        router
            .portable_compaction("cancel", &json!({"threadId":"parent","token":token}))
            .unwrap();
        assert_eq!(
            router
                .portable_compaction(
                    "prepare",
                    &json!({"threadId":"parent","targetProviderId":source,"targetModel":model})
                )
                .unwrap()["required"],
            false
        );
        router.bindings.lock().unwrap().remember_resolved(
            &keys,
            &resolved,
            false,
            false,
            Some(true),
        );
        router
            .bindings
            .lock()
            .unwrap()
            .routes
            .get_mut(&keys[0])
            .unwrap()
            .context_config = Some([1; 32]);
        router
            .bindings
            .lock()
            .unwrap()
            .remember_resolved(&keys, &resolved, false, false, None);
        assert!(!router.bindings.lock().unwrap().routes[&keys[0]].portable);
        router.stop().await.unwrap();
    }

    #[test]
    fn portable_compaction_binding_keys_isolate_session_only_children() {
        let mut request = HttpRequest {
            method: "POST".into(),
            path: "/responses".into(),
            headers: vec![("session-id".into(), "parent".into())],
            body: vec![],
            _body_budget_permit: None,
        };
        assert_eq!(
            request_binding_keys(&request),
            ["thread-id:parent", "session-id:parent"]
        );
        assert_eq!(
            portable_request_key(&request).as_deref(),
            Some("thread-id:parent")
        );
        for header in ["x-openai-subagent", "x-codex-parent-thread-id"] {
            request.headers.push((header.into(), "parent".into()));
            assert_eq!(request_binding_keys(&request), ["session-id:parent"]);
            assert_eq!(portable_request_key(&request), None);
            request.headers.pop();
        }
        request.headers.push(("thread-id".into(), "child".into()));
        assert_eq!(
            request_binding_keys(&request),
            ["thread-id:child", "session-id:parent"]
        );
        assert_eq!(
            portable_request_key(&request).as_deref(),
            Some("thread-id:child")
        );
    }

    #[tokio::test]
    async fn portable_compaction_session_only_round_trip_refreshes_source_binding() {
        let (router, upstream, source, target, model) = fixture().await;
        // Seed a stale shared fallback as an earlier request would have done.
        let mut resolved = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        resolved.upstream_model = "old-model".into();
        router.bindings.lock().unwrap().remember_resolved(
            &["session-id:parent".into()],
            &resolved,
            false,
            false,
            None,
        );
        let old_generation = router.bindings.lock().unwrap().routes["session-id:parent"].generation;
        let upstream_task = tokio::spawn(async move {
            for stage in 0..3 {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(
                    body["model"],
                    if stage == 2 {
                        "target-model"
                    } else {
                        "provider-model"
                    }
                );
                if stage == 1 {
                    assert_eq!(body["input"][0]["encrypted_content"], "opaque");
                } else if stage == 2 {
                    assert_eq!(body["input"][0]["content"][0]["text"], "portable handoff");
                }
                write_json_response(&mut socket, 200, &json!({"id":"reply","status":"completed",
                    "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"portable handoff"}]}]})).await.unwrap();
            }
        });
        let client = client();
        let send = |model: String, input: Value| {
            client
                .post(format!("{}/responses", router.endpoint.base_url))
                .bearer_auth(&router.endpoint.token)
                .header("session-id", "parent")
                .json(&json!({"model":model,"input":input,"stream":false}))
        };
        // No route metadata: this must still refresh the session model/generation.
        assert_eq!(
            send(
                model.clone(),
                json!([{"type":"compaction","encrypted_content":"opaque"}])
            )
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
            200
        );
        {
            let bindings = router.bindings.lock().unwrap();
            assert_eq!(bindings.routes["session-id:parent"].upstream_model, model);
            assert_ne!(
                bindings.routes["session-id:parent"].generation,
                old_generation
            );
            assert_eq!(bindings.routes["thread-id:parent"].upstream_model, model);
        }
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepared = router.portable_compaction("prepare", &payload).unwrap();
        assert_eq!(prepared["required"], true);
        assert_eq!(prepared["sourceModel"], model);
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        let compact = json!([{"type":"compaction","encrypted_content":"opaque"},{"type":"compaction_trigger"}]);
        assert_eq!(
            send(model.clone(), json!("blocked"))
                .send()
                .await
                .unwrap()
                .status()
                .as_u16(),
            409
        );
        for header in ["x-openai-subagent", "x-codex-parent-thread-id"] {
            let response = send(model_alias(&target, "target-model"), compact.clone())
                .header(header, "parent")
                .send()
                .await
                .unwrap();
            assert_ne!(response.status().as_u16(), 200);
            assert_eq!(
                router.portable_compaction("status", &handle).unwrap()["state"],
                "prepared"
            );
        }
        let response = send(model_alias(&target, "target-model"), compact)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let result: Value = response.json().await.unwrap();
        router.portable_compaction("confirm", &handle).unwrap();
        let response = send(
            model_alias(&target, "target-model"),
            result["output"].clone(),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        // A subsequent normal turn advances the exact binding, invalidating old confirmation.
        assert!(router.portable_compaction("confirm", &handle).is_err());
        upstream_task.await.unwrap();
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_terminal_ticket_requires_explicit_cancel_for_native_recovery() {
        for state in ["failed", "expired"] {
            let (router, upstream, source, target, model) = fixture().await;
            bind_source(&router, &source, &model);
            let prepared = router
                .portable_compaction(
                    "prepare",
                    &json!({
                        "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
                    }),
                )
                .unwrap();
            let handle = json!({"threadId":"parent","token":prepared["token"]});
            router
                .bindings
                .lock()
                .unwrap()
                .portable_tickets
                .get_mut("thread-id:parent")
                .unwrap()
                .state = state;
            let compact = json!([{"type":"compaction_trigger"}]);
            let response = post(
                &client(),
                &router,
                "parent",
                &model_alias(&source, &model),
                compact.clone(),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(response.status().as_u16(), 409);
            assert_eq!(
                router.portable_compaction("status", &handle).unwrap()["state"],
                state
            );
            router.portable_compaction("cancel", &handle).unwrap();
            assert!(router.portable_compaction("status", &handle).is_err());
            let upstream_task = tokio::spawn(async move {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                assert_eq!(
                    incoming_header(&request, "authorization"),
                    Some("Bearer sk-upstream")
                );
                write_json_response(
                    &mut socket,
                    200,
                    &json!({"id":"native","status":"completed",
                    "output":[{"type":"compaction","encrypted_content":"native-ciphertext"}]}),
                )
                .await
                .unwrap();
            });
            let response = post(
                &client(),
                &router,
                "parent",
                &model_alias(&source, &model),
                compact,
            )
            .send()
            .await
            .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(
                response.json::<Value>().await.unwrap()["output"][0]["encrypted_content"],
                "native-ciphertext"
            );
            upstream_task.await.unwrap();
            router.stop().await.unwrap();
        }
    }

    #[tokio::test]
    async fn portable_compaction_running_cannot_cancel_and_new_native_compaction_invalidates_confirmation()
     {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepared = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        let route = Arc::clone(&router.snapshot.read().unwrap().routes[&source]);
        router
            .bindings
            .lock()
            .unwrap()
            .portable_tickets
            .get_mut("thread-id:parent")
            .unwrap()
            .state = "running";
        assert!(router.portable_compaction("cancel", &handle).is_err());
        let attempt = PortableAttempt {
            rollout_boundary: Default::default(),
            plain_only: false,
            bindings: Arc::clone(&router.bindings),
            key: "thread-id:parent".into(),
            token: prepared["token"].as_str().unwrap().into(),
            generation: router.bindings.lock().unwrap().routes["thread-id:parent"].generation,
            source: route,
            model: model.clone(),
            target: Arc::clone(&router.snapshot.read().unwrap().routes[&target]),
            target_model: "target-model".into(),
            uses_target: false,
            retry_source: false,
            completed: false,
        };
        drop(attempt);
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "failed"
        );
        let prepared = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        router
            .bindings
            .lock()
            .unwrap()
            .portable_tickets
            .get_mut("thread-id:parent")
            .unwrap()
            .state = "completed";
        router.portable_compaction("confirm", &handle).unwrap();
        let resolved = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        router.bindings.lock().unwrap().remember_resolved(
            &["thread-id:parent".into()],
            &resolved,
            false,
            true,
            Some(true),
        );
        assert!(router.portable_compaction("confirm", &handle).is_err());
        assert_eq!(
            router.portable_compaction("prepare", &payload).unwrap()["required"],
            true
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_cancel_is_idempotent_and_preserves_a_newer_ticket() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let first = router.portable_compaction("prepare", &payload).unwrap();
        let old = json!({"threadId":"parent","token":first["token"]});
        assert_eq!(
            router.portable_compaction("cancel", &old).unwrap()["status"],
            "ok"
        );
        assert_eq!(
            router.portable_compaction("cancel", &old).unwrap()["status"],
            "ok"
        );

        let next = router.portable_compaction("prepare", &payload).unwrap();
        let current = json!({"threadId":"parent","token":next["token"]});
        assert_ne!(first["token"], next["token"]);
        assert_eq!(
            router.portable_compaction("cancel", &old).unwrap()["status"],
            "ok"
        );
        assert_eq!(
            router.portable_compaction("status", &current).unwrap()["state"],
            "prepared"
        );
        assert!(router.portable_compaction("confirm", &old).is_err());
        assert!(
            router
                .portable_compaction("cancel", &json!({"threadId":"parent","token":""}))
                .is_err()
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_cancel_completed_ticket_preserves_confirmed_and_unconfirmed_bindings() {
        for confirmed in [false, true] {
            let (router, _upstream, source, target, model) = fixture().await;
            bind_source(&router, &source, &model);
            let payload =
                json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
            let prepared = router.portable_compaction("prepare", &payload).unwrap();
            let handle = json!({"threadId":"parent","token":prepared["token"]});
            router
                .bindings
                .lock()
                .unwrap()
                .portable_tickets
                .get_mut("thread-id:parent")
                .unwrap()
                .state = "completed";
            if confirmed {
                router.portable_compaction("confirm", &handle).unwrap();
            }
            let original = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
            assert_eq!(original.portable, confirmed);
            assert_eq!(
                router.portable_compaction("cancel", &handle).unwrap()["status"],
                "ok"
            );
            assert_eq!(
                router.portable_compaction("cancel", &handle).unwrap()["status"],
                "ok"
            );
            assert_binding_unchanged(&router, &original);
            assert!(router.portable_compaction("status", &handle).is_err());
            router.stop().await.unwrap();
        }
    }

    fn acquire_attempt(router: &LocalRouter) -> Result<PortableAttempt> {
        let mut server = super::super::lifecycle_tests::test_server(&CodeyConfig::default());
        server.bindings = Arc::clone(&router.bindings);
        let request = HttpRequest {
            method: "POST".into(),
            path: "/responses".into(),
            headers: vec![("thread-id".into(), "parent".into())],
            body: vec![],
            _body_budget_permit: None,
        };
        PortableAttempt::acquire(&server, &request, true, &router.snapshot.read().unwrap())?
            .context("missing portable attempt")
    }

    fn assert_binding_unchanged(router: &LocalRouter, expected: &RouteBinding) {
        let bindings = router.bindings.lock().unwrap();
        let actual = &bindings.routes["thread-id:parent"];
        assert_eq!(actual.provider_id, expected.provider_id);
        assert_eq!(actual.upstream_model, expected.upstream_model);
        assert_eq!(actual.context_config, expected.context_config);
        assert_eq!(actual.generation, expected.generation);
        assert_eq!(actual.portable, expected.portable);
    }

    #[tokio::test]
    async fn portable_compaction_restored_history_uses_resolved_target_only_until_confirmation() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let original = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
        // A qualified model determines the actual route even when a stale hint disagrees.
        assert_eq!(
            router
                .portable_compaction(
                    "prepare",
                    &json!({
                        "threadId":"parent","targetProviderId":target,
                        "targetModel":model_alias(&source, &model)
                    })
                )
                .unwrap()["required"],
            false
        );
        let prepared = router
            .portable_compaction(
                "prepare",
                &json!({
                    "threadId":"parent","targetProviderId":source,
                    "targetModel":model_alias(&target, "target-model")
                }),
            )
            .unwrap();
        assert_eq!(prepared["required"], true);
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        let mut attempt = acquire_attempt(&router).unwrap();
        assert_eq!(attempt.route().provider_id, source);
        assert_eq!(attempt.upstream_model(), model);
        let mut cache = PortableHistoryCache::default();
        let input = json!([
            {"role":"user","content":"complete readable history"},
            {"type":"compaction_trigger"}
        ]);
        let checkpoint = cache
            .capture(
                "thread-id:parent",
                &attempt.source,
                &model,
                &json!({"model":model,"input":input,"stream":false}),
            )
            .unwrap();
        let compaction = json!({"type":"compaction","encrypted_content":"source-ciphertext"});
        cache.remember(
            checkpoint,
            &json!({
                "id":"native","status":"completed","output":[compaction.clone()]
            }),
        );
        let mut body = json!({"model":model_alias(&target, "target-model"),"input":[
            compaction, {"role":"user","content":"continue here"},
            {"type":"compaction_trigger"}
        ],"stream":false});
        assert!(prepare_test_target(&mut attempt, &mut body, &mut cache));
        assert!(attempt.uses_target);
        assert_eq!(attempt.route().provider_id, target);
        assert_eq!(attempt.upstream_model(), "target-model");
        assert_eq!(attempt.source.provider_id, source);
        assert_eq!(attempt.model, model);
        assert_eq!(
            body["input"],
            json!([
                {"role":"user","content":"complete readable history"},
                {"role":"user","content":"continue here"},
                {"type":"compaction_trigger"}
            ])
        );
        assert!(!body.to_string().contains("source-ciphertext"));
        assert_binding_unchanged(&router, &original);
        assert!(router.portable_compaction("confirm", &handle).is_err());
        attempt.complete();
        drop(attempt);
        assert_binding_unchanged(&router, &original);
        router.portable_compaction("confirm", &handle).unwrap();
        let mut confirmed = original;
        confirmed.portable = true;
        assert_binding_unchanged(&router, &confirmed);
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_unrestorable_history_keeps_source_and_original_body() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        router
            .portable_compaction(
                "prepare",
                &json!({
                    "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
                }),
            )
            .unwrap();
        let mut attempt = acquire_attempt(&router).unwrap();
        let mut cache = PortableHistoryCache::default();
        let checkpoint = cache
            .capture(
                "thread-id:parent",
                &attempt.source,
                &model,
                &json!({"input":[{"role":"user","content":"readable history"}]}),
            )
            .unwrap();
        let compact = json!({"type":"compaction","encrypted_content":"known-ciphertext"});
        cache.remember(
            checkpoint,
            &json!({
                "id":"native","status":"completed","output":[compact.clone()]
            }),
        );
        for original in [
            json!({"input":[{"type":"compaction","encrypted_content":"unknown"},{"type":"compaction_trigger"}]}),
            json!({"input":[compact.clone(),{"type":"item_reference","id":"source-item"},{"type":"compaction_trigger"}]}),
            json!({"input":[compact,{"type":"compaction_trigger"}],"previous_response_id":"source-response"}),
        ] {
            let mut body = original.clone();
            assert!(!prepare_test_target(&mut attempt, &mut body, &mut cache));
            assert_eq!(body, original);
            assert!(!attempt.uses_target);
            assert_eq!(attempt.route().provider_id, source);
            assert_eq!(attempt.upstream_model(), model);
        }
        drop(attempt);
        assert!(!router.bindings.lock().unwrap().routes["thread-id:parent"].portable);
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_route_changes_reject_acquire_and_confirm_without_rebinding() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let original = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
        let snapshot = Arc::clone(&router.snapshot.read().unwrap());
        let payload = json!({
            "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
        });
        for phase in ["acquire", "confirm"] {
            for provider in [&source, &target] {
                for change in ["removed", "identity", "model"] {
                    *router.snapshot.write().unwrap() = Arc::clone(&snapshot);
                    let prepared = router.portable_compaction("prepare", &payload).unwrap();
                    let handle = json!({"threadId":"parent","token":prepared["token"]});
                    if phase == "confirm" {
                        let mut attempt = acquire_attempt(&router).unwrap();
                        attempt.complete();
                        drop(attempt);
                    }
                    let mut changed = (*snapshot).clone();
                    if change == "removed" {
                        changed.routes.remove(provider);
                    } else {
                        let route = Arc::make_mut(changed.routes.get_mut(provider).unwrap());
                        if change == "identity" {
                            route.context_config = [1; 32];
                        } else {
                            route.models.clear();
                        }
                    }
                    *router.snapshot.write().unwrap() = Arc::new(changed);
                    if phase == "acquire" {
                        assert!(acquire_attempt(&router).is_err(), "{provider}: {change}");
                        assert_eq!(
                            router.portable_compaction("status", &handle).unwrap()["state"],
                            "failed"
                        );
                    } else {
                        assert!(
                            router.portable_compaction("confirm", &handle).is_err(),
                            "{provider}: {change}"
                        );
                    }
                    assert_binding_unchanged(&router, &original);
                }
            }
        }
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_changed_source_binding_cannot_be_confirmed() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let original = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
        for change in ["provider", "model", "identity", "generation"] {
            router
                .bindings
                .lock()
                .unwrap()
                .routes
                .insert("thread-id:parent".into(), original.clone());
            let prepared = router
                .portable_compaction(
                    "prepare",
                    &json!({
                        "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
                    }),
                )
                .unwrap();
            let mut attempt = acquire_attempt(&router).unwrap();
            attempt.complete();
            drop(attempt);
            let mut changed = original.clone();
            match change {
                "provider" => changed.provider_id = target.clone(),
                "model" => changed.upstream_model = "changed-model".into(),
                "identity" => changed.context_config = Some([1; 32]),
                "generation" => changed.generation += 1,
                _ => unreachable!(),
            }
            router
                .bindings
                .lock()
                .unwrap()
                .routes
                .insert("thread-id:parent".into(), changed.clone());
            assert!(
                router
                    .portable_compaction(
                        "confirm",
                        &json!({
                            "threadId":"parent","token":prepared["token"]
                        })
                    )
                    .is_err(),
                "{change}"
            );
            assert_binding_unchanged(&router, &changed);
        }
        router.stop().await.unwrap();
    }

    async fn fixture() -> (LocalRouter, TcpListener, String, String, String) {
        fixture_with_target_model("target-model").await
    }

    async fn fixture_with_target_model(
        target_model: &str,
    ) -> (LocalRouter, TcpListener, String, String, String) {
        let (config, upstream, source, target, model) = fixture_config(target_model).await;
        (
            LocalRouter::start(&config).await.unwrap(),
            upstream,
            source,
            target,
            model,
        )
    }

    async fn fixture_config(
        target_model: &str,
    ) -> (CodeyConfig, TcpListener, String, String, String) {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let (mut config, source, model) = super::super::tests::router_config(format!(
            "http://{}/v1",
            upstream.local_addr().unwrap()
        ));
        config.profiles[0].supports_remote_compaction = true;
        let mut target = config.profiles[0].clone();
        target.id = "route-b".into();
        target.name = "Target".into();
        target.api_key = "sk-target".into();
        let target_id = target.provider_id().to_string();
        config.profiles.push(target);
        config
            .selected_models_by_provider
            .insert(target_id.clone(), vec![target_model.into()]);
        config.model_context_by_provider.insert(
            target_id.clone(),
            BTreeMap::from([(
                target_model.into(),
                crate::config::ModelContextConfig {
                    context_window_tokens: 1_000_000,
                    auto_compact_token_limit: None,
                    reserve_output_tokens: None,
                },
            )]),
        );
        (config, upstream, source, target_id, model)
    }

    fn target_metadata(window: u64) -> serde_json::Map<String, Value> {
        json!({"context_window":window,"codey_context_source":"user_declared"})
            .as_object()
            .unwrap()
            .clone()
    }

    fn prepare_test_target(
        attempt: &mut PortableAttempt,
        body: &mut Value,
        cache: &mut PortableHistoryCache,
    ) -> bool {
        attempt.prepare_target(
            body,
            &cache.snapshot(),
            Some(&target_metadata(1_000_000)),
            &mut None,
            &Arc::new(Semaphore::new(REQUEST_BODY_BUDGET_PERMITS)),
        ) == TargetPreparation::Prepared
    }

    #[tokio::test]
    async fn portable_target_checks_declared_capacity_and_request_budget_before_copying() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        router.portable_compaction("prepare", &json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"})).unwrap();
        let mut attempt = acquire_attempt(&router).unwrap();
        let mut cache = PortableHistoryCache::default();
        let checkpoint = cache
            .capture(
                "thread-id:parent",
                &attempt.source,
                &model,
                &json!({"input":[{"role":"user","content":"x".repeat(100_000)}]}),
            )
            .unwrap();
        let opaque = json!({"type":"compaction","encrypted_content":"known"});
        cache.remember(
            checkpoint,
            &json!({"status":"completed","output":[opaque.clone()]}),
        );
        let snapshot = cache.snapshot();
        let original =
            json!({"model":"target-model","input":[opaque,{"type":"compaction_trigger"}]});
        let mut body = original.clone();
        let pool = Arc::new(Semaphore::new(REQUEST_BODY_BUDGET_PERMITS));
        let mut permit = acquire_request_body_budget(&pool, original.to_string().len()).unwrap();
        let held = permit.as_ref().unwrap().num_permits();
        for metadata in [
            None,
            Some(target_metadata(8192)),
            // 输入本身能放下，但加上摘要输出预算后不足。
            Some(target_metadata(110_000)),
            Some(
                json!({"context_window":1_000_000,"max_context_window":8192,
                "codey_context_source":"user_declared"})
                .as_object()
                .unwrap()
                .clone(),
            ),
            Some(
                json!({"context_window":1_000_000,"codey_context_source":"conservative_fallback"})
                    .as_object()
                    .unwrap()
                    .clone(),
            ),
        ] {
            assert_eq!(
                attempt.prepare_target(&mut body, &snapshot, metadata.as_ref(), &mut permit, &pool),
                TargetPreparation::Rejected
            );
            assert_eq!(body, original);
            assert_eq!(attempt.route().provider_id, source);
            assert_eq!(permit.as_ref().unwrap().num_permits(), held);
        }
        let blocker = Arc::clone(&pool)
            .try_acquire_many_owned(pool.available_permits() as u32)
            .unwrap();
        assert_eq!(
            attempt.prepare_target(
                &mut body,
                &snapshot,
                Some(&target_metadata(1_000_000)),
                &mut permit,
                &pool
            ),
            TargetPreparation::Rejected
        );
        assert_eq!(
            snapshot
                .materializations
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );
        assert_eq!(body, original);
        assert_eq!(permit.as_ref().unwrap().num_permits(), held);
        drop(blocker);
        assert_eq!(
            attempt.prepare_target(
                &mut body,
                &snapshot,
                Some(&target_metadata(1_000_000)),
                &mut permit,
                &pool
            ),
            TargetPreparation::Prepared
        );
        assert_eq!(
            snapshot
                .materializations
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );
        assert_eq!(attempt.route().provider_id, target);
        assert!(permit.as_ref().unwrap().num_permits() > held);
        assert_eq!(
            permit.as_ref().unwrap().num_permits() + pool.available_permits(),
            REQUEST_BODY_BUDGET_PERMITS
        );
        drop(permit);
        assert_eq!(pool.available_permits(), REQUEST_BODY_BUDGET_PERMITS);
        drop(attempt);
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_target_failed_materialization_releases_only_reserved_growth() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        router.portable_compaction("prepare", &json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"})).unwrap();
        let mut attempt = acquire_attempt(&router).unwrap();
        let mut cache = PortableHistoryCache::default();
        let checkpoint = cache
            .capture(
                "thread-id:parent",
                &attempt.source,
                &model,
                &json!({"input":[{"role":"user","content":"x".repeat(100_000)}]}),
            )
            .unwrap();
        let opaque = json!({"type":"compaction","encrypted_content":"known"});
        cache.remember(
            checkpoint,
            &json!({"status":"completed","output":[opaque.clone()]}),
        );
        let snapshot = cache.snapshot();
        let pool = Arc::new(Semaphore::new(REQUEST_BODY_BUDGET_PERMITS));
        let metadata = target_metadata(1_000_000);
        let mut materializations = 0;
        for has_permit in [false, true] {
            for encoded in ["bad!", ""] {
                let original = json!({"model":"target-model","input":[
                    opaque.clone(),
                    {"type":"compaction","encrypted_content":format!("{CODEY_SUMMARY_PREFIX}{encoded}")},
                    {"type":"compaction_trigger"}
                ]});
                let mut body = original.clone();
                let mut permit = if has_permit {
                    acquire_request_body_budget(&pool, original.to_string().len()).unwrap()
                } else {
                    None
                };
                let held = permit.as_ref().map(OwnedSemaphorePermit::num_permits);
                let available = pool.available_permits();
                let required = snapshot
                    .restoration("thread-id:parent", &attempt.source, &model, &body)
                    .unwrap()
                    .request_budget_bytes()
                    .unwrap();
                assert!(request_body_budget_permit_count(required).unwrap() > held.unwrap_or(0));
                assert_eq!(
                    attempt.prepare_target(
                        &mut body,
                        &snapshot,
                        Some(&metadata),
                        &mut permit,
                        &pool,
                    ),
                    TargetPreparation::Rejected
                );
                materializations += 1;
                assert_eq!(
                    snapshot
                        .materializations
                        .load(std::sync::atomic::Ordering::Relaxed),
                    materializations
                );
                assert_eq!(body, original);
                assert_eq!(attempt.route().provider_id, source);
                assert!(!attempt.uses_target);
                assert_eq!(permit.as_ref().map(OwnedSemaphorePermit::num_permits), held);
                assert_eq!(pool.available_permits(), available);
                drop(permit);
                assert_eq!(pool.available_permits(), REQUEST_BODY_BUDGET_PERMITS);
            }
        }
        let mut body = json!({"input":[opaque,{"type":"compaction_trigger"}]});
        let mut permit = None;
        assert_eq!(
            attempt.prepare_target(&mut body, &snapshot, Some(&metadata), &mut permit, &pool),
            TargetPreparation::Prepared
        );
        assert_eq!(attempt.route().provider_id, target);
        assert!(permit.as_ref().unwrap().num_permits() > 0);
        assert_eq!(
            permit.as_ref().unwrap().num_permits() + pool.available_permits(),
            REQUEST_BODY_BUDGET_PERMITS
        );
        drop(permit);
        assert_eq!(pool.available_permits(), REQUEST_BODY_BUDGET_PERMITS);
        drop(attempt);
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_history_hot_small_window_keeps_source_without_reading_rollout() {
        small_window_source_fallback(false).await;
    }

    #[tokio::test]
    async fn handoff_selection_window_below_safety_floor_keeps_source() {
        small_window_source_fallback(true).await;
    }

    async fn small_window_source_fallback(local: bool) {
        let (router, upstream, source, target, model) = fixture().await;
        {
            let mut snapshot = router.snapshot.write().unwrap();
            let snapshot = Arc::make_mut(&mut snapshot);
            snapshot.portable_handoff_v2 = local;
            snapshot
                .declared_model_contexts
                .get_mut(&model_alias(&target, "target-model"))
                .unwrap()
                .context_window_tokens = if local { 1024 } else { 8192 };
        }
        // The matching cold preimage would fit the small target. Its use would send the next
        // request with target credentials; the mock below requires a source fallback instead.
        let home = tempfile::tempdir().unwrap();
        let sessions = home.path().join("sessions");
        std::fs::create_dir(&sessions).unwrap();
        rusqlite::Connection::open(home.path().join("state_5.sqlite"))
            .unwrap()
            .execute_batch(
                "CREATE TABLE threads (id TEXT, rollout_path TEXT);
             INSERT INTO threads VALUES ('parent','sessions/rollout-fixture-parent.jsonl');",
            )
            .unwrap();
        let rows = [
            json!({"type":"session_meta","payload":{"id":"parent"}}),
            json!({"type":"response_item","payload":{"role":"user","content":"fits"}}),
            json!({"type":"compacted","payload":{"replacement_history":[
                {"type":"compaction","encrypted_content":"small-target-source-window"}]}}),
        ];
        std::fs::write(
            sessions.join("rollout-fixture-parent.jsonl"),
            rows.iter().map(|r| format!("{r}\n")).collect::<String>(),
        )
        .unwrap();
        let cache = router.portable_history_cache.upgrade().unwrap();
        cache.lock().unwrap().rollout_home_override = Some(home.path().to_owned());
        let mock = tokio::spawn(async move {
            for native in [true, false] {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                assert_eq!(
                    incoming_header(&request, "authorization"),
                    Some("Bearer sk-upstream")
                );
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["model"], "provider-model");
                if native {
                    assert_eq!(body["input"][0]["content"].as_str().unwrap().len(), 12_000);
                    write_json_response(
                        &mut socket,
                        200,
                        &json!({"id":"native","status":"completed","output":[
                            {"type":"compaction","encrypted_content":"small-target-source-window"}
                        ]}),
                    )
                    .await
                    .unwrap();
                } else {
                    assert_eq!(
                        body["input"][0]["encrypted_content"],
                        "small-target-source-window"
                    );
                    write_json_response(&mut socket, 200, &json!({"id":"summary","status":"completed","output":[
                        {"type":"message","role":"assistant","content":[{"type":"output_text","text":"source handoff fits target"}]}
                    ]})).await.unwrap();
                }
            }
        });
        let client = client();
        let compacted = post(
            &client,
            &router,
            "parent",
            &model_alias(&source, &model),
            json!([
                {"role":"user","content":"x".repeat(12_000)},{"type":"compaction_trigger"}
            ]),
        )
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
        let original = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
        let prepared = router.portable_compaction("prepare", &json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"})).unwrap();
        let mut input = compacted["output"].as_array().unwrap().clone();
        input.push(json!({"type":"compaction_trigger"}));
        let response = post(
            &client,
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            json!(input),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_binding_unchanged(&router, &original);
        router
            .portable_compaction(
                "confirm",
                &json!({"threadId":"parent","token":prepared["token"]}),
            )
            .unwrap();
        assert!(
            cache
                .lock()
                .unwrap()
                .rollout_index_cache
                .lock()
                .unwrap()
                .is_empty()
        );
        mock.await.unwrap();
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_target_rejection_fails_before_drop_and_preserves_compaction_exclusion() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepared = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        let mut attempt = acquire_attempt(&router).unwrap();
        let keys = vec!["thread-id:parent".into(), "session-id:parent".into()];
        let guard = CompactionGuard::acquire(&router.bindings, keys.clone()).unwrap();
        attempt.uses_target = true;
        attempt.target_context_rejected();
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "failed"
        );
        router.portable_compaction("cancel", &handle).unwrap();
        assert!(
            router
                .bindings
                .lock()
                .unwrap()
                .portable_source_retries
                .contains_key("thread-id:parent")
        );
        assert!(CompactionGuard::acquire(&router.bindings, keys).is_err());
        assert!(router.portable_compaction("prepare", &payload).is_err());
        drop(guard);
        let retry = router.portable_compaction("prepare", &payload).unwrap();
        let retry_handle = json!({"threadId":"parent","token":retry["token"]});
        assert_eq!(retry["handoffRoute"], "source");
        assert!(
            router
                .bindings
                .lock()
                .unwrap()
                .portable_source_retries
                .contains_key("thread-id:parent")
        );
        let mut retry_attempt = acquire_attempt(&router).unwrap();
        assert!(retry_attempt.retry_source);
        // 旧请求仍可能在写错误响应，之后的拒绝通知和 Drop 都不能改变新任务。
        attempt.target_context_rejected();
        attempt.complete();
        drop(attempt);
        assert_eq!(
            router.portable_compaction("status", &retry_handle).unwrap()["state"],
            "running"
        );
        assert!(
            router
                .bindings
                .lock()
                .unwrap()
                .portable_source_retries
                .is_empty()
        );
        retry_attempt.complete();
        drop(retry_attempt);
        assert_eq!(
            router.portable_compaction("status", &retry_handle).unwrap()["state"],
            "completed"
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_target_rejection_requires_current_ticket_and_source_identity() {
        for change in [
            "binding_generation",
            "binding_identity",
            "ticket_generation",
            "target_identity",
            "token",
            "source_route",
        ] {
            let (router, _upstream, source, target, model) = fixture().await;
            bind_source(&router, &source, &model);
            router.portable_compaction("prepare", &json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"})).unwrap();
            let mut attempt = acquire_attempt(&router).unwrap();
            attempt.uses_target = change != "source_route";
            {
                let mut bindings = router.bindings.lock().unwrap();
                let binding = bindings.routes.get_mut("thread-id:parent").unwrap();
                match change {
                    "binding_generation" => binding.generation += 1,
                    "binding_identity" => binding.context_config = Some([1; 32]),
                    _ => {}
                }
                let ticket = bindings
                    .portable_tickets
                    .get_mut("thread-id:parent")
                    .unwrap();
                match change {
                    "ticket_generation" => ticket.generation += 1,
                    "target_identity" => Arc::make_mut(&mut ticket.target).context_config[0] ^= 1,
                    "token" => ticket.token.push_str("-new"),
                    _ => {}
                }
            }
            attempt.target_context_rejected();
            {
                let bindings = router.bindings.lock().unwrap();
                assert_eq!(
                    bindings.portable_tickets["thread-id:parent"].state, "running",
                    "{change}"
                );
                assert!(bindings.portable_source_retries.is_empty(), "{change}");
            }
            drop(attempt);
            router.stop().await.unwrap();
        }
    }

    #[tokio::test]
    async fn portable_source_retry_is_once_scoped_expiring_and_cancelable() {
        for change in [
            "consume",
            "cancel",
            "generation",
            "target_config",
            "expired",
            "expires_after_prepare",
        ] {
            let (router, _upstream, source, target, model) = fixture().await;
            bind_source(&router, &source, &model);
            let payload =
                json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
            let prepared = router.portable_compaction("prepare", &payload).unwrap();
            let mut attempt = acquire_attempt(&router).unwrap();
            attempt.uses_target = true;
            attempt.target_context_rejected();
            drop(attempt);
            router
                .portable_compaction(
                    "cancel",
                    &json!({"threadId":"parent","token":prepared["token"]}),
                )
                .unwrap();
            match change {
                "generation" => {
                    router
                        .bindings
                        .lock()
                        .unwrap()
                        .routes
                        .get_mut("thread-id:parent")
                        .unwrap()
                        .generation += 1
                }
                "target_config" => {
                    let mut snapshot = router.snapshot.write().unwrap();
                    Arc::make_mut(
                        Arc::make_mut(&mut snapshot)
                            .routes
                            .get_mut(&target)
                            .unwrap(),
                    )
                    .context_config[0] ^= 1;
                }
                "expired" => {
                    router
                        .bindings
                        .lock()
                        .unwrap()
                        .portable_source_retries
                        .get_mut("thread-id:parent")
                        .unwrap()
                        .expires_at = Instant::now() - Duration::from_secs(1)
                }
                _ => {}
            }
            let retry = router.portable_compaction("prepare", &payload).unwrap();
            assert_eq!(
                retry["handoffRoute"],
                if matches!(change, "consume" | "cancel" | "expires_after_prepare") {
                    "source"
                } else {
                    "automatic"
                }
            );
            if change == "expires_after_prepare" {
                router
                    .bindings
                    .lock()
                    .unwrap()
                    .portable_source_retries
                    .get_mut("thread-id:parent")
                    .unwrap()
                    .expires_at = Instant::now() - Duration::from_secs(1);
                assert!(!acquire_attempt(&router).unwrap().retry_source);
            } else if change == "consume" {
                let attempt = acquire_attempt(&router).unwrap();
                assert!(attempt.retry_source);
                assert!(!attempt.uses_target);
                assert!(
                    router
                        .bindings
                        .lock()
                        .unwrap()
                        .portable_source_retries
                        .is_empty()
                );
                drop(attempt);
                assert_eq!(
                    router.portable_compaction("prepare", &payload).unwrap()["handoffRoute"],
                    "automatic"
                );
            } else if change == "cancel" {
                router
                    .portable_compaction(
                        "cancel",
                        &json!({"threadId":"parent","token":retry["token"]}),
                    )
                    .unwrap();
                assert!(
                    router
                        .bindings
                        .lock()
                        .unwrap()
                        .portable_source_retries
                        .is_empty()
                );
                assert_eq!(
                    router.portable_compaction("prepare", &payload).unwrap()["handoffRoute"],
                    "automatic"
                );
            }
            router.stop().await.unwrap();
        }
    }

    fn bind_source(router: &LocalRouter, provider: &str, model: &str) {
        let resolved = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(model, Some(provider), None)
            .unwrap();
        router.bindings.lock().unwrap().remember_resolved(
            &["thread-id:parent".into()],
            &resolved,
            false,
            false,
            None,
        );
    }

    #[tokio::test]
    async fn handoff_selection_same_route_prepare_skips_the_rollout_index() {
        let (router, _, source, target, model) = fixture().await;
        Arc::make_mut(&mut router.snapshot.write().unwrap()).portable_handoff_v2 = true;
        bind_source(&router, &source, &model);
        let alias = model_alias(&source, &model);
        let home = cold_native_history(&alias, &target);
        let cache = Arc::clone(
            &router
                .portable_history_cache
                .upgrade()
                .unwrap()
                .lock()
                .unwrap()
                .rollout_index_cache,
        );
        let prepare = |provider: &str, model: &str| {
            router
                .portable_compaction_from_home(
                    "prepare",
                    &json!({"threadId":"parent","targetProviderId":provider,"targetModel":model}),
                    home.path(),
                )
                .unwrap()
        };
        assert!(cache.lock().unwrap().is_empty());
        for same_model in [&model, &alias] {
            assert_eq!(prepare(&source, same_model)["required"], false);
            assert!(cache.lock().unwrap().is_empty());
        }
        assert_eq!(prepare(&target, "target-model")["required"], true);
        assert!(!cache.lock().unwrap().is_empty());
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn handoff_selection_threshold_preflight_http_to_websocket_commit_and_direct_send() {
        let (router, upstream, source, target, model) = fixture().await;
        {
            let mut guard = router.snapshot.write().unwrap();
            let snapshot = Arc::make_mut(&mut guard);
            snapshot.portable_handoff_v2 = true;
            snapshot.portable_handoff_threshold_tokens = 4096;
        }
        let client = client();
        let source_alias = model_alias(&source, &model);
        let target_alias = model_alias(&target, "target-model");
        let home = tempfile::tempdir().unwrap();
        let handle_for = |thread: &str| json!({"threadId":thread,"targetProviderId":target,"targetModel":"target-model"});
        let mock = tokio::spawn(async move {
            for expected in ["provider-model", "provider-model", "target-model"] {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["model"], expected);
                if expected == "target-model" {
                    assert!(
                        body["input"]
                            .to_string()
                            .contains("mcp__codey_history__list_turns")
                    );
                    assert!(!body["input"].to_string().contains(CODEY_SUMMARY_PREFIX));
                    assert_eq!(
                        body["input"].as_array().unwrap().last().unwrap()["content"],
                        "continue"
                    );
                }
                write_json_response(
                    &mut socket,
                    200,
                    &json!({"id":"ok","object":"response","status":"completed","output":[]}),
                )
                .await
                .unwrap();
            }
        });
        let input = |tokens| json!([{"role":"user","content":"x".repeat(tokens * 4)}]);
        for (thread, n, required) in [("short", 4095usize, false), ("long", 4096usize, true)] {
            post(&client, &router, thread, &source_alias, input(n))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            let ticket = router
                .portable_compaction_from_home("prepare", &handle_for(thread), home.path())
                .unwrap();
            assert_eq!(ticket["required"], required);
            if !required {
                continue;
            }
            let mut ws = super::super::tests::connect_router_websocket_with_headers(
                &router.endpoint(),
                &[("thread-id", thread)],
            )
            .await;
            let mut history = input(n);
            history
                .as_array_mut()
                .unwrap()
                .push(json!({"type":"compaction_trigger"}));
            ws.send(WebSocketMessage::Text(
                json!({"type":"response.create","model":target_alias,"input":history})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
            let output = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let msg = ws.next().await.unwrap().unwrap();
                    if let WebSocketMessage::Text(s) = msg {
                        let value: Value = serde_json::from_str(&s).unwrap();
                        if responses_event_is_terminal(&value) {
                            assert_eq!(value["type"], "response.completed", "{value}");
                            break value["response"]["output"].clone();
                        }
                    }
                }
            })
            .await
            .unwrap();
            let handle = json!({"threadId":thread,"token":ticket["token"]});
            assert_eq!(
                router.portable_compaction("status", &handle).unwrap()["state"],
                "completed"
            );
            router.portable_compaction("confirm", &handle).unwrap();
            let mut next = output;
            next.as_array_mut()
                .unwrap()
                .push(json!({"role":"user","content":"continue"}));
            post(&client, &router, thread, &target_alias, next)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
        }
        mock.await.unwrap();
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn handoff_selection_websocket_expands_previous_response_and_delivers_host_items_without_deltas()
     {
        let (router, upstream, source, target, model) = fixture().await;
        {
            let mut guard = router.snapshot.write().unwrap();
            let snapshot = Arc::make_mut(&mut guard);
            snapshot.portable_handoff_v2 = true;
            snapshot.portable_handoff_threshold_tokens = 4096;
        }
        let upstream = Arc::new(upstream);
        let seed = tokio::spawn({
            let upstream = upstream.clone();
            async move {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&request.body).unwrap()["model"],
                    "provider-model"
                );
                write_json_response(&mut socket,200,&json!({"id":"resp_seed","object":"response","status":"completed","output":[{"id":"msg_seed","type":"message","role":"assistant","content":[{"type":"output_text","text":"source reply"}]}]})).await.unwrap();
            }
        });
        let key = "ws-local";
        let source_model = model_alias(&source, &model);
        let declaration = json!({"type":"additional_tools","role":"developer","tools":[{"type":"function","name":"lookup"}]});
        let mut ws = super::super::tests::connect_router_websocket_with_headers(
            &router.endpoint(),
            &[("thread-id", key)],
        )
        .await;
        let send = json!({"type":"response.create","model":source_model,"input":[
            {"role":"developer","content":"HOST_DEVELOPER_MUST_NOT_RENDER"},
            {"role":"user","content":"<environment_context>HOST_ENV_MUST_NOT_RENDER</environment_context>"},
            declaration,
            {"role":"user","content":"old ".repeat(5000)},{"role":"user","content":"recover this native socket task"}]});
        ws.send(WebSocketMessage::Text(send.to_string().into()))
            .await
            .unwrap();
        let read_events = |mut ws: tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<TcpStream>,
        >| async move {
            let events = tokio::time::timeout(Duration::from_secs(5), async {
                let mut output = Vec::new();
                loop {
                    if let WebSocketMessage::Text(s) = ws.next().await.unwrap().unwrap() {
                        let e: Value = serde_json::from_str(&s).unwrap();
                        let done = responses_event_is_terminal(&e) || e["type"] == "error";
                        output.push(e);
                        if done {
                            return output;
                        }
                    }
                }
            })
            .await
            .unwrap();
            (ws, events)
        };
        let (mut ws, first) = read_events(ws).await;
        assert_eq!(
            first.last().unwrap()["response"]["id"],
            "resp_seed",
            "{first:?}"
        );
        seed.await.unwrap();
        let home = tempfile::tempdir().unwrap();
        let prepared = router
            .portable_compaction_from_home(
                "prepare",
                &json!({"threadId":key,"targetProviderId":target,"targetModel":"target-model"}),
                home.path(),
            )
            .unwrap();
        assert_eq!(prepared["required"], true);
        ws.send(WebSocketMessage::Text(json!({"type":"response.create","previous_response_id":"resp_seed","model":model_alias(&target,"target-model"),
            "input":[{"type":"compaction_trigger"}]}).to_string().into())).await.unwrap();
        let (_, events) = read_events(ws).await;
        let terminal = events.last().unwrap();
        assert_eq!(terminal["type"], "response.completed", "{events:?}");
        let output = terminal["response"]["output"].as_array().unwrap();
        assert_eq!(output[0]["id"], "item_codey_0");
        assert_eq!(output[1]["id"], "item_codey_1");
        assert_eq!(output[0]["role"], "developer");
        assert_eq!(output[1]["role"], "user");
        let mut expected = declaration;
        expected["id"] = "item_codey_2".into();
        assert_eq!(output[2], expected);
        validate_compaction_result(&terminal["response"], true).unwrap();
        let summary = codey_summary_message(&output[3]).unwrap().unwrap();
        let text = summary["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("recover this native socket task") && text.contains("source reply"));
        assert!(
            !events
                .iter()
                .any(|e| e["type"] == "response.output_text.delta")
        );
        for id in ["item_codey_0", "item_codey_1", "item_codey_2"] {
            let types = events
                .iter()
                .filter(|e| e["item"]["id"] == id)
                .map(|e| {
                    if id == "item_codey_2" {
                        assert_eq!(e["item"], expected);
                        assert_eq!(e["output_index"], 2);
                    }
                    e["type"].as_str().unwrap()
                })
                .collect::<Vec<_>>();
            assert_eq!(
                types,
                ["response.output_item.added", "response.output_item.done"]
            );
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(50), upstream.accept())
                .await
                .is_err()
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn handoff_selection_hot_ciphertext_uses_local_budget_and_rejections_keep_source() {
        let (router, _upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        router.portable_compaction("prepare", &json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"})).unwrap();
        let mut attempt = acquire_attempt(&router).unwrap();
        let mut cache = PortableHistoryCache::default();
        let complete = json!({"input":[{"role":"user","content":"Earlier evidence src/main.rs"},
            {"type":"reasoning","encrypted_content":"SECRET-REASONING"},
            {"role":"assistant","content":"x".repeat(128_000)},{"role":"user","content":"recent intact"}]});
        let seal = json!({"type":"compaction","encrypted_content":"SECRET-WINDOW"});
        let entry = cache
            .capture("thread-id:parent", &attempt.source, &model, &complete)
            .unwrap()
            .finish(&json!({"status":"completed","output":[seal]}))
            .unwrap();
        cache.insert(entry);
        let mut body = json!({"input":[seal,{"type":"compaction_trigger"}]});
        let memory = Arc::new(Semaphore::new(REQUEST_BODY_BUDGET_PERMITS));
        let local = LocalHandoff {
            budget: 4096,
            token: "fixture",
        };
        let snapshot = cache.snapshot();
        let run = |body: &Value, window| {
            attempt.prepare_local_handoff(
                local,
                body,
                &snapshot,
                Some(&target_metadata(window)),
                &None,
                &memory,
            )
        };
        let TargetPreparation::Local(response) = run(&body, 8192) else {
            panic!("hot recovery must select locally")
        };
        let text = codey_summary_message(&response["output"][0])
            .unwrap()
            .unwrap();
        let text = text["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("t1 user: Earlier evidence") && text.contains("recent intact"));
        assert!(!text.contains("SECRET"));
        assert!(matches!(
            run(&body, 1024),
            TargetPreparation::LocalRejected(_)
        ));
        body["max_output_tokens"] = 8000.into();
        assert!(matches!(
            run(&body, 8192),
            TargetPreparation::LocalRejected(_)
        ));
        body.as_object_mut().unwrap().remove("max_output_tokens");
        body["input"][0]["encrypted_content"] = "not-in-hot-cache".into();
        assert!(matches!(
            run(&body, 8192),
            TargetPreparation::CacheMiss { .. }
        ));
        body["input"][0] = seal;
        assert_eq!(
            attempt.prepare_target(
                &mut body,
                &snapshot,
                Some(&target_metadata(8192)),
                &mut None,
                &memory
            ),
            TargetPreparation::Rejected
        );
        assert!(!attempt.uses_target);
        drop(attempt);
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn handoff_selection_signed_offsets_survive_rollbacks_legacy_compaction_and_large_lines()
    {
        use std::io::Write;
        let (router, _, _, _, _) = fixture().await;
        for extra in [
            json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}),
            json!({"type":"event_msg","payload":{"type":"thread_rollback","num_turns":1}}),
            json!({"type":"compacted","payload":{"message":"legacy"}}),
            json!({"type":"event_msg","payload":{"note":"x".repeat(16*1024*1024+128)}}),
        ] {
            let home = cold_native_history("a/m", "b/m");
            let rolled_back = extra["payload"].get("num_turns").is_some();
            let mut file = std::fs::File::create(home.path().join("rollout-parent.jsonl")).unwrap();
            for record in [
                json!({"type":"session_meta","payload":{"id":"parent"}}),
                json!({"type":"response_item","payload":{"type":"message","role":"user","content":"first"}}),
                json!({"type":"response_item","payload":{"type":"message","role":"user","content":"turn"}}),
                extra,
            ] {
                serde_json::to_writer(&mut file, &record).unwrap();
                file.write_all(b"\n").unwrap();
            }
            let boundary = file.metadata().unwrap().len();
            file.write_all(b"{\"partial\":\"\xe4").unwrap();
            drop(file);
            for inspect in [true, false, true] {
                let probed = router
                    .handoff_rollouts
                    .inspect(home.path(), "parent", inspect)
                    .boundary;
                let expected_turns = if rolled_back { 1 } else { 2 };
                assert_eq!(probed.end, boundary);
                assert_eq!(probed.user_turns, Some(expected_turns));
                let prefix = probed.prefix.clone().unwrap();
                let response = handoff_selection::select(
                    &json!({"input":if rolled_back { "first" } else { "turn" }}),
                    4096,
                    2048,
                    "parent",
                    probed,
                    "key",
                    "b",
                )
                .unwrap();
                let summary = codey_summary_message(&response["output"][0])
                    .unwrap()
                    .unwrap();
                let payload = summary["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .rsplit_once("\nhandoff_handle=v1.")
                    .unwrap()
                    .1
                    .split('.')
                    .next()
                    .unwrap();
                use base64::Engine as _;
                assert_eq!(
                    serde_json::from_slice::<Value>(
                        &base64::engine::general_purpose::URL_SAFE_NO_PAD
                            .decode(payload)
                            .unwrap()
                    )
                    .unwrap(),
                    json!({"t":"parent","e":boundary,"n":expected_turns,"p":prefix})
                );
            }
        }
        let missing = tempfile::tempdir().unwrap();
        let boundary = router
            .handoff_rollouts
            .inspect(missing.path(), "parent", true)
            .boundary;
        assert_eq!(boundary, rollout_recovery::HistoryBoundary::default());
        let response = handoff_selection::select(
            &json!({"input":"task"}),
            4096,
            2048,
            "parent",
            boundary,
            "key",
            "b",
        )
        .unwrap();
        let msg = codey_summary_message(&response["output"][0])
            .unwrap()
            .unwrap();
        assert!(
            !msg["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("\nhandoff_handle=")
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn handoff_selection_cold_removed_or_disabled_plain_source_allows_passthrough() {
        for stale_alias in [false, true] {
            let (router, upstream, source, target, model) = fixture().await;
            let source_model = model_alias(&source, &model);
            {
                let mut guard = router.snapshot.write().unwrap();
                let snapshot = Arc::make_mut(&mut guard);
                snapshot.portable_handoff_v2 = true;
                snapshot.portable_handoff_threshold_tokens = 4096;
                snapshot.routes.remove(&source);
                if !stale_alias {
                    snapshot.aliases.remove(&model_id::key(&source_model));
                }
            }
            let home = cold_native_history(&source_model, &target);
            let records = [
                json!({"type":"session_meta","payload":{"id":"parent"}}),
                json!({"type":"turn_context","payload":{"model":source_model}}),
                json!({"type":"response_item","payload":{"role":"user","content":"a".repeat(18000)}}),
            ];
            std::fs::write(
                home.path().join("rollout-parent.jsonl"),
                records.iter().map(|v| format!("{v}\n")).collect::<String>(),
            )
            .unwrap();
            let plan=router.portable_compaction_from_home("prepare",&json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"}),home.path()).unwrap();
            assert_eq!(plan["required"], false);
            assert!(
                tokio::time::timeout(Duration::from_millis(50), upstream.accept())
                    .await
                    .is_err()
            );
            router.stop().await.unwrap();
        }
    }

    #[tokio::test]
    async fn handoff_selection_plain_refusals_never_request_a() {
        for case in [
            "unknown_window",
            "below_floor",
            "observed_image",
            "new_image",
            "small_window",
            "host_context_limit",
        ] {
            let (router, upstream, source, target, model) = fixture().await;
            let target_model = model_alias(&target, "target-model");
            {
                let mut guard = router.snapshot.write().unwrap();
                let snapshot = Arc::make_mut(&mut guard);
                snapshot.portable_handoff_v2 = true;
                snapshot.portable_handoff_threshold_tokens = 4096;
                if case == "unknown_window" {
                    snapshot.declared_model_contexts.clear();
                }
                if matches!(case, "below_floor" | "small_window") {
                    snapshot
                        .declared_model_contexts
                        .get_mut(&target_model)
                        .unwrap()
                        .context_window_tokens = if case == "below_floor" { 1024 } else { 8192 };
                }
            }
            let home = tempfile::tempdir().unwrap();
            let upstream = Arc::new(upstream);
            let seed = tokio::spawn({
                let upstream = upstream.clone();
                async move {
                    let (mut socket, _) = upstream.accept().await.unwrap();
                    read_http_request(&mut socket).await.unwrap();
                    write_json_response(
                        &mut socket,
                        200,
                        &json!({"id":"seed","status":"completed","output":[]}),
                    )
                    .await
                    .unwrap();
                }
            });
            let http = client();
            let mut history = json!([{"role":"user","content":[{"type":"input_text","text":"x".repeat(20_000)}]}]);
            let image = json!({"type":"input_image","image_url":"data:image/png;base64,AAAA"});
            if case == "host_context_limit" {
                history.as_array_mut().unwrap().insert(
                    0,
                    json!({"role":"developer","content":"h".repeat(512 * 1024 + 1)}),
                );
            }
            if case == "observed_image" {
                history[0]["content"]
                    .as_array_mut()
                    .unwrap()
                    .push(image.clone());
            }
            post(
                &http,
                &router,
                "plain",
                &model_alias(&source, &model),
                history.clone(),
            )
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
            seed.await.unwrap();
            let prepared=router.portable_compaction_from_home("prepare",&json!({"threadId":"plain","targetProviderId":target,"targetModel":"target-model"}),home.path()).unwrap();
            if matches!(case, "unknown_window" | "below_floor" | "observed_image") {
                assert_eq!(prepared["required"], false, "{case}");
                if case == "unknown_window" {
                    let catalog = home.path().join(crate::model_catalog::relative_path());
                    std::fs::create_dir_all(catalog.parent().unwrap()).unwrap();
                    std::fs::write(
                        catalog,
                        json!({"models":[{
                            "slug":target_model, "description":"fixture", "base_instructions":"",
                            "codey_context_source":"official_catalog", "context_window":100_000
                        }]})
                        .to_string(),
                    )
                    .unwrap();
                    let plan = router.portable_compaction_from_home("prepare",
                        &json!({"threadId":"plain","targetProviderId":target,"targetModel":"target-model"}), home.path()).unwrap();
                    assert_eq!(plan["required"], true);
                }
            } else {
                assert_eq!(prepared["required"], true);
                if case == "new_image" {
                    history[0]["content"].as_array_mut().unwrap().push(image);
                }
                let body = json!({"model":target_model,"input":history,"instructions":if case=="small_window" {"i".repeat(12_000)}else {String::new()}});
                let res = http
                    .post(format!("{}/responses/compact", router.endpoint.base_url))
                    .bearer_auth(&router.endpoint.token)
                    .header("thread-id", "plain")
                    .json(&body)
                    .send()
                    .await
                    .unwrap();
                assert_eq!(res.status(), 409, "{case}");
                let error = res.json::<Value>().await.unwrap();
                let reason = match case {
                    "new_image" => "unsupported_history",
                    "host_context_limit" => "host_context_limit",
                    _ => "insufficient_budget",
                };
                let message = error["error"]["message"].as_str().unwrap();
                assert!(message.contains(reason));
                assert_eq!(
                    message.contains("最低窗口"),
                    reason == "insufficient_budget"
                );
                assert_eq!(
                    message.contains("最低正文预算"),
                    reason == "insufficient_budget"
                );
                if reason == "host_context_limit" {
                    assert!(message.contains("512 KiB"));
                }
                let status = router
                    .portable_compaction(
                        "status",
                        &json!({"threadId":"plain","token":prepared["token"]}),
                    )
                    .unwrap();
                assert_eq!(status["state"], "failed");
                assert_eq!(status["rejection"]["reason"], reason);
                if reason == "insufficient_budget" {
                    assert_eq!(status["rejection"]["minimumBudgetTokens"], 1024);
                    assert!(status["rejection"]["minimumWindowTokens"].as_u64().unwrap() > 8192);
                } else {
                    assert!(status["rejection"].get("minimumWindowTokens").is_none());
                    assert!(status["rejection"].get("minimumBudgetTokens").is_none());
                }
                let prepare = |provider: &str, model: &str| {
                    router.portable_compaction_from_home("prepare",
                    &json!({"threadId":"plain","targetProviderId":provider,"targetModel":model}), home.path()).unwrap()
                };
                assert_eq!(prepare(&target, "target-model")["required"], false);
                router
                    .portable_compaction(
                        "cancel",
                        &json!({"threadId":"plain","token":prepared["token"]}),
                    )
                    .unwrap();
                assert_eq!(prepare(&target, "target-model")["required"], false);
                assert_eq!(prepare(&source, &model)["required"], false);
                assert_eq!(prepare(&target, "target-model")["required"], true);
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(50), upstream.accept())
                    .await
                    .is_err(),
                "unexpected source/target LLM request for {case}"
            );
            router.stop().await.unwrap();
        }
    }

    #[tokio::test]
    async fn handoff_selection_cold_plain_v1_summary_pins_offset_and_confirm_is_idempotent() {
        use base64::Engine as _;
        let (router, upstream, source, target, model) = fixture().await;
        {
            let mut guard = router.snapshot.write().unwrap();
            let snapshot = Arc::make_mut(&mut guard);
            snapshot.portable_handoff_v2 = true;
            snapshot.portable_handoff_threshold_tokens = 4096;
            snapshot.portable_handoff_budget_tokens = 32_768;
        }
        let source_model = model_alias(&source, &model);
        let home = cold_native_history(&source_model, &target);
        let v1 = "Previous V1 summary with an exact marker.";
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v1);
        let declaration = json!({"type":"additional_tools","role":"developer","tools":[{"type":"custom","name":"edit","format":{"type":"text"}}]});
        let history = json!([{"type":"compaction","encrypted_content":format!("{CODEY_SUMMARY_PREFIX}{encoded}")},
            declaration,
            {"role":"user","content":"x".repeat(20_000)},{"role":"user","content":"recent original"}]);
        let mut records = vec![
            json!({"type":"session_meta","payload":{"id":"parent"}}),
            json!({"type":"turn_context","payload":{"model":source_model}}),
        ];
        for item in history.as_array().unwrap() {
            records.push(json!({"type":"response_item","payload":item}));
        }
        records.push(
            json!({"type":"turn_context","payload":{"model":model_alias(&target,"target-model")}}),
        );
        let complete: String = records.iter().map(|v| format!("{v}\n")).collect();
        let end = complete.len();
        let prefix = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(Sha256::digest(complete.as_bytes()));
        std::fs::write(
            home.path().join("rollout-parent.jsonl"),
            complete + "{\"partial\":",
        )
        .unwrap();
        let target_request =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepare = || {
            router
                .portable_compaction_from_home("prepare", &target_request, home.path())
                .unwrap()
        };
        let ticket = prepare();
        assert_eq!(ticket["required"], true);
        let response = client()
            .post(format!("{}/responses/compact", router.endpoint.base_url))
            .bearer_auth(&router.endpoint.token)
            .header("thread-id", "parent")
            .json(&json!({"model":source_model,"input":history}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(response["object"], "response.compaction");
        let mut expected = declaration;
        expected["id"] = "item_codey_0".into();
        assert_eq!(response["output"][0], expected);
        let message = codey_summary_message(&response["output"][1])
            .unwrap()
            .unwrap();
        let text = message["content"][0]["text"].as_str().unwrap();
        assert!(text.starts_with("Codey portable handoff v2\nThrough turn t2\n"));
        assert!(text.contains(v1) && text.contains("recent original"));
        let encoded = text
            .rsplit_once("handoff_handle=v1.")
            .unwrap()
            .1
            .split_once('.')
            .unwrap()
            .0;
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(encoded)
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&payload).unwrap(),
            json!({"t":"parent","e":end,"n":2,"p":prefix})
        );
        let handle = json!({"threadId":"parent","token":ticket["token"]});
        router.portable_compaction("confirm", &handle).unwrap();
        router.portable_compaction("confirm", &handle).unwrap();
        assert_eq!(prepare()["required"], false);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), upstream.accept())
                .await
                .is_err()
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn handoff_selection_agent_message_disables_only_the_active_rollout_history() {
        use std::io::Write;
        let (router, _, _, _, _) = fixture().await;
        let home = cold_native_history("a/m", "b/m");
        let mut file = std::fs::File::create(home.path().join("rollout-parent.jsonl")).unwrap();
        writeln!(
            file,
            "{}",
            json!({"type":"session_meta","payload":{"id":"parent"}})
        )
        .unwrap();
        writeln!(
            file,
            "{}",
            json!({"type":"turn_context","payload":{"model":"a/m"}})
        )
        .unwrap();
        let agent = json!({"type":"agent_message","message":"collaborator reply"});
        let user = json!({"role":"user","content":"task"});
        assert!(handoff_selection::is_handoff_user_turn(&agent));
        for (record, input, selectable) in [
            (
                json!({"type":"response_item","payload":agent}),
                json!([agent]),
                false,
            ),
            (
                json!({"type":"response_item","payload":user}),
                json!([agent, user]),
                false,
            ),
            (
                json!({"type":"compacted","payload":{"replacement_history":[user,agent]}}),
                json!([user, agent]),
                false,
            ),
            (
                json!({"type":"compacted","payload":{"replacement_history":[user]}}),
                json!([user]),
                true,
            ),
        ] {
            writeln!(file, "{record}").unwrap();
            let probe = router.handoff_rollouts.inspect(home.path(), "parent", true);
            assert_eq!(probe.hint.unwrap().selectable, selectable);
            let body = json!({"input":input});
            assert_eq!(
                handoff_selection::selectable_history(input_items(&body), false),
                selectable
            );
            assert_eq!(
                handoff_selection::select(&body, 8192, 2048, "parent", probe.boundary, "key", "m")
                    .is_ok(),
                selectable
            );
        }
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn handoff_selection_plain_rejection_expires_when_the_rollout_or_binding_advances() {
        use std::io::Write;
        let (router, _upstream, source, target, model) = fixture().await;
        let alias = model_alias(&source, &model);
        let home = cold_native_history(&alias, &target);
        let path = home.path().join("rollout-parent.jsonl");
        let records = [
            json!({"type":"session_meta","payload":{"id":"parent"}}),
            json!({"type":"turn_context","payload":{"model":alias}}),
            json!({"type":"response_item","payload":{"role":"user","content":"x".repeat(20_000)}}),
        ];
        std::fs::write(
            &path,
            records
                .iter()
                .map(|record| format!("{record}\n"))
                .collect::<String>(),
        )
        .unwrap();
        {
            let mut guard = router.snapshot.write().unwrap();
            let snapshot = Arc::make_mut(&mut guard);
            snapshot.portable_handoff_v2 = true;
            snapshot.portable_handoff_threshold_tokens = 4096;
        }
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepare = || {
            router
                .portable_compaction_from_home("prepare", &payload, home.path())
                .unwrap()
        };
        let append = |record: Value| {
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            writeln!(file, "{record}").unwrap();
            file.metadata().unwrap().len()
        };
        let mut history_end = std::fs::metadata(&path).unwrap().len();
        for change in [
            "response",
            "binding",
            "thread_rolled_back",
            "thread_rollback",
            "compacted",
            "budget",
            "threshold",
            "window",
        ] {
            let ticket = prepare();
            assert_eq!(ticket["required"], true, "{change}");
            assert!(
                router
                    .bindings
                    .lock()
                    .unwrap()
                    .handoff_history
                    .get("thread-id:parent")
                    .is_none_or(|h| h.plain_rejection.is_none())
            );
            let attempt = acquire_attempt(&router).unwrap();
            attempt.reject_plain(handoff_selection::Rejection::new("unsupported_history", 0));
            drop(attempt);
            router
                .portable_compaction(
                    "cancel",
                    &json!({"threadId":"parent","token":ticket["token"]}),
                )
                .unwrap();
            assert_eq!(prepare()["required"], false);
            for kind in [
                "thread_settings_applied",
                "task_started",
                "token_count",
                "world_state",
                "item_completed",
                "token_usage_record",
                "task_complete",
            ] {
                append(json!({"type":"event_msg","payload":{"type":kind}}));
            }
            append(json!({"type":"world_state","payload":{"full":false,"state":{"model":alias}}}));
            let usage = json!({"input_tokens":4096,"cached_input_tokens":0,"cache_write_input_tokens":0,
                "output_tokens":4,"reasoning_output_tokens":0,"total_tokens":4100});
            append(json!({"type":"token_usage_record","payload":{
                "thread_id":"parent","session_id":"parent","turn_id":"turn-1","root_turn_id":"turn-1",
                "response_id":"resp-1","usage":usage,"turn_token_usage":usage,"thread_token_usage":usage
            }}));
            let complete_end = append(
                json!({"type":"turn_context","payload":{"model":model_alias(&target,"target-model")}}),
            );
            let probe = router
                .handoff_rollouts
                .inspect(home.path(), "parent", false);
            assert_eq!(probe.boundary.end, complete_end);
            assert_eq!(probe.history_end, history_end);
            assert_eq!(
                prepare()["required"],
                false,
                "lifecycle records before {change}"
            );
            assert!(
                router.bindings.lock().unwrap().handoff_history["thread-id:parent"]
                    .plain_rejection
                    .is_some()
            );
            match change {
                "response" => {
                    history_end = append(
                        json!({"type":"response_item","payload":{"role":"assistant","content":"new progress"}}),
                    )
                }
                "binding" => {
                    let resolved = router
                        .snapshot
                        .read()
                        .unwrap()
                        .target_for_model(&alias)
                        .unwrap();
                    router.bindings.lock().unwrap().remember_with_handoff_size(
                        &["thread-id:parent".into()],
                        &resolved,
                        false,
                        false,
                        Some(true),
                        Some((24_000, false)),
                        false,
                    );
                }
                "thread_rolled_back" | "thread_rollback" => {
                    history_end =
                        append(json!({"type":"event_msg","payload":{"type":change,"num_turns":1}}));
                }
                "compacted" => {
                    history_end = append(
                        json!({"type":"compacted","payload":{"replacement_history":[{"role":"user","content":"remaining history"}]}}),
                    )
                }
                _ => {
                    let mut guard = router.snapshot.write().unwrap();
                    let snapshot = Arc::make_mut(&mut guard);
                    match change {
                        "budget" => snapshot.portable_handoff_budget_tokens += 1024,
                        "threshold" => snapshot.portable_handoff_threshold_tokens += 512,
                        "window" => {
                            snapshot
                                .declared_model_contexts
                                .get_mut(&model_alias(&target, "target-model"))
                                .unwrap()
                                .context_window_tokens += 16_384
                        }
                        _ => unreachable!(),
                    }
                }
            }
        }
        assert_eq!(prepare()["required"], true);
        router.stop().await.unwrap();
    }

    fn client() -> reqwest::Client {
        test_http_client_builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
    }

    fn post(
        client: &reqwest::Client,
        router: &LocalRouter,
        thread: &str,
        model: &str,
        input: Value,
    ) -> reqwest::RequestBuilder {
        client
            .post(format!("{}/responses", router.endpoint.base_url))
            .bearer_auth(&router.endpoint.token)
            .header("thread-id", thread)
            .json(&json!({"model":model,"input":input,"stream":false}))
    }

    #[tokio::test]
    async fn portable_compaction_cached_native_window_uses_target_credentials_and_keeps_binding() {
        for target_status in [200, 429, 400] {
            let (router, upstream, source, target, model) = fixture().await;
            let history = json!([
                {"role":"developer","content":"preserve the user's constraints"},
                {"role":"user","content":"inspect the file"},
                {"type":"function_call","call_id":"read-1","name":"read_file","arguments":"{}"},
                {"type":"function_call_output","call_id":"read-1","output":"complete file contents"},
                {"role":"assistant","content":"inspection complete"}
            ]);
            let expected_history = history.as_array().unwrap().clone();
            let opaque = json!({"type":"compaction","encrypted_content":"source-only-window"});
            let expected_opaque = opaque.clone();
            let mock = tokio::spawn(async move {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                assert_eq!(
                    incoming_header(&request, "authorization"),
                    Some("Bearer sk-upstream")
                );
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(
                    body["input"].as_array().unwrap().last().unwrap()["type"],
                    "compaction_trigger"
                );
                write_json_response(
                    &mut socket,
                    200,
                    &json!({
                        "id":"native-window","status":"completed","output":[expected_opaque]
                    }),
                )
                .await
                .unwrap();
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                // The old account may have exhausted its quota; it receives no summary request.
                assert_eq!(
                    incoming_header(&request, "authorization"),
                    Some("Bearer sk-target")
                );
                assert_eq!(request.path, "/v1/responses");
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["model"], "target-model");
                let input = body["input"].as_array().unwrap();
                assert_eq!(
                    &input[..expected_history.len()],
                    expected_history.as_slice()
                );
                assert_eq!(
                    input[expected_history.len()]["content"],
                    "continue with the new account"
                );
                assert!(!body.to_string().contains("source-only-window"));
                assert!(!body.to_string().contains("compaction_trigger"));
                assert!(body.get("previous_response_id").is_none());
                if target_status != 200 {
                    write_json_response(&mut socket, target_status,
                        &if target_status == 400 { json!({"error":{"code":"context_length_exceeded","message":"target context too small"}}) }
                        else { json!({"error":{"code":"rate_limit_exceeded","message":"target quota exhausted"}}) })
                        .await.unwrap();
                    if target_status == 400 {
                        let (mut socket, _) = upstream.accept().await.unwrap();
                        let request = read_http_request(&mut socket).await.unwrap();
                        assert_eq!(
                            incoming_header(&request, "authorization"),
                            Some("Bearer sk-upstream")
                        );
                        let body: Value = serde_json::from_slice(&request.body).unwrap();
                        assert_eq!(body["input"][0]["encrypted_content"], "source-only-window");
                        assert_eq!(body["model"], "provider-model");
                        write_json_response(&mut socket, 200, &json!({"id":"source-summary","status":"completed","output":[
                            {"type":"message","role":"assistant","content":[{"type":"output_text","text":"source generated handoff"}]}
                        ]})).await.unwrap();
                    }
                    return;
                }
                write_json_response(&mut socket, 200, &json!({"id":"summary","status":"completed","output":[
                    {"type":"message","role":"assistant","content":[{"type":"output_text","text":"portable summary with file evidence"}]}
                ]})).await.unwrap();
                let (mut socket, _) = upstream.accept().await.unwrap();
                let request = read_http_request(&mut socket).await.unwrap();
                assert_eq!(
                    incoming_header(&request, "authorization"),
                    Some("Bearer sk-target")
                );
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(
                    body["input"][0]["content"][0]["text"],
                    "portable summary with file evidence"
                );
                write_json_response(&mut socket, 200, &json!({"id":"continued","output":[]}))
                    .await
                    .unwrap();
            });
            let client = client();
            let mut first = history.as_array().unwrap().clone();
            first.push(json!({"type":"compaction_trigger"}));
            let response = post(
                &client,
                &router,
                "parent",
                &model_alias(&source, &model),
                json!(first),
            )
            .send()
            .await
            .unwrap();
            assert_eq!(response.status().as_u16(), 200);
            let compacted = response.json::<Value>().await.unwrap();
            assert_eq!(compacted["output"], json!([opaque]));
            let original = router.bindings.lock().unwrap().routes["thread-id:parent"].clone();
            assert!(!original.portable);
            let prepared = router
                .portable_compaction(
                    "prepare",
                    &json!({
                        "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
                    }),
                )
                .unwrap();
            assert_eq!(prepared["required"], true);
            let handle = json!({"threadId":"parent","token":prepared["token"]});
            let response = post(&client, &router, "parent", &model_alias(&target, "target-model"), json!([
                opaque, {"role":"user","content":"continue with the new account"}, {"type":"compaction_trigger"}
            ])).send().await.unwrap();
            assert_eq!(response.status().as_u16(), target_status);
            assert_binding_unchanged(&router, &original);
            if target_status == 200 {
                let summary = response.json::<Value>().await.unwrap();
                assert!(
                    summary["output"][0]["encrypted_content"]
                        .as_str()
                        .unwrap()
                        .starts_with(CODEY_SUMMARY_PREFIX)
                );
                router.portable_compaction("confirm", &handle).unwrap();
                let response = post(
                    &client,
                    &router,
                    "parent",
                    &model_alias(&target, "target-model"),
                    summary["output"].clone(),
                )
                .send()
                .await
                .unwrap();
                assert_eq!(response.status().as_u16(), 200);
            } else {
                let error = response.text().await.unwrap();
                assert!(error.contains("目标账号交接摘要失败"), "{error}");
                assert!(
                    error.contains(if target_status == 400 {
                        "target context too small"
                    } else {
                        "target quota exhausted"
                    }),
                    "{error}"
                );
                assert_eq!(
                    router.portable_compaction("status", &handle).unwrap()["state"],
                    "failed"
                );
                assert!(router.portable_compaction("confirm", &handle).is_err());
                assert_binding_unchanged(&router, &original);
                if target_status == 400 {
                    // Matches the UI failure flow: status -> cancel cleanup -> a new explicit prepare.
                    router.portable_compaction("cancel", &handle).unwrap();
                    let retried = router.portable_compaction("prepare", &json!({
                        "threadId":"parent","targetProviderId":target,"targetModel":"target-model"
                    })).unwrap();
                    assert_eq!(retried["handoffRoute"], "source");
                    let response = post(&client, &router, "parent", &model_alias(&target, "target-model"), json!([
                        {"type":"compaction","encrypted_content":"source-only-window"},
                        {"role":"user","content":"continue with the new account"},{"type":"compaction_trigger"}
                    ])).send().await.unwrap();
                    assert_eq!(response.status().as_u16(), 200);
                    assert_binding_unchanged(&router, &original);
                    router
                        .portable_compaction(
                            "confirm",
                            &json!({"threadId":"parent","token":retried["token"]}),
                        )
                        .unwrap();
                    assert!(
                        router
                            .bindings
                            .lock()
                            .unwrap()
                            .portable_source_retries
                            .is_empty()
                    );
                }
            }
            mock.await.unwrap();
            router.stop().await.unwrap();
        }
    }

    #[tokio::test]
    async fn portable_compaction_source_ciphertext_becomes_confirmed_target_history() {
        let (router, upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let prepare =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let home = tempfile::tempdir().unwrap();
        assert_eq!(
            router
                .portable_compaction_from_home(
                    "prepare",
                    &json!({"threadId":"missing","targetProviderId":target,"targetModel":"target-model"}),
                    home.path(),
                )
                .unwrap()["required"],
            false
        );
        assert_eq!(
            router
                .portable_compaction(
                    "prepare",
                    &json!({"threadId":"parent","targetProviderId":source,"targetModel":model})
                )
                .unwrap()["required"],
            false
        );
        let client = client();
        let opaque = json!([{"type":"compaction","encrypted_content":"source-only-ciphertext"}]);
        let rejected = post(
            &client,
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            opaque.clone(),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(rejected.status().as_u16(), 400);
        assert_eq!(
            router.bindings.lock().unwrap().routes["thread-id:parent"].provider_id,
            source
        );
        let prepared = router.portable_compaction("prepare", &prepare).unwrap();
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        assert_eq!(prepared["sourceModel"], model);
        assert!(router.portable_compaction("prepare", &prepare).is_err());
        assert!(
            router
                .portable_compaction(
                    "status",
                    &json!({"threadId":"child","token":prepared["token"]})
                )
                .is_err()
        );
        let blocked = post(
            &client,
            &router,
            "parent",
            &model_alias(&source, &model),
            json!("new turn"),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(blocked.status().as_u16(), 409);
        // A child's concrete ID must override a shared parent session header.
        let child_source = router
            .snapshot
            .read()
            .unwrap()
            .target_for_request(&model, Some(&source), None)
            .unwrap();
        router.bindings.lock().unwrap().remember_resolved(
            &["thread-id:child".into()],
            &child_source,
            false,
            false,
            None,
        );
        let child = post(
            &client,
            &router,
            "child",
            &model_alias(&target, "target-model"),
            opaque.clone(),
        )
        .header("session-id", "parent")
        .header("x-codex-parent-thread-id", "parent")
        .send()
        .await
        .unwrap();
        assert_ne!(child.status().as_u16(), 200);
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "prepared"
        );
        let upstream_task = tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            assert_eq!(request.path, "/v1/responses");
            assert_eq!(
                incoming_header(&request, "authorization"),
                Some("Bearer sk-upstream")
            );
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["model"], "provider-model");
            assert_eq!(
                body["input"][0]["encrypted_content"],
                "source-only-ciphertext"
            );
            assert!(
                body["input"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|item| item["type"] != "compaction_trigger")
            );
            write_json_response(&mut socket, 200, &json!({"id":"summary","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"portable handoff"}]}]})).await.unwrap();
            let (mut socket, _) = upstream.accept().await.unwrap();
            let request = read_http_request(&mut socket).await.unwrap();
            assert_eq!(
                incoming_header(&request, "authorization"),
                Some("Bearer sk-target")
            );
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["input"][0]["content"][0]["text"], "portable handoff");
            write_json_response(
                &mut socket,
                200,
                &json!({"id":"target","status":"completed","output":[]}),
            )
            .await
            .unwrap();
        });
        let mut compact = opaque.as_array().unwrap().clone();
        compact.push(json!({"type":"compaction_trigger"}));
        let response = post(
            &client,
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            json!(compact),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let result = response.json::<Value>().await.unwrap();
        assert!(
            result["output"][0]["encrypted_content"]
                .as_str()
                .unwrap()
                .starts_with(CODEY_SUMMARY_PREFIX)
        );
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "completed"
        );
        assert!(!router.bindings.lock().unwrap().routes["thread-id:parent"].portable);
        router.portable_compaction("confirm", &handle).unwrap();
        assert_eq!(
            router.portable_compaction("prepare", &prepare).unwrap()["required"],
            false
        );
        let response = post(
            &client,
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            result["output"].clone(),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        upstream_task.await.unwrap();
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_compaction_failure_expiry_cancel_and_identity_changes_do_not_confirm() {
        let (router, upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepare = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepare["token"]});
        router.portable_compaction("cancel", &handle).unwrap();
        assert!(router.portable_compaction("status", &handle).is_err());
        let prepare = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepare["token"]});
        router
            .bindings
            .lock()
            .unwrap()
            .portable_tickets
            .get_mut("thread-id:parent")
            .unwrap()
            .created = Instant::now() - PREPARE_TTL;
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "expired"
        );
        let prepare = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepare["token"]});
        let upstream_task = tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            read_http_request(&mut socket).await.unwrap();
            write_json_response(&mut socket, 400, &json!({"error":{"message":"failed"}}))
                .await
                .unwrap();
        });
        let response = post(&client(), &router, "parent", &model_alias(&target, "target-model"), json!([{"type":"compaction","encrypted_content":"opaque"},{"type":"compaction_trigger"}])).send().await.unwrap();
        assert_eq!(response.status().as_u16(), 400);
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "failed"
        );
        assert!(router.portable_compaction("confirm", &handle).is_err());
        assert_eq!(
            router.bindings.lock().unwrap().routes["thread-id:parent"].provider_id,
            source
        );
        upstream_task.await.unwrap();
        let prepared = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        router
            .bindings
            .lock()
            .unwrap()
            .routes
            .get_mut("thread-id:parent")
            .unwrap()
            .context_config = Some([1; 32]);
        let response = post(
            &client(),
            &router,
            "parent",
            &model_alias(&target, "target-model"),
            json!([{"type":"compaction_trigger"}]),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 409);
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "failed"
        );
        router.stop().await.unwrap();
    }

    #[tokio::test]
    async fn portable_interrupt_waits_for_attempt_cleanup_and_preserves_ticket_ownership() {
        let (router, upstream, source, target, model) = fixture().await;
        bind_source(&router, &source, &model);
        let payload =
            json!({"threadId":"parent","targetProviderId":target,"targetModel":"target-model"});
        let prepared = router.portable_compaction("prepare", &payload).unwrap();
        let handle = json!({"threadId":"parent","token":prepared["token"]});
        let client = client();
        let pending = tokio::spawn(post(&client, &router, "parent", &model_alias(&target, "target-model"),
            json!([{"type":"compaction","encrypted_content":"opaque"},{"type":"compaction_trigger"}]))
            .send());
        let (mut socket, _) = upstream.accept().await.unwrap();
        read_http_request(&mut socket).await.unwrap();
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "running"
        );
        assert!(router.portable_compaction("cancel", &handle).is_err());
        router
            .interrupt_portable_compaction(&json!({"threadId":"other"}))
            .await
            .unwrap();
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "running"
        );
        router
            .interrupt_portable_compaction(&json!({"threadId":"parent"}))
            .await
            .unwrap();
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "failed"
        );
        assert!(router.bindings.lock().unwrap().compacting.is_empty());
        assert!(pending.await.unwrap().is_err());
        assert_eq!(
            router
                .portable_compaction("cancel", &json!({"threadId":"parent","token":"wrong"}))
                .unwrap()["status"],
            "ok"
        );
        assert_eq!(
            router.portable_compaction("status", &handle).unwrap()["state"],
            "failed"
        );
        router.portable_compaction("cancel", &handle).unwrap();
        assert_eq!(
            router.portable_compaction("prepare", &payload).unwrap()["required"],
            true
        );
        router.stop().await.unwrap();
    }
}

#[cfg(test)]
#[path = "compaction_interrupt_tests.rs"]
mod interrupt_tests;
