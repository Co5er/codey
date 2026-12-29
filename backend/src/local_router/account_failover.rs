//! Automatic failover between the user's own official accounts. A primary with exhausted period
//! quota or depleted workspace credits is skipped before sending. A zero-output 429 for either, over
//! HTTP or as the first event of an upstream WebSocket, is retried on another official account
//! over HTTP/SSE. Every attempt carries only the selected account's credentials, so each
//! account's limits stay enforced upstream.

use crate::codey_plugins::lifecycle::LifecycleRequest;
use crate::route_request_log::{AttemptOutcome, AttemptPhase};

use super::account_cooldown::{self, FailoverMode, Kind, RejectionHit, SwitchView};
use super::*;

const TURN_STATE: &str = "x-codex-turn-state";
const CAPACITY: usize = 256;
/// One primary attempt plus at most two switched attempts.
pub(super) const MAX_FAILOVER_ATTEMPTS: usize = 3;
// Per-request cap. Copies and parsing still draw from the shared request budget.
pub(super) const MAX_FAILOVER_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;
const FAILOVER: &str = "official_account_failover";
const WORKSPACE_LIMIT: &[u8] = b"workspace_";
const LIFECYCLE_PLUGIN: &str = "lifecycle_plugin_active";
/// An upstream WebSocket result consumed inside this module; it never reaches the request log.
pub(super) const WS_REJECTED: &str = "websocket_account_rejected";

/// Generations of the bindings that automatic failover committed. Any other write gives the
/// key a new generation, which ends the mark; the set lives with the router's bindings, so
/// it outlasts cooldowns and mode changes.
#[derive(Clone, Debug, Default)]
pub(super) struct FailoverBindings(HashSet<u64>);

impl FailoverBindings {
    fn remember(&mut self, generations: Vec<u64>, live: &HashMap<String, RouteBinding>) {
        self.0.extend(generations);
        if self.0.len() > MAX_ROUTE_BINDINGS {
            let current: HashSet<u64> = live.values().map(|binding| binding.generation).collect();
            self.0.retain(|generation| current.contains(generation));
        }
    }
}

/// Whether the thread's current binding points at an account automatic failover chose. The
/// first request leaving it is ported like the switch itself, so the chosen account's
/// ciphertext does not follow the thread back to the primary.
pub(super) fn committed_by_failover(
    bindings: &RouteBindings,
    binding: Option<&RouteBinding>,
) -> bool {
    binding.is_some_and(|binding| bindings.failover.0.contains(&binding.generation))
}

#[cfg(test)]
pub(super) static CANDIDATE_REJECTIONS: std::sync::Mutex<Vec<(String, u16)>> =
    std::sync::Mutex::new(Vec::new());

/// A candidate's own error is replaced by the first 429, but a revoked SIWC credential must
/// still be marked invalid. Tests only record the call and never write the real account store.
fn observe_candidate_rejection(route: &RouteTarget, status: u16, body: &[u8]) {
    #[cfg(test)]
    {
        let _ = body;
        CANDIDATE_REJECTIONS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push((account_id(route).to_owned(), status));
    }
    #[cfg(not(test))]
    observe_siwc_upstream_rejection(route, status, body);
}

/// Token digests by issuing account. Header values and the copy a WebSocket client keeps in
/// `client_metadata` hash the same token bytes.
#[derive(Default)]
pub(super) struct TurnStateOwners {
    issued: VecDeque<([u8; 32], String)>,
}

impl TurnStateOwners {
    fn remember(&mut self, value: impl AsRef<[u8]>, issuer: &str) {
        let digest = Sha256::digest(value.as_ref()).into();
        if let Some((_, owner)) = self.issued.iter_mut().find(|(key, _)| *key == digest) {
            if owner != issuer {
                issuer.clone_into(owner);
            }
            return;
        }
        if self.issued.len() == CAPACITY {
            self.issued.pop_front();
        }
        self.issued.push_back((digest, issuer.to_owned()));
    }

    fn belongs_to_another(&self, value: impl AsRef<[u8]>, target: &str) -> bool {
        let digest: [u8; 32] = Sha256::digest(value.as_ref()).into();
        self.issued
            .iter()
            .any(|(key, owner)| *key == digest && owner != target)
    }

    fn knows(&self, value: impl AsRef<[u8]>) -> bool {
        let digest: [u8; 32] = Sha256::digest(value.as_ref()).into();
        self.issued.iter().any(|(key, _)| *key == digest)
    }

    /// Whether a token must not reach `target`: another account issued it, or its issuer is
    /// unknown while an automatic switch moves away from `failover_source`. Such a token can
    /// only be the source's, so it is registered to it for the rest of the turn.
    fn strips(&mut self, value: &[u8], target: &str, failover_source: Option<&str>) -> bool {
        if self.belongs_to_another(value, target) {
            return true;
        }
        let Some(source) = failover_source.filter(|_| !self.knows(value)) else {
            return false;
        };
        if !value.is_empty() {
            self.remember(value, source);
        }
        true
    }
}

pub(super) fn record_turn_state(route: &RouteTarget, headers: &HeaderMap) {
    if !account_cooldown::is_observing() || !route.official_account {
        return;
    }
    if let Some(auth) = &route.official_auth
        && headers.contains_key(TURN_STATE)
    {
        account_cooldown::with_turn_states(FailoverMode::Observe, |owners| {
            for value in headers.get_all(TURN_STATE) {
                if !value.is_empty() {
                    owners.remember(value, &auth.account_id);
                }
            }
        });
    }
}

/// Metadata events can issue a token over either WebSocket or HTTP/SSE.
pub(super) fn record_issued_turn_state(account: &str, headers: &serde_json::Map<String, Value>) {
    let mut tokens = headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case(TURN_STATE))
        .filter_map(|(_, value)| value.as_str())
        .filter(|value| !value.is_empty())
        .peekable();
    if tokens.peek().is_some() {
        account_cooldown::with_turn_states(FailoverMode::Observe, |owners| {
            for token in tokens {
                owners.remember(token, account);
            }
        });
    }
}

/// `failover_source` is the account an automatic switch moved away from. A token whose
/// issuer is unknown (issued before switching was enabled or before a restart) can then only
/// belong to that account, so it is removed and registered to it for the rest of the turn.
pub(super) fn isolate_turn_state(
    route: &RouteTarget,
    headers: &mut HeaderMap,
    failover_source: Option<&str>,
) {
    if !account_cooldown::is_switch_mode() || !route.official_account {
        return;
    }
    if let Some(auth) = &route.official_auth
        && headers.contains_key(TURN_STATE)
    {
        account_cooldown::with_turn_states(FailoverMode::Switch, |owners| {
            let mut strip = false;
            for value in headers.get_all(TURN_STATE) {
                strip |= owners.strips(value.as_bytes(), &auth.account_id, failover_source);
            }
            if strip {
                headers.remove(TURN_STATE);
            }
        });
    }
}

/// The same rule for the token a WebSocket client sends in `client_metadata`. Returns whether
/// the body changed.
fn isolate_body_turn_state(
    route: &RouteTarget,
    body: &mut Value,
    failover_source: Option<&str>,
) -> bool {
    if !account_cooldown::is_switch_mode() || !route.official_account {
        return false;
    }
    let Some(auth) = &route.official_auth else {
        return false;
    };
    let Some(metadata) = body
        .get_mut("client_metadata")
        .and_then(Value::as_object_mut)
    else {
        return false;
    };
    let Some(token) = metadata.get(TURN_STATE).and_then(Value::as_str) else {
        return false;
    };
    let mut strip = false;
    account_cooldown::with_turn_states(FailoverMode::Switch, |owners| {
        strip = owners.strips(token.as_bytes(), &auth.account_id, failover_source);
    });
    if strip {
        metadata.remove(TURN_STATE);
    }
    strip
}

