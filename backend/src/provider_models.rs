use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use reqwest::{
    Client,
    header::{ACCEPT, HeaderMap, HeaderValue, USER_AGENT},
};
use serde_json::Value;
use tokio::sync::OnceCell;
use tokio::time::Instant;

use crate::config::ProviderProfile;
use crate::local_router::{UpstreamProtocol, apply_upstream_headers, prepare_upstream_headers};
use crate::model_catalog::ModelSpeedTiers;
use crate::model_id;
use crate::model_list::{self, ModelEndpointError};
use crate::system_proxy_client::SystemProxyClient;

const PROVIDER_MODEL_REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_PROVIDER_MODEL_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PROVIDER_MODEL_PROXY_CLIENTS: usize = 8;
const PROXY_CLIENT_MAX_AGE: Duration = Duration::from_secs(10 * 60);
type ModelProxyClientCache = Mutex<HashMap<String, (Client, Instant)>>;
static PROXY_CLIENTS: LazyLock<ModelProxyClientCache> = LazyLock::new(Mutex::default);
pub(crate) const MAX_PROVIDER_MODELS: usize = 10_000;
pub(crate) const MAX_PROVIDER_MODEL_ID_BYTES: usize = 512;

#[derive(Debug, Default, Clone)]
pub(crate) struct ProviderModelCatalog {
    pub(crate) models: Vec<String>,
    pub(crate) speed_tiers: BTreeMap<String, ModelSpeedTiers>,
}

impl ProviderModelCatalog {
    pub(crate) fn from_official_models(entries: &[Value]) -> Result<Self, String> {
        let mut catalog = Self::default();
        for entry in entries {
            let Some(id) = entry
                .get("slug")
                .or_else(|| entry.get("id"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            if entry["visibility"] == "hide"
                || model_id::equal(id, crate::local_router::CODEX_AUTO_REVIEW_MODEL)
            {
                continue;
            }
            catalog.models.push(id.to_string());
            if let Some(tiers) = ModelSpeedTiers::from_model(entry) {
                catalog.speed_tiers.insert(model_id::key(id), tiers);
            }
        }
        if catalog.models.is_empty() {
            return Err("官方模型目录中没有可选的模型".to_string());
        }
        Ok(catalog)
    }
}

#[derive(Debug)]
enum ModelListError {
    InvalidJson(serde_json::Error),
    UnsupportedFormat,
    Empty,
    TooManyModels { limit: usize },
    ModelIdTooLong { limit: usize },
}

impl ModelListError {
    fn allows_endpoint_fallback(&self) -> bool {
        matches!(
            self,
            Self::InvalidJson(_) | Self::UnsupportedFormat | Self::Empty
        )
    }
}

impl fmt::Display for ModelListError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJson(error) => write!(formatter, "模型列表不是有效 JSON：{error}"),
            Self::UnsupportedFormat => formatter.write_str("上游模型列表格式不受支持"),
            Self::Empty => formatter.write_str("上游返回空模型列表"),
            Self::TooManyModels { limit } => {
                write!(formatter, "上游模型数量超过安全上限 {limit}")
            }
            Self::ModelIdTooLong { limit } => {
                write!(formatter, "上游模型 ID 超过安全上限 {limit} 字节")
            }
        }
    }
}

impl std::error::Error for ModelListError {}

fn provider_http_client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
}

pub(crate) struct LazyProviderHttpClient(OnceCell<SystemProxyClient>);

impl LazyProviderHttpClient {
    pub(crate) async fn current(&self, url: &str) -> Client {
        self.0
            .get_or_init(|| async {
                SystemProxyClient::new(provider_http_client_builder)
                    .await
                    .expect("provider model HTTP client should be constructible")
            })
            .await
            .current(url)
            .await
    }
}

pub(crate) fn http_client() -> &'static LazyProviderHttpClient {
    static CLIENT: LazyProviderHttpClient = LazyProviderHttpClient(OnceCell::const_new());
    &CLIENT
}

