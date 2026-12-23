//! Native resource admission. Scheduling metadata never grants a tool permission.
//!
//! Phase 3 deliberately uses one machine/profile-wide read/write barrier. Every
//! CUA desktop, Rhino document/viewport, canvas and file mutation intersects it,
//! regardless of model-provided IDs, path casing, short names or aliases. Fine
//! grained locks can only replace this after their adapters are independently
//! audited. A durable dispatch intent outlives a crashed native process: dropping
//! an issued guard is *not* evidence that the external side effect has stopped.
use parking_lot::{FairMutex, FairMutexGuard, Mutex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Weak,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const POLICY_MANIFEST: &str = include_str!("../../harness-host/tool-policies.json");
const MAX_RECORDS: usize = 256;
const MAX_RECORD_BYTES: u64 = 16 * 1024;
const MAX_WAIT: Duration = Duration::from_secs(15 * 60);
const POLL: Duration = Duration::from_millis(20);
const INVALID: &str = "RESOURCE_LOCK_INVALID";
const QUARANTINED: &str = "RESOURCE_OUTCOME_UNKNOWN";

fn fail(code: &str, detail: &str) -> String {
    format!("{code}: {detail}")
}
fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn identity(value: &str) -> bool {
    !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)
}
fn account(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum ResourceMode {
    Shared,
    Exclusive,
}

/// Only native code chooses this policy; caller arguments cannot opt in to reads.
pub(super) fn policy(name: &str) -> ResourceMode {
    if policy_declarations()["tools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == name))
    {
        ResourceMode::Shared
    } else {
        ResourceMode::Exclusive
    }
}

/// Send only in the trusted native start envelope. This is an admission hint, not
/// an approval receipt; the native OS barrier is still required on every call.
pub(super) fn policy_declarations() -> Value {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Manifest {
        version: u8,
        max_parallel: u8,
        tools: Vec<Entry>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Entry {
        name: String,
        read_only: bool,
        concurrency_safe: bool,
    }
    let Some(manifest) = serde_json::from_str::<Manifest>(POLICY_MANIFEST)
        .ok()
        .filter(|manifest| {
            manifest.version == 1
                && manifest.max_parallel == 4
                && manifest.tools.len() <= 64
                && manifest
                    .tools
                    .iter()
                    .all(|tool| identity(&tool.name) && tool.read_only && tool.concurrency_safe)
        })
    else {
        return json!({"version":1,"maxParallel":1,"tools":[]});
    };
    let mut names = std::collections::HashSet::new();
    if manifest.tools.iter().any(|tool| !names.insert(&tool.name)) {
        return json!({"version":1,"maxParallel":1,"tools":[]});
    }
    json!({"version":1,"maxParallel":4,"tools":manifest.tools.iter().map(|tool|
        json!({"name":tool.name,"readOnly":true,"concurrencySafe":true})).collect::<Vec<_>>()})
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ResourceOwner {
    pub account_id: String,
    pub conversation_id: String,
    pub run_id: String,
    pub call_id: String,
}
impl ResourceOwner {
    fn validate(&self) -> Result<(), String> {
        if account(&self.account_id)
            && [&self.conversation_id, &self.run_id, &self.call_id]
                .into_iter()
                .all(|s| identity(s))
        {
            Ok(())
        } else {
            Err(fail(INVALID, "invalid native call owner"))
        }
    }
    fn key(&self) -> Result<String, String> {
        self.validate()?;
        Ok(hash(
            &serde_json::to_vec(&[
                &self.account_id,
                &self.conversation_id,
                &self.run_id,
                &self.call_id,
            ])
            .map_err(|_| fail(INVALID, "owner encoding"))?,
        ))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct QuarantineRecord {
    pub version: u8,
    pub owner: ResourceOwner,
    pub tool_name: String,
    pub mode: ResourceMode,
    pub arguments_sha256: String,
    pub dispatched_at: u64,
}
impl QuarantineRecord {
    fn validate(&self) -> Result<(), String> {
        self.owner.validate()?;
        if self.version != 1
            || !identity(&self.tool_name)
            || policy(&self.tool_name) != self.mode
            || self.arguments_sha256.len() != 64
            || !self
                .arguments_sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(fail(INVALID, "untrusted resource intent"));
        }
        Ok(())
    }
}

#[cfg(windows)]
fn open_flags(options: &mut OpenOptions, directory: bool) {
    use std::os::windows::fs::OpenOptionsExt;
    options.custom_flags(0x0020_0000 | if directory { 0x0200_0000 } else { 0 });
    options.share_mode(3); // FILE_SHARE_READ|WRITE, deliberately no FILE_SHARE_DELETE.
    if directory {
        options.access_mode(0x80);
    }
}
#[cfg(unix)]
fn open_flags(options: &mut OpenOptions, _directory: bool) {
    use std::os::unix::fs::OpenOptionsExt;
    #[cfg(target_os = "linux")]
    const NOFOLLOW: i32 = 0x20000;
    #[cfg(not(target_os = "linux"))]
    const NOFOLLOW: i32 = 0x100;
    options.custom_flags(NOFOLLOW).mode(0o600);
}
fn check_handle(file: &File, directory: bool) -> Result<(), String> {
    let metadata = file
        .metadata()
        .map_err(|_| fail(INVALID, "cannot inspect lock handle"))?;
    if metadata.is_dir() != directory || (!directory && !metadata.is_file()) {
        return Err(fail(INVALID, "unexpected lock path type"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use winapi::um::fileapi::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0
            || info.dwFileAttributes & 0x400 != 0
            || (!directory && info.nNumberOfLinks != 1)
        {
            return Err(fail(INVALID, "redirected or hardlinked resource journal"));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !directory && metadata.nlink() != 1 {
            return Err(fail(INVALID, "hardlinked resource journal"));
        }
    }
    Ok(())
}
fn checked_open(path: &Path, directory: bool, create: bool) -> Result<File, String> {
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if metadata.file_type().is_symlink() {
            return Err(fail(INVALID, "linked resource path"));
        }
    }
    let mut options = OpenOptions::new();
    options.read(true);
    if !directory && create {
        options.write(true).create(true);
    }
    open_flags(&mut options, directory);
    let file = options
        .open(path)
        .map_err(|_| fail(INVALID, "cannot safely open resource path"))?;
    check_handle(&file, directory)?;
    Ok(file)
}

/// Holding every ancestor prevents Windows directory substitution during a lease.
struct Paths {
    directory: PathBuf,
    journal_queue: Arc<FairMutex<()>>,
    _ancestors: Vec<File>,
}

// A polling file lock alone lets a fast reader repeatedly pass other local
// waiters. Queue only the short journal operations, never the tools themselves.
fn journal_queue(directory: &Path) -> Arc<FairMutex<()>> {
    static QUEUES: LazyLock<Mutex<HashMap<PathBuf, Weak<FairMutex<()>>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let mut queues = QUEUES.lock();
    if let Some(queue) = queues.get(directory).and_then(Weak::upgrade) {
        return queue;
    }
    queues.retain(|_, queue| queue.strong_count() > 0);
    let queue = Arc::new(FairMutex::new(()));
    queues.insert(directory.to_owned(), Arc::downgrade(&queue));
    queue
}
fn paths(root: &Path, create: bool) -> Result<Option<Paths>, String> {
    if !root.is_absolute()
        || root.file_name().and_then(|s| s.to_str()) != Some("dsh-runtime-v2")
        || root
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err(fail(INVALID, "expected native AppData runtime root"));
    }
    #[cfg(windows)]
    if !matches!(root.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)|std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(fail(INVALID, "resource journal must be on a local disk"));
    }
    let mut ancestors = Vec::new();
    let mut path = PathBuf::new();
    for component in root.components() {
        path.push(component.as_os_str());
        if !path.has_root() {
            continue;
        }
        match fs::symlink_metadata(&path) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !create => return Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => match fs::create_dir(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(fail(INVALID, "cannot create runtime directory")),
            },
            Err(_) => return Err(fail(INVALID, "cannot inspect runtime directory")),
        }
        ancestors.push(checked_open(&path, true, false)?);
    }
    path.push("native-tool-resources");
    if !path.exists() {
        if !create {
            return Ok(None);
        }
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(fail(INVALID, "cannot create resource directory")),
        }
    }
    ancestors.push(checked_open(&path, true, false)?);
    Ok(Some(Paths {
        journal_queue: journal_queue(&path),
        directory: path,
        _ancestors: ancestors,
    }))
}

struct OsLock {
    _file: File,
}
#[cfg(windows)]
fn try_lock(file: &File, mode: ResourceMode) -> Result<bool, String> {
    use std::os::windows::io::AsRawHandle;
    use winapi::um::fileapi::LockFileEx;
    let mut overlapped = unsafe { std::mem::zeroed() };
    let flags = 1 | if mode == ResourceMode::Exclusive {
        2
    } else {
        0
    };
    if unsafe { LockFileEx(file.as_raw_handle() as _, flags, 0, 1, 0, &mut overlapped) } != 0 {
        return Ok(true);
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(33) | Some(158) => Ok(false),
        _ => Err(fail(INVALID, "OS resource lock failed")),
    }
}
#[cfg(unix)]
fn try_lock(file: &File, mode: ResourceMode) -> Result<bool, String> {
    use std::os::fd::AsRawFd;
    unsafe extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }
    let result = unsafe {
        flock(
            file.as_raw_fd(),
            if mode == ResourceMode::Exclusive {
                2 | 4
            } else {
                1 | 4
            },
        )
    };
    if result == 0 {
        return Ok(true);
    }
    let error = std::io::Error::last_os_error();
    if error.kind() == std::io::ErrorKind::WouldBlock {
        Ok(false)
    } else {
        Err(fail(INVALID, "OS resource lock failed"))
    }
}
fn named_lock(
    paths: &Paths,
    name: &str,
    mode: ResourceMode,
    wait: Duration,
    cancel: &AtomicBool,
) -> Result<OsLock, String> {
    if wait > MAX_WAIT {
        return Err(fail(INVALID, "resource wait exceeds limit"));
    }
    let file = checked_open(&paths.directory.join(name), false, true)?;
    let started = Instant::now();
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(fail("RESOURCE_LOCK_CANCELLED", "tool was not dispatched"));
        }
        if try_lock(&file, mode)? {
            return Ok(OsLock { _file: file });
        }
        if started.elapsed() >= wait {
            let detail = if name == "journal.lock" {
                "timed out waiting for the resource journal"
            } else {
                "tool was not dispatched"
            };
            return Err(fail("RESOURCE_LOCK_TIMEOUT", detail));
        }
        thread::sleep(POLL.min(wait.saturating_sub(started.elapsed())));
    }
}
fn lock(
    paths: &Paths,
    mode: ResourceMode,
    wait: Duration,
    cancel: &AtomicBool,
) -> Result<OsLock, String> {
    named_lock(paths, "barrier.lock", mode, wait, cancel)
}
struct JournalLock<'a> {
    // Release the cross-process lock before handing off to the next waiter.
    _file: OsLock,
    _turn: FairMutexGuard<'a, ()>,
}
fn journal_lock(paths: &Paths) -> Result<JournalLock<'_>, String> {
    // Always acquire barrier before journal; inspection needs journal only and
    // never upgrades it to barrier. Concurrent shared holders cannot race a
    // short marker read against another holder's completion/unlink.
    let budget = Duration::from_secs(3);
    let start = Instant::now();
    let turn = paths.journal_queue.try_lock_for(budget).ok_or_else(|| {
        fail(
            "RESOURCE_LOCK_TIMEOUT",
            "timed out waiting for the resource journal",
        )
    })?;
    let file = named_lock(
        paths,
        "journal.lock",
        ResourceMode::Exclusive,
        budget.saturating_sub(start.elapsed()),
        &AtomicBool::new(false),
    )?;
    Ok(JournalLock {
        _file: file,
        _turn: turn,
    })
}