/// Depleted owner credits are the only eligible workspace signal. Member limits, other
/// workspace restrictions, unavailable plans and transient rate limits stay on the source.
pub(super) fn triggers_failover(
    kind: Kind,
    until: u64,
    reached_type: Option<&str>,
    now: u64,
) -> bool {
    kind == Kind::QuotaExhausted
        && until > now
        && reached_type.is_none_or(|reached| {
            let reached = reached.trim();
            reached.eq_ignore_ascii_case("workspace_owner_credits_depleted")
                || !reached
                    .as_bytes()
                    .get(..WORKSPACE_LIMIT.len())
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case(WORKSPACE_LIMIT))
        })
}

pub(super) fn failover_route(route: &RouteTarget) -> bool {
    route.official_account
        && route.official_auth.is_some()
        && route.protocol == UpstreamProtocol::OpenAiResponses
        && route.plugin_transport.is_none()
}

pub(super) fn account_id(route: &RouteTarget) -> &str {
    route
        .official_auth
        .as_ref()
        .map_or("", |auth| auth.account_id.as_str())
}

/// Unqualified native compaction should stay on the official account that produced
/// this thread's history. Never override an explicit route, model change or handoff.
pub(super) fn prefer_compaction_binding(
    snapshot: &RouterSnapshot,
    binding: Option<&RouteBinding>,
    resolved: &mut RouteSelection,
    decision: &mut crate::route_request_log::RouteDecision,
) {
    use crate::route_request_log::RouteDecisionReason as Reason;
    if !account_cooldown::is_switch_mode()
        || !(decision.reason == Reason::DefaultOfficial
            || (decision.defaulted_model && decision.reason == Reason::ExplicitAlias))
        || !failover_route(&resolved.route)
    {
        return;
    }
    let Some(binding) = binding else { return };
    let Some(route) = snapshot.routes.get(&binding.provider_id) else {
        return;
    };
    if !failover_route(route)
        || !route.supports_remote_compaction
        || route.uses_siwc() != resolved.route.uses_siwc()
        || binding.context_config != Some(route.context_config)
        || !model_id::equal(&binding.upstream_model, &resolved.upstream_model)
    {
        return;
    }
    if let Ok(bound) = snapshot.target_for_route_model(
        &binding.provider_id,
        &binding.upstream_model,
        &resolved.requested_model,
    ) {
        *resolved = bound;
        decision.reason = Reason::SessionBinding;
    }
}

/// Other official accounts on the same channel with the same model, the default account first
/// and the rest in saved route order. Third-party routes never qualify.
fn candidates(
    snapshot: &RouterSnapshot,
    primary: &RouteSelection,
    view: &SwitchView<'_>,
    compacting: bool,
) -> Vec<RouteSelection> {
    let Some(listed) = snapshot
        .raw_models
        .get(&model_id::key(&primary.upstream_model))
    else {
        return Vec::new();
    };
    let default = snapshot.default_official_provider.as_deref();
    let is_default = |provider: &str| default == Some(provider);
    let siwc = primary.route.uses_siwc();
    let mut accounts = vec![account_id(&primary.route)];
    let mut selected = Vec::new();
    for alias in listed
        .iter()
        .filter(|alias| is_default(&alias.provider_id))
        .chain(
            listed
                .iter()
                .filter(|alias| !is_default(&alias.provider_id)),
        )
    {
        let Some(route) = snapshot.routes.get(&alias.provider_id) else {
            continue;
        };
        let account = account_id(route);
        if !failover_route(route)
            || (compacting && !route.supports_remote_compaction)
            || route.uses_siwc() != siwc
            || accounts.contains(&account)
            || view.excluded(account)
            || !model_id::equal(&alias.model, &primary.upstream_model)
            || !route.models.contains(&alias.model)
        {
            continue;
        }
        accounts.push(account);
        selected.push(RouteSelection {
            provider_id: route.provider_id.clone(),
            protocol: route.protocol,
            requested_model: primary.requested_model.clone(),
            route: Arc::clone(route),
            upstream_model: alias.model.clone(),
            fallback_reason: None,
        });
    }
    selected
}

/// Rewrites a body already prepared for one official account for another: the target's own
/// model name, its own reasoning ciphertext, and portable history. History
/// expanded from a WebSocket is still in the client's tool namespace and passes its alias.
pub(super) fn port_to_account(
    body: &mut Value,
    target: &RouteTarget,
    upstream_model: &str,
    alias: Option<&CollaborationAlias>,
) -> std::result::Result<(), &'static str> {
    let Some(object) = body.as_object_mut() else {
        return Err("context_not_portable");
    };
    object.insert("model".into(), Value::String(upstream_model.to_owned()));
    account_ciphertext::filter(body, target, true);
    prepare_native_responses_body(body, true, false, false, alias);
    validate_official_failover_context(body).map_err(|_| "context_not_portable")
}

/// Everything porting needs, owned so that large bodies can be ported on a blocking thread.
struct PortSpec {
    target: Arc<RouteTarget>,
    model: String,
    source: String,
    alias: Option<CollaborationAlias>,
    stage: bool,
    checkpoint: Option<(String, PortableHistorySnapshot)>,
}

/// The encoded body, whether it carries its own prompt cache key, its log summary, and for a
/// downstream WebSocket the `model` and `input` the target's history starts from.
type Ported = (
    Vec<u8>,
    bool,
    RequestBodySummary,
    Option<Value>,
    Option<PortableHistoryCheckpoint>,
);

fn port_encoded(source: &[u8], spec: &PortSpec) -> std::result::Result<Ported, &'static str> {
    let mut body = serde_json::from_slice::<Value>(source).map_err(|_| "candidate_unavailable")?;
    port_to_account(&mut body, &spec.target, &spec.model, spec.alias.as_ref())?;
    isolate_body_turn_state(&spec.target, &mut body, Some(&spec.source));
    let encoded = serde_json::to_vec(&body).map_err(|_| "candidate_unavailable")?;
    let summary = RequestBodySummary::from_responses_body(&body, Some(encoded.len() as u64));
    let cache_key_in_body = body.get(PROMPT_CACHE_KEY_BODY_FIELD).is_some();
    // A retry cannot pair the first account's checkpoint with the winner's output.
    let checkpoint = spec
        .checkpoint
        .as_ref()
        .and_then(|(key, cache)| cache.capture(key, &spec.target, &spec.model, &body));
    let staged = spec.stage.then(|| {
        let mut staged = serde_json::Map::new();
        for field in ["model", "input"] {
            if let Some(value) = body.get_mut(field) {
                staged.insert(field.into(), value.take());
            }
        }
        Value::Object(staged)
    });
    Ok((encoded, cache_key_in_body, summary, staged, checkpoint))
}

/// Holds the budget of one more in-memory copy of `bytes`.
fn reserve_copy(budget: &Arc<Semaphore>, bytes: usize) -> Option<OwnedSemaphorePermit> {
    let permits = u32::try_from(bytes.div_ceil(REQUEST_BODY_BUDGET_UNIT_BYTES)).ok()?;
    Arc::clone(budget).try_acquire_many_owned(permits).ok()
}

/// The retained first-attempt body. Its bytes are shared with that attempt, but the
/// extended lifetime still holds a reservation of its own.
struct Retained {
    body: Bytes,
    _permit: OwnedSemaphorePermit,
    alias: Option<CollaborationAlias>,
}

