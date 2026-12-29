#[cfg(target_os = "macos")]
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::semver::Version;
use crate::sha2::{Digest, Sha256};
use futures_util::StreamExt;
use reqwest::header::USER_AGENT;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::AppState;
use crate::config::ConfigStore;

const UPDATE_CHECK_CACHE_TTL: Duration = Duration::from_secs(30);
const UPDATE_DOWNLOAD_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_UPDATE_MANIFEST_BYTES: usize = 1024 * 1024;
static INSTALL_REPORT_FILE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Copy)]
enum UpdateRequestMode {
    Automatic,
    Manual,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct UpdateManifest {
    schema_version: u32,
    version: String,
    tag: String,
    #[serde(default, alias = "releaseNotes")]
    release_notes: Option<String>,
    assets: Vec<UpdateManifestAsset>,
}

#[derive(Clone, Debug, Deserialize)]
struct UpdateManifestAsset {
    platform: String,
    arch: String,
    package_type: String,
    file_name: String,
    url: String,
    sha256: String,
    size: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheck {
    pub(crate) current_version: String,
    pub(crate) latest_version: String,
    pub(crate) update_available: bool,
    pub(crate) selected_asset: Option<UpdateAssetInfo>,
    #[serde(default)]
    pub(crate) release_notes: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateAssetInfo {
    pub(crate) platform: String,
    pub(crate) arch: String,
    pub(crate) package_type: String,
    pub(crate) file_name: String,
    pub(crate) url: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateDownload {
    pub(crate) latest_version: String,
    pub(crate) file_path: String,
    pub(crate) file_name: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
    pub(crate) asset: UpdateAssetInfo,
}

#[derive(Clone, Debug)]
pub(crate) struct UpdateCandidate {
    pub(crate) check: UpdateCheck,
}

#[derive(Debug)]
struct VerifiedDownloadedUpdate {
    path: PathBuf,
    asset: UpdateAssetInfo,
}

pub(super) struct CachedUpdateCandidate {
    manifest_url: String,
    candidate: UpdateCandidate,
    checked_at: Instant,
}

pub(super) async fn invoke(
    state: &Arc<AppState>,
    command: &str,
    args: &Value,
) -> Result<Value, String> {
    match command {
        "check_for_updates" => {
            let force_refresh = args
                .get("forceRefresh")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let manual = args.get("manual").and_then(Value::as_bool).unwrap_or(false);
            check_for_updates(state, force_refresh, manual).await
        }
        "download_update" => download_update(state, args).await,
        "update_install_report" => {
            let consume = match args.get("consume") {
                None | Some(Value::Null) => true,
                Some(Value::Bool(consume)) => *consume,
                Some(_) => return Err("参数 consume 必须是布尔值".to_string()),
            };
            update_install_report(state, consume).await
        }
        "install_downloaded_update" => {
            install_downloaded_update(state, super::string_argument(args, "filePath")?).await
        }
        _ => Err(format!("未知 Codey API 命令：{command}")),
    }
}

pub async fn check_for_updates(
    state: &Arc<AppState>,
    force_refresh: bool,
    manual: bool,
) -> Result<Value, String> {
    let mode = if manual {
        UpdateRequestMode::Manual
    } else {
        UpdateRequestMode::Automatic
    };
    let cache_ttl = if force_refresh {
        Duration::ZERO
    } else {
        UPDATE_CHECK_CACHE_TTL
    };
    let candidate = update_candidate_with_ttl(state, cache_ttl, mode).await?;
    serde_json::to_value(candidate.check).map_err(|error| error.to_string())
}

pub async fn download_update(state: &Arc<AppState>, args: &Value) -> Result<Value, String> {
    let candidate =
        update_candidate_with_ttl(state, UPDATE_DOWNLOAD_CACHE_TTL, UpdateRequestMode::Manual)
            .await?;
    if args.get("expectedVersion").and_then(Value::as_str)
        != Some(candidate.check.latest_version.as_str())
    {
        return Err("更新目标已变化，请重新检查并确认更新".to_string());
    }
    let download =
        download_update_candidate_with_mode(state, &candidate, UpdateRequestMode::Manual).await?;
    serde_json::to_value(download).map_err(|error| error.to_string())
}

/// 读取上一次更新安装留给本次启动的结果；`consume=false` 时只读取不清除，由前端
/// 在可见状态下实际处理后再显式消费，避免设置面板提前关闭导致提示丢失。
pub async fn update_install_report(state: &Arc<AppState>, consume: bool) -> Result<Value, String> {
    let config_path = state.store.path().to_path_buf();
    let report = {
        let _guard = INSTALL_REPORT_FILE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(report) = crate::update_helper::read_update_install_report(&config_path) else {
            return Ok(Value::Null);
        };
        if report.is_stale(crate::update_helper::current_unix_timestamp()) {
            crate::update_helper::clear_update_install_report(&config_path);
            return Ok(Value::Null);
        }
        if consume {
            crate::update_helper::clear_update_install_report(&config_path);
        }
        report
    };
    serde_json::to_value(report).map_err(|error| error.to_string())
}

pub(crate) async fn check_for_update_candidate(
    state: &Arc<AppState>,
) -> Result<UpdateCandidate, String> {
    update_candidate_with_ttl(state, UPDATE_CHECK_CACHE_TTL, UpdateRequestMode::Automatic).await
}

async fn update_candidate_with_ttl(
    state: &Arc<AppState>,
    cache_ttl: Duration,
    mode: UpdateRequestMode,
) -> Result<UpdateCandidate, String> {
    let policy = update_policy(state, mode).await?;
    let manifest_url = configured_update_manifest_url(state).await?;
    let cache_key = format!("{}:{manifest_url}", policy.as_str());
    let mut cache = state.update_candidate_cache.lock().await;
    if update_policy(state, mode).await? != policy {
        return Err("更新策略已变化，请重新检查更新".to_string());
    }
    let now = Instant::now();
    if let Some(candidate) = reusable_update_candidate(cache.as_ref(), &cache_key, now, cache_ttl) {
        return Ok(candidate);
    }

    let manifest = fetch_configured_update_manifest(state, &manifest_url).await?;
    let check = assess_update_manifest(env!("CARGO_PKG_VERSION"), &manifest)?;
    let check = filter_update_policy(check, policy)?;
    if update_policy(state, mode).await? != policy {
        return Err("更新策略已变化，请重新检查更新".to_string());
    }
    *state.available_update.write().await = check.update_available.then(|| check.clone());
    let candidate = UpdateCandidate { check };
    *cache = Some(CachedUpdateCandidate {
        manifest_url: cache_key,
        candidate: candidate.clone(),
        checked_at: Instant::now(),
    });
    Ok(candidate)
}

async fn update_policy(
    state: &AppState,
    mode: UpdateRequestMode,
) -> Result<crate::config::CodeyUpdatePolicy, String> {
    let policy = state.config.read().await.codey_update_policy;
    if policy == crate::config::CodeyUpdatePolicy::Off {
        return match mode {
            UpdateRequestMode::Automatic => Err("已关闭自动检查更新".to_string()),
            UpdateRequestMode::Manual => Ok(crate::config::CodeyUpdatePolicy::Stable),
        };
    }
    Ok(policy)
}

fn filter_update_policy(
    mut check: UpdateCheck,
    policy: crate::config::CodeyUpdatePolicy,
) -> Result<UpdateCheck, String> {
    if policy == crate::config::CodeyUpdatePolicy::Stable
        && !Version::parse(&check.latest_version)
            .map_err(|error| error.to_string())?
            .pre
            .is_empty()
    {
        check.update_available = false;
        check.latest_version = check.current_version.clone();
        check.selected_asset = None;
        check.release_notes = None;
    }
    Ok(check)
}

fn reusable_update_candidate(
    cached: Option<&CachedUpdateCandidate>,
    manifest_url: &str,
    now: Instant,
    cache_ttl: Duration,
) -> Option<UpdateCandidate> {
    let cached = cached?;
    (cached.manifest_url == manifest_url
        && now.saturating_duration_since(cached.checked_at) < cache_ttl)
        .then(|| cached.candidate.clone())
}

pub(crate) async fn download_update_candidate(
    state: &Arc<AppState>,
    candidate: &UpdateCandidate,
) -> Result<UpdateDownload, String> {
    download_update_candidate_with_mode(state, candidate, UpdateRequestMode::Automatic).await
}

async fn download_update_candidate_with_mode(
    state: &Arc<AppState>,
    candidate: &UpdateCandidate,
    mode: UpdateRequestMode,
) -> Result<UpdateDownload, String> {
    let policy = update_policy(state, mode).await?;
    if !filter_update_policy(candidate.check.clone(), policy)?.update_available {
        return Err("更新目标不符合当前更新策略".to_string());
    }
    if !candidate.check.update_available {
        return Err(format!(
            "当前已是最新版本 v{}",
            candidate.check.current_version
        ));
    }
    let asset = candidate
        .check
        .selected_asset
        .as_ref()
        .ok_or_else(|| "没有适用于当前系统的可安装更新包".to_string())?;
    validate_update_asset_info(asset)?;
    let directory =
        update_download_dir(&state.store)?.join(format!("v{}", candidate.check.latest_version));
    let file_path = directory.join(&asset.file_name);
    let _download = ActiveUpdateDownloadGuard::enter(&file_path)?;
    download_update_asset(
        &state.http_client().await?.current(&asset.url).await,
        &file_path,
        asset,
    )
    .await?;
    Ok(UpdateDownload {
        latest_version: candidate.check.latest_version.clone(),
        file_path: file_path.to_string_lossy().to_string(),
        file_name: asset.file_name.clone(),
        size: asset.size,
        sha256: asset.sha256.clone(),
        asset: asset.clone(),
    })
}

pub async fn install_downloaded_update(
    state: &Arc<AppState>,
    file_path: String,
) -> Result<Value, String> {
    // 旧一轮的报告先清掉，否则下面的启动握手会把残留文件误认为助手已接手。
    crate::update_helper::clear_update_install_report(state.store.path());
    start_downloaded_update_with_mode(state, &file_path, UpdateRequestMode::Manual).await?;

    #[cfg(target_os = "windows")]
    {
        // 助手自己也要能被创建出来。若它在真正开始前就夭折（被安全软件拦下、
        // 更新缓存被清理等），这里保持主进程存活并把错误交给前端，用户就不会
        // 看到"Codey 消失、版本没变、也没有任何提示"。
        let config_path = state.store.path().to_path_buf();
        let started = tokio::task::spawn_blocking(move || {
            crate::update_helper::wait_for_helper_start(&config_path, HELPER_START_TIMEOUT)
        })
        .await
        .unwrap_or(false);
        if !started {
            crate::update_helper::clear_update_install_report(state.store.path());
            return Err("更新助手未能启动，请重新打开 Codey 后重试".to_string());
        }
    }

    let shutdown_state = Arc::clone(state);
    tokio::spawn(async move {
        // Let the bridge deliver the response before Codex/Codey starts
        // normal shutdown and releases the executable for replacement.
        tokio::time::sleep(Duration::from_millis(250)).await;
        shutdown_state.request_update_shutdown();
    });
    Ok(json!({"status":"installing"}))
}

/// 等待助手写下启动记录的窗口。助手要做的是复制一份自身并落一份 JSON，正常
/// 情况瞬间完成；慢磁盘和首次的杀毒扫描可能拖慢，给到 20 秒仍然留有余量。
#[cfg(target_os = "windows")]
const HELPER_START_TIMEOUT: Duration = Duration::from_secs(20);

pub(crate) async fn start_downloaded_update(
    state: &AppState,
    file_path: &str,
) -> Result<(), String> {
    start_downloaded_update_with_mode(state, file_path, UpdateRequestMode::Automatic).await
}

async fn start_downloaded_update_with_mode(
    state: &AppState,
    file_path: &str,
    mode: UpdateRequestMode,
) -> Result<(), String> {
    let expected_update = resolve_expected_update(state, mode).await?;
    let verified = verify_downloaded_update(&state.store, file_path, &expected_update).await?;
    if !filter_update_policy(expected_update, update_policy(state, mode).await?)?.update_available {
        return Err("更新目标不符合当前更新策略".to_string());
    }
    spawn_update_installer(&verified.path, &verified.asset)
}

async fn resolve_expected_update(
    state: &AppState,
    mode: UpdateRequestMode,
) -> Result<UpdateCheck, String> {
    let policy = update_policy(state, mode).await?;
    if let Some(check) = state.available_update.read().await.clone()
        && check.update_available
        && check.selected_asset.is_some()
    {
        let check = filter_update_policy(check, policy)?;
        if !check.update_available {
            return Err("更新目标不符合当前更新策略".to_string());
        }
        return Ok(check);
    }
    let manifest_url = configured_update_manifest_url(state).await?;
    let manifest = fetch_configured_update_manifest(state, &manifest_url).await?;
    let check = filter_update_policy(
        assess_update_manifest(env!("CARGO_PKG_VERSION"), &manifest)?,
        policy,
    )?;
    if !check.update_available {
        return Err("当前已是最新版本，无需安装更新".to_string());
    }
    Ok(check)
}

async fn configured_update_manifest_url(state: &AppState) -> Result<String, String> {
    let manifest_url = state
        .config
        .read()
        .await
        .update_manifest_url
        .trim()
        .to_string();
    if manifest_url.is_empty() {
        return Err("内置更新地址未配置，请检查构建配置".to_string());
    }
    Ok(manifest_url)
}

async fn fetch_configured_update_manifest(
    state: &AppState,
    manifest_url: &str,
) -> Result<UpdateManifest, String> {
    let url = reqwest::Url::parse(manifest_url)
        .map_err(|_| "更新地址必须是有效的 HTTPS URL".to_string())?;
    if url.scheme() != "https" {
        return Err("更新地址必须使用 HTTPS".to_string());
    }

    let response = state
        .http_client()
        .await?
        .current(url.as_str())
        .await
        .get(url)
        .header(
            USER_AGENT,
            format!("Codey/{} update-check", env!("CARGO_PKG_VERSION")),
        )
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|error| format!("检查更新失败：{error}"))?
        .error_for_status()
        .map_err(|error| format!("更新地址返回异常：{error}"))?;
    if response.url().scheme() != "https" {
        return Err("更新地址重定向到了非 HTTPS 地址".to_string());
    }

    let body = crate::http_response::read_bounded_body(
        response,
        MAX_UPDATE_MANIFEST_BYTES,
        "更新清单响应",
    )
    .await
    .map_err(|error| format!("读取更新清单失败：{error:#}"))?;
    let manifest = serde_json::from_slice::<UpdateManifest>(&body)
        .map_err(|error| format!("更新清单格式无效：{error}"))?;
    Ok(manifest)
}

pub(super) fn assess_update_manifest(
    current_version: &str,
    manifest: &UpdateManifest,
) -> Result<UpdateCheck, String> {
    if manifest.schema_version != 1 {
        return Err(format!("不支持的更新清单版本：{}", manifest.schema_version));
    }
    if manifest.tag != format!("v{}", manifest.version) {
        return Err("更新清单的版本和标签不一致".to_string());
    }
    if manifest.assets.is_empty() {
        return Err("更新清单没有可下载的安装包".to_string());
    }
    for asset in &manifest.assets {
        validate_update_asset(asset)?;
    }

    let current =
        Version::parse(current_version).map_err(|error| format!("当前版本格式无效：{error}"))?;
    let latest = Version::parse(&manifest.version)
        .map_err(|error| format!("更新清单版本格式无效：{error}"))?;
    Ok(UpdateCheck {
        current_version: current.to_string(),
        latest_version: latest.to_string(),
        update_available: latest > current,
        selected_asset: selected_update_asset(&manifest.assets).map(|asset| asset_info(&asset)),
        release_notes: manifest.release_notes.clone(),
    })
}

fn validate_update_asset(asset: &UpdateManifestAsset) -> Result<(), String> {
    validate_update_asset_fields(
        &asset.platform,
        &asset.arch,
        &asset.package_type,
        &asset.file_name,
        &asset.url,
        &asset.sha256,
        asset.size,
    )
}

pub(super) fn current_update_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        std::env::consts::OS
    }
}

pub(super) fn current_update_arch() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        std::env::consts::ARCH
    }
}