pub(crate) trait ProxyClientEntry {
    fn from_client(client: Client) -> Self;
    fn fresh_client(&self) -> Option<&Client>;
}

impl ProxyClientEntry for Client {
    fn from_client(client: Client) -> Self {
        client
    }

    fn fresh_client(&self) -> Option<&Client> {
        Some(self)
    }
}

impl ProxyClientEntry for (Client, Instant) {
    fn from_client(client: Client) -> Self {
        (client, Instant::now())
    }

    fn fresh_client(&self) -> Option<&Client> {
        (self.1.elapsed() < PROXY_CLIENT_MAX_AGE).then_some(&self.0)
    }
}

/// 官方账号刷新和模型同步各自保留代理连接池。并发构建时保留最先发布且仍有效的客户端。
pub(crate) async fn cached_proxy_client<E: ProxyClientEntry>(
    cache: Option<&Mutex<HashMap<String, E>>>,
    proxy: &str,
    capacity: usize,
    build: impl FnOnce(&str) -> Result<Client> + Send + 'static,
) -> Result<Client> {
    if let Some(cache) = cache
        && let Some(client) = cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(proxy)
            .and_then(E::fresh_client)
            .cloned()
    {
        return Ok(client);
    }
    let address = proxy.to_owned();
    let client = tokio::task::spawn_blocking(move || build(&address))
        .await
        .context("创建代理 HTTP 客户端任务异常退出")??;
    if let Some(cache) = cache {
        let mut clients = cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(existing) = clients.get(proxy).and_then(E::fresh_client) {
            return Ok(existing.clone());
        }
        if clients.len() >= capacity && !clients.contains_key(proxy) {
            clients.clear();
        }
        clients.insert(proxy.to_owned(), E::from_client(client.clone()));
    }
    Ok(client)
}

fn build_provider_proxy_client(proxy: &str) -> Result<Client> {
    provider_http_client_builder()
        .proxy(reqwest::Proxy::all(proxy).context("线路上游代理地址无效")?)
        .build()
        .context("创建线路代理客户端失败")
}

#[cfg(test)]
pub async fn fetch(profile: &ProviderProfile, client: &Client) -> Result<Vec<String>> {
    Ok(fetch_catalog(profile, client).await?.models)
}

pub(crate) async fn fetch_catalog(
    profile: &ProviderProfile,
    client: &Client,
) -> Result<ProviderModelCatalog> {
    let base = profile.normalized_base_url();
    if base.is_empty() {
        anyhow::bail!("API 地址不能为空");
    }
    // 配置了上游代理的线路，模型同步也走同一出口，保持该线路流量的网络路径一致。
    let proxied_client;
    let client = if profile.upstream_proxy.trim().is_empty() {
        client
    } else {
        proxied_client = cached_proxy_client(
            Some(&PROXY_CLIENTS),
            profile.upstream_proxy.trim(),
            MAX_PROVIDER_MODEL_PROXY_CLIENTS,
            build_provider_proxy_client,
        )
        .await?;
        &proxied_client
    };
    let endpoints = model_endpoints(&base)?;
    let overrides = prepare_upstream_headers(
        profile,
        UpstreamProtocol::from_profile(profile.official_account, &profile.upstream_protocol),
    )
    .map_err(anyhow::Error::msg)?;
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(concat!("Codey/", env!("CARGO_PKG_VERSION"))),
    );
    apply_upstream_headers(&mut headers, &overrides);
    for (index, endpoint) in endpoints.iter().enumerate() {
        let request = client.get(endpoint).headers(headers.clone());
        let response = request
            .timeout(PROVIDER_MODEL_REQUEST_TIMEOUT)
            .send()
            .await
            .with_context(|| format!("获取上游模型失败：{endpoint}"))?;
        let status = response.status();
        let has_fallback = index + 1 < endpoints.len();
        if has_fallback
            && (matches!(
                status,
                reqwest::StatusCode::NOT_FOUND
                    | reqwest::StatusCode::METHOD_NOT_ALLOWED
                    | reqwest::StatusCode::REQUEST_TIMEOUT
                    | reqwest::StatusCode::TOO_MANY_REQUESTS
            ) || status.is_server_error())
        {
            continue;
        }
        if !status.is_success() {
            anyhow::bail!("获取上游模型失败：{endpoint} 返回 HTTP {status}");
        }
        let body = crate::http_response::read_bounded_body(
            response,
            MAX_PROVIDER_MODEL_RESPONSE_BYTES,
            "上游模型列表响应",
        )
        .await
        .map_err(|error| anyhow::anyhow!("{error:#}：{endpoint}"))?;
        match model_catalog_with_limits(&body, MAX_PROVIDER_MODELS, MAX_PROVIDER_MODEL_ID_BYTES) {
            Ok(models) => return Ok(models),
            Err(error) if has_fallback && error.allows_endpoint_fallback() => continue,
            Err(error) => {
                return Err(anyhow::Error::new(error))
                    .with_context(|| format!("解析上游模型列表失败：{endpoint}"));
            }
        }
    }
    anyhow::bail!("上游没有返回可用的模型列表")
}