struct PortedBody {
    body: Bytes,
    admission: Option<OwnedSemaphorePermit>,
    cache_key_in_body: bool,
    summary: RequestBodySummary,
    staged: Option<Staged>,
    checkpoint: Option<PortableHistoryCheckpoint>,
}

/// A downstream WebSocket's history for the target, kept until the target accepts the turn.
struct Staged {
    body: Value,
    _permit: OwnedSemaphorePermit,
}

async fn port_body(
    retained: &Retained,
    target: &RouteSelection,
    source: &str,
    stage: bool,
    budget: &Arc<Semaphore>,
    checkpoint: Option<(String, PortableHistorySnapshot)>,
) -> std::result::Result<PortedBody, &'static str> {
    // Parsing and re-encoding reserve the same working set as any other request.
    let mut admission = reserve_request_body_budget_growth(None, budget, retained.body.len())
        .map_err(|_| "body_too_large")?;
    let bytes = retained.body.clone();
    let spec = PortSpec {
        target: Arc::clone(&target.route),
        model: target.upstream_model.clone(),
        source: source.to_owned(),
        alias: retained.alias.clone(),
        stage,
        checkpoint,
    };
    let port = move || port_encoded(&bytes, &spec);
    let ported = if retained.body.len() >= REQUEST_JSON_OFFLOAD_BYTES {
        let held = admission.take();
        let request_id = current_router_request_id();
        let (ported, held) = tokio::task::spawn_blocking(move || {
            let ported = match request_id {
                Some(id) => ROUTER_REQUEST_ID.sync_scope(id, port),
                None => port(),
            };
            (ported, held)
        })
        .await
        .map_err(|_| "candidate_unavailable")?;
        admission = held;
        ported
    } else {
        port()
    };
    let (body, cache_key_in_body, summary, staged, checkpoint) = ported?;
    retain_compact_request_budget(&mut admission, body.len());
    // The staged input is about as large as the ported body and lives as long.
    let staged = match staged {
        Some(staged) => Some(Staged {
            body: staged,
            _permit: reserve_copy(budget, body.len()).ok_or("body_too_large")?,
        }),
        None => None,
    };
    Ok(PortedBody {
        body: body.into(),
        admission,
        cache_key_in_body,
        summary,
        staged,
        checkpoint,
    })
}

fn ensure_cache_key(headers: &mut HeaderMap, target: &RouteSelection, url: &str, in_body: bool) {
    let deleted = target
        .route
        .upstream_headers
        .as_ref()
        .is_ok_and(|overrides| {
            [PROMPT_CACHE_KEY_HEADER, PROMPT_CACHE_KEY_COMPAT_HEADER]
                .iter()
                .any(|name| overrides.get(*name).is_some_and(HeaderValue::is_empty))
        });
    if !deleted && !in_body {
        ensure_native_prompt_cache_key(
            headers,
            &Value::Null,
            &target.provider_id,
            url,
            &target.upstream_model,
        );
    }
}

fn report_route(
    probe: &RouteRequestLogProbe,
    route: &RouteSelection,
    bridge: ProtocolBridge,
    subagent: bool,
) {
    probe.resolve_route(
        &route.provider_id,
        &route.route.route_name,
        route
            .route
            .official_auth
            .as_ref()
            .map(|auth| auth.account_id.as_str()),
        &route.requested_model,
        &route.upstream_model,
        &route.route.upstream_authority,
        bridge.upstream_protocol().label(),
        bridge.label(),
        subagent,
    );
}

/// A failed admission for the next account keeps the first 429. Only a user cancellation
/// (499) is still written back.
struct MutedAdmission<'a, D: ResponsesDownstream + ?Sized> {
    inner: &'a mut D,
    wrote: bool,
}

impl<D: ResponsesDownstream + ?Sized> ResponsesDownstream for MutedAdmission<'_, D> {
    async fn wait_for_admission<T, F>(&mut self, future: F) -> Result<T>
    where
        T: Send,
        F: std::future::Future<Output = T> + Send,
    {
        self.inner.wait_for_admission(future).await
    }

    async fn write_admission_error(
        &mut self,
        status: u16,
        code: &str,
        message: String,
        route: Option<&RouteTarget>,
    ) -> Result<()> {
        if status != 499 {
            return Ok(());
        }
        self.wrote = true;
        self.inner
            .write_admission_error(status, code, message, route)
            .await
    }

    fn is_websocket(&self) -> bool {
        self.inner.is_websocket()
    }

    fn event_stream_started(&self) -> bool {
        self.inner.event_stream_started()
    }

    fn request_log_probe(&self) -> Option<&RouteRequestLogProbe> {
        self.inner.request_log_probe()
    }

    async fn write_error(
        &mut self,
        status: u16,
        code: &str,
        message: String,
        route: Option<&RouteTarget>,
    ) -> Result<()> {
        self.wrote = true;
        self.inner.write_error(status, code, message, route).await
    }

    async fn write_json(&mut self, status: u16, value: &Value) -> Result<()> {
        self.wrote = true;
        self.inner.write_json(status, value).await
    }

    async fn start_event_stream(&mut self) -> Result<()> {
        self.wrote = true;
        self.inner.start_event_stream().await
    }

    async fn write_event(&mut self, event: &Value) -> Result<()> {
        self.wrote = true;
        self.inner.write_event(event).await
    }

    async fn finish_event_stream(&mut self) -> Result<()> {
        self.wrote = true;
        self.inner.finish_event_stream().await
    }

    async fn proxy_response_with_probe(
        &mut self,
        response: reqwest::Response,
        probe: Option<&RouteRequestLogProbe>,
    ) -> Result<()> {
        self.wrote = true;
        self.inner.proxy_response_with_probe(response, probe).await
    }
}

/// Request context needed to send the same turn to another account.
pub(super) struct Retry<'a> {
    pub(super) server: &'a RouterServer,
    pub(super) request: &'a HttpRequest,
    pub(super) permit: &'a mut Option<RequestExecutionPermit>,
    pub(super) stream_requested: bool,
    pub(super) subagent: bool,
}

type Delivery = (ReceivedHttpResponse, Option<RouteSelection>);

/// An upstream WebSocket 429 kept from the client exactly as it arrived: not annotated, not
/// normalized, and not yet in the request log.
pub(super) struct WsRejection {
    event: Value,
    /// The original JSON text, only for the log summary.
    raw: Option<String>,
    hit: RejectionHit,
    upstream_model: String,
    upstream_url: String,
}

enum WsState {
    Idle,
    /// The turn's first event was a switching 429.
    Rejected(Box<WsRejection>),
    /// The switch was given up; the next upstream WebSocket call delivers this frame.
    Replay(Box<WsRejection>),
}

/// What the upstream WebSocket loop needs to decide on a 429 without the request's plan.
struct WsTurn {
    model: String,
    candidates: Vec<RouteSelection>,
    tried: Vec<String>,
    blocked: Option<&'static str>,
    disabled_logged: bool,
    state: WsState,
}

tokio::task_local! {
    static WS_TURN: Arc<Mutex<WsTurn>>;
}

fn lock_turn(turn: &Mutex<WsTurn>) -> std::sync::MutexGuard<'_, WsTurn> {
    turn.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl WsTurn {
    /// Locks the cooldown table; the caller already holds this turn's lock, never the reverse.
    fn has_candidate(&self, family: &str) -> bool {
        account_cooldown::switch_view(|view| {
            next_candidate(&self.candidates, &self.tried, view, family).is_some()
        })
        .unwrap_or(false)
    }
}