fn records(paths: &Paths) -> Result<Vec<QuarantineRecord>, String> {
    let mut result = Vec::new();
    let mut count = 0usize;
    for entry in fs::read_dir(&paths.directory)
        .map_err(|_| fail(INVALID, "cannot inspect resource intents"))?
    {
        count += 1;
        if count > MAX_RECORDS + 32 {
            return Err(fail(INVALID, "resource recovery scan budget exceeded"));
        }
        let entry = entry.map_err(|_| fail(INVALID, "cannot read resource intent"))?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| fail(INVALID, "invalid resource filename"))?;
        if name == "barrier.lock" || name == "journal.lock" {
            check_handle(&checked_open(&entry.path(), false, false)?, false)?;
            continue;
        }
        if name.starts_with(".intent-")
            && name.ends_with(".tmp")
            && name.len() == 44
            && name[8..40].bytes().all(|b| b.is_ascii_hexdigit())
        {
            check_handle(&checked_open(&entry.path(), false, false)?, false)?;
            continue;
        }
        if name.len() != 69
            || !name.ends_with(".json")
            || !name[..64]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(fail(INVALID, "unrecognized resource journal member"));
        }
        let mut file = checked_open(&entry.path(), false, false)?;
        if file
            .metadata()
            .map_err(|_| fail(INVALID, "intent metadata"))?
            .len()
            > MAX_RECORD_BYTES
        {
            return Err(fail(INVALID, "oversized resource intent"));
        }
        let mut raw = Vec::new();
        Read::by_ref(&mut file)
            .take(MAX_RECORD_BYTES + 1)
            .read_to_end(&mut raw)
            .map_err(|_| fail(INVALID, "cannot read resource intent"))?;
        if raw.len() as u64 > MAX_RECORD_BYTES {
            return Err(fail(INVALID, "oversized resource intent"));
        }
        let record: QuarantineRecord =
            serde_json::from_slice(&raw).map_err(|_| fail(INVALID, "corrupt resource intent"))?;
        record.validate()?;
        if name != format!("{}.json", record.owner.key()?) {
            return Err(fail(INVALID, "resource intent owner mismatch"));
        }
        result.push(record);
        if result.len() > MAX_RECORDS {
            return Err(fail(INVALID, "resource intent capacity exceeded"));
        }
    }
    Ok(result)
}
fn sync_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        File::open(path)
            .and_then(|file| file.sync_all())
            .map_err(|_| fail(INVALID, "directory sync failed"))?;
    }
    #[cfg(windows)]
    {
        let _ = path;
    }
    Ok(())
}
fn publish(source: &Path, destination: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use winapi::um::winbase::MoveFileExW;
        let parent = fs::canonicalize(
            destination
                .parent()
                .ok_or_else(|| fail(INVALID, "invalid intent destination"))?,
        )
        .map_err(|_| fail(INVALID, "cannot canonicalize resource directory"))?;
        let src = parent
            .join(
                source
                    .file_name()
                    .ok_or_else(|| fail(INVALID, "invalid intent source"))?,
            )
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let dst = parent
            .join(
                destination
                    .file_name()
                    .ok_or_else(|| fail(INVALID, "invalid intent destination"))?,
            )
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 8) } == 0 {
            return Err(fail(INVALID, "intent publication refused; no dispatch"));
        }
    }
    #[cfg(unix)]
    {
        fs::hard_link(source, destination)
            .map_err(|_| fail(INVALID, "intent publication refused; no dispatch"))?;
        fs::remove_file(source).map_err(|_| fail(INVALID, "intent temporary unlink failed"))?;
        sync_directory(
            destination
                .parent()
                .ok_or_else(|| fail(INVALID, "invalid intent destination"))?,
        )?;
    }
    Ok(())
}
fn write_intent(paths: &Paths, record: &QuarantineRecord) -> Result<(), String> {
    record.validate()?;
    let raw =
        serde_json::to_vec(record).map_err(|_| fail(INVALID, "cannot encode resource intent"))?;
    if raw.len() as u64 > MAX_RECORD_BYTES {
        return Err(fail(INVALID, "resource identity too large"));
    }
    let pending = paths
        .directory
        .join(format!(".intent-{:032x}.tmp", rand::random::<u128>()));
    let destination = paths
        .directory
        .join(format!("{}.json", record.owner.key()?));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    open_flags(&mut options, false);
    let journal = journal_lock(paths)?;
    let mut file = options
        .open(&pending)
        .map_err(|_| fail(INVALID, "cannot stage resource intent"))?;
    check_handle(&file, false)?;
    // Directory changes stay serialized. The private staging file is ignored
    // by recovery and kept open, so other readers can progress during fsync.
    drop(journal);
    let persisted = file.write_all(&raw).and_then(|_| file.sync_all());
    let _journal = journal_lock(paths)?;
    drop(file);
    if persisted.is_err() {
        let _ = fs::remove_file(&pending);
        return Err(fail(INVALID, "cannot persist resource intent"));
    }
    if let Err(error) = publish(&pending, &destination) {
        let _ = fs::remove_file(&pending);
        return Err(error);
    }
    Ok(())
}
fn remove_intent(paths: &Paths, record: &QuarantineRecord) -> Result<(), String> {
    // Revalidate the exact scoped, ordinary, single-linked record before unlinking.
    let path = paths
        .directory
        .join(format!("{}.json", record.owner.key()?));
    let mut file = checked_open(&path, false, false)?;
    let mut raw = Vec::new();
    Read::by_ref(&mut file)
        .take(MAX_RECORD_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| fail(INVALID, "cannot verify intent completion"))?;
    let observed: QuarantineRecord =
        serde_json::from_slice(&raw).map_err(|_| fail(INVALID, "corrupt completion intent"))?;
    if &observed != record {
        return Err(fail(INVALID, "completion does not match dispatch intent"));
    }
    drop(file);
    check_handle(&checked_open(&path, false, false)?, false)?;
    fs::remove_file(&path).map_err(|_| fail(INVALID, "cannot retire resource intent"))?;
    sync_directory(&paths.directory)
}

