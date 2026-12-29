//! In-memory ownership of reasoning ciphertext delivered by official Responses routes.

use std::cell::RefCell;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, MutexGuard};

use super::account_failover::{account_id, failover_route, record_issued_turn_state};
use super::*;

pub(super) const ISSUED_CAPACITY: usize = 8_192;
pub(super) const SWITCHED_CAPACITY: usize = 8_192;
const MAX_ISSUERS: usize = 1_024;
const MAX_OBSERVED_BYTES: usize = 4 * 1024 * 1024;
const AMBIGUOUS: u16 = u16::MAX;
type Fingerprint = [u8; 32];

fn digest(text: &str) -> Fingerprint {
    Sha256::digest(text.as_bytes()).into()
}

struct Issued {
    issuer: u16,
    switched: bool,
    // Identifies this admission to the ordinary FIFO if the digest is evicted and reissued.
    ordinary_ticket: u64,
}

#[derive(Default)]
struct Ledger {
    enabled: bool,
    issuers: Vec<(String, bool)>,
    entries: HashMap<Fingerprint, Issued>,
    order: VecDeque<Fingerprint>,
    next_ordinary_ticket: u64,
    switched_order: VecDeque<Fingerprint>,
}

impl Ledger {
    fn issuer(&self, account: &str, siwc: bool) -> Option<u16> {
        self.issuers
            .iter()
            .position(|(id, channel)| id == account && *channel == siwc)
            .map(|index| index as u16)
    }

    fn remember(&mut self, account: &str, siwc: bool, switched: bool, digests: &[Fingerprint]) {
        if !self.enabled || digests.is_empty() {
            return;
        }
        let issuer = match self.issuer(account, siwc) {
            Some(index) => index,
            None if self.issuers.len() < MAX_ISSUERS => {
                let index = self.issuers.len() as u16;
                self.issuers.push((account.to_owned(), siwc));
                index
            }
            None => return,
        };
        for &key in digests {
            if let Some(previous) = self.entries.get_mut(&key) {
                if previous.issuer != issuer {
                    previous.issuer = AMBIGUOUS;
                }
                if previous.switched || !switched {
                    continue;
                }
                previous.switched = true;
            } else {
                self.entries.insert(
                    key,
                    Issued {
                        issuer,
                        switched,
                        ordinary_ticket: self.next_ordinary_ticket,
                    },
                );
            }
            if switched {
                self.switched_order.push_back(key);
                if self.switched_order.len() > SWITCHED_CAPACITY {
                    self.entries
                        .remove(&self.switched_order.pop_front().unwrap());
                }
            } else {
                self.order.push_back(key);
                if self.order.len() > ISSUED_CAPACITY {
                    let oldest = self.order.pop_front().unwrap();
                    let ticket = self
                        .next_ordinary_ticket
                        .wrapping_sub(ISSUED_CAPACITY as u64);
                    // Promotion leaves a stale FIFO slot. It cannot remove a switched entry
                    // or a newer ordinary registration of the same digest.
                    if self
                        .entries
                        .get(&oldest)
                        .is_some_and(|entry| !entry.switched && entry.ordinary_ticket == ticket)
                    {
                        self.entries.remove(&oldest);
                    }
                }
                self.next_ordinary_ticket = self.next_ordinary_ticket.wrapping_add(1);
            }
        }
    }

    fn should_strip(&self, key: Option<&Fingerprint>, target: Option<u16>, own_only: bool) -> bool {
        match key.and_then(|key| self.entries.get(key)) {
            Some(entry) => Some(entry.issuer) != target && (own_only || entry.switched),
            None => own_only,
        }
    }
}

static LEDGER: LazyLock<Mutex<Ledger>> = LazyLock::new(Mutex::default);
static SWITCHED: AtomicUsize = AtomicUsize::new(0);

fn ledger() -> MutexGuard<'static, Ledger> {
    LEDGER
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(super) fn set_enabled(enabled: bool) {
    let mut ledger = ledger();
    if enabled {
        ledger.enabled = true;
    } else {
        *ledger = Ledger::default();
        SWITCHED.store(0, Ordering::Release);
    }
}

