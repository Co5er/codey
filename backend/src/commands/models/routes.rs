use super::*;

pub async fn set_route_enabled(
    state: &Arc<AppState>,
    route_id: String,
    enabled: bool,
    expected_revision: u64,
) -> Result<Value, String> {
    let config_write_guard = state.config_write_lock.lock().await;
    let previous = state.config.read().await.clone();
    let mut config =
        config_after_route_enabled_change(&previous, route_id.trim(), enabled, expected_revision)?;
    let model_state = current_model_state_async(&config).await?;
    if config.subagent_optimization {
        reconcile_subagent_models_for_mode(&mut config, &model_state);
        config = config.normalize();
    }
    // 启停只保存线路及其模型依赖，不重新配置通知、日志保护等无关功能。
    let config =
        save_config_with_route_speed_changes(state, &previous, config, codex_home()).await?;
    *state.config.write().await = config.clone();
    let hot_reload = ModelHotReloadOutcome::queued(state, true);
    drop(config_write_guard);
    let subagent_hot_reload = SubagentHotReloadOutcome::default();
    let restart_required = runtime_config_requires_restart(state, &config).await;
    Ok(add_subagent_hot_reload_to_response(
        hot_reload.add_to_response(json!({
            "status": "ok",
            "config": redacted_config(&config),
            "providerStatus": codex_provider::status_from_config(&config),
            "modelState": model_state,
            "restartRequired": restart_required,
        })),
        subagent_hot_reload,
    ))
}

pub(crate) fn config_after_route_enabled_change(
    previous: &CodeyConfig,
    route_id: &str,
    enabled: bool,
    expected_revision: u64,
) -> Result<CodeyConfig, String> {
    ensure_local_route_config_writable(previous)?;
    ensure_route_revision(previous, expected_revision)?;
    let profile_index = previous
        .profiles
        .iter()
        .position(|profile| profile.id == route_id)
        .ok_or_else(|| "找不到要更新的线路".to_string())?;
    let profile = &previous.profiles[profile_index];
    if enabled && profile.official_account && !previous.official_route_usable(profile) {
        return Err("当前官方账号线路没有可用的登录态，无法启用".to_string());
    }
    let mut config = previous.clone();
    config.remember_model_aliases();
    config.profiles[profile_index].enabled = enabled;
    config = config.normalize();
    validate_provider_profiles(&config.profiles)?;
    config.settings_revision = previous.settings_revision.saturating_add(1);
    Ok(config)
}

pub async fn reorder_route_models(
    state: &Arc<AppState>,
    route_id: String,
    requested_models: Vec<String>,
    expected_revision: u64,
) -> Result<Value, String> {
    validate_requested_model_list_bounds("线路模型", &requested_models)?;
    let config_write_guard = state.config_write_lock.lock().await;
    let previous = state.config.read().await.clone();
    let config = config_with_reordered_route_models(
        &previous,
        route_id.trim(),
        &requested_models,
        expected_revision,
    )?;
    let model_state = current_model_state_async(&config).await?;
    // 只改模型顺序，成员、默认模型和子代理绑定都不变，直接落盘并推送目录。
    let config = save_config_to_store(state, config).await?;
    *state.config.write().await = config.clone();
    let hot_reload = ModelHotReloadOutcome::queued(state, true);
    drop(config_write_guard);
    let restart_required = runtime_config_requires_restart(state, &config).await;
    Ok(hot_reload.add_to_response(json!({
        "status": "ok",
        "config": redacted_config(&config),
        "modelState": model_state,
        "restartRequired": restart_required,
    })))
}

/// 线路内模型顺序以保存的启用列表为准。请求必须是当前启用模型的一个排列，
/// 不能借调整顺序增删模型。
pub(crate) fn config_with_reordered_route_models(
    previous: &CodeyConfig,
    route_id: &str,
    requested_models: &[String],
    expected_revision: u64,
) -> Result<CodeyConfig, String> {
    ensure_local_route_config_writable(previous)?;
    ensure_route_revision(previous, expected_revision)?;
    let profile = previous
        .profiles
        .iter()
        .find(|profile| profile.id == route_id)
        .ok_or_else(|| "找不到要调整模型顺序的线路".to_string())?;
    if profile.official_account && !previous.official_route_usable(profile) {
        return Err("当前线路不是本次登录可用的官方账号线路".to_string());
    }
    let provider_id = profile.provider_id().to_string();
    let current_models = if profile.official_account {
        previous.enabled_official_route_models(&provider_id)
    } else {
        previous.enabled_route_models(&provider_id)
    };
    let current_by_key = current_models
        .iter()
        .map(|model| (model_id::key(model), model.as_str()))
        .collect::<std::collections::HashMap<_, _>>();
    let mut ordered = Vec::with_capacity(current_models.len());
    let mut seen = HashSet::new();
    for model in requested_models
        .iter()
        .map(|model| model.trim())
        .filter(|model| !model.is_empty())
    {
        let key = model_id::key(model);
        let Some(canonical) = current_by_key.get(key.as_str()) else {
            return Err(format!("模型 {model} 不属于该线路，无法调整顺序"));
        };
        if seen.insert(key) {
            ordered.push((*canonical).to_string());
        }
    }
    if ordered.len() != current_models.len() {
        return Err("线路模型列表已变化，请重新载入后再调整顺序".to_string());
    }
    let mut config = previous.clone();
    config
        .selected_models_by_provider
        .insert(provider_id, ordered);
    config = config.normalize();
    config.settings_revision = previous.settings_revision.saturating_add(1);
    Ok(config)
}