fn model_endpoints(base: &str) -> Result<Vec<String>> {
    model_list::model_endpoints(base, true, false).map_err(|error| match error {
        ModelEndpointError::InvalidUrl => anyhow::anyhow!("API 地址格式无效"),
        ModelEndpointError::UnsupportedSchemeOrHost => {
            anyhow::anyhow!("API 地址仅支持 HTTP 或 HTTPS")
        }
    })
}

#[cfg(test)]
fn model_ids(body: &[u8]) -> std::result::Result<Vec<String>, ModelListError> {
    model_ids_with_limits(body, MAX_PROVIDER_MODELS, MAX_PROVIDER_MODEL_ID_BYTES)
}

#[cfg(test)]
fn model_ids_with_limits(
    body: &[u8],
    max_models: usize,
    max_model_id_bytes: usize,
) -> std::result::Result<Vec<String>, ModelListError> {
    Ok(model_catalog_with_limits(body, max_models, max_model_id_bytes)?.models)
}

fn model_catalog_with_limits(
    body: &[u8],
    max_models: usize,
    max_model_id_bytes: usize,
) -> std::result::Result<ProviderModelCatalog, ModelListError> {
    let value = serde_json::from_slice::<Value>(body).map_err(ModelListError::InvalidJson)?;
    let mut models = Vec::new();
    let mut seen = HashSet::<String>::new();
    let mut speed_tiers = BTreeMap::new();
    let recognized = model_list::visit_model_entries(&value, &mut |model, entry| {
        let previous_count = models.len();
        push_model_id(
            model,
            &mut models,
            &mut seen,
            max_models,
            max_model_id_bytes,
        )?;
        if models.len() != previous_count
            && let Some(tiers) = ModelSpeedTiers::from_model(entry)
        {
            speed_tiers.insert(model_id::key(model), tiers);
        }
        Ok(true)
    })?;
    if !recognized {
        return Err(ModelListError::UnsupportedFormat);
    }
    if models.is_empty() {
        return Err(ModelListError::Empty);
    }
    Ok(ProviderModelCatalog {
        models,
        speed_tiers,
    })
}