pub(super) fn tracks_switched() -> bool {
    SWITCHED.load(Ordering::Acquire) != 0 && account_cooldown::is_switch_mode()
}

pub(super) fn switched(ciphertext: &str) -> bool {
    let key = digest(ciphertext);
    ledger()
        .entries
        .get(&key)
        .is_some_and(|entry| entry.switched)
}

pub(super) struct Issuer {
    account: String,
    siwc: bool,
    switched: bool,
}

impl Issuer {
    pub(super) fn of(route: &RouteTarget, compacting: bool, switched: bool) -> Option<Self> {
        (account_cooldown::is_observing() && !compacting && failover_route(route)).then(|| Self {
            account: account_id(route).to_owned(),
            siwc: route.uses_siwc(),
            switched: switched && account_cooldown::is_switch_mode(),
        })
    }

    fn record(&self, texts: impl Iterator<Item = impl AsRef<str>>) {
        let mut keys = Vec::new();
        let mut bytes = 0;
        for text in texts {
            let text = text.as_ref();
            bytes += text.len();
            if bytes > MAX_OBSERVED_BYTES {
                return;
            }
            keys.push(digest(text));
        }
        if !keys.is_empty() {
            let switched = self.switched && account_cooldown::is_switch_mode();
            let mut ledger = ledger();
            ledger.remember(&self.account, self.siwc, switched, &keys);
            SWITCHED.store(ledger.switched_order.len(), Ordering::Release);
        }
    }
}

tokio::task_local! { static ISSUER: RefCell<Option<Issuer>>; }

pub(super) fn issuing<F: Future>(
    issuer: Option<Issuer>,
    future: F,
) -> impl Future<Output = F::Output> {
    ISSUER.scope(RefCell::new(issuer), future)
}

pub(super) fn reissue(route: &RouteTarget) {
    let _ = ISSUER.try_with(|current| *current.borrow_mut() = Issuer::of(route, false, true));
}

fn with_issuer(f: impl FnOnce(&Issuer)) {
    let _ = ISSUER.try_with(|current| {
        if let Some(issuer) = current.borrow().as_ref() {
            f(issuer);
        }
    });
}

fn ciphertext(item: &Value) -> Option<&str> {
    (item["type"] == "reasoning")
        .then(|| item["encrypted_content"].as_str())
        .flatten()
        .filter(|s| !s.is_empty())
}

pub(super) fn observe_response(response: &Value) {
    with_issuer(|issuer| {
        if let Some(output) = response["output"].as_array() {
            issuer.record(output.iter().filter_map(ciphertext));
        }
    });
}

pub(super) fn observe_event(event: &Value) {
    match event["type"].as_str() {
        Some("response.output_item.added" | "response.output_item.done") => {
            with_issuer(|issuer| issuer.record(ciphertext(&event["item"]).into_iter()));
        }
        Some("response.completed" | "response.incomplete") => observe_response(&event["response"]),
        Some("response.metadata") => with_issuer(|issuer| {
            if let Some(headers) = event["headers"].as_object() {
                record_issued_turn_state(&issuer.account, headers);
            }
        }),
        _ => {}
    }
}

#[derive(serde::Deserialize)]
struct ItemFrame<'a> {
    #[serde(borrow)]
    item: &'a RawValue,
}

#[derive(serde::Deserialize)]
struct TerminalFrame<'a> {
    #[serde(borrow)]
    response: FrameResponse<'a>,
}

#[derive(serde::Deserialize)]
struct FrameResponse<'a> {
    #[serde(borrow)]
    output: Vec<&'a RawValue>,
}

fn frame_ciphertext(item: &RawValue) -> Option<Cow<'_, str>> {
    #[derive(serde::Deserialize)]
    struct OutputItem<'a> {
        #[serde(rename = "type", borrow)]
        kind: Cow<'a, str>,
        #[serde(default, borrow)]
        encrypted_content: Cow<'a, str>,
    }
    let item: OutputItem<'_> = serde_json::from_str(item.get()).ok()?;
    (item.kind == "reasoning" && !item.encrypted_content.is_empty())
        .then_some(item.encrypted_content)
}

