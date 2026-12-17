//! Native acceptance journal. Only SQLite's committed `applied` receipt may
//! retire an entry; neither a pipe write nor a model/tool retry is a receipt.
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const CONTENT_LIMIT: usize = 4 * 1024 * 1024;
const PENDING_LIMIT: usize = 8 * 1024 * 1024;
const PENDING_COUNT: usize = 12;
const FILE_LIMIT: usize = 4096;
const SCAN_LIMIT: u64 = 64 * 1024 * 1024;
const RECORD_LIMIT: u64 = CONTENT_LIMIT as u64 + 8192;
const LOCK_TIMEOUT: Duration = Duration::from_secs(3);
const INVALID: &str = "无法确认原生补充消息日志；未接受或重放消息";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReceivedSteering {
    pub v: u8,
    pub session_id: String,
    pub run_id: String,
    pub message_id: String,
    pub content: Value,
    pub received_at: u64,
}

fn fail(detail: &str) -> String {
    format!("{INVALID}：{detail}")
}

fn hash(value: &[u8]) -> String {
    hex::encode(Sha256::digest(value))
}

fn identity(value: &str) -> bool {
    !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)
}

fn content_size(content: &Value) -> Result<usize, String> {
    struct Counter(usize);
    impl Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            if bytes.len() > CONTENT_LIMIT.saturating_sub(self.0) {
                return Err(std::io::Error::other("steering content limit"));
            }
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut counter = Counter(0);
    serde_json::to_writer(&mut counter, content).map_err(|_| fail("单条内容超过 4 MiB"))?;
    Ok(counter.0)
}

struct Scope {
    root: PathBuf,
    domain: PathBuf,
    journal: PathBuf,
    session_id: String,
    run_id: String,
}

impl Scope {
    fn parse(runtime: &Value) -> Result<Self, String> {
        let object = runtime.as_object().ok_or_else(|| fail("无效运行作用域"))?;
        if object.get("version").and_then(Value::as_u64) != Some(2) {
            return Err(fail("运行版本不匹配"));
        }
        let string = |key| {
            object
                .get(key)
                .and_then(Value::as_str)
                .ok_or_else(|| fail("缺少运行作用域"))
        };
        let account = string("accountId")?;
        let conversation = string("conversationId")?;
        let run_id = string("runId")?;
        let root = PathBuf::from(string("root")?);
        if account.len() != 64
            || !account
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !identity(conversation)
            || !identity(run_id)
            || !root.is_absolute()
            || root.file_name().and_then(|s| s.to_str()) != Some("dsh-runtime-v2")
            || root
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        {
            return Err(fail("无效运行作用域"));
        }
        #[cfg(windows)]
        if !matches!(root.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
        {
            return Err(fail("日志必须位于本机磁盘"));
        }
        let encoded = serde_json::to_vec(&["drawer-runtime-v2", account, conversation])
            .map_err(|_| fail("作用域编码失败"))?;
        let session_id = hash(&encoded);
        let domain = root.join(hash(account.as_bytes())).join(&session_id);
        Ok(Self {
            root,
            journal: domain.join("native-steering"),
            domain,
            session_id,
            run_id: run_id.into(),
        })
    }
}

#[cfg(windows)]
fn configure_open(options: &mut OpenOptions, directory: bool, exclusive: bool) {
    use std::os::windows::fs::OpenOptionsExt;
    options.custom_flags(0x0020_0000 | if directory { 0x0200_0000 } else { 0 }); // OPEN_REPARSE_POINT, BACKUP_SEMANTICS
    options.share_mode(if exclusive { 0 } else { 3 }); // Deny directory/file replacement while inspected.
    if directory {
        options.access_mode(0x80);
    } // FILE_READ_ATTRIBUTES
}

#[cfg(unix)]
fn configure_open(options: &mut OpenOptions, _directory: bool, _exclusive: bool) {
    use std::os::unix::fs::OpenOptionsExt;
    #[cfg(target_os = "linux")]
    const NOFOLLOW: i32 = 0x20000;
    #[cfg(not(target_os = "linux"))]
    const NOFOLLOW: i32 = 0x100;
    options.custom_flags(NOFOLLOW).mode(0o600);
}

fn check_handle(file: &File, directory: bool) -> Result<(), String> {
    let metadata = file.metadata().map_err(|_| fail("无法检查日志路径"))?;
    if metadata.is_dir() != directory || (!directory && !metadata.is_file()) {
        return Err(fail("日志路径类型不符"));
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
            return Err(fail("拒绝重解析点或硬链接日志"));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !directory && metadata.nlink() != 1 {
            return Err(fail("拒绝硬链接日志"));
        }
    }
    Ok(())
}

fn checked_open(path: &Path, directory: bool) -> Result<File, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| fail("无法检查日志路径"))?;
    if metadata.file_type().is_symlink() {
        return Err(fail("拒绝符号链接日志"));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    configure_open(&mut options, directory, false);
    let file = options
        .open(path)
        .map_err(|_| fail("无法安全打开日志路径"))?;
    check_handle(&file, directory)?;
    Ok(file)
}

