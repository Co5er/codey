use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::ops::Range;
use std::time::SystemTime;

use anyhow::ensure;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Serialize;

use super::portable_history::{
    PORTABLE_HISTORY_BYTES, PORTABLE_HISTORY_ITEMS, is_opaque_compaction, portable_request_size,
    request_history, validate_additional_tools,
};
use super::*;
use crate::session_model::{
    BoundedRolloutReader, COMPACTION_ROLLOUT_LINE_BYTES, RolloutIdentity, resolve_rollout_path,
};

const INDEX_ENTRIES: usize = 64;
const INDEX_BYTES: usize = 4 * 1024 * 1024;
type Fingerprint = [u8; 32];
const MAX_ROLLOUT_BYTES: u64 = 256 * 1024 * 1024;

#[derive(PartialEq, Eq)]
struct FileSignature {
    path: PathBuf,
    identity: (u64, u64),
    len: u64,
    modified: SystemTime,
}

impl FileSignature {
    fn check(&self) -> Result<()> {
        let current = File::open(&self.path)?;
        let metadata = current.metadata()?;
        ensure!(
            self.path.canonicalize()? == self.path
                && file_identity(&current)? == self.identity
                && (metadata.len() > self.len
                    || (metadata.len() == self.len && metadata.modified()? == self.modified)),
            RecoveryUnavailableReason::FileChanged
        );
        Ok(())
    }
}

#[cfg(unix)]
fn file_identity(file: &File) -> Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn file_identity(file: &File) -> Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The borrowed file keeps the handle alive and info is writable for the entire call.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }?;
    Ok((
        info.dwVolumeSerialNumber.into(),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

#[derive(Clone, Copy, Default)]
struct RollbackPoint {
    offset: u64,
    history: Fingerprint,
    user_turns: usize,
    output_order: Option<u64>,
}

// Only used while scanning. A replacement_history is one JSONL record: cutting
// inside it (or across an unclassified item) cannot produce a safe byte range.
#[derive(Default)]
struct RollbackBoundaries {
    prompts: Vec<RollbackPoint>,
    leading_context: Option<RollbackPoint>,
    indivisible_end: u64,
    output_order: Option<u64>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RollbackItem {
    Boundary,
    Context,
    Other,
    Unknown,
}

impl RollbackBoundaries {
    fn output_order(item: &Value, metadata: &Value) -> Option<u64> {
        if item["role"] == "assistant" || item["type"] == "function_call" {
            metadata["user_input_order"].as_u64()
        } else {
            None
        }
    }

    fn response(
        &mut self,
        item: &Value,
        metadata: &Value,
        offsets: &Range<u64>,
        history: Fingerprint,
        user_turns: usize,
    ) {
        let kind = if !metadata.is_null() && !valid_rollback_metadata(metadata) {
            RollbackItem::Unknown
        } else if metadata["realtime_session_end_input"] == true {
            RollbackItem::Other
        } else {
            let kind = rollback_item(item);
            if kind == RollbackItem::Boundary
                && metadata["user_input_order"]
                    .as_u64()
                    .zip(self.output_order)
                    .is_some_and(|(boundary, previous)| previous >= boundary)
            {
                // Codex also removes earlier outputs accepted at or after this steer.
                RollbackItem::Unknown
            } else {
                kind
            }
        };
        self.observe(kind, offsets, history, user_turns);
        self.output_order = self.output_order.max(Self::output_order(item, metadata));
    }

    fn observe(
        &mut self,
        kind: RollbackItem,
        offsets: &Range<u64>,
        history: Fingerprint,
        user_turns: usize,
    ) {
        let point = RollbackPoint {
            offset: offsets.start,
            history,
            user_turns,
            output_order: self.output_order,
        };
        match kind {
            RollbackItem::Boundary => self
                .prompts
                .push(self.leading_context.take().unwrap_or(point)),
            RollbackItem::Context => {
                self.leading_context.get_or_insert(point);
            }
            RollbackItem::Other => self.leading_context = None,
            RollbackItem::Unknown => {
                self.prompts.clear();
                self.indivisible_end = offsets.end;
                self.leading_context = Some(point);
            }
        }
    }

    fn cut(&mut self, count: usize) -> Option<RollbackPoint> {
        let retained = self.prompts.len().checked_sub(count);
        let point = retained.map(|i| self.prompts[i]).unwrap_or_default();
        self.prompts.truncate(retained.unwrap_or(0));
        self.leading_context = None;
        self.output_order = point.output_order;
        (point.offset >= self.indivisible_end).then_some(point)
    }
}

fn valid_rollback_metadata(metadata: &Value) -> bool {
    metadata.is_object()
        && metadata
            .get("user_input_order")
            .is_none_or(|v| v.is_null() || v.is_u64())
        && metadata
            .get("realtime_session_end_input")
            .is_none_or(Value::is_boolean)
}

#[derive(PartialEq, Eq)]
struct WindowLink {
    id: Option<Box<str>>,
    previous: Option<Box<str>>,
    first: Option<Box<str>>,
    number: Option<u64>,
}

impl WindowLink {
    fn read(payload: &Value) -> Result<Self> {
        let id = |field: &str| -> Result<Option<Box<str>>> {
            payload
                .get(field)
                .filter(|v| !v.is_null())
                .map(|v| {
                    let id = v
                        .as_str()
                        .filter(|s| !s.is_empty() && s.len() <= 128)
                        .context("压缩窗口标识无效")?;
                    Ok(id.into())
                })
                .transpose()
        };
        Ok(Self {
            id: id("window_id")?,
            previous: id("previous_window_id")?,
            first: id("first_window_id")?,
            number: payload
                .get("window_number")
                .filter(|v| !v.is_null())
                .map(|v| v.as_u64().context("压缩窗口序号无效"))
                .transpose()?,
        })
    }

    fn anonymous(&self) -> bool {
        self.id.is_none()
            && self.previous.is_none()
            && self.first.is_none()
            && self.number.is_none()
    }

    fn follows(&self, last: Option<&Self>) -> bool {
        match last {
            None => {
                self.number.is_none_or(|n| n <= 1)
                    && (self.previous.is_none() || self.previous == self.first)
            }
            Some(last) => {
                self.previous == last.id
                    && self
                        .first
                        .as_ref()
                        .zip(last.first.as_ref())
                        .is_none_or(|(a, b)| a == b)
                    && self
                        .number
                        .zip(last.number)
                        .is_none_or(|(n, p)| p.checked_add(1) == Some(n))
            }
        }
    }
}

struct Anchor {
    offsets: Range<u64>,
    cipher: Option<Fingerprint>,
    before: Fingerprint,
    file_prefix: Fingerprint,
    valid: bool,
    replacement: Box<[Fingerprint]>,
    link: WindowLink,
}

impl Anchor {
    // Include intervening replacements as well as response items. Two identical ciphertexts
    // can otherwise appear to have identical inputs after a different host prefix was installed.
    fn after(&self) -> Fingerprint {
        let mut hash = Sha256::new();
        hash.update(b"compacted");
        if self.cipher.is_some() {
            hash.update(self.before);
        }
        for item in &self.replacement {
            hash.update(item);
        }
        hash.finalize().into()
    }

    fn heap_bytes(&self) -> usize {
        size_of_val(self.replacement.as_ref())
            + [&self.link.id, &self.link.previous, &self.link.first]
                .into_iter()
                .flatten()
                .map(|s| s.len())
                .sum::<usize>()
    }
}

// Sort object keys recursively without copying potentially large strings or changing wire output.
struct Canonical<'a>(&'a Value);

impl Serialize for Canonical<'_> {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        match self.0 {
            Value::Object(object) => serializer.collect_map(
                sorted_fields(object)
                    .into_iter()
                    .map(|(k, v)| (k, Canonical(v))),
            ),
            Value::Array(items) => serializer.collect_seq(items.iter().map(Canonical)),
            scalar => scalar.serialize(serializer),
        }
    }
}

fn sorted_fields(object: &serde_json::Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut fields: Vec<_> = object.iter().collect();
    fields.sort_unstable_by(|a, b| a.0.cmp(b.0));
    fields
}

fn response_digest(previous: Fingerprint, payload: &Value) -> Fingerprint {
    let mut hash = Sha256::new();
    hash.update(b"response_item");
    hash.update(previous);
    serde_json::to_writer(&mut hash, &Canonical(payload)).expect("JSON value written to SHA-256");
    hash.finalize().into()
}

fn fingerprint(value: &Value) -> Fingerprint {
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, &Canonical(value)).expect("JSON value written to SHA-256");
    hash.finalize().into()
}

