//! Official account cooldown observations and in-memory turn-state ownership.

use std::cell::RefCell;
use std::cmp::Reverse;
use std::collections::{BTreeSet, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use reqwest::header::{HeaderMap, HeaderValue};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use super::account_failover::{self, TurnStateOwners};
use super::{RouteTarget, current_router_request_id};
use crate::model_id;
use crate::official_accounts::unix_timestamp;

#[path = "account_cooldown_storage.rs"]
mod storage;
pub(crate) use storage::initialize;

const CAPACITY: usize = 256;
const HISTORY_CAPACITY: usize = 32;
const MAX_MODELS: usize = 8;
const MAX_DELAY: u64 = 31 * 24 * 60 * 60;
const HEADERS: [&str; 9] = [
    "x-codex-active-limit",
    "x-codex-rate-limit-reached-type",
    "x-codex-primary-used-percent",
    "x-codex-primary-window-minutes",
    "x-codex-primary-reset-at",
    "x-codex-secondary-used-percent",
    "x-codex-secondary-window-minutes",
    "x-codex-secondary-reset-at",
    "retry-after",
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FailoverMode {
    #[default]
    Off,
    Observe,
    Switch,
}

impl FailoverMode {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "off" => Some(Self::Off),
            "observe" => Some(Self::Observe),
            "switch" => Some(Self::Switch),
            _ => None,
        }
    }
}

// An unfamiliar mode must never prevent reading the default account in the same file.
impl<'de> Deserialize<'de> for FailoverMode {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Value::deserialize(deserializer)?
            .as_str()
            .and_then(Self::parse)
            .unwrap_or_default())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Channel {
    Codex,
    Siwc,
}