/// Check every ancestor before creating children. Held Windows handles deny
/// deletion/renaming of the checked directory chain for the whole operation.
fn directories(scope: &Scope, create: bool) -> Result<Option<Vec<File>>, String> {
    let mut guards = Vec::new();
    let mut path = PathBuf::new();
    for component in scope.root.components() {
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
                Err(_) => return Err(fail("无法创建日志目录")),
            },
            Err(_) => return Err(fail("无法检查日志目录")),
        }
        guards.push(checked_open(&path, true)?);
    }
    let relative = scope
        .journal
        .strip_prefix(&scope.root)
        .map_err(|_| fail("日志目录越界"))?;
    for component in relative.components() {
        path.push(component.as_os_str());
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(fail("无法创建日志目录")),
        }
        guards.push(checked_open(&path, true)?);
    }
    Ok(Some(guards))
}

struct DomainLock {
    _file: File,
}
impl Drop for DomainLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            unsafe {
                flock(self._file.as_raw_fd(), 8);
            }
        }
    }
}
#[cfg(unix)]
unsafe extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

fn lock(scope: &Scope) -> Result<DomainLock, String> {
    let path = scope.domain.join("native-steering.lock");
    let start = Instant::now();
    loop {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        configure_open(&mut options, false, true);
        match options.open(&path) {
            Ok(file) => {
                check_handle(&file, false)?;
                #[cfg(unix)]
                {
                    use std::os::fd::AsRawFd;
                    if unsafe { flock(file.as_raw_fd(), 2 | 4) } != 0 {
                        if start.elapsed() >= LOCK_TIMEOUT {
                            return Err(fail("会话日志锁超时"));
                        }
                        thread::sleep(Duration::from_millis(10));
                        continue;
                    }
                }
                return Ok(DomainLock { _file: file });
            }
            Err(e) => {
                #[cfg(windows)]
                let busy = matches!(e.raw_os_error(), Some(32 | 33));
                #[cfg(not(windows))]
                let busy = e.kind() == std::io::ErrorKind::WouldBlock;
                if !busy {
                    return Err(fail("无法锁定私有日志"));
                }
                if start.elapsed() >= LOCK_TIMEOUT {
                    return Err(fail("会话日志锁超时"));
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

fn record_path(scope: &Scope, id: &str) -> PathBuf {
    scope.journal.join(format!("{}.json", hash(id.as_bytes())))
}

fn received_time(now: u64, previous: u64) -> Result<u64, String> {
    Ok(now.max(
        previous
            .checked_add(1)
            .ok_or_else(|| fail("消息接收序号溢出"))?,
    ))
}

fn read_record(scope: &Scope, path: &Path) -> Result<ReceivedSteering, String> {
    let file = checked_open(path, false)?;
    if file.metadata().map_err(|_| fail("读取日志失败"))?.len() > RECORD_LIMIT {
        return Err(fail("日志记录超过大小限制"));
    }
    let mut bytes = Vec::new();
    file.take(RECORD_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| fail("读取日志失败"))?;
    if bytes.len() as u64 > RECORD_LIMIT {
        return Err(fail("日志记录超过大小限制"));
    }
    let record: ReceivedSteering =
        serde_json::from_slice(&bytes).map_err(|_| fail("日志记录损坏"))?;
    if record.v != 2
        || record.session_id != scope.session_id
        || !identity(&record.run_id)
        || !identity(&record.message_id)
        || record.received_at == 0
        || path != record_path(scope, &record.message_id)
    {
        return Err(fail("日志文件与作用域或消息标识不符"));
    }
    content_size(&record.content)?;
    Ok(record)
}

fn scan(scope: &Scope) -> Result<Vec<ReceivedSteering>, String> {
    let mut records = Vec::new();
    let mut bytes = 0u64;
    for (count, entry) in fs::read_dir(&scope.journal)
        .map_err(|_| fail("无法扫描消息日志"))?
        .enumerate()
    {
        if count >= FILE_LIMIT {
            return Err(fail("日志超过 4096 文件扫描预算，请先核对并整理历史日志"));
        }
        let entry = entry.map_err(|_| fail("无法扫描消息日志"))?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| fail("无效日志文件名"))?;
        let file = checked_open(&entry.path(), false)?;
        let size = file.metadata().map_err(|_| fail("读取日志大小失败"))?.len();
        bytes = bytes
            .checked_add(size)
            .ok_or_else(|| fail("日志大小溢出"))?;
        if size > RECORD_LIMIT || bytes > SCAN_LIMIT {
            return Err(fail("日志超过扫描字节预算"));
        }
        drop(file);
        if name.starts_with(".received-")
            && name.ends_with(".tmp")
            && name.len() == 46
            && name[10..42].bytes().all(|b| b.is_ascii_hexdigit())
        {
            continue;
        }
        if name.len() != 69
            || !name.ends_with(".json")
            || !name[..64]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(fail("发现非预期日志文件"));
        }
        records.push(read_record(scope, &entry.path())?);
    }
    Ok(records)
}

/// One SQLite snapshot, opened strictly read-only. Its app schema is never
/// initialized or migrated here; malformed/missing tables fail closed.
fn applied(scope: &Scope, records: &[ReceivedSteering]) -> Result<HashSet<String>, String> {
    if records.is_empty() {
        return Ok(HashSet::new());
    }
    let path = scope.domain.join("runtime.sqlite3");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(_) => return Err(fail("无法检查运行数据库")),
        Ok(_) => {}
    }
    let mut guards = vec![checked_open(&path, false)?];
    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = scope.domain.join(format!("runtime.sqlite3{suffix}"));
        match fs::symlink_metadata(&sidecar) {
            Ok(_) => guards.push(checked_open(&sidecar, false)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(fail("无法检查运行数据库附属文件")),
        }
    }
    let db = Connection::open_with_flags(
        fs::canonicalize(&path).map_err(|_| fail("无法定位已验证的运行数据库"))?,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| fail("无法只读打开运行数据库"))?;
    db.busy_timeout(LOCK_TIMEOUT)
        .map_err(|_| fail("无法设置数据库锁超时"))?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN DEFERRED;")
        .map_err(|_| fail("无法读取运行数据库快照"))?;
    let owners: Vec<(i64, String)> = db
        .prepare("SELECT version, session_id FROM runtime_metadata LIMIT 2")
        .map_err(|_| fail("运行数据库缺少版本或账户作用域"))?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|_| fail("运行数据库作用域读取失败或锁超时"))?
        .collect::<rusqlite::Result<_>>()
        .map_err(|_| fail("运行数据库作用域损坏"))?;
    if owners != vec![(2, scope.session_id.clone())] {
        return Err(fail("运行数据库版本或账户作用域不匹配"));
    }
    let expected: HashMap<_, _> = records
        .iter()
        .map(|record| (record.message_id.as_str(), &record.content))
        .collect();
    let sql = format!("SELECT message_id, substr(CAST(content_json AS BLOB),1,{}), length(CAST(content_json AS BLOB)), state FROM steering_events WHERE message_id IN ({}) LIMIT 8193",
        CONTENT_LIMIT + 1, vec!["?"; records.len()].join(","));
    let mut statement = db.prepare(&sql).map_err(|_| fail("运行数据库结构不匹配"))?;
    let mut rows = statement
        .query(params_from_iter(
            records.iter().map(|record| record.message_id.as_str()),
        ))
        .map_err(|_| fail("运行数据库读取失败或锁超时"))?;
    let mut matched = HashSet::new();
    let mut count = 0;
    while let Some(row) = rows
        .next()
        .map_err(|_| fail("运行数据库读取失败或锁超时"))?
    {
        count += 1;
        if count > 8192 {
            return Err(fail("数据库消息匹配超过扫描预算"));
        }
        let id: String = row.get(0).map_err(|_| fail("数据库消息记录损坏"))?;
        let data: Vec<u8> = row.get(1).map_err(|_| fail("数据库消息正文损坏"))?;
        let size: i64 = row.get(2).map_err(|_| fail("数据库消息正文损坏"))?;
        let state: String = row.get(3).map_err(|_| fail("数据库消息状态损坏"))?;
        if size < 0 || size as usize > CONTENT_LIMIT {
            return Err(fail("数据库消息正文过大"));
        }
        let content: Value =
            serde_json::from_slice(&data).map_err(|_| fail("数据库消息 JSON 损坏"))?;
        if expected.get(id.as_str()).copied() != Some(&content) {
            return Err(fail("消息标识已绑定其他正文"));
        }
        if state == "applied" {
            matched.insert(id);
        }
    }
    drop(rows);
    drop(statement);
    db.execute_batch("COMMIT")
        .map_err(|_| fail("运行数据库读取失败或锁超时"))?;
    drop(db);
    // Recheck sidecars created while SQLite opened a WAL snapshot.
    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = scope.domain.join(format!("runtime.sqlite3{suffix}"));
        if sidecar
            .try_exists()
            .map_err(|_| fail("数据库路径检查失败"))?
        {
            guards.push(checked_open(&sidecar, false)?);
        }
    }
    Ok(matched)
}

