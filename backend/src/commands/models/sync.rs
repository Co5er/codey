use super::*;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

pub(crate) fn add_subagent_hot_reload_to_response(
    mut response: Value,
    outcome: SubagentHotReloadOutcome,
) -> Value {
    if let Some(object) = response.as_object_mut() {
        object.insert(
            "subagentConfigHotReloaded".into(),
            Value::Bool(outcome.reloaded()),
        );
        object.insert(
            "subagentConfigRepaired".into(),
            Value::Bool(outcome.repaired()),
        );
        object.insert(
            "subagentConfigHealth".into(),
            Value::String(outcome.health().to_string()),
        );
        object.insert(
            "subagentConfigRepairReasons".into(),
            Value::Array(
                outcome
                    .repair_reasons()
                    .iter()
                    .cloned()
                    .map(Value::String)
                    .collect(),
            ),
        );
        if outcome.requires_restart() {
            object.insert("restartRequired".into(), Value::Bool(true));
        }
        if let Some(error) = outcome.error() {
            object.insert(
                "subagentConfigHotReloadError".into(),
                Value::String(error.to_string()),
            );
        }
    }
    response
}

pub async fn sync_current_provider_command(state: &Arc<AppState>) -> Result<Value, String> {
    if !state.config.read().await.local_router_enabled {
        let _provider_model_sync_guard = state.provider_model_sync_lock.lock().await;
        return sync_native_current_provider_models(state, None).await;
    }
    crate::commands::prepare_routes_for_current_launch(state).await?;
    let current_provider = current_codex_provider().await?;
    if current_provider.official {
        let _provider_model_sync_guard = state.provider_model_sync_lock.lock().await;
        return sync_native_current_provider_models(state, None).await;
    }
    let provider_status = sync_current_third_party_provider_state(state).await?;
    let config = sync_provider_models_for_launch(state, true).await;
    let model_state = current_model_state_async(&config).await?;
    let hot_reload = hot_reload_runtime_models(state).await;
    let restart_required = runtime_config_requires_restart(state, &config).await;
    let public_config = redacted_config(&config);
    Ok(hot_reload.add_to_response(json!({
        "status":"ok",
        "config":public_config,
        "providerStatus":provider_status,
        "modelState":model_state,
        "restartRequired":restart_required,
    })))
}

pub(crate) struct NativeProviderContext {
    pub(crate) provider: codex_provider::CurrentProvider,
    pub(crate) fetch_profile: Option<ProviderProfile>,
    pub(crate) route_id: String,
}

pub(crate) async fn native_provider_context(
    config: &CodeyConfig,
) -> Result<NativeProviderContext, String> {
    let config = config.clone();
    let home = codex_home().to_path_buf();
    tokio::task::spawn_blocking(move || {
        let provider = codex_provider::current_provider(&home)
            .map_err(|error| format!("读取当前 Codex 线路失败：{error:#}"))?;
        if provider.official {
            return Ok(NativeProviderContext {
                route_id: provider.id.clone(),
                provider,
                fetch_profile: None,
            });
        }
        let (projected, _) = codex_provider::sync_current_third_party_provider(&config, &home)
            .map_err(|error| format!("读取当前 Codex 线路失败：{error:#}"))?;
        let fetch_profile = projected
            .active_profile()
            .ok_or_else(|| "当前 Codex 线路缺少可用的 Provider 配置".to_string())?;
        Ok(NativeProviderContext {
            route_id: fetch_profile.id.clone(),
            provider,
            fetch_profile: Some(fetch_profile),
        })
    })
    .await
    .map_err(|error| format!("读取当前 Codex 线路任务异常退出：{error}"))?
}