pub async fn delete_route(
    state: &Arc<AppState>,
    route_id: String,
    expected_revision: u64,
) -> Result<Value, String> {
    let _config_write_guard = state.config_write_lock.lock().await;
    let previous = state.config.read().await.clone();
    ensure_local_route_config_writable(&previous)?;
    ensure_route_revision(&previous, expected_revision)?;
    let route_id = route_id.trim();
    let config = config_after_route_deletion(&previous, route_id)?;
    let config =
        save_config_with_route_speed_changes(state, &previous, config, codex_home()).await?;
    *state.config.write().await = config.clone();
    let model_state = current_model_state_async(&config).await?;
    let hot_reload = ModelHotReloadOutcome::queued(state, true);
    drop(_config_write_guard);
    let subagent_hot_reload = SubagentHotReloadOutcome::default();
    let restart_required = runtime_config_requires_restart(state, &config).await;
    Ok(add_subagent_hot_reload_to_response(
        hot_reload.add_to_response(json!({
            "status":"ok",
            "config": redacted_config(&config),
            "providerStatus": codex_provider::status_from_config(&config),
            "modelState": model_state,
            "restartRequired": restart_required,
        })),
        subagent_hot_reload,
    ))
}

pub(crate) fn config_after_route_deletion(
    previous: &CodeyConfig,
    route_id: &str,
) -> Result<CodeyConfig, String> {
    // 每条官方线路都由官方账号列表派生，删除后仍会在下次派生时回来，因此统一
    // 引导用户去账号列表移除账号。
    if previous
        .profiles
        .iter()
        .any(|profile| profile.id == route_id && profile.official_account)
    {
        return Err("官方账号线路跟随账号列表自动生成，请在官方账号列表里移除该账号".to_string());
    }
    if previous.profiles.len() <= 1 {
        return Err("至少需要保留一条线路".to_string());
    }
    let removed_provider_id = previous
        .profiles
        .iter()
        .find(|profile| profile.id == route_id)
        .map(|profile| profile.provider_id().to_string())
        .ok_or_else(|| "找不到要删除的线路".to_string())?;
    let mut config = previous.clone();
    config
        .model_context_by_provider
        .remove(&removed_provider_id);
    config.remember_model_aliases();
    config
        .model_reasoning_efforts_by_provider
        .remove(&removed_provider_id);
    config.profiles.retain(|profile| profile.id != route_id);
    config
        .selected_models_by_provider
        .remove(&removed_provider_id);
    config
        .manual_third_party_models_by_provider
        .remove(&removed_provider_id);
    config
        .declared_official_models_by_provider
        .remove(&removed_provider_id);
    config
        .upstream_models_by_provider
        .remove(&removed_provider_id);
    config
        .upstream_speed_tiers_by_provider
        .remove(&removed_provider_id);
    if config.active_profile_id == route_id
        && let Some(first) = config.profiles.first()
    {
        config.active_profile_id = first.id.clone();
    }
    config = config.normalize();
    config.reconcile_after_route_removal(&removed_provider_id);
    config = config.normalize();
    validate_provider_profiles(&config.profiles)?;
    config.settings_revision = previous.settings_revision.saturating_add(1);
    Ok(config)
}