fn cipher(item: &Value) -> Result<Fingerprint> {
    let object = item.as_object().context("无效的压缩项")?;
    ensure!(
        object
            .keys()
            .all(|key| matches!(key.as_str(), "type" | "id" | "encrypted_content"))
            && item.get("id").is_none_or(|v| v.is_null() || v.is_string()),
        "压缩项含未知字段"
    );
    let content = item["encrypted_content"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("压缩项缺少密文")?;
    Ok(Sha256::digest(content.as_bytes()).into())
}

pub(super) struct RolloutIndex {
    signature: FileSignature,
    complete_end: u64,
    complete_prefix: Fingerprint,
    // Original user turns in the surviving spans through complete_end.
    user_turns: usize,
    // Physical end of the last history mutation, including a rollback that removed all spans.
    pub(super) history_end: u64,
    spans: Vec<Range<u64>>,
    anchors: Vec<Anchor>,
    heap_bytes: usize,
}

impl RolloutIndex {
    fn truncate(&mut self, point: RollbackPoint) {
        let offset = point.offset;
        self.user_turns = point.user_turns;
        self.spans
            .truncate(self.spans.partition_point(|s| s.start < offset));
        if let Some(last) = self.spans.last_mut() {
            last.end = last.end.min(offset);
        }
        let keep = self.anchors.partition_point(|a| a.offsets.start < offset);
        for anchor in self.anchors.drain(keep..) {
            self.heap_bytes -= anchor.heap_bytes();
        }
    }

    fn bytes(&self) -> usize {
        size_of::<Self>()
            + self.signature.path.capacity()
            + self.heap_bytes
            + self.spans.capacity() * size_of::<Range<u64>>()
            + self.anchors.capacity() * size_of::<Anchor>()
    }

    fn anchor_position(&self, digest: &Fingerprint) -> Result<usize> {
        let mut matches = self
            .anchors
            .iter()
            .enumerate()
            .filter(|(_, a)| a.cipher.as_ref() == Some(digest));
        let (position, first) = matches.next().context("会话没有对应的压缩锚点")?;
        ensure!(
            first.valid
                && matches.all(|(_, a)| a.valid
                    && a.before == first.before
                    && a.replacement == first.replacement),
            "同一密文对应不同会话历史"
        );
        Ok(position)
    }
}

struct CachedIndex {
    thread: Box<str>,
    index: Arc<RolloutIndex>,
}

#[derive(Default)]
pub(super) struct RolloutIndexCache {
    entries: VecDeque<CachedIndex>,
}

impl RolloutIndexCache {
    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn bytes(&self) -> usize {
        size_of::<Self>()
            + self.entries.capacity() * size_of::<CachedIndex>()
            + self
                .entries
                .iter()
                .map(|e| e.thread.len() + e.index.bytes() + 2 * size_of::<usize>())
                .sum::<usize>()
    }

    fn get(&mut self, thread: &str, signature: &FileSignature) -> Option<Arc<RolloutIndex>> {
        let i = self
            .entries
            .iter()
            .position(|e| e.thread.as_ref() == thread)?;
        let entry = self.entries.remove(i)?;
        if entry.index.signature != *signature {
            return None;
        }
        let index = Arc::clone(&entry.index);
        self.entries.push_back(entry);
        Some(index)
    }

    fn insert(&mut self, thread: &str, index: Arc<RolloutIndex>) {
        self.entries.retain(|e| e.thread.as_ref() != thread);
        if self.entries.len() == INDEX_ENTRIES {
            self.entries.pop_front();
        }
        self.entries.push_back(CachedIndex {
            thread: thread.into(),
            index,
        });
        while self.bytes() > INDEX_BYTES {
            self.entries.pop_front();
        }
    }
}

// Freeze the boundary before decoding UTF-8: a writer may have stopped in the middle of a character.
fn complete_end(file: &mut File, mut end: u64, cancelled: &impl Fn() -> bool) -> Result<u64> {
    let mut buf = [0; 8192];
    while end > 0 {
        ensure!(!cancelled(), RecoveryUnavailableReason::Cancelled);
        let start = end.saturating_sub(buf.len() as u64);
        let chunk = &mut buf[..(end - start) as usize];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(chunk)?;
        if let Some(pos) = memchr::memrchr(b'\n', chunk) {
            return Ok(start + pos as u64 + 1);
        }
        end = start;
    }
    Ok(0)
}

fn read_records(
    file: &mut File,
    range: Range<u64>,
    cancelled: &impl Fn() -> bool,
    mut visit: impl FnMut(Range<u64>, &str) -> Result<()>,
) -> Result<()> {
    file.seek(SeekFrom::Start(range.start))?;
    let mut reader = BoundedRolloutReader::with_line_limit(
        BufReader::new(file.take(range.end - range.start)),
        COMPACTION_ROLLOUT_LINE_BYTES,
    );
    let mut offset = range.start;
    while let Some(line) = reader.next_checked_line()? {
        ensure!(!cancelled(), RecoveryUnavailableReason::Cancelled);
        ensure!(line.ends_with('\n'), RecoveryUnavailableReason::FileChanged);
        let end = offset + line.len() as u64;
        visit(offset..end, line)?;
        offset = end;
    }
    ensure!(offset == range.end, RecoveryUnavailableReason::FileChanged);
    Ok(())
}

fn parse_record(line: &str) -> Result<Value> {
    let record: Value = serde_json::from_str(line)?;
    ensure!(
        record["type"].is_string() && record.get("payload").is_some(),
        "会话记录缺少类型或载荷"
    );
    Ok(record)
}

fn build_index(
    file: &mut File,
    signature: FileSignature,
    thread: &str,
    cancelled: &impl Fn() -> bool,
) -> Result<RolloutIndex> {
    ensure!(
        signature.len <= MAX_ROLLOUT_BYTES,
        RecoveryUnavailableReason::FileTooLarge
    );
    let end = complete_end(file, signature.len, cancelled)?;
    let mut prefix = Sha256::new();
    let mut index = RolloutIndex {
        signature,
        complete_end: end,
        complete_prefix: Fingerprint::default(),
        user_turns: 0,
        history_end: 0,
        spans: Vec::new(),
        anchors: Vec::new(),
        heap_bytes: 0,
    };
    let mut identity = RolloutIdentity::default();
    let mut history = Fingerprint::default();
    let mut boundaries = RollbackBoundaries::default();
    let mut window_ids = HashSet::new();
    let mut invalid_after_rollback = false;
    read_records(file, 0..end, cancelled, |offsets, line| {
        prefix.update(line.as_bytes());
        let record = parse_record(line)?;
        identity
            .observe(&record, thread)
            .context(RecoveryUnavailableReason::Ownership)?;
        let kind = record["type"].as_str().unwrap();
        let p = &record["payload"];
        if let Some(id) = p.get("thread_id").filter(|v| !v.is_null()) {
            ensure!(
                id.as_str()
                    .is_some_and(|id| identity.allows_thread(id, thread)),
                RecoveryUnavailableReason::Ownership
            );
        }
        if kind == "event_msg"
            && matches!(
                p["type"].as_str(),
                Some("thread_rolled_back" | "thread_rollback")
            )
        {
            index.history_end = offsets.end;
            if p["num_turns"].as_u64() == Some(0) {
                return Ok(());
            }
            let cut = p["num_turns"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .and_then(|count| boundaries.cut(count));
            if cut.is_none() {
                invalid_after_rollback = true;
                boundaries = RollbackBoundaries::default();
            }
            let point = cut.unwrap_or_default();
            history = point.history;
            index.truncate(point);
            let base = index
                .anchors
                .iter()
                .rposition(|a| a.cipher.is_none())
                .unwrap_or(0);
            window_ids = index.anchors[base..]
                .iter()
                .filter_map(|a| a.link.id.clone())
                .collect();
            return Ok(());
        }
        if let Some(last) = index.spans.last_mut()
            && last.end == offsets.start
        {
            last.end = offsets.end;
        } else {
            index.spans.push(offsets.clone());
        }
        match kind {
            "response_item" => {
                index.history_end = offsets.end;
                ensure!(p.is_object(), "无效的历史项");
                boundaries.response(p, &record["metadata"], &offsets, history, index.user_turns);
                index.user_turns += usize::from(is_handoff_user_turn(p));
                history = response_digest(history, p);
            }
            "compacted" => {
                index.history_end = offsets.end;
                // A legacy compact without a replacement cannot supply plaintext. Keep the
                // boundary so a later complete plaintext checkpoint can start its own segment.
                let items = match p.get("replacement_history") {
                    None | Some(Value::Null) => &[][..],
                    _ => replacement_items(p)?,
                };
                let split = items.iter().rposition(is_opaque_compaction);
                let native = split.map(|i| cipher(&items[i])).transpose()?;
                let metadata = p["replacement_history_metadata"].as_array();
                let mut valid = p["replacement_history"].is_array()
                    && (p["replacement_history_metadata"].is_null()
                        || metadata.is_some_and(|m| {
                            m.len() == items.len() && m.iter().all(valid_rollback_metadata)
                        }));
                if let Some(i) = split {
                    valid &= locate_window(&index, items[..i].iter()).is_ok_and(|previous| {
                        previous.is_none_or(|(_, pos)| {
                            index.anchors[pos..]
                                .iter()
                                .all(|a| a.valid && a.cipher.is_some())
                        })
                    });
                } else {
                    window_ids.clear();
                }
                let link = WindowLink::read(p)?;
                let replacement: Box<[_]> = items.iter().map(fingerprint).collect();
                let last = index.anchors.last();
                let duplicate = last.is_some_and(|a| {
                    a.valid
                        && a.cipher == native
                        && a.replacement == replacement
                        && a.link == link
                        && history == a.after()
                });
                let linked_predecessor = last.filter(|a| !a.link.anonymous() && !link.anonymous());
                valid &= duplicate
                    || ((native.is_none() || link.follows(linked_predecessor.map(|a| &a.link)))
                        && link.id.as_ref().is_none_or(|id| {
                            Some(id) != link.previous.as_ref() && window_ids.insert(id.clone())
                        }));
                if native.is_some() {
                    valid &= !invalid_after_rollback;
                } else if valid {
                    invalid_after_rollback = false;
                    boundaries = RollbackBoundaries::default();
                }
                boundaries.leading_context = None;
                if let Some(metadata) = metadata {
                    let order = items
                        .iter()
                        .zip(metadata)
                        .filter_map(|(item, meta)| RollbackBoundaries::output_order(item, meta))
                        .max();
                    boundaries.output_order = boundaries.output_order.max(order);
                }
                // A cipher-only checkpoint adds no message boundaries. A retained
                // window may reorder or inject items with no individual file offset.
                if !valid || items.iter().any(|item| !is_opaque_compaction(item)) {
                    boundaries.observe(RollbackItem::Unknown, &offsets, history, index.user_turns);
                    if valid
                        && items.last().is_some_and(|item| {
                            !matches!(
                                rollback_item(item),
                                RollbackItem::Context | RollbackItem::Unknown
                            )
                        })
                    {
                        boundaries.leading_context = None;
                    }
                }
                let anchor = Anchor {
                    offsets,
                    cipher: native,
                    before: last.filter(|_| duplicate).map_or(history, |a| a.before),
                    file_prefix: prefix.clone().finalize().into(),
                    valid,
                    replacement,
                    link,
                };
                index.heap_bytes += anchor.heap_bytes();
                history = anchor.after();
                index.anchors.push(anchor);
            }
            "inter_agent_communication" => {
                boundaries.observe(RollbackItem::Unknown, &offsets, history, index.user_turns)
            }
            _ => {}
        }
        ensure!(
            index.bytes() + boundaries.prompts.capacity() * size_of::<RollbackPoint>()
                <= INDEX_BYTES,
            RecoveryUnavailableReason::IndexLimit
        );
        Ok(())
    })?;
    identity
        .require_owner()
        .context(RecoveryUnavailableReason::Ownership)?;
    index.signature.check()?;
    index.spans.shrink_to_fit();
    index.anchors.shrink_to_fit();
    index.complete_prefix = prefix.finalize().into();
    Ok(index)
}

fn replacement_items(payload: &Value) -> Result<&[Value]> {
    payload["replacement_history"]
        .as_array()
        .filter(|a| a.len() <= PORTABLE_HISTORY_ITEMS)
        .map(Vec::as_slice)
        .context("压缩记录缺少完整替换窗口")
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum RecoveryUnavailableReason {
    InvalidRequest,
    RolloutNotFound,
    InvalidRollout,
    Ownership,
    FileChanged,
    FileTooLarge,
    LineTooLarge,
    ReadFailed,
    IndexLimit,
    Budget,
    AnchorMismatch,
    HistoryMismatch,
    Cancelled,
    Panicked,
}

impl std::fmt::Display for RecoveryUnavailableReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for RecoveryUnavailableReason {}

impl RecoveryUnavailableReason {
    fn rollout_path_error(error: anyhow::Error) -> anyhow::Error {
        // The resolver propagates SQLite and filesystem errors. Its own rejections
        // are the thread-id and canonical containment checks.
        #[cfg(unix)]
        let symlink_loop = libc::ELOOP;
        #[cfg(windows)]
        let symlink_loop = windows::Win32::Foundation::ERROR_CANT_RESOLVE_FILENAME.0 as i32;
        let reason = match error.downcast_ref::<std::io::Error>() {
            Some(e) if e.kind() == std::io::ErrorKind::NotFound => Self::RolloutNotFound,
            Some(e) if e.raw_os_error() == Some(symlink_loop) => Self::Ownership,
            Some(_) => Self::ReadFailed,
            None if error.is::<rusqlite::Error>() => Self::ReadFailed,
            None => Self::Ownership,
        };
        error.context(reason)
    }

    fn from_error(error: &anyhow::Error) -> Self {
        if let Some(reason) = error.downcast_ref::<Self>() {
            return *reason;
        }
        match error
            .downcast_ref::<std::io::Error>()
            .map(std::io::Error::kind)
        {
            Some(std::io::ErrorKind::FileTooLarge) => Self::LineTooLarge,
            Some(std::io::ErrorKind::InvalidData) | None => Self::InvalidRollout,
            Some(_) => Self::ReadFailed,
        }
    }
}

pub(super) enum RolloutRecoveryOutcome {
    Recovered(PortableHistoryRestore<'static>),
    Unavailable(RecoveryUnavailableReason),
}

#[cfg(test)]
impl RolloutRecoveryOutcome {
    fn restoration(self) -> Option<PortableHistoryRestore<'static>> {
        match self {
            Self::Recovered(plan) => Some(plan),
            Self::Unavailable(_) => None,
        }
    }
}

pub(super) fn recover_for_portable_target(
    home: &Path,
    cache: &Mutex<RolloutIndexCache>,
    thread: &str,
    body: &Value,
    cancelled: impl Fn() -> bool,
) -> RolloutRecoveryOutcome {
    match recover_compacted_history_from_rollout(home, cache, thread, body, &cancelled) {
        Ok(plan) => RolloutRecoveryOutcome::Recovered(plan),
        Err(error) => {
            RolloutRecoveryOutcome::Unavailable(RecoveryUnavailableReason::from_error(&error))
        }
    }
}

fn recover_compacted_history_from_rollout(
    home: &Path,
    cache: &Mutex<RolloutIndexCache>,
    thread: &str,
    body: &Value,
    cancelled: &impl Fn() -> bool,
) -> Result<PortableHistoryRestore<'static>> {
    ensure!(!cancelled(), RecoveryUnavailableReason::Cancelled);
    let body_bytes =
        portable_request_size(body).context(RecoveryUnavailableReason::InvalidRequest)?;
    let (request, _) = request_history(body).context(RecoveryUnavailableReason::InvalidRequest)?;
    let IndexedRollout {
        mut file,
        index,
        allocation,
    } = open_indexed_rollout(home, cache, thread, body_bytes, cancelled)?;
    let (split, selected) = locate_window(&index, request.iter().copied())
        .context(RecoveryUnavailableReason::AnchorMismatch)?
        .context(RecoveryUnavailableReason::InvalidRequest)?;
    let tail = &request[split + 1..];
    let (mut window, retained) = replay_window(&mut file, &index, selected, tail, cancelled)?;
    window.merge_retained(&request[..split], true)?;
    for item in &tail[retained..] {
        window.push((*item).clone())?;
    }
    let plan = PortableHistoryRestore::from_recovered_input(body, window.items, allocation)
        .context(RecoveryUnavailableReason::HistoryMismatch)?;
    index.signature.check()?;
    Ok(plan)
}

pub(super) struct IndexedRollout {
    file: File,
    pub(super) index: Arc<RolloutIndex>,
    allocation: RetainedMemoryBudget,
}

impl IndexedRollout {
    /// Exclusive newline boundary in the same owned snapshot used by recovery.
    pub(super) fn complete_end(&self) -> Result<u64> {
        self.index.signature.check()?;
        Ok(self.index.complete_end)
    }

    pub(super) fn history_boundary(&self) -> Result<HistoryBoundary> {
        Ok(HistoryBoundary {
            end: self.complete_end()?,
            user_turns: Some(self.index.user_turns),
            prefix: Some(URL_SAFE_NO_PAD.encode(self.index.complete_prefix)),
        })
    }
}

// A read-only SQLite connection can still create WAL/SHM sidecars. Native rollouts
// carry the thread in their filename and first record; ambiguous copies fail closed.
fn history_rollout_path(
    home: &Path,
    thread: &str,
    cancelled: &impl Fn() -> bool,
) -> Result<PathBuf> {
    use std::fs;
    let home = home.canonicalize()?;
    let suffix = format!("-{thread}.jsonl");
    let mut found = None;
    for dirname in ["sessions", "archived_sessions"] {
        let root = home.join(dirname);
        if !root.try_exists()? {
            continue;
        }
        ensure!(
            crate::session_model::checked_path(&home, &root)? == root,
            RecoveryUnavailableReason::Ownership
        );
        let mut stack = vec![fs::read_dir(root)?];
        while let Some(entries) = stack.last_mut() {
            ensure!(!cancelled(), RecoveryUnavailableReason::Cancelled);
            let Some(entry) = entries.next() else {
                stack.pop();
                continue;
            };
            let entry = entry?;
            let kind = entry.file_type()?;
            let path = entry.path();
            if kind.is_dir() && !kind.is_symlink() {
                if crate::session_model::checked_path(&home, &path)? == path {
                    stack.push(fs::read_dir(path)?);
                }
            } else if entry
                .file_name()
                .to_str()
                .is_some_and(|s| s.starts_with("rollout-") && s.ends_with(&suffix))
            {
                ensure!(
                    kind.is_file() && !kind.is_symlink() && found.is_none(),
                    RecoveryUnavailableReason::Ownership
                );
                ensure!(
                    crate::session_model::checked_path(&home, &path)? == path,
                    RecoveryUnavailableReason::Ownership
                );
                found = Some(path);
            }
        }
    }
    found.context(RecoveryUnavailableReason::RolloutNotFound)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum HistoryReadIssue {
    Unavailable(&'static str),
    PendingDeletion,
    ExpiredHandle,
    TailAppended,
}

impl HistoryReadIssue {
    pub(super) fn message(&self) -> &'static str {
        match self {
            Self::Unavailable(message) => message,
            Self::PendingDeletion => "History unavailable while message deletion is pending",
            Self::ExpiredHandle => {
                "Handoff boundary expired. Start a new page without handoff_handle."
            }
            Self::TailAppended => "Rollout still growing. Retry the history request.",
        }
    }
}

impl std::fmt::Display for HistoryReadIssue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for HistoryReadIssue {}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct HistoryBoundary {
    pub(super) end: u64,
    pub(super) user_turns: Option<usize>,
    pub(super) prefix: Option<String>,
}

impl From<u64> for HistoryBoundary {
    fn from(end: u64) -> Self {
        Self {
            end,
            ..Default::default()
        }
    }
}

/// Visit only original messages in the surviving spans. The signed handoff ceiling
/// limits disclosure, never the ownership and rollback scan of the current file.
/// Report whether the visited ordinals still match the signed snapshot.
pub(super) fn visit_history_messages(
    home: &Path,
    thread: &str,
    boundary: &HistoryBoundary,
    cancelled: &impl Fn() -> bool,
    mut visit: impl FnMut(Fingerprint, &str, Option<usize>, &Value),
) -> Result<bool> {
    // Recall serves plaintext without a compaction anchor to verify a cached prefix.
    // Rebuild the small offset index so even a same-size rewrite is reclassified.
    let check_deletions = || -> Result<()> {
        ensure!(
            !crate::message_delete::has_pending_delete_tombstones(home, thread)?,
            HistoryReadIssue::PendingDeletion
        );
        Ok(())
    };
    check_deletions()?;
    let path = history_rollout_path(home, thread, cancelled)?;
    let (mut file, signature) = open_rollout_file(path, thread)?;
    // A nonzero ceiling is an exclusive rollout byte offset including the record's newline.
    let ceiling = boundary.end;
    // Counted handles can still list the surviving prefix after a physical truncation.
    ensure!(
        ceiling <= signature.len || boundary.user_turns.is_some(),
        HistoryReadIssue::ExpiredHandle
    );
    let index = build_index(&mut file, signature, thread, cancelled)?;
    let signature = &index.signature;
    let mut scope = Sha256::new();
    scope.update(thread.as_bytes());
    scope.update(signature.identity.0.to_le_bytes());
    scope.update(signature.identity.1.to_le_bytes());
    let mut spans = index.spans.iter().peekable();
    let mut prefix = Sha256::new();
    let mut prefix_matches = boundary.prefix.is_none();
    let mut ordinal = 0;
    read_records(
        &mut file,
        0..index.complete_end,
        cancelled,
        |offsets, line| {
            prefix.update(line.as_bytes());
            if offsets.end == ceiling
                && let Some(expected) = &boundary.prefix
            {
                // A later turn can move inside the old ceiling and mask a deletion in the count.
                prefix_matches = URL_SAFE_NO_PAD.encode(prefix.clone().finalize()) == *expected;
            }
            while spans.next_if(|span| span.end <= offsets.start).is_some() {}
            if spans.peek().is_none_or(|span| offsets.start < span.start)
                || (ceiling != 0 && offsets.end > ceiling)
            {
                return Ok(());
            }
            let record = parse_record(line)?;
            let item = &record["payload"];
            if record["type"] != "response_item" {
                return Ok(());
            }
            let user_turn = is_handoff_user_turn(item);
            ordinal += usize::from(user_turn);
            if (item["type"] == "message" || item.get("type").is_none())
                && let Some(role @ ("user" | "assistant")) = item["role"].as_str()
                && (role == "assistant" || user_turn)
            {
                // Physical deletion can renumber messages. Bind IDs to the file,
                // position and contents so a stale ID cannot read a replacement.
                let mut hash = scope.clone();
                hash.update(offsets.start.to_le_bytes());
                hash.update(line.as_bytes());
                visit(
                    hash.finalize().into(),
                    role,
                    user_turn.then_some(ordinal),
                    &item["content"],
                );
            }
            Ok(())
        },
    )?;
    let observed_prefix: Fingerprint = prefix.finalize().into();
    ensure!(
        observed_prefix == index.complete_prefix,
        RecoveryUnavailableReason::FileChanged
    );
    ensure!(
        history_rollout_path(home, thread, cancelled)? == signature.path,
        RecoveryUnavailableReason::FileChanged
    );
    check_deletions()?;
    signature.check()?;
    let current = file.metadata()?;
    ensure!(
        current.len() <= signature.len,
        HistoryReadIssue::TailAppended
    );
    ensure!(
        current.len() == signature.len && current.modified()? == signature.modified,
        RecoveryUnavailableReason::FileChanged
    );
    Ok(prefix_matches && boundary.user_turns.is_none_or(|n| n == ordinal))
}

fn open_rollout_file(path: PathBuf, thread: &str) -> Result<(File, FileSignature)> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .context(RecoveryUnavailableReason::Ownership)?;
    ensure!(
        name.starts_with("rollout-")
            && name.ends_with(".jsonl")
            && crate::session_sources::rollout_thread_id_from_filename(name)
                .is_none_or(|id| id.eq_ignore_ascii_case(thread)),
        RecoveryUnavailableReason::Ownership
    );
    let file = File::open(&path)
        .map_err(|error| RecoveryUnavailableReason::rollout_path_error(error.into()))?;
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "无效的会话文件");
    ensure!(
        metadata.len() <= MAX_ROLLOUT_BYTES,
        RecoveryUnavailableReason::FileTooLarge
    );
    let signature = FileSignature {
        identity: file_identity(&file)?,
        path,
        len: metadata.len(),
        modified: metadata.modified()?,
    };
    Ok((file, signature))
}

pub(super) fn open_indexed_rollout(
    home: &Path,
    cache: &Mutex<RolloutIndexCache>,
    thread: &str,
    request_bytes: usize,
    cancelled: &impl Fn() -> bool,
) -> Result<IndexedRollout> {
    let path = resolve_rollout_path(home, thread)
        .map_err(RecoveryUnavailableReason::rollout_path_error)?
        .context(RecoveryUnavailableReason::RolloutNotFound)?;
    let (mut file, signature) = open_rollout_file(path, thread)?;
    let mut allocation = RetainedMemoryBudget::default();
    allocation
        .resize(
            request_bytes.saturating_add(signature.len.min(PORTABLE_HISTORY_BYTES as u64) as usize),
        )
        .context(RecoveryUnavailableReason::Budget)?;
    let lock = || {
        cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    };
    let hit = lock().get(thread, &signature);
    let index = if let Some(index) = hit {
        // A same-size replacement on a coarse clock must still prove its owner.
        let mut reader = BoundedRolloutReader::with_line_limit(
            BufReader::new(&mut file),
            COMPACTION_ROLLOUT_LINE_BYTES,
        );
        let first = reader.next_checked_line()?.context("会话缺少首行")?;
        RolloutIdentity::default()
            .observe(&serde_json::from_str(first)?, thread)
            .context(RecoveryUnavailableReason::Ownership)?;
        index
    } else {
        let index = Arc::new(build_index(&mut file, signature, thread, cancelled)?);
        lock().insert(thread, Arc::clone(&index));
        index
    };
    Ok(IndexedRollout {
        file,
        index,
        allocation,
    })
}

fn locate_window<'a>(
    index: &RolloutIndex,
    items: impl Iterator<Item = &'a Value>,
) -> Result<Option<(usize, usize)>> {
    let mut found: Option<(usize, usize)> = None;
    for (pos, item) in items.enumerate().filter(|(_, i)| is_opaque_compaction(i)) {
        let anchor = index.anchor_position(&cipher(item)?)?;
        ensure!(
            found.is_none_or(|(_, last)| last <= anchor
                && index.anchors[last..=anchor]
                    .iter()
                    .all(|a| a.valid && a.cipher.is_some())),
            "请求中的压缩窗口顺序不一致"
        );
        found = Some((pos, anchor));
    }
    Ok(found)
}