fn reconcile(
    scope: &Scope,
    records: Vec<ReceivedSteering>,
    applied: &HashSet<String>,
) -> Result<Vec<ReceivedSteering>, String> {
    let mut pending = Vec::new();
    let mut bytes = 0usize;
    for record in records {
        if applied.contains(&record.message_id) {
            let path = record_path(scope, &record.message_id);
            if read_record(scope, &path)? != record {
                return Err(fail("已应用消息日志在检查后发生变化"));
            }
            fs::remove_file(path).map_err(|_| fail("无法回收已应用消息日志"))?;
        } else {
            bytes = bytes
                .checked_add(content_size(&record.content)?)
                .ok_or_else(|| fail("消息容量溢出"))?;
            pending.push(record);
        }
    }
    if pending.len() > PENDING_COUNT || bytes > PENDING_LIMIT {
        return Err(fail("未应用消息超过 12 条或 8 MiB"));
    }
    pending.sort_by(|left, right| {
        left.received_at
            .cmp(&right.received_at)
            .then_with(|| left.message_id.cmp(&right.message_id))
    });
    Ok(pending)
}

pub(super) fn pending(runtime: &Value) -> Result<Vec<ReceivedSteering>, String> {
    let scope = Scope::parse(runtime)?;
    let Some(_directories) = directories(&scope, false)? else {
        return Ok(Vec::new());
    };
    let _lock = lock(&scope)?;
    let records = scan(&scope)?;
    let receipts = applied(&scope, &records)?;
    reconcile(&scope, records, &receipts)
}