pub(crate) async fn sync_native_current_provider_models(
    state: &Arc<AppState>,
    expected_route: Option<(String, u64)>,
) -> Result<Value, String> {
    let previous = state.config.read().await.clone();
    if let Some((_, expected_revision)) = expected_route.as_ref() {
        ensure_route_revision(&previous, *expected_revision)?;
    }
    let context = native_provider_context(&previous).await?;
    if let Some((expected_route_id, _)) = expected_route.as_ref()
        && expected_route_id.trim() != context.route_id
        && expected_route_id.trim() != context.provider.id
    {
        return Err("只能同步当前 Codex 线路的模型".to_string());
    }
    let default_account_id = if context.provider.official {
        super::super::header_official_account_id(state).await
    } else {
        None
    };
    let official_profile = if context.provider.official {
        previous
            .profiles
            .iter()
            .find(|profile| {
                profile.official_account
                    && profile.enabled
                    && profile.official_account_id.as_deref() == default_account_id.as_deref()
            })
            .cloned()
    } else {
        None
    };
    let official_account_models = match official_profile.as_ref() {
        Some(profile) => Some(fetch_official_route_models(state, profile).await?),
        None => None,
    };
    let catalog_context = model_catalog::CatalogContext::new(&previous.codex_app_path);
    if let Some(entries) = official_account_models.as_deref() {
        model_catalog::merge_account_runtime_models_in_context(
            codex_home(),
            entries,
            &catalog_context,
        )
        .map_err(|error| format!("保存官方模型目录快照失败：{error:#}"))?;
    }
    let fetched_catalog = if let Some(entries) = official_account_models.as_ref() {
        Some(provider_models::ProviderModelCatalog::from_official_models(
            entries,
        ))
    } else if let Some(fetch_profile) = context.fetch_profile.clone() {
        fetch_profile.validate()?;
        Some(
            fetch_provider_model_catalog(fetch_profile)
                .await
                .map_err(|error| error.to_string())?,
        )
    } else {
        None
    };
    let visible_fetched_models = regular_route_models(
        fetched_catalog
            .as_ref()
            .map(|catalog| catalog.models.clone())
            .unwrap_or_default(),
    );

    let current_provider = current_codex_provider().await?;
    if current_provider != context.provider {
        return Err("同步模型期间当前 Codex 线路已变化，请重试".to_string());
    }
    let _config_write_guard = state.config_write_lock.lock().await;
    let latest = state.config.read().await.clone();
    if latest.settings_revision != previous.settings_revision {
        return Err("Codey 设置在同步模型期间已更新，请重新载入后再操作".to_string());
    }
    if let Some((_, expected_revision)) = expected_route.as_ref() {
        ensure_route_revision(&latest, *expected_revision)?;
    }
    let catalog_context = if latest.codex_app_path == previous.codex_app_path {
        catalog_context
    } else {
        model_catalog::CatalogContext::new(&latest.codex_app_path)
    };

    if context.provider.official && official_account_models.is_none() {
        let _ = model_catalog::refresh_account_runtime_snapshot_in_context(
            codex_home(),
            &catalog_context,
        );
    }

    let mut next = latest.clone();
    if let Some(catalog) = fetched_catalog {
        next.upstream_speed_tiers_by_provider
            .insert(context.provider.id.clone(), catalog.speed_tiers.clone());
        if let Some(profile) = official_profile.as_ref() {
            next.upstream_speed_tiers_by_provider
                .insert(profile.provider_id().to_string(), catalog.speed_tiers);
            next.upstream_models_by_provider.insert(
                profile.provider_id().to_string(),
                visible_fetched_models.clone(),
            );
        }
    }
    if context.provider.official && !visible_fetched_models.is_empty() {
        next.upstream_models_by_provider
            .insert(context.provider.id.clone(), visible_fetched_models.clone());
    }
    if !context.provider.official {
        let mut cached_models = visible_fetched_models.clone();
        if let Some(manual_models) = next
            .manual_third_party_models_by_provider
            .get(&context.provider.id)
        {
            cached_models = preserve_selected_third_party_models(cached_models, manual_models);
        }
        // A single sync response can be incomplete (truncated upstream list,
        // provider-side flakiness). Models the user still has enabled keep
        // their saved context/reasoning settings until they are unchecked;
        // only an authoritative removal by the user may drop them.
        cached_models = preserve_selected_third_party_models(
            cached_models,
            &next.enabled_route_models(&context.provider.id),
        );
        next.upstream_models_by_provider
            .insert(context.provider.id.clone(), cached_models.clone());
        next.retain_model_contexts(&context.provider.id, &cached_models);
    }
    let mut model_state = native_model_state_for_provider_in_context(
        &next,
        &context.provider,
        codex_home(),
        &catalog_context,
    )?;
    if context.provider.official {
        // Persist the account-backed catalog on the route so configuration
        // normalization can recognize newly released official model IDs.
        let account_models = if official_account_models.is_some() {
            visible_fetched_models.clone()
        } else {
            model_state.official_model_ids.clone()
        };
        if !account_models.is_empty() {
            next.upstream_models_by_provider
                .insert(context.provider.id.clone(), account_models.clone());
            let fallback_models = model_catalog::default_official_model_slugs();
            let selected = next.selected_models_by_provider.get(&context.provider.id);
            if selected.is_none_or(|models| models == &fallback_models) {
                next.selected_models_by_provider
                    .insert(context.provider.id.clone(), account_models);
            }
            next = next.normalize();
            model_state = native_model_state_for_provider_in_context(
                &next,
                &context.provider,
                codex_home(),
                &catalog_context,
            )?;
        }
    }
    let visible_models = if context.provider.official {
        let supported = model_state
            .official_models
            .iter()
            .filter(|model| model.supported)
            .map(|model| model.slug.clone())
            .collect::<Vec<_>>();
        if supported.is_empty() {
            model_state.official_model_ids.clone()
        } else {
            supported
        }
    } else {
        visible_fetched_models
    };
    reconcile_subagent_models_for_mode(&mut next, &model_state);
    next = next.normalize();
    let changed = next != latest;
    if changed {
        next.settings_revision = latest.settings_revision.saturating_add(1);
        next = save_config_to_store(state, next)
            .await
            .map_err(|error| format!("保存当前线路模型同步结果失败：{error}"))?;
        *state.config.write().await = next.clone();
    }
    drop(_config_write_guard);

    let hot_reload = hot_reload_runtime_models(state).await;
    let subagent_hot_reload = if changed {
        hot_reload_runtime_subagent_config(state, &next).await
    } else {
        SubagentHotReloadOutcome::default()
    };
    let restart_required = runtime_config_requires_restart(state, &next).await;
    let provider_status = codex_provider::ProviderStatus {
        changed,
        provider: context.provider,
    };
    Ok(add_subagent_hot_reload_to_response(
        hot_reload.add_to_response(json!({
            "status": "ok",
            "config": redacted_config(&next),
            "providerStatus": provider_status,
            "models": visible_models,
            "modelState": model_state,
            "routeModelState": model_state,
            "restartRequired": restart_required,
        })),
        subagent_hot_reload,
    ))
}

pub(crate) async fn current_codex_provider() -> Result<codex_provider::CurrentProvider, String> {
    let home = codex_home().to_path_buf();
    tokio::task::spawn_blocking(move || codex_provider::current_provider(&home))
        .await
        .map_err(|error| format!("读取当前 Codex 线路任务异常退出：{error}"))?
        .map_err(|error| format!("读取当前 Codex 线路失败：{error:#}"))
}