/// Called for a failure event of the upstream WebSocket loop after its cooldown was recorded.
/// A switching 429 that is the turn's first event is kept from the client and `true` is
/// returned; any other 429 records why the turn stays on this account.
#[allow(clippy::too_many_arguments)]
pub(super) fn withhold_ws_rejection(
    probe: Option<&RouteRequestLogProbe>,
    route: &RouteTarget,
    event: &Value,
    raw: Option<&str>,
    hit: Option<&RejectionHit>,
    zero_output: bool,
    upstream_model: &str,
    upstream_url: &str,
) -> bool {
    let Some(hit) = hit else {
        return false;
    };
    WS_TURN
        .try_with(|turn| {
            let mut turn = lock_turn(turn);
            let reason = if !zero_output {
                "downstream_started"
            } else if !hit.triggers_failover {
                "not_account_quota"
            } else if let Some(reason) = turn.blocked {
                reason
            } else if !turn.has_candidate(&hit.limit_family) {
                "no_available_candidate"
            } else {
                turn.state = WsState::Rejected(Box::new(WsRejection {
                    event: event.clone(),
                    raw: raw.map(str::to_owned),
                    hit: hit.clone(),
                    upstream_model: upstream_model.to_owned(),
                    upstream_url: upstream_url.to_owned(),
                }));
                return true;
            };
            if first_record(&mut turn.disabled_logged, reason) {
                log_decision(
                    probe,
                    "skipped",
                    "in_flight",
                    reason,
                    account_id(route),
                    None,
                    &turn.model,
                    Some(hit),
                );
            }
            false
        })
        .unwrap_or(false)
}

/// The 429 a given-up switch left for the upstream WebSocket path to deliver.
pub(super) fn take_ws_replay() -> Option<Box<WsRejection>> {
    WS_TURN
        .try_with(|turn| {
            let mut turn = lock_turn(turn);
            match std::mem::replace(&mut turn.state, WsState::Idle) {
                WsState::Replay(rejection) => Some(rejection),
                state => {
                    turn.state = state;
                    None
                }
            }
        })
        .ok()
        .flatten()
}

impl WebSocketResponsesDownstream {
    /// Delivers a withheld 429 in the order of the failure branch of the upstream WebSocket
    /// loop; its cooldown was recorded once when it arrived.
    pub(super) async fn deliver_account_rejection(
        &mut self,
        rejection: Box<WsRejection>,
        route: &RouteTarget,
        probe: Option<&RouteRequestLogProbe>,
    ) -> Result<UpstreamWebSocketAttempt> {
        let WsRejection {
            mut event,
            raw,
            upstream_model,
            upstream_url,
            ..
        } = *rejection;
        if let Some(probe) = probe {
            let original = raw.unwrap_or_else(|| event.to_string());
            probe.mark_upstream_error_summary(&redact_upstream_error_text(&original, route));
        }
        let summary =
            annotate_upstream_websocket_failure(&mut event, route, &upstream_model, &upstream_url);
        if let (Some(probe), Some(summary)) = (probe, summary.as_deref()) {
            probe.mark_upstream_error_summary(summary);
        }
        normalize_response_failure(&mut event, None);
        if let Some(probe) = probe {
            probe.observe_event(&event);
        }
        self.write_event(&event).await?;
        Ok(UpstreamWebSocketAttempt::Completed)
    }
}

/// Turns a WebSocket request whose first event was a switching 429 back into an HTTP body.
/// The HTTP fallback of `responses.rs` writes its own errors, so only the steps an official
/// route needs are repeated here; any failure keeps the first account's 429.
async fn http_body_after_ws<D: ResponsesDownstream + ?Sized>(
    downstream: &mut D,
    route: &RouteTarget,
    headers: &HeaderMap,
    body: &mut Value,
    budget: &Arc<Semaphore>,
) -> std::result::Result<Retained, &'static str> {
    // Restaging under the first account's own identity leaves the saved history untouched.
    if downstream
        .prepare_native_http_fallback(route, headers, body)
        .is_err()
    {
        return Err("context_not_portable");
    }
    if let Some(object) = body.as_object_mut() {
        object.remove("generate");
    }
    if restore_codey_compaction_summaries(body).is_err()
        || (route.uses_siwc() && sanitize_siwc_responses_request(body).is_err())
    {
        return Err("context_not_portable");
    }
    let bytes =
        bounded_json_bytes(body, MAX_FAILOVER_SNAPSHOT_BYTES).map_err(|_| "body_too_large")?;
    let permit = reserve_copy(budget, bytes).ok_or("body_too_large")?;
    let body = std::mem::take(body);
    // A blocking task keeps the reservation until it finishes, even if the request ends.
    let (encoded, permit) = if bytes >= REQUEST_JSON_OFFLOAD_BYTES {
        tokio::task::spawn_blocking(move || (serde_json::to_vec(&body), permit))
            .await
            .map_err(|_| "candidate_unavailable")?
    } else {
        (serde_json::to_vec(&body), permit)
    };
    Ok(Retained {
        body: encoded.map_err(|_| "candidate_unavailable")?.into(),
        _permit: permit,
        alias: current_collaboration_alias(),
    })
}

/// Delivers the first account's 429 through the regular upstream WebSocket path, whose
/// wrappers then settle the request log and lifecycle exactly as without the switch.
async fn replay_ws_rejection<D: ResponsesDownstream + ?Sized>(
    downstream: &mut D,
    turn: Arc<Mutex<WsTurn>>,
    rejection: Box<WsRejection>,
    route: &RouteTarget,
    headers: &HeaderMap,
    body: &mut Value,
    discard_opaque_reasoning: bool,
) -> Result<UpstreamWebSocketAttempt> {
    lock_turn(&turn).state = WsState::Replay(rejection);
    let attempt = WS_TURN
        .scope(
            turn,
            downstream.try_proxy_upstream_websocket(route, headers, body, discard_opaque_reasoning),
        )
        .await?;
    anyhow::ensure!(
        attempt == UpstreamWebSocketAttempt::Completed,
        "自动换号未能补发首个账号的 429"
    );
    Ok(attempt)
}

/// The first statically eligible account not tried yet, still enabled, and not cooling in the
/// limit family of the 429 being handled.
fn next_candidate<'a>(
    candidates: &'a [RouteSelection],
    tried: &[String],
    view: &SwitchView<'_>,
    family: &str,
) -> Option<&'a RouteSelection> {
    candidates.iter().find(|candidate| {
        let account = account_id(&candidate.route);
        !tried.iter().any(|tried| tried == account)
            && !view.excluded(account)
            && !view.blocks_family(&candidate.route, family)
    })
}

/// `source_account_disabled` is recorded once per request.
fn first_record(disabled_logged: &mut bool, reason: &str) -> bool {
    reason != "source_account_disabled" || !std::mem::replace(disabled_logged, true)
}

#[allow(clippy::too_many_arguments)]
fn log_decision(
    probe: Option<&RouteRequestLogProbe>,
    action: &'static str,
    phase: &'static str,
    reason: &'static str,
    from: &str,
    target: Option<&str>,
    model: &str,
    hit: Option<&RejectionHit>,
) {
    if let Some(probe) = probe {
        if action == "skipped" {
            probe.mark_fallback(&format!("{FAILOVER}_skip_{reason}"));
        } else {
            probe.mark_fallback(FAILOVER);
        }
    }
    let _ = codey_runtime_core::diagnostic_log::append_diagnostic_log(
        "router.account_failover",
        json!({
            "action": action,
            "phase": phase,
            "reason": reason,
            "request_id": current_router_request_id(),
            "account_id": from,
            "target_account_id": target,
            "model": model,
            "limit_family": hit.map(|hit| hit.limit_family.as_str()),
            "kind": hit.map(|hit| hit.kind),
            "until": hit.map(|hit| hit.until),
        }),
    );
}