#[derive(Default)]
struct PlainWindow {
    items: Vec<Value>,
    bytes: usize,
}

// Codex 本地审计元数据含时间和来源，与 Responses 项的语义无关。
fn wire_item(mut item: Value) -> Value {
    if let Some(object) = item.as_object_mut() {
        object.shift_remove("internal_chat_message_metadata_passthrough");
    }
    item
}

impl PlainWindow {
    fn account(&mut self, item: &Value) -> Result<()> {
        self.bytes +=
            1 + bounded_json_bytes(item, PORTABLE_HISTORY_BYTES.saturating_sub(self.bytes))?;
        ensure!(self.bytes < PORTABLE_HISTORY_BYTES, "恢复历史超过字节上限");
        Ok(())
    }

    fn push(&mut self, item: Value) -> Result<()> {
        ensure!(self.items.len() < PORTABLE_HISTORY_ITEMS, "恢复历史项过多");
        self.account(&item)?;
        self.items.push(item);
        Ok(())
    }

    fn merge_retained(&mut self, items: &[&Value], prefix: bool) -> Result<()> {
        if items.is_empty() {
            return Ok(());
        }
        let mut seen = HashMap::<Fingerprint, Vec<usize>>::new();
        let mut last_host = HashMap::new();
        for (i, item) in self.items.iter().enumerate().rev() {
            seen.entry(prefix_key(item)).or_default().push(i);
            if prefix && let Some(kinds) = host_kinds(item) {
                for kind in kinds {
                    last_host.entry(kind).or_insert(i + 1);
                }
            }
        }
        let mut extra = Vec::new();
        let mut at = if prefix { 0 } else { self.items.len() };
        for item in items.iter().copied().filter(|i| !is_opaque_compaction(i)) {
            if let Some(i) = seen.get_mut(&prefix_key(item)).and_then(Vec::pop) {
                if prefix && host_context(item) {
                    at = at.max(i + 1);
                }
                continue;
            }
            let kinds = host_kinds(item).context(RecoveryUnavailableReason::HistoryMismatch)?;
            if prefix {
                for kind in kinds {
                    if let Some(&after) = last_host.get(kind) {
                        at = at.max(after);
                    }
                }
            }
            ensure!(
                self.items.len() + extra.len() < PORTABLE_HISTORY_ITEMS,
                "恢复历史项过多"
            );
            self.account(item)?;
            extra.push((at, item.clone()));
        }
        if !extra.is_empty() {
            let mut merged = Vec::with_capacity(self.items.len() + extra.len());
            let mut original = self.items.drain(..);
            let mut from = 0;
            for (at, item) in extra {
                merged.extend(original.by_ref().take(at - from));
                merged.push(item);
                from = at;
            }
            merged.extend(original);
            self.items = merged;
        }
        Ok(())
    }
}