pub(super) struct ResourceGuard {
    paths: Paths,
    _lock: OsLock,
    record: QuarantineRecord,
    dispatched: bool,
}
impl std::fmt::Debug for ResourceGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResourceGuard")
            .field("mode", &self.record.mode)
            .field("dispatched", &self.dispatched)
            .finish_non_exhaustive()
    }
}
impl ResourceGuard {
    pub(super) fn owner(&self) -> &ResourceOwner {
        &self.record.owner
    }
    pub(super) fn mode(&self) -> ResourceMode {
        self.record.mode
    }
    /// Must finish successfully BEFORE forwarding a call to a renderer/adapter.
    pub(super) fn mark_dispatched(&mut self) -> Result<(), String> {
        if self.dispatched {
            return Err(fail(INVALID, "dispatch intent already issued"));
        }
        write_intent(&self.paths, &self.record)?;
        self.dispatched = true;
        Ok(())
    }
    /// Only a genuine final completion or verified no-dispatch result may settle.
    /// A timeout/cancel/closed renderer is not a completion. Drop instead, leaving
    /// its durable intent to block unsafe retries even after process termination.
    pub(super) fn settle(self) -> Result<(), String> {
        let _journal = journal_lock(&self.paths)?;
        if self.dispatched {
            remove_intent(&self.paths, &self.record)?;
        }
        Ok(())
    }
}
fn acquire_blocking(
    root: &Path,
    owner: ResourceOwner,
    name: String,
    args: String,
    wait: Duration,
    cancel: &AtomicBool,
    independent_turn: bool,
) -> Result<ResourceGuard, String> {
    owner.validate()?;
    if !identity(&name) {
        return Err(fail(INVALID, "invalid tool identity"));
    }
    let paths = paths(root, true)?.ok_or_else(|| fail(INVALID, "resource directory missing"))?;
    let mode = policy(&name);
    let lock = lock(&paths, mode, wait, cancel)?;
    let journal = journal_lock(&paths)?;
    let existing = records(&paths)?;
    drop(journal);
    if existing.len() >= MAX_RECORDS {
        return Err(fail(INVALID, "resource intent capacity reached"));
    }
    // This is separate from parallel scheduling. Only native read operations
    // may inspect an unresolved mutation, under the normal OS lock and ACLs.
    let inspection = mode == ResourceMode::Shared || match name.as_str() {
        "search_tools" | "read" | "read_media" | "read_image" | "view_image" | "job_output"
        | "web_search" | "web_fetch" | "skill" | "finish_task" => true,
        "local_project" | "local_computer" | "desktop_control" => {
            let input = serde_json::from_str::<Value>(&args).unwrap_or_default();
            matches!(input["operation"].as_str(), Some("list" | "inspect" | "read" | "read_text"
                | "volumes" | "get_capabilities" | "list_apps" | "list_windows" | "observe" | "screenshot" | "list_actions"))
        }
        _ => false,
    };
    if existing.iter().any(|row| {
        // The OS lock is held above, so an incompatible live guard cannot
        // overlap. A stale intent is still evidence, never a command to replay.
        // A fresh user turn may issue its own calls, without clearing the
        // old receipt or authorizing automation / another account to do so.
        if independent_turn && row.owner.account_id == owner.account_id
            && row.owner.run_id != owner.run_id
        {
            return false;
        }
        if inspection && row.owner.account_id == owner.account_id
            && row.owner.conversation_id == owner.conversation_id && row.owner.run_id == owner.run_id
            && row.owner.call_id != owner.call_id
        {
            return false;
        }
        row.owner == owner || mode == ResourceMode::Exclusive || row.mode == ResourceMode::Exclusive
    }) {
        return Err(fail(
            QUARANTINED,
            "an earlier issued tool needs verified completion; no tool was dispatched",
        ));
    }
    if cancel.load(Ordering::Acquire) {
        return Err(fail("RESOURCE_LOCK_CANCELLED", "tool was not dispatched"));
    }
    let dispatched_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| fail(INVALID, "invalid system clock"))?
        .as_millis()
        .try_into()
        .map_err(|_| fail(INVALID, "invalid system clock"))?;
    Ok(ResourceGuard {
        paths,
        _lock: lock,
        record: QuarantineRecord {
            version: 1,
            owner,
            tool_name: name,
            mode,
            arguments_sha256: hash(args.as_bytes()),
            dispatched_at,
        },
        dispatched: false,
    })
}