pub(crate) async fn sync_current_third_party_provider_state(
    state: &Arc<AppState>,
) -> Result<codex_provider::ProviderStatus, String> {
    let home = codex_home();
    sync_provider_state_with(state, move |config| {
        let (mut next, mut status) =
            codex_provider::sync_current_third_party_provider(&config, home)
                .map_err(|error| error.to_string())?;
        subagent_policy::reconcile_for_current_provider(&mut next, home, status.provider.official);
        next = next.normalize();
        status.changed = next != config;
        Ok((next, status))
    })
    .await
}

pub(crate) async fn sync_provider_state_with<F>(
    state: &Arc<AppState>,
    sync: F,
) -> Result<codex_provider::ProviderStatus, String>
where
    F: FnOnce(CodeyConfig) -> Result<(CodeyConfig, codex_provider::ProviderStatus), String>
        + Send
        + 'static,
{
    let previous = state.config.read().await.clone();
    ensure_local_route_config_writable(&previous)?;
    let sync_input = previous.clone();
    let sync_result = tokio::task::spawn_blocking(move || sync(sync_input)).await;
    match sync_result {
        Ok(Ok((config, status))) => {
            if !status.changed {
                return Ok(status);
            }

            let _config_write_guard = state.config_write_lock.lock().await;
            let latest = state.config.read().await.clone();
            if latest != previous {
                return Err("Codey 设置在同步线路期间已更新，已忽略过期的同步结果".to_string());
            }
            let config = save_config_to_store(state, config)
                .await
                .map_err(|error| format!("保存当前线路同步结果失败：{error}"))?;
            *state.config.write().await = config;
            Ok(status)
        }
        Ok(Err(error)) => Err(error),
        Err(error) => Err(format!("同步当前线路任务异常退出：{error}")),
    }
}

#[cfg(test)]
pub(crate) fn config_with_current_provider_models(
    config: &CodeyConfig,
    models: Vec<String>,
) -> CodeyConfig {
    let Some(provider_id) = config.current_provider_id().map(ToString::to_string) else {
        return config.clone();
    };
    let mut next = config.clone();
    next.upstream_models_by_provider.insert(provider_id, models);
    next.normalize()
}

pub(crate) fn selected_models_not_in_upstream(
    selected_models: &[String],
    upstream_models: &[String],
) -> Vec<String> {
    let upstream_model_keys = upstream_models
        .iter()
        .map(|model| model_id::key(model))
        .collect::<HashSet<_>>();
    let mut seen = HashSet::new();
    selected_models
        .iter()
        .map(|model| model.trim())
        .filter(|model| {
            !model.is_empty()
                && !upstream_model_keys.contains(&model_id::key(model))
                && seen.insert(model_id::key(model))
        })
        .map(ToString::to_string)
        .collect()
}

pub(crate) fn models_support_auto_review(models: &[String]) -> bool {
    models
        .iter()
        .any(|model| model_id::equal(model, local_router::CODEX_AUTO_REVIEW_MODEL))
}

pub(crate) fn regular_route_models(models: Vec<String>) -> Vec<String> {
    models
        .into_iter()
        .filter(|model| !model_id::equal(model, local_router::CODEX_AUTO_REVIEW_MODEL))
        .collect()
}

pub(crate) fn set_provider_auto_review_support(
    config: &mut CodeyConfig,
    provider_id: &str,
    supported: bool,
) {
    if let Some(profile) = config
        .profiles
        .iter_mut()
        .find(|profile| profile.provider_id() == provider_id && !profile.official_account)
    {
        profile.supports_auto_review = supported;
    }
}

pub(crate) fn config_with_current_provider_model_sync(
    config: &CodeyConfig,
    provider_models: Vec<String>,
    synced: bool,
    codex_home: &std::path::Path,
) -> CodeyConfig {
    let Some(provider_id) = config.current_provider_id().map(ToString::to_string) else {
        return config.clone();
    };
    let supports_auto_review = models_support_auto_review(&provider_models);
    let provider_models = regular_route_models(provider_models);
    let manual_models = if synced {
        selected_models_not_in_upstream(config.selected_models(), &provider_models)
    } else {
        preserve_selected_third_party_models(Vec::new(), config.manual_third_party_models())
    };
    let mut supported_models = if synced {
        preserve_selected_third_party_models(provider_models, config.selected_models())
    } else {
        provider_models
    };
    preserve_declared_official_models(&mut supported_models, config.declared_official_models());
    let mut next = config.clone();
    if synced {
        next.retain_model_contexts(&provider_id, &supported_models);
        set_provider_auto_review_support(&mut next, &provider_id, supports_auto_review);
    }
    next.upstream_models_by_provider
        .insert(provider_id.clone(), supported_models);
    if manual_models.is_empty() {
        next.manual_third_party_models_by_provider
            .remove(&provider_id);
    } else {
        next.manual_third_party_models_by_provider
            .insert(provider_id, manual_models);
    }
    next = next.normalize();
    subagent_policy::reconcile_for_current_provider(&mut next, codex_home, false);
    next
}

pub(crate) fn startup_model_sync_models_or_fallback(
    models: Vec<String>,
    saved_models: Option<&[String]>,
) -> (Vec<String>, bool) {
    if models.is_empty() {
        (
            saved_models.map(<[String]>::to_vec).unwrap_or_default(),
            false,
        )
    } else {
        (models, true)
    }
}

pub(crate) fn preserve_selected_third_party_models(
    mut upstream_models: Vec<String>,
    selected_models: &[String],
) -> Vec<String> {
    preserve_selected_third_party_models_except(
        &mut upstream_models,
        selected_models,
        &HashSet::new(),
    );
    upstream_models
}