fn push_model_id(
    model: &str,
    models: &mut Vec<String>,
    seen: &mut HashSet<String>,
    max_models: usize,
    max_model_id_bytes: usize,
) -> std::result::Result<(), ModelListError> {
    let model = model.trim();
    if model.is_empty() {
        return Ok(());
    }
    if model.len() > max_model_id_bytes {
        return Err(ModelListError::ModelIdTooLong {
            limit: max_model_id_bytes,
        });
    }
    if !seen.insert(model_id::key(model)) {
        return Ok(());
    }
    if models.len() >= max_models {
        return Err(ModelListError::TooManyModels { limit: max_models });
    }
    models.push(model.to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::UPSTREAM_PROTOCOL_ANTHROPIC_MESSAGES;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn racing_proxy_builds_release_the_lock_and_reuse_the_winning_pool() {
        let cache = std::sync::Arc::new(ModelProxyClientCache::default());
        let slow_cache = cache.clone();
        let proxy = "http://127.0.0.1:9";
        let (started, building) = tokio::sync::oneshot::channel();
        let (release, hold) = std::sync::mpsc::channel();
        let slow = tokio::spawn(async move {
            cached_proxy_client(
                Some(&slow_cache),
                proxy,
                MAX_PROVIDER_MODEL_PROXY_CLIENTS,
                move |address| {
                    started.send(()).unwrap();
                    hold.recv_timeout(Duration::from_secs(5)).unwrap();
                    build_provider_proxy_client(address)
                },
            )
            .await
        });
        building.await.unwrap();
        assert!(cache.try_lock().unwrap().is_empty());
        cached_proxy_client(
            Some(&cache),
            proxy,
            MAX_PROVIDER_MODEL_PROXY_CLIENTS,
            |_| Ok(Client::builder().no_proxy().https_only(true).build()?),
        )
        .await
        .unwrap();
        release.send(()).unwrap();
        let reused = slow.await.unwrap().unwrap();
        // Only the client that won insertion rejects HTTP before opening a connection.
        assert!(reused.get(proxy).send().await.unwrap_err().is_builder());
        let reused = cached_proxy_client(
            Some(&cache),
            proxy,
            MAX_PROVIDER_MODEL_PROXY_CLIENTS,
            |_| panic!("a cache hit must not build a client"),
        )
        .await
        .unwrap();
        assert!(reused.get(proxy).send().await.unwrap_err().is_builder());

        for port in 10..10 + MAX_PROVIDER_MODEL_PROXY_CLIENTS {
            let proxy = format!("http://127.0.0.1:{port}");
            cached_proxy_client(
                Some(&cache),
                &proxy,
                MAX_PROVIDER_MODEL_PROXY_CLIENTS,
                build_provider_proxy_client,
            )
            .await
            .unwrap();
            let cached = cache.lock().unwrap();
            assert!(cached.contains_key(&proxy));
            assert!(cached.len() <= MAX_PROVIDER_MODEL_PROXY_CLIENTS);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn model_proxy_client_expires_ten_minutes_after_creation() {
        let cache = ModelProxyClientCache::default();
        let proxy = "http://127.0.0.1:9";
        let get = || cached_proxy_client(Some(&cache), proxy, 1, build_provider_proxy_client);
        get().await.unwrap();
        let built_at = cache.lock().unwrap()[proxy].1;

        tokio::time::advance(Duration::from_secs(599)).await;
        get().await.unwrap();
        assert_eq!(cache.lock().unwrap()[proxy].1, built_at);
        tokio::time::advance(Duration::from_secs(1)).await;
        get().await.unwrap();
        assert_eq!(
            cache.lock().unwrap()[proxy].1,
            built_at + Duration::from_secs(600)
        );
    }

    #[tokio::test]
    async fn catalog_reuses_the_same_proxy_connection_across_fetches() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(socket);
            for _ in 0..2 {
                let mut headers = Vec::new();
                while !headers.ends_with(b"\r\n\r\n") {
                    assert_ne!(stream.read_until(b'\n', &mut headers).await.unwrap(), 0);
                }
                assert!(headers.starts_with(b"GET http://models.invalid/v1/models "));
                stream
                    .get_mut()
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n[\"a\"]")
                    .await
                    .unwrap();
            }
        });
        let mut profile = ProviderProfile::new("fixture");
        profile.base_url = "http://models.invalid/v1".into();
        profile.upstream_proxy = format!(" http://{proxy} ");
        let direct = tokio::task::spawn_blocking(Client::new).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            for _ in 0..2 {
                assert_eq!(fetch(&profile, &direct).await.unwrap(), ["a"]);
            }
            server.await.unwrap();
        })
        .await
        .unwrap();
        profile.upstream_proxy = "not a proxy url".into();
        assert_eq!(
            fetch(&profile, &direct).await.unwrap_err().to_string(),
            "线路上游代理地址无效"
        );
    }

    #[test]
    fn speed_tiers_are_extracted_from_every_supported_shape_without_catalog_fields() {
        let entry = serde_json::json!({
            "slug": "New-Model", "context_window": 123,
            "service_tiers": [{ "id": "future", "credits": 5 }],
            "additional_speed_tiers": ["future"], "default_service_tier": "future"
        });
        for payload in [
            entry.clone(),
            serde_json::json!([entry]),
            serde_json::json!({ "data": [entry] }),
            serde_json::json!({ "models": [entry] }),
            serde_json::json!({ "items": [entry] }),
        ] {
            let catalog =
                model_catalog_with_limits(&serde_json::to_vec(&payload).unwrap(), 10, 512).unwrap();
            assert_eq!(catalog.models, ["New-Model"]);
            let saved = serde_json::to_value(&catalog.speed_tiers["new-model"]).unwrap();
            assert_eq!(saved["service_tiers"][0]["credits"], 5);
            assert_eq!(
                saved["additional_speed_tiers"],
                serde_json::json!(["future"])
            );
            assert_eq!(saved["default_service_tier"], "future");
            assert!(saved.get("context_window").is_none());
        }
    }

    #[test]
    fn speed_tiers_follow_first_duplicate_and_id_only_or_empty_responses_clear_declarations() {
        let catalog = model_catalog_with_limits(br#"{"data":["A",{"id":"a","additional_speed_tiers":["ultrafast"]},{"name":"B","service_tiers":[]},{"model":"C","additional_speed_tiers":["future"]}]}"#, 3, 512).unwrap();
        assert_eq!(catalog.models, ["A", "B", "C"]);
        assert!(!catalog.speed_tiers.contains_key("a"));
        assert_eq!(catalog.speed_tiers["b"], ModelSpeedTiers::default());
        assert_eq!(catalog.speed_tiers["c"].additional_speed_tiers, ["future"]);
        let plain = model_catalog_with_limits(br#"["A","B","C"]"#, 3, 512).unwrap();
        assert!(plain.speed_tiers.is_empty());
    }

    #[test]
    fn builds_compatible_model_endpoints() {
        assert_eq!(
            model_endpoints("https://relay.example/v1").unwrap(),
            vec!["https://relay.example/v1/models"]
        );
        assert_eq!(
            model_endpoints("https://relay.example/v1/responses").unwrap(),
            vec!["https://relay.example/v1/models"]
        );
        assert_eq!(
            model_endpoints("https://api.anthropic.com/v1/messages").unwrap(),
            vec!["https://api.anthropic.com/v1/models"]
        );
        assert_eq!(
            model_endpoints("https://relay.example/api/coding/v3").unwrap(),
            vec!["https://relay.example/api/coding/v3/models"]
        );
        assert_eq!(
            model_endpoints("https://relay.example/api%20space/v1/responses").unwrap(),
            vec!["https://relay.example/api%20space/v1/models"]
        );
        assert_eq!(
            model_endpoints("https://relay.example/api/v1/v1beta").unwrap(),
            vec!["https://relay.example/api/v1/v1beta/models"]
        );
        assert_eq!(
            model_endpoints("https://relay.example/api#").unwrap(),
            vec!["https://relay.example/api/models"]
        );
        assert_eq!(
            model_endpoints("https://relay.example/api").unwrap(),
            vec![
                "https://relay.example/api/v1/models",
                "https://relay.example/api/models"
            ]
        );
    }

    #[test]
    fn parses_common_model_list_shapes() {
        let models =
            model_ids(br#"{"data":[{"id":"Provider-A"},{"name":"b"},{"id":"provider-a"}]}"#)
                .unwrap();
        assert_eq!(models, vec!["Provider-A", "b"]);

        assert_eq!(
            model_ids(br#"{"items":[{"model":"item-model"}]}"#).unwrap(),
            vec!["item-model"]
        );
        assert_eq!(
            model_ids(br#"{"slug":"single-model"}"#).unwrap(),
            vec!["single-model"]
        );
    }

    #[test]
    fn rejects_empty_model_lists() {
        let error = model_ids(br#"{"data":[]}"#).unwrap_err();
        assert!(matches!(error, ModelListError::Empty));

        let error = model_ids(br#"{"data":[[["not-a-model"]]]}"#).unwrap_err();
        assert!(matches!(error, ModelListError::Empty));
    }

    #[test]
    fn enforces_unique_model_count_without_counting_duplicates() {
        let models =
            model_ids_with_limits(br#"{"data":[{"id":"a"},{"id":"a"},{"id":"b"}]}"#, 2, 16)
                .unwrap();
        assert_eq!(models, vec!["a", "b"]);

        let error = model_ids_with_limits(br#"{"data":[{"id":"a"},{"id":"b"},{"id":"c"}]}"#, 2, 16)
            .unwrap_err();
        assert!(matches!(error, ModelListError::TooManyModels { limit: 2 }));
    }

    #[test]
    fn rejects_model_ids_over_the_byte_limit() {
        let error = model_ids_with_limits(br#"{"models":["abcd"]}"#, 4, 3).unwrap_err();
        assert!(matches!(error, ModelListError::ModelIdTooLong { limit: 3 }));
    }

    #[tokio::test]
    async fn rejects_declared_oversized_responses_before_reading_the_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                MAX_PROVIDER_MODEL_RESPONSE_BYTES + 1
            )
            .unwrap();
        });
        let mut profile = ProviderProfile::new("test");
        profile.base_url = format!("http://{address}/v1");
        let client = Client::builder().no_proxy().build().unwrap();

        let error = fetch(&profile, &client).await.unwrap_err();

        let detail = error.to_string();
        assert!(detail.contains("响应超过安全上限"));
        assert!(detail.contains(&format!("http://{address}/v1/models")));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn sends_custom_provider_headers_without_overwriting_authorization() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let read = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(request.contains("authorization: custom secret"));
            assert!(!request.contains("authorization: bearer fallback-key"));
            assert!(request.contains("x-route: manual"));
            let body = r#"{"data":[{"id":"custom-model"}]}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let mut profile = ProviderProfile::new("test");
        profile.base_url = format!("http://{address}/v1");
        profile.api_key = "fallback-key".to_string();
        profile
            .model_request_headers
            .insert("Authorization".to_string(), "Custom secret".to_string());
        profile
            .model_request_headers
            .insert("X-Route".to_string(), "manual".to_string());
        let client = Client::builder().no_proxy().build().unwrap();

        let models = fetch(&profile, &client).await.unwrap();

        assert_eq!(models, vec!["custom-model"]);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn empty_custom_authorization_does_not_suppress_bearer_auth() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let read = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(request.contains("authorization: bearer fallback-key"));
            assert_eq!(
                request
                    .lines()
                    .filter(|line| line.starts_with("authorization:"))
                    .count(),
                1
            );
            let body = r#"{"data":[{"id":"bearer-model"}]}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let mut profile = ProviderProfile::new("test");
        profile.base_url = format!("http://{address}/v1");
        profile.api_key = "fallback-key".to_string();
        profile
            .model_request_headers
            .insert("Authorization".to_string(), String::new());
        let client = Client::builder().no_proxy().build().unwrap();

        let models = fetch(&profile, &client).await.unwrap();

        assert_eq!(models, vec!["bearer-model"]);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn anthropic_model_sync_uses_x_api_key_and_version_without_bearer() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let read = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(request.starts_with("get /v1/models http/1.1"));
            assert!(request.contains("x-api-key: anthropic-key"));
            assert!(request.contains("anthropic-version: 2023-06-01"));
            assert!(!request.contains("authorization:"));
            let body = r#"{"data":[{"id":"claude-sonnet-test"}]}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let mut profile = ProviderProfile::new("Anthropic");
        profile.base_url = format!("http://{address}/v1/messages");
        profile.api_key = "anthropic-key".to_string();
        profile.upstream_protocol = UPSTREAM_PROTOCOL_ANTHROPIC_MESSAGES.to_string();
        let client = Client::builder().no_proxy().build().unwrap();

        let models = fetch(&profile, &client).await.unwrap();

        assert_eq!(models, vec!["claude-sonnet-test"]);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn falls_back_when_the_first_endpoint_returns_an_empty_list() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (expected_path, body) in [
                ("/api/v1/models", r#"{"data":[]}"#),
                (
                    "/api/models",
                    r#"{"models":[{"id":"fallback-model","additional_speed_tiers":["future"]}]}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 4096];
                let read = stream.read(&mut request).unwrap();
                let request = String::from_utf8_lossy(&request[..read]);
                assert!(request.starts_with(&format!("GET {expected_path} HTTP/1.1")));
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let mut profile = ProviderProfile::new("test");
        profile.base_url = format!("http://{address}/api");
        let client = Client::builder().no_proxy().build().unwrap();

        let catalog = fetch_catalog(&profile, &client).await.unwrap();

        assert_eq!(catalog.models, vec!["fallback-model"]);
        assert_eq!(
            catalog.speed_tiers["fallback-model"].additional_speed_tiers,
            ["future"]
        );
        server.join().unwrap();
    }

    #[tokio::test]
    async fn model_header_overrides_replace_defaults_and_preserve_deletions_on_fallback() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for status in [404, 200] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let request = crate::local_router::read_http_request(&mut stream)
                    .await
                    .unwrap();
                let accepts = request
                    .headers
                    .iter()
                    .filter(|(name, _)| name.eq_ignore_ascii_case("accept"))
                    .collect::<Vec<_>>();
                assert_eq!(accepts.len(), 1);
                assert_eq!(accepts[0].1, "application/custom+json");
                for name in ["user-agent", "x-remove"] {
                    assert!(crate::local_router::incoming_header(&request, name).is_none());
                }
                assert_eq!(
                    crate::local_router::incoming_header(&request, "x-tenant"),
                    Some("tenant")
                );
                crate::local_router::write_json_response(
                    &mut stream,
                    status,
                    &serde_json::json!({"data":[{"id":"test-model"}]}),
                )
                .await
                .unwrap();
            }
        });
        let mut profile = ProviderProfile::new("test");
        profile.base_url = format!("http://{address}/api");
        profile.model_request_headers = std::collections::BTreeMap::from([
            ("Accept".into(), "application/custom+json".into()),
            ("user-agent".into(), String::new()),
            ("x-remove".into(), String::new()),
            ("x-tenant".into(), "tenant".into()),
        ]);
        let client = http_client().current(&profile.normalized_base_url()).await;
        let models = fetch(&profile, &client).await.unwrap();
        assert_eq!(models, ["test-model"]);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn model_header_credentials_never_follow_redirects() {
        use tokio::io::AsyncWriteExt;
        for status in [301, 302, 307, 308] {
            let destination = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let destination_address = destination.local_addr().unwrap();
            let source = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = source.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut stream, _) = source.accept().await.unwrap();
                let request = crate::local_router::read_http_request(&mut stream)
                    .await
                    .unwrap();
                assert_eq!(
                    crate::local_router::incoming_header(&request, "x-api-key"),
                    Some("test-secret")
                );
                stream.write_all(format!("HTTP/1.1 {status} Redirect\r\nLocation: http://{destination_address}/models\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            });
            let mut profile = ProviderProfile::new("test");
            profile.base_url = format!("http://{address}/v1");
            profile
                .model_request_headers
                .insert("x-api-key".into(), "test-secret".into());
            let client = http_client().current(&profile.normalized_base_url()).await;
            let error = fetch(&profile, &client).await.unwrap_err();
            assert!(error.to_string().contains(&status.to_string()));
            server.await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(20), destination.accept())
                    .await
                    .is_err()
            );
        }
    }
}