/// Nonblocking to the native actor. Cancel the shared flag when its turn ends;
/// dropping this future cannot authorize a dispatch in the detached lock worker.
pub(super) async fn acquire(
    root: PathBuf,
    owner: ResourceOwner,
    name: String,
    args_json: String,
    wait: Duration,
    cancel: Arc<AtomicBool>,
    independent_turn: bool,
) -> Result<ResourceGuard, String> {
    tokio::task::spawn_blocking(move || {
        acquire_blocking(&root, owner, name, args_json, wait, &cancel, independent_turn)
    })
    .await
    .map_err(|_| fail(INVALID, "resource lock worker failed"))?
}

#[cfg(test)]
pub(super) fn inspect_quarantine(
    root: &Path,
    account_id: &str,
    conversation_id: &str,
) -> Result<Vec<QuarantineRecord>, String> {
    if !account(account_id) || !identity(conversation_id) {
        return Err(fail(INVALID, "invalid recovery scope"));
    }
    let Some(paths) = paths(root, false)? else {
        return Ok(Vec::new());
    };
    let _journal = journal_lock(&paths)?;
    records(&paths).map(|rows| {
        rows.into_iter()
            .filter(|row| {
                row.owner.account_id == account_id && row.owner.conversation_id == conversation_id
            })
            .collect()
    })
}