fn installable_package_priority(asset: &UpdateManifestAsset) -> Option<u8> {
    match (
        current_update_platform(),
        asset.package_type.trim().to_ascii_lowercase().as_str(),
    ) {
        ("windows", "nsis") => Some(0),
        ("macos", "app-zip") => Some(0),
        _ => None,
    }
}

fn selected_update_asset(assets: &[UpdateManifestAsset]) -> Option<UpdateManifestAsset> {
    let platform = current_update_platform();
    let arch = current_update_arch();
    assets
        .iter()
        .filter_map(|asset| {
            if !asset.platform.eq_ignore_ascii_case(platform)
                || !asset.arch.eq_ignore_ascii_case(arch)
            {
                return None;
            }
            installable_package_priority(asset).map(|priority| (priority, asset))
        })
        .min_by_key(|(priority, _)| *priority)
        .map(|(_, asset)| asset.clone())
}

fn asset_info(asset: &UpdateManifestAsset) -> UpdateAssetInfo {
    UpdateAssetInfo {
        platform: asset.platform.clone(),
        arch: asset.arch.clone(),
        package_type: asset.package_type.clone(),
        file_name: asset.file_name.clone(),
        url: asset.url.clone(),
        sha256: asset.sha256.clone(),
        size: asset.size,
    }
}