pub(crate) fn preserve_selected_third_party_models_except(
    upstream_models: &mut Vec<String>,
    selected_models: &[String],
    deleted_model_keys: &HashSet<String>,
) {
    for model in selected_models {
        let model = model.trim();
        let key = model_id::key(model);
        if model.is_empty()
            || deleted_model_keys.contains(key.as_str())
            || upstream_models
                .iter()
                .any(|existing| model_id::equal(existing, model))
        {
            continue;
        }
        upstream_models.push(model.to_string());
    }
}

pub(crate) fn preserve_declared_official_models(
    upstream_models: &mut Vec<String>,
    declared_official_models: &[String],
) {
    let official_models_by_key = model_catalog::default_official_model_slugs()
        .into_iter()
        .map(|model| (model_id::key(&model), model))
        .collect::<std::collections::HashMap<_, _>>();
    for declared_model in declared_official_models {
        let key = model_id::key(declared_model);
        let Some(official_model) = official_models_by_key.get(&key) else {
            continue;
        };
        if upstream_models
            .iter()
            .any(|existing| model_id::equal(existing, official_model))
        {
            continue;
        }
        upstream_models.push(official_model.clone());
    }
}

#[cfg(test)]
pub(crate) async fn fetch_provider_models(profile: ProviderProfile) -> anyhow::Result<Vec<String>> {
    Ok(fetch_provider_model_catalog(profile).await?.models)
}

pub(crate) async fn fetch_provider_model_catalog(
    profile: ProviderProfile,
) -> anyhow::Result<provider_models::ProviderModelCatalog> {
    // 原生传输插件的模型由配置声明，上游不一定提供标准 /models。
    if profile.plugin_owner_id.is_some()
        && let Some(spec) = profile
            .plugin_route_spec
            .as_ref()
            .filter(|spec| spec.transport.is_some())
    {
        return Ok(provider_models::ProviderModelCatalog {
            models: spec.models.clone(),
            speed_tiers: BTreeMap::new(),
        });
    }
    let home = codex_home();
    let fetch_profile = tokio::task::spawn_blocking(move || {
        codex_provider::provider_model_fetch_profile(&profile, home)
    })
    .await
    .map_err(|error| anyhow::anyhow!("解析模型源 API 配置任务异常退出：{error}"))??;
    let client = provider_models::http_client()
        .current(&fetch_profile.normalized_base_url())
        .await;
    provider_models::fetch_catalog(&fetch_profile, &client).await
}

#[cfg(test)]
#[tokio::test]
async fn plugin_transport_models_are_local_without_credentials_or_network() {
    let mut profile = ProviderProfile::new("Excel Bridge");
    profile.plugin_owner_id = Some("dev.transport".into());
    profile.plugin_route_spec = Some(serde_json::from_value(json!({
        "name":"Excel Bridge","baseUrl":"https://unused.invalid","upstreamProtocol":"openaiResponses",
        "models":["demo-model"],"headers":{},"transport":{"accountEmail":"user@example.com"}
    })).unwrap());
    assert_eq!(
        fetch_provider_models(profile).await.unwrap(),
        vec!["demo-model"]
    );
}

pub(crate) struct DeferredStartupModelSync {
    provider_id: String,
    profile: ProviderProfile,
}

pub(crate) async fn prepare_provider_models_for_launch_local(
    state: &Arc<AppState>,
    allow_third_party_sync: bool,
) -> (CodeyConfig, Option<DeferredStartupModelSync>) {
    let config = state.config.read().await.clone();
    let plan = if config.local_router_enabled
        && allow_third_party_sync
        && let Some(provider_id) = config.current_provider_id()
        && let Some(profile) = config.active_profile()
        && !profile.official_account
    {
        Some(DeferredStartupModelSync {
            provider_id: provider_id.to_owned(),
            profile,
        })
    } else {
        None
    };
    (config, plan)
}

pub(crate) fn spawn_deferred_startup_model_sync(
    state: Arc<AppState>,
    runtime_generation: u64,
    sync_plan: DeferredStartupModelSync,
) {
    tokio::spawn(run_deferred_startup_model_sync(
        state,
        runtime_generation,
        sync_plan,
    ));
}