/// Account whose credentials should be used to list models for this official
/// route. Derived routes store the id on the profile; older routes only keep
/// it in the stable profile id. Plugin routes reuse the host login and have
/// neither.
pub(crate) fn official_models_account_id(profile: &ProviderProfile) -> Option<String> {
    let explicit = profile
        .official_account_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    if explicit.is_some() {
        return explicit;
    }
    let prefix = format!("{}-", crate::config::DERIVED_OFFICIAL_PROFILE_ID);
    profile
        .id
        .strip_prefix(&prefix)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

/// Models are listed from the account gateway. A plugin route's own URL is the
/// Responses endpoint, so it must not be used as the models base.
pub(crate) fn official_models_base_url(
    profile: &ProviderProfile,
    account_base_url: Option<&str>,
) -> String {
    let account_base_url = account_base_url
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(|url| url.trim_end_matches('/').to_string());
    if profile.plugin_owner_id.is_some() {
        return account_base_url
            .unwrap_or_else(|| crate::codex_config::CHATGPT_CODEX_BASE_URL.to_string());
    }
    // SIWC 目录只来自公开 API；账号保存的自定义网关是 Codex 平面的设置。
    if profile.official_siwc {
        return crate::official_accounts::SIWC_BASE_URL.to_string();
    }
    account_base_url.unwrap_or_else(|| crate::codex_provider::official_route_base_url(profile))
}

async fn official_models_account(
    state: &Arc<AppState>,
    profile: &ProviderProfile,
) -> Result<crate::official_accounts::OfficialAccountRecord, String> {
    if let Some(account_id) = official_models_account_id(profile) {
        return super::super::official_accounts::refresh_official_account_tokens(
            state,
            &account_id,
        )
        .await;
    }
    // 插件官方线路和升级前的单条官方线路都不带账号标识，模型列表跟随宿主当前
    // 的默认官方账号；没有存储账号时再读 Codex 自己的登录文件。
    if let Some(account_id) = super::super::header_official_account_id(state).await {
        return super::super::official_accounts::refresh_official_account_tokens(
            state,
            &account_id,
        )
        .await;
    }
    let home = codex_home().to_path_buf();
    tokio::task::spawn_blocking(move || {
        crate::official_accounts::OfficialAccountStore::read_codex_login(&home)
    })
    .await
    .map_err(|error| format!("读取 Codex 登录信息任务异常退出：{error}"))?
    .map_err(|error| format!("{error:#}"))?
    .ok_or_else(|| "官方账号线路缺少账号标识".to_string())
}

pub(crate) async fn fetch_official_route_models(
    state: &Arc<AppState>,
    profile: &ProviderProfile,
) -> Result<Vec<Value>, String> {
    let record = official_models_account(state, profile).await?;
    // SIWC 直连目录只反映公开 API 实际可用的模型：用 SIWC access token 打
    // `/v1/models`，不带 client_version 参数和 backend-api 专用请求头。
    let siwc = record
        .siwc
        .as_ref()
        .filter(|_| profile.official_siwc && record.siwc_active());
    let access_token = match siwc {
        Some(siwc) => siwc.access_token.trim().to_string(),
        None => record
            .auth
            .get("tokens")
            .and_then(|tokens| tokens.get("access_token"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(ToString::to_string)
            .ok_or_else(|| "官方账号登录信息缺少访问令牌".to_string())?,
    };
    if access_token.is_empty() {
        return Err("官方直连凭据缺少访问令牌".to_string());
    }
    // SIWC 凭据在 profile 标记之后失效时，目录跟随回落到 Codex 平面，
    // 不能把 Codex 令牌发给公开 API 的地址。
    let base_url = if siwc.is_some() {
        crate::official_accounts::SIWC_BASE_URL.to_string()
    } else {
        official_models_base_url(profile, record.base_url.as_deref())
    };
    let base_url = base_url.trim().trim_end_matches('/');
    let codex_app_path = state.config.read().await.codex_app_path.clone();
    let client_version = installed_codex_client_version(&codex_app_path);
    let endpoint = if siwc.is_some() {
        format!("{base_url}/models")
    } else {
        official_models_endpoint(base_url, client_version.as_deref())
    };
    let client = if profile.upstream_proxy.trim().is_empty() {
        state.http_client().await?.current(&endpoint).await
    } else {
        reqwest::Client::builder()
            .user_agent(format!("Codey/{}", env!("CARGO_PKG_VERSION")))
            .connect_timeout(std::time::Duration::from_secs(5))
            .proxy(
                reqwest::Proxy::all(profile.upstream_proxy.trim())
                    .map_err(|error| format!("官方线路的上游代理地址无效：{error}"))?,
            )
            .build()
            .map_err(|error| format!("创建官方模型请求客户端失败：{error}"))?
    };
    let mut request = client
        .get(endpoint)
        .timeout(std::time::Duration::from_secs(20))
        .header("accept", "application/json")
        .bearer_auth(access_token);
    if siwc.is_none() {
        request = request.header("user-agent", "codex_cli_rs");
        if let Some(chatgpt_account_id) = record.account_id.as_deref() {
            request = request.header("chatgpt-account-id", chatgpt_account_id);
        }
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("请求官方模型列表失败：{error}"))?;
    let status = response.status();
    let body =
        crate::http_response::read_bounded_body(response, 4 * 1024 * 1024, "官方模型列表响应")
            .await
            .map_err(|error| error.to_string())?;
    if !status.is_success() {
        // 401 说明直连凭据已被官方拒绝（撤销或轮换过期），标记后路由回落
        // 到 Codex 平面；限流等其他错误不动凭据状态。
        if siwc.is_some() && status == reqwest::StatusCode::UNAUTHORIZED {
            let store = state.official_accounts();
            let account_id = record.id.clone();
            if let Ok(Ok(true)) = tokio::task::spawn_blocking(move || {
                store.mark_siwc_invalid(&account_id, "官方直连凭据被官方拒绝，请重新授权")
            })
            .await
            {
                crate::official_accounts::notify_siwc_invalidated(&record.id);
            }
        }
        return Err(format!("官方模型列表接口返回 {status}"));
    }
    let payload: Value = serde_json::from_slice(&body)
        .map_err(|error| format!("官方模型列表响应格式无效：{error}"))?;
    let models = ["models", "data", "items"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(Value::as_array))
        .cloned()
        .unwrap_or_default()
        .into_iter()
        // SIWC 目录只接受 visibility=list 的条目；其它平面的目录不额外过滤。
        .filter(|model| {
            siwc.is_none()
                || model
                    .get("visibility")
                    .and_then(Value::as_str)
                    .is_none_or(|visibility| visibility == "list")
        })
        .filter(|model| {
            model
                .get("slug")
                .or_else(|| model.get("id"))
                .and_then(Value::as_str)
                .is_some_and(|id| !id.trim().is_empty())
        })
        .map(|mut model| {
            if model.get("slug").and_then(Value::as_str).is_none()
                && let Some(id) = model.get("id").cloned()
            {
                model["slug"] = id;
            }
            // SIWC 条目带 display_name；对齐目录现有字段名。
            if model.get("display_name").and_then(Value::as_str).is_none()
                && let Some(name) = model.get("name").cloned()
            {
                model["display_name"] = name;
            }
            model
        })
        .collect::<Vec<_>>();
    if models.is_empty() {
        return Err("官方模型列表为空".to_string());
    }
    Ok(models)
}

const FALLBACK_OFFICIAL_MODELS_CLIENT_VERSION: &str = "0.154.0";

/// The official models endpoint omits slugs the reported client is too old to
/// use. The installed Codex version is what that build itself would send.
pub(crate) fn official_models_endpoint(base_url: &str, client_version: Option<&str>) -> String {
    let version = client_version
        .map(str::trim)
        .filter(|version| is_dotted_numeric_version(version))
        .unwrap_or(FALLBACK_OFFICIAL_MODELS_CLIENT_VERSION);
    format!("{base_url}/models?client_version={version}")
}

fn installed_codex_client_version(codex_app_path: &str) -> Option<String> {
    let configured = codex_app_path.trim();
    let app_dir = if configured.is_empty() {
        codey_runtime_core::app_paths::resolve_codex_app_dir(None)
    } else {
        codey_runtime_core::app_paths::resolve_codex_app_dir(Some(std::path::Path::new(configured)))
    }?;
    codey_runtime_core::app_paths::codex_app_version(&app_dir)
}

fn is_dotted_numeric_version(version: &str) -> bool {
    let parts = version.split('.').collect::<Vec<_>>();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

pub async fn fetch_route_models(
    state: &Arc<AppState>,
    route_id: String,
    expected_revision: u64,
) -> Result<Value, String> {
    let mut timings = ModelOperationTimings::new("fetch_route_models");
    let config = state.config.read().await.clone();
    ensure_route_revision(&config, expected_revision)?;
    if !config.local_router_enabled {
        let _provider_model_sync_guard = state.provider_model_sync_lock.lock().await;
        return sync_native_current_provider_models(state, Some((route_id, expected_revision)))
            .await;
    }
    ensure_local_route_config_writable(&config)?;
    let route_id = route_id.trim();
    let profile = config
        .profiles
        .iter()
        .find(|profile| profile.id == route_id)
        .cloned()
        .ok_or_else(|| "找不到要同步模型的线路".to_string())?;
    if !profile.enabled {
        return Err("线路已禁用，不能同步模型".to_string());
    }
    profile.validate()?;
    let (catalog, official_entries) = if profile.official_account {
        let entries = fetch_official_route_models(state, &profile).await?;
        let catalog = provider_models::ProviderModelCatalog::from_official_models(&entries)?;
        (catalog, Some(Arc::new(entries)))
    } else {
        let catalog = fetch_provider_model_catalog(profile.clone())
            .await
            .map_err(|error| error.to_string())?;
        (catalog, None)
    };
    timings.mark("fetchModelsMs");
    let fetched = FetchedRouteModels {
        profile,
        expected_revision,
        catalog,
        official_entries,
    };
    let (latest, model_state, route_model_state, custom_contexts_restored) = fetched
        .commit(
            state,
            codex_home(),
            crate::native_update_ui::confirm_context_recovery,
        )
        .await?;
    let visible_fetched_models = regular_route_models(fetched.catalog.models);
    timings.mark("saveConfigMs");
    let hot_reload = hot_reload_runtime_models(state).await;
    timings.mark("modelDeliveryMs");
    let subagent_hot_reload = hot_reload_runtime_subagent_config(state, &latest).await;
    timings.mark("subagentReloadMs");
    let restart_required = runtime_config_requires_restart(state, &latest).await;
    Ok(add_subagent_hot_reload_to_response(
        hot_reload.add_to_response(json!({
            "status":"ok",
            "config": redacted_config(&latest),
            "providerStatus": codex_provider::status_from_config(&latest),
            "models": visible_fetched_models,
            "modelState": model_state,
            "routeModelState": route_model_state,
            "customContextsRestored": custom_contexts_restored,
            "restartRequired": restart_required,
        })),
        subagent_hot_reload,
    ))
}

struct FetchedRouteModels {
    profile: ProviderProfile,
    expected_revision: u64,
    catalog: provider_models::ProviderModelCatalog,
    official_entries: Option<Arc<Vec<Value>>>,
}

type CommittedModels = (
    CodeyConfig,
    model_catalog::ModelSelectionState,
    model_catalog::ModelSelectionState,
    bool,
);

impl FetchedRouteModels {
    async fn commit<F, Fut>(
        &self,
        state: &Arc<AppState>,
        home: &std::path::Path,
        confirm: F,
    ) -> Result<CommittedModels, String>
    where
        F: FnOnce(crate::native_update_ui::ContextRecoveryPurpose) -> Fut,
        Fut: std::future::Future<Output = Result<bool, String>>,
    {
        // 失败的尝试先回滚两份目录并释放锁，再询问用户。确认后重新验证线路和修订号。
        match self.try_commit(state, home, false).await {
            Err(error) if error == model_catalog::CUSTOM_CONTEXT_CATALOG_UNAVAILABLE => {
                if !confirm(crate::native_update_ui::ContextRecoveryPurpose::ModelSync).await? {
                    return Err(error);
                }
                let committed = self.try_commit(state, home, true).await?;
                error_log::record_failure(
                    "context_recovery",
                    "restore_custom_context_budgets_for_model_save",
                    error,
                    json!({"reason":"runtime_catalog_unavailable"}),
                );
                Ok(committed)
            }
            result => result,
        }
    }

    async fn try_commit(
        &self,
        state: &Arc<AppState>,
        home: &std::path::Path,
        restore_contexts: bool,
    ) -> Result<CommittedModels, String> {
        let _sync = state.provider_model_sync_lock.lock().await;
        let _write = state.config_write_lock.lock().await;
        let latest = state.config.read().await.clone();
        ensure_route_revision(&latest, self.expected_revision)?;
        ensure_local_route_config_writable(&latest)?;
        let profile = latest
            .profiles
            .iter()
            .find(|profile| profile.id == self.profile.id)
            .ok_or_else(|| "同步模型期间线路已被删除，请重试".to_string())?;
        if profile != &self.profile || !profile.enabled {
            return Err("同步模型期间线路接入配置已变化，请重试".to_string());
        }
        let mut next = config_with_route_catalog_sync(&latest, profile, self.catalog.clone(), home);
        if restore_contexts {
            next.model_context_by_provider.clear();
        }
        next.settings_revision = latest.settings_revision.saturating_add(1);

        let snapshot = if let Some(entries) = &self.official_entries {
            let entries = Arc::clone(entries);
            let app = latest.codex_app_path.clone();
            let home = home.to_owned();
            Some(
                tokio::task::spawn_blocking(move || {
                    let snapshot = model_catalog::account_snapshot(&home)?;
                    model_catalog::merge_account_runtime_models(&home, &entries, &app)?;
                    Ok::<_, anyhow::Error>(snapshot)
                })
                .await
                .map_err(|error| format!("合并官方模型目录任务异常退出：{error}"))?
                .map_err(|error| format!("保存官方模型目录快照失败：{error:#}"))?,
            )
        } else {
            None
        };

        let result = async {
            let (refresh, model_state) = refreshed_model_state_at_async(&next, home, true).await?;
            let save = async {
                let route_state = if next.active_profile_id == profile.id {
                    model_state.clone()
                } else {
                    model_state_for_route_async(&next, &profile.id, home).await?
                };
                let saved = save_config_to_store(state, next).await?;
                *state.config.write().await = saved.clone();
                Ok((saved, model_state, route_state, restore_contexts))
            }
            .await;
            match save {
                Ok(committed) => Ok(committed),
                Err(error) => {
                    Err(rollback_model_catalog_after_config_save_async(refresh, error).await)
                }
            }
        }
        .await;
        match (result, snapshot) {
            (Err(error), Some(snapshot)) => {
                let original = error.clone();
                Err(tokio::task::spawn_blocking(move || {
                    rollback_model_catalog_snapshot(snapshot, error)
                })
                .await
                .unwrap_or_else(|join| format!("{original}；回滚官方模型目录任务异常退出：{join}")))
            }
            (result, _) => result,
        }
    }
}

pub(super) fn ensure_model_revision(
    config: &CodeyConfig,
    expected: Option<u64>,
) -> Result<(), String> {
    if let Some(revision) = expected {
        ensure_route_revision(config, revision)?;
    }
    Ok(())
}

pub(crate) fn ensure_route_revision(
    config: &CodeyConfig,
    expected_revision: u64,
) -> Result<(), String> {
    if config.settings_revision != expected_revision {
        return Err("Codey 设置已被其他操作更新，请重新载入后再操作线路".to_string());
    }
    Ok(())
}

fn config_with_route_catalog_sync(
    config: &CodeyConfig,
    profile: &ProviderProfile,
    catalog: provider_models::ProviderModelCatalog,
    home: &std::path::Path,
) -> CodeyConfig {
    let provider_id = profile.provider_id();
    let mut next = if profile.official_account {
        let mut next = config.clone();
        update_official_model_list(&mut next, provider_id, catalog.models);
        next.normalize()
    } else {
        config_with_provider_model_sync(config, provider_id, catalog.models, home)
    };
    // 每次成功同步完整替换该线路的声明，ID 列表同样可以撤下旧档位。
    next.upstream_speed_tiers_by_provider
        .insert(provider_id.to_string(), catalog.speed_tiers);
    next
}

pub(crate) fn config_with_provider_model_sync(
    config: &CodeyConfig,
    provider_id: &str,
    provider_models: Vec<String>,
    codex_home: &std::path::Path,
) -> CodeyConfig {
    let supports_auto_review = models_support_auto_review(&provider_models);
    let provider_models = regular_route_models(provider_models);
    let selected_models = config
        .selected_models_by_provider
        .get(provider_id)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let declared_models = config
        .declared_official_models_by_provider
        .get(provider_id)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let manual_models = selected_models_not_in_upstream(selected_models, &provider_models);
    let mut supported_models =
        preserve_selected_third_party_models(provider_models, selected_models);
    preserve_declared_official_models(&mut supported_models, declared_models);

    let mut next = config.clone();
    next.retain_model_contexts(provider_id, &supported_models);
    set_provider_auto_review_support(&mut next, provider_id, supports_auto_review);
    next.upstream_models_by_provider
        .insert(provider_id.to_string(), supported_models);
    if manual_models.is_empty() {
        next.manual_third_party_models_by_provider
            .remove(provider_id);
    } else {
        next.manual_third_party_models_by_provider
            .insert(provider_id.to_string(), manual_models);
    }
    next = next.normalize();
    if next.current_provider_id() == Some(provider_id) {
        subagent_policy::reconcile_for_current_provider(&mut next, codex_home, false);
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AUTH_MODE_OFFICIAL_ACCOUNT, ProviderProfile, official_profile_id};

    #[tokio::test]
    async fn stale_or_replaced_route_cannot_touch_the_shared_runtime_catalog() {
        let home = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::with_test_store(home.path()));
        let initial = state.config.read().await.clone();
        let fetched = FetchedRouteModels {
            expected_revision: initial.settings_revision,
            profile: initial.profiles[0].clone(),
            catalog: Default::default(),
            official_entries: Some(Arc::new(vec![json!({"slug":"unexpected"})])),
        };
        for change in ["revision", "replace", "delete"] {
            let mut next = initial.clone();
            match change {
                "revision" => next.settings_revision += 1,
                "replace" => next.profiles[0].base_url = "https://new.invalid".into(),
                _ => next.profiles.clear(),
            }
            *state.config.write().await = next.clone();
            let result = fetched.try_commit(&state, home.path(), false).await;
            assert!(result.is_err(), "{change}");
            assert_eq!(*state.config.read().await, next);
            assert!(!home.path().join("model-catalogs").exists());
        }
    }

    #[tokio::test]
    async fn failed_route_sync_restores_shared_catalog_before_returning() {
        let home = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::with_test_store(home.path()));
        let mut initial = super::super::catalog_refresh::tests::config_with_custom_context();
        initial.model_context_by_provider.clear();
        *state.config.write().await = initial.clone();
        let entries = vec![json!({
            "slug":"gpt-5.6-sol", "description":"Sol", "base_instructions":"template"
        })];
        let fetched = FetchedRouteModels {
            expected_revision: initial.settings_revision,
            profile: initial.profiles[0].clone(),
            catalog: provider_models::ProviderModelCatalog::from_official_models(&entries).unwrap(),
            official_entries: Some(Arc::new(entries)),
        };
        // 将配置路径占为目录，使最终替换失败，先前写入的两份目录均须回滚。
        std::fs::create_dir(state.store.path()).unwrap();
        let error = fetched
            .try_commit(&state, home.path(), false)
            .await
            .err()
            .unwrap();
        assert!(error.contains("替换 Codey 配置失败"), "{error}");
        assert_eq!(*state.config.read().await, initial);
        assert!(
            !home
                .path()
                .join("model-catalogs/codey-runtime-catalog.json")
                .exists()
        );
        assert!(!home.path().join(model_catalog::relative_path()).exists());
    }

    #[tokio::test]
    async fn context_confirmation_runs_unlocked_and_rechecks_revision_on_retry() {
        let home = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::with_test_store(home.path()));
        let initial = super::super::catalog_refresh::tests::config_with_custom_context();
        *state.config.write().await = initial.clone();
        let fetched = FetchedRouteModels {
            expected_revision: initial.settings_revision,
            profile: initial.profiles[0].clone(),
            catalog: provider_models::ProviderModelCatalog {
                models: vec!["gpt-5.6-sol".into()],
                ..Default::default()
            },
            official_entries: None,
        };
        let result = fetched
            .commit(&state, home.path(), |_| async {
                let _sync = state.provider_model_sync_lock.try_lock().unwrap();
                let _write = state.config_write_lock.try_lock().unwrap();
                state.config.write().await.settings_revision += 1;
                Ok(true)
            })
            .await;
        assert!(
            result
                .err()
                .is_some_and(|error| error.contains("设置已被其他操作更新"))
        );
        assert_eq!(
            state.config.read().await.model_context_by_provider,
            initial.model_context_by_provider
        );
        assert!(!state.store.path().exists());
    }

    #[test]
    fn syncing_one_account_cannot_hide_a_model_on_another_route() {
        let home = tempfile::tempdir().unwrap();
        let shared =
            json!({"slug":"shared", "description":"Shared", "base_instructions":"template"});
        let hidden = json!({"slug":"gpt-6.3-astra", "visibility":"hide"});
        let visible = json!({"slug":"gpt-6.3-astra"});
        let review = json!({"slug":"codex-auto-review"});
        let limited = [shared.clone(), hidden, review];
        let full = [shared, visible];
        let limited_catalog =
            provider_models::ProviderModelCatalog::from_official_models(&limited).unwrap();
        assert_eq!(limited_catalog.models, ["shared"]);
        assert!(
            provider_models::ProviderModelCatalog::from_official_models(&limited[1..]).is_err()
        );
        let full_catalog =
            provider_models::ProviderModelCatalog::from_official_models(&full).unwrap();
        for entries in [&limited[..], &full[..], &limited[..]] {
            model_catalog::merge_account_runtime_models(home.path(), entries, "").unwrap();
        }
        for catalog in [limited_catalog, full_catalog] {
            let state =
                model_catalog::selection_state(home.path(), true, Some(&catalog.models), &[], None)
                    .unwrap();
            assert_eq!(state.official_model_ids, catalog.models);
        }
    }

    #[test]
    fn route_catalog_sync_updates_tiers_and_respects_each_providers_model_list() {
        let home = tempfile::tempdir().unwrap();
        for official in [false, true] {
            let mut profile = ProviderProfile::new("route");
            profile.id = "route".into();
            profile.base_url = "https://example.test/v1".into();
            if official {
                profile.auth_mode = AUTH_MODE_OFFICIAL_ACCOUNT.into();
            }
            profile.normalize();
            let mut config = CodeyConfig {
                profiles: vec![profile.clone()],
                ..CodeyConfig::default()
            };
            config.selected_models_by_provider.insert(
                "route".into(),
                vec!["Kept-New-Model".into(), "Listed".into()],
            );
            let declared = model_catalog::ModelSpeedTiers::from_model(
                &json!({"additional_speed_tiers":["future"]}),
            )
            .unwrap();
            config.upstream_speed_tiers_by_provider.insert(
                "other".into(),
                BTreeMap::from([("listed".into(), declared.clone())]),
            );
            let catalog = provider_models::ProviderModelCatalog {
                models: vec!["Listed".into()],
                speed_tiers: BTreeMap::from([("listed".into(), declared.clone())]),
            };
            let synced = config_with_route_catalog_sync(&config, &profile, catalog, home.path());
            let expected_selection: &[&str] = if official {
                &["Listed"]
            } else {
                &["Kept-New-Model", "Listed"]
            };
            assert_eq!(
                synced.selected_models_by_provider["route"],
                expected_selection
            );
            assert_eq!(
                synced.upstream_models_by_provider["route"].contains(&"Kept-New-Model".into()),
                !official,
            );
            assert_eq!(
                synced.upstream_speed_tiers_by_provider["route"]["listed"],
                declared
            );
            let plain = provider_models::ProviderModelCatalog {
                models: vec!["Listed".into()],
                ..Default::default()
            };
            let cleared = config_with_route_catalog_sync(&synced, &profile, plain, home.path());
            assert!(cleared.upstream_speed_tiers_by_provider["route"].is_empty());
            assert_eq!(
                cleared.upstream_speed_tiers_by_provider["other"],
                config.upstream_speed_tiers_by_provider["other"]
            );
            assert_eq!(
                cleared.selected_models_by_provider["route"],
                synced.selected_models_by_provider["route"]
            );
        }
    }

    #[test]
    fn official_models_account_id_uses_the_field_then_the_profile_id() {
        let mut profile = ProviderProfile::new("pro");
        profile.auth_mode = AUTH_MODE_OFFICIAL_ACCOUNT.into();
        profile.id = official_profile_id("acct-from-id");
        profile.official_account_id = Some("acct-field".into());
        profile.normalize();
        assert_eq!(
            official_models_account_id(&profile).as_deref(),
            Some("acct-field")
        );

        profile.official_account_id = None;
        assert_eq!(
            official_models_account_id(&profile).as_deref(),
            Some("acct-from-id")
        );

        profile.id = "codey-official-account".into();
        assert_eq!(official_models_account_id(&profile), None);
    }

    #[test]
    fn plugin_official_route_lists_models_on_the_account_gateway() {
        let mut profile = ProviderProfile::new("Basis Points");
        profile.base_url = "https://bps.openai.com/basispoints/api/responses".into();
        profile.plugin_owner_id = Some("dev.codey.oai-basispoints".into());
        profile.auth_mode = AUTH_MODE_OFFICIAL_ACCOUNT.into();
        profile.normalize();
        assert_eq!(
            official_models_base_url(&profile, None),
            "https://chatgpt.com/backend-api/codex"
        );
        assert_eq!(
            official_models_base_url(&profile, Some("https://gateway.example/codex/")),
            "https://gateway.example/codex"
        );
    }

    #[test]
    fn siwc_route_lists_models_on_the_public_api() {
        let mut profile = ProviderProfile::new("官方直连");
        profile.auth_mode = AUTH_MODE_OFFICIAL_ACCOUNT.into();
        profile.id = official_profile_id("acct-siwc");
        profile.official_siwc = true;
        profile.normalize();
        // 自定义网关只对 Codex 平面生效，SIWC 目录固定走公开 API。
        assert_eq!(
            official_models_base_url(&profile, Some("https://gateway.example/codex/")),
            crate::official_accounts::SIWC_BASE_URL
        );
        assert_eq!(
            official_models_base_url(&profile, None),
            crate::official_accounts::SIWC_BASE_URL
        );
    }

    #[test]
    fn official_models_endpoint_uses_the_installed_client_version() {
        assert_eq!(
            official_models_endpoint(
                "https://chatgpt.com/backend-api/codex",
                Some("26.908.70816")
            ),
            "https://chatgpt.com/backend-api/codex/models?client_version=26.908.70816"
        );
        assert_eq!(
            official_models_endpoint(
                "https://chatgpt.com/backend-api/codex",
                Some("not-a-version")
            ),
            "https://chatgpt.com/backend-api/codex/models?client_version=0.154.0"
        );
        assert_eq!(
            official_models_endpoint("https://chatgpt.com/backend-api/codex", None),
            "https://chatgpt.com/backend-api/codex/models?client_version=0.154.0"
        );
    }
}