fn update_download_dir(store: &ConfigStore) -> Result<PathBuf, String> {
    let parent = store
        .path()
        .parent()
        .ok_or_else(|| "Codey 配置路径无父目录，无法创建更新缓存".to_string())?;
    Ok(parent.join("updates"))
}

static ACTIVE_UPDATE_DOWNLOADS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashSet<PathBuf>>,
> = std::sync::OnceLock::new();

fn active_update_downloads_set() -> &'static std::sync::Mutex<std::collections::HashSet<PathBuf>> {
    ACTIVE_UPDATE_DOWNLOADS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

struct ActiveUpdateDownloadGuard(PathBuf);

impl ActiveUpdateDownloadGuard {
    fn enter(destination: &Path) -> Result<Self, String> {
        let key = download_key(destination);
        let mut set = active_update_downloads_set()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !set.insert(key.clone()) {
            return Err("该版本的安装包正在下载中".to_string());
        }
        Ok(Self(key))
    }
}

fn download_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(name) = path.file_name().and_then(|value| value.to_str()) {
        return path.with_file_name(name.to_lowercase());
    }
    path.to_path_buf()
}

impl Drop for ActiveUpdateDownloadGuard {
    fn drop(&mut self) {
        active_update_downloads_set()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.0);
    }
}