// 宿主重发声明时可以分配新的 message id；内容、角色及其它语义字段仍需一致。
fn prefix_key(item: &Value) -> Fingerprint {
    if item.get("type").is_some_and(|kind| kind != "message") {
        return fingerprint(item);
    }
    let mut hash = Sha256::new();
    if let Some(object) = item.as_object() {
        for (key, value) in sorted_fields(object) {
            if (key == "id" && (value.is_null() || (value.is_string() && host_context(item))))
                || key == "type"
                || (key == "status" && value == "completed")
                || (value.is_null() && matches!(key.as_str(), "status" | "phase"))
            {
                continue;
            }
            let value = if key == "content" {
                plain_text_content(item).unwrap_or(value)
            } else {
                value
            };
            serde_json::to_writer(&mut hash, &(key, Canonical(value)))
                .expect("JSON message written to SHA-256");
        }
    }
    hash.finalize().into()
}

fn plain_text_content(item: &Value) -> Option<&Value> {
    let content = &item["content"];
    if content.is_string() {
        return Some(content);
    }
    let [part] = content.as_array()?.as_slice() else {
        return None;
    };
    let expected = if item["role"] == "assistant" {
        "output_text"
    } else {
        "input_text"
    };
    (part.as_object()?.len() == 2
        && (part["type"] == expected || part["type"] == "text")
        && part["text"].is_string())
    .then_some(&part["text"])
}

const HOST_MARKERS: &[(&str, &str)] = &[
    ("<environment_context>", "</environment_context>"),
    ("<INSTRUCTIONS>", "</INSTRUCTIONS>"),
    ("<user_instructions>", "</user_instructions>"),
    ("<skills_instructions>", "</skills_instructions>"),
    ("<plugins_instructions>", "</plugins_instructions>"),
    ("<apps_instructions>", "</apps_instructions>"),
    (
        "<environments_instructions>",
        "</environments_instructions>",
    ),
    ("<permissions instructions>", "</permissions instructions>"),
    ("<collaboration_mode>", "</collaboration_mode>"),
    ("<turn_aborted>", "</turn_aborted>"),
    ("<subagent_notification>", "</subagent_notification>"),
    (
        "<agent_message_board_notification>",
        "</agent_message_board_notification>",
    ),
    ("<current_time_reminder>", "</current_time_reminder>"),
    ("<model_switch>", "</model_switch>"),
];

fn starts_ignore_ascii_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
}

pub(super) const CODEX_SUMMARY_PREFIX: &str = concat!(
    "Another language model started to solve this problem and produced a summary of its thinking process. ",
    "You also have access to the state of the tools that were used by that language model. ",
    "Use this to build on the work that has already been done and avoid duplicating work. ",
    "Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\n",
);

fn rollback_user_text(text: &str) -> RollbackItem {
    if text.starts_with(CODEY_SUMMARY_PREFIX)
        || text.starts_with(CODEX_SUMMARY_PREFIX)
        || text.starts_with(handoff_selection::TITLE)
    {
        return RollbackItem::Other;
    }
    let text = text.trim();
    let extra = [
        ("# AGENTS.md instructions", "</INSTRUCTIONS>"),
        ("<user_shell_command>", "</user_shell_command>"),
        ("<skill>", "</skill>"),
        ("<recommended_plugins>", "</recommended_plugins>"),
        ("<goal_context>", "</goal_context>"),
    ];
    if HOST_MARKERS.iter().chain(&extra).any(|&(open, close)| {
        starts_ignore_ascii_case(text, open)
            && text
                .get(text.len().saturating_sub(close.len())..)
                .is_some_and(|end| end.eq_ignore_ascii_case(close))
    }) || text
        .starts_with("Warning: The maximum number of unified exec processes you can keep open is")
        || text.starts_with(
            "Warning: Your account was flagged for potentially high-risk cyber activity",
        )
        || (text.starts_with("Warning: apply_patch was requested via ")
            && text.ends_with("Use the apply_patch tool instead of exec_command."))
    {
        return RollbackItem::Context;
    }
    // These native fragments require parsing attributes or a dynamic closing tag.
    if ["<external_", "<codex_internal_context", "<hook_prompt"]
        .iter()
        .any(|prefix| starts_ignore_ascii_case(text, prefix))
        || (text.starts_with('<') && text.contains("hook_run_id"))
    {
        return RollbackItem::Unknown;
    }
    RollbackItem::Boundary
}

/// Handoff summaries and history recall number exactly the surviving native user boundaries.
pub(super) fn is_handoff_user_turn(item: &Value) -> bool {
    if let Some(text) = item.as_str() {
        return rollback_user_text(text) == RollbackItem::Boundary;
    }
    (item["role"] == "user" || item["type"] == "agent_message")
        && rollback_item(item) == RollbackItem::Boundary
}

// Older Codex versions encode an inter-agent instruction as an assistant message.
pub(super) fn legacy_agent_instruction(text: &str) -> bool {
    text.trim_start().starts_with('{')
        && serde_json::from_str::<BTreeMap<String, serde::de::IgnoredAny>>(text).is_ok_and(
            |fields| {
                ["author", "recipient", "trigger_turn"]
                    .iter()
                    .all(|&key| fields.contains_key(key))
            },
        )
}

fn rollback_item(item: &Value) -> RollbackItem {
    match item["type"].as_str() {
        None if item.get("type").is_none() => {}
        Some("message") => {}
        Some("agent_message") => return RollbackItem::Boundary,
        // Codex trims pre-turn context messages only. A tool declaration stops that walk.
        Some("additional_tools") if validate_additional_tools(item).is_some() => {
            return RollbackItem::Other;
        }
        Some(
            "reasoning"
            | "function_call"
            | "function_call_output"
            | "custom_tool_call"
            | "custom_tool_call_output"
            | "compaction"
            | "context_compaction"
            | "web_search_call"
            | "local_shell_call"
            | "tool_search_call"
            | "tool_search_output"
            | "image_generation_call",
        ) => return RollbackItem::Other,
        _ => return RollbackItem::Unknown,
    }
    let role = item["role"].as_str();
    let default = match role {
        Some("user") => RollbackItem::Boundary,
        Some("assistant" | "developer") => RollbackItem::Other,
        Some("system") => return RollbackItem::Other,
        _ => return RollbackItem::Unknown,
    };
    if role == Some("developer")
        && item
            .pointer("/internal_chat_message_metadata_passthrough/content_item_kinds")
            .and_then(Value::as_array)
            .is_some_and(|kinds| {
                kinds
                    .iter()
                    .any(|k| k == "permissions.approved_command_prefix_saved")
            })
    {
        return RollbackItem::Context;
    }
    let classify = |s: &str| match role {
        Some("user") => rollback_user_text(s),
        Some("developer") => {
            let text = s.trim_start();
            let prefixes = [
                "<permissions instructions>",
                "Approved command prefix saved:",
                "<model_switch>",
                "<managed_developer_instructions>",
                "<persistent_mode>",
                "<apps_instructions>",
                "<catalog_apps_instructions>",
                "<collaboration_mode>",
                "<multi_agent_role>",
                "<multi_agent_mode>",
                "<environments_instructions>",
                "<git_attribution>",
                "<plugins_instructions>",
                "<realtime_conversation>",
                "<skills_instructions>",
                "<tools>",
                "<personality_spec>",
                "<token_budget>",
                "<context_window>",
                "<context_window_guidance>",
                "<rollout_budget>",
            ];
            if prefixes
                .iter()
                .any(|prefix| starts_ignore_ascii_case(text, prefix))
            {
                RollbackItem::Context
            } else {
                RollbackItem::Other
            }
        }
        Some("assistant") if legacy_agent_instruction(s) => RollbackItem::Unknown,
        _ => RollbackItem::Other,
    };
    if let Some(text) = item["content"].as_str() {
        return classify(text);
    }
    let Some(parts) = item["content"].as_array() else {
        return RollbackItem::Unknown;
    };
    let mut result = default;
    for part in parts {
        let kind = match part["type"].as_str() {
            Some("input_text" | "text") => part["text"]
                .as_str()
                .map_or(RollbackItem::Unknown, classify),
            Some("output_text") if role == Some("assistant") => part["text"]
                .as_str()
                .map_or(RollbackItem::Unknown, classify),
            Some("input_image" | "input_audio" | "output_text") => default,
            Some("refusal") if role == Some("assistant") => RollbackItem::Other,
            _ => RollbackItem::Unknown,
        };
        match kind {
            RollbackItem::Context => return kind,
            RollbackItem::Unknown => result = kind,
            RollbackItem::Other if result == RollbackItem::Boundary => result = kind,
            _ => {}
        }
    }
    result
}

// Merging can insert a bundled user item only when every part is a complete host declaration.
fn host_text_kind(text: &str) -> Option<&'static str> {
    let text = text.trim();
    let heading = text.lines().next()?;
    if (heading == "# AGENTS.md instructions"
        || heading.starts_with("# AGENTS.md instructions for "))
        && text[heading.len()..]
            .trim()
            .strip_prefix("<INSTRUCTIONS>")
            .and_then(|s| s.strip_suffix("</INSTRUCTIONS>"))
            .is_some_and(|s| !s.contains("</INSTRUCTIONS>"))
    {
        return Some("<INSTRUCTIONS>");
    }
    HOST_MARKERS.iter().find_map(|&(open, close)| {
        let content = text.strip_prefix(open)?.strip_suffix(close)?;
        (!content.contains(close)).then_some(open)
    })
}

fn host_kinds(item: &Value) -> Option<Vec<&'static str>> {
    if item.get("type").is_some_and(|kind| kind != "message") {
        return None;
    }
    match item["role"].as_str()? {
        "developer" => Some(vec!["developer"]),
        "system" => Some(vec!["system"]),
        "user" => match &item["content"] {
            Value::String(text) => Some(vec![host_text_kind(text)?]),
            Value::Array(parts) if !parts.is_empty() => parts
                .iter()
                .map(|part| {
                    if !matches!(part["type"].as_str(), Some("input_text" | "text")) {
                        return None;
                    }
                    host_text_kind(part["text"].as_str()?)
                })
                .collect(),
            _ => None,
        },
        _ => None,
    }
}

fn host_context(item: &Value) -> bool {
    host_kinds(item).is_some()
}

// Only the suffix recorded by Codex can be elided. A different ordinary item could
// be a differently serialized retained message; treating it as a new turn duplicates history.
fn retained_suffix_len(saved: &[Value], tail: &[&Value]) -> Result<usize> {
    let mut pos = 0;
    for item in saved {
        if host_context(item) {
            if tail.get(pos).is_some_and(|current| host_context(current)) {
                pos += 1;
            }
        } else {
            while tail.get(pos).is_some_and(|current| host_context(current)) {
                pos += 1;
            }
            ensure!(
                tail.get(pos)
                    .is_some_and(|current| prefix_key(current) == prefix_key(item)),
                RecoveryUnavailableReason::HistoryMismatch
            );
            pos += 1;
        }
    }
    Ok(pos)
}