/// The first request leaving an automatic switch was refused because its history could not be
/// ported back; recorded in every mode.
pub(super) fn record_return_blocked<D: ResponsesDownstream + ?Sized>(
    downstream: &D,
    resolved: &RouteSelection,
) {
    log_decision(
        downstream.request_log_probe(),
        "skipped",
        "return",
        "context_not_portable",
        account_id(&resolved.route),
        None,
        &resolved.upstream_model,
        None,
    );
}

// The HTTP variants carry the response by value, as the loop always has; the boxed frame
// only exists while a WebSocket turn switches accounts.

/// Where the switching loop starts: an HTTP response, or a 429 the upstream WebSocket kept.
#[allow(clippy::large_enum_variant)]
enum Start {
    Http(ReceivedHttpResponse),
    WebSocket(Box<WsRejection>),
}

/// A response the loop may still deliver.
#[allow(clippy::large_enum_variant)]
enum First {
    Http(Delivery),
    WebSocket(Box<WsRejection>),
}

/// How the loop ended: a response to deliver, the first account's WebSocket 429 to replay, or
/// a reply already written.
#[allow(clippy::large_enum_variant)]
enum Settled {
    Http(Delivery),
    WebSocket(Box<WsRejection>),
    Written,
}

impl Start {
    fn settle(self, route: Option<RouteSelection>) -> First {
        match self {
            Self::Http(received) => First::Http((received, route)),
            Self::WebSocket(rejection) => First::WebSocket(rejection),
        }
    }
}

impl From<First> for Settled {
    fn from(first: First) -> Self {
        match first {
            First::Http(delivery) => Self::Http(delivery),
            First::WebSocket(rejection) => Self::WebSocket(rejection),
        }
    }
}

#[derive(Default)]
struct Plan {
    source: String,
    model: String,
    /// Statically eligible accounts other than the primary, in selection order.
    candidates: Vec<RouteSelection>,
    /// Accounts this request may no longer use, starting with the primary.
    tried: Vec<String>,
    source_disabled: bool,
    disabled_logged: bool,
    /// A loaded request lifecycle plugin keeps the plan inert; it only records why.
    lifecycle_blocked: bool,
    pre_skip: Option<RouteSelection>,
    /// The other account this request moved to, set only by an automatic switch.
    target_provider: Option<String>,
    /// The route of a same-turn switch, for keys a concurrent binding write displaced.
    target: Option<RouteSelection>,
    auto: bool,
    portable: bool,
    websocket: bool,
    binding_deferred: bool,
    refresh_session_binding: bool,
    binding: Option<PendingNativeCompactionBinding>,
    checkpoint: Option<PortableHistoryCheckpoint>,
    switched: bool,
    /// Classification of the 429 being handled, for the diagnostic log.
    hit: Option<RejectionHit>,
}

/// One request's automatic failover state. In `off` and `observe`, and for requests the
/// feature does not cover, it stays inert and every call site keeps the original flow.
#[derive(Default)]
pub(super) struct AccountFailover(Option<Box<Plan>>);

impl AccountFailover {
    pub(super) fn begin<D: ResponsesDownstream + ?Sized>(
        snapshot: &RouterSnapshot,
        resolved: &RouteSelection,
        body: &Value,
        compacting: bool,
        portable_handoff: bool,
        downstream: &D,
    ) -> Self {
        if !account_cooldown::is_switch_mode()
            || portable_handoff
            || (compacting
                && (!resolved.route.supports_remote_compaction
                    || ["conversation", "prompt"]
                        .iter()
                        .any(|key| body.get(*key).is_some_and(|v| !v.is_null()))))
            || body.get("generate") == Some(&Value::Bool(false))
            || model_id::equal(&resolved.upstream_model, CODEX_AUTO_REVIEW_MODEL)
            || resolved.fallback_reason.as_deref() == Some("auto_review_misc_model")
            || !failover_route(&resolved.route)
        {
            return Self::default();
        }
        // Lifecycle plugins see only the account they were prepared for, so switching stays
        // off; the plan without candidates changes nothing but the skip records.
        let lifecycle_blocked = crate::codey_plugins::lifecycle::has_plugins();
        let source = account_id(&resolved.route).to_owned();
        let Some((source_disabled, candidates, cooling, pre_skip)) =
            account_cooldown::switch_view(|view| {
                let source_disabled = view.excluded(&source);
                let candidates = if source_disabled || lifecycle_blocked {
                    Vec::new()
                } else {
                    candidates(snapshot, resolved, view, compacting)
                };
                let cooling = view.blocks_model(&resolved.route, &resolved.upstream_model);
                let pre_skip = cooling
                    .then(|| {
                        candidates
                            .iter()
                            .find(|candidate| {
                                !view.blocks_model(&candidate.route, &candidate.upstream_model)
                            })
                            .cloned()
                    })
                    .flatten();
                (source_disabled, candidates, cooling, pre_skip)
            })
        else {
            return Self::default();
        };
        let mut plan = Plan {
            tried: vec![source.clone()],
            source,
            model: resolved.upstream_model.clone(),
            candidates,
            source_disabled,
            lifecycle_blocked,
            pre_skip,
            portable: true,
            websocket: downstream.is_websocket(),
            ..Plan::default()
        };
        if cooling && (lifecycle_blocked || source_disabled || plan.pre_skip.is_none()) {
            let reason = if lifecycle_blocked {
                LIFECYCLE_PLUGIN
            } else if source_disabled {
                "source_account_disabled"
            } else {
                "all_candidates_cooling"
            };
            let source = plan.source.clone();
            plan.log(downstream, "skipped", "pre", reason, &source, None);
        }
        Self(Some(Box::new(plan)))
    }

    /// A planned pre-send switch needs the complete body to check that it is portable.
    pub(super) fn wants_full_body(&self) -> bool {
        self.0.as_ref().is_some_and(|plan| plan.pre_skip.is_some())
    }

    /// This request was moved to another account before sending; it never uses the
    /// manual account-switch path that keeps ciphertext for upstream validation.
    pub(super) fn is_auto(&self) -> bool {
        self.0.as_ref().is_some_and(|plan| plan.auto)
    }

    pub(super) fn switched(&self) -> bool {
        self.0.as_ref().is_some_and(|plan| plan.switched)
    }

    pub(super) fn take_compaction_checkpoint(&mut self) -> Option<PortableHistoryCheckpoint> {
        self.0.as_mut()?.checkpoint.take()
    }