pub(crate) fn is_update_path_actively_downloading(path: &Path) -> bool {
    let set = active_update_downloads_set()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // A version directory remains protected until its last asset is finished.
    set.contains(&download_key(path)) || set.iter().any(|asset| asset.parent() == Some(path))
}

async fn download_update_asset(
    client: &reqwest::Client,
    destination: &Path,
    asset: &UpdateAssetInfo,
) -> Result<(), String> {
    let url = reqwest::Url::parse(&asset.url)
        .map_err(|_| format!("安装包地址无效：{}", asset.file_name))?;
    let directory = destination.parent().ok_or("更新缓存路径无效")?;
    tokio::fs::create_dir_all(directory)
        .await
        .map_err(|error| format!("创建更新缓存目录失败：{error}"))?;

    let response = client
        .get(url)
        .header(
            USER_AGENT,
            format!("Codey/{} update-download", env!("CARGO_PKG_VERSION")),
        )
        .timeout(Duration::from_secs(300))
        .send()
        .await
        .map_err(|error| format!("下载更新失败：{error}"))?
        .error_for_status()
        .map_err(|error| format!("下载安装包失败：{error}"))?;
    if response.url().scheme() != "https" {
        return Err("安装包地址重定向到了非 HTTPS 地址".to_string());
    }

    let (std_file, temporary) = new_update_temp(directory)?;
    std_file
        .try_lock()
        .map_err(|error| format!("锁定更新缓存文件失败：{error}"))?;
    let mut file = tokio::fs::File::from_std(std_file);
    let mut stream = response.bytes_stream();
    let mut hasher = Sha256::new();
    let mut bytes_written = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("读取更新下载数据失败：{error}"))?;
        bytes_written += chunk.len() as u64;
        if bytes_written > asset.size {
            return Err("下载的安装包大小超过更新清单声明".to_string());
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|error| format!("写入更新缓存文件失败：{error}"))?;
    }
    file.flush()
        .await
        .map_err(|error| format!("刷新更新缓存文件失败：{error}"))?;
    file.sync_all()
        .await
        .map_err(|error| format!("同步更新缓存文件失败：{error}"))?;
    drop(file);
    persist_verified_download(
        temporary,
        destination,
        asset,
        bytes_written,
        &format!("{:x}", hasher.finalize()),
    )
}

fn new_update_temp(directory: &Path) -> Result<(std::fs::File, tempfile::TempPath), String> {
    tempfile::Builder::new()
        .prefix(".codey-")
        .suffix(".download")
        .tempfile_in(directory)
        .map(|file| file.into_parts())
        .map_err(|error| format!("创建更新缓存文件失败：{error}"))
}

fn persist_verified_download(
    temporary: tempfile::TempPath,
    destination: &Path,
    asset: &UpdateAssetInfo,
    bytes_written: u64,
    actual_sha256: &str,
) -> Result<(), String> {
    if bytes_written != asset.size {
        return Err(format!(
            "安装包大小不一致：期望 {} 字节，实际 {} 字节",
            asset.size, bytes_written
        ));
    }
    if !actual_sha256.eq_ignore_ascii_case(&asset.sha256) {
        return Err("安装包 SHA-256 校验失败".to_string());
    }
    // Same-directory atomic replacement. TempPath cleans up on failure and cancellation.
    temporary
        .persist(destination)
        .map_err(|error| format!("保存更新安装包失败：{error}"))
}

fn validate_update_asset_info(asset: &UpdateAssetInfo) -> Result<(), String> {
    validate_update_asset_fields(
        &asset.platform,
        &asset.arch,
        &asset.package_type,
        &asset.file_name,
        &asset.url,
        &asset.sha256,
        asset.size,
    )
}

fn validate_update_asset_fields(
    platform: &str,
    arch: &str,
    package_type: &str,
    file_name: &str,
    url: &str,
    sha256: &str,
    size: u64,
) -> Result<(), String> {
    if platform.trim().is_empty()
        || arch.trim().is_empty()
        || package_type.trim().is_empty()
        || file_name.trim().is_empty()
        || size == 0
    {
        return Err("更新清单包含不完整的安装包信息".to_string());
    }
    if file_name.contains(['/', '\\']) || Path::new(file_name).components().count() != 1 {
        return Err(format!("安装包文件名无效：{file_name}"));
    }
    let url = reqwest::Url::parse(url).map_err(|_| format!("安装包地址无效：{file_name}"))?;
    if url.scheme() != "https" {
        return Err(format!("安装包地址必须使用 HTTPS：{file_name}"));
    }
    if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(format!("安装包 SHA-256 无效：{file_name}"));
    }
    Ok(())
}