async fn run_deferred_startup_model_sync(
    state: Arc<AppState>,
    runtime_generation: u64,
    sync_plan: DeferredStartupModelSync,
) {
    run_deferred_startup_model_sync_with(
        state,
        runtime_generation,
        sync_plan,
        STARTUP_PROVIDER_MODEL_SYNC_TIMEOUT,
        fetch_provider_model_catalog,
    )
    .await;
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum DeferredStartupModelSyncOutcome {
    StaleRuntime,
    TargetChanged,
    TimedOut,
    FetchFailed,
    Empty,
    Unchanged,
    SaveFailed,
    Committed,
}

async fn run_deferred_startup_model_sync_with<F, Fut>(
    state: Arc<AppState>,
    runtime_generation: u64,
    sync_plan: DeferredStartupModelSync,
    timeout: Duration,
    fetch: F,
) -> DeferredStartupModelSyncOutcome
where
    F: FnOnce(ProviderProfile) -> Fut,
    Fut: Future<Output = anyhow::Result<provider_models::ProviderModelCatalog>>,
{
    use DeferredStartupModelSyncOutcome as Outcome;

    let started = Instant::now();
    let stale_runtime = || {
        state.is_shutting_down()
            || state.runtime_generation.load(Ordering::Acquire) != runtime_generation
    };
    let mut fetched_model_count = 0;
    let mut delivery_queued = false;
    let mut restart_required = false;
    let outcome = async {
        if stale_runtime() {
            return Outcome::StaleRuntime;
        }
        let catalog = match tokio::time::timeout(timeout, fetch(sync_plan.profile.clone())).await {
            Ok(Ok(catalog)) if !catalog.models.is_empty() => catalog,
            Ok(Ok(_)) => {
                eprintln!("启动时上游返回空模型列表，沿用已保存的模型支持配置");
                return Outcome::Empty;
            }
            Ok(Err(_)) => {
                // 上游错误可能包含请求地址或凭据，只记录失败类别。
                eprintln!("启动时同步上游模型失败，沿用已保存的模型支持配置");
                return Outcome::FetchFailed;
            }
            Err(_) => {
                eprintln!("启动时同步上游模型超时，沿用已保存的模型支持配置");
                return Outcome::TimedOut;
            }
        };
        fetched_model_count = catalog.models.len();

        let provider_guard = state.provider_model_sync_lock.lock().await;
        if stale_runtime() {
            return Outcome::StaleRuntime;
        }
        let config_guard = state.config_write_lock.lock().await;
        let latest = state.config.read().await.clone();
        if stale_runtime() {
            return Outcome::StaleRuntime;
        }
        if !latest.local_router_enabled
            || latest.current_provider_id() != Some(sync_plan.provider_id.as_str())
            || !latest.active_profile().is_some_and(|active| {
                !active.official_account
                    && active.id == sync_plan.profile.id
                    && active.normalized_base_url() == sync_plan.profile.normalized_base_url()
            })
        {
            return Outcome::TargetChanged;
        }
        let mut next =
            config_with_current_provider_model_sync(&latest, catalog.models, true, codex_home());
        next.upstream_speed_tiers_by_provider
            .insert(sync_plan.provider_id, catalog.speed_tiers);
        next = next.normalize();
        if next == latest {
            return Outcome::Unchanged;
        }
        if stale_runtime() {
            return Outcome::StaleRuntime;
        }
        next.settings_revision = latest.settings_revision.saturating_add(1);
        let committed = commit_startup_model_sync(&state, latest.clone(), next, true).await;
        if committed == latest {
            return Outcome::SaveFailed;
        }
        if stale_runtime() {
            // 若重启恰好在提交前读取了旧配置，交给后台应用队列在重启完成后兜底送达，
            // 同时避免与重启方的目录准备并发改写同一个目录文件。
            super::super::config_apply::enqueue(&state, true);
            delivery_queued = true;
            drop(config_guard);
            drop(provider_guard);
            restart_required = runtime_config_requires_restart(&state, &committed).await;
            return Outcome::Committed;
        }
        drop(config_guard);
        let reconciled = reconcile_current_subagent_defaults(&state, None)
            .await
            .map(|(reconciled, _)| reconciled)
            .unwrap_or_else(|_| {
                eprintln!("启动时刷新第三方线路模型目录失败，沿用当前设置");
                committed
            });
        // 目录刷新完成后在 config_write_lock 下入队，由统一应用队列负责等待重启、
        // 串行送达模型与子代理热更新，并记录应用状态与失败恢复。
        let config_guard = state.config_write_lock.lock().await;
        super::super::config_apply::enqueue(&state, true);
        delivery_queued = true;
        drop(config_guard);
        drop(provider_guard);
        restart_required = runtime_config_requires_restart(&state, &reconciled).await;
        Outcome::Committed
    }
    .await;
    let _ = codey_runtime_core::diagnostic_log::append_diagnostic_log(
        "launcher.deferred_model_sync",
        json!({
            "outcome": outcome,
            "elapsedMs": started.elapsed().as_millis() as u64,
            "fetchedModelCount": fetched_model_count,
            "deliveryQueued": delivery_queued,
            "restartRequired": restart_required,
        }),
    );
    outcome
}

pub(crate) async fn sync_provider_models_for_launch(
    state: &Arc<AppState>,
    allow_third_party_sync: bool,
) -> CodeyConfig {
    let config = state.config.read().await.clone();
    if !config.local_router_enabled {
        return reconcile_current_subagent_defaults(state, None)
            .await
            .map(|(config, _)| config)
            .unwrap_or_else(|error| {
                eprintln!("启动时刷新当前 Codex 线路的子代理模型失败，沿用当前设置：{error}");
                config
            });
    }
    let Some(profile) = config.active_profile() else {
        return config;
    };
    if profile.official_account {
        return reconcile_current_subagent_defaults(state, None)
            .await
            .map(|(config, _)| config)
            .unwrap_or_else(|error| {
                eprintln!("启动时刷新官方线路模型目录失败，沿用当前设置：{error}");
                config
            });
    }
    if !allow_third_party_sync {
        return reconcile_current_subagent_defaults(state, None)
            .await
            .map(|(config, _)| config)
            .unwrap_or_else(|error| {
                eprintln!("启动时刷新已保存第三方线路模型目录失败，沿用当前设置：{error}");
                config
            });
    }
    let Some(provider_id) = config.current_provider_id().map(ToString::to_string) else {
        return config;
    };

    let mut speed_tiers = None;
    let (models, synced) = match tokio::time::timeout(
        STARTUP_PROVIDER_MODEL_SYNC_TIMEOUT,
        fetch_provider_model_catalog(profile.clone()),
    )
    .await
    {
        Ok(Ok(catalog)) => {
            let models = catalog.models;
            speed_tiers = Some(catalog.speed_tiers);
            let fetched_model_count = models.len();
            let (provider_models, synced) =
                startup_model_sync_models_or_fallback(models, config.upstream_models_snapshot());
            if synced {
                eprintln!(
                    "启动时已从「{}」同步 {} 个上游模型",
                    profile.name, fetched_model_count
                );
            } else if config.upstream_models_snapshot().is_some() {
                eprintln!(
                    "启动时「{}」返回空模型列表，沿用已保存的模型支持配置",
                    profile.name
                );
            } else {
                eprintln!(
                    "启动时「{}」返回空模型列表，等待用户同步或手动添加线路模型",
                    profile.name
                );
            }
            (provider_models, synced)
        }
        Ok(Err(error)) => {
            let (models, synced) = startup_model_sync_models_or_fallback(
                Vec::new(),
                config.upstream_models_snapshot(),
            );
            if config.upstream_models_snapshot().is_some() {
                eprintln!(
                    "启动时同步「{}」上游模型失败，沿用已保存的模型支持配置：{error:#}",
                    profile.name
                );
            } else {
                eprintln!(
                    "启动时同步「{}」上游模型失败，未注入未经确认的模型：{error:#}",
                    profile.name
                );
            }
            (models, synced)
        }
        Err(_) => {
            let (models, synced) = startup_model_sync_models_or_fallback(
                Vec::new(),
                config.upstream_models_snapshot(),
            );
            if config.upstream_models_snapshot().is_some() {
                eprintln!(
                    "启动时同步「{}」上游模型超时，沿用已保存的模型支持配置",
                    profile.name
                );
            } else {
                eprintln!(
                    "启动时同步「{}」上游模型超时，未注入未经确认的模型",
                    profile.name
                );
            }
            (models, synced)
        }
    };
    let _config_write_guard = state.config_write_lock.lock().await;
    let latest = state.config.read().await.clone();
    if !latest.local_router_enabled {
        eprintln!("启动时同步模型期间本地路由已关闭，忽略旧线路的同步结果");
        return latest;
    }
    if latest.current_provider_id() != Some(provider_id.as_str()) {
        eprintln!("启动时同步模型期间当前线路已变化，忽略旧线路的同步结果");
        return latest;
    }
    let persistence_base = (!synced).then(|| latest.clone());
    let mut next = config_with_current_provider_model_sync(&latest, models, synced, codex_home());
    if synced && let Some(speed_tiers) = speed_tiers {
        next.upstream_speed_tiers_by_provider
            .insert(provider_id, speed_tiers);
    }
    let committed = commit_startup_model_sync(state, latest, next, synced).await;
    drop(_config_write_guard);
    reconcile_current_subagent_defaults(state, persistence_base.as_ref())
        .await
        .map(|(config, _)| config)
        .unwrap_or_else(|error| {
            eprintln!("启动时刷新第三方线路模型目录失败，沿用当前设置：{error}");
            committed
        })
}

pub(crate) async fn commit_startup_model_sync(
    state: &Arc<AppState>,
    latest: CodeyConfig,
    next: CodeyConfig,
    synced: bool,
) -> CodeyConfig {
    if !latest.local_router_enabled {
        return latest;
    }
    let next = if synced {
        match save_config_to_store(state, next).await {
            Ok(next) => next,
            Err(error) => {
                eprintln!("保存启动时模型同步结果失败，本次启动沿用已持久化模型：{error:#}");
                return latest;
            }
        }
    } else {
        next
    };
    *state.config.write().await = next.clone();
    next
}

#[cfg(test)]
mod deferred_startup_tests {
    use super::*;
    use crate::config::ConfigStore;
    use futures_util::FutureExt;
    use tokio::sync::oneshot;

    const GENERATION: u64 = 3;

    fn state_with_route() -> (tempfile::TempDir, Arc<AppState>) {
        let dir = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(dir.path().join("config.json"));
        let mut profile = ProviderProfile::new("Relay");
        profile.id = "relay".into();
        profile.base_url = "https://relay.invalid/v1".into();
        let config = CodeyConfig {
            local_router_enabled: true,
            settings_revision: 7,
            active_profile_id: profile.id.clone(),
            selected_models_by_provider: BTreeMap::from([("relay".into(), vec!["demo".into()])]),
            profiles: vec![profile],
            ..CodeyConfig::default()
        };
        store.save(&config).unwrap();
        let state = Arc::new(AppState::with_store(store));
        state
            .runtime_generation
            .store(GENERATION, Ordering::Release);
        (dir, state)
    }

    fn catalog() -> provider_models::ProviderModelCatalog {
        provider_models::ProviderModelCatalog::from_official_models(&[
            json!({"slug": "demo", "additional_speed_tiers": ["fast"]}),
            json!({"slug": "new-model"}),
        ])
    }

    async fn pending_fetch(
        state: &Arc<AppState>,
    ) -> (
        oneshot::Sender<provider_models::ProviderModelCatalog>,
        tokio::task::JoinHandle<DeferredStartupModelSyncOutcome>,
    ) {
        let (_, plan) = prepare_provider_models_for_launch_local(state, true).await;
        let (started, waiting) = oneshot::channel();
        let (send, receive) = oneshot::channel();
        let task = tokio::spawn(run_deferred_startup_model_sync_with(
            state.clone(),
            GENERATION,
            plan.unwrap(),
            STARTUP_PROVIDER_MODEL_SYNC_TIMEOUT,
            move |_| async move {
                started.send(()).unwrap();
                Ok(receive.await.unwrap())
            },
        ));
        waiting.await.unwrap();
        (send, task)
    }

    #[tokio::test]
    async fn launch_model_plan_is_local_and_only_schedules_an_imported_third_party_route() {
        let (_dir, state) = state_with_route();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut config = state.config.read().await.clone();
        config.profiles[0].base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let _sync = state.provider_model_sync_lock.lock().await;
        let _write = state.config_write_lock.lock().await;
        for router in [false, true] {
            for official in [false, true] {
                config.local_router_enabled = router;
                config.profiles[0].official_account = official;
                *state.config.write().await = config.clone();
                for allow in [false, true] {
                    let (snapshot, plan) = prepare_provider_models_for_launch_local(&state, allow)
                        .now_or_never()
                        .expect("prelaunch must complete on its first poll");
                    assert_eq!(snapshot, config);
                    assert_eq!(plan.is_some(), router && allow && !official);
                    if let Some(plan) = plan {
                        assert_eq!(
                            Some(plan.provider_id.as_str()),
                            config.current_provider_id()
                        );
                        assert_eq!(Some(plan.profile), config.active_profile());
                    }
                }
            }
        }
        config.profiles[0].official_account = false;
        config.active_profile_id = "missing".into();
        *state.config.write().await = config.clone();
        assert!(
            prepare_provider_models_for_launch_local(&state, true)
                .await
                .1
                .is_none()
        );
        config.profiles.clear();
        *state.config.write().await = config;
        assert!(
            prepare_provider_models_for_launch_local(&state, true)
                .await
                .1
                .is_none()
        );
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[tokio::test]
    async fn delayed_fetch_commits_models_and_speed_tiers_once_over_the_latest_settings() {
        // codex_home() 按进程缓存，真实的目录刷新必须与用户目录和并行测试隔离。
        const TEST_HOME: &str = "CODEY_TEST_DEFERRED_MODEL_SYNC_HOME";
        let Some(home) = std::env::var_os(TEST_HOME) else {
            let home = tempfile::tempdir().unwrap();
            let test_thread = std::thread::current();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", test_thread.name().unwrap(), "--nocapture"])
                .env(TEST_HOME, home.path())
                .env("CODEX_HOME", home.path())
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        };
        assert_eq!(codex_home(), std::path::Path::new(&home));
        model_catalog::write_test_runtime_catalog(
            codex_home(),
            json!({"models":[{
                "slug":"gpt-6-astra", "display_name":"Astra", "base_instructions":"test",
                "default_reasoning_level":"low", "supported_reasoning_levels":[{"effort":"low"}]
            }]}),
            true,
        );
        let (_dir, state) = state_with_route();
        let original = state.config.read().await.clone();
        let (send, task) = pending_fetch(&state).await;
        {
            let _sync = state.provider_model_sync_lock.try_lock().unwrap();
            let _write = state.config_write_lock.try_lock().unwrap();
            let (mut current, plan) = prepare_provider_models_for_launch_local(&state, true)
                .now_or_never()
                .unwrap();
            assert!(plan.is_some());
            assert_eq!(current, original);
            current.settings_revision += 1;
            current.user_scripts.push("local edit".into());
            *state.config.write().await = state.store.persist(current).unwrap();
        }
        send.send(catalog()).unwrap();
        assert_eq!(
            task.await.unwrap(),
            DeferredStartupModelSyncOutcome::Committed
        );
        let saved = state.store.load().unwrap();
        assert_eq!(*state.config.read().await, saved);
        assert_eq!(saved.settings_revision, 9);
        assert_eq!(saved.user_scripts, ["local edit"]);
        assert_eq!(
            saved.upstream_models_by_provider["relay"],
            ["demo", "new-model"]
        );
        assert_eq!(
            saved.upstream_speed_tiers_by_provider["relay"],
            catalog().speed_tiers
        );
        assert!(codex_home().join(model_catalog::relative_path()).is_file());
        let settled = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let status = super::super::super::config_apply::status(&state);
                if status["state"] != "pending" && !status.is_null() {
                    return status;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("enqueued config apply should settle");
        assert_eq!(settled["state"], "saved");

        let before = std::fs::read(state.store.path()).unwrap();
        let before_apply = super::super::super::config_apply::status(&state);
        let (send, task) = pending_fetch(&state).await;
        send.send(catalog()).unwrap();
        assert_eq!(
            task.await.unwrap(),
            DeferredStartupModelSyncOutcome::Unchanged
        );
        assert_eq!(*state.config.read().await, saved);
        assert_eq!(std::fs::read(state.store.path()).unwrap(), before);
        assert_eq!(
            super::super::super::config_apply::status(&state),
            before_apply
        );
    }

    #[tokio::test]
    async fn deferred_sync_enqueues_delivery_for_in_progress_restart_and_normalizes_unchanged() {
        const TEST_HOME: &str = "CODEY_TEST_DEFERRED_MODEL_SYNC_RESTART_HOME";
        let Some(home) = std::env::var_os(TEST_HOME) else {
            let home = tempfile::tempdir().unwrap();
            let test_thread = std::thread::current();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", test_thread.name().unwrap(), "--nocapture"])
                .env(TEST_HOME, home.path())
                .env("CODEX_HOME", home.path())
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        };
        assert_eq!(codex_home(), std::path::Path::new(&home));
        model_catalog::write_test_runtime_catalog(
            codex_home(),
            json!({"models":[{
                "slug":"gpt-6-astra", "display_name":"Astra", "base_instructions":"test",
                "default_reasoning_level":"low", "supported_reasoning_levels":[{"effort":"low"}]
            }]}),
            true,
        );

        let (_dir, state) = state_with_route();
        let mut normalized = state.config.read().await.clone();
        normalized
            .upstream_models_by_provider
            .insert("relay".into(), vec!["demo".into(), "new-model".into()]);
        normalized
            .upstream_speed_tiers_by_provider
            .insert("relay".into(), catalog().speed_tiers);
        normalized = normalized.normalize();
        subagent_policy::reconcile_for_current_provider(&mut normalized, codex_home(), false);
        normalized = normalized.normalize();
        let saved = state.store.persist(normalized).unwrap();
        *state.config.write().await = saved.clone();
        let before = std::fs::read(state.store.path()).unwrap();
        // Return the same models with extra whitespace: normalizing before comparison
        // avoids a spurious settings_revision bump or disk rewrite.
        let (_, plan) = prepare_provider_models_for_launch_local(&state, true).await;
        let outcome = run_deferred_startup_model_sync_with(
            state.clone(),
            GENERATION,
            plan.unwrap(),
            STARTUP_PROVIDER_MODEL_SYNC_TIMEOUT,
            |_| async {
                Ok(provider_models::ProviderModelCatalog {
                    models: vec![" demo ".into(), "new-model".into()],
                    speed_tiers: catalog().speed_tiers,
                })
            },
        )
        .await;
        assert_eq!(outcome, DeferredStartupModelSyncOutcome::Unchanged);
        assert_eq!(*state.config.read().await, saved);
        assert_eq!(std::fs::read(state.store.path()).unwrap(), before);
        assert!(super::super::super::config_apply::status(&state).is_null());

        // When a restart starts while delivery is queued, config_apply waits for restart_settled
        // without holding runtime_operation and delivers once restart finishes.
        let (_dir, restart_state) = state_with_route();
        restart_state
            .restart_in_progress
            .store(true, Ordering::Release);
        let (_, plan) = prepare_provider_models_for_launch_local(&restart_state, true).await;
        let outcome = run_deferred_startup_model_sync_with(
            restart_state.clone(),
            GENERATION,
            plan.unwrap(),
            STARTUP_PROVIDER_MODEL_SYNC_TIMEOUT,
            |_| async { Ok(catalog()) },
        )
        .await;
        assert_eq!(outcome, DeferredStartupModelSyncOutcome::Committed);
        assert_eq!(
            super::super::super::config_apply::status(&restart_state)["state"],
            "pending"
        );
        restart_state
            .restart_in_progress
            .store(false, Ordering::Release);
        restart_state.restart_settled.notify_waiters();
        let settled = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let status = super::super::super::config_apply::status(&restart_state);
                if status["state"] != "pending" {
                    return status;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("queued delivery should settle after restart finishes");
        assert_eq!(settled["state"], "saved");
    }

    #[tokio::test]
    async fn obsolete_runtime_skips_fetch_and_discards_an_in_flight_response() {
        for shutdown in [false, true] {
            let (_dir, state) = state_with_route();
            let before = state.config.read().await.clone();
            let disk = std::fs::read(state.store.path()).unwrap();
            let (send, task) = pending_fetch(&state).await;
            if shutdown {
                state.shutting_down.store(true, Ordering::Release);
            } else {
                state.runtime_generation.fetch_add(1, Ordering::AcqRel);
            }
            send.send(catalog()).unwrap();
            assert_eq!(
                task.await.unwrap(),
                DeferredStartupModelSyncOutcome::StaleRuntime
            );
            let (_, plan) = prepare_provider_models_for_launch_local(&state, true).await;
            assert_eq!(
                run_deferred_startup_model_sync_with(
                    state.clone(),
                    GENERATION,
                    plan.unwrap(),
                    STARTUP_PROVIDER_MODEL_SYNC_TIMEOUT,
                    |_| -> std::future::Pending<_> { panic!("stale fetch") }
                )
                .await,
                DeferredStartupModelSyncOutcome::StaleRuntime
            );
            assert_eq!(*state.config.read().await, before);
            assert_eq!(std::fs::read(state.store.path()).unwrap(), disk);
        }
    }

    #[tokio::test]
    async fn changed_route_profile_endpoint_or_router_mode_discards_the_response() {
        let edits: [fn(&mut CodeyConfig); 5] = [
            |c| {
                let mut route = c.profiles[0].clone();
                route.id = "other".into();
                c.active_profile_id.clone_from(&route.id);
                c.profiles.push(route);
            },
            |c| {
                c.profiles[0].source_provider_id = Some("relay".into());
                c.profiles[0].id = "replacement".into();
                c.active_profile_id = "replacement".into();
            },
            |c| c.profiles[0].base_url = "https://changed.invalid/v1".into(),
            |c| c.profiles[0].official_account = true,
            |c| c.local_router_enabled = false,
        ];
        for edit in edits {
            let (_dir, state) = state_with_route();
            let (send, task) = pending_fetch(&state).await;
            let mut latest = state.config.read().await.clone();
            edit(&mut latest);
            let latest = state.store.persist(latest).unwrap();
            *state.config.write().await = latest.clone();
            let disk = std::fs::read(state.store.path()).unwrap();
            send.send(catalog()).unwrap();
            assert_eq!(
                task.await.unwrap(),
                DeferredStartupModelSyncOutcome::TargetChanged
            );
            assert_eq!(*state.config.read().await, latest);
            assert_eq!(std::fs::read(state.store.path()).unwrap(), disk);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn timeout_error_and_empty_fetch_preserve_saved_models() {
        use DeferredStartupModelSyncOutcome::{Empty, FetchFailed, TimedOut};
        let (_dir, state) = state_with_route();
        let mut before = state.config.read().await.clone();
        before
            .upstream_models_by_provider
            .insert("relay".into(), vec!["saved".into()]);
        let before = state.store.persist(before).unwrap();
        *state.config.write().await = before.clone();
        let disk = std::fs::read(state.store.path()).unwrap();
        for expected in [TimedOut, FetchFailed, Empty] {
            let (_, plan) = prepare_provider_models_for_launch_local(&state, true).await;
            let result = run_deferred_startup_model_sync_with(
                state.clone(),
                GENERATION,
                plan.unwrap(),
                STARTUP_PROVIDER_MODEL_SYNC_TIMEOUT,
                |_| async {
                    match expected {
                        TimedOut => std::future::pending().await,
                        FetchFailed => anyhow::bail!("mock upstream failure"),
                        _ => Ok(Default::default()),
                    }
                },
            )
            .await;
            assert_eq!(result, expected);
            assert_eq!(*state.config.read().await, before);
            assert_eq!(std::fs::read(state.store.path()).unwrap(), disk);
        }
    }
}
