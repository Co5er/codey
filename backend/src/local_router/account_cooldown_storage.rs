//! Only active cooldowns cross restarts. Never persist credentials, usage payloads or turn state.
use std::io::{ErrorKind, Read};
use std::path::Path;

use super::*;
use crate::official_accounts::OfficialAccountStore;

const FILE: &str = "official-account-cooldowns.json";
const MAX_BYTES: u64 = 4 * 1024 * 1024;
static WRITER: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
struct Saved {
    version: u8,
    entries: Vec<SavedEntry>,
}

// Private bookkeeping is deliberately absent from the public API. A longer-lived
// record can be informational even though its key also holds a shorter switch.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedEntry {
    entry: Cooldown,
    last_seen_at: u64,
    switch_until: Option<u64>,
    usage_resets: [Option<u64>; 2],
}

pub(super) fn source<'de, D: Deserializer<'de>>(d: D) -> Result<CooldownSource, D::Error> {
    let value = String::deserialize(d)?;
    [
        "resets_at",
        "resets_in_seconds",
        "rate_limit_headers",
        "retry_after",
        "usage_snapshot",
        "default",
    ]
    .into_iter()
    .find(|s| *s == value)
    .ok_or_else(|| serde::de::Error::custom("unknown cooldown source"))
}

pub(super) fn load(
    path: &Path,
    accounts: &OfficialAccountStore,
    now: u64,
) -> anyhow::Result<(Vec<Cooldown>, bool)> {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok((vec![], false)),
        Err(e) => return Err(e.into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    anyhow::ensure!(bytes.len() as u64 <= MAX_BYTES, "冷却缓存过大");
    let saved: Saved = serde_json::from_slice(&bytes)?;
    anyhow::ensure!(
        saved.version == 1 && saved.entries.len() <= CAPACITY,
        "冷却缓存格式无效"
    );
    let mut active = Vec::<Cooldown>::new();
    let count = saved.entries.len();
    for saved in saved.entries {
        let mut entry = saved.entry;
        if !valid_until(now, entry.cause.until)
            || entry.set_at == 0
            || entry.set_at > saved.last_seen_at
            || saved.last_seen_at > now.saturating_add(1)
            || entry.key.account_id.is_empty()
            || !entry
                .key
                .account_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || entry.key.limit_family.is_empty()
            || entry.models.len() > MAX_MODELS
            || active.iter().any(|e| e.key == entry.key)
            || !accounts.account_path(&entry.key.account_id).is_file()
        {
            continue;
        }
        entry.last_seen_at = saved.last_seen_at;
        entry.switch_until = saved
            .switch_until
            .filter(|&t| t > now && t <= entry.cause.until);
        entry.usage_resets = saved
            .usage_resets
            .map(|t| t.filter(|t| *t > now && *t <= entry.cause.until));
        active.push(entry);
    }
    let prune = active.len() < count;
    Ok((active, prune))
}

fn report(operation: &'static str, error: anyhow::Error) {
    // Never include the file contents (or a serde error quoting a field) in diagnostics.
    crate::error_log::enqueue_failure(
        "official_cooldown_storage_failed",
        operation,
        "官方账号冷却缓存读写失败，本次继续使用内存记录".into(),
        json!({"io": error.downcast_ref::<std::io::Error>().map(|e| format!("{:?}", e.kind()))}),
    );
}

pub(crate) fn initialize(config: &Path, mode: FailoverMode, disabled_accounts: BTreeSet<String>) {
    let path = config.with_file_name(FILE);
    let accounts = OfficialAccountStore::for_config_path(config);
    let (entries, dirty) = if mode == FailoverMode::Off {
        (Vec::new(), path.is_file())
    } else {
        load(&path, &accounts, unix_timestamp()).unwrap_or_else(|err| {
            report("read_cooldowns", err);
            (Vec::new(), false)
        })
    };
    with_table(|table, now| {
        table.set_mode(mode);
        table.disabled_accounts = disabled_accounts;
        table.path = Some(path);
        table.entries = entries;
        table.dirty = dirty;
        table.clear_matching(now, "expired", |e| e.cause.until <= now);
    });
}

pub(super) fn save(path: &Path, entries: Vec<Cooldown>) -> anyhow::Result<()> {
    let entries = entries
        .into_iter()
        .map(|mut entry| {
            entry.request_id = None;
            SavedEntry {
                last_seen_at: entry.last_seen_at,
                switch_until: entry.switch_until,
                usage_resets: entry.usage_resets,
                entry,
            }
        })
        .collect();
    let bytes = serde_json::to_vec(&Saved {
        version: 1,
        entries,
    })?;
    anyhow::ensure!(bytes.len() as u64 <= MAX_BYTES, "冷却缓存过大");
    crate::fs_util::atomic_write_private_with_parent(path, &bytes)
}

// One writer per burst. A mutation during I/O either gets the next iteration
// or starts a fresh worker after the flag is cleared under the table lock.
pub(super) fn schedule_flush() {
    fn drain() {
        loop {
            std::thread::sleep(std::time::Duration::from_millis(20));
            flush();
            let mut table = lock_table();
            if !table.dirty || table.path.is_none() {
                table.flush_scheduled = false;
                return;
            }
        }
    }
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn_blocking(drain);
    } else if let Err(error) = std::thread::Builder::new()
        .name("codey-cooldowns".into())
        .spawn(drain)
    {
        lock_table().flush_scheduled = false;
        report("schedule_cooldowns", error.into());
    }
}

// Take the latest state *after* serializing writers. Never hold the router's
// shared table lock across filesystem operations or write a stale snapshot last.
pub(super) fn flush() {
    let _writer = WRITER
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (path, entries) = {
        let mut table = lock_table();
        let Some(path) = table.path.clone() else {
            return;
        };
        if !std::mem::take(&mut table.dirty) {
            return;
        }
        (path, table.entries.clone())
    };
    if let Err(error) = save(&path, entries) {
        // Retry on the next change, never turn every route lookup into a failed write.
        report("write_cooldowns", error);
    }
}
