use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::error_log;

const MAX_INSTALLED_PLUGINS_CACHE: usize = 16;
const MAX_MARKETPLACE_ENTRIES_CACHE: usize = 16;
const MAX_MARKETPLACE_CACHE_BYTES: usize = 4 * 1024 * 1024;
type MarketplaceEntries = Vec<(String, Map<String, Value>)>;

#[derive(Clone)]
enum PluginFileData {
    Installed(Arc<HashMap<String, bool>>),
    Marketplace(Arc<MarketplaceEntries>),
}

impl PluginFileData {
    fn retained_bytes(&self) -> usize {
        fn object_bytes(object: &Map<String, Value>) -> usize {
            // preserve_order stores each hash/key/value in an IndexMap entry plus a hash index.
            const ENTRY_BYTES: usize = size_of::<(usize, String, Value)>() + size_of::<usize>();
            object
                .iter()
                .map(|(key, value)| ENTRY_BYTES + key.capacity() + value_bytes(value))
                .sum()
        }
        fn value_bytes(value: &Value) -> usize {
            match value {
                Value::String(text) => text.capacity(),
                Value::Array(items) => {
                    items.capacity() * size_of::<Value>()
                        + items.iter().map(value_bytes).sum::<usize>()
                }
                Value::Object(object) => object_bytes(object),
                _ => 0,
            }
        }
        match self {
            Self::Installed(map) => {
                2 * map.capacity() * size_of::<(String, bool)>()
                    + map.keys().map(String::capacity).sum::<usize>()
            }
            Self::Marketplace(entries) => {
                entries.capacity() * size_of::<(String, Map<String, Value>)>()
                    + entries
                        .iter()
                        .map(|(id, template)| id.capacity() + object_bytes(template))
                        .sum::<usize>()
            }
        }
    }
}

struct CachedPluginFile {
    path: PathBuf,
    fingerprint: Option<[u8; 32]>,
    data: PluginFileData,
    bytes: usize,
}

#[derive(Default)]
struct PluginFileCache(VecDeque<CachedPluginFile>);

impl PluginFileCache {
    fn get(&mut self, path: &Path, fingerprint: Option<[u8; 32]>) -> Option<PluginFileData> {
        let index = self
            .0
            .iter()
            .position(|entry| entry.path == path && entry.fingerprint == fingerprint)?;
        let entry = self.0.remove(index)?;
        let data = entry.data.clone();
        self.0.push_back(entry);
        Some(data)
    }

    fn insert(&mut self, entry: CachedPluginFile) {
        self.0.retain(|cached| cached.path != entry.path);
        if entry.bytes > MAX_MARKETPLACE_CACHE_BYTES {
            return;
        }
        let limit = match entry.data {
            PluginFileData::Installed(_) => MAX_INSTALLED_PLUGINS_CACHE,
            PluginFileData::Marketplace(_) => MAX_MARKETPLACE_ENTRIES_CACHE,
        };
        let same_kind = |cached: &CachedPluginFile| {
            std::mem::discriminant(&cached.data) == std::mem::discriminant(&entry.data)
        };
        if self.0.iter().filter(|cached| same_kind(cached)).count() >= limit
            && let Some(oldest) = self.0.iter().position(same_kind)
        {
            self.0.remove(oldest);
        }
        let mut bytes = self.0.iter().map(|cached| cached.bytes).sum::<usize>() + entry.bytes;
        while bytes > MAX_MARKETPLACE_CACHE_BYTES {
            bytes -= self
                .0
                .pop_front()
                .expect("oversized entries were excluded")
                .bytes;
        }
        self.0.push_back(entry);
    }
}

static PLUGIN_FILE_CACHE: Mutex<PluginFileCache> = Mutex::new(PluginFileCache(VecDeque::new()));

fn cache_plugins(
    file_cache: &Mutex<PluginFileCache>,
    path: PathBuf,
    fingerprint: Option<[u8; 32]>,
    data: PluginFileData,
) {
    let bytes = size_of::<CachedPluginFile>() + path.capacity() + data.retained_bytes();
    if let Ok(mut cache) = file_cache.lock() {
        cache.insert(CachedPluginFile {
            path,
            fingerprint,
            data,
            bytes,
        });
    }
}