// The UI persists an admitted supplement before the worker commits its applied
// receipt. Recovery must not turn it into a *newer* instruction than the fresh
// question. Only the provider view changes; the journal and receipts stay exact.
pub(super) fn restore_for_followup(
    messages: &mut Vec<Value>,
    manifest: Option<&Value>,
    pending: &[ReceivedSteering],
) -> Result<(), String> {
    let sources = manifest
        .and_then(|value| value.pointer("/initial/sources"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let user_index = |source: &Value| {
        let index = usize::try_from(source.pointer("/messageIndexes/0")?.as_u64()?).ok()?;
        (source["included"] == true && messages.get(index)?["role"] == "user").then_some(index)
    };
    let current = sources
        .iter()
        .find(|source| source["entryId"] == "runtime:latest-user")
        .and_then(user_index)
        .or_else(|| {
            messages
                .iter()
                .rposition(|message| message["role"] == "user")
        })
        .ok_or_else(|| fail("缺少本轮用户消息"))?;
    let mut recovered = Vec::new();
    let label = "此前任务中收到的补充说明，处理状态未确认。以本轮用户消息为准，不要据此自动重做。";
    for entry in pending {
        let id = format!("chat-user-steering-{}", entry.message_id);
        // A text-only supplement can already be present in admitted history.
        // Never suppress an image, a different message with the same wording,
        // or a row omitted by the context budget.
        if let Some(text) = entry.content.as_str() {
            let suffix = format!("\n{text}");
            if sources.iter().any(|source| {
                source["source"]["id"] == id
                    && source["source"]["kind"] == "conversation-log"
                    && source["source"]["trust"] == "data"
                    && user_index(source).is_some_and(|index| {
                        index < current
                            && messages[index]["content"]
                                .as_str()
                                .is_some_and(|value| value == text || value.ends_with(&suffix))
                    })
            }) {
                continue;
            }
        }
        let content = match &entry.content {
            Value::String(text) => Value::String(format!("{label}\n{text}")),
            Value::Array(parts) => {
                let mut copy = vec![serde_json::json!({"type":"text","text":label})];
                copy.extend_from_slice(parts);
                Value::Array(copy)
            }
            _ => return Err(fail("无效的补充说明")),
        };
        recovered.push(serde_json::json!({"role":"user", "content":content}));
    }
    messages.splice(current..current, recovered);
    Ok(())
}

pub(super) fn write_received(
    runtime: &Value,
    message_id: &str,
    content: &Value,
) -> Result<(), String> {
    if !identity(message_id) {
        return Err(fail("消息标识无效"));
    }
    let size = content_size(content)?;
    let scope = Scope::parse(runtime)?;
    let _directories = directories(&scope, true)?.ok_or_else(|| fail("日志目录不存在"))?;
    let _lock = lock(&scope)?;
    let mut records = scan(&scope)?;
    if let Some(existing) = records
        .iter()
        .find(|record| record.message_id == message_id)
    {
        if existing.content != *content {
            return Err(fail("消息标识已绑定其他正文"));
        }
    }
    let existing = records.iter().any(|record| record.message_id == message_id);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| fail("系统接收时间无效"))?
        .as_millis();
    let time = u64::try_from(now).map_err(|_| fail("系统接收时间溢出"))?;
    let last = records
        .iter()
        .map(|record| record.received_at)
        .max()
        .unwrap_or(0);
    let received_at = received_time(time, last)?;
    let record = ReceivedSteering {
        v: 2,
        session_id: scope.session_id.clone(),
        run_id: scope.run_id.clone(),
        message_id: message_id.into(),
        content: content.clone(),
        received_at,
    };
    if !existing {
        records.push(record.clone());
    }
    let receipts = applied(&scope, &records)?;
    let remaining = reconcile(
        &scope,
        records
            .into_iter()
            .filter(|r| existing || r.message_id != message_id)
            .collect(),
        &receipts,
    )?;
    if existing || receipts.contains(message_id) {
        return Ok(());
    }
    let bytes: usize = remaining
        .iter()
        .map(|r| content_size(&r.content))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .sum();
    if remaining.len() >= PENDING_COUNT
        || bytes
            .checked_add(size)
            .is_none_or(|total| total > PENDING_LIMIT)
    {
        return Err(fail("未应用消息超过 12 条或 8 MiB"));
    }
    let temp = scope
        .journal
        .join(format!(".received-{:032x}.tmp", rand::random::<u128>()));
    let destination = record_path(&scope, message_id);
    let write = || -> Result<(), String> {
        let mut options = OpenOptions::new();
        options.write(true).read(true).create_new(true);
        configure_open(&mut options, false, false);
        let mut file = options
            .open(&temp)
            .map_err(|_| fail("无法创建原子消息暂存文件"))?;
        check_handle(&file, false)?;
        serde_json::to_writer(&mut file, &record).map_err(|_| fail("消息日志写入失败"))?;
        file.sync_all().map_err(|_| fail("消息日志持久化失败"))?;
        drop(file);
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            let wide = |path: &Path| {
                path.as_os_str()
                    .encode_wide()
                    .chain(Some(0))
                    .collect::<Vec<u16>>()
            };
            // NTFS paths include two SHA-256 components and commonly exceed MAX_PATH.
            let parent =
                fs::canonicalize(&scope.journal).map_err(|_| fail("无法确认原子消息目录"))?;
            let source = parent.join(temp.file_name().ok_or_else(|| fail("消息暂存名称无效"))?);
            let target = parent.join(
                destination
                    .file_name()
                    .ok_or_else(|| fail("消息目标名称无效"))?,
            );
            if unsafe {
                winapi::um::winbase::MoveFileExW(wide(&source).as_ptr(), wide(&target).as_ptr(), 8)
            } == 0
            {
                return Err(fail(&format!(
                    "消息原子发布失败 ({})",
                    std::io::Error::last_os_error()
                )));
            }
        }
        #[cfg(not(windows))]
        {
            if destination
                .try_exists()
                .map_err(|_| fail("无法检查消息目标"))?
            {
                return Err(fail("消息目标意外存在"));
            }
            fs::rename(&temp, &destination).map_err(|_| fail("消息原子发布失败"))?;
            checked_open(&scope.journal, true)?
                .sync_all()
                .map_err(|_| fail("消息目录持久化失败"))?;
        }
        if read_record(&scope, &destination)? != record {
            return Err(fail("消息发布后校验失败"));
        }
        Ok(())
    };
    let result = write();
    if result.is_err() && checked_open(&temp, false).is_ok() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn runtime(root: &Path, account: char, run: &str) -> Value {
        json!({"version":2,"root":root.join("dsh-runtime-v2"),"accountId":account.to_string().repeat(64),
            "conversationId":"conversation-1","runId":run})
    }

    #[test]
    fn pending_supplements_precede_the_new_question_without_replaying_admitted_text() {
        let entry = |id: &str, content: Value| ReceivedSteering {
            v: 1,
            session_id: "session".into(),
            run_id: "interrupted".into(),
            message_id: id.into(),
            content,
            received_at: 1,
        };
        let question = json!({"role":"user","content":"Why is the URL blocked?"});
        let observation = json!({"role":"user","content":"host observation"});
        let image = json!({"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}});
        let mut messages = vec![
            json!({"role":"user","content":"[historical]\nchange color"}),
            json!({"role":"assistant","content":"updated"}),
            question.clone(),
            observation.clone(),
        ];
        let manifest = json!({"initial":{"sources":[
            {"included":true, "source":{"kind":"conversation-log","id":"chat-user-steering-1","trust":"data"}, "messageIndexes":[0]},
            {"included":true, "entryId":"runtime:latest-user","messageIndexes":[2]}
        ]}});
        let pending = [
            entry("1", json!("change color")),
            entry("2", json!("add title")),
            entry("3", json!([image])),
        ];
        let original = pending.clone();
        restore_for_followup(&mut messages, Some(&manifest), &pending).unwrap();
        assert_eq!(messages.len(), 6);
        assert!(messages[2]["content"]
            .as_str()
            .unwrap()
            .ends_with("add title"));
        assert_eq!(messages[3]["content"][1], image);
        assert_eq!(messages[4], question);
        assert_eq!(messages[5], observation);
        assert_eq!(pending, original);

        // A legacy client without provenance must keep both distinct messages.
        let mut legacy = vec![question.clone()];
        restore_for_followup(&mut legacy, None, &pending[..1]).unwrap();
        assert_eq!(legacy.len(), 2);
        assert_eq!(legacy[1], question);
    }

    fn database(value: &Value) -> Connection {
        let scope = Scope::parse(value).unwrap();
        fs::create_dir_all(&scope.domain).unwrap();
        let path = scope.domain.join("runtime.sqlite3");
        File::create(&path).unwrap();
        let db = Connection::open(fs::canonicalize(path).unwrap()).unwrap();
        db.execute_batch("CREATE TABLE steering_events(run_id TEXT NOT NULL,message_id TEXT NOT NULL,content_json TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(run_id,message_id)); PRAGMA user_version=19;").unwrap();
        db.execute_batch(
            "CREATE TABLE runtime_metadata(version INTEGER PRIMARY KEY,session_id TEXT NOT NULL);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO runtime_metadata VALUES (2,?1)",
            [&scope.session_id],
        )
        .unwrap();
        db
    }

    #[test]
    fn durable_records_recover_original_identity_across_runs() {
        let temp = tempfile::tempdir().unwrap();
        let original = runtime(temp.path(), 'a', "original-run");
        write_received(
            &original,
            "message-1",
            &json!([{"type":"text","text":"continue"}]),
        )
        .unwrap();
        let scope = Scope::parse(&original).unwrap();
        assert!(!scope.domain.join("runtime.sqlite3").exists());
        let later = runtime(temp.path(), 'a', "later-run");
        let recovered = pending(&later).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].run_id, "original-run");
        assert_eq!(recovered[0].message_id, "message-1");
        let data: Value =
            serde_json::from_slice(&fs::read(record_path(&scope, "message-1")).unwrap()).unwrap();
        assert_eq!(data["sessionId"], scope.session_id);
        assert!(data.get("receivedAt").is_some());
        write_received(&later, "message-1", &recovered[0].content).unwrap();
        assert_eq!(pending(&later).unwrap(), recovered);
        assert!(write_received(&later, "message-1", &json!("different")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn long_appdata_domain_opens_verified_sqlite_read_only_with_verbatim_path() {
        let temp = tempfile::tempdir().unwrap();
        let long = temp
            .path()
            .join("long-appdata-component-".repeat(5))
            .join("nested-profile-component-".repeat(4));
        let value = runtime(&long, 'a', "long-path-run");
        write_received(&value, "long-path-message", &json!("accepted once")).unwrap();
        let scope = Scope::parse(&value).unwrap();
        assert!(scope.domain.join("runtime.sqlite3").as_os_str().len() > 260);
        let db = database(&value);
        db.execute(
            "INSERT INTO steering_events VALUES('old-run','long-path-message',?1,'applied')",
            [json!("accepted once").to_string()],
        )
        .unwrap();
        assert!(pending(&value).unwrap().is_empty());
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            19
        );
    }

    #[test]
    fn sqlite_receipts_dedupe_across_runs_and_prune_only_verified_records() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'b', "new-run");
        let content = json!([{"type":"text","text":"accepted"}]);
        write_received(&value, "applied-message", &content).unwrap();
        write_received(&value, "pending-message", &json!("still pending")).unwrap();
        let db = database(&value);
        db.execute(
            "INSERT INTO steering_events VALUES ('older-run','applied-message',?1,'applied')",
            ["[{\"text\":\"accepted\",\"type\":\"text\"}]"],
        )
        .unwrap();
        let records = pending(&value).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].message_id, "pending-message");
        assert!(!record_path(&Scope::parse(&value).unwrap(), "applied-message").exists());
        write_received(&value, "applied-message", &content).unwrap();
        assert!(!record_path(&Scope::parse(&value).unwrap(), "applied-message").exists());
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            19
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
    }

    #[test]
    fn conflicting_or_corrupt_sqlite_receipts_never_retire_native_content() {
        for invalid in ["\"different\"", "broken json"] {
            let temp = tempfile::tempdir().unwrap();
            let value = runtime(temp.path(), 'c', "run");
            write_received(&value, "message", &json!("original")).unwrap();
            let db = database(&value);
            db.execute(
                "INSERT INTO steering_events VALUES ('old','message',?1,'applied')",
                [invalid],
            )
            .unwrap();
            assert!(pending(&value).is_err());
            assert!(record_path(&Scope::parse(&value).unwrap(), "message").exists());
        }
    }

    #[test]
    fn every_applied_copy_must_agree_and_unapplied_rows_are_not_receipts() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'd', "run");
        write_received(&value, "message", &json!("same")).unwrap();
        let db = database(&value);
        db.execute_batch(
            "INSERT INTO steering_events VALUES ('r1','message','\"same\"','received');",
        )
        .unwrap();
        assert_eq!(pending(&value).unwrap().len(), 1);
        db.execute_batch("INSERT INTO steering_events VALUES ('r2','message','\"same\"','applied'); INSERT INTO steering_events VALUES ('r3','message','\"conflict\"','applied');").unwrap();
        assert!(pending(&value).is_err());
    }

    #[test]
    fn accounts_and_filenames_are_isolated() {
        let temp = tempfile::tempdir().unwrap();
        let a = runtime(temp.path(), 'a', "run");
        let b = runtime(temp.path(), 'b', "run");
        write_received(&a, "message", &json!("account a")).unwrap();
        assert!(pending(&b).unwrap().is_empty());
        write_received(&b, "other", &json!("account b")).unwrap();
        let source = record_path(&Scope::parse(&a).unwrap(), "message");
        let target = record_path(&Scope::parse(&b).unwrap(), "message");
        fs::copy(source, target).unwrap();
        assert!(pending(&b).is_err());
        assert_eq!(pending(&a).unwrap().len(), 1);
    }

    #[test]
    fn malformed_records_and_mismatched_hashes_fail_closed() {
        for mode in ["corrupt", "wrong-name", "unknown"] {
            let temp = tempfile::tempdir().unwrap();
            let value = runtime(temp.path(), 'e', "run");
            write_received(&value, "message", &json!("original")).unwrap();
            let scope = Scope::parse(&value).unwrap();
            match mode {
                "corrupt" => fs::write(record_path(&scope, "message"), b"{").unwrap(),
                "wrong-name" => {
                    fs::rename(record_path(&scope, "message"), record_path(&scope, "other"))
                        .unwrap();
                }
                _ => fs::write(scope.journal.join("untrusted.json"), b"{}").unwrap(),
            }
            assert!(pending(&value).is_err());
        }
    }

    #[test]
    fn same_millisecond_and_clock_regression_keep_acceptance_order() {
        assert_eq!(received_time(100, 100).unwrap(), 101);
        assert_eq!(received_time(99, 101).unwrap(), 102);
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'f', "run");
        write_received(&value, "z-first", &json!("first")).unwrap();
        write_received(&value, "a-second", &json!("second")).unwrap();
        let records = pending(&value).unwrap();
        assert_eq!(records[0].message_id, "z-first");
        assert!(records[0].received_at < records[1].received_at);
    }

    #[test]
    fn pending_limits_and_applied_pruning_allow_future_acceptance() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'a', "run");
        for id in 0..12 {
            write_received(&value, &format!("message-{id}"), &json!("x")).unwrap();
        }
        assert!(write_received(&value, "message-13", &json!("x")).is_err());
        let db = database(&value);
        for id in 0..12 {
            db.execute(
                "INSERT INTO steering_events VALUES ('old',?1,'\"x\"','applied')",
                [format!("message-{id}")],
            )
            .unwrap();
        }
        assert!(pending(&value).unwrap().is_empty());
        write_received(&value, "message-13", &json!("x")).unwrap();
        assert_eq!(pending(&value).unwrap().len(), 1);
    }

    #[test]
    fn content_and_total_byte_budgets_are_enforced() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'b', "run");
        assert!(write_received(&value, "oversize", &json!("x".repeat(CONTENT_LIMIT))).is_err());
        let large = json!("x".repeat(CONTENT_LIMIT - 2));
        write_received(&value, "first", &large).unwrap();
        write_received(&value, "second", &large).unwrap();
        assert!(write_received(&value, "third", &json!("x")).is_err());
    }

    #[test]
    fn hardlinked_records_and_database_are_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'c', "run");
        write_received(&value, "message", &json!("x")).unwrap();
        let scope = Scope::parse(&value).unwrap();
        let alias = temp.path().join("alias");
        fs::hard_link(record_path(&scope, "message"), &alias).unwrap();
        assert!(pending(&value).is_err());
        fs::remove_file(alias).unwrap();
        let db = database(&value);
        drop(db);
        fs::hard_link(
            scope.domain.join("runtime.sqlite3"),
            temp.path().join("db-alias"),
        )
        .unwrap();
        assert!(pending(&value).is_err());
    }

    #[test]
    fn a_database_copied_from_another_account_cannot_acknowledge_messages() {
        let temp = tempfile::tempdir().unwrap();
        let a = runtime(temp.path(), 'a', "run");
        let b = runtime(temp.path(), 'b', "run");
        write_received(&a, "message", &json!("same content")).unwrap();
        write_received(&b, "message", &json!("same content")).unwrap();
        let db = database(&a);
        db.execute_batch(
            "INSERT INTO steering_events VALUES ('old','message','\"same content\"','applied');",
        )
        .unwrap();
        drop(db);
        let owner_a = Scope::parse(&a).unwrap();
        let owner_b = Scope::parse(&b).unwrap();
        fs::copy(
            owner_a.domain.join("runtime.sqlite3"),
            owner_b.domain.join("runtime.sqlite3"),
        )
        .unwrap();
        assert!(pending(&b).is_err());
        assert!(record_path(&owner_b, "message").exists());
    }

    #[test]
    fn read_only_sqlite_lock_timeout_keeps_received_file() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'd', "run");
        write_received(&value, "message", &json!("x")).unwrap();
        let db = database(&value);
        db.execute_batch("BEGIN EXCLUSIVE").unwrap();
        assert!(pending(&value).is_err());
        db.execute_batch("ROLLBACK").unwrap();
        assert_eq!(pending(&value).unwrap().len(), 1);
    }

    #[test]
    fn wal_receipts_are_visible_without_checkpoint_or_migration() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'd', "run");
        write_received(&value, "message", &json!("x")).unwrap();
        let db = database(&value);
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO steering_events VALUES ('prior','message','\"x\"','applied');").unwrap();
        assert!(Scope::parse(&value)
            .unwrap()
            .domain
            .join("runtime.sqlite3-wal")
            .exists());
        assert!(pending(&value).unwrap().is_empty());
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            19
        );
    }

    #[test]
    fn concurrent_native_receivers_share_one_capacity_and_receive_sequence() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'e', "run");
        let threads: Vec<_> = (0..12)
            .map(|id| {
                let value = value.clone();
                std::thread::spawn(move || {
                    write_received(&value, &format!("message-{id}"), &json!(id))
                })
            })
            .collect();
        for receiver in threads {
            receiver.join().unwrap().unwrap();
        }
        let received = pending(&value).unwrap();
        assert_eq!(received.len(), 12);
        assert!(received
            .windows(2)
            .all(|pair| pair[0].received_at < pair[1].received_at));
        assert!(write_received(&value, "overflow", &json!(1)).is_err());
    }

    #[test]
    fn partially_staged_files_are_not_accepted_records() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'e', "run");
        write_received(&value, "message", &json!("x")).unwrap();
        let scope = Scope::parse(&value).unwrap();
        fs::write(
            scope.journal.join(format!(".received-{:032x}.tmp", 1)),
            b"{",
        )
        .unwrap();
        assert_eq!(pending(&value).unwrap().len(), 1);
    }

    #[test]
    fn scan_budget_is_explicit_even_for_uncommitted_files() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'f', "run");
        let scope = Scope::parse(&value).unwrap();
        fs::create_dir_all(&scope.journal).unwrap();
        for id in 0..=FILE_LIMIT {
            File::create(scope.journal.join(format!(".received-{id:032x}.tmp"))).unwrap();
        }
        assert!(pending(&value).unwrap_err().contains("4096"));
    }

    #[test]
    fn journal_directory_redirection_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let value = runtime(temp.path(), 'a', "run");
        write_received(&value, "message", &json!("x")).unwrap();
        let scope = Scope::parse(&value).unwrap();
        let outside = temp.path().join("outside");
        fs::rename(&scope.journal, &outside).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &scope.journal).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&scope.journal)
                .arg(&outside)
                .creation_flags(0x0800_0000)
                .output()
                .unwrap();
            assert!(status.status.success());
        }
        assert!(pending(&value).is_err());
        assert!(write_received(&value, "new", &json!("x")).is_err());
        assert!(outside.join(format!("{}.json", hash(b"message"))).exists());
        fs::remove_dir(&scope.journal)
            .or_else(|_| fs::remove_file(&scope.journal))
            .unwrap();
    }
}