/// Pre-model preflight without PID heuristics. An exclusive barrier proves all
/// observed intents are stale. If it is busy, activeCount=1 means "at least one
/// live guard; stale records were not classified", never an exact process count.
pub(super) fn inspect_blockers(root: &Path, account_id: &str) -> Result<Value, String> {
    if !account(account_id) {
        return Err(fail(INVALID, "invalid preflight account"));
    }
    let Some(paths) = paths(root, false)? else {
        return Ok(json!({"own":[],"foreignCount":0,"activeCount":0}));
    };
    let _lock = match lock(
        &paths,
        ResourceMode::Exclusive,
        Duration::ZERO,
        &AtomicBool::new(false),
    ) {
        Ok(lock) => lock,
        Err(error) if error.starts_with("RESOURCE_LOCK_TIMEOUT:") => {
            return Ok(json!({"own":[],"foreignCount":0,"activeCount":1}))
        }
        Err(error) => return Err(error),
    };
    let _journal = journal_lock(&paths)?;
    let rows = records(&paths)?;
    let foreign = rows
        .iter()
        .filter(|row| row.owner.account_id != account_id)
        .count();
    Ok(
        json!({"own":rows.into_iter().filter(|row|row.owner.account_id==account_id).collect::<Vec<_>>(),"foreignCount":foreign,"activeCount":0}),
    )
}

/// Caller must first verify the actual external operation has ended (or obtain
/// explicit native reconciliation). Merely requesting cancellation is insufficient.
#[cfg(test)]
pub(super) fn resolve_quarantine(
    root: &Path,
    owner: &ResourceOwner,
    wait: Duration,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    owner.validate()?;
    let Some(paths) = paths(root, false)? else {
        return Ok(false);
    };
    let _lock = lock(&paths, ResourceMode::Exclusive, wait, cancel)?;
    let _journal = journal_lock(&paths)?;
    let Some(record) = records(&paths)?.into_iter().find(|row| &row.owner == owner) else {
        return Ok(false);
    };
    remove_intent(&paths, &record)?;
    Ok(true)
}