impl Channel {
    fn for_route(route: &RouteTarget) -> Self {
        if route.uses_siwc() {
            Self::Siwc
        } else {
            Self::Codex
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    QuotaExhausted,
    AccountUnavailable,
    RateLimited,
}

/// How one 429 was classified; the router switches accounts only on this result.
#[derive(Clone, Debug)]
pub(super) struct RejectionHit {
    pub(super) limit_family: String,
    pub(super) kind: Kind,
    pub(super) until: u64,
    pub(super) triggers_failover: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Key {
    account_id: String,
    channel: Channel,
    limit_family: String,
}

// Deserialization resolves a known name to a static constant, never a borrow of file data.
type CooldownSource = &'static str;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cause {
    kind: Kind,
    until: u64,
    #[serde(deserialize_with = "storage::source")]
    source: CooldownSource,
    upstream_type: Option<String>,
    upstream_code: Option<String>,
    reached_type: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cooldown {
    #[serde(flatten)]
    key: Key,
    #[serde(flatten)]
    cause: Cause,
    set_at: u64,
    #[serde(skip)]
    last_seen_at: u64,
    /// Deadline of the latest exhausted own period quota under this key. A longer record that
    /// never switches accounts may replace the visible cause, but not this deadline.
    #[serde(skip)]
    switch_until: Option<u64>,
    // Remember which exhausted windows a partial refresh must not silently clear.
    #[serde(skip)]
    usage_resets: [Option<u64>; 2],
    models: BTreeSet<String>,
    request_id: Option<String>,
    hits: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Cleared {
    #[serde(flatten)]
    key: Key,
    kind: Kind,
    planned_until: u64,
    cleared_at: u64,
    cleared_by: &'static str,
}

#[derive(Clone, Copy, Default)]
struct Window {
    used_percent: f64,
    resets_at: Option<u64>,
}

type Windows = [Option<Window>; 2];

fn valid_until(now: u64, until: u64) -> bool {
    until > now && until <= now.saturating_add(MAX_DELAY)
}

fn full_window_reset(windows: &Windows, now: u64) -> Option<u64> {
    windows
        .iter()
        .flatten()
        .filter(|window| window.used_percent.is_finite() && window.used_percent >= 100.0)
        .filter_map(|window| window.resets_at)
        .filter(|until| valid_until(now, *until))
        .max()
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn limit_family(headers: &HeaderMap) -> String {
    let family = header(headers, "x-codex-active-limit")
        .unwrap_or_default()
        .trim();
    if family.is_empty() || family.eq_ignore_ascii_case("codex") {
        "default".to_owned()
    } else {
        family.to_ascii_lowercase().replace('-', "_")
    }
}

fn header_windows(headers: &HeaderMap) -> Windows {
    [
        ("x-codex-primary-used-percent", "x-codex-primary-reset-at"),
        (
            "x-codex-secondary-used-percent",
            "x-codex-secondary-reset-at",
        ),
    ]
    .map(|(used, reset)| {
        Some(Window {
            used_percent: header(headers, used)?.trim().parse().ok()?,
            resets_at: header(headers, reset).and_then(|v| v.trim().parse().ok()),
        })
    })
}

fn retry_after(headers: &HeaderMap, now: u64) -> Option<u64> {
    let raw = header(headers, "retry-after")?.trim();
    let until = match raw.parse::<u64>() {
        Ok(seconds) => now.checked_add(seconds)?,
        Err(_) => crate::chrono::DateTime::parse_from_rfc2822(raw)
            .ok()?
            .timestamp()
            .try_into()
            .ok()?,
    };
    valid_until(now, until).then_some(until)
}

fn is_siwc_usage_limit(channel: Channel, error: &Value) -> bool {
    channel == Channel::Siwc && super::is_subscription_sharing_usage_limit_error(error)
}

#[cfg(test)]
fn classify(
    error: &Value,
    headers: &HeaderMap,
    family: &str,
    snapshot: Option<&Windows>,
    now: u64,
) -> Cause {
    classify_for_channel(Channel::Codex, error, headers, family, snapshot, now)
}

// Called only for a confirmed 429 or a SIWC Subscription Sharing usage-limit failure.
// All inputs, including time and the last quota snapshot, are explicit.
fn classify_for_channel(
    channel: Channel,
    error: &Value,
    headers: &HeaderMap,
    family: &str,
    snapshot: Option<&Windows>,
    now: u64,
) -> Cause {
    let ty = error["type"].as_str();
    let code = error["code"].as_str();
    let (kind, until, source) = if ty == Some("usage_limit_reached")
        || is_siwc_usage_limit(channel, error)
    {
        let (until, source) = error["resets_at"]
            .as_u64()
            .filter(|t| valid_until(now, *t))
            .map(|t| (t, "resets_at"))
            .or_else(|| {
                error["resets_in_seconds"]
                    .as_u64()
                    .and_then(|s| now.checked_add(s))
                    .filter(|t| valid_until(now, *t))
                    .map(|t| (t, "resets_in_seconds"))
            })
            .or_else(|| {
                if family != "default" {
                    return None;
                }
                full_window_reset(&header_windows(headers), now).map(|t| (t, "rate_limit_headers"))
            })
            .or_else(|| retry_after(headers, now).map(|t| (t, "retry_after")))
            .or_else(|| {
                snapshot
                    .filter(|_| family == "default")
                    .and_then(|s| full_window_reset(s, now))
                    .map(|t| (t, "usage_snapshot"))
            })
            .unwrap_or((now.saturating_add(300), "default"));
        (Kind::QuotaExhausted, until, source)
    } else if matches!(ty, Some("usage_not_included" | "insufficient_quota"))
        || matches!(
            code,
            Some(
                "insufficient_quota"
                    | "credit_balance_exhausted"
                    | "organization_usage_limit_exceeded"
            )
        )
    {
        (
            Kind::AccountUnavailable,
            now.saturating_add(1800),
            "default",
        )
    } else {
        let (until, source) = retry_after(headers, now)
            .map(|t| (t, "retry_after"))
            .unwrap_or((now.saturating_add(60), "default"));
        (Kind::RateLimited, until, source)
    };
    let bounded = |s: &str| s.chars().take(128).collect();
    Cause {
        kind,
        until,
        source,
        upstream_type: ty.map(bounded),
        upstream_code: code.map(bounded),
        reached_type: header(headers, "x-codex-rate-limit-reached-type").map(bounded),
    }
}

#[derive(Default)]
struct CooldownTable {
    path: Option<std::path::PathBuf>,
    dirty: bool,
    flush_scheduled: bool,
    mode: FailoverMode,
    disabled_accounts: BTreeSet<String>,
    entries: Vec<Cooldown>,
    snapshots: VecDeque<(String, u64, Windows)>,
    cleared: VecDeque<Cleared>,
    turn_states: TurnStateOwners,
}

impl CooldownTable {
    fn set_mode(&mut self, mode: FailoverMode) {
        if mode == FailoverMode::Off {
            self.dirty |= !self.entries.is_empty();
            self.entries.clear();
            self.snapshots.clear();
            self.cleared.clear();
            self.turn_states = TurnStateOwners::default();
        }
        self.mode = mode;
        super::account_ciphertext::set_enabled(mode != FailoverMode::Off);
    }

    fn record(
        &mut self,
        key: Key,
        cause: Cause,
        model: &str,
        request_id: Option<String>,
        now: u64,
    ) {
        self.dirty = true;
        let switch_until = account_failover::triggers_failover(
            cause.kind,
            cause.until,
            cause.reached_type.as_deref(),
            now,
        )
        .then_some(cause.until);
        let entry = if let Some(entry) = self.entries.iter_mut().find(|e| e.key == key) {
            entry.last_seen_at = now;
            // A real rejection with its own reset supersedes a single predicted window.
            let confirmed = entry.hits == 0
                && switch_until.is_some()
                && cause.source != "default"
                && entry.usage_resets.iter().flatten().count() <= 1;
            if confirmed {
                entry.switch_until = None;
                entry.usage_resets = [None; 2];
            }
            if confirmed || cause.until > entry.cause.until {
                entry.cause = cause;
                entry.request_id = request_id;
            }
            entry
        } else {
            self.entries.push(Cooldown {
                key,
                cause,
                request_id,
                set_at: now,
                last_seen_at: now,
                switch_until: None,
                usage_resets: [None; 2],
                models: BTreeSet::new(),
                hits: 0,
            });
            self.entries.last_mut().unwrap()
        };
        entry.switch_until = entry.switch_until.max(switch_until);
        entry.hits = entry.hits.saturating_add(1);
        if entry.models.len() < MAX_MODELS {
            entry.models.insert(model.to_owned());
        }
        self.limit_entries();
    }

    fn limit_entries(&mut self) {
        if self.entries.len() > CAPACITY {
            let earliest = self
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, e)| e.cause.until)
                .unwrap()
                .0;
            self.entries.swap_remove(earliest);
        }
    }

    fn clear_matching(
        &mut self,
        now: u64,
        by: &'static str,
        mut matches: impl FnMut(&Cooldown) -> bool,
    ) {
        for entry in self.entries.extract_if(.., |e| matches(e)) {
            self.dirty = true;
            if self.cleared.len() == HISTORY_CAPACITY {
                self.cleared.pop_back();
            }
            self.cleared.push_front(Cleared {
                key: entry.key,
                kind: entry.cause.kind,
                planned_until: entry.cause.until,
                cleared_at: now,
                cleared_by: by,
            });
        }
    }

    fn success(&mut self, account_id: &str, channel: Channel, model: &str, now: u64) {
        self.clear_matching(now, "success", |e| {
            e.key.account_id == account_id && e.key.channel == channel && e.models.contains(model)
        });
    }

    #[cfg(test)]
    fn reconcile(&mut self, account_id: &str, fetched_at: u64, windows: Windows, now: u64) {
        self.reconcile_channel(account_id, Channel::Codex, fetched_at, windows, now)
    }

    fn reconcile_channel(
        &mut self,
        account_id: &str,
        channel: Channel,
        fetched_at: u64,
        windows: Windows,
        now: u64,
    ) {
        if let Some(pos) = self
            .snapshots
            .iter()
            .position(|(id, _, _)| id == account_id)
        {
            if self.snapshots[pos].1 > fetched_at {
                return;
            }
            self.snapshots.remove(pos);
        }
        self.snapshots
            .push_back((account_id.to_owned(), fetched_at, windows));
        if self.snapshots.len() > CAPACITY {
            self.snapshots.pop_front();
        }
        if windows.iter().all(Option::is_none) {
            return;
        }
        let key = Key {
            account_id: account_id.to_owned(),
            channel,
            limit_family: "default".into(),
        };
        if self
            .cleared
            .iter()
            .any(|c| c.key == key && fetched_at <= c.cleared_at && c.cleared_by != "expired")
        {
            return;
        }
        let existing = self.entries.iter_mut().find(|e| e.key == key);
        if existing
            .as_ref()
            .is_some_and(|e| fetched_at <= e.last_seen_at)
        {
            return;
        }

        let mut resets = existing.as_ref().map_or([None; 2], |e| e.usage_resets);
        for (reset, window) in resets.iter_mut().zip(windows) {
            *reset = reset.filter(|t| valid_until(now, *t));
            if let Some(w) = window {
                if w.used_percent < 100.0 {
                    *reset = None;
                } else if let Some(until) = w.resets_at.filter(|t| valid_until(now, *t)) {
                    *reset = Some(until);
                }
            }
        }
        if let Some(until) = resets.iter().flatten().copied().max() {
            let cause = Cause {
                kind: Kind::QuotaExhausted,
                until,
                source: "usage_snapshot",
                upstream_type: None,
                upstream_code: None,
                reached_type: None,
            };
            if let Some(entry) = existing {
                // Do not turn refreshes into fake upstream errors or shorten unrelated limits.
                let only_usage = entry.hits == 0;
                let switch = if only_usage {
                    Some(until)
                } else {
                    entry.switch_until.max(Some(until))
                };
                if entry.usage_resets == resets && entry.switch_until == switch {
                    return;
                }
                entry.usage_resets = resets;
                entry.switch_until = switch;
                entry.last_seen_at = fetched_at;
                if only_usage || until > entry.cause.until {
                    entry.cause = cause;
                    entry.request_id = None;
                }
            } else {
                self.entries.push(Cooldown {
                    key,
                    cause,
                    set_at: fetched_at,
                    last_seen_at: fetched_at,
                    usage_resets: resets,
                    switch_until: Some(until),
                    models: BTreeSet::new(),
                    request_id: None,
                    hits: 0,
                });
                self.limit_entries();
            }
            self.dirty = true;
        } else if windows.iter().flatten().all(|w| w.used_percent < 100.0)
            && let Some(entry) = existing
        {
            // A Codex usage refresh never clears a separate SIWC rejection.
            if channel == Channel::Siwc && entry.hits != 0 {
                return;
            }
            if entry.cause.kind == Kind::QuotaExhausted {
                self.clear_matching(now, "usage", |e| e.key == key);
            } else if entry.switch_until.take().is_some() {
                entry.usage_resets = [None; 2];
                self.dirty = true;
            }
        }
    }

    fn payload(&self, now: u64) -> Value {
        let mut cooldowns: Vec<_> = self.entries.iter().collect();
        cooldowns.sort_by_key(|e| (&e.key.account_id, e.cause.until));
        let mut cleared: Vec<_> = self.cleared.iter().collect();
        cleared.sort_by_key(|e| Reverse(e.cleared_at));
        json!({"status":"ok", "mode":self.mode, "now":now, "cooldowns":cooldowns,
            "recentlyCleared":cleared, "disabledAccountIds":self.disabled_accounts})
    }
}

static TABLE: LazyLock<Mutex<CooldownTable>> = LazyLock::new(Mutex::default);
// One read suffices for both disabled observations and successful requests with nothing to clear.
const OFF: u8 = 0;
const OBSERVING: u8 = 1;
const SWITCHING: u8 = 2;
const HAS_ENTRIES: u8 = 4;
static ACTIVITY: AtomicU8 = AtomicU8::new(OFF);

fn lock_table() -> MutexGuard<'static, CooldownTable> {
    TABLE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(super) fn is_observing() -> bool {
    ACTIVITY.load(Ordering::Acquire) & OBSERVING != 0
}

pub(super) fn is_switch_mode() -> bool {
    ACTIVITY.load(Ordering::Acquire) & SWITCHING != 0
}

pub(super) fn with_turn_states(minimum: FailoverMode, update: impl FnOnce(&mut TurnStateOwners)) {
    let mut table = lock_table();
    if table.mode == minimum || table.mode == FailoverMode::Switch {
        update(&mut table.turn_states);
    }
}

fn with_table<R>(f: impl FnOnce(&mut CooldownTable, u64) -> R) -> R {
    let mut table = lock_table();
    let now = unix_timestamp();
    table.clear_matching(now, "expired", |e| e.cause.until <= now);
    let result = f(&mut table, now);
    let mut activity = match table.mode {
        FailoverMode::Off => OFF,
        FailoverMode::Observe => OBSERVING,
        FailoverMode::Switch => OBSERVING | SWITCHING,
    };
    if activity != OFF && !table.entries.is_empty() {
        activity |= HAS_ENTRIES;
    }
    ACTIVITY.store(activity, Ordering::Release);
    let schedule = table.dirty && table.path.is_some() && !table.flush_scheduled;
    if schedule {
        table.flush_scheduled = true;
    }
    drop(table);
    if schedule {
        storage::schedule_flush();
    }
    result
}

#[cfg(test)]
pub(super) fn set_mode(mode: FailoverMode) {
    with_table(|table, _| table.set_mode(mode));
}

pub(crate) fn set_settings(mode: FailoverMode, disabled_accounts: BTreeSet<String>) {
    with_table(|table, _| {
        table.set_mode(mode);
        table.disabled_accounts = disabled_accounts;
    });
}

pub(crate) fn query() -> Value {
    with_table(|table, now| table.payload(now))
}

pub(crate) fn clear_account(account_id: &str) -> Value {
    with_table(|table, now| {
        table.clear_matching(now, "manual", |e| e.key.account_id == account_id);
        table.payload(now)
    })
}

pub(crate) fn forget_account(account_id: &str) {
    with_table(|table, _| {
        let count = table.entries.len();
        table.entries.retain(|e| e.key.account_id != account_id);
        table.dirty |= count != table.entries.len();
        table.snapshots.retain(|(id, _, _)| id != account_id);
        table.cleared.retain(|e| e.key.account_id != account_id);
    });
}

/// Read-only view for account selection, available only in `switch` mode.
/// Expired records were removed when the table was locked.
pub(super) struct SwitchView<'a> {
    table: &'a CooldownTable,
    now: u64,
}

impl SwitchView<'_> {
    pub(super) fn excluded(&self, account_id: &str) -> bool {
        self.table.disabled_accounts.contains(account_id)
    }

    fn quota_exhausted(&self, route: &RouteTarget, matches: impl Fn(&Cooldown) -> bool) -> bool {
        let Some(auth) = &route.official_auth else {
            return false;
        };
        let channel = Channel::for_route(route);
        self.table.entries.iter().any(|entry| {
            entry.key.account_id == auth.account_id
                && entry.key.channel == channel
                && entry.switch_until.is_some_and(|until| until > self.now)
                && matches(entry)
        })
    }

    /// Before sending, the limit family is unknown: only the default family, a record
    /// already hit by this model, or a non-default family already linked to this model by
    /// another active entry on the same channel counts.
    pub(super) fn blocks_model(&self, route: &RouteTarget, model: &str) -> bool {
        let channel = Channel::for_route(route);
        self.quota_exhausted(route, |entry| {
            entry.key.limit_family == "default"
                || entry.models.iter().any(|seen| model_id::equal(seen, model))
                || self.table.entries.iter().any(|known| {
                    known.key.channel == channel
                        && known.key.limit_family == entry.key.limit_family
                        && known.models.iter().any(|seen| model_id::equal(seen, model))
                })
        })
    }

    /// After a 429, only a record in the same limit family excludes a candidate.
    pub(super) fn blocks_family(&self, route: &RouteTarget, family: &str) -> bool {
        self.quota_exhausted(route, |entry| entry.key.limit_family == family)
    }
}

pub(super) fn switch_view<R>(read: impl FnOnce(&SwitchView<'_>) -> R) -> Option<R> {
    if !is_switch_mode() {
        return None;
    }
    with_table(|table, now| {
        (table.mode == FailoverMode::Switch).then(|| read(&SwitchView { table, now }))
    })
}

pub(super) fn capture_http_headers(
    route: &RouteTarget,
    status: reqwest::StatusCode,
    headers: &HeaderMap,
) -> Option<HeaderMap> {
    let capture_status = status == reqwest::StatusCode::TOO_MANY_REQUESTS
        || (route.uses_siwc() && status.is_client_error());
    if !capture_status || !is_observing() || route.official_auth.is_none() {
        return None;
    }
    let mut selected = HeaderMap::new();
    for name in HEADERS {
        if let Some(value) = headers.get(name) {
            selected.insert(name, value.clone());
        }
    }
    Some(selected)
}

fn observe_rejection(
    account_id: &str,
    channel: Channel,
    model: &str,
    headers: &HeaderMap,
    error: &Value,
) -> Option<RejectionHit> {
    with_table(|table, now| {
        // A command may have disabled observations while the response was being parsed.
        if table.mode == FailoverMode::Off {
            return None;
        }
        let family = limit_family(headers);
        let snapshot = table
            .snapshots
            .iter()
            .find(|(id, _, _)| id == account_id)
            .map(|(_, _, windows)| windows);
        let cause = classify_for_channel(channel, error, headers, &family, snapshot, now);
        let hit = RejectionHit {
            limit_family: family.clone(),
            kind: cause.kind,
            until: cause.until,
            triggers_failover: account_failover::triggers_failover(
                cause.kind,
                cause.until,
                cause.reached_type.as_deref(),
                now,
            ),
        };
        let key = Key {
            account_id: account_id.to_owned(),
            channel,
            limit_family: family,
        };
        table.record(key, cause, model, current_router_request_id(), now);
        Some(hit)
    })
}

pub(super) fn observe_http_rejection(
    route: &RouteTarget,
    upstream_model: &str,
    status: u16,
    headers: Option<&HeaderMap>,
    body: &[u8],
) -> Option<RejectionHit> {
    let (Some(auth), Some(headers)) = (&route.official_auth, headers) else {
        return None;
    };
    if !is_observing() {
        return None;
    }
    let channel = Channel::for_route(route);
    let body = serde_json::from_slice::<Value>(body).unwrap_or(Value::Null);
    let error = body
        .get("error")
        .filter(|value| value.is_object())
        .or_else(|| body.pointer("/response/error"))
        .unwrap_or(&body["error"]);
    if status != 429 && !((400..500).contains(&status) && is_siwc_usage_limit(channel, error)) {
        return None;
    }
    observe_rejection(&auth.account_id, channel, upstream_model, headers, error)
}

fn extract_event_headers(event: &Value, error: &Value) -> HeaderMap {
    let mut headers = HeaderMap::new();
    // A wrapper header wins over a header of the same name nested in the error.
    for object in [&error["headers"], &event["headers"]]
        .into_iter()
        .filter_map(Value::as_object)
    {
        for (name, raw) in object {
            let Some(&name) = HEADERS.iter().find(|h| h.eq_ignore_ascii_case(name)) else {
                continue;
            };
            let parsed = match raw {
                Value::String(s) => HeaderValue::from_str(s),
                Value::Number(n) => HeaderValue::from_str(&n.to_string()),
                _ => continue,
            };
            if let Ok(value) = parsed {
                headers.insert(name, value);
            }
        }
    }
    headers
}

fn websocket_error_for_channel(channel: Channel, event: &Value) -> Option<(&Value, HeaderMap)> {
    let kind = event["type"].as_str();
    let status = event
        .get("status")
        .or_else(|| event.get("status_code"))
        .and_then(Value::as_u64);
    if kind == Some("error") && status == Some(429) {
        let error = &event["error"];
        return Some((error, extract_event_headers(event, error)));
    }
    if channel != Channel::Siwc {
        return None;
    }
    let error = match kind {
        Some("error") => &event["error"],
        Some("response.failed") => &event["response"]["error"],
        _ => return None,
    };
    let status_allowed = status.is_none() || status.is_some_and(|code| (400..500).contains(&code));
    if status_allowed && is_siwc_usage_limit(channel, error) {
        return Some((error, extract_event_headers(event, error)));
    }
    None
}

#[cfg(test)]
fn websocket_error(event: &Value) -> Option<(&Value, HeaderMap)> {
    websocket_error_for_channel(Channel::Codex, event)
}

pub(super) fn observe_ws_failure(
    route: &RouteTarget,
    upstream_model: &str,
    event: &Value,
) -> Option<RejectionHit> {
    if !is_observing() {
        return None;
    }
    let auth = route.official_auth.as_ref()?;
    let channel = Channel::for_route(route);
    let (error, headers) = websocket_error_for_channel(channel, event)?;
    observe_rejection(&auth.account_id, channel, upstream_model, &headers, error)
}

#[derive(Clone)]
struct SseContext {
    route: Arc<RouteTarget>,
    upstream_model: String,
    success_observed: bool,
}

tokio::task_local! {
    static SSE_CONTEXT: RefCell<Option<SseContext>>;
}

pub(super) fn scoping_sse<F: Future>(
    route: Arc<RouteTarget>,
    upstream_model: String,
    future: F,
) -> impl Future<Output = F::Output> {
    SSE_CONTEXT.scope(
        RefCell::new(Some(SseContext {
            route,
            upstream_model,
            success_observed: false,
        })),
        future,
    )
}

pub(super) fn rebind_sse(route: &Arc<RouteTarget>, upstream_model: &str) {
    let _ = SSE_CONTEXT.try_with(|current| {
        *current.borrow_mut() = Some(SseContext {
            route: Arc::clone(route),
            upstream_model: upstream_model.to_owned(),
            success_observed: false,
        });
    });
}

pub(super) fn current_sse_route() -> Option<Arc<RouteTarget>> {
    SSE_CONTEXT
        .try_with(|current| current.borrow().as_ref().map(|ctx| Arc::clone(&ctx.route)))
        .ok()
        .flatten()
}

pub(super) fn observe_current_sse_failure(event: &Value) -> Option<RejectionHit> {
    if !is_observing() {
        return None;
    }
    let (route, upstream_model) = SSE_CONTEXT
        .try_with(|current| {
            current
                .borrow()
                .as_ref()
                .map(|ctx| (Arc::clone(&ctx.route), ctx.upstream_model.clone()))
        })
        .ok()
        .flatten()?;
    if !route.uses_siwc() {
        return None;
    }
    let auth = route.official_auth.as_ref()?;
    let error = match event["type"].as_str() {
        Some("error") => &event["error"],
        Some("response.failed") => &event["response"]["error"],
        _ => return None,
    };
    if !is_siwc_usage_limit(Channel::Siwc, error) && error["type"] != "usage_limit_reached" {
        return None;
    }
    let headers = extract_event_headers(event, error);
    observe_rejection(
        &auth.account_id,
        Channel::Siwc,
        &upstream_model,
        &headers,
        error,
    )
}

pub(super) fn observe_current_sse_success() {
    if ACTIVITY.load(Ordering::Acquire) & HAS_ENTRIES == 0 {
        return;
    }
    let target = SSE_CONTEXT
        .try_with(|current| {
            let mut guard = current.borrow_mut();
            let ctx = guard.as_mut()?;
            if ctx.success_observed || !ctx.route.uses_siwc() {
                return None;
            }
            ctx.success_observed = true;
            Some((Arc::clone(&ctx.route), ctx.upstream_model.clone()))
        })
        .ok()
        .flatten();
    if let Some((route, upstream_model)) = target {
        observe_success(&route, &upstream_model);
    }
}

pub(super) fn observe_success(route: &RouteTarget, upstream_model: &str) {
    if ACTIVITY.load(Ordering::Acquire) & HAS_ENTRIES == 0 {
        return;
    }
    if let Some(auth) = &route.official_auth {
        with_table(|table, now| {
            table.success(
                &auth.account_id,
                Channel::for_route(route),
                upstream_model,
                now,
            )
        });
    }
}

#[cfg(test)]
pub(crate) fn reconcile_usage(account_id: &str, snapshot: &Value) {
    reconcile_account_usage(account_id, false, snapshot);
}

pub(crate) fn reconcile_account_usage(account_id: &str, siwc: bool, snapshot: &Value) {
    if !is_observing() || snapshot["status"] != "ok" || snapshot["stale"] == true {
        return;
    }
    let Some(fetched_at) = snapshot["fetchedAt"].as_u64() else {
        return;
    };
    let now = unix_timestamp();
    if account_id.trim().is_empty()
        || fetched_at == 0
        || fetched_at > now.saturating_add(1)
        || now.saturating_sub(fetched_at) > 120
    {
        return;
    }
    let windows = ["primary", "secondary"].map(|key| {
        let window = snapshot.get(key)?;
        let used_percent = window["usedPercent"].as_f64()?;
        if !(0.0..=100.0).contains(&used_percent) {
            return None;
        }
        Some(Window {
            used_percent,
            resets_at: window["resetsAt"].as_u64(),
        })
    });
    with_table(|table, now| {
        if table.mode != FailoverMode::Off {
            let channel = if siwc { Channel::Siwc } else { Channel::Codex };
            table.reconcile_channel(account_id, channel, fetched_at, windows, now);
        }
    });
}

#[cfg(test)]
pub(super) static MODE_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
pub(super) fn simulate_restart() {
    storage::flush();
    with_table(|table, _| *table = CooldownTable::default());
}

#[cfg(test)]
#[path = "account_cooldown_tests.rs"]
mod tests;