/// Repairs the official/local marketplace registration without touching the
/// Codex installation directory. The core crate owns the platform-specific
/// config format and embedded marketplace snapshot; Codey only exposes a small,
/// renderer-friendly status/list API around it.
pub fn ensure_marketplaces(home: &Path) -> Result<Value> {
    let remote =
        codey_runtime_core::plugin_marketplace::ensure_openai_curated_remote_marketplace_available(
            home,
        )
        .context("初始化 Codey 内置插件市场失败")?;
    let curated_changed =
        codey_runtime_core::plugin_marketplace::ensure_openai_curated_marketplace_config(home)
            .context("迁移插件市场兼容配置失败")?;
    let role_changed =
        codey_runtime_core::plugin_marketplace::ensure_role_specific_plugins_marketplace_config(
            home,
        )
        .context("注册本地工具插件市场失败")?;
    let official = codey_runtime_core::plugin_marketplace::openai_curated_marketplace_status(home);
    let remote_status =
        codey_runtime_core::plugin_marketplace::openai_curated_remote_marketplace_status(home);
    Ok(json!({
        "officialMarketplace": official.marketplace_root.is_some(),
        "officialPath": official.marketplace_root,
        "remoteMarketplace": remote_status.marketplace_root.is_some(),
        "remoteRegistered": remote_status.config_registered,
        "remotePath": remote_status.marketplace_root,
        "managedConfigCompatible": official.config_registered,
        "initializedRemote": remote.initialized,
        "configuredRemote": remote.configured,
        "configChanged": remote.configured || curated_changed || role_changed,
    }))
}

/// Reads marketplace availability and registration without creating files or
/// changing Codex configuration. Repairs are deliberately kept in
/// `ensure_marketplaces` so opening Codey settings remains side-effect free.
pub fn marketplaces_status(home: &Path) -> Value {
    let official = codey_runtime_core::plugin_marketplace::openai_curated_marketplace_status(home);
    let remote =
        codey_runtime_core::plugin_marketplace::openai_curated_remote_marketplace_status(home);
    let official_marketplace = official.marketplace_root.is_some();
    let remote_marketplace = remote.marketplace_root.is_some();
    let managed_config_compatible = official.config_registered;
    let needs_repair =
        !remote_marketplace || !remote.config_registered || !managed_config_compatible;
    json!({
        "officialMarketplace": official_marketplace,
        "officialPath": official.marketplace_root,
        "remoteMarketplace": remote_marketplace,
        "remoteRegistered": remote.config_registered,
        "remotePath": remote.marketplace_root,
        "managedConfigCompatible": managed_config_compatible,
        "needsRepair": needs_repair,
        "computerUse": crate::computer_use::status(home),
    })
}

pub fn list_plugins(home: &Path) -> Result<Value> {
    list_plugins_with_cache(home, &PLUGIN_FILE_CACHE)
}

fn list_plugins_with_cache(home: &Path, file_cache: &Mutex<PluginFileCache>) -> Result<Value> {
    let installed = installed_plugins(home, file_cache)?;
    let mut plugins = Vec::new();
    for marketplace_path in marketplace_paths(home) {
        let bytes = match fs::read(&marketplace_path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                error_log::record_failure(
                    "patch_status_failed",
                    "read_plugin_marketplace_file",
                    // 去重只看错误文本，带上路径才不会吞掉其他文件的同类错误。
                    format!("{}: {error}", marketplace_path.display()),
                    serde_json::json!({
                        "path": marketplace_path,
                    }),
                );
                continue;
            }
        };
        let fingerprint = Some(Sha256::digest(&bytes).into());
        let cached = file_cache
            .lock()
            .ok()
            .and_then(|mut cache| cache.get(&marketplace_path, fingerprint));
        let entries = if let Some(PluginFileData::Marketplace(entries)) = cached {
            entries
        } else {
            let mut marketplace = match serde_json::from_slice::<Value>(&bytes) {
                Ok(marketplace) => marketplace,
                Err(error) => {
                    error_log::record_failure(
                        "patch_status_failed",
                        "parse_plugin_marketplace_file",
                        format!("{}: {error}", marketplace_path.display()),
                        serde_json::json!({
                            "path": marketplace_path,
                        }),
                    );
                    continue;
                }
            };
            let marketplace_name = marketplace
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("local")
                .to_string();
            let root = marketplace_path
                .parent()
                .and_then(Path::parent)
                .and_then(Path::parent)
                .map(Path::to_path_buf)
                .unwrap_or_else(|| home.join(".tmp").join("plugins"));
            let Some(entries) = marketplace
                .get_mut("plugins")
                .and_then(Value::as_array_mut)
                .map(std::mem::take)
            else {
                continue;
            };
            let mut parsed_entries = Vec::with_capacity(entries.len());
            for entry in entries {
                let Value::Object(mut object) = entry else {
                    continue;
                };
                let name = object
                    .get("name")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        object
                            .get("id")
                            .and_then(Value::as_str)
                            .and_then(|id| id.split('@').next())
                    })
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                if name.is_empty() {
                    continue;
                }
                let plugin_root = root.join("plugins").join(&name);
                let id = format!("{name}@{marketplace_name}");
                object.insert("name".into(), Value::String(name.clone()));
                object.insert("id".into(), Value::String(id.clone()));
                object.insert(
                    "marketplaceName".into(),
                    Value::String(marketplace_name.clone()),
                );
                object.insert(
                    "marketplacePath".into(),
                    Value::String(marketplace_path.to_string_lossy().to_string()),
                );
                object.insert(
                    "localPath".into(),
                    Value::String(plugin_root.to_string_lossy().to_string()),
                );
                merge_manifest(&mut object, &plugin_root);
                parsed_entries.push((id, object));
            }
            let entries = Arc::new(parsed_entries);
            cache_plugins(
                file_cache,
                marketplace_path,
                fingerprint,
                PluginFileData::Marketplace(Arc::clone(&entries)),
            );
            entries
        };
        for (id, template) in entries.iter() {
            let mut object = template.clone();
            object.insert("installed".into(), Value::Bool(installed.contains_key(id)));
            object.insert(
                "enabled".into(),
                Value::Bool(installed.get(id).copied().unwrap_or(false)),
            );
            plugins.push(Value::Object(object));
        }
    }
    let count = plugins.len();
    Ok(json!({"plugins": plugins, "count": count}))
}