/// Reuse the same handle-checked native directory boundary for collaboration
/// journals. This grants no dispatch/lock authority and never accepts model paths.
pub(super) struct CollaborationDirectory {
    pub directory: PathBuf,
    pub session_id: String,
    pub run_id: String,
    _root: Paths,
    _domains: Vec<File>,
}
pub(super) fn collaboration_directory(runtime: &Value) -> Result<CollaborationDirectory, String> {
    collaboration_directory_mode(runtime, true)?
        .ok_or_else(|| fail(INVALID, "missing collaboration domain"))
}
pub(super) fn existing_collaboration_directory(
    runtime: &Value,
) -> Result<Option<CollaborationDirectory>, String> {
    collaboration_directory_mode(runtime, false)
}
fn collaboration_directory_mode(
    runtime: &Value,
    create: bool,
) -> Result<Option<CollaborationDirectory>, String> {
    let get = |key| {
        runtime
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| fail(INVALID, "invalid collaboration scope"))
    };
    if runtime.get("version").and_then(Value::as_u64) != Some(2) {
        return Err(fail(INVALID, "invalid collaboration version"));
    }
    let root = PathBuf::from(get("root")?);
    let account_id = get("accountId")?;
    let conversation_id = get("conversationId")?;
    let run_id = get("runId")?;
    if !account(account_id) || !identity(conversation_id) || !identity(run_id) {
        return Err(fail(INVALID, "invalid collaboration owner"));
    }
    let Some(root_guard) = paths(&root, create)? else {
        return Ok(None);
    };
    let session_id = hash(
        &serde_json::to_vec(&["drawer-runtime-v2", account_id, conversation_id])
            .map_err(|_| fail(INVALID, "scope encoding"))?,
    );
    let mut directory = root;
    let mut domains = Vec::new();
    for name in [hash(account_id.as_bytes()), session_id.clone()] {
        directory.push(name);
        if !create {
            match fs::symlink_metadata(&directory) {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(_) => return Err(fail(INVALID, "cannot inspect collaboration domain")),
            }
        } else {
            match fs::create_dir(&directory) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(fail(INVALID, "cannot create collaboration domain")),
            }
        }
        domains.push(checked_open(&directory, true, false)?);
    }
    Ok(Some(CollaborationDirectory {
        directory,
        session_id,
        run_id: run_id.into(),
        _root: root_guard,
        _domains: domains,
    }))
}
pub(super) fn collaboration_file(path: &Path, create: bool) -> Result<File, String> {
    checked_open(path, false, create)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command, Stdio};
    fn fixture() -> (tempfile::TempDir, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("dsh-runtime-v2");
        (temp, root)
    }
    fn owner(id: &str) -> ResourceOwner {
        ResourceOwner {
            account_id: "a".repeat(64),
            conversation_id: "conversation".into(),
            run_id: "run".into(),
            call_id: id.into(),
        }
    }
    fn acquire_now(root: &Path, id: &str, name: &str) -> Result<ResourceGuard, String> {
        acquire_blocking(
            root,
            owner(id),
            name.into(),
            "{}".into(),
            Duration::ZERO,
            &AtomicBool::new(false),
            false,
        )
    }
    fn resolved(root: &Path, id: &str) -> bool {
        resolve_quarantine(root, &owner(id), Duration::ZERO, &AtomicBool::new(false)).unwrap()
    }

    #[test]
    fn independent_turn_preserves_unknown_receipts_and_respects_active_locks() {
        let (_temp, root) = fixture();
        let mut first = acquire_now(&root, "first", "local_project").unwrap();
        first.mark_dispatched().unwrap();
        let new_call = |run: &str, account_id: String| {
            let mut next = owner("new-op");
            next.run_id = run.to_owned();
            next.account_id = account_id;
            acquire_blocking(&root, next, "local_project".into(), "{}".into(),
                Duration::ZERO, &AtomicBool::new(false), true)
        };
        assert!(new_call("fresh", "a".repeat(64)).unwrap_err().contains("TIMEOUT"));
        drop(first);
        assert!(new_call("run", "a".repeat(64)).unwrap_err().contains(QUARANTINED));
        assert!(new_call("other", "b".repeat(64)).unwrap_err().contains(QUARANTINED));
        let mut retry = new_call("fresh", "a".repeat(64)).unwrap();
        retry.mark_dispatched().unwrap();
        retry.settle().unwrap();
        let rows = inspect_quarantine(&root, &"a".repeat(64), "conversation").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].owner, owner("first"));
        assert!(acquire_now(&root, "automatic", "local_project").unwrap_err().contains(QUARANTINED));
    }

    #[test]
    fn policies_are_compiled_names_and_cannot_be_widened_by_arguments() {
        let p = policy_declarations();
        assert_eq!(p["version"], 1);
        assert_eq!(p["maxParallel"], 4);
        assert_eq!(p["tools"].as_array().unwrap().len(), 4);
        for name in [
            "canvas_get_context",
            "app_get_context",
            "app_get_ui_snapshot",
            "canvas_list_installable_skills",
        ] {
            assert_eq!(policy(name), ResourceMode::Shared);
        }
        for name in [
            "desktop_control",
            "local_project",
            "rhino_get_context",
            "rhino_native_run_python",
            "canvas_add_text",
            "web_search",
            "subagent",
            "ask_user",
            "finish_task",
            "unknown",
        ] {
            assert_eq!(policy(name), ResourceMode::Exclusive);
        }
        let (_temp, root) = fixture();
        let guard = acquire_blocking(
            &root,
            owner("metadata"),
            "unknown".into(),
            r#"{"readOnly":true,"concurrencySafe":true,"resources":[]}"#.into(),
            Duration::ZERO,
            &AtomicBool::new(false),
            false,
        )
        .unwrap();
        assert_eq!(guard.mode(), ResourceMode::Exclusive);
        assert_eq!(guard.owner(), &owner("metadata"));
    }
    #[test]
    fn shared_readers_overlap_and_all_writers_use_the_same_barrier() {
        let (_temp, root) = fixture();
        let a = acquire_now(&root, "a", "canvas_get_context").unwrap();
        let b = acquire_now(&root, "b", "app_get_context").unwrap();
        assert!(acquire_now(&root, "c", "rhino_native_run_python")
            .unwrap_err()
            .contains("TIMEOUT"));
        drop(a);
        drop(b);
        let writer = acquire_now(&root, "d", "canvas_add_text").unwrap();
        for tool in [
            "desktop_control",
            "rhino_native_run_python",
            "local_project",
            "canvas_get_context",
        ] {
            assert!(acquire_now(&root, "e", tool)
                .unwrap_err()
                .contains("TIMEOUT"));
        }
        drop(writer);
        acquire_now(&root, "f", "local_project")
            .unwrap()
            .settle()
            .unwrap();
    }
    #[test]
    fn cancellation_and_unissued_drop_never_create_a_quarantine() {
        let (_temp, root) = fixture();
        assert!(acquire_blocking(
            &root,
            owner("cancel"),
            "unknown".into(),
            "{}".into(),
            Duration::ZERO,
            &AtomicBool::new(true),
            false,
        )
        .unwrap_err()
        .contains("CANCELLED"));
        drop(acquire_now(&root, "not-issued", "unknown").unwrap());
        assert!(inspect_quarantine(&root, &"a".repeat(64), "conversation")
            .unwrap()
            .is_empty());
        acquire_now(&root, "next", "unknown")
            .unwrap()
            .settle()
            .unwrap();
    }
    #[test]
    fn actual_completion_retires_intent_and_unknown_drop_stays_blocked() {
        let (_temp, root) = fixture();
        let mut guard = acquire_now(&root, "first", "rhino_native_run_python").unwrap();
        guard.mark_dispatched().unwrap();
        assert!(guard.mark_dispatched().is_err());
        let rows = inspect_quarantine(&root, &"a".repeat(64), "conversation").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].tool_name, "rhino_native_run_python");
        guard.settle().unwrap();
        assert!(inspect_quarantine(&root, &"a".repeat(64), "conversation")
            .unwrap()
            .is_empty());
        let mut unknown = acquire_now(&root, "unknown", "desktop_control").unwrap();
        unknown.mark_dispatched().unwrap();
        drop(unknown);
        acquire_now(&root, "inspect", "canvas_get_context").unwrap().settle().unwrap();
        assert_eq!(inspect_quarantine(&root, &"a".repeat(64), "conversation").unwrap().len(), 1);
        for tool in [
            "desktop_control",
            "run_command",
            "write",
            "canvas_add_text",
            "rhino_native_run_python",
        ] {
            assert!(acquire_now(&root, "next", tool)
                .unwrap_err()
                .contains(QUARANTINED));
        }
        assert!(resolved(&root, "unknown"));
        assert!(!resolved(&root, "unknown"));
        acquire_now(&root, "after-confirmation", "canvas_add_text")
            .unwrap()
            .settle()
            .unwrap();
    }

    #[test]
    fn preflight_distinguishes_live_calls_from_proven_stale_intents() {
        let (_temp, root) = fixture();
        let mut guard = acquire_now(&root, "live", "unknown").unwrap();
        guard.mark_dispatched().unwrap();
        let active = inspect_blockers(&root, &"a".repeat(64)).unwrap();
        assert_eq!(active["activeCount"], 1);
        assert!(active["own"].as_array().unwrap().is_empty());
        drop(guard);
        let stale = inspect_blockers(&root, &"a".repeat(64)).unwrap();
        assert_eq!(stale["activeCount"], 0);
        assert_eq!(stale["own"].as_array().unwrap().len(), 1);
        let foreign = inspect_blockers(&root, &"b".repeat(64)).unwrap();
        assert_eq!(foreign["foreignCount"], 1);
        assert!(foreign["own"].as_array().unwrap().is_empty());
        assert!(resolved(&root, "live"));
        assert!(inspect_blockers(&root, &"a".repeat(64)).unwrap()["own"]
            .as_array()
            .unwrap()
            .is_empty());
    }
    #[test]
    fn unfinished_shared_read_allows_other_reads_but_blocks_mutations() {
        let (_temp, root) = fixture();
        let mut reader = acquire_now(&root, "read", "canvas_get_context").unwrap();
        reader.mark_dispatched().unwrap();
        drop(reader);
        let next = acquire_now(&root, "read-2", "app_get_context").unwrap();
        assert!(acquire_now(&root, "write", "canvas_add_text")
            .unwrap_err()
            .contains("TIMEOUT"));
        assert!(resolve_quarantine(
            &root,
            &owner("read"),
            Duration::ZERO,
            &AtomicBool::new(false)
        )
        .unwrap_err()
        .contains("TIMEOUT"));
        drop(next);
        assert!(acquire_now(&root, "write", "canvas_add_text")
            .unwrap_err()
            .contains(QUARANTINED));
        assert!(resolved(&root, "read"));
    }
    #[test]
    fn same_physical_resources_conflict_across_accounts_and_path_aliases() {
        let (_temp, root) = fixture();
        let mut first = acquire_now(&root, "a", "local_project").unwrap();
        first.mark_dispatched().unwrap();
        drop(first);
        let mut other = owner("a");
        other.account_id = "b".repeat(64);
        assert!(acquire_blocking(
            &root,
            other.clone(),
            "local_project".into(),
            r#"{"operation":"write","path":"C:/ALIAS/../same-file"}"#.into(),
            Duration::ZERO,
            &AtomicBool::new(false),
            false,
        )
        .unwrap_err()
        .contains(QUARANTINED));
        assert!(
            inspect_quarantine(&root, &other.account_id, &other.conversation_id)
                .unwrap()
                .is_empty()
        );
        assert!(
            !resolve_quarantine(&root, &other, Duration::ZERO, &AtomicBool::new(false)).unwrap()
        );
        assert!(acquire_now(&root, "still-blocked", "unknown")
            .unwrap_err()
            .contains(QUARANTINED));
        assert!(resolved(&root, "a"));
    }
    #[test]
    fn journal_queues_are_per_directory_and_keep_the_os_lock() {
        let (_temp, root) = fixture();
        let (_other_temp, other_root) = fixture();
        let first = paths(&root, true).unwrap().unwrap();
        let second = paths(&root, true).unwrap().unwrap();
        let other = paths(&other_root, true).unwrap().unwrap();
        let held = journal_lock(&first).unwrap();
        assert!(second.journal_queue.try_lock().is_none());
        let _independent = journal_lock(&other).unwrap();
        let direct = || {
            named_lock(
                &second,
                "journal.lock",
                ResourceMode::Exclusive,
                Duration::ZERO,
                &AtomicBool::new(false),
            )
        };
        assert!(matches!(direct(), Err(e) if e.starts_with("RESOURCE_LOCK_TIMEOUT:")));
        drop(held);
        assert!(direct().is_ok());
        assert!(journal_lock(&second).is_ok());
    }
    #[test]
    fn shared_intents_are_serialized_without_lost_receipts() {
        let (_temp, root) = fixture();
        let workers = (0..12)
            .map(|n| {
                let root = root.clone();
                thread::spawn(move || {
                    for repeat in 0..4 {
                        let mut guard = acquire_blocking(
                            &root,
                            owner(&format!("reader-{n}-{repeat}")),
                            "canvas_get_context".into(),
                            "{}".into(),
                            // This checks 48 fsync-backed receipts under load,
                            // not the speed of the filesystem or virus scanner.
                            Duration::from_secs(20),
                            &AtomicBool::new(false),
                            false,
                        )
                        .unwrap();
                        guard.mark_dispatched().unwrap();
                        thread::yield_now();
                        guard.settle().unwrap();
                    }
                })
            })
            .collect::<Vec<_>>();
        for worker in workers {
            worker.join().unwrap();
        }
        assert!(inspect_quarantine(&root, &"a".repeat(64), "conversation")
            .unwrap()
            .is_empty());
        acquire_now(&root, "writer-after-readers", "canvas_add_text")
            .unwrap()
            .settle()
            .unwrap();
    }
    #[test]
    fn corruption_scope_conflicts_and_hardlinks_fail_closed() {
        let (temp, root) = fixture();
        let mut guard = acquire_now(&root, "intent", "unknown").unwrap();
        guard.mark_dispatched().unwrap();
        drop(guard);
        let path = root
            .join("native-tool-resources")
            .join(format!("{}.json", owner("intent").key().unwrap()));
        let original = fs::read(&path).unwrap();
        fs::write(&path, b"{").unwrap();
        assert!(acquire_now(&root, "later", "unknown")
            .unwrap_err()
            .contains(INVALID));
        assert!(resolve_quarantine(
            &root,
            &owner("intent"),
            Duration::ZERO,
            &AtomicBool::new(false)
        )
        .is_err());
        fs::write(&path, &original).unwrap();
        let mut mismatched: QuarantineRecord = serde_json::from_slice(&original).unwrap();
        mismatched.owner.call_id = "other".into();
        fs::write(&path, serde_json::to_vec(&mismatched).unwrap()).unwrap();
        assert!(inspect_quarantine(&root, &"a".repeat(64), "conversation").is_err());
        fs::write(&path, &original).unwrap();
        let link = temp.path().join("hardlink.json");
        fs::hard_link(&path, &link).unwrap();
        assert!(inspect_quarantine(&root, &"a".repeat(64), "conversation").is_err());
        fs::remove_file(link).unwrap();
        assert!(resolved(&root, "intent"));
        let barrier = root.join("native-tool-resources/barrier.lock");
        fs::hard_link(&barrier, temp.path().join("hardlink.lock")).unwrap();
        assert!(acquire_now(&root, "hardlinked-lock", "unknown")
            .unwrap_err()
            .contains(INVALID));
    }
    #[test]
    fn filenames_and_intent_sizes_are_bounded() {
        let (_temp, root) = fixture();
        drop(acquire_now(&root, "init", "unknown").unwrap());
        let journal = root.join("native-tool-resources");
        let extra = journal.join("unexpected.txt");
        fs::write(&extra, b"x").unwrap();
        assert!(acquire_now(&root, "unknown-member", "unknown").is_err());
        fs::remove_file(&extra).unwrap();
        let path = journal.join(format!("{}.json", owner("big").key().unwrap()));
        fs::write(&path, vec![b' '; MAX_RECORD_BYTES as usize + 1]).unwrap();
        assert!(acquire_now(&root, "big", "unknown").is_err());
        fs::remove_file(&path).unwrap();
        fs::write(
            journal.join(format!(".intent-{:032x}.tmp", 1)),
            b"unpublished partial record",
        )
        .unwrap();
        acquire_now(&root, "unpublished-not-issued", "unknown")
            .unwrap()
            .settle()
            .unwrap();
        assert!(acquire_now(Path::new("relative/dsh-runtime-v2"), "relative", "unknown").is_err());
    }
    #[cfg(windows)]
    #[test]
    fn windows_case_aliases_cannot_bypass_a_lock_and_junctions_are_rejected() {
        let (temp, root) = fixture();
        let guard = acquire_now(&root, "writer", "unknown").unwrap();
        let alias = PathBuf::from(root.parent().unwrap().to_str().unwrap().to_uppercase())
            .join("dsh-runtime-v2");
        assert!(acquire_now(&alias, "case-alias", "unknown")
            .unwrap_err()
            .contains("TIMEOUT"));
        drop(guard);
        let outside = temp.path().join("elsewhere");
        fs::create_dir(&outside).unwrap();
        let junction = temp.path().join("redirect");
        let status = Command::new("cmd.exe")
            .args(["/c", "mklink", "/J"])
            .arg(&junction)
            .arg(&outside)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
        assert!(
            acquire_now(&junction.join("dsh-runtime-v2"), "junction", "unknown")
                .unwrap_err()
                .contains(INVALID)
        );
        assert!(!outside.join("dsh-runtime-v2").exists());
    }
    struct Peer(Child);
    impl Drop for Peer {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    fn peer(root: &Path, dispatched: bool, shared: bool) -> Peer {
        // libtest omits the crate name; derive the rest so this also runs when
        // the module is integrated under Tauri's agent/desktop_harness tree.
        let module = module_path!()
            .split_once("::")
            .map(|(_, module)| module)
            .unwrap();
        let child_test = format!("{module}::cross_process_holder");
        let mut child = Peer(
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", child_test.as_str(), "--nocapture"])
                .env("DSH_RESOURCE_TEST_ROOT", root)
                .env(
                    "DSH_RESOURCE_TEST_DISPATCHED",
                    if dispatched { "yes" } else { "no" },
                )
                .env(
                    "DSH_RESOURCE_TEST_SHARED",
                    if shared { "yes" } else { "no" },
                )
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let ready = root.parent().unwrap().join("child-ready");
        let started = Instant::now();
        while !ready.exists() {
            if let Some(status) = child.0.try_wait().unwrap() {
                panic!("child exited before lock: {status}");
            }
            assert!(started.elapsed() < Duration::from_secs(10));
            thread::sleep(POLL);
        }
        child
    }
    #[test]
    fn cross_process_holder() {
        let Some(root) = std::env::var_os("DSH_RESOURCE_TEST_ROOT") else {
            return;
        };
        let root = PathBuf::from(root);
        let name = if std::env::var("DSH_RESOURCE_TEST_SHARED").unwrap() == "yes" {
            "canvas_get_context"
        } else {
            "rhino_native_run_python"
        };
        let mut guard = acquire_now(&root, "child", name).unwrap();
        if std::env::var("DSH_RESOURCE_TEST_DISPATCHED").unwrap() == "yes" {
            guard.mark_dispatched().unwrap();
        }
        fs::write(root.parent().unwrap().join("child-ready"), b"ready").unwrap();
        thread::sleep(Duration::from_secs(55));
        drop(guard);
    }
    #[test]
    fn real_process_crash_releases_os_lock_but_not_dispatched_quarantine() {
        let (_temp, root) = fixture();
        let mut child = peer(&root, true, false);
        assert!(acquire_now(&root, "parent", "unknown")
            .unwrap_err()
            .contains("TIMEOUT"));
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        assert!(acquire_now(&root, "after-crash", "unknown")
            .unwrap_err()
            .contains(QUARANTINED));
        assert!(resolved(&root, "child"));
        acquire_now(&root, "after-native-reconciliation", "unknown")
            .unwrap()
            .settle()
            .unwrap();
    }
    #[test]
    fn real_process_shared_readers_overlap_and_unissued_crash_does_not_quarantine() {
        let (_temp, root) = fixture();
        let mut child = peer(&root, false, true);
        let reader = acquire_now(&root, "parent-read", "canvas_get_context").unwrap();
        assert!(acquire_now(&root, "parent-write", "canvas_add_text")
            .unwrap_err()
            .contains("TIMEOUT"));
        drop(reader);
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        acquire_now(&root, "after-crash", "canvas_add_text")
            .unwrap()
            .settle()
            .unwrap();
    }
    #[test]
    fn async_acquisition_does_not_block_the_actor_and_observes_cancellation() {
        let (_temp, root) = fixture();
        let writer = acquire_now(&root, "writer", "unknown").unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let waiting = acquire(
                root,
                owner("waiting"),
                "unknown".into(),
                "{}".into(),
                Duration::from_secs(5),
                cancel,
                false,
            );
            let cancel_after = async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                flag.store(true, Ordering::Release);
            };
            use std::future::Future;
            let mut waiting = Box::pin(waiting);
            let mut cancel_after = Box::pin(cancel_after);
            let mut cancelled = false;
            let result = std::future::poll_fn(|cx| {
                if !cancelled && cancel_after.as_mut().poll(cx).is_ready() {
                    cancelled = true;
                }
                waiting.as_mut().poll(cx)
            })
            .await;
            assert!(result.unwrap_err().contains("CANCELLED"));
        });
        drop(writer);
    }
}