pub(super) fn observe_frame(kind: &str, data: &str) {
    match kind {
        "response.metadata" => with_issuer(|issuer| {
            #[derive(serde::Deserialize)]
            struct Metadata {
                headers: serde_json::Map<String, Value>,
            }
            if let Ok(meta) = serde_json::from_str::<Metadata>(data) {
                record_issued_turn_state(&issuer.account, &meta.headers);
            }
        }),
        "response.output_item.added"
        | "response.output_item.done"
        | "response.completed"
        | "response.incomplete" => with_issuer(|issuer| {
            if memchr::memmem::find(data.as_bytes(), b"\"encrypted_content\"").is_none() {
                return;
            }
            if matches!(kind, "response.completed" | "response.incomplete") {
                if let Ok(frame) = serde_json::from_str::<TerminalFrame<'_>>(data) {
                    issuer.record(
                        frame
                            .response
                            .output
                            .into_iter()
                            .filter_map(frame_ciphertext),
                    );
                }
            } else if let Ok(frame) = serde_json::from_str::<ItemFrame<'_>>(data) {
                issuer.record(frame_ciphertext(frame.item).into_iter());
            }
        }),
        _ => {}
    }
}

/// During a switch or its first return, only the destination can replay its own ciphertext.
/// Ordinary official requests strip switched ciphertext unless the target is its known issuer.
pub(super) fn filter(body: &mut Value, route: &RouteTarget, own_only: bool) -> bool {
    if !route.official_account || (!own_only && !tracks_switched()) {
        return false;
    }
    let texts = input_items(body)
        .iter()
        .filter(|item| item["type"] == "reasoning")
        .map(|item| item["encrypted_content"].as_str().filter(|s| !s.is_empty()));
    let bytes = texts.clone().flatten().map(str::len).sum::<usize>();
    let hash = || texts.map(|text| text.map(digest)).collect::<Vec<_>>();
    let keys = if bytes >= REQUEST_JSON_OFFLOAD_BYTES && is_multi_thread_runtime() {
        tokio::task::block_in_place(hash)
    } else {
        hash()
    };
    if keys.is_empty() {
        return false;
    }
    let decisions: Vec<bool> = {
        let ledger = ledger();
        let target = if failover_route(route) {
            ledger.issuer(account_id(route), route.uses_siwc())
        } else {
            None
        };
        keys.iter()
            .map(|key| ledger.should_strip(key.as_ref(), target, own_only))
            .collect()
    };
    let mut decisions = keys.iter().zip(decisions);
    let (mut kept, mut stripped) = (0, 0);
    let mut changed = false;
    let mut retain = |item: &mut Value| {
        if item["type"] != "reasoning" {
            return true;
        }
        let (key, strip) = decisions.next().expect("one decision per reasoning item");
        if !strip {
            kept += usize::from(key.is_some());
            return true;
        }
        stripped += usize::from(key.is_some());
        match port_reasoning_item(item) {
            HistoryItemRewrite::Keep => true,
            action => {
                changed = true;
                matches!(action, HistoryItemRewrite::Changed)
            }
        }
    };
    match &mut body["input"] {
        Value::Array(items) => items.retain_mut(retain),
        item @ Value::Object(_) => {
            if !retain(item) {
                *item = Value::Array(Vec::new());
            }
        }
        _ => {}
    }
    if stripped > 0 || (own_only && kept > 0) {
        #[cfg(not(test))]
        let _ = codey_runtime_core::diagnostic_log::append_diagnostic_log(
            "router.account_failover",
            json!({"action":"ciphertext", "request_id":current_router_request_id(),
                "target_account_id":account_id(route), "scope":if own_only { "own" } else { "switched" },
                "kept":kept, "stripped":stripped}),
        );
    }
    changed
}

#[cfg(test)]
#[path = "account_ciphertext_tests.rs"]
pub(super) mod tests;