    /// Moves a request away from a primary whose own quota is exhausted. The original body is
    /// kept unless the target can receive it without source-only context.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn pre_skip<D: ResponsesDownstream + ?Sized>(
        &mut self,
        resolved: RouteSelection,
        route_changed: bool,
        previous_binding: Option<&RouteBinding>,
        downstream: &mut D,
        body: &mut Value,
        encoded_body: &mut Option<Vec<u8>>,
        body_mutated: &mut bool,
    ) -> (RouteSelection, bool) {
        let Some(plan) = self.0.as_deref_mut() else {
            return (resolved, route_changed);
        };
        let Some(target) = plan.pre_skip.take() else {
            return (resolved, route_changed);
        };
        let continuation =
            responses_previous_response_id(body).is_some() && downstream.is_websocket();
        // The socket already continues on the target: its new input carries no other
        // account's ciphertext, and the target's upstream connection holds the history.
        if continuation
            && previous_binding.is_some_and(|binding| {
                binding.provider_id == target.provider_id
                    && (binding.upstream_model.is_empty()
                        || binding.context_config == Some(target.route.context_config))
            })
        {
            plan.switch_before_send(downstream, &target);
            return (target, false);
        }
        // A continuation expands only from the history this socket itself observed.
        let expanded = continuation
            .then_some(previous_binding)
            .flatten()
            .and_then(|source| {
                let mut expanded = body.clone();
                expanded["model"] = Value::String(target.upstream_model.clone());
                matches!(
                    downstream.restore_native_account_switch_context(source, &mut expanded),
                    Ok(true)
                )
                .then_some(expanded)
            });
        if validate_official_failover_context(expanded.as_ref().unwrap_or(body)).is_err() {
            plan.portable = false;
            let from = plan.source.clone();
            plan.log(
                downstream,
                "skipped",
                "pre",
                "context_not_portable",
                &from,
                None,
            );
            return (resolved, route_changed);
        }
        if let Some(mut expanded) = expanded {
            expanded["model"] = body["model"].take();
            *body = expanded;
            *encoded_body = None;
            *body_mutated = true;
        }
        plan.switch_before_send(downstream, &target);
        (target, true)
    }

    /// Requests that may end on another account commit their binding only after a 2xx.
    pub(super) fn defers_binding(&mut self, refresh_session_binding: bool) -> bool {
        let Some(plan) = self.0.as_deref_mut() else {
            return false;
        };
        plan.refresh_session_binding = refresh_session_binding;
        plan.binding_deferred = !plan.source_disabled && (plan.auto || plan.armed());
        plan.binding_deferred
    }

    /// Isolates the turn-state token in the headers and, for WebSocket clients, in the body.
    /// Returns whether the body changed.
    pub(super) fn isolate_turn_state(
        &self,
        route: &RouteTarget,
        headers: &mut HeaderMap,
        body: &mut Value,
    ) -> bool {
        let source = self
            .0
            .as_ref()
            .filter(|plan| plan.auto)
            .map(|plan| plan.source.as_str());
        isolate_turn_state(route, headers, source);
        isolate_body_turn_state(route, body, source)
    }

    /// Commits the binding of the account that produced the successful response and marks
    /// the keys it wrote when that account was chosen by an automatic switch. `resolved` is
    /// the route used when no same-turn switch happened.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn commit_binding(
        &mut self,
        binding: PendingNativeCompactionBinding,
        resolved: &RouteSelection,
        native_compaction: bool,
        portable: Option<bool>,
        observed: Option<(u64, bool)>,
        incremental: bool,
        bindings: &Mutex<RouteBindings>,
        keys: &[String],
    ) {
        let lock = || {
            bindings
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        };
        let (binding, target, fill) = match self.0.as_deref_mut() {
            Some(plan) => (
                plan.binding.take().unwrap_or(binding),
                plan.target_provider.take(),
                (plan.binding_deferred && !native_compaction).then(|| {
                    (
                        plan.target.take().unwrap_or_else(|| resolved.clone()),
                        plan.refresh_session_binding,
                    )
                }),
            ),
            None => (binding, None, None),
        };
        let before = target.as_ref().map(|_| lock().next_generation);
        if native_compaction {
            binding.complete_on(self.0.as_mut().and_then(|plan| plan.target.take()));
        } else {
            binding.commit(false, portable, observed, incremental);
        }
        // A key that did not exist when the binding was prepared is skipped once any other
        // thread writes a binding. This response decides where a new thread continues, so a
        // key still missing is written for it; existing keys are never overwritten.
        if let Some((selection, refresh_session_binding)) = fill {
            let mut stored = lock();
            let missing: Vec<String> = keys
                .iter()
                .filter(|key| !stored.routes.contains_key(*key))
                .cloned()
                .collect();
            if !missing.is_empty() {
                stored.remember_with_handoff_size(
                    &missing,
                    &selection,
                    refresh_session_binding,
                    false,
                    portable,
                    observed,
                    incremental,
                );
            }
        }
        let (Some(target), Some(before)) = (target, before) else {
            return;
        };
        // Only keys rewritten by this commit carry a newer generation for the target; a
        // concurrent write for the same account is marked too, which only strips more.
        let mut stored = lock();
        let stored = &mut *stored;
        let committed = keys
            .iter()
            .filter_map(|key| stored.routes.get(key))
            .filter(|binding| binding.generation > before && binding.provider_id == target)
            .map(|binding| binding.generation)
            .collect();
        stored.failover.remember(committed, &stored.routes);
    }

    /// Sends the prepared request and, for a zero-output 429 caused by the account's own
    /// quota, retries the same turn on the next account. The returned route is set only when
    /// the delivered response came from a different account than the original selection.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn send<D: ResponsesDownstream + ?Sized>(
        &mut self,
        execution: &HttpExecution<'_>,
        downstream: &mut D,
        lifecycle: &mut LifecycleRequest,
        client: &reqwest::Client,
        headers: &mut HeaderMap,
        payload: HttpPayload<EncodedHttpRequest>,
        summaries: Vec<Option<String>>,
        retry: Retry<'_>,
    ) -> Result<Option<Delivery>> {
        let retained = match self.0.as_deref_mut() {
            Some(plan) => plan.retain(&payload.plain.body, &retry.server.request_body_budget),
            None => None,
        };
        let Some(received) = execution
            .send(downstream, lifecycle, client, headers, payload, summaries)
            .await?
        else {
            return Ok(None);
        };
        let Some(plan) = self.0.as_deref_mut() else {
            return Ok(Some((received, None)));
        };
        match plan
            .run(
                execution,
                downstream,
                Start::Http(received),
                retained,
                retry,
            )
            .await?
        {
            Settled::Http(delivery) => Ok(Some(delivery)),
            Settled::Written => Ok(None),
            Settled::WebSocket(_) => unreachable!("an HTTP response never settles on a frame"),
        }
    }

    /// Replaces a direct upstream WebSocket attempt. A switching 429 that arrives as the turn's
    /// first event is withheld and the turn is retried on the next account over HTTP/SSE;
    /// after that only `Completed` or an error is returned, since `body` may have been taken.
    pub(super) async fn websocket<D: ResponsesDownstream + ?Sized>(
        &mut self,
        downstream: &mut D,
        resolved: &RouteSelection,
        headers: &HeaderMap,
        body: &mut Value,
        discard_opaque_reasoning: bool,
        retry: Retry<'_>,
    ) -> Result<UpstreamWebSocketAttempt> {
        let route = &resolved.route;
        let Some(plan) = self.0.as_deref_mut() else {
            return downstream
                .try_proxy_upstream_websocket(route, headers, body, discard_opaque_reasoning)
                .await;
        };
        let turn = Arc::new(Mutex::new(plan.ws_turn()));
        let attempt = WS_TURN
            .scope(
                Arc::clone(&turn),
                downstream.try_proxy_upstream_websocket(
                    route,
                    headers,
                    body,
                    discard_opaque_reasoning,
                ),
            )
            .await;
        let state = {
            let mut turn = lock_turn(&turn);
            plan.disabled_logged |= turn.disabled_logged;
            std::mem::replace(&mut turn.state, WsState::Idle)
        };
        let attempt = attempt?;
        let WsState::Rejected(rejection) = state else {
            return Ok(attempt);
        };
        plan.hit = Some(rejection.hit.clone());
        let stream_requested = retry.stream_requested;
        let budget = Arc::clone(&retry.server.request_body_budget);
        let retained = match http_body_after_ws(downstream, route, headers, body, &budget).await {
            Ok(retained) => retained,
            Err(reason) => {
                plan.log(
                    downstream,
                    "skipped",
                    "in_flight",
                    reason,
                    account_id(route),
                    None,
                );
                return replay_ws_rejection(
                    downstream,
                    turn,
                    rejection,
                    route,
                    headers,
                    body,
                    discard_opaque_reasoning,
                )
                .await;
            }
        };
        let execution = HttpExecution {
            server: retry.server,
            resolved,
            bridge: ProtocolBridge::NativeResponses,
            request_kind: ResponsesRequestKind::Create,
            compacting: false,
            native_compaction: false,
            compaction_phase: GatewayCompactionPhase::GatewaySummary,
            // The loop sends every candidate to its own address.
            upstream_url: route.upstream_url.as_deref().unwrap_or_default(),
            upstream_stream_requested: true,
        };
        let settled = plan
            .run(
                &execution,
                downstream,
                Start::WebSocket(rejection),
                Some(retained),
                retry,
            )
            .await?;
        match settled {
            Settled::Http((received, target)) => {
                ResponseDelivery {
                    resolved: target.as_ref().unwrap_or(resolved),
                    bridge: ProtocolBridge::NativeResponses,
                    request_kind: ResponsesRequestKind::Create,
                    stream_requested,
                    compacting: false,
                    native_compaction: false,
                    compact_endpoint_compat: false,
                    compaction_phase: GatewayCompactionPhase::GatewaySummary,
                    tool_bridge: &ResponsesToolBridge::default(),
                }
                .deliver(downstream, received, None, None, None)
                .await?;
                Ok(UpstreamWebSocketAttempt::Completed)
            }
            Settled::WebSocket(rejection) => {
                replay_ws_rejection(
                    downstream,
                    turn,
                    rejection,
                    route,
                    headers,
                    body,
                    discard_opaque_reasoning,
                )
                .await
            }
            Settled::Written => Ok(UpstreamWebSocketAttempt::Completed),
        }
    }
}