fn marketplace_paths(home: &Path) -> [PathBuf; 5] {
    [
        home.join(".tmp/plugins/.agents/plugins/marketplace.json"),
        home.join(".tmp/plugins/.agents/plugins/api_marketplace.json"),
        home.join(".tmp/plugins-remote/.agents/plugins/marketplace.json"),
        home.join(".tmp/marketplaces/role-specific-plugins/.agents/plugins/marketplace.json"),
        crate::computer_use::marketplace_path(home),
    ]
}

fn merge_manifest(plugin: &mut Map<String, Value>, plugin_root: &Path) {
    let manifest_path = plugin_root.join(".codex-plugin/plugin.json");
    let Ok(bytes) = fs::read(manifest_path) else {
        return;
    };
    let Ok(manifest) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(manifest) = manifest.as_object() else {
        return;
    };
    for key in [
        "displayName",
        "description",
        "keywords",
        "interface",
        "logoPath",
        "composerIconPath",
    ] {
        if let Some(value) = manifest.get(key) {
            plugin
                .entry(key.to_string())
                .or_insert_with(|| value.clone());
        }
    }
}

fn installed_plugins(
    home: &Path,
    file_cache: &Mutex<PluginFileCache>,
) -> Result<Arc<HashMap<String, bool>>> {
    let config_path = home.join("config.toml");
    let fingerprint = match fs::read(&config_path) {
        Ok(bytes) => Some(Some(Sha256::digest(bytes).into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(None),
        Err(_) => None,
    };
    if let Some(fingerprint) = fingerprint
        && let Some(PluginFileData::Installed(map)) = file_cache
            .lock()
            .ok()
            .and_then(|mut cache| cache.get(&config_path, fingerprint))
    {
        return Ok(map);
    }
    let snapshot = codey_runtime_core::config_manager::ConfigManager::for_home(home)
        .load()
        .context("读取插件安装配置失败")?;
    let map = snapshot
        .document()
        .get("plugins")
        .and_then(|item| item.as_table_like())
        .map(|table| {
            table
                .iter()
                .map(|(key, item)| {
                    let enabled = item
                        .as_table_like()
                        .and_then(|table| table.get("enabled"))
                        .and_then(|value| value.as_bool())
                        .unwrap_or(true);
                    (key.to_string(), enabled)
                })
                .collect::<HashMap<_, _>>()
        })
        .unwrap_or_default();
    let map = Arc::new(map);
    if let Some(fingerprint) = fingerprint {
        cache_plugins(
            file_cache,
            config_path,
            fingerprint,
            PluginFileData::Installed(Arc::clone(&map)),
        );
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_caches_bound_both_kinds_and_share_a_byte_budget() {
        let mut cache = PluginFileCache::default();
        let entries = Arc::new(Vec::new());
        let installed = PluginFileData::Installed(Arc::default());
        let marketplace = PluginFileData::Marketplace(Arc::clone(&entries));
        let file = |path: String, data, bytes| CachedPluginFile {
            path: path.into(),
            fingerprint: None,
            data,
            bytes,
        };
        for i in 0..MAX_INSTALLED_PLUGINS_CACHE {
            cache.insert(file(format!("i{i}"), installed.clone(), 1));
        }
        for i in 0..MAX_MARKETPLACE_ENTRIES_CACHE {
            cache.insert(file(format!("m{i}"), marketplace.clone(), 1));
        }
        assert!(cache.get(Path::new("i0"), None).is_some());
        assert!(cache.get(Path::new("m0"), None).is_some());
        cache.insert(file("new-installed".into(), installed.clone(), 1));
        cache.insert(file("new-market".into(), marketplace.clone(), 1));
        assert_eq!(
            cache.0.len(),
            MAX_INSTALLED_PLUGINS_CACHE + MAX_MARKETPLACE_ENTRIES_CACHE
        );
        assert!(cache.get(Path::new("i1"), None).is_none());
        assert!(cache.get(Path::new("m1"), None).is_none());
        let Some(PluginFileData::Marketplace(hit)) = cache.get(Path::new("m0"), None) else {
            panic!("expected marketplace hit")
        };
        assert!(Arc::ptr_eq(&entries, &hit));
        assert!(cache.get(Path::new("i0"), None).is_some());
        cache.insert(file(
            "large".into(),
            marketplace.clone(),
            MAX_MARKETPLACE_CACHE_BYTES - 1,
        ));
        assert_eq!(cache.0.len(), 2);
        assert!(cache.get(Path::new("i0"), None).is_some());
        assert!(cache.get(Path::new("m0"), None).is_none());
        cache.insert(file(
            "large".into(),
            marketplace,
            MAX_MARKETPLACE_CACHE_BYTES,
        ));
        assert_eq!(cache.0.len(), 1);
        cache.insert(file(
            "large".into(),
            installed,
            MAX_MARKETPLACE_CACHE_BYTES + 1,
        ));
        assert!(cache.0.is_empty());

        let mut template = Map::new();
        template.insert(
            "description".into(),
            Value::String("x".repeat(MAX_MARKETPLACE_CACHE_BYTES)),
        );
        let manifest = PluginFileData::Marketplace(Arc::new(vec![("id".into(), template)]));
        assert!(manifest.retained_bytes() > MAX_MARKETPLACE_CACHE_BYTES);
    }

    #[test]
    fn plugin_list_reuses_all_four_cache_entries_for_125_plugins() {
        use std::fmt::Write;

        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let [main, api, remote, ..] = marketplace_paths(home);
        let manifest = serde_json::to_vec(&json!({
            "description": "Search issues and manage projects",
            "keywords": ["search", "issues"],
            "interface": {
                "displayName": "Issue tracker", "brandColor": "#5E6AD2",
                "category": "Productivity", "developerName": "Example",
                "logo": "./assets/logo.png", "composerIcon": "./assets/icon.svg",
                "shortDescription": "Manage projects", "longDescription": "Search, create and update issues",
                "defaultPrompt": ["Find open issues"], "capabilities": ["read", "write"],
                "screenshots": ["./assets/preview.png"], "websiteURL": "https://example.com"
            }
        })).unwrap();
        let mut config = String::new();
        for (path, market, count) in [(main, "main", 65), (api, "api", 50), (remote, "remote", 10)]
        {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let plugin_dir = path.ancestors().nth(3).unwrap().join("plugins");
            let mut plugins = Vec::new();
            for i in 0..count {
                let name = format!("{market}-{i}");
                let manifest_dir = plugin_dir.join(&name).join(".codex-plugin");
                fs::create_dir_all(&manifest_dir).unwrap();
                fs::write(manifest_dir.join("plugin.json"), &manifest).unwrap();
                plugins.push(json!({
                    "name": name, "category": "Productivity",
                    "source": {"source": "local", "path": format!("./plugins/{name}")},
                    "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"}
                }));
                writeln!(config, "[plugins.\"{name}@{market}\"]\nenabled = true").unwrap();
            }
            fs::write(
                path,
                json!({"name": market, "plugins": plugins}).to_string(),
            )
            .unwrap();
        }
        fs::write(home.join("config.toml"), config).unwrap();
        let cache = Mutex::default();
        let first = list_plugins_with_cache(home, &cache).unwrap();
        assert_eq!(first["count"], 125);
        assert_eq!(
            first["plugins"][0]["interface"]["defaultPrompt"][0],
            "Find open issues"
        );
        assert_eq!(first["plugins"][0]["enabled"], true);
        let previous: Vec<_> = {
            let cache = cache.lock().unwrap();
            let bytes = cache.0.iter().map(|file| file.bytes).sum::<usize>();
            assert!(bytes < MAX_MARKETPLACE_CACHE_BYTES / 2, "{bytes} bytes");
            cache.0.iter().map(|file| file.data.clone()).collect()
        };
        assert_eq!(previous.len(), 4);
        assert_eq!(list_plugins_with_cache(home, &cache).unwrap(), first);
        let cache = cache.lock().unwrap();
        assert_eq!(cache.0.len(), 4);
        for (first, second) in previous.iter().zip(&cache.0) {
            assert!(
                match (first, &second.data) {
                    (PluginFileData::Installed(a), PluginFileData::Installed(b)) =>
                        Arc::ptr_eq(a, b),
                    (PluginFileData::Marketplace(a), PluginFileData::Marketplace(b)) =>
                        Arc::ptr_eq(a, b),
                    _ => false,
                },
                "cache miss for {}",
                second.path.display()
            );
        }
    }

    fn write_marketplace(home: &Path, directory: &str, name: &str, plugin: &str) {
        let root = home.join(".tmp").join(directory);
        fs::create_dir_all(root.join(".agents").join("plugins")).unwrap();
        let manifest_dir = root.join("plugins").join(plugin).join(".codex-plugin");
        fs::create_dir_all(&manifest_dir).unwrap();
        fs::write(
            manifest_dir.join("plugin.json"),
            json!({"name": plugin}).to_string(),
        )
        .unwrap();
        fs::write(
            root.join(".agents")
                .join("plugins")
                .join("marketplace.json"),
            serde_json::to_vec(&json!({
                "name": name,
                "plugins": [{"name": plugin, "path": format!("./plugins/{plugin}")}],
            }))
            .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn plugin_list_distinguishes_installed_and_enabled() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        write_marketplace(home, "plugins-remote", "codey-curated", "sales");
        for (config, installed, enabled) in [
            ("", false, false),
            (
                "[plugins.\"sales@codey-curated\"]\nenabled = false\n",
                true,
                false,
            ),
            (
                "[plugins.\"sales@codey-curated\"]\nenabled = true\n",
                true,
                true,
            ),
            ("[plugins.\"sales@codey-curated\"]\n", true, true),
        ] {
            fs::write(home.join("config.toml"), config).unwrap();
            let listing = list_plugins(home).unwrap();
            assert_eq!(listing["plugins"][0]["installed"], installed);
            assert_eq!(listing["plugins"][0]["enabled"], enabled);
        }
    }

    #[test]
    fn plugin_list_reports_invalid_config_instead_of_uninstalled_plugins() {
        let temp = tempfile::tempdir().unwrap();
        write_marketplace(temp.path(), "plugins-remote", "codey-curated", "sales");
        fs::write(temp.path().join("config.toml"), "[plugins\n").unwrap();
        assert!(list_plugins(temp.path()).is_err());
    }

    #[test]
    fn marketplace_status_is_read_only_when_repair_is_needed() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let config_path = home.join("config.toml");
        let original = b"model_provider = \"openai\"\n";
        fs::write(&config_path, original).unwrap();

        let status = marketplaces_status(home);

        assert_eq!(status["needsRepair"], true);
        assert_eq!(status["officialMarketplace"], false);
        assert_eq!(status["remoteMarketplace"], false);
        assert_eq!(status["computerUse"]["ready"], false);
        assert_eq!(list_plugins(home).unwrap()["count"], 0);
        assert_eq!(fs::read(&config_path).unwrap(), original);
        assert!(!home.join(".tmp").exists());
    }

    #[test]
    fn marketplace_repair_installs_the_embedded_snapshot() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();

        let repair = ensure_marketplaces(home).unwrap();
        let status = marketplaces_status(home);

        assert_eq!(repair["initializedRemote"], true);
        assert_eq!(repair["configuredRemote"], true);
        assert_eq!(status["officialMarketplace"], false);
        assert_eq!(status["remoteMarketplace"], true);
        assert_eq!(status["remoteRegistered"], true);
        assert_eq!(status["managedConfigCompatible"], true);
        assert_eq!(status["needsRepair"], false);
        assert_eq!(status["computerUse"]["ready"], false);
        assert!(!home.join(".tmp/marketplaces/codey-local").exists());
        assert!(
            !fs::read_to_string(home.join("config.toml"))
                .unwrap()
                .contains("codey-local")
        );
        assert!(
            list_plugins(home).unwrap()["plugins"]
                .as_array()
                .unwrap()
                .iter()
                .all(|entry| entry["id"] != "codey-computer-use@codey-local")
        );
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn desktop_plugin_preparation_is_independent_of_marketplace_repair() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        crate::computer_use::prepare(home).unwrap();
        let listed = list_plugins(home).unwrap();
        let plugin = listed["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == "codey-computer-use@codey-local")
            .unwrap();
        assert_eq!(plugin["installed"], false);
        assert_eq!(plugin["enabled"], false);
        assert_eq!(plugin["interface"]["displayName"], "Codey Computer Use");
        assert_eq!(plugin["policy"]["installation"], "AVAILABLE");
        let marketplace = crate::computer_use::marketplace_path(home);
        fs::remove_file(&marketplace).unwrap();
        ensure_marketplaces(home).unwrap();
        assert!(!marketplace.exists());
        let status = marketplaces_status(home);
        assert_eq!(status["needsRepair"], false);
        assert_eq!(status["computerUse"]["ready"], false);
        crate::computer_use::prepare(home).unwrap();
        assert_eq!(marketplaces_status(home)["computerUse"]["ready"], true);
    }

    #[test]
    fn marketplace_repair_preserves_custom_desktop_marketplace() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        fs::write(
            home.join("config.toml"),
            "[marketplaces.codey-local]\nsource_type='local'\nsource='/custom'\n",
        )
        .unwrap();
        ensure_marketplaces(home).unwrap();
        assert!(!home.join(".tmp/marketplaces/codey-local").exists());
        let config = codey_runtime_core::config_manager::ConfigManager::for_home(home)
            .load()
            .unwrap();
        assert_eq!(
            config.document()["marketplaces"]["codey-local"]["source"].as_str(),
            Some("/custom")
        );
        assert_eq!(marketplaces_status(home)["needsRepair"], false);
    }

    #[test]
    fn marketplace_repair_replaces_managed_reserved_entries() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let official_root = home.join(".tmp").join("plugins");
        let remote_root = home.join(".tmp").join("plugins-remote");
        fs::write(
            home.join("config.toml"),
            format!(
                r#"model = "gpt-5"

[marketplaces.openai-curated]
source_type = "local"
source = {}

[marketplaces.openai-api-curated]
source_type = "local"
source = {}

[marketplaces.openai-curated-remote]
source_type = "local"
source = {}
"#,
                toml_edit::value(format!(r"\\?\{}", official_root.display())),
                toml_edit::value(format!(r"\\?\{}", official_root.display())),
                toml_edit::value(format!(r"\\?\{}", remote_root.display())),
            ),
        )
        .unwrap();

        let repair = ensure_marketplaces(home).unwrap();
        let status = marketplaces_status(home);
        let config = fs::read_to_string(home.join("config.toml")).unwrap();
        let parsed = config.parse::<toml_edit::DocumentMut>().unwrap();
        let marketplaces = parsed["marketplaces"].as_table().unwrap();

        assert_eq!(repair["initializedRemote"], true);
        assert!(marketplaces.get("openai-curated").is_none());
        assert!(marketplaces.get("openai-api-curated").is_none());
        assert!(marketplaces.get("openai-curated-remote").is_none());
        assert_eq!(
            marketplaces["codey-curated"]["source"].as_str(),
            Some(
                if cfg!(windows) {
                    format!(r"\\?\{}", remote_root.display())
                } else {
                    remote_root.to_string_lossy().into_owned()
                }
                .as_str()
            )
        );
        assert_eq!(parsed["model"].as_str(), Some("gpt-5"));
        assert_eq!(status["needsRepair"], false);
    }

    #[test]
    fn marketplace_status_repairs_cached_remote_registration() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        write_marketplace(
            home,
            "plugins-remote",
            "openai-curated-remote",
            "product-design",
        );

        let before = marketplaces_status(home);
        let repair = ensure_marketplaces(home).unwrap();
        let after = marketplaces_status(home);

        assert_eq!(before["remoteMarketplace"], true);
        assert_eq!(before["remoteRegistered"], false);
        assert_eq!(before["needsRepair"], true);
        assert_eq!(repair["configuredRemote"], true);
        assert_eq!(after["remoteRegistered"], true);
        assert_eq!(after["managedConfigCompatible"], true);
        assert_eq!(after["needsRepair"], false);
    }
}