fn has_plain_evidence(item: &Value) -> bool {
    if matches!(
        item["type"].as_str(),
        Some("function_call" | "custom_tool_call" | "compaction")
    ) {
        return true;
    }
    let text = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    !host_context(item)
        && item["role"].is_string()
        && (text(&item["content"])
            || item["content"].as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .any(|p| text(&p["text"]) || text(&p["refusal"]))
            }))
}

fn replay_window(
    file: &mut File,
    index: &RolloutIndex,
    selected: usize,
    tail: &[&Value],
    cancelled: &impl Fn() -> bool,
) -> Result<(PlainWindow, usize)> {
    let anchors = &index.anchors[..=selected];
    let mut position = anchors
        .iter()
        .rposition(|a| a.cipher.is_none())
        .unwrap_or(0);
    let start = if anchors[position].cipher.is_none() {
        anchors[position].offsets.start
    } else {
        0
    };
    let base = position;
    let mut window = PlainWindow::default();
    let mut retained = 0;
    let mut history = Fingerprint::default();
    let end = anchors[selected].offsets.end;
    let mut ranges = index.spans.iter().peekable();
    let mut prefix = Sha256::new();
    let mut pending_cipher = false;
    read_records(file, 0..end, cancelled, |offsets, line| {
        prefix.update(line.as_bytes());
        while ranges.next_if(|r| r.end <= offsets.start).is_some() {}
        if offsets.start < start || ranges.peek().is_none_or(|r| offsets.start < r.start) {
            return Ok(());
        }
        let mut record = parse_record(line)?;
        match record["type"].as_str() {
            Some("response_item") => {
                ensure!(!pending_cipher, RecoveryUnavailableReason::AnchorMismatch);
                history = response_digest(history, &record["payload"]);
                let item = wire_item(record["payload"].take());
                if is_opaque_compaction(&item) {
                    let owner = index
                        .anchor_position(&cipher(&item)?)
                        .context(RecoveryUnavailableReason::AnchorMismatch)?;
                    ensure!(
                        (base..=position).contains(&owner),
                        RecoveryUnavailableReason::AnchorMismatch
                    );
                    // Codex can emit the output item just before persisting the matching compact.
                    pending_cipher = owner == position;
                } else {
                    window.push(item)?;
                }
            }
            Some("compacted") => {
                let payload = &mut record["payload"];
                let anchor = anchors.get(position).context("压缩记录偏移无效")?;
                ensure!(anchor.valid, RecoveryUnavailableReason::AnchorMismatch);
                pending_cipher = false;
                let replacement = replacement_items(payload)?;
                ensure!(
                    offsets == anchor.offsets
                        && WindowLink::read(payload)? == anchor.link
                        && replacement
                            .iter()
                            .map(fingerprint)
                            .eq(anchor.replacement.iter().copied()),
                    RecoveryUnavailableReason::FileChanged
                );
                if anchor.cipher.is_some() {
                    let duplicate = position.checked_sub(1).is_some_and(|previous| {
                        let last = &anchors[previous];
                        last.before == anchor.before
                            && last.link == anchor.link
                            && last.replacement == anchor.replacement
                            && last.after() == history
                    });
                    ensure!(
                        history == anchor.before || duplicate,
                        RecoveryUnavailableReason::FileChanged
                    );
                    ensure!(
                        window.items.iter().any(has_plain_evidence),
                        RecoveryUnavailableReason::HistoryMismatch
                    );
                    let items: Vec<_> = payload["replacement_history"]
                        .as_array_mut()
                        .unwrap()
                        .drain(..)
                        .map(wire_item)
                        .collect();
                    let split = items
                        .iter()
                        .rposition(is_opaque_compaction)
                        .context("压缩项缺失")?;
                    let suffix = &items[split + 1..];
                    if position == selected {
                        retained = retained_suffix_len(suffix, tail)?;
                        window.merge_retained(&tail[..retained], false)?;
                    } else {
                        window.merge_retained(&items[..split].iter().collect::<Vec<_>>(), true)?;
                        window.merge_retained(&suffix.iter().collect::<Vec<_>>(), false)?;
                    }
                } else {
                    window = PlainWindow::default();
                    for item in payload["replacement_history"]
                        .as_array_mut()
                        .unwrap()
                        .drain(..)
                    {
                        window.push(wire_item(item))?;
                    }
                }
                history = anchor.after();
                position += 1;
            }
            _ => {}
        }
        Ok(())
    })?;
    let actual: Fingerprint = prefix.finalize().into();
    ensure!(
        actual == anchors[selected].file_prefix,
        RecoveryUnavailableReason::FileChanged
    );
    ensure!(
        position == selected + 1,
        RecoveryUnavailableReason::AnchorMismatch
    );
    Ok((window, retained))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    const THREAD: &str = "11111111-1111-4111-8111-111111111111";

    fn record(kind: &str, payload: Value) -> Value {
        json!({"timestamp":"2025-03-12T09:30:00Z","type":kind,"payload":payload})
    }
    fn header() -> Value {
        record("session_meta", json!({"id":THREAD}))
    }
    fn response(item: Value) -> Value {
        record("response_item", item)
    }
    fn message(role: &str, text: &str) -> Value {
        json!({"type":"message","role":role,"content":text})
    }
    fn opaque(text: &str) -> Value {
        json!({"type":"compaction","encrypted_content":text})
    }
    fn checkpoint(items: Value) -> Value {
        record("compacted", json!({"replacement_history":items}))
    }
    fn rollback(count: u32) -> Value {
        record(
            "event_msg",
            json!({"type":"thread_rolled_back","num_turns":count}),
        )
    }
    fn path(home: &Path) -> PathBuf {
        home.join("sessions")
            .join(format!("rollout-fixture-{THREAD}.jsonl"))
    }
    fn write(home: &Path, records: &[Value]) {
        fs::create_dir_all(home.join("sessions")).unwrap();
        let mut file = std::io::BufWriter::new(File::create(path(home)).unwrap());
        for record in records {
            serde_json::to_writer(&mut file, record).unwrap();
            file.write_all(b"\n").unwrap();
        }
        file.flush().unwrap();
    }
    fn restored(home: &Path, cache: &Mutex<RolloutIndexCache>, input: Value) -> Result<Value> {
        let body = json!({"model":"target","instructions":"keep these instructions","input":input});
        match recover_for_portable_target(home, cache, THREAD, &body, || false) {
            RolloutRecoveryOutcome::Recovered(plan) => plan.materialize().context("materialize"),
            RolloutRecoveryOutcome::Unavailable(reason) => Err(reason.into()),
        }
    }

    #[test]
    fn rollout_recovery_keeps_additional_tools_before_a_rolled_back_turn() {
        let home = tempfile::tempdir().unwrap();
        let user = message("user", "keep this turn");
        let declaration = json!({"type":"additional_tools","role":"developer","tools":[
            {"type":"custom","name":"edit","format":{"type":"text"}}
        ]});
        let compacted = opaque("native");
        write(
            home.path(),
            &[
                header(),
                response(user.clone()),
                response(declaration.clone()),
                response(message(
                    "developer",
                    "<model_switch>reverted</model_switch>",
                )),
                response(message("user", "revert this turn")),
                rollback(1),
                checkpoint(json!([compacted])),
            ],
        );
        let recovered = restored(home.path(), &Mutex::default(), json!([compacted])).unwrap();
        assert_eq!(recovered["input"], json!([user, declaration]));
    }

    #[test]
    fn rollout_recovery_rejects_malformed_or_encrypted_additional_tools() {
        let home = tempfile::tempdir().unwrap();
        let compacted = opaque("native");
        for tools in [
            json!([{"type":null}]),
            json!([{"type":"namespace","tools":[{"type":"custom","format":{"encrypted_content":"opaque"}}]}]),
        ] {
            let bad = json!({"type":"additional_tools","role":"developer","tools":tools});
            assert!(matches!(rollback_item(&bad), RollbackItem::Unknown));
            write(
                home.path(),
                &[
                    header(),
                    response(message("user", "keep this turn")),
                    response(bad),
                    checkpoint(json!([compacted])),
                ],
            );
            assert!(restored(home.path(), &Mutex::default(), json!([compacted])).is_err());
        }
    }

    #[test]
    fn rollout_recovery_chained_v2_preserves_prefix_tools_and_only_the_new_tail() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let mut dev = message("developer", "original developer");
        dev["id"] = "local-id".into();
        dev["internal_chat_message_metadata_passthrough"] = json!({"turn_id":"early"});
        let env = message("user", "<environment_context>cwd</environment_context>");
        let early = message("user", "EARLY src/main.rs");
        let later = message("user", "after first compaction");
        let tail = message("user", "new question");
        let new_dev = message("developer", "current developer");
        let mut first = checkpoint(json!([dev, env, early, opaque("cipher-one")]));
        let mut second = checkpoint(json!([opaque("cipher-two"), later]));
        for (row, number, previous, id) in [
            (&mut first, 1, "root", "one"),
            (&mut second, 2, "one", "two"),
        ] {
            let p = &mut row["payload"];
            p["window_number"] = number.into();
            p["first_window_id"] = "root".into();
            p["previous_window_id"] = previous.into();
            p["window_id"] = id.into();
        }
        let call = json!({"type":"function_call","call_id":"c","name":"read","arguments":r#"{"path":"src/with space.rs"}"#});
        let output = json!({"type":"function_call_output","call_id":"c","output":"evidence"});
        write(
            home.path(),
            &[
                header(),
                record(
                    "event_msg",
                    json!({"type":"task_started","turn_id":"early"}),
                ),
                response(dev.clone()),
                response(env.clone()),
                record("turn_context", json!({"turn_id":"early"})),
                response(early.clone()),
                response(call.clone()),
                response(output.clone()),
                first,
                record("turn_context", json!({"turn_id":"later"})),
                response(opaque("cipher-one")),
                response(later.clone()),
                response(
                    json!({"type":"reasoning","encrypted_content":"source-reasoning","summary":[]}),
                ),
                second,
                response(tail.clone()),
            ],
        );
        let mut current_dev = wire_item(dev.clone());
        current_dev["id"] = "reissued-id".into();
        current_dev["content"] = json!([{"type":"input_text","text":"original developer"}]);
        let trigger = json!({"type":"compaction_trigger"});
        let recovered = restored(
            home.path(),
            &cache,
            json!([
                new_dev,
                current_dev,
                env,
                early,
                opaque("cipher-one"),
                opaque("cipher-two"),
                later,
                tail,
                trigger
            ]),
        )
        .unwrap();
        assert_eq!(
            recovered["input"],
            json!([
                wire_item(dev),
                new_dev,
                env,
                early,
                call,
                output,
                later,
                tail,
                trigger
            ])
        );
        assert_eq!(recovered["instructions"], "keep these instructions");
        let index = &cache.lock().unwrap().entries[0].index;
        assert_eq!(
            index.spans.as_slice(),
            std::slice::from_ref(&(0..index.signature.len))
        );
    }

    #[test]
    fn rollout_recovery_preserves_an_earlier_portable_summary_without_turn_ids() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        write(
            home.path(),
            &[
                header(),
                response(message("user", "obsolete")),
                checkpoint(json!([opaque("codey-summary-v1:cG9ydGFibGU")])),
                response(message("user", "second")),
                checkpoint(json!([opaque("native")])),
            ],
        );
        let recovered = restored(home.path(), &cache, json!([opaque("native")])).unwrap();
        assert_eq!(recovered["input"][0]["content"][0]["text"], "portable");
        assert_eq!(recovered["input"][1]["content"], "second");
        assert_eq!(recovered["input"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn rollout_recovery_rejects_cipher_mismatch_gaps_ambiguity_and_broken_links() {
        let home = tempfile::tempdir().unwrap();
        let early = response(message("user", "real evidence"));
        let native = checkpoint(json!([opaque("cipherX")]));
        let cache = Mutex::default();
        let input = json!([opaque("cipherX")]);
        write(home.path(), &[header(), early.clone(), native.clone()]);
        assert!(restored(home.path(), &cache, json!([opaque("cipherY")])).is_err());
        assert!(
            restored(
                home.path(),
                &cache,
                json!([opaque("unknown"), opaque("cipherX")])
            )
            .is_err()
        );
        let mut first = checkpoint(json!([opaque("first")]));
        first["payload"]["window_id"] = "one".into();
        let mut broken = native.clone();
        broken["payload"]["previous_window_id"] = "wrong".into();
        for records in [
            vec![
                header(),
                early.clone(),
                response(opaque("orphan")),
                native.clone(),
            ],
            vec![
                header(),
                early.clone(),
                native.clone(),
                response(message("user", "different history")),
                native.clone(),
            ],
            vec![header(), early.clone(), first, broken],
            vec![
                header(),
                early.clone(),
                native.clone(),
                record(
                    "event_msg",
                    json!({"type":"thread_rolled_back","num_turns":1}),
                ),
            ],
            vec![
                header(),
                response(json!({"type":"reasoning","encrypted_content":"reasoning-only"})),
                native.clone(),
            ],
            vec![header(), native.clone()],
            vec![
                header(),
                early.clone(),
                response(
                    json!({"type":"function_call","call_id":"unfinished","name":"read","arguments":"{}"}),
                ),
                native.clone(),
            ],
        ] {
            write(home.path(), &records);
            assert!(restored(home.path(), &cache, input.clone()).is_err());
        }
        write(home.path(), &[header(), early, native.clone(), native]);
        assert!(restored(home.path(), &cache, input).is_ok());
    }

    #[test]
    fn rollout_recovery_validates_the_whole_file_its_owner_and_declared_fork_chain() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let native = checkpoint(json!([opaque("native")]));
        let text = response(message("user", "evidence"));
        let foreign = record("session_meta", json!({"id":"unrelated"}));
        let input = json!([opaque("native")]);
        for records in [
            vec![text.clone(), header(), native.clone()],
            vec![foreign.clone(), text.clone(), native.clone()],
            vec![header(), text.clone(), native.clone(), foreign.clone()],
            vec![
                header(),
                record(
                    "session_meta",
                    json!({"id":THREAD,"forked_from_id":"unrelated"}),
                ),
                foreign.clone(),
                text.clone(),
                native.clone(),
            ],
            vec![
                header(),
                text.clone(),
                native.clone(),
                record("turn_context", json!({"thread_id":"unrelated"})),
            ],
        ] {
            write(home.path(), &records);
            assert!(restored(home.path(), &cache, input.clone()).is_err());
        }
        let mut fork = header();
        fork["payload"]["forked_from_id"] = "unrelated".into();
        write(home.path(), &[fork, foreign, text, native]);
        assert!(restored(home.path(), &cache, input.clone()).is_ok());
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(path(home.path()))
            .unwrap();
        file.write_all(br#"{"type":"session_meta""#).unwrap();
        drop(file);
        assert!(restored(home.path(), &cache, input.clone()).is_ok());
        assert!(matches!(
            recover_for_portable_target(
                home.path(),
                &cache,
                "../wrong",
                &json!({"input":input}),
                || false
            ),
            RolloutRecoveryOutcome::Unavailable(RecoveryUnavailableReason::Ownership)
        ));
    }

    #[test]
    fn rollout_recovery_message_deletion_invalidates_the_anchor_and_offsets() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        write(
            home.path(),
            &[
                header(),
                record(
                    "event_msg",
                    json!({"type":"task_started","turn_id":"deleted"}),
                ),
                response(message("user", "deleted sentinel")),
                record("turn_context", json!({"turn_id":"kept"})),
                response(message("user", "still here")),
                checkpoint(json!([opaque("native")])),
            ],
        );
        let input = json!([opaque("native")]);
        assert!(
            restored(home.path(), &cache, input.clone())
                .unwrap()
                .to_string()
                .contains("deleted sentinel")
        );
        let before = Arc::clone(&cache.lock().unwrap().entries[0].index);
        let deleted = crate::message_delete::delete_messages_persistently(
            home.path(),
            THREAD,
            &["deleted".into()],
        )
        .unwrap();
        assert_eq!(deleted.deleted, 1);
        for _ in 0..2 {
            assert!(restored(home.path(), &cache, input.clone()).is_err());
        }
        let after = &cache.lock().unwrap().entries[0].index;
        assert!(!Arc::ptr_eq(&before, after));
        assert!(after.anchors.is_empty());
        assert_eq!(
            after.spans.as_slice(),
            std::slice::from_ref(&(0..after.signature.len))
        );
    }

    #[test]
    fn rollout_recovery_never_replays_rolled_back_turns_or_their_anchors() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let mut rows = vec![
            header(),
            record("turn_context", json!({"turn_id":"one"})),
            response(message("user", "kept")),
            checkpoint(json!([opaque("first")])),
            record("turn_context", json!({"turn_id":"two"})),
            response(message("user", "removed")),
            checkpoint(json!([opaque("removed-window")])),
        ];
        write(home.path(), &rows);
        restored(home.path(), &cache, json!([opaque("removed-window")])).unwrap();
        rows.extend([
            record(
                "event_msg",
                json!({"type":"thread_rolled_back","num_turns":1}),
            ),
            record("turn_context", json!({"turn_id":"three"})),
            response(message("user", "new branch")),
            checkpoint(json!([opaque("new-window")])),
        ]);
        write(home.path(), &rows);
        let recovered = restored(home.path(), &cache, json!([opaque("new-window")])).unwrap();
        assert_eq!(
            recovered["input"],
            json!([message("user", "kept"), message("user", "new branch")])
        );
        assert!(restored(home.path(), &cache, json!([opaque("removed-window")])).is_err());
    }

    #[test]
    fn rollout_recovery_shell_only_turn_does_not_protect_a_rolled_back_prompt() {
        let home = tempfile::tempdir().unwrap();
        let input = json!([opaque("edited")]);
        let edit = message("user", "edited question");
        write(
            home.path(),
            &[
                header(),
                record("turn_context", json!({"turn_id":"one"})),
                response(message("user", "u1")),
                response(message("assistant", "reply to u1")),
                record("turn_context", json!({"turn_id":"two"})),
                response(message(
                    "user",
                    "<user_shell_command>\n<command>git status</command>\n<result>clean</result>\n</user_shell_command>",
                )),
                rollback(1),
                response(edit.clone()),
                checkpoint(input.clone()),
            ],
        );
        assert_eq!(
            restored(home.path(), &Mutex::default(), input).unwrap()["input"],
            json!([edit])
        );
    }

    #[test]
    fn rollout_recovery_steer_rollback_cuts_at_its_own_preceding_context() {
        let home = tempfile::tempdir().unwrap();
        let input = json!([opaque("after-steer")]);
        let first = message("user", "u1");
        let reply = message("assistant", "reply before steer");
        for late in [false, true] {
            let mut rows = vec![
                header(),
                record("turn_context", json!({"turn_id":"shared"})),
                response(first.clone()),
                response(reply.clone()),
                response(message(
                    "developer",
                    "<permissions instructions>temporary</permissions instructions>",
                )),
                response(message(
                    "user",
                    "<environment_context>temporary</environment_context>",
                )),
            ];
            if late {
                rows.push(record(
                    "event_msg",
                    json!({"type":"item_completed","turn_id":"older"}),
                ));
            }
            rows.extend([
                response(message("user", "steer u2")),
                record(
                    "event_msg",
                    json!({"type":"item_completed","turn_id":"shared"}),
                ),
                response(message("assistant", "reply to u2")),
                rollback(1),
                checkpoint(input.clone()),
            ]);
            write(home.path(), &rows);
            assert_eq!(
                restored(home.path(), &Mutex::default(), input.clone()).unwrap()["input"],
                json!([first, reply])
            );
        }
    }

    #[test]
    fn rollout_recovery_mixed_host_parts_and_local_summaries_do_not_consume_a_rollback() {
        let home = tempfile::tempdir().unwrap();
        let input = json!([opaque("after-mixed")]);
        let keep = message("user", "keep");
        for text in [
            "<SkIlL>instructions</sKiLl>",
            "<UsEr_ShElL_CoMmAnD>status</uSeR_sHeLl_CoMmAnD>",
            "codey-summary-v1:c3VtbWFyeQ",
            concat!(
                "Another language model started to solve this problem and produced a summary of its thinking process. ",
                "You also have access to the state of the tools that were used by that language model. ",
                "Use this to build on the work that has already been done and avoid duplicating work. ",
                "Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\nsummary"
            ),
        ] {
            let bundle = json!({"type":"message","role":"user","content":[
                {"type":"input_text","text":"ordinary text"}, {"type":"input_text","text":text}]});
            write(
                home.path(),
                &[
                    header(),
                    response(keep.clone()),
                    response(message("user", "remove")),
                    response(bundle.clone()),
                    rollback(1),
                    checkpoint(input.clone()),
                ],
            );
            assert_eq!(
                restored(home.path(), &Mutex::default(), input.clone()).unwrap()["input"],
                json!([keep])
            );
            assert!(
                restored(
                    home.path(),
                    &Mutex::default(),
                    json!([bundle, opaque("after-mixed")])
                )
                .is_err()
            );
        }
    }

    #[test]
    fn rollout_recovery_uncertain_rollback_requires_a_new_plaintext_baseline() {
        let home = tempfile::tempdir().unwrap();
        let base = message("user", "confirmed baseline");
        let mut out = response(message("assistant", "accepted after the steer"));
        out["metadata"] = json!({"user_input_order":3});
        let mut steer = response(message("user", "steer"));
        steer["metadata"] = json!({"user_input_order":2});
        let mut saved = checkpoint(json!([message("assistant", "retained later output")]));
        saved["payload"]["replacement_history_metadata"] = json!([{"user_input_order":3}]);
        for uncertain in [
            vec![checkpoint(json!([
                opaque("old"),
                message("user", "retained inside replacement")
            ]))],
            vec![response(
                json!({"type":"message","role":"user","content":[{"type":"unknown_part"}]}),
            )],
            vec![out, steer.clone()],
            vec![saved, steer],
        ] {
            let mut rows = vec![header(), response(message("user", "private"))];
            rows.extend(uncertain);
            rows.extend([
                rollback(1),
                response(message("user", "new branch")),
                checkpoint(json!([opaque("invalid")])),
                checkpoint(json!([opaque("still-invalid")])),
                checkpoint(json!([base])),
                checkpoint(json!([opaque("safe")])),
            ]);
            write(home.path(), &rows);
            let cache = Mutex::default();
            for key in ["invalid", "still-invalid"] {
                assert_eq!(
                    restored(home.path(), &cache, json!([opaque(key)]))
                        .unwrap_err()
                        .downcast::<RecoveryUnavailableReason>()
                        .unwrap(),
                    RecoveryUnavailableReason::AnchorMismatch
                );
            }
            assert_eq!(
                restored(home.path(), &cache, json!([opaque("safe")])).unwrap()["input"],
                json!([base])
            );
        }
    }

    #[test]
    fn rollout_recovery_ignores_late_turn_ids_and_rejects_a_cyclic_window_chain() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let mut rows = vec![
            header(),
            response(message("user", "early")),
            record(
                "event_msg",
                json!({"type":"item_completed","turn_id":"actual-turn"}),
            ),
        ];
        for (window, previous, content) in [
            ("one", None, "a"),
            ("two", Some("one"), "b"),
            ("one", Some("two"), "c"),
        ] {
            let mut anchor = checkpoint(json!([opaque(content)]));
            anchor["payload"]["window_id"] = window.into();
            anchor["payload"]["previous_window_id"] = json!(previous);
            rows.push(anchor);
            write(home.path(), &rows);
            let result = restored(home.path(), &cache, json!([opaque(content)]));
            if content == "c" {
                assert!(result.is_err());
            } else {
                assert_eq!(result.unwrap()["input"], json!([message("user", "early")]));
                let index = &cache.lock().unwrap().entries[0].index;
                assert_eq!(index.spans.len(), 1);
            }
        }
    }

    #[test]
    fn rollout_recovery_rechecks_ownership_and_plaintext_even_with_the_same_signature() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let input = json!([opaque("native")]);
        let rows = [
            header(),
            response(message("user", "kept")),
            checkpoint(input.clone()),
        ];
        write(home.path(), &rows);
        restored(home.path(), &cache, input.clone()).unwrap();
        let before = Arc::clone(&cache.lock().unwrap().entries[0].index);
        for (field, replacement) in [
            (
                0,
                record("session_meta", json!({"id":THREAD.replace('1',"2")})),
            ),
            (1, response(message("user", "fake"))),
        ] {
            let mut altered = rows.clone();
            altered[field] = replacement;
            write(home.path(), &altered);
            let file = fs::OpenOptions::new()
                .write(true)
                .open(path(home.path()))
                .unwrap();
            file.set_modified(before.signature.modified).unwrap();
            let metadata = file.metadata().unwrap();
            assert_eq!(before.signature.len, metadata.len());
            assert_eq!(before.signature.modified, metadata.modified().unwrap());
            assert_eq!(before.signature.identity, file_identity(&file).unwrap());
            assert!(restored(home.path(), &cache, input.clone()).is_err());
        }
    }

    #[test]
    fn rollout_recovery_sqlite_path_and_fallback_cannot_escape_codex_home() {
        let home = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let rows = [
            header(),
            response(message("user", "owned")),
            checkpoint(json!([opaque("native")])),
        ];
        write(outside.path(), &rows);
        let db = rusqlite::Connection::open(home.path().join("state_5.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE threads(id TEXT, rollout_path TEXT)")
            .unwrap();
        let external = path(outside.path());
        db.execute(
            "INSERT INTO threads VALUES (?1,?2)",
            rusqlite::params![THREAD, external.to_str().unwrap()],
        )
        .unwrap();
        let cache = Mutex::default();
        let input = json!([opaque("native")]);
        let reason = || {
            restored(home.path(), &cache, input.clone())
                .unwrap_err()
                .downcast::<RecoveryUnavailableReason>()
                .unwrap()
        };
        assert_eq!(reason(), RecoveryUnavailableReason::Ownership);
        let internal_dir = home.path().join("indexed");
        fs::create_dir(&internal_dir).unwrap();
        let internal = internal_dir.join(external.file_name().unwrap());
        fs::copy(&external, &internal).unwrap();
        db.execute(
            "UPDATE threads SET rollout_path=?1",
            [internal.to_str().unwrap()],
        )
        .unwrap();
        assert!(restored(home.path(), &cache, input.clone()).is_ok());
        fs::remove_file(&internal).unwrap();
        assert_eq!(reason(), RecoveryUnavailableReason::RolloutNotFound);
        write(home.path(), &rows);
        assert!(restored(home.path(), &cache, input.clone()).is_ok());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&external, &internal).unwrap();
        #[cfg(windows)]
        if let Err(error) = std::os::windows::fs::symlink_file(&external, &internal) {
            if error.raw_os_error() == Some(1314) {
                return;
            }
            panic!("symlink: {error}");
        }
        assert_eq!(reason(), RecoveryUnavailableReason::Ownership);
    }

    #[test]
    fn rollout_recovery_refuses_incomplete_or_over_budget_requests() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let item = opaque("native");
        let rows = [
            header(),
            response(message("user", "history")),
            checkpoint(json!([item])),
        ];
        write(home.path(), &rows);
        for body in [
            json!({"previous_response_id":"old","input":[item]}),
            json!({"input":[item,{"type":"item_reference","id":"old"}]}),
            json!({"input":[item,{"type":"compaction_trigger","extra":true}]}),
            json!({"input":[item,{"role":"user","content":"x".repeat(PORTABLE_HISTORY_BYTES)}]}),
        ] {
            assert!(
                recover_for_portable_target(home.path(), &cache, THREAD, &body, || false)
                    .restoration()
                    .is_none()
            );
        }
        let mut items = vec![message("user", "x"); PORTABLE_HISTORY_ITEMS];
        items[0] = item.clone();
        write(
            home.path(),
            &[
                header(),
                rows[1].clone(),
                response(message("assistant", "reply")),
                rows[2].clone(),
            ],
        );
        assert!(restored(home.path(), &cache, Value::Array(items)).is_err());
        assert!(
            recover_for_portable_target(
                home.path(),
                &cache,
                THREAD,
                &json!({"input":[item]}),
                || true
            )
            .restoration()
            .is_none()
        );
    }

    #[test]
    fn rollout_recovery_cache_hits_require_both_length_and_mtime() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let input = json!([opaque("native")]);
        write(
            home.path(),
            &[
                header(),
                response(message("user", "test")),
                checkpoint(input.clone()),
            ],
        );
        restored(home.path(), &cache, input.clone()).unwrap();
        let before = Arc::clone(&cache.lock().unwrap().entries[0].index);
        restored(home.path(), &cache, input.clone()).unwrap();
        assert!(Arc::ptr_eq(
            &before,
            &cache.lock().unwrap().entries[0].index
        ));
        let path = path(home.path());
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(before.signature.modified - Duration::from_secs(10))
            .unwrap();
        restored(home.path(), &cache, input.clone()).unwrap();
        let changed_time = Arc::clone(&cache.lock().unwrap().entries[0].index);
        assert!(!Arc::ptr_eq(&before, &changed_time));
        let mut append = fs::OpenOptions::new().append(true).open(path).unwrap();
        writeln!(append, "{}", response(message("user", "later"))).unwrap();
        append
            .set_modified(changed_time.signature.modified)
            .unwrap();
        restored(home.path(), &cache, input).unwrap();
        assert!(!Arc::ptr_eq(
            &changed_time,
            &cache.lock().unwrap().entries[0].index
        ));
    }

    #[test]
    fn rollout_recovery_cache_evicts_by_lru_count_and_allocated_bytes() {
        fn index(capacity: usize) -> Arc<RolloutIndex> {
            Arc::new(RolloutIndex {
                complete_end: 100,
                complete_prefix: Fingerprint::default(),
                user_turns: 0,
                history_end: 100,
                signature: FileSignature {
                    path: "rollout.jsonl".into(),
                    identity: (0, 0),
                    len: 100,
                    modified: SystemTime::UNIX_EPOCH,
                },
                spans: Vec::with_capacity(capacity),
                anchors: Vec::new(),
                heap_bytes: 0,
            })
        }
        let mut cache = RolloutIndexCache::default();
        let small = index(1);
        for i in 0..64 {
            cache.insert(&i.to_string(), index(1));
        }
        assert!(cache.get("0", &small.signature).is_some());
        cache.insert("64", small);
        assert_eq!(cache.entries.len(), 64);
        assert_eq!(cache.entries.front().unwrap().thread.as_ref(), "2");
        assert!(cache.entries.iter().any(|e| e.thread.as_ref() == "0"));
        for i in 0..70 {
            cache.insert(&i.to_string(), index(6_000));
            assert!(cache.bytes() <= INDEX_BYTES && cache.entries.len() <= INDEX_ENTRIES);
        }
        assert!(cache.entries.len() < 64);
        assert_eq!(cache.entries.back().unwrap().thread.as_ref(), "69");
    }

    #[test]
    fn rollout_recovery_and_native_source_share_the_32_mib_record_limit() {
        let home = tempfile::tempdir().unwrap();
        let mut native = checkpoint(json!([opaque("native")]));
        native["payload"]["message"] = "x".repeat(16 * 1024 * 1024).into();
        native["payload"]["resume_metadata"] =
            json!({"previous_turn_settings":{"model":"route/source"}});
        write(
            home.path(),
            &[header(), response(message("user", "early")), native],
        );
        assert_eq!(
            crate::session_model::native_compaction_source(home.path(), THREAD)
                .unwrap()
                .as_deref(),
            Some("route/source")
        );
        let input = json!([opaque("native")]);
        assert!(restored(home.path(), &Mutex::default(), input.clone()).is_ok());
        let huge = record(
            "event_msg",
            json!({"type":"notice","message":"x".repeat(COMPACTION_ROLLOUT_LINE_BYTES)}),
        );
        write(
            home.path(),
            &[
                header(),
                response(message("user", "early")),
                checkpoint(input.clone()),
                huge,
            ],
        );
        assert!(matches!(
            recover_for_portable_target(
                home.path(),
                &Mutex::default(),
                THREAD,
                &json!({"input":input}),
                || false
            ),
            RolloutRecoveryOutcome::Unavailable(RecoveryUnavailableReason::LineTooLarge)
        ));
        assert!(crate::session_model::native_compaction_source(home.path(), THREAD).is_err());
    }

    #[test]
    fn rollout_recovery_long_sessions_keep_one_contiguous_replay_span() {
        let home = tempfile::tempdir().unwrap();
        let paths = (0..32)
            .map(|i| format!("src/{}/{i}.rs", "directory".repeat(12)))
            .collect::<Vec<_>>()
            .join(" ");
        let mut rows = vec![header()];
        for i in 0..2000 {
            rows.push(record(
                "turn_context",
                json!({"turn_id":format!("turn-{i}")}),
            ));
            rows.push(response(message("user", &paths)));
        }
        let input = json!([opaque("latest")]);
        rows.push(checkpoint(input.clone()));
        write(home.path(), &rows);
        drop(rows);
        let cache = Mutex::default();
        let restored = restored(home.path(), &cache, input).unwrap();
        assert_eq!(restored["input"].as_array().unwrap().len(), 2000);
        let index = &cache.lock().unwrap().entries[0].index;
        assert_eq!(index.spans.len(), 1);
        assert!(index.bytes() - index.signature.path.capacity() < 1024);
    }

    #[test]
    fn rollout_recovery_retained_suffix_matches_canonical_json_or_fails_closed() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let msg = json!({"type":"message","role":"user","content":[{"type":"input_text","text":"one"},{"type":"input_text","text":"two"}]});
        let reordered = json!({"content":[{"text":"one","type":"input_text"},{"text":"two","type":"input_text"}],"role":"user","type":"message"});
        let call = json!({"type":"function_call","name":"run","call_id":"c","arguments":"{}"});
        let output = json!({"type":"function_call_output","call_id":"c","output":[{"type":"input_text","text":"old"}]});
        let output2 = json!({"output":[{"text":"old","type":"input_text"}],"call_id":"c","type":"function_call_output"});
        let trigger = json!({"type":"compaction_trigger"});
        let cipher = opaque("retained");
        let history = [
            header(),
            response(msg.clone()),
            response(call.clone()),
            response(output.clone()),
        ];
        let mut rows = history.to_vec();
        rows.push(checkpoint(json!([cipher, msg, call, output])));
        write(home.path(), &rows);
        let result = restored(
            home.path(),
            &cache,
            json!([cipher, reordered, call, output2, trigger]),
        )
        .unwrap();
        assert_eq!(result["input"], json!([msg, call, output, trigger]));
        for different in [
            message("user", "onetwo"),
            json!({"role":"user","content":msg["content"],"phase":"commentary"}),
            json!({"role":"user","content":msg["content"],"id":"different-message"}),
        ] {
            // Both a mismatch in flight and a mutually matching request/checkpoint that disagrees
            // with the replayed message must fail instead of appending it as a new prompt.
            for saved in [&msg, &different] {
                let mut rows = history.to_vec();
                rows.push(checkpoint(json!([cipher, saved])));
                write(home.path(), &rows);
                assert!(
                    restored(home.path(), &cache, json!([cipher, different, trigger])).is_err()
                );
            }
        }
        let mut rows = history.to_vec();
        let unknown = json!({"type":"function_call_output","call_id":"other","output":"old"});
        rows.push(checkpoint(json!([cipher, unknown])));
        write(home.path(), &rows);
        assert!(restored(home.path(), &cache, json!([cipher, unknown, trigger])).is_err());

        let wire = wire_item(
            json!({"role":"user","internal_chat_message_metadata_passthrough":{},"type":"message","content":"x"}),
        );
        assert_eq!(
            wire.as_object().unwrap().keys().collect::<Vec<_>>(),
            ["role", "type", "content"]
        );
    }

    #[test]
    fn rollout_recovery_host_updates_follow_their_previous_values_and_do_not_count_as_prompts() {
        let known = [
            "user_instructions",
            "skills_instructions",
            "INSTRUCTIONS",
            "permissions instructions",
            "collaboration_mode",
            "turn_aborted",
            "subagent_notification",
            "environment_context",
        ];
        for tag in known {
            assert!(host_context(&message(
                "user",
                &format!("<{tag}>\nvalue\n</{tag}>")
            )));
            assert!(!host_context(&message(
                "user",
                &format!("Explain <{tag}>value</{tag}>")
            )));
        }
        let rules = |v| {
            format!(
                "# AGENTS.md instructions for C:\\fixture\n\n<INSTRUCTIONS>\n{v}\n</INSTRUCTIONS>"
            )
        };
        let env = message("user", "<environment_context>old</environment_context>");
        let old = json!({"role":"user","content":[{"type":"input_text","text":rules("old")},{"type":"input_text","text":env["content"]}]});
        assert!(host_context(&old));
        let mixed = json!({"role":"user","content":[{"type":"input_text","text":rules("old")},{"type":"input_text","text":"actual question"}]});
        assert!(!host_context(&mixed));
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let skill = message("user", "<skills_instructions>old</skills_instructions>");
        let skill2 = message("user", "<skills_instructions>new</skills_instructions>");
        let env2 = message("user", "<environment_context>new</environment_context>");
        let agents = message("user", &rules("updated"));
        let prompt = message("user", "first prompt");
        let cipher = opaque("host-test");
        write(
            home.path(),
            &[
                header(),
                response(old.clone()),
                response(skill.clone()),
                response(prompt.clone()),
                record("turn_context", json!({"turn_id":"removed"})),
                response(message("user", "second prompt")),
                record("turn_context", json!({"turn_id":"host-only"})),
                response(message("user", "<turn_aborted>interrupted</turn_aborted>")),
                record(
                    "event_msg",
                    json!({"type":"thread_rolled_back","num_turns":1}),
                ),
                checkpoint(json!([cipher, env])),
            ],
        );
        let recovered =
            restored(home.path(), &cache, json!([agents, skill2, cipher, env2])).unwrap();
        assert_eq!(
            recovered["input"],
            json!([old, agents, skill, skill2, prompt, env2])
        );
    }

    #[test]
    fn rollout_recovery_append_during_index_and_partial_utf8_tail_are_safe() {
        use std::cell::Cell;
        use std::sync::Barrier;

        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let cipher = opaque("append");
        let prompt = message("user", "old");
        write(
            home.path(),
            &[
                header(),
                response(prompt.clone()),
                checkpoint(json!([cipher])),
            ],
        );
        let file = path(home.path());
        let old_len = fs::metadata(&file).unwrap().len();
        let body = json!({"input":[cipher]});
        let start = Barrier::new(2);
        let written = Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                let mut out = fs::OpenOptions::new().append(true).open(&file).unwrap();
                writeln!(out, "{}", response(message("user", "later"))).unwrap();
                out.write_all(b"{\"type\":\"event_msg\",\"payload\":{\"message\":\"\xe4")
                    .unwrap();
                out.flush().unwrap();
                written.wait();
            });
            let checks = Cell::new(0);
            let result = recover_for_portable_target(home.path(), &cache, THREAD, &body, || {
                checks.set(checks.get() + 1);
                if checks.get() == 2 {
                    start.wait();
                    written.wait();
                }
                false
            })
            .restoration()
            .unwrap()
            .materialize()
            .unwrap();
            assert_eq!(result["input"], json!([prompt]));
        });
        let old = Arc::clone(&cache.lock().unwrap().entries[0].index);
        assert_eq!(old.signature.len, old_len);
        assert_eq!(
            restored(home.path(), &cache, json!([cipher])).unwrap()["input"],
            json!([prompt])
        );
        let rebuilt = Arc::clone(&cache.lock().unwrap().entries[0].index);
        assert!(!Arc::ptr_eq(&old, &rebuilt));
        assert!(rebuilt.spans.last().unwrap().end < rebuilt.signature.len);
        let mut out = fs::OpenOptions::new().append(true).open(&file).unwrap();
        out.write_all(b"\xb8\xad\"}}\n").unwrap();
        writeln!(out, "{}", checkpoint(json!([opaque("complete")]))).unwrap();
        drop(out);
        let recovered = restored(home.path(), &cache, json!([opaque("complete")])).unwrap();
        assert_eq!(
            recovered["input"],
            json!([prompt, message("user", "later")])
        );
    }

    #[test]
    fn rollout_recovery_checks_physical_file_identity_and_the_raw_prefix() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let input = json!([opaque("raw")]);
        let mut rows = [
            header(),
            record("event_msg", json!({"type":"notice","count":1})),
            response(message("user", "evidence")),
            checkpoint(input.clone()),
        ];
        write(home.path(), &rows);
        restored(home.path(), &cache, input.clone()).unwrap();
        let index = Arc::clone(&cache.lock().unwrap().entries[0].index);
        rows[1]["payload"]["count"] = 2.into();
        write(home.path(), &rows);
        let file = fs::OpenOptions::new()
            .write(true)
            .open(path(home.path()))
            .unwrap();
        file.set_modified(index.signature.modified).unwrap();
        assert!(matches!(
            recover_for_portable_target(
                home.path(),
                &cache,
                THREAD,
                &json!({"input":input}),
                || false
            ),
            RolloutRecoveryOutcome::Unavailable(RecoveryUnavailableReason::FileChanged)
        ));
        drop(file);
        fs::rename(path(home.path()), home.path().join("original.jsonl")).unwrap();
        write(home.path(), &rows);
        assert!(index.signature.check().is_err());
    }

    #[test]
    fn rollout_recovery_oversized_rollback_stops_at_the_first_prompt() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let cipher = opaque("new");
        write(
            home.path(),
            &[
                header(),
                response(message("user", "first")),
                response(message("user", "second")),
                checkpoint(json!([opaque("discard")])),
                record(
                    "event_msg",
                    json!({"type":"thread_rolled_back","num_turns":99}),
                ),
                record(
                    "event_msg",
                    json!({"type":"thread_rolled_back","num_turns":1}),
                ),
                response(message("user", "fresh")),
                checkpoint(json!([cipher])),
            ],
        );
        let data = restored(home.path(), &cache, json!([cipher])).unwrap();
        assert_eq!(data["input"], json!([message("user", "fresh")]));
        assert!(restored(home.path(), &cache, json!([opaque("discard")])).is_err());
    }

    #[test]
    fn rollout_recovery_invalid_segments_end_at_a_complete_plaintext_checkpoint() {
        let home = tempfile::tempdir().unwrap();
        let cache = Mutex::default();
        let mut first = checkpoint(json!([opaque("first")]));
        first["payload"]["window_id"] = "one".into();
        let mut broken = checkpoint(json!([opaque("invalid")]));
        broken["payload"]["previous_window_id"] = "unrelated".into();
        let base = message("user", "complete replacement history");
        for bad in [
            vec![
                record("compacted", json!({"message":"legacy summary"})),
                checkpoint(json!([opaque("invalid")])),
            ],
            vec![broken],
            vec![
                response(opaque("never-confirmed")),
                checkpoint(json!([opaque("invalid")])),
            ],
        ] {
            let mut rows = vec![
                header(),
                response(message("user", "superseded")),
                first.clone(),
            ];
            rows.extend(bad);
            let mut plain = checkpoint(json!([base]));
            plain["payload"]["window_id"] = "base".into();
            plain["payload"]["window_number"] = 5.into();
            let mut next = checkpoint(json!([opaque("good")]));
            next["payload"]["previous_window_id"] = "base".into();
            next["payload"]["window_number"] = 6.into();
            rows.extend([plain, response(message("user", "fresh")), next]);
            write(home.path(), &rows);
            let good = restored(home.path(), &cache, json!([opaque("good")])).unwrap();
            assert_eq!(good["input"], json!([base, message("user", "fresh")]));
            assert!(restored(home.path(), &cache, json!([opaque("invalid")])).is_err());
            assert!(
                restored(
                    home.path(),
                    &cache,
                    json!([opaque("invalid"), opaque("good")])
                )
                .is_err()
            );
            assert!(restored(home.path(), &cache, json!([opaque("first")])).is_ok());
        }
        write(
            home.path(),
            &[
                header(),
                record("compacted", json!({"message":"legacy"})),
                checkpoint(json!([])),
                response(base.clone()),
                checkpoint(json!([opaque("after-reset")])),
            ],
        );
        assert_eq!(
            restored(home.path(), &cache, json!([opaque("after-reset")])).unwrap()["input"],
            json!([base])
        );

        // An anonymous V2 checkpoint can coexist with linked ones. Its own output may be logged first.
        let mut linked = checkpoint(json!([opaque("linked")]));
        linked["payload"]["window_id"] = "root".into();
        linked["payload"]["window_number"] = 1.into();
        write(
            home.path(),
            &[
                header(),
                response(base.clone()),
                first,
                response(opaque("early")),
                checkpoint(json!([opaque("early")])),
                linked,
            ],
        );
        for key in ["early", "linked"] {
            assert_eq!(
                restored(home.path(), &cache, json!([opaque(key)])).unwrap()["input"],
                json!([base])
            );
        }
    }

    #[test]
    fn rollout_recovery_file_size_limit_precedes_scanning() {
        let home = tempfile::tempdir().unwrap();
        write(home.path(), &[header()]);
        fs::OpenOptions::new()
            .write(true)
            .open(path(home.path()))
            .unwrap()
            .set_len(MAX_ROLLOUT_BYTES + 1)
            .unwrap();
        assert!(matches!(
            recover_for_portable_target(
                home.path(),
                &Mutex::default(),
                THREAD,
                &json!({"input":[opaque("missing")]}),
                || false
            ),
            RolloutRecoveryOutcome::Unavailable(RecoveryUnavailableReason::FileTooLarge)
        ));
    }

    #[test]
    fn rollout_recovery_native_interrupted_call_and_new_tail_replay_once_in_order() {
        let home = tempfile::tempdir().unwrap();
        let call = json!({"type":"function_call","status":"completed","id":"fc_probe","name":"exec_command",
            "arguments":r#"{"cmd":"Start-Sleep -Seconds 20","yield_time_ms":10000}"#,"call_id":"c",
            "internal_chat_message_metadata_passthrough":{"turn_id":"interrupted"}});
        let output = json!({"type":"function_call_output","id":"fco_probe","call_id":"c","output":"Wall time: 0.4 seconds\naborted by user",
            "internal_chat_message_metadata_passthrough":{"turn_id":"interrupted","create_time":1796101059.217}});
        let notice = message(
            "user",
            "<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>",
        );
        let cipher = opaque("interrupted");
        let followup = message("user", "continue");
        let answer = message("assistant", "continued");
        let trigger = json!({"type":"compaction_trigger"});
        write(
            home.path(),
            &[
                header(),
                response(call.clone()),
                response(output.clone()),
                record("event_msg", json!({"type":"turn_aborted"})),
                response(notice.clone()),
                checkpoint(json!([cipher, output, notice])),
                response(followup.clone()),
                response(answer.clone()),
            ],
        );
        assert_eq!(
            restored(
                home.path(),
                &Mutex::default(),
                json!([
                    cipher,
                    wire_item(output.clone()),
                    notice,
                    followup,
                    answer,
                    followup,
                    trigger
                ])
            )
            .unwrap()["input"],
            json!([
                wire_item(call),
                wire_item(output),
                notice,
                followup,
                answer,
                followup,
                trigger
            ])
        );
    }

    #[test]
    fn rollout_recovery_native_v2_keeps_repeated_followups_in_wire_order() {
        // Codex 0.172.0 app-server, two source turns, compact, then two identical followups.
        // The second request ends at its user input even when its reply is already on disk.
        let home = tempfile::tempdir().unwrap();
        let developer = json!({"type":"message","role":"developer","content":[
            {"type":"input_text","text":"<skills_instructions>skills</skills_instructions>"},
            {"type":"input_text","text":"<permissions instructions>permissions</permissions instructions>"}]});
        let env = message("user", "<environment_context>env</environment_context>");
        let first = message("user", "probe first");
        let before = message("assistant", "pre-reply");
        let call =
            json!({"type":"function_call","name":"read_log","arguments":"{}","call_id":"log"});
        let output = json!({"type":"function_call_output","call_id":"log","output":"fixture log"});
        let next = message("user", "Continue from the log.");
        let cipher = opaque("v2");
        let repeated = message("user", "repeat follow-up");
        let reply = message("assistant", "new reply");
        let mut rows = vec![header()];
        rows.extend(
            [
                &developer, &env, &first, &before, &call, &output, &next, &before,
            ]
            .into_iter()
            .cloned()
            .map(response),
        );
        rows.push(checkpoint(json!([first, developer, env, next, cipher])));
        rows.extend(
            [&repeated, &reply, &repeated, &reply]
                .into_iter()
                .cloned()
                .map(response),
        );
        write(home.path(), &rows);
        let current = message("developer", "current model instructions");
        let recovered = restored(
            home.path(),
            &Mutex::default(),
            json!([
                current, first, developer, env, next, cipher, repeated, reply, repeated
            ]),
        )
        .unwrap();
        assert_eq!(
            recovered["input"],
            json!([
                developer, current, env, first, before, call, output, next, before, repeated,
                reply, repeated
            ])
        );
    }
}