impl Plan {
    fn armed(&self) -> bool {
        self.portable
            && self
                .candidates
                .iter()
                .any(|candidate| !self.has_tried(&candidate.route))
    }

    fn has_tried(&self, route: &RouteTarget) -> bool {
        let account = account_id(route);
        self.tried.iter().any(|tried| tried == account)
    }

    /// Reasons that keep any 429 of this request on its account, in the order they are checked.
    fn static_block(&self) -> Option<&'static str> {
        if self.lifecycle_blocked {
            Some(LIFECYCLE_PLUGIN)
        } else if self.source_disabled {
            Some("source_account_disabled")
        } else if self.tried.len() >= MAX_FAILOVER_ATTEMPTS {
            Some("attempt_limit_reached")
        } else if !self
            .candidates
            .iter()
            .any(|candidate| !self.has_tried(&candidate.route))
        {
            Some("no_available_candidate")
        } else if !self.portable {
            Some("context_not_portable")
        } else {
            None
        }
    }

    fn ws_turn(&self) -> WsTurn {
        WsTurn {
            model: self.model.clone(),
            candidates: self.candidates.clone(),
            tried: self.tried.clone(),
            blocked: self.static_block(),
            disabled_logged: self.disabled_logged,
            state: WsState::Idle,
        }
    }

    fn switch_before_send<D: ResponsesDownstream + ?Sized>(
        &mut self,
        downstream: &D,
        target: &RouteSelection,
    ) {
        let from = self.source.clone();
        let to = account_id(&target.route).to_owned();
        self.auto = true;
        self.target_provider = Some(target.provider_id.clone());
        self.tried.push(to.clone());
        self.log(
            downstream,
            "pre_skip",
            "pre",
            "quota_exhausted",
            &from,
            Some(&to),
        );
    }

    fn retain(&mut self, body: &Bytes, budget: &Arc<Semaphore>) -> Option<Retained> {
        if self.source_disabled || !self.armed() || body.len() > MAX_FAILOVER_SNAPSHOT_BYTES {
            return None;
        }
        Some(Retained {
            body: body.clone(),
            _permit: reserve_copy(budget, body.len())?,
            alias: None,
        })
    }

    fn log<D: ResponsesDownstream + ?Sized>(
        &mut self,
        downstream: &D,
        action: &'static str,
        phase: &'static str,
        reason: &'static str,
        from: &str,
        target: Option<&str>,
    ) {
        if first_record(&mut self.disabled_logged, reason) {
            log_decision(
                downstream.request_log_probe(),
                action,
                phase,
                reason,
                from,
                target,
                &self.model,
                self.hit.as_ref(),
            );
        }
    }

    /// Checks in order whether a 429 may move to another account and returns that account.
    fn choose<D: ResponsesDownstream + ?Sized>(
        &self,
        downstream: &D,
        hit: Option<&RejectionHit>,
        retained: bool,
    ) -> std::result::Result<RouteSelection, &'static str> {
        if downstream.event_stream_started() {
            return Err("downstream_started");
        }
        let Some(hit) = hit.filter(|hit| hit.triggers_failover) else {
            return Err("not_account_quota");
        };
        if let Some(reason) = self.static_block() {
            return Err(reason);
        }
        if !retained {
            return Err("body_too_large");
        }
        account_cooldown::switch_view(|view| {
            next_candidate(&self.candidates, &self.tried, view, &hit.limit_family).cloned()
        })
        .flatten()
        .ok_or("no_available_candidate")
    }

    /// Prepares the next account with its own credentials, proxy, concurrency slot and
    /// headers. Local failures leave the turn on the previous result.
    async fn prepare<D: ResponsesDownstream + ?Sized>(
        &self,
        execution: &HttpExecution<'_>,
        downstream: &mut D,
        hit: Option<&RejectionHit>,
        retained: Option<&Retained>,
        retry: &mut Retry<'_>,
    ) -> Result<Next> {
        let target = match self.choose(downstream, hit, retained.is_some()) {
            Ok(target) => target,
            Err(reason) => return Ok(Next::Stay(reason)),
        };
        let Some(retained) = retained else {
            return Ok(Next::Stay("body_too_large"));
        };
        let checkpoint = if execution.native_compaction {
            portable_request_key(retry.request).map(|key| {
                let cache = retry
                    .server
                    .portable_history_cache
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .snapshot();
                (key, cache)
            })
        } else {
            None
        };
        let ported = match port_body(
            retained,
            &target,
            &self.source,
            self.websocket,
            &retry.server.request_body_budget,
            checkpoint,
        )
        .await
        {
            Ok(ported) => ported,
            Err(reason) => return Ok(Next::Stay(reason)),
        };
        // The previous account's slot is released before queueing for the next one.
        drop(retry.permit.take());
        let mut muted = MutedAdmission {
            inner: &mut *downstream,
            wrote: false,
        };
        match retry.server.admit_official(&target.route, &mut muted).await {
            Ok(admitted) => *retry.permit = Some(admitted),
            Err(_) if muted.wrote => return Ok(Next::Written),
            Err(error) if error.is::<AdmissionEnded>() => return Ok(Next::Stay(UNAVAILABLE)),
            Err(error) => return Err(error),
        }
        let Ok(mut headers) = retry
            .server
            .prepare_upstream_request_headers(retry.request, &target.route)
            .await
        else {
            return Ok(Next::Stay(UNAVAILABLE));
        };
        let endpoint = if execution.request_kind == ResponsesRequestKind::Compact {
            &target.route.upstream_compact_url
        } else {
            &target.route.upstream_url
        };
        let Ok(url) = endpoint.clone() else {
            return Ok(Next::Stay(UNAVAILABLE));
        };
        isolate_turn_state(&target.route, &mut headers, Some(&self.source));
        align_routing_hint_model(&mut headers, &target.upstream_model);
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        ensure_cache_key(&mut headers, &target, &url, ported.cache_key_in_body);
        let Ok(client) = retry.server.upstream_client(&target.route).await else {
            return Ok(Next::Stay(UNAVAILABLE));
        };
        let lifecycle = request_lifecycle(
            &headers,
            &target,
            execution.bridge,
            execution.request_kind,
            retry.stream_requested,
            retry.subagent,
        );
        if lifecycle.is_active() {
            return Ok(Next::Stay(LIFECYCLE_PLUGIN));
        }
        Ok(Next::Send(Box::new(Prepared {
            target,
            ported,
            headers,
            client,
            url,
            lifecycle,
        })))
    }

    /// Records why the turn stays where it is and returns the first account's 429 if one was
    /// kept, otherwise the latest response.
    #[allow(clippy::too_many_arguments)]
    fn give_up<D: ResponsesDownstream + ?Sized>(
        &mut self,
        downstream: &mut D,
        reason: &'static str,
        from: &str,
        first: Option<First>,
        last: First,
        original: &RouteSelection,
        bridge: ProtocolBridge,
        subagent: bool,
    ) -> Settled {
        self.log(downstream, "skipped", "in_flight", reason, from, None);
        let Some(first) = first else {
            return last.into();
        };
        drop(last);
        account_cooldown::rebind_sse(&original.route, &original.upstream_model);
        // The log points back at the account whose 429 the client receives.
        if let Some(probe) = downstream.request_log_probe() {
            match &first {
                First::Http((ReceivedHttpResponse::Rejected { head, .. }, route)) => {
                    report_route(probe, route.as_ref().unwrap_or(original), bridge, subagent);
                    probe.mark_upstream_headers(head.status, head.request_id.as_deref());
                }
                First::Http(_) => {}
                First::WebSocket(_) => {
                    // The candidate's attempt ends first, so the 429 is not written onto it.
                    probe.finish_upstream_attempt(
                        AttemptOutcome::Failed,
                        AttemptPhase::ResponseBody,
                    );
                    report_route(probe, original, bridge, subagent);
                    probe.mark_upstream_headers(429, None);
                }
            }
        }
        first.into()
    }

    /// Moves a 429 that left the client without output to the next account until one
    /// accepts the turn or the first account's 429 has to be delivered.
    async fn run<D: ResponsesDownstream + ?Sized>(
        &mut self,
        execution: &HttpExecution<'_>,
        downstream: &mut D,
        start: Start,
        retained: Option<Retained>,
        mut retry: Retry<'_>,
    ) -> Result<Settled> {
        let bridge = execution.bridge;
        let original = execution.resolved;
        let mut first: Option<First> = None;
        let mut current: Option<RouteSelection> = None;
        let mut latest = start;
        loop {
            let rejected = match &latest {
                Start::Http(ReceivedHttpResponse::Rejected { head, .. }) => {
                    Some((head.status, head.cooldown.clone()))
                }
                Start::Http(ReceivedHttpResponse::Success(_)) => None,
                Start::WebSocket(rejection) => Some((429, Some(rejection.hit.clone()))),
            };
            let Some((status, hit)) = rejected else {
                return Ok(latest.settle(current).into());
            };
            if status != 429 && !hit.as_ref().is_some_and(|hit| hit.triggers_failover) {
                // The primary's own errors are delivered as they are.
                if first.is_none() {
                    return Ok(latest.settle(current).into());
                }
                // A switched attempt's own error never replaces the first account's 429.
                let candidate = current.as_ref().unwrap_or(original);
                if let Start::Http(ReceivedHttpResponse::Rejected { body, .. }) = &latest {
                    observe_candidate_rejection(&candidate.route, status, body);
                }
                let from = account_id(&candidate.route).to_owned();
                self.hit = None;
                return Ok(self.give_up(
                    downstream,
                    UNAVAILABLE,
                    &from,
                    first,
                    latest.settle(current),
                    original,
                    bridge,
                    retry.subagent,
                ));
            }
            self.hit = hit;
            let from = account_id(&current.as_ref().unwrap_or(original).route).to_owned();
            let next = self
                .prepare(
                    execution,
                    downstream,
                    self.hit.as_ref(),
                    retained.as_ref(),
                    &mut retry,
                )
                .await?;
            let Prepared {
                target,
                ported,
                mut headers,
                client,
                url,
                mut lifecycle,
            } = match next {
                Next::Send(prepared) => *prepared,
                Next::Stay(reason) => {
                    return Ok(self.give_up(
                        downstream,
                        reason,
                        &from,
                        first,
                        latest.settle(current),
                        original,
                        bridge,
                        retry.subagent,
                    ));
                }
                Next::Written => return Ok(Settled::Written),
            };
            let PortedBody {
                body,
                admission,
                summary,
                staged,
                checkpoint,
                ..
            } = ported;
            let to = account_id(&target.route).to_owned();
            if let Some(probe) = downstream.request_log_probe() {
                // An upstream WebSocket 429 arrives without response headers.
                if matches!(latest, Start::WebSocket(_)) {
                    probe.record_attempt_headers(429);
                }
                probe.finish_upstream_attempt(
                    AttemptOutcome::Superseded,
                    AttemptPhase::ResponseBody,
                );
                probe.record_upstream_body(summary);
            }
            self.log(
                downstream,
                "switched",
                "in_flight",
                "quota_exhausted",
                &from,
                Some(&to),
            );
            if let Some(probe) = downstream.request_log_probe() {
                report_route(probe, &target, bridge, retry.subagent);
            }
            downstream.select_route(&target.route);
            self.tried.push(to);
            self.switched = true;
            if !execution.compacting {
                account_ciphertext::reissue(&target.route);
            }
            account_cooldown::rebind_sse(&target.route, &target.upstream_model);
            self.target_provider = Some(target.provider_id.clone());
            self.target = Some(target.clone());
            self.checkpoint = checkpoint;
            if self.binding_deferred && !execution.native_compaction {
                self.binding = Some(PendingNativeCompactionBinding::prepare(
                    &retry.server.bindings,
                    &request_binding_keys(retry.request),
                    &target,
                    self.refresh_session_binding,
                ));
            }
            if first.is_none() {
                first = Some(latest.settle(current.take()));
            }
            let next = HttpExecution {
                server: retry.server,
                resolved: &target,
                bridge,
                request_kind: execution.request_kind,
                compacting: execution.compacting,
                native_compaction: execution.native_compaction,
                compaction_phase: execution.compaction_phase,
                upstream_url: &url,
                upstream_stream_requested: execution.upstream_stream_requested,
            }
            .send(
                downstream,
                &mut lifecycle,
                &client,
                &mut headers,
                EncodedHttpRequest { body, admission },
                Vec::new(),
            )
            .await?;
            let Some(next) = next else {
                return Ok(Settled::Written);
            };
            // Only a target that accepted the turn takes over this socket's history; a failed
            // candidate leaves the first account's history as it was. The first account's
            // history is kept until the target's response completes, since a stream that fails
            // after its 2xx is retried from the first account's last response.
            if let (ReceivedHttpResponse::Success(_), Some(mut staged)) = (&next, staged) {
                downstream.save_native_account_switch_history();
                let _ = downstream.prepare_native_http_fallback(
                    &target.route,
                    &headers,
                    &mut staged.body,
                );
            }
            latest = Start::Http(next);
            current = Some(target);
        }
    }
}

const UNAVAILABLE: &str = "candidate_unavailable";

struct Prepared {
    target: RouteSelection,
    ported: PortedBody,
    headers: HeaderMap,
    client: reqwest::Client,
    url: String,
    lifecycle: LifecycleRequest,
}

enum Next {
    Send(Box<Prepared>),
    Stay(&'static str),
    Written,
}

#[cfg(test)]
#[path = "account_failover_tests.rs"]
pub(super) mod tests;