fn validate_downloaded_update_path(
    store: &ConfigStore,
    file_path: &str,
) -> Result<PathBuf, String> {
    let path = PathBuf::from(file_path);
    if !path.is_absolute() {
        return Err("更新安装包路径必须是绝对路径".to_string());
    }
    let root = update_download_dir(store)?
        .canonicalize()
        .map_err(|error| format!("读取更新缓存目录失败：{error}"))?;
    let canonical = path
        .canonicalize()
        .map_err(|error| format!("读取更新安装包失败：{error}"))?;
    if !canonical.starts_with(&root) {
        return Err("只能安装 Codey 下载缓存中的更新包".to_string());
    }
    if !canonical.is_file() {
        return Err("更新安装包路径必须指向文件".to_string());
    }
    Ok(canonical)
}

async fn verify_downloaded_update(
    store: &ConfigStore,
    file_path: &str,
    expected_update: &UpdateCheck,
) -> Result<VerifiedDownloadedUpdate, String> {
    if !expected_update.update_available {
        return Err("当前没有可安装的更新".to_string());
    }
    let asset = expected_update
        .selected_asset
        .as_ref()
        .ok_or_else(|| "没有适用于当前系统的可安装更新包".to_string())?;
    validate_update_asset_info(asset)?;
    let version = Version::parse(&expected_update.latest_version)
        .map_err(|error| format!("待安装更新版本无效：{error}"))?;
    let update_path = validate_downloaded_update_path(store, file_path)?;
    let expected_directory = update_download_dir(store)?
        .join(format!("v{version}"))
        .canonicalize()
        .map_err(|error| format!("读取预期更新缓存目录失败：{error}"))?;
    let expected_path = expected_directory.join(&asset.file_name);
    if update_path != expected_path {
        return Err("更新安装包与最近下载的版本不匹配，请重新下载".to_string());
    }

    let metadata = tokio::fs::metadata(&update_path)
        .await
        .map_err(|error| format!("读取更新安装包信息失败：{error}"))?;
    if metadata.len() != asset.size {
        return Err(format!(
            "安装前校验失败：安装包大小应为 {} 字节，实际为 {} 字节",
            asset.size,
            metadata.len()
        ));
    }

    // The cache can be modified after the original download completed. Hash
    // the final on-disk bytes again immediately before launching the installer.
    let mut file = tokio::fs::File::open(&update_path)
        .await
        .map_err(|error| format!("打开更新安装包失败：{error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    let mut bytes_read = 0u64;
    loop {
        let read = file
            .read(&mut buffer)
            .await
            .map_err(|error| format!("安装前读取更新安装包失败：{error}"))?;
        if read == 0 {
            break;
        }
        bytes_read = bytes_read.saturating_add(read as u64);
        if bytes_read > asset.size {
            return Err("安装前校验失败：安装包大小超过更新清单声明".to_string());
        }
        hasher.update(&buffer[..read]);
    }
    if bytes_read != asset.size {
        return Err(format!(
            "安装前校验失败：安装包大小应为 {} 字节，实际为 {} 字节",
            asset.size, bytes_read
        ));
    }
    let actual_sha256 = format!("{:x}", hasher.finalize());
    if !actual_sha256.eq_ignore_ascii_case(&asset.sha256) {
        return Err("安装前校验失败：安装包 SHA-256 不匹配，请重新下载".to_string());
    }
    Ok(VerifiedDownloadedUpdate {
        path: update_path,
        asset: asset.clone(),
    })
}

#[cfg(target_os = "windows")]
fn spawn_update_installer(update_path: &Path, asset: &UpdateAssetInfo) -> Result<(), String> {
    crate::update_helper::spawn_update_installer(update_path, asset.size, &asset.sha256)
}

#[cfg(target_os = "macos")]
fn spawn_update_installer(update_path: &Path, asset: &UpdateAssetInfo) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    if !update_path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("zip"))
    {
        return Err("macOS 更新安装包必须是 .zip".to_string());
    }
    let app_bundle = current_macos_app_bundle()
        .ok_or_else(|| "当前 Codey 不是从 .app 包运行，无法自动替换".to_string())?;
    let update_dir = update_path
        .parent()
        .ok_or_else(|| "更新安装包路径无父目录".to_string())?;
    let log = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(update_dir.join("install-codey-update.log"))
        .map_err(|error| format!("打开更新安装日志失败：{error}"))?;
    // 安装脚本要在旧版退出后继续运行，不能依赖旧进程组和它的标准流。
    std::process::Command::new("/bin/sh")
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(log)
        .arg("-c")
        .arg(include_str!("../../resources/install-codey-update.sh"))
        .arg("install-codey-update")
        .arg(std::process::id().to_string())
        .arg(update_path)
        .arg(app_bundle)
        .arg(asset.size.to_string())
        .arg(&asset.sha256)
        .spawn()
        .map_err(|error| format!("启动更新安装脚本失败：{error}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn current_macos_app_bundle() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()?
        .ancestors()
        .find(|path| path.extension().and_then(|value| value.to_str()) == Some("app"))
        .map(Path::to_path_buf)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn spawn_update_installer(_update_path: &Path, _asset: &UpdateAssetInfo) -> Result<(), String> {
    Err("当前平台暂不支持自动安装更新".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_asset() -> UpdateManifestAsset {
        UpdateManifestAsset {
            platform: current_update_platform().to_string(),
            arch: current_update_arch().to_string(),
            package_type: if cfg!(target_os = "windows") {
                "nsis"
            } else if cfg!(target_os = "macos") {
                "app-zip"
            } else {
                "unsupported"
            }
            .to_string(),
            file_name: "codey-update.pkg".to_string(),
            url: "https://updates.example.test/codey-update.pkg".to_string(),
            sha256: "a".repeat(64),
            size: 42,
        }
    }

    fn valid_manifest(version: &str) -> UpdateManifest {
        UpdateManifest {
            schema_version: 1,
            version: version.to_string(),
            tag: format!("v{version}"),
            release_notes: None,
            assets: vec![valid_asset()],
        }
    }

    #[test]
    fn update_download_guard_excludes_duplicates_and_keeps_shared_directory_active() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("v1.2.3");
        let first = dir.join("package.exe");
        let second = dir.join("package.zip");
        let guard = ActiveUpdateDownloadGuard::enter(&first).unwrap();
        assert!(ActiveUpdateDownloadGuard::enter(&first).is_err());
        #[cfg(windows)]
        assert!(ActiveUpdateDownloadGuard::enter(&dir.join("PACKAGE.EXE")).is_err());
        assert!(is_update_path_actively_downloading(&first));
        let other = ActiveUpdateDownloadGuard::enter(&second).unwrap();
        drop(guard);
        assert!(!is_update_path_actively_downloading(&first));
        assert!(is_update_path_actively_downloading(&dir));
        drop(other);
        assert!(!is_update_path_actively_downloading(&dir));
        assert!(ActiveUpdateDownloadGuard::enter(&first).is_ok());
    }

    #[test]
    fn update_download_only_replaces_destination_after_verification() {
        let root = tempfile::tempdir().unwrap();
        let destination = root.path().join("package.exe");
        std::fs::write(&destination, b"previous").unwrap();
        let mut asset = asset_info(&valid_asset());
        asset.size = 3;
        asset.sha256 = crate::fs_util::sha256_hex(b"new");
        let (_, first) = new_update_temp(root.path()).unwrap();
        let (_, second) = new_update_temp(root.path()).unwrap();
        let first_path = first.to_path_buf();
        assert_ne!(first_path, second.to_path_buf());
        std::fs::write(&first, b"bad").unwrap();
        assert!(
            persist_verified_download(
                first,
                &destination,
                &asset,
                3,
                &crate::fs_util::sha256_hex(b"bad")
            )
            .is_err()
        );
        assert!(!first_path.exists());
        assert_eq!(std::fs::read(&destination).unwrap(), b"previous");
        std::fs::write(&second, b"new").unwrap();
        persist_verified_download(second, &destination, &asset, 3, &asset.sha256).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"new");
    }

    fn install_check(version: &str, file_name: &str, contents: &[u8]) -> UpdateCheck {
        let mut asset = asset_info(&valid_asset());
        asset.file_name = file_name.to_string();
        asset.size = contents.len() as u64;
        asset.sha256 = crate::fs_util::sha256_hex(contents);
        UpdateCheck {
            current_version: "1.0.0".to_string(),
            latest_version: version.to_string(),
            update_available: true,
            selected_asset: Some(asset),
            release_notes: None,
        }
    }

    #[test]
    fn update_manifest_validation_rejects_invalid_security_fields() {
        let mut manifest = valid_manifest("2.0.0");
        assert!(
            assess_update_manifest("1.0.0", &manifest)
                .unwrap()
                .update_available
        );

        manifest.tag = "v1.0.0".to_string();
        assert!(
            assess_update_manifest("1.0.0", &manifest)
                .unwrap_err()
                .contains("版本和标签不一致")
        );

        manifest = valid_manifest("2.0.0");
        manifest.assets[0].sha256 = "not-a-sha".to_string();
        assert!(
            assess_update_manifest("1.0.0", &manifest)
                .unwrap_err()
                .contains("SHA-256")
        );

        manifest = valid_manifest("2.0.0");
        manifest.assets[0].file_name = "../escape.pkg".to_string();
        assert!(
            assess_update_manifest("1.0.0", &manifest)
                .unwrap_err()
                .contains("文件名无效")
        );
    }

    #[test]
    fn update_manifest_equal_version_is_not_available() {
        let check = assess_update_manifest("2.0.0", &valid_manifest("2.0.0")).unwrap();

        assert!(!check.update_available);
        assert_eq!(check.current_version, "2.0.0");
        assert_eq!(check.latest_version, "2.0.0");
    }

    #[test]
    fn update_candidate_cache_obeys_url_and_ttl() {
        let checked_at = Instant::now();
        let candidate = UpdateCandidate {
            check: assess_update_manifest("1.0.0", &valid_manifest("2.0.0")).unwrap(),
        };
        let cached = CachedUpdateCandidate {
            manifest_url: "https://updates.example.test/manifest.json".to_string(),
            candidate: candidate.clone(),
            checked_at,
        };

        assert_eq!(
            reusable_update_candidate(
                Some(&cached),
                "https://updates.example.test/manifest.json",
                checked_at + UPDATE_CHECK_CACHE_TTL - Duration::from_millis(1),
                UPDATE_CHECK_CACHE_TTL,
            )
            .unwrap()
            .check,
            candidate.check,
        );
        assert!(
            reusable_update_candidate(
                Some(&cached),
                "https://updates.example.test/manifest.json",
                checked_at + UPDATE_CHECK_CACHE_TTL,
                UPDATE_CHECK_CACHE_TTL,
            )
            .is_none()
        );
        assert!(
            reusable_update_candidate(
                Some(&cached),
                "https://mirror.example.test/manifest.json",
                checked_at,
                UPDATE_DOWNLOAD_CACHE_TTL,
            )
            .is_none()
        );
        assert!(
            reusable_update_candidate(
                Some(&cached),
                "https://updates.example.test/manifest.json",
                checked_at,
                Duration::ZERO,
            )
            .is_none()
        );
    }

    #[tokio::test]
    async fn manual_update_check_bypasses_fresh_cache() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState {
            store: ConfigStore::new(directory.path().join("config.json")),
            ..AppState::default()
        });
        // 非 HTTPS 地址让重新获取在校验阶段失败，避免测试依赖外部网络。
        let manifest_url = "http://updates.example.test/manifest.json";
        {
            let mut config = state.config.write().await;
            config.codey_update_policy = crate::config::CodeyUpdatePolicy::Stable;
            config.update_manifest_url = manifest_url.to_string();
        }
        let check = assess_update_manifest("1.0.0", &valid_manifest("2.0.0")).unwrap();
        *state.update_candidate_cache.lock().await = Some(CachedUpdateCandidate {
            manifest_url: format!("stable:{manifest_url}"),
            candidate: UpdateCandidate {
                check: check.clone(),
            },
            checked_at: Instant::now(),
        });

        for args in [json!({}), json!({ "forceRefresh": false })] {
            assert_eq!(
                invoke(&state, "check_for_updates", &args).await.unwrap(),
                serde_json::to_value(&check).unwrap(),
            );
        }
        let error = invoke(
            &state,
            "check_for_updates",
            &json!({ "forceRefresh": true }),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "更新地址必须使用 HTTPS");
        state.config.write().await.codey_update_policy =
            crate::config::CodeyUpdatePolicy::Experimental;
        assert_eq!(
            check_for_updates(&state, false, false).await.unwrap_err(),
            "更新地址必须使用 HTTPS"
        );
    }

    #[tokio::test]
    async fn disabled_policy_stops_automatic_updates_before_network() {
        let state = Arc::new(AppState::default());
        state.config.write().await.codey_update_policy = crate::config::CodeyUpdatePolicy::Off;
        for refresh in [false, true] {
            assert!(
                check_for_updates(&state, refresh, false)
                    .await
                    .unwrap_err()
                    .contains("自动检查")
            );
        }
        let candidate = UpdateCandidate {
            check: assess_update_manifest("1.0.0", &valid_manifest("2.0.0")).unwrap(),
        };
        assert!(
            download_update_candidate(&state, &candidate)
                .await
                .unwrap_err()
                .contains("自动检查")
        );
        assert!(
            resolve_expected_update(&state, UpdateRequestMode::Automatic)
                .await
                .unwrap_err()
                .contains("自动检查")
        );
        assert!(
            start_downloaded_update(&state, "unused")
                .await
                .unwrap_err()
                .contains("自动检查")
        );
    }

    #[tokio::test]
    async fn disabled_policy_allows_manual_stable_checks_downloads_and_install_validation() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState {
            store: ConfigStore::new(directory.path().join("config.json")),
            ..AppState::default()
        });
        let manifest_url = "http://updates.example.test/manifest.json";
        {
            let mut config = state.config.write().await;
            config.codey_update_policy = crate::config::CodeyUpdatePolicy::Off;
            config.update_manifest_url = manifest_url.to_string();
        }
        let check = install_check("2.0.0", "codey-update.pkg", b"verified");
        *state.update_candidate_cache.lock().await = Some(CachedUpdateCandidate {
            manifest_url: format!("stable:{manifest_url}"),
            candidate: UpdateCandidate {
                check: check.clone(),
            },
            checked_at: Instant::now(),
        });
        *state.available_update.write().await = Some(check.clone());
        assert_eq!(
            invoke(&state, "check_for_updates", &json!({"manual": true}))
                .await
                .unwrap(),
            serde_json::to_value(&check).unwrap()
        );
        assert_eq!(
            resolve_expected_update(&state, UpdateRequestMode::Manual)
                .await
                .unwrap(),
            check
        );
        assert_eq!(
            invoke(
                &state,
                "check_for_updates",
                &json!({"manual": true, "forceRefresh": true})
            )
            .await
            .unwrap_err(),
            "更新地址必须使用 HTTPS"
        );
        assert_eq!(
            download_update(&state, &json!({})).await.unwrap_err(),
            "更新目标已变化，请重新检查并确认更新"
        );
        assert!(
            start_downloaded_update_with_mode(&state, "relative.pkg", UpdateRequestMode::Manual)
                .await
                .unwrap_err()
                .contains("绝对路径")
        );
    }

    #[tokio::test]
    async fn disabled_policy_rejects_manual_prerelease_downloads_and_install_validation() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState {
            store: ConfigStore::new(directory.path().join("config.json")),
            ..AppState::default()
        });
        {
            let mut config = state.config.write().await;
            config.codey_update_policy = crate::config::CodeyUpdatePolicy::Off;
        }
        let candidate = UpdateCandidate {
            check: install_check("2.0.0-beta.1", "codey-update.pkg", b"verified"),
        };
        *state.available_update.write().await = Some(candidate.check.clone());
        assert_eq!(
            download_update_candidate_with_mode(&state, &candidate, UpdateRequestMode::Manual)
                .await
                .unwrap_err(),
            "更新目标不符合当前更新策略"
        );
        assert_eq!(
            resolve_expected_update(&state, UpdateRequestMode::Manual)
                .await
                .unwrap_err(),
            "更新目标不符合当前更新策略"
        );
    }

    #[test]
    fn stable_policy_filters_prereleases_but_experimental_allows_both() {
        use crate::config::CodeyUpdatePolicy::{Experimental, Stable};
        let beta = assess_update_manifest("1.0.0", &valid_manifest("2.0.0-beta.1")).unwrap();
        assert!(
            !filter_update_policy(beta.clone(), Stable)
                .unwrap()
                .update_available
        );
        assert!(
            filter_update_policy(beta, Experimental)
                .unwrap()
                .update_available
        );
        let stable = assess_update_manifest("2.0.0-beta.2", &valid_manifest("2.0.0")).unwrap();
        assert!(
            filter_update_policy(stable.clone(), Stable)
                .unwrap()
                .update_available
        );
        assert!(
            filter_update_policy(stable, Experimental)
                .unwrap()
                .update_available
        );
    }

    #[test]
    fn downloaded_update_path_must_be_a_file_inside_the_cache() {
        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(directory.path().join("config.json"));
        let update_root = directory.path().join("updates");
        let version_dir = update_root.join("v2.0.0");
        std::fs::create_dir_all(&version_dir).unwrap();
        let update = version_dir.join("codey-update.pkg");
        std::fs::write(&update, b"verified").unwrap();
        let outside = directory.path().join("outside.pkg");
        std::fs::write(&outside, b"outside").unwrap();

        assert_eq!(
            validate_downloaded_update_path(&store, update.to_str().unwrap()).unwrap(),
            update.canonicalize().unwrap()
        );
        assert!(
            validate_downloaded_update_path(&store, "relative.pkg")
                .unwrap_err()
                .contains("绝对路径")
        );
        assert!(
            validate_downloaded_update_path(&store, outside.to_str().unwrap())
                .unwrap_err()
                .contains("下载缓存")
        );
        assert!(
            validate_downloaded_update_path(&store, version_dir.to_str().unwrap())
                .unwrap_err()
                .contains("必须指向文件")
        );
    }

    #[tokio::test]
    async fn downloaded_update_is_reverified_immediately_before_install() {
        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(directory.path().join("config.json"));
        let version_dir = directory.path().join("updates/v2.0.0");
        std::fs::create_dir_all(&version_dir).unwrap();
        let update = version_dir.join("codey-update.pkg");
        let original = b"verified";
        std::fs::write(&update, original).unwrap();
        let check = install_check("2.0.0", "codey-update.pkg", original);

        assert_eq!(
            verify_downloaded_update(&store, update.to_str().unwrap(), &check)
                .await
                .unwrap()
                .path,
            update.canonicalize().unwrap()
        );

        // Keep the byte length unchanged so the digest check, rather than only
        // the metadata check, proves that replacement is rejected.
        std::fs::write(&update, b"tampered").unwrap();
        assert!(
            verify_downloaded_update(&store, update.to_str().unwrap(), &check)
                .await
                .unwrap_err()
                .contains("SHA-256")
        );
    }

    #[tokio::test]
    async fn downloaded_update_must_match_the_selected_version_and_file_name() {
        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(directory.path().join("config.json"));
        let version_dir = directory.path().join("updates/v2.0.0");
        std::fs::create_dir_all(&version_dir).unwrap();
        let unexpected = version_dir.join("other.pkg");
        let contents = b"verified";
        std::fs::write(&unexpected, contents).unwrap();
        let check = install_check("2.0.0", "codey-update.pkg", contents);

        assert!(
            verify_downloaded_update(&store, unexpected.to_str().unwrap(), &check)
                .await
                .unwrap_err()
                .contains("最近下载的版本")
        );
    }

    #[tokio::test]
    async fn downloaded_update_requires_a_current_valid_candidate() {
        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(directory.path().join("config.json"));
        let mut check = install_check("2.0.0", "codey-update.pkg", b"verified");

        check.update_available = false;
        assert!(
            verify_downloaded_update(&store, "unused", &check)
                .await
                .unwrap_err()
                .contains("没有可安装")
        );

        check.update_available = true;
        check.selected_asset = None;
        assert!(
            verify_downloaded_update(&store, "unused", &check)
                .await
                .unwrap_err()
                .contains("适用于当前系统")
        );

        check = install_check("not-a-version", "codey-update.pkg", b"verified");
        assert!(
            verify_downloaded_update(&store, "unused", &check)
                .await
                .unwrap_err()
                .contains("版本无效")
        );
    }

    #[cfg(unix)]
    #[test]
    fn downloaded_update_path_rejects_symlinks_that_escape_the_cache() {
        use std::os::unix::fs::symlink;

        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(directory.path().join("config.json"));
        let update_root = directory.path().join("updates");
        std::fs::create_dir_all(&update_root).unwrap();
        let outside = directory.path().join("outside.pkg");
        std::fs::write(&outside, b"outside").unwrap();
        let link = update_root.join("linked.pkg");
        symlink(&outside, &link).unwrap();

        assert!(
            validate_downloaded_update_path(&store, link.to_str().unwrap())
                .unwrap_err()
                .contains("下载缓存")
        );
    }

    #[tokio::test]
    async fn update_install_report_supports_non_destructive_peek_and_single_consume() {
        let directory = tempfile::tempdir().unwrap();
        let config_path = directory.path().join("config.json");
        let state = Arc::new(AppState {
            store: ConfigStore::new(config_path.clone()),
            ..AppState::default()
        });
        let report = crate::update_helper::UpdateInstallReport {
            version: "1.2.0".to_string(),
            status: "failed".to_string(),
            message: "磁盘空间不足".to_string(),
            written_at: crate::update_helper::current_unix_timestamp(),
        };
        crate::update_helper::write_update_install_report(&config_path, &report);

        for _ in 0..2 {
            let peeked = invoke(
                &state,
                "update_install_report",
                &json!({ "consume": false }),
            )
            .await
            .unwrap();
            assert_eq!(peeked["version"], "1.2.0");
            assert_eq!(peeked["status"], "failed");
            assert_eq!(peeked["message"], "磁盘空间不足");
        }
        assert!(crate::update_helper::update_install_report_path(&config_path).is_file());

        let consumed = invoke(&state, "update_install_report", &json!({ "consume": true }))
            .await
            .unwrap();
        assert_eq!(consumed["version"], "1.2.0");
        assert!(!crate::update_helper::update_install_report_path(&config_path).is_file());

        let after_consume = invoke(&state, "update_install_report", &json!({}))
            .await
            .unwrap();
        assert_eq!(after_consume, Value::Null);

        // 默认未传 consume 时同样按一次性消费语义清理。
        crate::update_helper::write_update_install_report(&config_path, &report);
        let default_consumed = invoke(&state, "update_install_report", &json!({}))
            .await
            .unwrap();
        assert_eq!(default_consumed["version"], "1.2.0");
        assert!(!crate::update_helper::update_install_report_path(&config_path).is_file());
    }
}
