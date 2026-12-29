//! 仅下载固定的公开价格目录，不携带账号、模型选择或本地用量。
use crate::{fs_util, http_response::read_bounded_body};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::{collections::BTreeMap, path::Path, time::Duration};
use tokio::sync::Mutex;

const SOURCE: &str = "https://models.dev/api.json";
const CACHE_FILE: &str = "codey-model-pricing.json";
const FRESH_MS: u64 = 6 * 60 * 60_000;
const RETRY_MS: u64 = 5 * 60_000;
const MAX_MODELS: usize = 512;
static SYNC: Mutex<u64> = Mutex::const_new(0);

// 数组顺序与窗口估算一致：输入、缓存读取、缓存写入、输出，每百万 token 美元价。
type Rates = (f64, Option<f64>, Option<f64>, f64);

#[derive(Serialize, Deserialize)]
struct Price {
    short: Rates,
    #[serde(skip_serializing_if = "Option::is_none")]
    long: Option<Rates>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    synced_at: u64,
    models: BTreeMap<String, Price>,
}

fn valid_key(key: &str) -> bool {
    key.len() <= 96
        && (key.starts_with("gpt-")
            || key.starts_with("o1")
            || key.starts_with("o3")
            || key.starts_with("o4"))
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-._".contains(&b))
}

fn valid((input, read, write, output): Rates) -> bool {
    [Some(input), read, write, Some(output)]
        .into_iter()
        .flatten()
        .all(|v| v.is_finite() && v > 0. && v <= 10_000.)
}

fn rates(cost: &Value) -> Option<Rates> {
    let optional = |v: &Value| {
        if v.is_null() {
            Some(None)
        } else {
            v.as_f64().map(Some)
        }
    };
    let price = (
        cost["input"].as_f64()?,
        optional(&cost["cache_read"])?,
        optional(&cost["cache_write"])?,
        cost["output"].as_f64()?,
    );
    valid(price).then_some(price)
}

fn parse_catalog(bytes: &[u8], now: u64) -> Result<Snapshot> {
    #[derive(Deserialize)]
    struct Catalog<'a> {
        #[serde(borrow)]
        openai: &'a RawValue,
    }
    let data: Catalog = serde_json::from_slice(bytes)?;
    let openai: Value = serde_json::from_str(data.openai.get())?;
    let rows = openai["models"]
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("缺少 OpenAI 价格目录"))?;
    let mut models = BTreeMap::new();
    for (id, model) in rows {
        if !valid_key(id) || model["id"].as_str().is_some_and(|s| s != id) {
            continue;
        }
        let cost = &model["cost"];
        let Some(short) = rates(cost) else { continue };
        // 只采用与 Codey 分组阈值一致的显式上下文档，不能把其他阈值套在 272K 上。
        let contexts: Vec<_> = cost["tiers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|tier| tier["tier"]["type"] == "context")
            .collect();
        let long = match contexts.as_slice() {
            [] if cost["context_over_200k"].is_null() => None,
            [tier] if tier["tier"]["size"] == 272_000 => {
                let Some(price) = rates(tier) else { continue };
                Some(price)
            }
            _ => continue,
        };
        models.insert(id.clone(), Price { short, long });
    }
    let snapshot = Snapshot {
        synced_at: now,
        models,
    };
    ensure!(snapshot.usable(now), "无效的价格目录");
    Ok(snapshot)
}

impl Snapshot {
    fn usable(&self, now: u64) -> bool {
        self.synced_at > 0
            && self.synced_at <= now
            && !self.models.is_empty()
            && self.models.len() <= MAX_MODELS
            && self
                .models
                .iter()
                .all(|(id, p)| valid_key(id) && valid(p.short) && p.long.is_none_or(valid))
    }
}

fn cached(path: &Path, now: u64) -> Option<Snapshot> {
    let bytes = fs_util::read_bounded(path, 256 * 1024).ok()?;
    serde_json::from_slice::<Snapshot>(&bytes)
        .ok()
        .filter(|s| s.usable(now))
}

async fn download() -> Result<Snapshot> {
    let response = super::shared_http_client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()?
        .get(SOURCE)
        .send()
        .await?
        .error_for_status()?;
    ensure!(response.status().is_success(), "无法获取价格目录");
    let data = read_bounded_body(response, 32 * 1024 * 1024, "价格目录").await?;
    tokio::task::spawn_blocking(move || parse_catalog(&data, fs_util::timestamp_millis() as u64))
        .await?
}

pub(super) async fn query(force: bool) -> Value {
    let mut last_attempt = SYNC.lock().await;
    let now = fs_util::timestamp_millis() as u64;
    let root = codey_runtime_core::paths::default_app_state_dir();
    let path = root.join(CACHE_FILE);
    let previous = cached(&path, now);
    let fresh = previous
        .as_ref()
        .is_some_and(|s| now - s.synced_at < FRESH_MS);
    let cooldown = if force { 15_000 } else { RETRY_MS };
    if (!force && fresh) || now.saturating_sub(*last_attempt) < cooldown {
        return json!({ "snapshot": previous, "stale": !fresh });
    }
    *last_attempt = now;
    match download().await {
        Ok(snapshot) => {
            let saved = std::fs::create_dir_all(&root).is_ok()
                && serde_json::to_vec_pretty(&snapshot)
                    .is_ok_and(|bytes| fs_util::atomic_write(&path, &bytes).is_ok());
            json!({ "snapshot": snapshot, "stale": false, "unsaved": !saved })
        }
        Err(_) => json!({ "snapshot": previous, "stale": true }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_prices_only_accept_openai_text_and_checked_thresholds() {
        let data = json!({"other":{"models":{"gpt-other":{"cost":{"input":1,"output":1}}}},
        "openai":{"models":{
          "gpt-good":{"cost":{"input":8,"output":40,"cache_read":0.4,"cache_write":10,"tiers":[
            {"tier":{"type":"context","size":272000},"input":16,"output":60}]}},
          "gpt-negative":{"cost":{"input":-1,"output":40}},
          "gpt-zero":{"cost":{"input":0,"output":0}},
          "gpt-bad":{"cost":{"input":8,"output":40,"cache_read":"oops"}},
          "gpt-wrong":{"cost":{"input":8,"output":40,"tiers":[{"tier":{"type":"context","size":200000}}]}},
          "gpt-foreign/abc":{"cost":{"input":1,"output":2}}
        }}});
        let table = parse_catalog(&serde_json::to_vec(&data).unwrap(), 100).unwrap();
        assert_eq!(table.models.len(), 1);
        assert_eq!(
            table.models["gpt-good"].short,
            (8., Some(0.4), Some(10.), 40.)
        );
        assert_eq!(table.models["gpt-good"].long, Some((16., None, None, 60.)));
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(CACHE_FILE);
        fs_util::atomic_write(&path, &serde_json::to_vec(&table).unwrap()).unwrap();
        assert!(cached(&path, 99).is_none());
        assert!(cached(&path, 100 + FRESH_MS).is_some());
        assert!(parse_catalog(br#"{"openai":{"models":{}}}"#, 100).is_err());
        fs_util::atomic_write(&path, b"corrupted").unwrap();
        assert!(cached(&path, 101).is_none());
    }
}
