//! Native-owned official MCP scopes. A durable pending operation is never replayed.
use crate::agent::AgentRuntimeState;
use serde_json::Value;
use tauri::{AppHandle, State, WebviewWindow};

#[tauri::command]
pub async fn desktop_rhino_official_mcp(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    workspace_id: String,
    request: Value,
    expected_account_id: Option<String>,
) -> Result<Value, String> {
    #[cfg(windows)]
    {
        host::execute(
            window,
            app,
            state,
            conversation_id,
            workspace_id,
            request,
            expected_account_id,
        )
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (
            window,
            app,
            state,
            conversation_id,
            workspace_id,
            request,
            expected_account_id,
        );
        Err("官方 Rhino MCP 当前支持 Windows。".into())
    }
}

#[cfg(windows)]
pub(crate) use host::delivery::protected_delivery_evidence;

#[cfg(windows)]
mod host {
    use super::*;
    use crate::agent::desktop_harness::{
        automation_account_key, desktop_harness_permission, trusted_rhino_feature_request,
        validate_session, HarnessPermission,
    };
    use crate::commands::chat_files::preview::paths;
    use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
    use serde::{Deserialize, Serialize};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::{
        collections::HashMap,
        fs::{self, File, OpenOptions},
        io::{Seek, Write},
        mem::MaybeUninit,
        os::windows::{
            fs::{MetadataExt, OpenOptionsExt},
            io::AsRawHandle,
        },
        path::{Path, PathBuf},
        sync::{Arc, Mutex as StdMutex, OnceLock, Weak},
        time::Duration,
    };
    use tokio::sync::Mutex;
    use winapi::um::{
        fileapi::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
        winbase::FILE_FLAG_OPEN_REPARSE_POINT,
        winnt::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE},
    };

    fn scope_gate(key: &str) -> Result<Arc<Mutex<()>>, String> {
        static GATES: OnceLock<StdMutex<HashMap<String, Weak<Mutex<()>>>>> = OnceLock::new();
        let mut gates = GATES
            .get_or_init(StdMutex::default)
            .lock()
            .map_err(|_| "Rhino 会话锁不可用")?;
        gates.retain(|_, gate| gate.strong_count() > 0);
        if let Some(gate) = gates.get(key).and_then(Weak::upgrade) {
            return Ok(gate);
        }
        if gates.len() >= 128 {
            return Err("Rhino 会话繁忙，请稍后重试".into());
        }
        let gate = Arc::new(Mutex::new(()));
        gates.insert(key.into(), Arc::downgrade(&gate));
        Ok(gate)
    }
    const MAX_RECEIPT: usize = 32 * 1024 * 1024;
    const MAX_MODEL_BYTES: u64 = 128 * 1024 * 1024;
    const UNKNOWN: &str = "RHINO_OUTCOME_UNKNOWN: 原操作或保存结果尚未确认。已保留工作件和回执，禁止重放、换实例和自动关闭；请先检查此会话。";
    const REPAIR_REJECTED: &str = "RHINO_REPAIR_REJECTED: 无法核实原脚本、草稿或最近检查点，未派发补建。请保留当前文档并只读检查。";

    fn hash(bytes: impl AsRef<[u8]>) -> String {
        format!("{:x}", Sha256::digest(bytes.as_ref()))
    }
    fn valid_id(text: &str) -> bool {
        !text.is_empty() && text.len() <= 160 && !text.chars().any(char::is_control)
    }
    fn valid_process_token(value: &Value) -> bool {
        value.as_str().is_some_and(|token| {
            (16..=19).contains(&token.len())
                && token.bytes().all(|byte| byte.is_ascii_digit())
                && token
                    .parse::<u64>()
                    .is_ok_and(|ticks| ticks > 0 && ticks <= 3_155_378_975_999_999_999)
        })
    }
    fn require_keys(request: &Value, allowed: &[&str]) -> Result<(), String> {
        let object = request.as_object().ok_or("Rhino 请求必须是对象")?;
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err("Rhino 请求包含非原生参数".into());
        }
        Ok(())
    }
    fn file_guard(path: &Path, exclusive: bool) -> Result<File, String> {
        file_guard_mode(path, exclusive, true)
    }
    fn file_guard_mode(path: &Path, exclusive: bool, create: bool) -> Result<File, String> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(create)
            .truncate(false)
            .share_mode(if exclusive {
                0
            } else {
                FILE_SHARE_READ | FILE_SHARE_WRITE
            })
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|_| "Rhino 会话文件正在使用或不可访问")?;
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), info.as_mut_ptr()) }
            == 0
        {
            return Err("无法核对 Rhino 会话文件".into());
        }
        let info = unsafe { info.assume_init() };
        if !metadata.is_file()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || info.nNumberOfLinks != 1
        {
            return Err("Rhino 会话文件不能是链接或特殊文件".into());
        }
        Ok(file)
    }

    #[derive(Clone, Debug, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Scope {
        version: u8,
        account_id: String,
        conversation_id: String,
        workspace_id: String,
        session_key: String,
        mode: String,
        major: u8,
        target: Option<Value>,
        #[serde(default)]
        origin_spawn: Option<Value>,
        pending: Option<Value>,
        has_checkpoint: bool,
        closed: bool,
    }
    struct Store {
        directory: PathBuf,
        db: Connection,
        _main: File,
        _lock: File,
        _directories: Vec<File>,
    }
    enum JournalFact<'a> {
        Dispatch(&'a Value),
        PublishedDraft(Value),
    }
    impl Store {
        fn open(directory: PathBuf) -> Result<Self, String> {
            let directories = paths::lock_revision_parent(&directory, true)?;
            let lock = file_guard(&directory.join("session.lock"), true)?;
            let path = directory.join("rhino-official.sqlite3");
            let main = file_guard(&path, false)?;
            for suffix in ["-journal", "-wal", "-shm"] {
                let sidecar = directory.join(format!("rhino-official.sqlite3{suffix}"));
                if fs::symlink_metadata(&sidecar).is_ok() {
                    drop(file_guard(&sidecar, false)?);
                }
            }
            let canonical = fs::canonicalize(&path).map_err(|e| e.to_string())?;
            let db = Connection::open(canonical).map_err(|e| e.to_string())?;
            db.busy_timeout(Duration::from_millis(250))
                .map_err(|e| e.to_string())?;
            db.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
                CREATE TABLE IF NOT EXISTS scope (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, receipt TEXT);
                CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL, value TEXT NOT NULL);")
                .map_err(|e| e.to_string())?;
            Ok(Self {
                directory,
                db,
                _main: main,
                _lock: lock,
                _directories: directories,
            })
        }
        fn load(&self) -> Result<Option<Scope>, String> {
            let text: Option<String> = self
                .db
                .query_row("SELECT value FROM scope WHERE id=1", [], |row| row.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            text.map(|text| {
                serde_json::from_str(&text).map_err(|_| "Rhino 会话记录损坏；原工作件已保留".into())
            })
            .transpose()
        }
        fn save(
            &mut self,
            scope: &Scope,
            operation: Option<(&str, &str, Option<&Value>)>,
        ) -> Result<(), String> {
            self.save_event(scope, operation, None)
        }
        fn save_event(
            &mut self,
            scope: &Scope,
            operation: Option<(&str, &str, Option<&Value>)>,
            fact: Option<JournalFact<'_>>,
        ) -> Result<(), String> {
            let text = serde_json::to_string(scope).map_err(|e| e.to_string())?;
            let tx = self.db.transaction().map_err(|e| e.to_string())?;
            if let Some((id, digest, _)) = operation {
                let previous: Option<String> = tx
                    .query_row("SELECT digest FROM operations WHERE id=?1", [id], |row| {
                        row.get(0)
                    })
                    .optional()
                    .map_err(|e| e.to_string())?;
                if previous
                    .as_deref()
                    .is_some_and(|previous| previous != digest)
                {
                    return Err("RHINO_CALL_ID_CONFLICT: 此调用 ID 已绑定不同参数".into());
                }
            }
            tx.execute("INSERT INTO scope(id,value) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET value=excluded.value", [&text]).map_err(|e| e.to_string())?;
            if let Some((id, digest, receipt)) = operation {
                let receipt = receipt
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|e| e.to_string())?;
                if receipt
                    .as_ref()
                    .is_some_and(|text| text.len() > MAX_RECEIPT)
                {
                    return Err("Rhino 回执超出保存上限".into());
                }
                tx.execute("INSERT INTO operations(id,digest,receipt) VALUES(?1,?2,?3)
                    ON CONFLICT(id) DO UPDATE SET receipt=excluded.receipt WHERE operations.digest=excluded.digest", params![id,digest,receipt]).map_err(|e| e.to_string())?;
                let mut event = json!({"digest":digest,"receiptSha256":receipt.as_ref().map(hash),"outcome":receipt.as_ref().and_then(|text|serde_json::from_str::<Value>(text).ok()).map(|receipt|receipt["outcome"].clone()).unwrap_or(json!("pending"))});
                match fact {
                    // The operation receipt becomes the public file. Keep the private working
                    // file proof bound to that delivery's digest and bytes in the same commit.
                    Some(JournalFact::PublishedDraft(checkpoint)) => {
                        if checkpoint.get("hostFileView").is_some() {
                            event["draftExportDigest"] = json!(hash(serde_json::to_vec(&checkpoint).map_err(|e| e.to_string())?));
                        }
                        event["draftExport"] = checkpoint;
                    }
                    // A terminal MCP envelope does not identify the invoked tool. Keep that
                    // fact in the native dispatch transaction, without storing any script.
                    Some(JournalFact::Dispatch(call)) if call["action"] == "call" && call["operationId"] == id => {
                        event["tool"] = call["name"].clone();
                        if call["name"] == "run_python" {
                            event["repair"] = json!(call.get("repair").is_some() || call.get("emptyRetry").is_some());
                            if let Some(script) = call["args"]["script"].as_str() {
                                event["scriptHash"] = json!(hash(script.trim()));
                            }
                        }
                    }
                    _ => {}
                }
                tx.execute(
                    "INSERT INTO events(operation_id,value) VALUES(?1,?2)",
                    params![id, event.to_string()],
                )
                .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())
        }
        fn receipt(&self, id: &str, digest: &str) -> Result<Option<Value>, String> {
            let row: Option<(String, Option<String>)> = self
                .db
                .query_row(
                    "SELECT digest,receipt FROM operations WHERE id=?1",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            match row {
                None => Ok(None),
                Some((old, _)) if old != digest => {
                    Err("RHINO_CALL_ID_CONFLICT: 此调用 ID 已绑定不同参数".into())
                }
                Some((_, None)) => Err(UNKNOWN.into()),
                Some((_, Some(text))) => serde_json::from_str(&text)
                    .map(Some)
                    .map_err(|_| "Rhino 历史回执损坏".into()),
            }
        }
    }
    fn inspect_directory(directory: &Path) -> Result<Option<Scope>, String> {
        read_directory(directory, |scope, _| scope)
    }
    fn read_directory<T>(
        directory: &Path,
        read: impl FnOnce(Scope, &Connection) -> T,
    ) -> Result<Option<T>, String> {
        let path = directory.join("rhino-official.sqlite3");
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
            Ok(_) => {}
        }
        let _directories = paths::lock_revision_parent(directory, false)?;
        let _file = file_guard_mode(&path, false, false)?;
        let db = Connection::open_with_flags(
            fs::canonicalize(&path).map_err(|e| e.to_string())?,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| e.to_string())?;
        db.busy_timeout(Duration::from_millis(250))
            .map_err(|e| e.to_string())?;
        // Keep scope and operation facts on the same read-only snapshot.
        let snapshot = db.unchecked_transaction().map_err(|e| e.to_string())?;
        let text: Option<String> = snapshot
            .query_row("SELECT value FROM scope WHERE id=1", [], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        text.map(|text| serde_json::from_str(&text).map(|scope| read(scope, &snapshot))
            .map_err(|_| String::from("Rhino 会话记录损坏")))
            .transpose()
    }
    mod direct {
        include!("rhino_direct_3dm.rs");
    }
    mod restore {
        include!("rhino_draft_restore.rs");
    }
    mod playback {
        include!("rhino_playback.rs");
    }
    mod review {
        include!("rhino_draft_review.rs");
    }
    // The official listener is process-scoped. Session locks alone cannot stop
    // two conversations/accounts from interleaving calls into the same process.
    struct TargetLease {
        store: Store,
    }
    impl TargetLease {
        fn open(
            app: &AppHandle,
            target: &Value,
            scope: &Scope,
            local: &Store,
            diagnostic: bool,
        ) -> Result<Self, String> {
            Self::open_at(
                &crate::get_user_data_dir(app),
                target,
                scope,
                local,
                diagnostic,
            )
        }
        fn open_at(
            root: &Path,
            target: &Value,
            scope: &Scope,
            local: &Store,
            diagnostic: bool,
        ) -> Result<Self, String> {
            let key = hash(format!(
                "{}:{}:{}",
                target["pid"], target["port"], target["processToken"]
            ));
            let directory = root.join("rhino-official-targets").join(key);
            let mut store = Store::open(directory)?;
            if let Some(mut owner) = store.load()? {
                if let Some(pending) = owner.pending.clone() {
                    // Recover only this scope's already committed terminal fact
                    // after a crash between its local commit and lease release.
                    // An actual unknown or another scope is never cleared here.
                    let same_scope = owner.account_id == scope.account_id
                        && owner.session_key == scope.session_key
                        && owner.conversation_id == scope.conversation_id
                        && owner.workspace_id == scope.workspace_id;
                    let known = if same_scope && scope.pending.is_none() {
                        match (pending["operationId"].as_str(), pending["digest"].as_str()) {
                            (Some(id), Some(digest)) => {
                                local.receipt(id, digest)?.is_some_and(|receipt| {
                                    receipt["outcome"] == "completed"
                                        || receipt["source"] == "rhino"
                                            && receipt["readback"]["verified"] == true
                                })
                            }
                            _ => false,
                        }
                    } else {
                        false
                    };
                    if known {
                        owner.pending = None;
                        store.save(&owner, None)?;
                    } else if !diagnostic {
                        return Err("RHINO_TARGET_QUARANTINED: 原 Rhino 进程仍有未确认操作，不能从另一工作件绕过；只允许读取诊断。".into());
                    }
                }
            }
            Ok(Self { store })
        }
        fn begin(&mut self, scope: &Scope) -> Result<(), String> {
            if self
                .store
                .load()?
                .is_some_and(|owner| owner.pending.is_some())
            {
                return Err("RHINO_TARGET_QUARANTINED: 原 Rhino 进程仍有未确认操作".into());
            }
            self.store.save(scope, None)
        }
        fn settle(&mut self, scope: &Scope, id: &str) -> Result<(), String> {
            let Some(mut owner) = self.store.load()? else {
                return Err("Rhino 目标锁记录缺失".into());
            };
            if owner.account_id != scope.account_id
                || owner.session_key != scope.session_key
                || owner
                    .pending
                    .as_ref()
                    .and_then(|pending| pending["operationId"].as_str())
                    != Some(id)
            {
                return Err("Rhino 目标锁不属于本次操作".into());
            }
            owner.pending = None;
            self.store.save(&owner, None)
        }
    }
    fn router(major: u8) -> Result<PathBuf, String> {
        let system = crate::rhino_headless::installed_rhino_system(major)
            .ok_or_else(|| format!("未安装 Rhino {major}；不会自动切换版本"))?;
        let path = system
            .parent()
            .ok_or("Rhino 安装目录无效")?
            .join("Plug-ins/RhinoAI/router/win-x64/rhino-mcp-router.exe");
        let unavailable = || {
            format!("RHINO_OFFICIAL_ROUTER_UNAVAILABLE: Rhino {major} 没有可用的官方 MCP router；不会自动切换版本或自家插件")
        };
        let _directories =
            paths::lock_directories(path.parent().ok_or("Rhino 官方 router 路径无效")?, false)
                .map_err(|_| unavailable())?;
        let _file = paths::open_result_file(&path).map_err(|_| unavailable())?;
        fs::canonicalize(path).map_err(|_| {
            format!("Rhino {major} 没有可用的官方 MCP router；不会自动降级到其他版本或自家插件")
        })
    }
    // Only an unversioned first launch may select 8. Having RhinoCommon
    // installed is insufficient: many Rhino 8 installs have no official router.
    fn default_candidate(major: u8) -> bool {
        let Some(system) = crate::rhino_headless::installed_rhino_system(major) else {
            return false;
        };
        major == 9 || (router(major).is_ok() && paths::open_result_file(&system.join("Rhino.exe")).is_ok())
    }

    fn new_draft_request(request: &Value) -> bool {
        request["action"] == "prepare" && request["useExistingWorkspace"] == false
            && request["mode"].as_str().unwrap_or("draft") == "draft"
            && request.get("documentName").is_none() && request.get("selection").is_none()
    }

    fn select_major(request: &Value, saved: Option<&Scope>, candidate: impl Fn(u8) -> bool) -> Result<u8, String> {
        if let Some(value) = request.get("requestedMajor") {
            return value.as_u64().filter(|major| matches!(major, 8 | 9))
                .map(|major| major as u8).ok_or_else(|| "Rhino 版本必须是 8 或 9".into());
        }
        if let Some(scope) = saved {
            return Ok(scope.major);
        }
        Ok(if new_draft_request(request) && !candidate(9) && candidate(8) { 8 } else { 9 })
    }
    fn target_valid(
        target: &Value,
        identity: Option<&Value>,
        mode: &str,
        major: u8,
    ) -> Result<(), String> {
        if target["transport"] != "official-mcp"
            || !target["slotId"].as_str().is_some_and(valid_id)
            || !target["pid"]
                .as_u64()
                .is_some_and(|n| n > 0 && n <= u32::MAX as u64)
            || !target["port"]
                .as_u64()
                .is_some_and(|n| (1..=65535).contains(&n))
            || !target["documentId"]
                .as_u64()
                .is_some_and(|n| n > 0 && n <= u32::MAX as u64)
            || target["owned"].as_bool() != Some(mode == "draft")
            || target["version"].as_str() != Some(major.to_string().as_str())
            || !valid_process_token(&target["processToken"])
        {
            return Err("RHINO_TARGET_REJECTED: 官方实例或文档身份不匹配".into());
        }
        if let Some(identity) = identity {
            if identity["pid"] != target["pid"]
                || identity["documentId"] != target["documentId"]
                || identity["processStartTimeUtcTicks"] != target["processToken"]
                || identity["objectCount"].as_u64().is_none()
            {
                return Err("RHINO_TARGET_REJECTED: 缺少独立文档身份回读".into());
            }
        }
        Ok(())
    }
    fn safe_read(name: &str) -> bool {
        matches!(
            name,
            "get_context"
                | "get_selection"
                | "get_commands"
                | "list_objects"
                | "g1_get_canvas_graph"
                | "g2_get_canvas_graph"
                | "g1_search_components"
                | "g2_search_components"
                | "g1_describe_component"
                | "g2_describe_component"
        )
    }
    fn geometry_read(name: &str) -> bool {
        safe_read(name) || name == "get_viewport_image"
    }
    fn diagnostic_read(name: &str) -> bool {
        matches!(name, "get_context" | "get_selection" | "list_objects")
    }
    // Unknown tool names never inherit Workspace authority from annotations.
    // Exact document/view operations from the shipped catalog; scripts, commands,
    // and Grasshopper graph execution remain Full even when annotated read-only.
    fn ordinary_modeling(name: &str) -> bool {
        matches!(
            name,
            "set_selection"
                | "set_camera"
                | "zoom_to_layer"
                | "zoom_to_object"
                | "set_layer_material"
        )
    }
    fn blocked_tool(name: &str) -> bool {
        name.starts_with("_router_")
            || matches!(
                name,
                "spawn_slot"
                    | "close_slot"
                    | "close_doc"
                    | "list_slots"
                    | "save_doc"
                    | "save_document"
                    | "export_doc"
                    | "export_document"
                    | "open_doc"
                    | "open_document"
                    | "new_doc"
                    | "import_doc"
                    | "import_file"
            )
    }
    fn checked_call_arguments<'a>(
        name: &str,
        args: &'a Value,
    ) -> Result<&'a serde_json::Map<String, Value>, String> {
        let object = args.as_object().ok_or("Rhino 工具参数必须是对象")?;
        let camera = matches!(name, "get_viewport_image" | "set_camera");
        if blocked_tool(name)
            || object.keys().any(|key| match key.as_str() {
                "slot" | "slotId" | "slot_id" | "pid" | "port" | "documentId" | "processToken"
                | "routerPath" | "home" | "workingDirectory" | "originSpawn" | "recoverEmptyDraft"
                | "savedModelDraft" | "savedEmptyDraft" | "recoverMismatchedCheckpoint" | "recoveredMismatchedCheckpoint"
                | "verifyDeliveryPath" | "verifiedDeliveryPath" | "verifyPublishedFile"
                | "repair" | "repairOf" | "emptyRetry" | "emptyRetryOf" => true,
                "target" => !camera,
                "path" | "filePath" | "savePath" | "outputPath" => camera,
                _ => false,
            })
        {
            return Err("Rhino 目标和保存路径只能由原生工作件绑定".into());
        }
        // RhinoAI calls the camera look-at point args.target. The outer dispatch
        // target always comes from the native scope, never from tool arguments.
        if let Some(point) = object.get("target") {
            let valid = point.as_object().is_some_and(|xyz| {
                xyz.len() == 3
                    && ["x", "y", "z"].iter().all(|axis| {
                        xyz.get(*axis).and_then(Value::as_f64).is_some_and(f64::is_finite)
                    })
            });
            if !valid {
                return Err("RHINO_INVALID_CAMERA_TARGET: 相机注视点 target 只能包含 x、y、z 三个有限数值。请修正坐标或省略 target，操作未发送。".into());
            }
        }
        Ok(object)
    }
    fn tools(reply: &Value) -> Result<Vec<Value>, String> {
        Ok(reply["tools"]
            .as_array()
            .ok_or("官方 Rhino 未返回工具目录")?
            .iter()
            .filter(|tool| {
                tool["name"]
                    .as_str()
                    .is_some_and(|name| valid_id(name) && !blocked_tool(name))
            })
            .cloned()
            .collect())
    }
    fn catalog_view(reply: &Value, permission: HarnessPermission) -> Result<Value, String> {
        let all = tools(reply)?;
        let permitted = |tool: &Value| {
            permission == HarnessPermission::Full
                || tool["name"].as_str().is_some_and(|name| {
                    if permission == HarnessPermission::ReadOnly {
                        diagnostic_read(name)
                    } else {
                        safe_read(name) || ordinary_modeling(name)
                    }
                })
        };
        // The UI uses this hint to decide which checks remain available after
        // an uncertain write. Project the same policy as native dispatch, even
        // when the upstream catalog omits or mislabels the annotation.
        let available: Vec<_> = all
            .iter()
            .filter(|tool| permitted(tool))
            .cloned()
            .map(|mut tool| {
                let read = tool["name"].as_str().is_some_and(geometry_read);
                if !tool["annotations"].is_object() {
                    tool["annotations"] = json!({});
                }
                tool["annotations"]["readOnlyHint"] = json!(read);
                tool
            })
            .collect();
        let disabled:Vec<_>=all.iter().filter(|tool|!permitted(tool)).map(|tool|json!({"name":tool["name"],"requiredPermission":"full","reason":"此官方工具可运行代码、命令或外部操作"})).collect();
        Ok(
            json!({"tools":available,"disabledTools":disabled,"requiresFullPermission":permission!=HarnessPermission::Full && !disabled.is_empty()}),
        )
    }
    fn request_budget(request: &Value) -> Duration {
        // The router allows 600s per modeling tool. Native also waits for the
        // surrounding identity, geometry and checkpoint checks. Leave headroom
        // before the 15-minute chat tool deadline. Stop uses a separate signal.
        match request["action"].as_str().unwrap_or_default() {
            "identity" => Duration::from_secs(5),
            "call" | "checkpoint" | "exportModel" => Duration::from_secs(13 * 60),
            // A cold model bind computes a full geometry snapshot between two
            // identity checks. Ordinary binds only need the short probe budget.
            "bindTarget" if request["savedModelDraft"].is_object() => Duration::from_secs(13 * 60),
            // Rhino startup itself may use 120s before slot stabilization.
            "spawnDraft" => Duration::from_secs(3 * 60),
            _ => Duration::from_secs(125),
        }
    }
    async fn send(
        app: &AppHandle,
        runtime: &AgentRuntimeState,
        scope: &Scope,
        mut request: Value,
    ) -> Result<Value, String> {
        request["operation"] = json!("rhino_native_mcp");
        request["sessionKey"] = json!(&scope.session_key);
        request["conversationId"] = json!(&scope.conversation_id);
        let budget = request_budget(&request);
        trusted_rhino_feature_request(
            app,
            runtime,
            &scope.account_id,
            request,
            budget,
        )
        .await
    }
    async fn client(
        app: &AppHandle,
        runtime: &AgentRuntimeState,
        scope: &Scope,
        directory: &Path,
    ) -> Result<(), String> {
        let working = directory.join("workpiece");
        let home = directory.join("home");
        let _working = paths::lock_revision_parent(&working, true)?;
        let _home = if scope.mode == "draft" {
            Some(paths::lock_revision_parent(&home, true)?)
        } else {
            None
        };
        let mut request = json!({"action":"create","mode":scope.mode,"routerPath":router(scope.major)?,"workingDirectory":working,"version":scope.major.to_string()});
        let rhino_exe = crate::rhino_headless::installed_rhino_system(scope.major)
            .ok_or("Rhino 安装目录已变化")?
            .join("Rhino.exe");
        let _exe = paths::open_result_file(&rhino_exe)?;
        request["rhinoExePath"] = json!(rhino_exe);
        if scope.mode == "draft" {
            request["home"] = json!(home);
        }
        let reply = send(app, runtime, scope, request).await?;
        if reply["outcome"] != "completed" {
            return Err("官方 Rhino MCP 初始化未完成；没有创建模型".into());
        }
        Ok(())
    }
    async fn mutation(
        app: &AppHandle,
        runtime: &AgentRuntimeState,
        store: &mut Store,
        scope: &mut Scope,
        id: &str,
        digest: &str,
        request: Value,
        mut target_lease: Option<&mut TargetLease>,
    ) -> Result<Value, String> {
        if let Some(receipt) = store.receipt(id, digest)? {
            return Ok(receipt);
        }
        let spawn = request["action"] == "spawnDraft";
        if scope.pending.is_some() {
            return Err(UNKNOWN.into());
        }
        scope.pending = Some(
            json!({"operationId":id,"action":request["action"],"name":request["name"],"digest":digest}),
        );
        store.save_event(scope, Some((id, digest, None)), Some(JournalFact::Dispatch(&request)))?;
        if let Some(lease) = target_lease.as_mut() {
            lease.begin(scope)?;
        }
        let mut reply = match send(app, runtime, scope, request).await {
            Ok(reply) => reply,
            Err(error) => transport_failure(id, scope.target.as_ref(), error),
        };
        if spawn && !reply["birthProof"].is_null() {
            let proof = &reply["birthProof"];
            if proof["v"] != 1
                || proof["spawnOperationId"].as_str() != Some(id)
                || !proof["pid"]
                    .as_u64()
                    .is_some_and(|pid| pid > 0 && pid <= u32::MAX as u64)
                || proof["version"].as_str() != Some(scope.major.to_string().as_str())
                || !proof["scopeHash"].as_str().is_some_and(|hash| {
                    hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
            {
                return Err(
                    "RHINO_BIRTH_PROOF_REJECTED: 原生新实例证明无效，未授予建模目标".into(),
                );
            }
            scope.origin_spawn = Some(proof.clone());
            if reply["outcome"] == "completed"
                && (!valid_process_token(&proof["processToken"])
                    || proof["processToken"] != reply["target"]["processToken"]
                    || proof["pid"] != reply["target"]["pid"])
            {
                reply["adapterOutcome"] = json!("completed");
                reply["outcome"] = json!("unknown");
                reply["error"] = json!({"code":"RHINO_PROCESS_IDENTITY_UNCONFIRMED","message":"新实例缺少一致的进程启动身份；未授予建模目标，不能根据 PID 自动接管"});
            }
        }
        if spawn && reply["outcome"] == "completed" && scope.origin_spawn.is_none() {
            reply["adapterOutcome"] = json!("completed");
            reply["outcome"] = json!("unknown");
            reply["error"] = json!({"code":"RHINO_BIRTH_PROOF_MISSING","message":"官方新实例缺少原生出生证明；没有授予建模目标，不能接管既存文档"});
        }
        record_mutation_reply(store, scope, id, digest, &reply)?;
        if !spawn {
            if let Some(_pinned) = inventory_recovery::reconcile_published(
                app, runtime, &store.directory, scope, &mut reply,
            ).await {
                store.save(scope, Some((id, digest, Some(&reply))))?;
            }
        }
        if reply["outcome"] == "rejected" {
            if let Some(lease) = target_lease.as_mut() {
                lease.settle(scope, id)?;
            }
        }
        Ok(reply)
    }
    // A terminal tool receipt can outlive its failed geometry or file check.
    // Only trust the private adapter envelope, never the script's result body.
    fn settled_unverified_call(reply: &Value, target: &Value, id: &str) -> bool {
        if reply["target"] != *target || reply["operationId"] != id
            || reply["toolOutcome"] != "completed" || reply["cancelled"] == true
            || reply["writeBlocked"] == true || reply["reusedCompletedReceipt"] == true
        {
            return false;
        }
        if reply["outcome"] == "unknown" {
            return reply["postIdentityVerified"] == true && reply["inspectionFailed"] == true
                && reply["writeBlocked"] == false && reply["checkpoint"].is_null()
                && reply["error"]["code"] == "RHINO_MCP_INSPECTION_FAILED";
        }
        let saved = &reply["checkpoint"];
        reply["outcome"] == "completed" && reply["inspectionFailed"] != true
            && reply["afterSnapshot"]["documentId"] == target["documentId"]
            && saved["target"] == *target && saved["outcome"] == "completed"
            && saved["operationId"] == format!("{id}:checkpoint")
            && saved["cancelled"] != true && saved["outcomeUnknown"] != true
            && saved["writeBlocked"] != true && saved["inspectionFailed"] != true
    }

    fn record_mutation_reply(
        store: &mut Store, scope: &mut Scope, id: &str, digest: &str, reply: &Value,
    ) -> Result<(), String> {
        match reply["outcome"].as_str() {
            // The caller still has to validate the target, checkpoint or artifact.
            Some("completed" | "unknown") => {}
            Some("rejected") => scope.pending = None,
            _ => return Err(UNKNOWN.into()),
        }
        store.save(scope, Some((id, digest, Some(reply))))
    }
    // This discriminant belongs to the private Rust transport contract. Tool
    // output and model text never enter this branch or grant dispatch authority.
    fn transport_failure(id: &str, target: Option<&Value>, error: String) -> Value {
        if error.starts_with("NATIVE_EXECUTION_OUTCOME_UNKNOWN:") {
            json!({"outcome":"unknown","operationId":id,"target":target,"error":{"code":"RHINO_OUTCOME_UNKNOWN","message":error}})
        } else {
            json!({"outcome":"rejected","operationId":id,"target":target,"toolsNotDispatched":true,"error":{"code":"RHINO_NOT_DISPATCHED","message":error}})
        }
    }
    // v10.1.22 stored the router's original JSON envelope. Read only a
    // terminal startup_timeout, never generic tool output or model text.
    fn legacy_spawn_timeout(reply: &Value) -> Option<Value> {
        if reply["receivedTerminalReceipt"] != true
            || reply.pointer("/result/content/0/type")?.as_str()? != "text"
        {
            return None;
        }
        let text = reply.pointer("/result/content/0/text")?.as_str()?;
        if text.len() > 16 * 1024 {
            return None;
        }
        let body: Value = serde_json::from_str(text).ok()?;
        (body["error"]["code"] == "startup_timeout").then_some(body)
    }
    // Mirror startupDiagnostic in rhino-native-mcp.mjs. Never echo paths,
    // process IDs or other router text. Ambiguous matches stay unclassified.
    fn legacy_startup_diagnostic(message: &str) -> Option<&'static str> {
        let mut matches = [
            (message.contains("exited with code ") && message.contains(" before binding port "), "exited_before_bind"),
            (message.contains("is running but never created a main window"), "window_not_ready"),
            (message.contains("has a main window but did not bind port "), "listener_not_ready"),
            (message.contains("was already being launched by another router but never became ready")
                || (message.contains("s for a sibling Rhino ") && message.contains(" to become ready but none did.")),
                "concurrent_launch"),
        ].into_iter().filter_map(|(matched, code)| matched.then_some(code));
        let code = matches.next()?;
        matches.next().is_none().then_some(code)
    }
    fn unconfirmed_spawn(reply: &Value) -> String {
        if reply["spawnFailure"] == "nuget_unavailable" {
            return "RHINO_OUTCOME_UNKNOWN: Rhino 已启动，但 Python 初始化时无法连接 NuGet。未派发建模。请检查网络代理和 Rhino 脚本环境，恢复后可以在本对话中请求重试。".to_string();
        }
        let legacy = legacy_spawn_timeout(reply);
        let reason = if reply["spawnFailure"] == "startup_timeout"
            || (reply["spawnFailure"].is_null() && legacy.is_some())
        {
            let diagnostic = reply["spawnDiagnostic"].as_str().or_else(|| {
                legacy.as_ref()?["error"]["message"].as_str().and_then(legacy_startup_diagnostic)
            });
            match diagnostic {
                Some("exited_before_bind") => "Rhino 进程在建模服务连接前退出。",
                Some("window_not_ready") => "Rhino 进程已在运行，但启动界面尚未就绪。",
                Some("listener_not_ready") => "Rhino 已创建窗口，但建模服务未监听。",
                Some("concurrent_launch") => "另一次 Rhino 启动尚未就绪。",
                _ => "Rhino 启动超时或提前退出，官方路由未能连接到建模服务。",
            }
        } else if reply["spawnFailure"] == "identity_unconfirmed" {
            "Rhino 已返回启动回执，但未能确认新实例和空白文档的身份。"
        } else {
            "未能确认 Rhino 独立草稿是否已启动。"
        };
        let detail = match (reply["spawnFailure"].as_str(), reply["spawnDiagnostic"].as_str()) {
            (Some("identity_unconfirmed"), Some("slot_missing")) => "未能读到新进程的服务端口。",
            (Some("identity_unconfirmed"), Some("probe_unavailable")) => "新进程未返回有效的文档身份。",
            (Some("identity_unconfirmed"), Some("endpoint_unstable")) => "新进程的连接未能连续两次保持一致。",
            (Some("identity_unconfirmed"), Some("identity_conflict")) => "新进程或文档的身份发生冲突。",
            (Some("identity_unconfirmed"), Some("document_occupied")) => "新文档已含有对象，已保留原内容。",
            _ => "",
        };
        let retry = if reply["outcome"] == "unknown" {
            "处理后可在本对话中请求重试。确认前不会再次启动。"
        } else {
            "尚未收到启动回执，当前对话不会重复启动。请先检查原进程，再决定是否新建对话。"
        };
        format!("RHINO_OUTCOME_UNKNOWN: {reason}{detail}本轮未派发建模。请检查是否有插件报错、许可或更新弹窗，或查看插件状态（_MCPStatus）。{retry}")
    }
    fn prepare_failure(existing: bool, reply: &Value) -> String {
        if reply["outcome"] != "rejected" {
            if !existing && reply["spawnFailure"].is_string() { return unconfirmed_spawn(reply); }
            return UNKNOWN.into();
        }
        let reason = match reply["error"]["code"].as_str() {
            Some("RHINO_MCP_SLOT_LIST_FAILED") => "启动前无法读取 Rhino 实例列表，请检查官方 MCP 路由是否可用。",
            Some("RHINO_MCP_PREPARATION_CANCELLED") => "准备 Rhino 时已取消。",
            Some("RHINO_MCP_RHINO_NOT_INSTALLED") => "未找到所选版本的 Rhino，请检查安装路径。",
            Some("RHINO_MCP_ENDPOINT_CHANGED") => "原 Rhino 实例已退出或连接地址已变化。请先检查原文件，如需切换目标请新建对话。",
            Some("RHINO_MCP_DOCUMENT_CHANGED") => "Rhino 进程或当前文档已变化，请回到原文档。",
            Some("RHINO_MCP_OWNERSHIP_UNPROVEN") => "无法确认原草稿归属，请先检查并保存原文档，如需切换目标请新建对话。",
            Some("RHINO_MCP_UNRESOLVED_WRITE") => "原 Rhino 操作尚未确认，请保留原文档并检查工作件。",
            Some("RHINO_MCP_DRAFT_CHANGED" | "RHINO_MCP_READY_TARGET_CHANGED") => "原 Rhino 草稿已发生变化，请检查原文档。",
            Some("RHINO_NOT_DISPATCHED") => "当前连接、账户或任务状态发生变化，启动请求未发送。",
            Some("RHINO_MCP_NUGET_UNAVAILABLE") => "Rhino 初始化 Python 时无法连接 NuGet。请检查网络代理和 Rhino 脚本环境，保持原文档打开后重试。",
            Some("RHINO_MCP_IDENTITY_UNAVAILABLE") => "无法读取原 Rhino 实例和文档身份，请检查窗口提示及 RhinoAI 插件，保持原文档打开后在此会话重试。",
            _ => "未能核实 Rhino 实例及文档身份。",
        };
        if existing {
            format!("RHINO_TARGET_LOST: {reason}旧文件和绑定已保留，不会自动换实例。")
        } else {
            format!("RHINO_PREPARATION_REJECTED: {reason}尚未派发建模操作。")
        }
    }
    fn pending_spawn_key(scope: &Scope) -> Option<(String, String)> {
        let pending = scope.pending.as_ref()?;
        let id = format!("spawn-{}", scope.session_key);
        let digest = hash(&id);
        if scope.mode != "draft" || scope.closed || scope.target.is_some() || scope.has_checkpoint
            || pending["action"] != "spawnDraft" || pending["operationId"] != id || pending["digest"] != digest
        {
            return None;
        }
        Some((id, digest))
    }

    // Inspection never opens Store (which can create files), starts a client,
    // or treats an in-flight operation without a receipt as a failed launch.
    fn inspect_startup_failure(scope: &Scope, db: &Connection) -> Option<(String, bool)> {
        if direct::recorded_missing_install(scope, db) {
            return Some((direct::UNAVAILABLE.to_owned(), true));
        }
        let (id, digest) = pending_spawn_key(scope)?;
        let raw: String = db.query_row(
            "SELECT receipt FROM operations WHERE id=?1 AND digest=?2
             AND length(CAST(receipt AS BLOB)) BETWEEN 1 AND ?3",
            params![&id, &digest, MAX_RECEIPT as i64],
            |row| row.get(0),
        ).ok()?;
        let reply: Value = serde_json::from_str(&raw).ok()?;
        if reply["outcome"] != "unknown"
            || reply.get("operationId").is_some_and(|value| value.as_str() != Some(id.as_str()))
            || reply.get("sessionKey").is_some_and(|value| value.as_str() != Some(scope.session_key.as_str()))
            || reply.get("mode").is_some_and(|value| value.as_str() != Some("draft"))
        {
            return None;
        }
        Some((unconfirmed_spawn(&reply), scope.origin_spawn.is_none() && direct::terminal_launch_failure(&reply)))
    }

    fn inspect_session(
        directory: &Path, account: &str, conversation: &str, workspace: &str, key: &str,
    ) -> Result<Value, String> {
        let inspected = read_directory(directory, |scope, db| -> Result<Value, String> {
            if scope.version != 1 || scope.account_id != account || scope.conversation_id != conversation
                || scope.workspace_id != workspace || scope.session_key != key
            {
                return Err("Rhino 会话所有者不匹配".into());
            }
            let mut status = json!({"accountId":account,"mode":scope.mode,"target":scope.target,
                "originSpawn":scope.origin_spawn,"pending":scope.pending,
                "hasExistingRevision":scope.has_checkpoint,"closed":scope.closed});
            if let Some((message, eligible)) = inspect_startup_failure(&scope, db) {
                status["direct3dmAvailable"] = json!(eligible);
                status["startupFailure"] = json!(message);
                status["originSpawn"] = Value::Null;
            }
            Ok(status)
        })?;
        inspected.unwrap_or_else(|| Ok(json!({"accountId":account,"mode":null,"target":null,
            "pending":null,"hasExistingRevision":false,"closed":false})))
    }

    // A crash or transient probe failure can leave a completed spawn awaiting
    // bindTarget. Read its exact receipt, never call spawnDraft again. No other
    // pending operation may use this path, even if it has a terminal receipt.
    fn pending_spawn_for_recheck(scope: &Scope, store: &Store) -> Result<Value, String> {
        let (id, digest) = pending_spawn_key(scope).ok_or(UNKNOWN)?;
        let reply = match store.receipt(&id, &digest) {
            Ok(Some(receipt)) => receipt,
            Ok(None) => return Err(unconfirmed_spawn(&Value::Null)),
            Err(error) if error == UNKNOWN => return Err(unconfirmed_spawn(&Value::Null)),
            Err(error) => return Err(error),
        };
        if reply["outcome"] == "unknown" {
            return Err(unconfirmed_spawn(&reply));
        }
        let proof = scope.origin_spawn.as_ref().ok_or(UNKNOWN)?;
        let target = &reply["target"];
        if reply["outcome"] != "completed" || reply["operationId"] != id
            || reply["sessionKey"] != scope.session_key || reply["mode"] != "draft"
            || !reply["error"].is_null() || reply["writeBlocked"] == true
            || reply["inspectionFailed"] == true || reply["resultOmitted"] == true
            || reply["identity"]["documentModified"] != false || reply["identity"]["documentPath"] != ""
            || reply["identity"]["objectCount"] != 0 || reply["birthProof"] != *proof
            || proof["v"] != 1 || proof["pregrant"] != false || proof["spawnOperationId"] != id
            || proof["pid"] != target["pid"] || proof["version"] != target["version"]
            || proof["processToken"] != target["processToken"]
            || target_valid(target, Some(&reply["identity"]), "draft", scope.major).is_err()
        {
            return Err(UNKNOWN.into());
        }
        Ok(reply)
    }
    fn confirm_spawn_binding(spawn: &Value, bound: &Value) -> Result<(), String> {
        if bound["outcome"] != "completed" {
            return Err(prepare_failure(false, bound));
        }
        if bound["target"] != spawn["target"] || bound["birthProof"] != spawn["birthProof"]
            || bound["identity"]["objectCount"] != 0 || bound["identity"] != spawn["identity"]
            || bound["identity"]["documentPath"] != "" || bound["identity"]["documentModified"] != false
        {
            return Err("RHINO_TARGET_LOST: 新建的 Rhino 实例或空白文档已变化，未派发建模操作。".into());
        }
        Ok(())
    }
    fn matching_name(identity: &Value, wanted: Option<&str>) -> Result<(), String> {
        let Some(wanted) = wanted else { return Ok(()) };
        if wanted.is_empty() || wanted.len() > 255 || wanted.contains(['/', '\\']) {
            return Err("请使用明确的 Rhino 文件名".into());
        }
        let name = identity["documentName"].as_str().unwrap_or_default();
        let path_name = identity["documentPath"]
            .as_str()
            .and_then(|path| Path::new(path).file_name())
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        if name.to_lowercase() != wanted.to_lowercase()
            && path_name.to_lowercase() != wanted.to_lowercase()
        {
            return Err("指定 Rhino 文件与当前官方文档不匹配，未派发建模".into());
        }
        Ok(())
    }
    // A script remains a write-capable operation. The only exception to saving
    // a checkpoint is a verified no-geometry result on a new independent draft.
    fn unchanged_empty_draft(directory: &Path, scope: &Scope, id: &str, reply: &Value) -> bool {
        let Some(target) = &scope.target else { return false };
        let before = &reply["beforeSnapshot"];
        if scope.mode != "draft" || scope.closed || scope.has_checkpoint
            || target_valid(target, None, "draft", scope.major).is_err()
            || reply["target"] != *target || reply["operationId"] != id
            || reply["toolOutcome"] != "completed" || reply["inspectionFailed"] == true
            || reply["writeBlocked"] == true || reply["resultOmitted"] == true
            || !reply["result"]["content"].as_array().is_some_and(|a| !a.is_empty())
            || !reply["files"].is_null() || !reply["readback"].is_null()
            || !reply["checkpoint"]["files"].is_null() || !reply["checkpoint"]["readback"].is_null()
            || *before != reply["afterSnapshot"] || before["version"] != 1
            || before["documentId"] != target["documentId"] || before["readOnly"] != true
            || before["documentChanged"] != false || before["objectCount"] != 0
            || !before["objects"].as_array().is_some_and(Vec::is_empty)
            || !before["units"].as_str().is_some_and(valid_id)
            || !before["tolerance"].as_f64().is_some_and(|v| v.is_finite() && v > 0.0)
        {
            return false;
        }
        // An on-disk working copy (including an unexpected link or an access
        // error) disqualifies the exception even if the journal has no revision.
        let workpiece = directory.join("workpiece");
        let Ok(_guard) = paths::lock_directories(&workpiece, false) else { return false };
        matches!(fs::symlink_metadata(workpiece.join("working.3dm")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    }

    // Match only the fixed host checkpoint program's explicit Write3dmFile
    // failure. Neither user script stdout nor a missing/late reply is proof.
    fn empty_write_rejected(id: &str, reply: &Value) -> bool {
        let cp = &reply["checkpoint"];
        if cp["operationId"] != format!("{id}:checkpoint") || cp["target"] != reply["target"]
            || cp["checkpointFailed"] != true || cp["toolOutcome"] != "completed"
            || cp["error"]["code"] != "RHINO_MCP_CHECKPOINT_FAILED"
        {
            return false;
        }
        let Some(text) = cp["receipt"]["content"][0]["text"].as_str() else { return false };
        serde_json::from_str::<Value>(text).is_ok_and(|body| {
            body["payload"]["error"] == "Failed"
                && body["payload"]["message"] == "The independent Rhino checkpoint could not be written."
        })
    }

    fn checkpoint_not_required(directory: &Path, scope: &Scope, name: &str, id: &str, reply: &Value) -> bool {
        let cp = &reply["checkpoint"];
        name == "run_python" && reply["outcome"] == "completed" && reply["error"].is_null()
            && cp["outcome"] == "not_required" && cp["reason"] == "unchanged_empty_draft"
            && cp["beforeModified"] == false && cp["afterModified"] == false
            && cp["error"].is_null() && cp["checkpointFailed"] != true
            && unchanged_empty_draft(directory, scope, id, reply)
    }

    // A previous adapter classified an explicit refusal to save an empty draft
    // as an unknown write. Only the original scope and matching target lease
    // can recover that terminal fact; never resubmit the script.
    struct EmptyDraftRecovery {
        id: String,
        digest: String,
        receipt: Value,
    }

    impl EmptyDraftRecovery {
        fn load(directory: &Path, scope: &Scope, store: &Store, lease: &TargetLease) -> Result<Self, String> {
            let owner = lease.store.load()?.ok_or(UNKNOWN)?;
            let pending = scope.pending.as_ref().ok_or(UNKNOWN)?;
            let original = owner.pending.as_ref().ok_or(UNKNOWN)?;
            let id = pending["operationId"].as_str().ok_or(UNKNOWN)?;
            let digest = original["digest"].as_str().ok_or(UNKNOWN)?;
            let target = scope.target.as_ref().ok_or(UNKNOWN)?;
            let birth = scope.origin_spawn.as_ref().ok_or(UNKNOWN)?;
            if owner.version != scope.version || owner.session_key != scope.session_key
                || owner.account_id != scope.account_id || owner.conversation_id != scope.conversation_id
                || owner.workspace_id != scope.workspace_id || owner.target != scope.target
                || owner.mode != scope.mode || owner.major != scope.major || owner.closed || owner.has_checkpoint
                || owner.origin_spawn != scope.origin_spawn || birth["v"] != 1 || birth["pregrant"] != false
                || birth["pid"] != target["pid"] || birth["processToken"] != target["processToken"]
                || birth["spawnOperationId"] != format!("spawn-{}", scope.session_key)
                || pending["action"] != "checkpoint" || original["action"] != "call"
                || original["name"] != "run_python" || original["operationId"] != id
                || (!pending["digest"].is_null() && pending["digest"] != digest)
                || (!pending["name"].is_null() && pending["name"] != "run_python")
            {
                return Err(UNKNOWN.into());
            }
            let receipt = store.receipt(id, digest)?.ok_or(UNKNOWN)?;
            if receipt["outcome"] != "unknown" || receipt["adapterOutcome"] != "completed"
                || receipt["error"]["code"] != "RHINO_CHECKPOINT_UNCONFIRMED"
                || receipt["checkpoint"]["outcome"] != "unknown"
                || !empty_write_rejected(id, &receipt)
                || !unchanged_empty_draft(directory, scope, id, &receipt)
            {
                return Err(UNKNOWN.into());
            }
            Ok(Self { id: id.to_owned(), digest: digest.to_owned(), receipt })
        }

        fn settle(mut self, directory: &Path, scope: &mut Scope, store: &mut Store,
                  lease: &mut TargetLease, binding: &Value) -> Result<(), String> {
            let identity = &binding["identity"];
            if binding["outcome"] != "completed" || binding["recoveredEmptyDraft"] != true
                || scope.origin_spawn.as_ref() != binding.get("birthProof")
                || binding["target"] != self.receipt["target"]
                || target_valid(&binding["target"], Some(identity), "draft", scope.major).is_err()
                || identity["processToken"] != binding["target"]["processToken"]
                || identity["objectCount"] != 0 || identity["documentModified"] != false
                || identity["documentPath"] != ""
                || !unchanged_empty_draft(directory, scope, &self.id, &self.receipt)
            {
                return Err(UNKNOWN.into());
            }
            let receipt = &mut self.receipt;
            receipt["checkpointReconciliation"] = json!({
                "priorOutcome":receipt["outcome"], "priorError":receipt["error"],
                "priorCheckpoint":receipt["checkpoint"], "originalPending":scope.pending,
                "saved":false, "replayed":false
            });
            receipt.as_object_mut().ok_or(UNKNOWN)?.remove("error");
            receipt["outcome"] = json!("completed");
            receipt["checkpoint"] = json!({"outcome":"not_required","reason":"unchanged_empty_draft"});
            scope.pending = None;
            // Local commit first. TargetLease::open_at can finish settlement
            // after a crash between the two journal commits.
            store.save(scope, Some((&self.id, &self.digest, Some(receipt))))?;
            lease.settle(scope, &self.id)
        }
    }

    // Only the bound, host-generated checkpoint can explain a missing proof.
    // Never forward script stdout, arbitrary exception text or file paths.
    fn checkpoint_failure_reason(reply: &Value) -> Option<String> {
        let id = reply["operationId"].as_str().filter(|id| valid_id(id))?;
        if reply["outcome"] != "completed" || !reply["target"].is_object() {
            return None;
        }
        let cp = if id.starts_with("export-") && reply["checkpoint"].is_null() {
            reply
        } else {
            let cp = &reply["checkpoint"];
            if cp["operationId"] != format!("{id}:checkpoint") || cp["target"] != reply["target"] {
                return None;
            }
            cp
        };
        if cp["outcome"] != "completed" || cp["toolOutcome"] != "completed"
            || cp["checkpointFailed"] != true || cp["error"]["code"] != "RHINO_MCP_CHECKPOINT_FAILED"
        {
            return None;
        }
        let [block] = cp["receipt"]["content"].as_array()?.as_slice() else { return None };
        let text = block["text"].as_str()?;
        if block["type"] != "text" || text.len() > 2048 {
            return None;
        }
        let body: Value = serde_json::from_str(text).ok()?;
        if body["payload"]["error"] != "Failed" {
            return None;
        }
        const DIFFERENT: &str = "Native checkpoint geometry differs from the bound document.";
        let message = body["payload"]["message"].as_str()?;
        let issue = match message {
            DIFFERENT => "几何",
            "A checkpoint geometry type changed during readback." => "几何类型",
            "Checkpoint units changed during readback." => "模型单位",
            "Checkpoint object attributes changed during readback (name)." => "对象名称",
            "Checkpoint object attributes changed during readback (layer)." => "对象图层",
            "Checkpoint object attributes changed during readback (material)." => "对象材质",
            "The independent Rhino checkpoint could not be written." =>
                return Some("Rhino 无法写入独立的 3DM 草稿。".into()),
            "The independent checkpoint could not be read back." =>
                return Some("Rhino 无法重新读取独立的 3DM 草稿。".into()),
            _ => {
                let (number, kind) = message.strip_prefix(DIFFERENT)?.strip_prefix(" Object #")?
                    .strip_suffix(").")?.split_once(" (")?;
                let index = number.parse::<u16>().ok()?;
                if !(1..=5000).contains(&index) || number != index.to_string()
                    || !matches!(kind, "Brep" | "SubD" | "Mesh" | "NurbsSurface" | "Extrusion"
                        | "NurbsCurve" | "Point" | "Surface" | "Curve" | "PolyCurve" | "PolylineCurve")
                {
                    return None;
                }
                return Some(format!("Rhino 草稿重读时，第 {index} 个对象（{kind}）的几何与原文档不一致。"));
            }
        };
        Some(format!("Rhino 草稿重读时，{issue}与原文档不一致。"))
    }

    fn checkpoint_file<'a>(directory: &Path, reply: &'a Value) -> Result<(PathBuf, &'a Value), String> {
        if reply["readback"]["verified"] != true {
            return Err(checkpoint_failure_reason(reply)
                .unwrap_or_else(|| "Rhino 保存缺少实际 3DM 重读证据".into()));
        }
        let files = reply["files"]
            .as_array()
            .filter(|files| files.len() == 1)
            .ok_or("Rhino 保存文件回执无效")?;
        let expected = directory.join("workpiece/working.3dm");
        if Path::new(files[0]["path"].as_str().ok_or("Rhino 保存路径缺失")?) != expected
            || files[0]["format"] != "3dm"
        {
            return Err("Rhino 保存路径不是本会话工作件".into());
        }
        Ok((expected, &files[0]))
    }
    // Keep the diagnostic codes independent of the UI text. Review and the
    // original save must inspect the same pinned file using the same checks.
    enum CheckpointError {
        Unavailable(String),
        Empty,
        Oversize(u64),
        InvalidSize(u64),
        SizeMismatch { actual: u64, reported: u64 },
        HashMismatch,
    }
    impl From<String> for CheckpointError {
        fn from(reason: String) -> Self {
            Self::Unavailable(reason)
        }
    }
    fn model_signature(input: &mut File) -> Result<(u64, String), CheckpointError> {
        let length = input.metadata().map_err(|e| e.to_string())?.len();
        if length == 0 {
            return Err(CheckpointError::Empty);
        }
        if length > MAX_MODEL_BYTES {
            return Err(CheckpointError::Oversize(length));
        }
        let mut digest = Sha256::new();
        input.rewind().map_err(|e| e.to_string())?;
        if std::io::copy(input, &mut digest).map_err(|e| e.to_string())? != length {
            return Err(CheckpointError::Unavailable("Rhino 保存文件读取不完整".into()));
        }
        Ok((length, format!("{:x}", digest.finalize())))
    }
    fn check_checkpoint(directory: &Path, reply: &Value) -> Result<File, CheckpointError> {
        let (expected, file) = checkpoint_file(directory, reply)?;
        let parent = expected.parent().ok_or_else(|| String::from("工作件路径无效"))?;
        let _directories = paths::lock_directories(parent, false)?;
        let mut input = paths::open_result_file(&expected)?;
        let (length, digest) = model_signature(&mut input)?;
        let reported = file["size"].as_u64().ok_or(CheckpointError::InvalidSize(length))?;
        if reported != length {
            return Err(CheckpointError::SizeMismatch { actual: length, reported });
        }
        if file["id"].as_str() != Some(digest.as_str()) {
            return Err(CheckpointError::HashMismatch);
        }
        Ok(input)
    }
    fn verify_checkpoint(directory: &Path, reply: &Value) -> Result<File, String> {
        check_checkpoint(directory, reply).map_err(checkpoint_message)
    }
    fn checkpoint_message(error: CheckpointError) -> String {
        match error {
            CheckpointError::Unavailable(reason) => reason,
            CheckpointError::Empty => "Rhino 草稿文件为 0 字节，请检查磁盘剩余空间。".into(),
            CheckpointError::Oversize(length) => format!(
                "Rhino 草稿文件为 {length} 字节，超过 {} MiB 上限。", MAX_MODEL_BYTES / (1024 * 1024)
            ),
            CheckpointError::InvalidSize(length) => format!(
                "Rhino 草稿回执中的文件大小缺失或无效，磁盘文件为 {length} 字节。"
            ),
            CheckpointError::SizeMismatch { actual, reported } => format!(
                "Rhino 草稿大小不一致，回执为 {reported} 字节，磁盘文件为 {actual} 字节。"
            ),
            CheckpointError::HashMismatch => "Rhino 保存文件 SHA256 不匹配".into(),
        }
    }
    // The launch port may have changed during bootstrap. Match the final
    // granted endpoint in both journals and the original spawn receipt.
    fn settled_draft(scope: &Scope, store: &Store, lease: &TargetLease) -> Option<Value> {
        if scope.pending.is_some() || lease.store.load().ok()??.pending.is_some() {
            return None;
        }
        draft_origin(scope, store, lease)
    }

    fn draft_origin(scope: &Scope, store: &Store, lease: &TargetLease) -> Option<Value> {
        if !scope.has_checkpoint { return None; }
        matching_draft_origin(scope, store, lease)
    }

    // A first checkpoint can have failed verification. Its origin still has
    // to match both journals before checking the pending operation itself.
    fn matching_draft_origin(scope: &Scope, store: &Store, lease: &TargetLease) -> Option<Value> {
        let target = scope.target.as_ref()?;
        let owner = lease.store.load().ok()??;
        let birth = scope.origin_spawn.as_ref()?;
        if scope.mode != "draft" || scope.closed
            || owner.closed || owner.version != scope.version
            || owner.session_key != scope.session_key || owner.account_id != scope.account_id
            || owner.conversation_id != scope.conversation_id || owner.workspace_id != scope.workspace_id
            || owner.mode != scope.mode || owner.major != scope.major || owner.target != scope.target
            || owner.origin_spawn != scope.origin_spawn || birth["pregrant"] != false
            || target_valid(target, None, "draft", scope.major).is_err()
        {
            return None;
        }
        let spawn_id = format!("spawn-{}", scope.session_key);
        let spawn = store.receipt(&spawn_id, &hash(&spawn_id)).ok()??;
        if spawn["outcome"] != "completed" || spawn["operationId"] != spawn_id
            || spawn["target"] != *target || spawn["birthProof"] != *birth
            || birth["spawnOperationId"] != spawn_id || birth["pid"] != target["pid"]
            || birth["processToken"] != target["processToken"]
        {
            return None;
        }
        Some(spawn)
    }

    mod inventory_recovery {
        include!("rhino_draft_inventory.rs");
    }

    fn latest_draft_checkpoint(store: &Store) -> Option<(String, Value)> {
        // Ignore subsequent reads, never step over a later write/checkpoint.
        let (id, digest, raw): (String,String,String) = store.db.query_row(
            "SELECT id,digest,receipt FROM operations WHERE receipt IS NULL OR json_type(receipt,'$.checkpoint') IS NOT NULL
             OR json_type(receipt,'$.files') IS NOT NULL OR json_type(receipt,'$.beforeSnapshot') IS NOT NULL
             OR id GLOB 'export-*'
             ORDER BY rowid DESC LIMIT 1", [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).ok()?;
        let mut saved: Value = serde_json::from_str(&raw).ok()?;
        if saved.get("checkpointWarning").is_some() || saved["checkpoint"].get("hostFileView").is_some() || saved["checkpoint"].get("rhinoFileView").is_some() {
            let text: String = store.db.query_row(
                "SELECT value FROM events WHERE operation_id=?1 ORDER BY seq DESC LIMIT 1",
                [&id], |row| row.get(0)).ok()?;
            let event: Value = serde_json::from_str(&text).ok()?;
            if event["outcome"] != "completed" || event["digest"] != digest || event["receiptSha256"] != hash(&raw) {
                return None;
            }
        }
        if id.starts_with("export-") {
            // A failed local copy keeps the native checkpoint in operations. After
            // publication recover it only from the matching final journal event.
            let text: String = store.db.query_row(
                "SELECT value FROM events WHERE operation_id=?1 ORDER BY seq DESC LIMIT 1",
                [&id], |row| row.get(0)).ok()?;
            let mut event: Value = serde_json::from_str(&text).ok()?;
            if event["digest"] != digest || event["receiptSha256"] != hash(&raw)
                || hash(serde_json::to_vec(&saved["target"]).ok()?) != digest {
                return None;
            }
            if saved["source"] == "rhino" {
                // Older deliveries replaced the native receipt entirely. Keep
                // this distinct from either kind of confirmed checkpoint.
                if event.get("draftExport").is_none() {
                    return Some((id, saved));
                }
                let proof = event.get_mut("draftExport")?.take();
                if proof.get("hostFileView").is_some() || proof.get("rhinoFileView").is_some() || event.get("draftExportDigest").is_some() {
                    let encoded: String = store.db.query_row("SELECT json_extract(?1,'$.draftExport')", [&text], |row| row.get(0)).ok()?;
                    if event["draftExportDigest"] != hash(encoded) || !proof["hostFileView"].is_object() { return None; }
                }
                if proof["target"] != saved["target"] || saved["documentId"] != 0
                    || proof["readback"] != saved["readback"] {
                    return None;
                }
                saved = proof;
            } else if event["outcome"] != "completed" || event.get("draftExport").is_some() {
                return None;
            }
        }
        Some((id, saved))
    }

    // A legacy export left the SHA-256 of its complete native receipt in the
    // journal. The fixed checkpoint program emits the same payload for the
    // same document except for the new file's hash and size. Reconstruct that
    // receipt in memory only. Even one other differing byte rules out recovery.
    fn legacy_export_matches(
        prior: &Value, raw_readback: &str, operation: &str, session: &str,
        file_hash: &str, size: u64, expected: &Value,
    ) -> Option<()> {
        let mut proof = prior.clone();
        let old_hash = prior["files"][0]["id"].as_str()?;
        let old_size = prior["files"][0]["size"].as_u64()?;
        let text = prior["result"]["content"][0]["text"].as_str()?;
        if old_hash.len() != 64 || !old_hash.bytes().all(|b| b.is_ascii_hexdigit())
            || !text.contains("DRAWER_RHINO_CHECKPOINT_V1 ") || !text.contains(old_hash)
            || !raw_readback.starts_with('{') || raw_readback.len() > MAX_RECEIPT {
            return None;
        }
        proof["operationId"] = json!(operation);
        proof["sessionKey"] = json!(session);
        proof["files"][0]["id"] = json!(file_hash);
        proof["files"][0]["size"] = json!(size);
        proof["result"]["content"][0]["text"] = json!(text.replacen(old_hash, file_hash, 1)
            .replacen(&format!(": {old_size}}}]"), &format!(": {size}}}]"), 1));
        // Preserve the stored decimal spelling of areas, volumes and bounds
        // across JSON readers. No rounding or tolerance in the digest check.
        proof["readback"] = Value::Null;
        let body = serde_json::to_string(&proof).ok()?.replacen(
            "\"readback\":null", &format!("\"readback\":{raw_readback}"), 1);
        (expected.as_str()? == hash(body)).then_some(())
    }

    fn legacy_model_export(
        directory: &Path, scope: &Scope, store: &Store, id: &str, delivery: &Value,
    ) -> Option<(String, Value, File)> {
        let target = scope.target.as_ref()?;
        if delivery["target"] != *target || delivery["documentId"] != 0 || delivery["source"] != "rhino"
            || delivery["files"].as_array()?.len() != 1 || delivery["files"][0]["format"] != "3dm"
            || delivery["readback"]["verified"] != true || delivery["readback"]["objectCount"].as_u64()? == 0 {
            return None;
        }
        let digest = hash(serde_json::to_vec(target).ok()?);
        let mut events = store.db.prepare(
            "SELECT value FROM events WHERE operation_id=?1 ORDER BY seq LIMIT 4").ok()?;
        let history = events.query_map([id], |row| row.get::<_, String>(0)).ok()?
            .map(|row| serde_json::from_str::<Value>(&row.ok()?).ok()).collect::<Option<Vec<_>>>()?;
        if history.len() != 3 || history.iter().any(|event| event["digest"] != digest)
            || history[0]["outcome"] != "pending" || !history[0]["receiptSha256"].is_null()
            || history[1]["outcome"] != "completed" || history[2].get("outcome") != Some(&Value::Null) {
            return None;
        }
        // Walk back through confirmed observations only. Never cross another
        // export, attempted write, unknown result, missing event or new target.
        let mut stmt = store.db.prepare(
            "SELECT o.id,o.digest,o.receipt,json_extract(o.receipt,'$.checkpoint.readback'),
             (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq LIMIT 1),
             (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq DESC LIMIT 1)
             FROM operations o WHERE o.rowid < (SELECT rowid FROM operations WHERE id=?1)
             ORDER BY o.rowid DESC").ok()?;
        let mut rows = stmt.query([id]).ok()?;
        while let Some(row) = rows.next().ok()? {
            let key: String = row.get(0).ok()?;
            let digest: String = row.get(1).ok()?;
            let raw: String = row.get(2).ok()?;
            let first: Value = serde_json::from_str(&row.get::<_, String>(4).ok()?).ok()?;
            let last: Value = serde_json::from_str(&row.get::<_, String>(5).ok()?).ok()?;
            let prior: Value = serde_json::from_str(&raw).ok()?;
            if !key.starts_with("call-") || first["outcome"] != "pending" || first["digest"] != digest
                || last["outcome"] != "completed" || last["digest"] != digest || last["receiptSha256"] != hash(&raw)
                || prior["target"] != *target || prior["operationId"] != key || prior["sessionKey"] != scope.session_key
                || prior["mode"] != "draft" || prior["outcome"] != "completed" || !prior["error"].is_null()
                || prior["inspectionFailed"] == true || prior["writeBlocked"] == true || prior["resultOmitted"] == true {
                return None;
            }
            if geometry_read(first["tool"].as_str()?) {
                if prior.get("checkpoint").is_some() || prior.get("files").is_some()
                    || prior.get("beforeSnapshot").is_some() || prior.get("afterSnapshot").is_some() {
                    return None;
                }
                continue;
            }
            let cp = &prior["checkpoint"];
            let path = directory.join("workpiece/working.3dm");
            if cp["files"].as_array()?.len() != 1 || cp["files"][0]["format"] != "3dm"
                || Path::new(cp["files"][0]["path"].as_str()?) != path || cp["readback"] != delivery["readback"] {
                return None;
            }
            let mut input = paths::open_result_file(&path).ok()?;
            let size = input.metadata().ok()?.len();
            if size == 0 || size > MAX_MODEL_BYTES || delivery["files"][0]["size"] != size {
                return None;
            }
            let mut sha = Sha256::new();
            if std::io::copy(&mut input, &mut sha).ok()? != size { return None; }
            legacy_export_matches(cp, &row.get::<_, String>(3).ok()?, id, &scope.session_key,
                &format!("{:x}", sha.finalize()), size, &history[1]["receiptSha256"])?;
            return Some((key, prior, input));
        }
        None
    }

    // Reconnecting is not a write retry. Use the latest settled POST-state,
    // regardless of whether that script created geometry or just inspected it.
    // Hold the verified 3DM open while the router independently probes Rhino.
    fn saved_model_binding(directory: &Path, scope: &Scope, store: &Store, lease: &TargetLease)
        -> Option<(Value, File)>
    {
        let spawn = settled_draft(scope, store, lease)?;
        let target = &spawn["target"];
        let (id, saved) = latest_draft_checkpoint(store)?;
        let (id, saved, file) = if id.starts_with("export-") && saved["source"] == "rhino" {
            legacy_model_export(directory, scope, store, &id, &saved)?
        } else {
            let file = verify_checkpoint(directory, &saved).ok()?;
            (id, saved, file)
        };
        // Explicit exports are checkpoints themselves. Only tool calls have a
        // nested checkpoint and a separate toolOutcome.
        let export = id.starts_with("export-");
        let cp = if export { &saved } else { &saved["checkpoint"] };
        let source = &cp["sourceState"];
        let snapshot = &saved["afterSnapshot"];
        let read = &saved["readback"];
        let objects = snapshot["objects"].as_array()?;
        let inventory = read["objects"].as_array()?;
        if saved["operationId"] != id
            || export && (saved["sessionKey"] != scope.session_key || saved.get("checkpoint").is_some()
                || saved.get("toolOutcome").is_some() && saved["toolOutcome"] != "completed")
            || !export && (saved["toolOutcome"] != "completed" || cp["operationId"] != format!("{id}:checkpoint"))
            || [&saved, cp].iter().any(|r| r["outcome"] != "completed" || r["mode"] != "draft" || r["target"] != *target
                || !r["error"].is_null() || r["checkpointFailed"] == true || r["writeBlocked"] == true
                || r["inspectionFailed"] == true || r["reusedCompletedReceipt"] == true || r["resultOmitted"] == true
                || r["cancelled"] == true || r["outcomeUnknown"] == true)
            || source["pid"] != target["pid"] || source["processToken"] != target["processToken"]
            || source["documentId"] != target["documentId"] || source["pathPreserved"] != true
            || source["pathBefore"] != "" || source["pathAfter"] != "" || source["modifiedPreserved"] != true
            || !source["modifiedBefore"].is_boolean() || source["modifiedAfter"] != source["modifiedBefore"]
            || cp["files"] != saved["files"] || cp["readback"] != *read || read["verified"] != true
            || snapshot["documentId"] != target["documentId"] || snapshot["version"] != 1
            || snapshot["readOnly"] != true || snapshot["documentChanged"] != false
            || !valid_id(snapshot["units"].as_str()?) || snapshot["units"] != read["units"] || snapshot["tolerance"].as_f64()? <= 0.0
            || objects.is_empty() || objects.len() != inventory.len() || read["objectCount"] != objects.len()
            || snapshot["objectCount"] != objects.len()
        {
            return None;
        }
        let mut by_id = std::collections::HashMap::new();
        for item in inventory {
            if item["valid"] != true || by_id.insert(item["id"].as_str()?, item).is_some() { return None; }
        }
        for entity in objects {
            let key = entity["id"].as_str()?;
            let item = by_id.remove(key)?;
            if key.is_empty() || entity["valid"] != true || entity["fingerprint"].as_str()?.is_empty()
                || entity["name"] != item["name"] || entity["geometryType"].as_str()?.strip_prefix("Rhino.Geometry.")? != item["type"].as_str()?
            {
                return None;
            }
        }
        let mut proof = json!({"target":target,"snapshot":snapshot,"documentModified":source["modifiedAfter"]});
        inventory_recovery::resume_view(cp, &mut proof)?;
        Some((json!({"action":"bindTarget","target":target,"originSpawn":spawn["birthProof"],
            "savedModelDraft":proof}), file))
    }

    fn saved_empty_binding(directory: &Path, scope: &Scope, store: &Store, lease: &TargetLease)
        -> Option<(Value, File)>
    {
        let spawn = settled_draft(scope, store, lease)?;
        let target = scope.target.as_ref()?;
        let birth = scope.origin_spawn.as_ref()?;
        let (id, saved) = latest_draft_checkpoint(store)?;
        let cp = &saved["checkpoint"];
        let source = &cp["sourceState"];
        let snapshot = &saved["beforeSnapshot"];
        let read = &saved["readback"];
        if saved["operationId"] != id || saved["outcome"] != "completed" || saved["toolOutcome"] != "completed"
            || saved["target"] != *target || saved["writeBlocked"] == true || saved["inspectionFailed"] == true
            || saved["resultOmitted"] == true || cp["outcome"] != "completed" || cp["checkpointFailed"] == true
            || cp["operationId"] != format!("{id}:checkpoint") || cp["target"] != *target
            || source["pid"] != target["pid"] || source["processToken"] != target["processToken"]
            || source["documentId"] != target["documentId"] || !source["modifiedBefore"].is_boolean()
            || source["modifiedAfter"] != source["modifiedBefore"] || source["pathBefore"] != "" || source["pathAfter"] != ""
            || cp["files"] != saved["files"] || cp["readback"] != *read || read["objectCount"] != 0
            || !read["objects"].as_array().is_some_and(Vec::is_empty) || read["units"] != snapshot["units"]
            || *snapshot != saved["afterSnapshot"] || snapshot["documentId"] != target["documentId"]
            || snapshot["objectCount"] != 0 || snapshot["readOnly"] != true || snapshot["documentChanged"] != false
            || !snapshot["objects"].as_array().is_some_and(Vec::is_empty)
        {
            return None;
        }
        let mut draft = json!({"target":spawn["target"],"snapshot":snapshot});
        if source["modifiedBefore"] == true {
            // Reconnect only. This does not authorize a replay or manufacture a
            // retry receipt for a failure recorded by a previous app version.
            if saved["mode"] != "draft" || cp["mode"] != "draft" || source["modifiedPreserved"] != true
                || source["pathPreserved"] != true || !cp["error"].is_null() || !saved["error"].is_null()
                || saved["reusedCompletedReceipt"] == true || cp["resultOmitted"] == true || read["verified"] != true
                || !terminal_script_failure(&saved["result"], true)
            {
                return None;
            }
            let (_, layers) = checked_failure_history(store, target, &id, None, true)?;
            draft["modifiedLayerCount"] = json!(layers?);
        }
        let file = verify_checkpoint(directory, &saved).ok()?;
        Some((json!({"action":"bindTarget","target":target,"originSpawn":birth,"savedEmptyDraft":draft}), file))
    }

    fn repair_available(catalog: &Value, scope: &Scope, permission: HarnessPermission) -> bool {
        permission == HarnessPermission::Full && scope.mode == "draft"
            && catalog["outcome"] == "completed" && catalog["partialRepairVersion"] == 1
            && catalog["tools"].as_array().is_some_and(|ts| ts.iter().any(|t| t["name"] == "run_python"))
    }

    fn call_digest(name: &str, args: &Value, target: &Value, repair_of: Option<&str>, empty_retry: bool) -> Result<String, String> {
        let mut key = json!({"name":name,"args":args,"target":target});
        if let Some(id) = repair_of {
            key[if empty_retry { "emptyRetryOf" } else { "repairOf" }] = json!(id);
        }
        Ok(hash(serde_json::to_vec(&key).map_err(|e| e.to_string())?))
    }

    fn verified_repair_reply(reply: &Value, id: &str, target: &Value, empty_retry: bool) -> bool {
        let cp = &reply["checkpoint"];
        let verified = if empty_retry {
            let before = &reply["beforeSnapshot"];
            let after = &reply["afterSnapshot"];
            reply["emptyRetryVerified"] == true && before["objectCount"] == 0 && before["objects"] == json!([])
                && before["documentId"] == target["documentId"] && after["documentId"] == target["documentId"]
                && before["units"] == after["units"] && before["tolerance"] == after["tolerance"]
                && after["objectCount"].as_u64().is_some_and(|count| count > 0)
                && after["objectCount"] == cp["readback"]["objectCount"]
        } else {
            reply["repairVerified"] == true
        };
        verified && reply["target"] == *target && reply["mode"] == "draft"
            && reply["operationId"] == id && reply["toolOutcome"] == "completed" && reply["outcome"] == "completed"
            && reply["error"].is_null() && reply["resultOmitted"] != true && reply["result"]["isError"] != true
            && reply["result"]["content"].is_array() && cp["operationId"] == format!("{id}:checkpoint")
            && cp["target"] == *target && cp["outcome"] == "completed" && cp["checkpointFailed"] != true
            && cp["files"] == reply["files"] && cp["readback"] == reply["readback"]
            && cp["readback"]["verified"] == true
    }

    // The official router also reports a specific constructor failure without
    // isError. Only the exact isolated envelope qualifies, never script stdout.
    fn terminal_script_failure(result: &Value, empty_retry: bool) -> bool {
        if result["isError"] == true {
            return !empty_retry && result["content"].is_array();
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Envelope { payload: Failure }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Failure { error: String, message: String }
        let block = &result["content"][0];
        result.as_object().is_some_and(|o| o.len() == 1)
            && result["content"].as_array().is_some_and(|a| a.len() == 1)
            && block.as_object().is_some_and(|o| o.len() == 2) && block["type"] == "text"
            // Serde structs also accept positional JSON arrays. The protocol
            // here has two objects and fixed scalar values, never arrays.
            && block["text"].as_str().filter(|s| s.len() <= 1024 && !s.contains('['))
                .and_then(|s| serde_json::from_str::<Envelope>(s).ok()).is_some_and(|e| {
                    if e.payload.error != "Failed" { return false; }
                    if !empty_retry {
                        return e.payload.message == "Rhino.Geometry.Circle value cannot be converted to Rhino.Geometry.Plane in method Void .ctor(Rhino.Geometry.Plane, Double, Double)";
                    }
                    let ident = |s: &str| (1..=64).contains(&s.len())
                        && s.bytes().enumerate().all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || i > 0 && b.is_ascii_digit());
                    if let Some(name) = e.payload.message.strip_prefix("name '").and_then(|s| s.strip_suffix("' is not defined")) {
                        return ident(name);
                    }
                    e.payload.message.strip_prefix("type object '").and_then(|s| s.strip_suffix('\''))
                        .and_then(|s| s.split_once("' has no attribute '"))
                        .is_some_and(|(kind, member)| ident(kind) && ident(member))
                })
    }

    fn repair_snapshot<'a>(saved: &'a Value, target: &Value, id: &str, empty_retry: bool) -> Option<&'a Value> {
        let before = &saved["beforeSnapshot"];
        let after = &saved["afterSnapshot"];
        let cp = &saved["checkpoint"];
        let source = &cp["sourceState"];
        let read = &saved["readback"];
        let objects = after["objects"].as_array()?;
        let inventory = read["objects"].as_array()?;
        if saved["operationId"] != id || saved["mode"] != "draft" || saved["target"] != *target
            || saved["outcome"] != "completed" || saved["toolOutcome"] != "completed"
            || !saved["error"].is_null() || saved["writeBlocked"] == true || saved["inspectionFailed"] == true
            || saved["resultOmitted"] == true || saved["reusedCompletedReceipt"] == true
            || !empty_retry && saved["emptyDraftUnchanged"] == true || saved["repairVerified"] == true || saved["emptyRetryVerified"] == true
            || !terminal_script_failure(&saved["result"], empty_retry)
            || [before, after].iter().any(|s| s["version"] != 1 || s["documentId"] != target["documentId"]
                || s["readOnly"] != true || s["documentChanged"] != false)
            || before["objectCount"] != 0 || !before["objects"].as_array()?.is_empty()
            || !valid_id(after["units"].as_str()?) || before["units"] != after["units"]
            || after["tolerance"].as_f64()? <= 0.0 || before["tolerance"] != after["tolerance"]
            || after["objectCount"] != objects.len()
            || cp["outcome"] != "completed" || cp["mode"] != "draft" || cp["checkpointFailed"] == true
            || !cp["error"].is_null() || cp["resultOmitted"] == true || cp["target"] != *target
            || cp["operationId"] != format!("{id}:checkpoint") || cp["files"] != saved["files"]
            || source["pid"] != target["pid"] || source["processToken"] != target["processToken"]
            || source["documentId"] != target["documentId"] || source["pathPreserved"] != true
            || source["pathBefore"] != "" || source["pathAfter"] != "" || source["modifiedPreserved"] != true
            || !source["modifiedBefore"].is_boolean() || source["modifiedBefore"] != source["modifiedAfter"]
            || cp["readback"] != *read || read["verified"] != true || read["units"] != after["units"]
            || read["objectCount"] != after["objectCount"] || inventory.len() != objects.len()
        {
            return None;
        }
        // This only proves an empty geometry inventory. The failed command
        // may have created layers, setting the document's modified flag.
        if empty_retry {
            return (saved["emptyGeometryVerified"] == true && before == after && objects.is_empty()
                && saved["emptyGeometryLayerCount"].as_u64().is_some_and(|n| n > 0 && n <= u32::MAX as u64))
                .then_some(after);
        }
        if !(1..=100).contains(&objects.len()) { return None; }
        let mut ids = std::collections::HashSet::new();
        let point = |v: &Value| v.as_array().is_some_and(|xyz| xyz.len() == 3 && xyz.iter().all(Value::is_number));
        for item in objects {
            let id = item["id"].as_str()?;
            if id.len() != 36 || !id.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() }
            }) || id == "00000000-0000-0000-0000-000000000000" || !ids.insert(id.to_ascii_lowercase())
                || item["valid"] != true || item["isValid"] != true || item["bboxValid"] != true
                || item["geometryType"] != "Rhino.Geometry.Brep"
                || item["isSolid"] != true || item["solidOrientation"] != "Outward"
                || !point(&item["min"]) || !point(&item["max"]) || item["fingerprint"].as_str()?.is_empty()
                // The checkpoint program only measures closed Breps. Reject
                // other originals before dispatch, not after appending to them.
                || !inventory.iter().any(|obj| obj["id"] == id && obj["valid"] == true
                    && obj["closed"] == true && obj["volume"].as_f64().is_some_and(|n| n.is_finite() && n > 0.0))
            {
                return None;
            }
        }
        Some(after)
    }

    fn repair_read(tool: &str, saved: &Value, snapshot: &Value, layers: &mut Option<u64>) -> bool {
        let result = &saved["result"];
        let failed = |v: &Value| !v["error"].is_null() || v["isError"] == true;
        if !matches!(tool, "get_context" | "get_selection" | "list_objects" | "get_viewport_image")
            || failed(saved) || failed(result) || failed(&result["structuredContent"])
            || saved["inspectionFailed"] == true || saved["writeBlocked"] == true || saved["resultOmitted"] == true
            || saved["reusedCompletedReceipt"] == true || !saved["checkpoint"].is_null()
            || !saved["beforeSnapshot"].is_null() || !saved["afterSnapshot"].is_null()
        {
            return false;
        }
        let Some(blocks) = result["content"].as_array() else { return false };
        if blocks.is_empty() || tool == "get_context" && blocks.len() != 1 {
            return false;
        }
        blocks.iter().all(|block| {
            if tool == "get_viewport_image" && block["type"] == "image" {
                return block["data"].as_str().is_some_and(|data| !data.is_empty());
            }
            if block["type"] != "text" { return false; }
            let Some(body) = block["text"].as_str().and_then(|text| serde_json::from_str::<Value>(text).ok())
                else { return false };
            let doc = &body["payload"]["document"];
            if tool == "get_context" { *layers = doc["layerCount"].as_u64(); }
            (body.is_object() || body.is_array()) && !failed(&body) && !failed(&body["payload"])
                && !failed(&body["structuredContent"]) && !failed(doc)
                && (tool != "get_context" || doc["objectCount"] == snapshot["objectCount"]
                    && (doc.get("documentId").is_none() || doc["documentId"] == snapshot["documentId"]))
        })
    }

    // Verify the journal under both locks. A new write must have a different
    // script. Rebinding (no script) only restores a read-verified connection.
    fn checked_failure_history(store: &Store, target: &Value, id: &str, script: Option<&str>,
        empty_retry: bool) -> Option<(Value, Option<u64>)> {
        let mut query = store.db.prepare(
            "SELECT o.id,o.digest,o.receipt,
              (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq LIMIT 1),
              (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq DESC LIMIT 1)
             FROM operations o WHERE o.rowid >= (SELECT rowid FROM operations WHERE id=?1)
             ORDER BY o.rowid").ok()?;
        let mut rows = query.query([id]).ok()?;
        let mut failed: Option<Value> = None;
        let mut inspected = false;
        let mut observed_layers = None;
        while let Some(row) = rows.next().ok()? {
            let operation: String = row.get(0).ok()?;
            let digest: String = row.get(1).ok()?;
            let raw: String = row.get(2).ok()?;
            let first: Value = serde_json::from_str(&row.get::<_, String>(3).ok()?).ok()?;
            let last: Value = serde_json::from_str(&row.get::<_, String>(4).ok()?).ok()?;
            let saved: Value = serde_json::from_str(&raw).ok()?;
            if first["outcome"] != "pending" || first["digest"] != digest || last["digest"] != digest
                || last["outcome"] != "completed" || last["receiptSha256"] != hash(&raw)
                || saved["target"] != *target || saved["operationId"] != operation || saved["outcome"] != "completed"
            {
                return None;
            }
            if operation != id {
                let tool = first["tool"].as_str()?;
                let failure = failed.as_ref()?;
                let mut layers = None;
                if !repair_read(tool, &saved, &failure["afterSnapshot"], &mut layers) {
                    return None;
                }
                if empty_retry && tool == "get_context" {
                    let count = layers?;
                    if !(1..=u32::MAX as u64).contains(&count) || observed_layers.is_some_and(|n| n != count)
                        || (script.is_some() || failure.get("emptyGeometryLayerCount").is_some())
                            && failure["emptyGeometryLayerCount"] != count
                    {
                        return None;
                    }
                    observed_layers = Some(count);
                }
                inspected |= tool == "get_context";
                continue;
            }
            let previous = first["scriptHash"].as_str()?;
            if first["tool"] != "run_python" || first["repair"] != false || previous.len() != 64
                || previous == hash("") || script.is_some_and(|s| previous == hash(s.trim()) || s.trim().is_empty())
            {
                return None;
            }
            failed = Some(saved);
        }
        Some((failed.filter(|_| inspected)?, observed_layers))
    }

    fn repair_evidence(directory: &Path, scope: &Scope, store: &Store, lease: &TargetLease,
        original: &str, script: &str, empty_retry: bool) -> Option<Value> {
        let target = scope.target.as_ref()?;
        let id = format!("call-{}", hash(original));
        let (failed, _) = checked_failure_history(store, target, &id, Some(script), empty_retry)?;
        let snapshot = repair_snapshot(&failed, target, &id, empty_retry)?;
        if failed["checkpointWarning"]["hostVerified"] == false {
            // The adapter checks the snapshot again immediately before applying
            // a changed script. An unverified file cannot supply this proof.
            let binding = inventory_recovery::live_binding(scope, store, lease)?;
            if binding["savedModelDraft"]["snapshot"] != *snapshot { return None; }
        } else {
            settled_draft(scope, store, lease)?;
            drop(verify_checkpoint(directory, &failed).ok()?);
        }
        let mut evidence = json!({"operationId":id,"snapshot":snapshot});
        if empty_retry { evidence["layerCount"] = failed["emptyGeometryLayerCount"].clone(); }
        Some(evidence)
    }

    pub(crate) mod delivery {
        include!("rhino_draft_delivery.rs");
    }

    async fn finish_export(
        store: &mut Store,
        scope: &mut Scope,
        lease: &mut TargetLease,
        directory: &Path,
        (id, digest): (&str, &str),
        mut reply: Value,
        publish: impl std::ops::AsyncFnOnce(&Scope, File, &mut Value) -> Result<Value, String>,
    ) -> Result<Value, String> {
        if reply["outcome"] != "completed" {
            return Ok(reply);
        }
        // A previous failed publication retains the original completed MCP
        // receipt. Never reuse that ID to publish a later working.3dm.
        let Some(pending) = scope.pending.as_ref() else {
            return Err("Rhino 工作件已保存，上次导出未交付；请发起新的导出".into());
        };
        if pending["operationId"] != id || pending["digest"] != digest || pending["action"] != "exportModel" {
            return Err(UNKNOWN.into());
        }
        let input = match check_checkpoint(directory, &reply) {
            Ok(file) => file,
            Err(error) => {
                if inventory_recovery::retain_live(directory, scope, store, lease, id, digest, &mut reply, &error)? {
                    return Err(format!("{} 交付文件未核实。原文档仍可继续建模，不要重放已执行的脚本。", checkpoint_message(error)));
                }
                return Err(checkpoint_message(error));
            }
        };
        let count = reply["readback"]["objectCount"].as_u64().ok_or(UNKNOWN)?;
        // Only the local copy remains. An empty but verified checkpoint or a
        // destination error must not quarantine subsequent modeling commands.
        let delivery = if count == 0 {
            Err("Rhino 工作件为空，不能作为已完成模型交付".into())
        } else {
            publish(scope, input, &mut reply).await
        };
        scope.has_checkpoint = true;
        scope.pending = None;
        // Copy failure leaves the original working-file receipt intact. On
        // success never substitute the public path/id for working.3dm.
        let proof = if delivery.is_ok() && scope.mode == "draft" && reply["afterSnapshot"].is_object() {
            let mut checkpoint = reply;
            checkpoint.as_object_mut().ok_or(UNKNOWN)?.remove("result");
            Some(JournalFact::PublishedDraft(checkpoint))
        } else {
            None
        };
        store.save_event(scope, delivery.as_ref().ok().map(|value| (id, digest, Some(value))), proof)?;
        lease.settle(scope, id)?;
        delivery
    }
    fn export_delivery(
        app: &AppHandle,
        scope: &Scope,
        mut input: File,
        reply: &Value,
    ) -> Result<Value, String> {
        // Copy from the same pinned handle whose size and hash were verified.
        input.rewind().map_err(|e| e.to_string())?;
        let destination = crate::result_storage::chat_root(app)?
            .join(&scope.conversation_id)
            .join("rhino-official")
            .join(&scope.workspace_id);
        let _destination = paths::lock_revision_parent(&destination, true)?;
        let id = format!("{:032x}", rand::random::<u128>());
        let path = destination.join(format!("{id}.3dm"));
        let mut staged =
            tempfile::NamedTempFile::new_in(&destination).map_err(|e| e.to_string())?;
        let size = std::io::copy(&mut input, staged.as_file_mut()).map_err(|e| e.to_string())?;
        staged.as_file_mut().flush().map_err(|e| e.to_string())?;
        staged.as_file().sync_all().map_err(|e| e.to_string())?;
        input.rewind().map_err(|e| e.to_string())?;
        staged.as_file_mut().rewind().map_err(|e| e.to_string())?;
        let (mut original, mut copy) = (Sha256::new(), Sha256::new());
        std::io::copy(&mut input, &mut original).map_err(|e| e.to_string())?;
        std::io::copy(staged.as_file_mut(), &mut copy).map_err(|e| e.to_string())?;
        if original.finalize() != copy.finalize() {
            return Err("Rhino 模型交付副本校验失败".into());
        }
        staged
            .persist_noclobber(&path)
            .map_err(|e| e.error.to_string())?;
        Ok(
            json!({"source":"rhino","documentId":if scope.mode=="draft" {json!(0)}else{scope.target.as_ref().map(|target|target["documentId"].clone()).unwrap_or(Value::Null)},
            "target":scope.target,"files":[{"id":id,"name":"Rhino-model.3dm","path":path,"format":"3dm","mimeType":"model/vnd.rhino","size":size}],"readback":reply["readback"]}),
        )
    }

    pub(super) async fn execute(
        window: WebviewWindow,
        app: AppHandle,
        runtime: State<'_, AgentRuntimeState>,
        conversation: String,
        workspace: String,
        request: Value,
        expected: Option<String>,
    ) -> Result<Value, String> {
        validate_session(&window, &conversation)?;
        if !conversation
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        {
            return Err("Rhino 会话 ID 不能包含路径或特殊字符".into());
        }
        if !valid_id(&workspace)
            || workspace.len() > 128
            || !workspace
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
            || request.to_string().len() > 200 * 1024
        {
            return Err("Rhino 工作件请求无效".into());
        }
        let action = request["action"].as_str().ok_or("缺少 Rhino 操作")?;
        let diagnostic = action == "call" && request["name"].as_str().is_some_and(diagnostic_read);
        let account = automation_account_key(&app).await?;
        if expected
            .as_deref()
            .is_some_and(|expected| expected != account)
        {
            return Err("钱包账户已切换，Rhino 操作尚未发送".into());
        }
        let permission = desktop_harness_permission(
            window,
            app.clone(),
            runtime.clone(),
            conversation.clone(),
            None,
        )?;
        let base = hash(format!(
            "rhino-official-v1\0{account}\0{conversation}\0{workspace}"
        ));
        let root = crate::get_user_data_dir(&app)
            .join("rhino-official")
            .join(&account)
            .join(&base);
        let gate = scope_gate(&base)?;
        let _gate = if action == "reviewState" || action == "inspect" {
            gate.try_lock().map_err(|_| "Rhino 正在处理当前任务")?
        } else {
            gate.lock().await
        };
        let (mut directory, key) = restore::selected(&root, &base)?;
        if action == "reviewState" {
            require_keys(&request, &["action"])?;
            let (scope, mut facts) = read_directory(&directory, |scope, db| {
                review::read(scope, db, &directory, &account, &conversation, &workspace, &key)
            })?.ok_or("找不到此对话的 Rhino 工作件")??;
            if let Some(probe) = review::identity_request(&scope) {
                if let Ok(reply) = send(&app, &runtime, &scope, probe).await {
                    review::record_identity(&scope, &reply, &mut facts);
                }
            }
            if !crate::commands::license::cached_cloud_account_key_matches(&account) {
                return Err("钱包账户已切换，已停止返回 Rhino 状态".into());
            }
            return Ok(facts);
        }
        if action == "inspect" {
            require_keys(&request, &["action"])?;
            let status = inspect_session(&directory, &account, &conversation, &workspace, &key)?;
            if !crate::commands::license::cached_cloud_account_key_matches(&account) {
                return Err("钱包账户已切换，已停止返回 Rhino 状态".into());
            }
            return Ok(status);
        }
        let mut store = Store::open(directory.clone())?;
        if restore::selected(&root,&base)?.1 != key {
            return Err("Rhino 工作件已在另一进程中更新，请重试。".into());
        }
        let requested_mode = request["mode"].as_str().unwrap_or("draft");
        if !matches!(requested_mode, "draft" | "live") {
            return Err("未知的 Rhino 文档目标".into());
        }
        let loaded = store.load()?;
        if action == "direct3dm" && loaded.is_none() {
            return Err("没有此工作件的 Rhino 启动记录，不能切换到免启动建模".into());
        }
        let major = select_major(&request, loaded.as_ref(), default_candidate)?;
        let first_draft = loaded.is_none() && new_draft_request(&request);
        if loaded.is_none() && action == "prepare" && request["useExistingWorkspace"] == true {
            return Err("RHINO_WORKSPACE_NOT_FOUND: 原官方工作件绑定不存在；请导出旧草稿或明确新建工作件，不会静默重建".into());
        }
        let legacy = crate::result_storage::default_chat_root(&app)?
            .join(&conversation)
            .join("rhino")
            .join(&workspace);
        if loaded.is_none()
            && action == "prepare"
            && (legacy.join("kernel-binding.json").exists()
                || legacy.join("kernel-version").exists()
                || legacy.join("working.3dm").exists())
        {
            return Err("RHINO_LEGACY_DRAFT_READ_ONLY: 这份旧草稿保留在原目录，请检查或导出；新官方工作件必须使用新绑定".into());
        }
        let mut scope = loaded.unwrap_or(Scope {
            version: 1,
            account_id: account.clone(),
            conversation_id: conversation.clone(),
            workspace_id: workspace.clone(),
            session_key: key.clone(),
            mode: requested_mode.into(),
            major,
            target: None,
            origin_spawn: None,
            pending: None,
            has_checkpoint: false,
            closed: false,
        });
        if scope.version != 1
            || scope.account_id != account
            || scope.conversation_id != conversation
            || scope.workspace_id != workspace
            || scope.session_key != key
        {
            return Err("Rhino 会话所有者不匹配".into());
        }
        if action == "direct3dm" {
            require_keys(&request, &["action", "plan", "previous"])?;
            if permission == HarnessPermission::ReadOnly || expected.as_deref() != Some(&account)
                || !matches!(inspect_startup_failure(&scope, &store.db), Some((_, true)))
            {
                return Err("未确认独立 Rhino 启动失败或无写入权限，不能切换到免启动建模".into());
            }
            return direct::build(&app, &runtime, &scope, &request).await;
        }
        // Only a validated user turn may reopen a committed independent draft.
        // Reviews, incidental tool calls and named live documents never launch.
        let motion_plan=request.get("motionPlan");
        if let Some(plan)=motion_plan {
            if action!="playback" || request["animate"]!=true {return Err(playback::UNAVAILABLE.into());}
            playback::checked_tracks(plan)?;
        }
        let continuing = match action {
            "prepare" if request["useExistingWorkspace"] == true && requested_mode == "draft"
                && request.get("documentName").is_none()
                && (request.get("requestedMajor").is_none() || scope.major == major) => {
                require_keys(&request, &["action","mode","requestedMajor","useExistingWorkspace"])?;
                true
            }
            "playback" if request["animate"].is_boolean() && request["record"].is_boolean() => {
                require_keys(&request, &["action","animate","record","motionPlan"])?;
                true
            }
            "motionContext" => {
                require_keys(&request,&["action"])?;
                true
            }
            _ => false,
        };
        if continuing && scope.mode == "draft" && scope.pending.is_none() && scope.has_checkpoint
            && !scope.closed && permission == HarnessPermission::Full && expected.as_deref() == Some(&account)
            && scope.target.as_ref().is_some_and(restore::exited)
        {
            (directory,store,scope) = restore::recover(&app,&runtime,&root,&base,&directory,&mut store,&scope).await?;
        }
        if action == "playback" || action == "motionContext" {
            require_keys(&request, &["action", "animate", "record", "motionPlan"])?;
            if permission != HarnessPermission::Full || expected.as_deref() != Some(&account)
                || scope.closed
            {
                return Err("请在原对话中确认完全权限及 Rhino 文档绑定。".into());
            }
            let target = scope.target.as_ref().ok_or(playback::UNAVAILABLE)?;
            target_valid(target, None, &scope.mode, scope.major)?;
            // A terminal model write followed by a failed save can still be
            // displayed. Never resume an in-flight write or clear either lock.
            let lease = TargetLease::open(&app, target, &scope, &store, scope.pending.is_some())?;
            if scope.pending.is_some() {
                let owner = lease.store.load()?.ok_or(UNKNOWN)?;
                let (_, facts) = review::read(scope.clone(), &store.db, &directory, &account,
                    &conversation, &workspace, &scope.session_key)?;
                if owner.session_key != scope.session_key || owner.target != scope.target
                    || owner.pending.as_ref().map(|p| &p["operationId"]) != scope.pending.as_ref().map(|p| &p["operationId"])
                    || facts["checkpointUnconfirmed"] != true || !facts["afterObjectCount"].is_u64()
                {
                    return Err(UNKNOWN.into());
                }
            }
            if let Some(pinned) = inventory_recovery::pinned_resume(&directory,&scope,&store,&lease)? {
                client(&app,&runtime,&scope,&directory).await?;
                inventory_recovery::resume_pinned(&app,&runtime,&scope,pinned).await?;
            }
            let mut dispatch=json!({"action":action,"target":target});
            let mut response = if action=="motionContext" {
                let reply=send(&app,&runtime,&scope,dispatch).await?;
                playback::context(&scope,reply)?
            } else {
                let (Some(animate),Some(record))=(request["animate"].as_bool(),request["record"].as_bool())
                    else {return Err(playback::UNAVAILABLE.into());};
                dispatch["animate"]=json!(animate);
                dispatch["record"]=json!(record);
                if let Some(plan)=motion_plan {dispatch["motionPlan"]=plan.clone();}
                let reply = send(&app, &runtime, &scope, dispatch).await?;
                playback::result(&app, &scope, reply, animate, record,motion_plan).await?
            };
            if scope.session_key!=base {response["recoveredFromFile"]=json!(true);}
            if !crate::commands::license::cached_cloud_account_key_matches(&account) {
                return Err("钱包账户已切换，已停止返回 Rhino 结果。".into());
            }
            return Ok(response);
        }
        if action == "listTargets" {
            require_keys(&request, &["action", "requestedMajor"])?;
            if scope.pending.is_some() {
                client(&app, &runtime, &scope, &directory).await?;
                return send(&app, &runtime, &scope, json!({"action":"listSlots"})).await;
            }
            let mut selector = scope.clone();
            selector.mode = "live".into();
            selector.session_key = hash(format!("{}:selector", selector.session_key));
            if request.get("requestedMajor").is_some() {
                selector.major = major;
            }
            client(&app, &runtime, &selector, &directory).await?;
            return send(&app, &runtime, &selector, json!({"action":"listSlots"})).await;
        }
        if scope.closed {
            if action == "close" && scope.mode == "draft" && permission != HarnessPermission::ReadOnly {
                require_keys(&request, &["action"])?;
                let id = format!("close-{}", scope.session_key);
                if let Some(receipt) = store.receipt(&id, &hash(&id))? {
                    let _ = send(&app, &runtime, &scope, json!({"action":"dispose"})).await;
                    return Ok(receipt);
                }
            }
            return Err("Rhino 工作件已关闭；请新建独立工作件，原文件仍已保留".into());
        }
        if scope.mode == "live"
            && permission != HarnessPermission::Full
            && action != "catalog"
            && !diagnostic
        {
            return Err("操作当前 Rhino 文档需要完全权限".into());
        }
        if action == "prepare"
            && (scope.mode != requested_mode
                || request.get("requestedMajor").is_some() && scope.major != major
                || permission == HarnessPermission::ReadOnly)
        {
            return Err("请在新会话中选择建模目标并授予工作区权限；原草稿已保留".into());
        }
        let recover_checkpoint = action == "prepare" && permission == HarnessPermission::Full
            && request["useExistingWorkspace"] == true && scope.mode == "draft"
            && scope.target.is_some() && scope.origin_spawn.is_some()
            && scope.pending.as_ref().is_some_and(|p| p["action"] == "checkpoint");
        let recover_empty = recover_checkpoint && !scope.has_checkpoint;
        let recheck_spawn = if scope.pending.is_some() && action != "catalog" && !diagnostic && !recover_checkpoint {
            if action != "prepare" || request["useExistingWorkspace"] != true {
                return Err(UNKNOWN.into());
            }
            Some(pending_spawn_for_recheck(&scope, &store)?)
        } else { None };
        if action == "prepare" && direct::unbound_draft(&scope) {
            if direct::recorded_missing_install(&scope, &store.db) {
                return Err(direct::UNAVAILABLE.into());
            }
            if first_draft && crate::rhino_headless::installed_rhino_system(scope.major).is_none() {
                direct::record_missing_install(&mut store, &scope)?;
                return Err(direct::UNAVAILABLE.into());
            }
        }
        client(&app, &runtime, &scope, &directory).await?;
        if action == "prepare" {
            require_keys(
                &request,
                &[
                    "action",
                    "mode",
                    "selection",
                    "documentName",
                    "requestedMajor",
                    "useExistingWorkspace",
                ],
            )?;
            let mut prepare_lease = None;
            let mut live_revision = false;
            let mut recovery = None;
            let mut inventory = None;
            let reply = if let Some(target) = &scope.target {
                target_valid(target, None, &scope.mode, scope.major).map_err(|_| {
                    "RHINO_TARGET_LOST: 原工作件缺少有效进程身份；已保留旧文件，不会自动接管或重建"
                })?;
                let lease = TargetLease::open(&app, target, &scope, &store, recover_checkpoint)?;
                let mut binding = json!({"action":"bindTarget","target":target});
                if recover_checkpoint {
                    if let Some(plan) = inventory_recovery::Plan::load(&directory, &scope, &store, &lease) {
                        if plan.size_mismatch() && (!continuing || expected.as_deref() != Some(&account)) {
                            return Err(UNKNOWN.into());
                        }
                        binding = plan.binding(&scope);
                        inventory = Some(plan);
                    } else if recover_empty {
                        recovery = Some(EmptyDraftRecovery::load(&directory, &scope, &store, &lease)?);
                        binding["recoverEmptyDraft"] = json!(true);
                        binding["originSpawn"] = json!(&scope.origin_spawn);
                    } else {
                        return Err(UNKNOWN.into());
                    }
                }
                let mut bound = if let Some(request) = inventory_recovery::live_binding(&scope, &store, &lease) {
                    if !continuing || permission != HarnessPermission::Full || expected.as_deref() != Some(&account) {
                        return Err(UNKNOWN.into());
                    }
                    let bound = send(&app, &runtime, &scope, request.clone()).await?;
                    if !inventory_recovery::live_matches(&scope, &request["savedModelDraft"], &bound) {
                        return Err(prepare_failure(true, &bound));
                    }
                    live_revision = true;
                    bound
                } else if let Some(pinned) = inventory_recovery::pinned_resume(&directory,&scope,&store,&lease)? {
                    if !continuing || permission != HarnessPermission::Full || expected.as_deref() != Some(&account) {
                        return Err(UNKNOWN.into());
                    }
                    inventory_recovery::resume_pinned(&app,&runtime,&scope,pinned).await?
                } else {
                    send(&app, &runtime, &scope, binding).await?
                };
                if !recover_checkpoint && permission == HarnessPermission::Full && request["useExistingWorkspace"] == true
                    && bound["outcome"] == "rejected" && bound["toolsNotDispatched"] == true
                    && bound["error"]["code"] == "RHINO_MCP_OWNERSHIP_UNPROVEN"
                {
                    if let Some((resume, _file)) = saved_model_binding(&directory, &scope, &store, &lease) {
                        let model = &resume["savedModelDraft"];
                        let expected_count = model["snapshot"]["objectCount"].as_u64();
                        let modified = model["documentModified"].as_bool();
                        if model.get("verifyPublishedFile").is_some() && expected.as_deref() != Some(&account) {
                            return Err(UNKNOWN.into());
                        }
                        bound = send(&app, &runtime, &scope, resume.clone()).await?;
                        if !inventory_recovery::resume_verified(&scope, model, &bound)
                            || bound["resumedModelDraft"] != true || bound["identity"]["objectCount"].as_u64() != expected_count
                            || bound["identity"]["documentModified"].as_bool() != modified
                            || bound["identity"]["documentPath"] != "" || bound.get("birthProof") != scope.origin_spawn.as_ref()
                        {
                            return Err(prepare_failure(true, &bound));
                        }
                    } else if let Some((resume, _file)) = saved_empty_binding(&directory, &scope, &store, &lease) {
                        let expected_layers = resume["savedEmptyDraft"]["modifiedLayerCount"].as_u64();
                        bound = send(&app, &runtime, &scope, resume).await?;
                        if bound["resumedEmptyDraft"] != true || bound["identity"]["objectCount"] != 0
                            || bound["identity"]["documentModified"] != expected_layers.is_some()
                            || bound["resumedLayerCount"].as_u64() != expected_layers
                            || bound["identity"]["documentPath"] != ""
                            || bound.get("birthProof") != scope.origin_spawn.as_ref()
                        {
                            return Err(prepare_failure(true, &bound));
                        }
                    }
                }
                prepare_lease = Some(lease);
                bound
            } else if let Some(spawn) = recheck_spawn {
                spawn
            } else if scope.mode == "draft" {
                let id = format!("spawn-{}", scope.session_key);
                let digest = hash(&id);
                mutation(
                    &app,
                    &runtime,
                    &mut store,
                    &mut scope,
                    &id,
                    &digest,
                    json!({"action":"spawnDraft","operationId":id}),
                    None,
                )
                .await?
            } else {
                let listed = send(&app, &runtime, &scope, json!({"action":"listSlots"})).await?;
                let slots = listed["slots"]
                    .as_array()
                    .ok_or("无法读取官方 Rhino 实例列表")?;
                let candidates: Vec<_> = slots
                    .iter()
                    .filter(|slot| {
                        let selection = &request["selection"];
                        (selection.is_null()
                            || slot["slotId"] == selection["slotId"]
                                && slot["pid"] == selection["pid"]
                                && slot["port"] == selection["port"])
                            && matching_name(slot, request["documentName"].as_str()).is_ok()
                    })
                    .collect();
                if candidates.len() != 1 {
                    return Err("请明确选择唯一的当前 Rhino 实例或文件；没有派发建模".into());
                }
                let target = json!({"transport":"official-mcp","slotId":candidates[0]["slotId"],"pid":candidates[0]["pid"],"port":candidates[0]["port"],"documentId":candidates[0]["documentId"],"processToken":candidates[0]["processStartTimeUtcTicks"],"owned":false,"version":candidates[0]["version"]});
                target_valid(&target, None, "live", scope.major)?;
                prepare_lease = Some(TargetLease::open(&app, &target, &scope, &store, false)?);
                send(
                    &app,
                    &runtime,
                    &scope,
                    json!({"action":"bindTarget","target":target}),
                )
                .await?
            };
            if reply["outcome"] != "completed" {
                return Err(prepare_failure(scope.target.is_some(), &reply));
            }
            target_valid(
                &reply["target"],
                Some(&reply["identity"]),
                &scope.mode,
                scope.major,
            )?;
            if prepare_lease.is_none() {
                prepare_lease = Some(TargetLease::open(
                    &app,
                    &reply["target"],
                    &scope,
                    &store,
                    false,
                )?);
            }
            // A cached spawn receipt after a process restart proves historical
            // creation, not that the same process/document is still alive now.
            let reply = if scope.mode == "draft" && scope.target.is_none() {
                let bound = send(
                    &app,
                    &runtime,
                    &scope,
                    json!({"action":"bindTarget","target":reply["target"]}),
                )
                .await?;
                confirm_spawn_binding(&reply, &bound)?;
                bound
            } else {
                reply
            };
            target_valid(
                &reply["target"],
                Some(&reply["identity"]),
                &scope.mode,
                scope.major,
            )?;
            matching_name(&reply["identity"], request["documentName"].as_str())?;
            if let Some(previous) = &scope.target {
                if previous != &reply["target"] {
                    return Err(
                        "RHINO_TARGET_LOST: 原 Rhino 实例/文档已变化，旧草稿不会自动重建".into(),
                    );
                }
            }
            if let Some(recovery) = recovery {
                recovery.settle(&directory, &mut scope, &mut store,
                    prepare_lease.as_mut().ok_or(UNKNOWN)?, &reply)?;
            }
            if let Some(mut plan) = inventory {
                if plan.size_mismatch() && !crate::commands::license::cached_cloud_account_key_matches(&account) {
                    return Err(UNKNOWN.into());
                }
                let lease = prepare_lease.as_mut().ok_or(UNKNOWN)?;
                live_revision = plan.resume_live_only(&directory, &mut scope, &mut store, lease, &reply)?;
                if !live_revision {
                    let saved = match plan.checkpoint(&directory, &scope, &reply).ok_or(UNKNOWN)? {
                        inventory_recovery::Step::Verified(proof) => proof,
                        inventory_recovery::Step::Save(check) => {
                            let mut saved = send(&app, &runtime, &scope, check).await?;
                            let _ = inventory_recovery::reconcile_published(
                                &app, &runtime, &directory, &scope, &mut saved,
                            ).await;
                            saved
                        }
                    };
                    plan.settle(&directory, &mut scope, &mut store, lease, saved)?;
                }
            }
            scope.target = Some(reply["target"].clone());
            scope.pending = None;
            store.save(&scope, None)?;
            let context=send(&app,&runtime,&scope,json!({"action":"call","operationId":format!("prepare-context-{:032x}",rand::random::<u128>()),"target":scope.target,"name":"get_context","args":{}})).await?;
            if context["outcome"] != "completed"
                || context["result"]["isError"] == true
                || !context["result"]["content"]
                    .as_array()
                    .is_some_and(|content| !content.is_empty())
            {
                return Err("RHINO_CONTEXT_UNAVAILABLE: 已保留原生目标，但未取得真实单位、公差和选择上下文；没有开始模型请求".into());
            }
            let catalog = send(&app, &runtime, &scope, json!({"action":"catalog"})).await?;
            let view = catalog_view(&catalog, permission)?;
            let mut prepared = json!({"accountId":account,"mode":scope.mode,"target":scope.target,"tools":view["tools"],"disabledTools":view["disabledTools"],"requiresFullPermission":view["requiresFullPermission"],"context":{"identity":reply["identity"],"rawContext":context["result"]},"hasExistingRevision":scope.has_checkpoint,"legacyReadOnly":false});
            if live_revision {
                prepared["hasExistingRevision"] = json!(true);
                prepared["verifiedLiveDraft"] = json!(true);
                prepared["context"]["checkpointWarning"] = json!("原文档已重新核对，之前的文件副本未通过校验。保留已有对象，继续未完成的工作，交付前重新核验文件。");
            }
            if repair_available(&catalog, &scope, permission) {
                prepared["partialRepairVersion"] = json!(1);
                if catalog["emptyRetryVersion"] == 1 {
                    prepared["emptyRetryVersion"] = json!(1);
                    // A previous checkpoint can contain only layers. Reconfirm
                    // the saved inventory and this admission's live context under
                    // the original lease. This never authorizes a historical retry.
                    if request["useExistingWorkspace"] == true && scope.has_checkpoint
                        && reply["identity"]["objectCount"] == 0 && reply["identity"]["documentModified"] == true
                        && reply["identity"]["documentPath"] == "" && context["target"] == reply["target"]
                    {
                        if let Some((binding, _file)) = prepare_lease.as_ref()
                            .and_then(|lease| saved_empty_binding(&directory, &scope, &store, lease))
                        {
                            let saved = &binding["savedEmptyDraft"];
                            let mut layers = None;
                            if repair_read("get_context", &context, &saved["snapshot"], &mut layers)
                                && layers.is_some() && layers == saved["modifiedLayerCount"].as_u64()
                            {
                                prepared["emptyRetryLayerCount"] = saved["modifiedLayerCount"].clone();
                            }
                        }
                    }
                }
            }
            drop(prepare_lease);
            return Ok(prepared);
        }
        if action == "catalog" {
            require_keys(&request, &["action"])?;
            let reply = send(&app, &runtime, &scope, json!({"action":"catalog"})).await?;
            let view = catalog_view(&reply, permission)?;
            return Ok(
                json!({"accountId":account,"tools":view["tools"],"disabledTools":view["disabledTools"],"requiresFullPermission":view["requiresFullPermission"],"target":scope.target}),
            );
        }
        let target = scope
            .target
            .clone()
            .ok_or("请先创建并绑定官方 Rhino 工作件")?;
        target_valid(&target, None, &scope.mode, scope.major)?;
        if action == "call" {
            require_keys(&request, &["action", "callId", "name", "args", "repairOf", "emptyRetryOf"])?;
            if permission == HarnessPermission::ReadOnly && !diagnostic {
                return Err("只读权限不执行 Rhino 模型工具".into());
            }
            let name = request["name"]
                .as_str()
                .filter(|name| valid_id(name))
                .ok_or("Rhino 工具名称无效")?;
            let args = &request["args"];
            let object = checked_call_arguments(name, args)?;
            if !safe_read(name) && !ordinary_modeling(name) && permission != HarnessPermission::Full
            {
                return Err("此官方 Rhino 工具可运行代码或外部操作，需要完全权限".into());
            }
            let catalog = send(&app, &runtime, &scope, json!({"action":"catalog"})).await?;
            if !tools(&catalog)?.iter().any(|tool| tool["name"] == name) {
                return Err("Rhino 工具不在当前官方目录中".into());
            }
            let call_id = request["callId"]
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or("缺少 Rhino 调用 ID")?;
            let id = format!("call-{}", hash(call_id));
            let empty_retry = request.get("emptyRetryOf").is_some();
            if empty_retry && (request.get("repairOf").is_some() || catalog["emptyRetryVersion"] != 1) {
                return Err(REPAIR_REJECTED.into());
            }
            let repair_of = request.get(if empty_retry { "emptyRetryOf" } else { "repairOf" }).map(|value| {
                value.as_str().filter(|source| valid_id(source) && *source != call_id
                    && name == "run_python" && repair_available(&catalog, &scope, permission)
                    && object.len() == 1 && args["script"].is_string()).ok_or(REPAIR_REJECTED)
            }).transpose()?;
            let digest = call_digest(name, args, &target, repair_of, empty_retry)?;
            if let Some(receipt) = store.receipt(&id, &digest)? {
                return Ok(receipt);
            }
            let mut target_lease = TargetLease::open(&app, &target, &scope, &store, diagnostic)?;
            let mut dispatch = json!({"action":"call","operationId":id,"target":target,"name":name,"args":args});
            if let Some(source) = repair_of {
                dispatch[if empty_retry { "emptyRetry" } else { "repair" }] =
                    repair_evidence(&directory, &scope, &store, &target_lease,
                        source, args["script"].as_str().ok_or(REPAIR_REJECTED)?, empty_retry).ok_or(REPAIR_REJECTED)?;
            }
            if geometry_read(name) {
                store.save_event(&scope, Some((&id, &digest, None)), Some(JournalFact::Dispatch(&dispatch)))?;
                let reply=match send(&app,&runtime,&scope,dispatch).await {
                    Ok(reply)=>reply,
                    Err(error)=>json!({"outcome":"unknown","operationId":id,"error":{"code":"RHINO_DIAGNOSTIC_UNCONFIRMED","message":error}}),
                };
                store.save(&scope, Some((&id, &digest, Some(&reply))))?;
                return Ok(reply);
            }
            let mut reply = mutation(
                &app,
                &runtime,
                &mut store,
                &mut scope,
                &id,
                &digest,
                dispatch,
                Some(&mut target_lease),
            )
            .await?;
            if repair_of.is_none() && reply["outcome"] == "unknown"
                && settled_unverified_call(&reply, &target, &id)
            {
                scope.has_checkpoint = false;
                scope.pending = None;
                store.save(&scope, Some((&id, &digest, Some(&reply))))?;
                target_lease.settle(&scope, &id)?;
                return Ok(reply);
            }
            if reply["outcome"] == "completed"
                && (reply["writeBlocked"] == true || reply["inspectionFailed"] == true
                    || repair_of.is_some() && !verified_repair_reply(&reply, &id, &target, empty_retry))
            {
                let mut unknown = reply.clone();
                unknown["adapterOutcome"] = json!("completed");
                unknown["outcome"] = json!("unknown");
                unknown["toolOutcome"] = json!("completed");
                unknown["error"] = json!({"code":"RHINO_INSPECTION_UNCONFIRMED","message":"工具已返回完成事实，但后置检查不完整；已保留原回执并禁止重放"});
                store.save(&scope, Some((&id, &digest, Some(&unknown))))?;
                return Ok(unknown);
            }
            if reply["outcome"] == "completed" && !geometry_read(name) && scope.mode == "draft"
                && !checkpoint_not_required(&directory, &scope, name, &id, &reply)
            {
                // An invalid copy must not become a verified checkpoint.
                if let Err(problem) = check_checkpoint(&directory, &reply) {
                    if permission == HarnessPermission::Full
                        && inventory_recovery::retain_live(&directory, &mut scope, &mut store,
                            &mut target_lease, &id, &digest, &mut reply, &problem)?
                    {
                        return Ok(reply);
                    }
                    let error = checkpoint_message(problem);
                    let settled = repair_of.is_none() && settled_unverified_call(&reply, &target, &id);
                    if settled {
                        scope.has_checkpoint = false;
                        scope.pending = None;
                    } else {
                        scope.pending = Some(json!({"operationId":id,"action":"checkpoint","name":name,"digest":digest,"reason":error}));
                    }
                    let mut unconfirmed = reply.clone();
                    unconfirmed["adapterOutcome"] = json!("completed");
                    unconfirmed["outcome"] = json!("unknown");
                    unconfirmed["toolOutcome"] = json!("completed");
                    if !unconfirmed["checkpoint"].is_object() {
                        unconfirmed["checkpoint"] = json!({});
                    }
                    unconfirmed["checkpoint"]["outcome"] = json!("unknown");
                    unconfirmed["error"] =
                        json!({"code":"RHINO_CHECKPOINT_UNCONFIRMED","message":error});
                    store.save(&scope, Some((&id, &digest, Some(&unconfirmed))))?;
                    if settled {
                        target_lease.settle(&scope, &id)?;
                    }
                    return Ok(unconfirmed);
                }
                scope.has_checkpoint = true;
            }
            if reply["outcome"] == "completed" {
                scope.pending = None;
                store.save(&scope, None)?;
                target_lease.settle(&scope, &id)?;
            }
            return Ok(reply);
        }
        if action == "exportModel" {
            require_keys(&request, &["action", "callId"])?;
            if permission == HarnessPermission::ReadOnly {
                return Err("只读权限不能保存 Rhino 工作件".into());
            }
            let call_id = request["callId"]
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or("缺少 Rhino 导出 ID")?;
            let id = format!("export-{}", hash(call_id));
            let digest = hash(serde_json::to_vec(&target).map_err(|e| e.to_string())?);
            let mut target_lease = TargetLease::open(&app, &target, &scope, &store, false)?;
            let reply = mutation(
                &app,
                &runtime,
                &mut store,
                &mut scope,
                &id,
                &digest,
                json!({"action":"exportModel","operationId":id,"target":target}),
                Some(&mut target_lease),
            )
            .await?;
            return finish_export(
                &mut store, &mut scope, &mut target_lease, &directory, (&id, &digest), reply,
                async |scope, input, proof| {
                    let public = export_delivery(&app, scope, input, proof)?;
                    delivery::verify_published_copy(&app, &runtime, scope, proof, &public).await?;
                    Ok(public)
                },
            ).await;
        }
        if action == "close" {
            require_keys(&request, &["action"])?;
            if scope.mode != "draft" || permission == HarnessPermission::ReadOnly {
                return Err("不会关闭用户的当前 Rhino 文档".into());
            }
            let id = format!("close-{}", scope.session_key);
            let digest = hash(&id);
            let mut target_lease = TargetLease::open(&app, &target, &scope, &store, false)?;
            let reply = mutation(
                &app,
                &runtime,
                &mut store,
                &mut scope,
                &id,
                &digest,
                json!({"action":"closeOwned","operationId":id,"target":target}),
                Some(&mut target_lease),
            )
            .await?;
            if reply["outcome"] == "completed" {
                if reply["closed"] != true || reply["target"] != target {
                    return Err(UNKNOWN.into());
                }
                scope.closed = true;
                scope.pending = None;
                store.save(&scope, None)?;
                target_lease.settle(&scope, &id)?;
                // The terminal close receipt is already durable. A router cleanup
                // failure must never change it or replay the document operation.
                let _ = send(&app, &runtime, &scope, json!({"action":"dispose"})).await;
            }
            return Ok(reply);
        }
        Err("未注册的官方 Rhino 操作".into())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn router_deadlines_allow_native_work_and_fit_the_outer_chat_turn() {
            for request in [
                json!({"action":"call"}),
                json!({"action":"checkpoint"}),
                json!({"action":"exportModel"}),
                json!({"action":"bindTarget","savedModelDraft":{}}),
            ] {
                let budget = request_budget(&request);
                assert!(budget > Duration::from_secs(600));
                assert!(budget + Duration::from_secs(10) < Duration::from_secs(15 * 60));
            }
            assert!(request_budget(&json!({"action":"spawnDraft"})) > Duration::from_secs(125));
            assert_eq!(request_budget(&json!({"action":"identity"})), Duration::from_secs(5));
            for action in ["create", "catalog", "listSlots", "dispose", "bindTarget"] {
                assert_eq!(request_budget(&json!({"action":action})), Duration::from_secs(125));
            }
        }
        fn scope() -> Scope {
            Scope {
                version: 1,
                account_id: "a".repeat(64),
                conversation_id: "chat-conversation-native-fixture".into(),
                workspace_id: "fixture-workspace".into(),
                session_key: "b".repeat(64),
                mode: "draft".into(),
                major: 9,
                target: Some(target()),
                origin_spawn: None,
                pending: None,
                has_checkpoint: false,
                closed: false,
            }
        }
        fn target() -> Value {
            json!({"transport":"official-mcp","slotId":"fixture-owl","pid":123,"port":9000,"documentId":42,"processToken":"638000000000000000","owned":true,"version":"9"})
        }
        #[test]
        fn settled_unverified_call_requires_a_terminal_tool_and_bound_document() {
            let mut reply = empty_probe();
            reply["checkpoint"] = json!({"outcome":"completed","operationId":"call-probe:checkpoint","target":target()});
            let settled = |value: &Value| settled_unverified_call(value, &target(), "call-probe");
            assert!(settled(&reply));
            reply["checkpoint"]["outcome"] = json!("unknown");
            assert!(!settled(&reply));
            reply["checkpoint"] = Value::Null;
            reply["outcome"] = json!("unknown");
            reply["inspectionFailed"] = json!(true);
            reply["writeBlocked"] = json!(false);
            reply["error"] = json!({"code":"RHINO_MCP_INSPECTION_FAILED"});
            reply["result"]["postIdentityVerified"] = json!(true);
            assert!(!settled(&reply));
            reply["postIdentityVerified"] = json!(true);
            assert!(settled(&reply));
            for (key, value) in [("target", json!({})), ("toolOutcome", json!("unknown")),
                ("operationId", json!("wrong")), ("cancelled", json!(true)), ("writeBlocked", json!(true))] {
                let mut changed = reply.clone();
                changed[key] = value;
                assert!(!settled(&changed));
            }
        }

        fn empty_probe() -> Value {
            let snapshot = json!({"documentId":42,"objectCount":0,"objects":[],"version":1,
                "documentChanged":false,"readOnly":true,"units":"Millimeters","tolerance":0.001});
            json!({"outcome":"completed","operationId":"call-probe","target":target(),
                "toolOutcome":"completed","result":{"content":[{"type":"text","text":"API signature"}]},
                "beforeSnapshot":snapshot,"afterSnapshot":snapshot,
                "checkpoint":{"outcome":"not_required","reason":"unchanged_empty_draft",
                    "beforeModified":false,"afterModified":false}})
        }
        #[test]
        fn partial_repair_requires_the_capability_full_permission_and_a_distinct_digest() {
            let mut catalog = json!({"outcome":"completed","partialRepairVersion":1,"tools":[{"name":"run_python"}]});
            assert!(repair_available(&catalog, &scope(), HarnessPermission::Full));
            for permission in [HarnessPermission::ReadOnly, HarnessPermission::Workspace] {
                assert!(!repair_available(&catalog, &scope(), permission));
            }
            let mut live = scope();
            live.mode = "live".into();
            assert!(!repair_available(&catalog, &live, HarnessPermission::Full));
            catalog["partialRepairVersion"] = Value::Null;
            assert!(!repair_available(&catalog, &scope(), HarnessPermission::Full));
            let args = json!({"script":"add()"});
            let digest = |source| call_digest("run_python", &args, &target(), source, false).unwrap();
            assert_ne!(digest(Some("first")), call_digest("run_python", &args, &target(), Some("first"), true).unwrap());
            let original = hash(serde_json::to_vec(&json!({"name":"run_python","args":args,"target":target()})).unwrap());
            assert_eq!(digest(None), original);
            assert_ne!(digest(Some("first")), original);
            assert_ne!(digest(Some("first")), digest(Some("other")));
        }

        fn failed_partial(id: &str) -> Value {
            let mut reply = empty_probe();
            let object = "a1111111-1111-4111-8111-111111111111";
            reply["mode"] = json!("draft");
            reply["operationId"] = json!(id);
            reply["result"] = json!({"content":[{"type":"text","text":json!({"payload":{"error":"Failed",
                "message":"Rhino.Geometry.Circle value cannot be converted to Rhino.Geometry.Plane in method Void .ctor(Rhino.Geometry.Plane, Double, Double)"}}).to_string()}]});
            reply["afterSnapshot"]["objectCount"] = json!(1);
            reply["afterSnapshot"]["objects"] = json!([{"id":object,"valid":true,"isValid":true,"bboxValid":true,
                "geometryType":"Rhino.Geometry.Brep","isSolid":true,"solidOrientation":"Outward","min":[0,0,0],"max":[1,1,1],"fingerprint":"shape"}]);
            reply["readback"] = json!({"verified":true,"objectCount":1,"units":"Millimeters","objects":[{"id":object,"valid":true,"closed":true,"volume":1.0}]});
            reply["checkpoint"] = json!({"outcome":"completed","mode":"draft","operationId":format!("{id}:checkpoint"),
                "target":target(),"readback":reply["readback"],"sourceState":{"pid":123,"processToken":target()["processToken"],
                "documentId":42,"pathBefore":"","pathAfter":"","pathPreserved":true,"modifiedPreserved":true,"modifiedBefore":true,"modifiedAfter":true}});
            reply
        }

        #[test]
        fn review_state_preserves_pending_and_reads_only_its_original_checkpoint() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("review");
            let mut store = Store::open(directory.clone()).unwrap();
            let mut owner = scope();
            let id = format!("call-{}", hash("write"));
            let digest = hash("request");
            owner.pending = Some(json!({"action":"checkpoint","operationId":id,"name":"run_python","digest":digest}));
            let mut saved = failed_partial(&id);
            saved["sessionKey"] = json!(owner.session_key);
            saved["adapterOutcome"] = json!("completed");
            saved["outcome"] = json!("unknown");
            saved["checkpoint"]["outcome"] = json!("unknown");
            saved["error"] = json!({"code":"RHINO_CHECKPOINT_UNCONFIRMED","message":"secret path"});
            store.save(&owner, Some((&id, &digest, Some(&saved)))).unwrap();
            store.save(&owner, Some(("diagnostic", "other", Some(&json!({"objectCount":99}))))).unwrap();
            let read = || read_directory(&directory, |s, db| review::read(s, db, &directory, &owner.account_id,
                &owner.conversation_id, &owner.workspace_id, &owner.session_key)).unwrap().unwrap().unwrap().1;
            assert_eq!(read(), json!({"mode":"draft","pending":true,"hasExistingRevision":false,
                "checkpointUnconfirmed":true,"beforeObjectCount":0,"afterObjectCount":1,"readbackObjectCount":1}));
            assert_eq!(store.load().unwrap().unwrap().pending, owner.pending);
            assert_eq!(store.receipt(&id, &digest).unwrap(), Some(saved.clone()));

            // Altering the receipt without its last journal commitment invalidates the facts.
            store.db.execute("UPDATE operations SET receipt=receipt || ' ' WHERE id=?1", [&id]).unwrap();
            assert!(read().get("afterObjectCount").is_none());
            for field in ["/sessionKey", "/operationId", "/target/processToken",
                "/afterSnapshot/objectCount", "/beforeSnapshot/documentId", "/toolOutcome"] {
                let mut bad = saved.clone();
                *bad.pointer_mut(field).unwrap() = json!("wrong");
                store.save(&owner, Some((&id, &digest, Some(&bad)))).unwrap();
                assert!(read().get("afterObjectCount").is_none(), "{field}");
            }
            for field in ["/checkpoint/operationId", "/checkpoint/readback/verified", "/checkpoint/sourceState/pid"] {
                let mut bad = saved.clone();
                *bad.pointer_mut(field).unwrap() = json!("wrong");
                store.save(&owner, Some((&id, &digest, Some(&bad)))).unwrap();
                let facts = read();
                assert_eq!(facts["afterObjectCount"], 1);
                assert!(facts.get("readbackObjectCount").is_none(), "{field}");
            }
        }

        #[test]
        fn review_state_checks_only_the_pending_3dm_and_never_commits_it() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("review");
            let mut store = Store::open(directory.clone()).unwrap();
            let path = directory.join("workpiece/working.3dm");
            let mut owner = scope();
            let id = format!("call-{}", hash("write"));
            let digest = hash("request");
            owner.pending = Some(json!({"action":"checkpoint","operationId":id,"name":"run_python","digest":digest}));
            let mut saved = failed_partial(&id);
            saved["sessionKey"] = json!(owner.session_key);
            saved["adapterOutcome"] = json!("completed");
            saved["outcome"] = json!("unknown");
            saved["checkpoint"]["outcome"] = json!("unknown");
            saved["error"] = json!({"code":"RHINO_CHECKPOINT_UNCONFIRMED","message":"Rhino 保存文件大小无效"});
            let files = json!([{"id":hash(b"abc"),"format":"3dm","size":3,"path":path}]);
            saved["files"] = files.clone();
            saved["checkpoint"]["files"] = files;
            let persist = |store: &mut Store, data: &Value| store.save(&owner, Some((&id,&digest,Some(data)))).unwrap();
            let review = || read_directory(&directory, |s, db| review::read(s, db, &directory, &owner.account_id,
                &owner.conversation_id, &owner.workspace_id, &owner.session_key)).unwrap().unwrap().unwrap().1;
            persist(&mut store, &saved);
            assert_eq!(review()["fileState"], "unavailable");
            assert!(!directory.join("workpiece").exists());
            fs::create_dir_all(directory.join("workpiece")).unwrap();
            fs::write(&path, b"").unwrap();
            assert_eq!(review()["fileState"], "empty");
            File::create(&path).unwrap().set_len(MAX_MODEL_BYTES + 1).unwrap();
            assert_eq!(review()["fileState"], "oversize");
            fs::write(&path, b"ab").unwrap();
            let mismatch = review();
            assert_eq!(mismatch["fileState"], "size_mismatch");
            assert_eq!((mismatch["actualBytes"].as_u64(),mismatch["reportedBytes"].as_u64()),(Some(2),Some(3)));
            fs::write(&path, b"abd").unwrap();
            assert_eq!(review()["fileState"], "hash_mismatch");
            fs::write(&path, b"abc").unwrap();
            assert_eq!(review(), json!({"mode":"draft","pending":true,"hasExistingRevision":false,
                "checkpointUnconfirmed":true,"beforeObjectCount":0,"afterObjectCount":1,
                "readbackObjectCount":1,"fileState":"matches"}));
            assert_eq!(store.load().unwrap().unwrap().pending, owner.pending);
            assert_eq!(store.receipt(&id, &digest).unwrap(), Some(saved.clone()));
            let mut legacy = saved.clone();
            legacy["files"][0].as_object_mut().unwrap().remove("size");
            legacy["checkpoint"]["files"] = legacy["files"].clone();
            persist(&mut store, &legacy);
            assert_eq!(review()["fileState"], "invalid_size");
            legacy["files"][0]["size"] = json!(1_u64 << 53);
            legacy["checkpoint"]["files"] = legacy["files"].clone();
            persist(&mut store, &legacy);
            let unsafe_size = review();
            assert_eq!(unsafe_size["fileState"], "size_mismatch");
            assert!(unsafe_size.get("reportedBytes").is_none());
            for field in ["/files/0/path", "/checkpoint/files/0/id", "/checkpoint/operationId",
                "/checkpoint/sourceState/processToken", "/checkpoint/readback/verified"] {
                let mut bad = saved.clone();
                *bad.pointer_mut(field).unwrap() = json!("wrong");
                persist(&mut store, &bad);
                assert!(review().get("fileState").is_none(), "{field}");
            }
            let other = temp.path().join("another.3dm");
            fs::write(&other, b"abc").unwrap();
            saved["files"][0]["path"] = json!(other);
            saved["checkpoint"]["files"] = saved["files"].clone();
            persist(&mut store, &saved);
            assert!(review().get("fileState").is_none());
            assert_eq!(fs::read(&path).unwrap(), b"abc");
        }

        #[test]
        fn review_state_accepts_only_the_pinned_identity_without_a_new_binding() {
            let db = Connection::open_in_memory().unwrap();
            let mut owner = scope();
            let read = |s: Scope| review::read(s, &db, Path::new("."), &owner.account_id,
                &owner.conversation_id, &owner.workspace_id, &owner.session_key);
            let (_, mut facts) = read(owner.clone()).unwrap();
            let mut foreign = owner.clone();
            foreign.conversation_id = "other".into();
            assert!(read(foreign).is_err());
            assert_eq!(review::identity_request(&owner).unwrap(), json!({"action":"identity","target":target()}));
            let response = json!({"mode":"draft","sessionKey":owner.session_key,"outcome":"completed",
                "target":target(),"identity":{"pid":123,"documentId":42,"objectCount":0,
                "processToken":target()["processToken"],"processStartTimeUtcTicks":target()["processToken"]}});
            for field in ["/sessionKey", "/target/slotId", "/identity/pid", "/identity/documentId",
                "/identity/processToken", "/identity/processStartTimeUtcTicks", "/identity/objectCount"] {
                let mut bad = response.clone();
                *bad.pointer_mut(field).unwrap() = json!("wrong");
                review::record_identity(&owner, &bad, &mut facts);
                assert!(facts.get("liveObjectCount").is_none(), "{field}");
            }
            review::record_identity(&owner, &response, &mut facts);
            assert_eq!(facts, json!({"mode":"draft","pending":false,"hasExistingRevision":false,
                "checkpointUnconfirmed":false,"liveObjectCount":0}));
            owner.pending = Some(json!({"action":"checkpoint"}));
            assert!(review::identity_request(&owner).is_some());
            owner.pending = Some(json!({"action":"spawnDraft"}));
            assert!(review::identity_request(&owner).is_none());
            owner.pending = None;
            owner.closed = true;
            assert!(review::identity_request(&owner).is_none());
        }

        fn empty_member_failure(id: &str) -> Value {
            let mut saved = failed_partial(id);
            saved["emptyGeometryVerified"] = json!(true);
            saved["emptyGeometryLayerCount"] = json!(7);
            saved["result"]["content"][0]["text"] = json!(r#"{"payload":{"error":"Failed","message":"type object \u0027Brep\u0027 has no attribute \u0027CreateFromExtrusion\u0027"}}"#);
            saved["afterSnapshot"] = saved["beforeSnapshot"].clone();
            saved["readback"] = json!({"verified":true,"objectCount":0,"objects":[],"units":"Millimeters"});
            saved["checkpoint"]["readback"] = saved["readback"].clone();
            saved
        }

        #[test]
        fn empty_retry_requires_isolated_lookup_failure_unchanged_geometry_and_verified_checkpoint() {
            let saved = empty_member_failure("original");
            let accepts = |s: &Value| repair_snapshot(s, &target(), "original", true).is_some();
            assert!(accepts(&saved));
            assert!(repair_snapshot(&saved, &target(), "original", false).is_none());
            assert!(!accepts(&failed_partial("original")));
            let mut other = saved.clone();
            other["result"]["content"][0]["text"] = json!(r#"{"payload":{"error":"Failed","message":"type object 'Surface' has no attribute 'Missing_API2'"}}"#);
            assert!(accepts(&other));
            other["result"]["content"][0]["text"] = json!(r#"{"payload":{"error":"Failed","message":"name \u0027Brep\u0027 is not defined"}}"#);
            assert!(accepts(&other));
            assert!(repair_snapshot(&other, &target(), "original", false).is_none());
            for (path, value) in [
                ("/emptyGeometryVerified", json!(false)), ("/emptyGeometryLayerCount", json!(0)),
                ("/outcome", json!("unknown")), ("/toolOutcome", json!("unknown")), ("/target/documentId", json!(2)),
                ("/beforeSnapshot/objectCount", json!(1)), ("/afterSnapshot/objectCount", json!(1)),
                ("/checkpoint/sourceState/pathAfter", json!("other.3dm")), ("/checkpoint/readback/verified", json!(false)),
                ("/readback/objectCount", json!(1)), ("/checkpoint/outcome", json!("unknown")),
                ("/result/content/0/text", json!(r#"{"payload":{"error":"Failed","message":"timeout"}}"#)),
                ("/result/content/0/text", json!(r#"{"payload":{"stdout":"type object 'Brep' has no attribute 'A'"}}"#)),
                ("/result/content/0/text", json!(r#"{"payload":{"error":"Failed","message":"type object 'Brep' has no attribute 'A' or timed out"}}"#)),
                ("/result/content/0/text", json!(r#"{"payload":{"error":"Failed","message":"name 'Brep' is not defined: timeout"}}"#)),
                ("/result/content/0/text", json!(r#"{"payload":{"error":"Failed","message":"name 'rg.Brep' is not defined"}}"#)),
                ("/result/content/0/text", json!(r#"{"payload":{"error":"Failed","message":"name '1' is not defined"}}"#)),
                ("/result/content/0/text", json!(r#"{"payload":{"stdout":"name 'Brep' is not defined"}}"#)),
                ("/result/content/0/text", json!(r#"{"payload":{"error":"Failed","message":"timeout","message":"name 'Brep' is not defined"}}"#)),
            ] {
                for original in [&saved, &other] {
                    let mut altered = original.clone();
                    *altered.pointer_mut(path).unwrap() = value.clone();
                    assert!(!accepts(&altered), "{path}");
                }
            }
        }

        #[test]
        fn partial_repair_checks_the_failure_and_every_bound_object_before_and_after() {
            let saved = failed_partial("source");
            let eligible = |r: &Value| repair_snapshot(r, &target(), "source", false).is_some();
            assert!(eligible(&saved));
            let mut flagged = saved.clone();
            flagged["result"] = json!({"isError":true,"content":[]});
            assert!(eligible(&flagged));
            for (path, value) in [
                ("/outcome", json!("unknown")), ("/toolOutcome", json!("unknown")),
                ("/target/documentId", json!(44)), ("/operationId", json!("wrong")),
                ("/beforeSnapshot/objectCount", json!(1)), ("/afterSnapshot/readOnly", json!(false)),
                ("/afterSnapshot/units", json!("Inches")), ("/afterSnapshot/objects/0/isValid", json!(false)),
                ("/afterSnapshot/objects/0/solidOrientation", json!("Inward")), ("/afterSnapshot/objects/0/max", json!([1,2])),
                ("/afterSnapshot/objects/0/geometryType", json!("Rhino.Geometry.Extrusion")),
                ("/afterSnapshot/objects/0/fingerprint", json!("")), ("/checkpoint/target/pid", json!(456)),
                ("/checkpoint/sourceState/processToken", json!("638000000000000001")),
                ("/checkpoint/sourceState/pathAfter", json!("other.3dm")), ("/checkpoint/operationId", json!("different")),
                ("/readback/verified", json!(false)), ("/readback/objects/0/id", json!("different")),
                ("/result/content/0/text", json!("{\"payload\":{\"error\":\"Failed\",\"message\":\"untrusted\"}}")),
                ("/result/content", json!([saved["result"]["content"][0],saved["result"]["content"][0]])),
            ] {
                let mut altered = saved.clone();
                *altered.pointer_mut(path).unwrap() = value;
                assert!(!eligible(&altered), "{path}");
            }
            for (field, value) in [("closed", Value::Null), ("closed", json!(false)),
                ("volume", Value::Null), ("volume", json!(0)), ("volume", json!(-1))] {
                let mut invalid = saved.clone();
                invalid["readback"]["objects"][0][field] = value;
                invalid["checkpoint"]["readback"] = invalid["readback"].clone();
                assert!(!eligible(&invalid), "{field}");
            }
            let mut duplicate = saved.clone();
            duplicate["afterSnapshot"]["objects"] = json!(vec![&saved["afterSnapshot"]["objects"][0]; 2]);
            duplicate["afterSnapshot"]["objectCount"] = json!(2);
            duplicate["readback"]["objects"] = json!(vec![&saved["readback"]["objects"][0]; 2]);
            duplicate["readback"]["objectCount"] = json!(2);
            duplicate["checkpoint"]["readback"] = duplicate["readback"].clone();
            assert!(!eligible(&duplicate));
            let mut repaired = saved.clone();
            repaired["result"] = json!({"content":[{"type":"text","text":"ok"}]});
            assert!(!verified_repair_reply(&repaired, "source", &target(), false));
            repaired["repairVerified"] = json!(true);
            assert!(verified_repair_reply(&repaired, "source", &target(), false));
            repaired["checkpoint"]["outcome"] = json!("unknown");
            assert!(!verified_repair_reply(&repaired, "source", &target(), false));
        }

        #[test]
        fn partial_repair_uses_the_native_journal_once_and_allows_intervening_context_reads() {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            fs::create_dir_all(dir.join("workpiece")).unwrap();
            let path = dir.join("workpiece/working.3dm");
            fs::write(&path, b"first").unwrap();
            let mut local = Store::open(dir.clone()).unwrap();
            let mut owner = scope();
            let spawn = format!("spawn-{}", owner.session_key);
            let birth = json!({"v":1,"pregrant":false,"pid":123,"spawnOperationId":spawn,"processToken":target()["processToken"]});
            owner.origin_spawn = Some(birth.clone());
            let mut lease = TargetLease::open_at(temp.path(), &target(), &owner, &local, false).unwrap();
            lease.begin(&owner).unwrap();
            owner.has_checkpoint = true;
            let granted = json!({"operationId":spawn,"outcome":"completed","target":target(),"birthProof":birth});
            local.save(&owner, Some((&spawn, &hash(&spawn), Some(&granted)))).unwrap();
            let id = format!("call-{}",hash("initial"));
            let mut saved = failed_partial(&id);
            saved["files"] = json!([{"path":path,"size":5,"id":hash("first"),"format":"3dm"}]);
            saved["checkpoint"]["files"] = saved["files"].clone();
            let record = |db: &mut Store, request: Value, receipt: &Value| {
                let key = request["operationId"].as_str().unwrap();
                let digest = hash(key);
                db.save_event(&owner, Some((key, &digest, None)), Some(JournalFact::Dispatch(&request))).unwrap();
                db.save(&owner, Some((key, &digest, Some(receipt)))).unwrap();
            };
            let request = json!({"action":"call","operationId":id,"name":"run_python","args":{"script":"original_script()"}});
            record(&mut local, request.clone(), &saved);
            let check = |db: &Store| repair_evidence(&dir, &owner, db, &lease, "initial", "add()", false);
            assert!(check(&local).is_none());
            let read = |op: &str, text: &str| json!({"operationId":op,"outcome":"completed","target":target(),
                "result":{"content":[{"type":"text","text":text}]}});
            for tool in ["get_selection", "list_objects", "get_viewport_image"] {
                record(&mut local, json!({"action":"call","operationId":tool,"name":tool}), &read(tool, r#"{"payload":[]}"#));
            }
            assert!(check(&local).is_none());
            let context = read("context", r#"{"payload":{"document":{"objectCount":1,"layerCount":3}}}"#);
            record(&mut local, json!({"action":"call","operationId":"context","name":"get_context"}), &context);
            assert_eq!(check(&local).unwrap(), json!({"operationId":id,"snapshot":saved["afterSnapshot"]}));
            assert!(repair_evidence(&dir, &owner, &local, &lease, "initial", "  original_script()  ", false).is_none());
            let mut other = owner.clone();
            other.pending = Some(json!({"operationId":"pending"}));
            assert!(repair_evidence(&dir, &other, &local, &lease, "initial", "add()", false).is_none());
            other = owner.clone();
            other.workspace_id = "elsewhere".into();
            assert!(repair_evidence(&dir, &other, &local, &lease, "initial", "add()", false).is_none());
            let mismatched = read("context", r#"{"payload":{"document":{"objectCount":2}}}"#);
            local.save(&owner, Some(("context",&hash("context"),Some(&mismatched)))).unwrap();
            assert!(check(&local).is_none());
            let failed = read("context", r#"{"payload":{"error":"Failed","document":{"objectCount":1}}}"#);
            local.save(&owner, Some(("context",&hash("context"),Some(&failed)))).unwrap();
            assert!(check(&local).is_none());
            local.save(&owner, Some(("context",&hash("context"),Some(&context)))).unwrap();
            assert!(check(&local).is_some());
            fs::write(&path, b"other").unwrap();
            assert!(check(&local).is_none());
            fs::write(&path, b"first").unwrap();
            let second = format!("call-{}",hash("second"));
            let mut repair = request;
            repair["operationId"] = json!(second);
            repair["repair"] = check(&local).unwrap();
            saved["operationId"] = json!(second);
            saved["checkpoint"]["operationId"] = json!(format!("{second}:checkpoint"));
            record(&mut local, repair, &saved);
            record(&mut local, json!({"action":"call","operationId":"verify","name":"get_context"}),
                &read("verify", r#"{"payload":{"document":{"objectCount":1}}}"#));
            assert!(check(&local).is_none());
            assert!(repair_evidence(&dir, &owner, &local, &lease, "second", "another()", false).is_none());

            let empty_id = format!("call-{}", hash("empty"));
            let mut empty = empty_member_failure(&empty_id);
            empty["files"] = saved["files"].clone();
            empty["checkpoint"]["files"] = saved["files"].clone();
            let original = json!({"action":"call","operationId":empty_id,"name":"run_python","args":{"script":"original()"}});
            record(&mut local, original.clone(), &empty);
            let check_empty = |db: &Store| repair_evidence(&dir, &owner, db, &lease, "empty", "corrected()", true);
            let reconnect = |db: &Store| saved_empty_binding(&dir, &owner, db, &lease)
                .map(|(request, _)| request["savedEmptyDraft"]["modifiedLayerCount"].clone());
            assert!(check_empty(&local).is_none());
            assert!(reconnect(&local).is_none());
            record(&mut local, json!({"action":"call","operationId":"inspect","name":"get_context"}),
                &read("inspect", r#"{"payload":{"document":{"objectCount":0,"layerCount":7}}}"#));
            let evidence = check_empty(&local).unwrap();
            assert_eq!(evidence["layerCount"], 7);
            assert_eq!(reconnect(&local), Some(json!(7)));
            assert!(repair_evidence(&dir, &owner, &local, &lease, "empty", "original()", true).is_none());
            let wrong = read("inspect", r#"{"payload":{"document":{"objectCount":0,"layerCount":8}}}"#);
            local.save(&owner, Some(("inspect",&hash("inspect"),Some(&wrong)))).unwrap();
            assert!(check_empty(&local).is_none());
            assert!(reconnect(&local).is_none());
            let same = read("inspect", r#"{"payload":{"document":{"objectCount":0,"layerCount":7}}}"#);
            local.save(&owner, Some(("inspect",&hash("inspect"),Some(&same)))).unwrap();
            assert!(check_empty(&local).is_some());
            // A previous release only had the layer count in the later read.
            // Reconnect the original session without enabling old-write replay.
            let mut legacy = empty.clone();
            legacy.as_object_mut().unwrap().remove("emptyGeometryVerified");
            legacy.as_object_mut().unwrap().remove("emptyGeometryLayerCount");
            let replace = |db: &mut Store, receipt: &Value|
                db.save(&owner, Some((&empty_id, &hash(&empty_id), Some(receipt)))).unwrap();
            replace(&mut local, &legacy);
            assert_eq!(reconnect(&local), Some(json!(7)));
            assert!(check_empty(&local).is_none());
            legacy["result"]["content"][0]["text"] = json!(r#"{"payload":{"error":"Failed","message":"name 'Brep' is not defined"}}"#);
            replace(&mut local, &legacy);
            assert_eq!(reconnect(&local), Some(json!(7)));
            assert!(check_empty(&local).is_none());
            let mut uncertain = legacy.clone();
            uncertain["result"] = json!({"isError":true});
            replace(&mut local, &uncertain);
            assert!(reconnect(&local).is_none());
            replace(&mut local, &empty);
            let retry_id = format!("call-{}", hash("corrected"));
            record(&mut local, json!({"action":"call","operationId":retry_id,"name":"run_python","emptyRetry":evidence,
                "args":{"script":"corrected()"}}), &empty_member_failure(&retry_id));
            assert!(check_empty(&local).is_none());
        }

        #[test]
        fn empty_draft_probe_only_skips_a_verified_clean_no_op() {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path();
            fs::create_dir(dir.join("workpiece")).unwrap();
            let eligible = |owner: &Scope, reply: &Value| {
                checkpoint_not_required(dir, owner, "run_python", "call-probe", reply)
            };
            let probe = empty_probe();
            assert!(eligible(&scope(), &probe));
            assert!(!checkpoint_not_required(dir, &scope(), "run_command", "call-probe", &probe));
            assert!(verify_checkpoint(dir, &probe).is_err());
            for (path, value) in [
                ("/target/processToken", json!("638000000000000001")),
                ("/operationId", json!("other")),
                ("/outcome", json!("unknown")),
                ("/toolOutcome", json!("unknown")),
                ("/beforeSnapshot/objectCount", json!(1)),
                ("/afterSnapshot/units", json!("Inches")),
                ("/afterSnapshot/objects", json!([{"id": "model"}])),
                ("/afterSnapshot/documentId", json!(99)),
                ("/checkpoint/outcome", json!("unknown")),
                ("/checkpoint/beforeModified", Value::Null),
                ("/checkpoint/afterModified", json!(true)),
                ("/result/content", Value::Null),
            ] {
                let mut wrong = probe.clone();
                *wrong.pointer_mut(path).unwrap() = value;
                assert!(!eligible(&scope(), &wrong), "{path}");
            }
            let mut existing = scope();
            existing.has_checkpoint = true;
            assert!(!eligible(&existing, &probe));
            let mut not_empty = probe.clone();
            not_empty["beforeSnapshot"]["objectCount"] = json!(1);
            not_empty["beforeSnapshot"]["objects"] = json!([{"id":"model"}]);
            not_empty["afterSnapshot"] = not_empty["beforeSnapshot"].clone();
            assert!(!eligible(&scope(), &not_empty));
            fs::write(dir.join("workpiece/working.3dm"), b"preserve").unwrap();
            assert!(!eligible(&scope(), &probe));
        }
        fn size_conflict(root: &Path, same_hash: bool, prior: bool, same_length: bool) -> (Scope, Store, TargetLease, Value, Value) {
            file_views(root, same_hash, prior, same_length, false)
        }
        fn file_views(root: &Path, same_hash: bool, prior: bool, same_length: bool, published: bool) -> (Scope, Store, TargetLease, Value, Value) {
            file_views_with(root, same_hash, prior, same_length, published, None)
        }
        fn file_views_with(root: &Path, same_hash: bool, prior: bool, same_length: bool, published: bool, empty: Option<(bool,bool)>) -> (Scope, Store, TargetLease, Value, Value) {
            let dir = root.join("session");
            fs::create_dir_all(dir.join("workpiece")).unwrap();
            let path = dir.join("workpiece/working.3dm");
            let original = vec![9u8; 542355];
            fs::write(&path, &original).unwrap();
            let mut db = Store::open(dir.clone()).unwrap();
            let mut owner = scope();
            owner.has_checkpoint = prior;
            let spawn = format!("spawn-{}", owner.session_key);
            let birth = json!({"v":1,"pregrant":false,"pid":123,"originalPort":8999,"originalSlotId":"fixture-owl",
                "spawnOperationId":spawn,"processToken":target()["processToken"]});
            owner.origin_spawn = Some(birth.clone());
            let granted = json!({"operationId":spawn,"outcome":"completed","target":target(),"birthProof":birth});
            db.save(&owner, Some((&spawn,&hash(&spawn),Some(&granted)))).unwrap();
            let mut lease = TargetLease::open_at(root, &target(), &owner, &db, false).unwrap();
            let id = format!("call-{}",hash("model"));
            let digest = hash("request");
            owner.pending = Some(json!({"action":"call","operationId":id,"digest":digest,"name":"run_python"}));
            let dispatch = json!({"action":"call","operationId":id,"name":"run_python","args":{"script":"create()"}});
            db.save_event(&owner, Some((&id,&digest,None)), Some(JournalFact::Dispatch(&dispatch))).unwrap();
            lease.begin(&owner).unwrap();
            let mut reply = empty_probe();
            reply["operationId"] = json!(id);
            reply["mode"] = json!("draft");
            reply["sessionKey"] = json!(owner.session_key);
            reply["result"]["content"][0]["text"] = json!(json!({"payload":{"stdout":"done"}}).to_string());
            reply["afterSnapshot"]["objectCount"] = json!(1);
            reply["afterSnapshot"]["objects"] = json!([{"id":"part","name":"rim","geometryType":"Rhino.Geometry.Mesh",
                "valid":true,"fingerprint":"mesh-v1","min":[0,0,0],"max":[1,2,3]}]);
            let reported = if same_length { original.len() } else { 538259 };
            let claimed = if same_hash { hash(&original) } else { hash(vec![8u8;reported]) };
            reply["files"] = json!([{"path":path,"size":reported,"id":claimed,"format":"3dm"}]);
            reply["readback"] = json!({"verified":true,"objectCount":1,"objects":[{"id":"part","name":"rim",
                "type":"Mesh","valid":true,"min":[0,0,0],"max":[1.0000002,2,3]}],"units":"Millimeters"});
            if published { reply["readback"]["publishedVerified"] = json!(true); }
            reply["checkpoint"] = json!({"operationId":format!("{id}:checkpoint"),"outcome":"completed","mode":"draft",
                "target":target(),"files":reply["files"],"readback":reply["readback"],
                "sourceState":{"pid":123,"processToken":target()["processToken"],"documentId":42,"pathPreserved":true,
                    "modifiedBefore":true,"modifiedAfter":true,"modifiedPreserved":true,"pathBefore":"","pathAfter":""}});
            if let Some((modified, failed)) = empty {
                reply["afterSnapshot"] = reply["beforeSnapshot"].clone();
                reply["readback"]["objectCount"] = json!(0);
                reply["readback"]["objects"] = json!([]);
                reply["checkpoint"]["readback"] = reply["readback"].clone();
                reply["checkpoint"]["sourceState"]["modifiedBefore"] = json!(modified);
                reply["checkpoint"]["sourceState"]["modifiedAfter"] = json!(modified);
                if failed {
                    reply["result"] = empty_member_failure(&id)["result"].clone();
                    reply["emptyGeometryLayerCount"] = json!(7);
                    reply["emptyGeometryVerified"] = json!(true);
                }
            }
            record_mutation_reply(&mut db, &mut owner, &id, &digest, &reply).unwrap();
            if empty.is_some() && !prior {
                return (owner,db,lease,reply,Value::Null);
            }
            let reason = verify_checkpoint(&dir,&reply).unwrap_err();
            owner.pending = Some(json!({"action":"checkpoint","operationId":id,"name":"run_python","digest":digest,"reason":reason}));
            reply["adapterOutcome"] = json!("completed");
            reply["outcome"] = json!("unknown");
            reply["checkpoint"]["outcome"] = json!("unknown");
            reply["error"] = json!({"code":"RHINO_CHECKPOINT_UNCONFIRMED","message":reason});
            db.save(&owner,Some((&id,&digest,Some(&reply)))).unwrap();
            let bound = json!({"mode":"draft","sessionKey":owner.session_key,"outcome":"completed",
                "target":target(),"birthProof":birth,"resumedModelDraft":true,"recoveredMismatchedCheckpoint":true,
                "identity":{"pid":123,"processStartTimeUtcTicks":target()["processToken"],"documentId":42,
                "objectCount":1,"documentPath":"","documentModified":true}});
            (owner,db,lease,reply,bound)
        }

        #[test]
        fn live_draft_continues_after_zero_geometry_checkpoint_and_preserves_script_error() {
            for (modified, failed, same_length) in [(true,true,false),(true,false,true),(false,false,false)] {
                let temp = tempfile::tempdir().unwrap();
                let dir = temp.path().join("session");
                let (mut owner, mut db, mut lease, mut reply, _) =
                    file_views_with(temp.path(),false,false,same_length,true,Some((modified,failed)));
                let id = reply["operationId"].as_str().unwrap().to_owned();
                let error = check_checkpoint(&dir,&reply).unwrap_err();
                let result = reply["result"].clone();
                let mut wrong = reply.clone();
                wrong["checkpoint"]["sourceState"]["modifiedAfter"] = json!(!modified);
                assert!(!inventory_recovery::retain_live(&dir,&mut owner,&mut db,&mut lease,&id,&hash("request"),&mut wrong,&error).unwrap());
                assert!(inventory_recovery::retain_live(&dir,&mut owner,&mut db,&mut lease,&id,&hash("request"),&mut reply,&error).unwrap());
                assert_eq!(reply["result"],result);
                assert_eq!(reply["outcome"],"completed");
                assert_eq!(reply["checkpointWarning"]["hostVerified"],false);
                assert!(verify_checkpoint(&dir,&reply).is_err());
                assert!(owner.pending.is_none() && !owner.has_checkpoint);
                let binding = inventory_recovery::live_binding(&owner,&db,&lease).unwrap();
                assert_eq!(binding["savedModelDraft"]["documentModified"],modified);
                assert_eq!(binding["savedModelDraft"]["snapshot"]["objectCount"],0);
                assert!(binding["savedModelDraft"].get("verifyPublishedFile").is_none());
                if failed {
                    let read = json!({"action":"call","operationId":"read","name":"get_context","args":{}});
                    db.save_event(&owner,Some(("read","readkey",None)),Some(JournalFact::Dispatch(&read))).unwrap();
                    let result = json!({"operationId":"read","target":target(),"outcome":"completed","result":{"content":[
                        {"type":"text","text":r#"{"payload":{"document":{"objectCount":0,"layerCount":7}}}"#}]}});
                    db.save(&owner,Some(("read","readkey",Some(&result)))).unwrap();
                    assert!(repair_evidence(&dir,&owner,&db,&lease,"model","create()",true).is_none());
                    assert!(repair_evidence(&dir,&owner,&db,&lease,"model","revised()",true).is_some());
                }
                owner.pending = Some(json!({"action":"call","operationId":"next"}));
                lease.begin(&owner).unwrap();
            }
        }
        #[test]
        fn prior_checkpoint_conflict_rebinds_empty_document_without_resaving() {
            for (modified, failed) in [(true,true),(false,false)] {
                let temp = tempfile::tempdir().unwrap();
                let dir = temp.path().join("session");
                let (mut owner, mut db, mut lease, _, mut bound) =
                    file_views_with(temp.path(),false,true,false,false,Some((modified,failed)));
                let mut plan = inventory_recovery::Plan::load(&dir,&owner,&db,&lease).unwrap();
                let proof = plan.binding(&owner)["savedModelDraft"].clone();
                assert_eq!(proof["verifyOnly"],true);
                assert_eq!(proof["documentModified"],modified);
                assert!(proof.get("verifyPublishedFile").is_none());
                assert!(!plan.resume_live_only(&dir,&mut owner,&mut db,&mut lease,&bound).unwrap());
                bound["identity"]["objectCount"] = json!(0);
                bound["identity"]["documentModified"] = json!(modified);
                assert!(plan.resume_live_only(&dir,&mut owner,&mut db,&mut lease,&bound).unwrap());
                assert!(owner.pending.is_none() && !owner.has_checkpoint);
            }
        }
        #[test]
        fn unverified_file_keeps_the_bound_live_model_editable_without_certifying_a_delivery() {
            for same_length in [true, false] {
                let temp = tempfile::tempdir().unwrap();
                let dir = temp.path().join("session");
                let (mut owner, mut db, mut lease, old, bound) = file_views(temp.path(),false,true,same_length,true);
                let mut plan = inventory_recovery::Plan::load(&dir,&owner,&db,&lease).unwrap();
                assert_eq!(plan.binding(&owner)["savedModelDraft"]["verifyOnly"],true);
                let mut wrong = bound.clone();
                wrong["target"]["documentId"] = json!(99);
                assert!(!plan.resume_live_only(&dir,&mut owner,&mut db,&mut lease,&wrong).unwrap());
                assert!(owner.pending.is_some());
                assert!(plan.resume_live_only(&dir,&mut owner,&mut db,&mut lease,&bound).unwrap());
                assert!(owner.pending.is_none() && !owner.has_checkpoint);
                assert!(lease.store.load().unwrap().unwrap().pending.is_none());
                assert!(saved_model_binding(&dir,&owner,&db,&lease).is_none());
                let live = inventory_recovery::live_binding(&owner,&db,&lease).unwrap();
                assert_eq!(live["savedModelDraft"]["snapshot"],old["afterSnapshot"]);
                assert_eq!(live["savedModelDraft"]["verifyOnly"],true);
                assert!(live["savedModelDraft"].get("verifyPublishedFile").is_none());
                let receipt = db.receipt(old["operationId"].as_str().unwrap(),&hash("request")).unwrap().unwrap();
                assert_eq!(receipt["checkpointWarning"]["hostVerified"],false);
                assert!(receipt.get("files").is_none() && receipt["checkpoint"].get("files").is_none());
                assert!(verify_checkpoint(&dir,&receipt).is_err());
                assert_eq!(fs::read_dir(dir.join("workpiece")).unwrap().count(),2);
                owner.pending = Some(json!({"action":"call","operationId":"next"}));
                lease.begin(&owner).unwrap();
            }
        }
        #[test]
        fn size_mismatch_verifies_same_digest_in_place_or_guards_one_new_checkpoint_only() {
            use inventory_recovery::{Plan, Step};
            for (same_hash, prior) in [(true,false),(false,false),(false,true)] {
                let temp = tempfile::tempdir().unwrap();
                let dir = temp.path().join("session");
                let (mut owner, mut db, mut lease, old, bound) = size_conflict(temp.path(),same_hash,prior,false);
                let path = dir.join("workpiece/working.3dm");
                let original = fs::read(&path).unwrap();
                let mut plan = Plan::load(&dir,&owner,&db,&lease).unwrap();
                let bind = plan.binding(&owner);
                let proof = &bind["savedModelDraft"];
                assert_eq!(proof["recoverMismatchedCheckpoint"],true);
                assert_eq!(proof.get("verifyOnly").is_some(),same_hash);
                assert_eq!(proof["snapshot"],old["afterSnapshot"]);
                assert!(proof.get("legacyOmittedIds").is_none());
                let saved = match plan.checkpoint(&dir,&owner,&bound).unwrap() {
                    Step::Verified(saved) => {
                        assert!(same_hash);
                        assert_eq!(saved["files"][0]["size"],542355);
                        assert!(OpenOptions::new().write(true).open(&path).is_err());
                        saved
                    }
                    Step::Save(request) => {
                        assert!(!same_hash);
                        assert_eq!(request,json!({"action":"checkpoint","target":target(),
                            "operationId":old["checkpoint"]["operationId"],"recoverMismatchedCheckpoint":true}));
                        let backup = path.parent().unwrap().join(format!("~c{:.20}.3dm",hash(&original)));
                        assert_eq!(fs::read(&backup).unwrap(), original);
                        assert!(OpenOptions::new().write(true).open(&backup).is_err());
                        let bytes = b"new verified model";
                        fs::write(&path, bytes).unwrap();
                        let mut fresh = old["checkpoint"].clone();
                        fresh["outcome"] = json!("completed");
                        fresh["sessionKey"] = json!(owner.session_key);
                        fresh["recoveredMismatchedCheckpoint"] = json!(true);
                        fresh["afterSnapshot"] = old["afterSnapshot"].clone();
                        fresh["readback"]["publishedVerified"] = json!(true);
                        fresh["files"][0]["size"] = json!(bytes.len());
                        fresh["files"][0]["id"] = json!(hash(bytes));
                        fresh
                    }
                };
                plan.settle(&dir,&mut owner,&mut db,&mut lease,saved).unwrap();
                assert!(owner.has_checkpoint && owner.pending.is_none());
                assert!(lease.store.load().unwrap().unwrap().pending.is_none());
                let settled = db.receipt(old["operationId"].as_str().unwrap(),&hash("request")).unwrap().unwrap();
                assert_eq!(settled["checkpointReconciliation"]["priorCheckpoint"],old["checkpoint"]);
                assert_eq!(settled["checkpointReconciliation"]["replayed"],false);
                assert_eq!(settled["checkpointReconciliation"]["saved"],!same_hash);
                assert!(saved_model_binding(&dir,&owner,&db,&lease).is_some());
                assert!(Plan::load(&dir,&owner,&db,&lease).is_none());
            }
        }

        #[test]
        fn size_mismatch_distinct_file_views_require_rhino_reopen_and_stable_host_bytes() {
            use inventory_recovery::{Plan, Step};
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            let (mut owner,mut db,mut lease,old,mut bound) = size_conflict(temp.path(), false, false, false);
            let mut plan = Plan::load(&dir,&owner,&db,&lease).unwrap();
            let native = json!({"size":538259,"id":old["files"][0]["id"]});
            assert_eq!(plan.binding(&owner)["savedModelDraft"]["verifyPublishedFile"],native);
            bound["publishedFile"] = native.clone();
            bound["publishedReadback"] = old["readback"].clone();
            bound["publishedReadback"]["publishedVerified"] = json!(true);
            for (field,value) in [
                ("/publishedReadback/publishedVerified",json!(false)),
                ("/publishedReadback/objects/0/id",json!("unrelated")),
                ("/publishedReadback/objects/0/max/0",json!(2)),
                ("/publishedFile/size",json!(542355)),("/publishedFile/id",json!(hash("a different file"))),
            ] {
                let mut wrong = bound.clone();
                *wrong.pointer_mut(field).unwrap() = value;
                assert!(plan.checkpoint(&dir,&owner,&wrong).is_none(),"{field}");
            }
            let Step::Verified(proof) = plan.checkpoint(&dir,&owner,&bound).unwrap() else {
                panic!("a verified pair of file views must not cause another save")
            };
            let path = dir.join("workpiece/working.3dm");
            let mut disk = fs::read(&path).unwrap();
            assert_eq!(proof["hostFileView"],json!({"size":542355,"id":hash(&disk)}));
            assert_eq!(proof["rhinoFileView"],native);
            assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(),1);
            plan.settle(&dir,&mut owner,&mut db,&mut lease,proof).unwrap();
            let settled = db.receipt(old["operationId"].as_str().unwrap(),&hash("request")).unwrap().unwrap();
            assert_eq!(settled["checkpointReconciliation"]["saved"],false);
            assert_eq!(settled["checkpointReconciliation"]["replayed"],false);
            assert_eq!(settled["checkpoint"]["rhinoFileView"],native);
            assert!(saved_model_binding(&dir,&owner,&db,&lease).is_some());
            disk[1] ^= 1;
            fs::write(&path,disk).unwrap();
            assert!(saved_model_binding(&dir,&owner,&db,&lease).is_none());
        }

        #[test]
        fn equal_length_distinct_digests_require_both_proofs_before_and_after_reconnect() {
            use inventory_recovery::{Plan, Step};
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            let (mut owner,mut db,mut lease,old,mut bound) = size_conflict(temp.path(), false, false, true);
            let mut plan = Plan::load(&dir,&owner,&db,&lease).unwrap();
            let native = json!({"size":542355,"id":old["files"][0]["id"]});
            bound["publishedReadback"] = old["readback"].clone();
            bound["publishedReadback"]["publishedVerified"] = json!(true);
            bound["publishedFile"] = json!({"size":542355,"id":hash("unexpected")});
            assert!(plan.checkpoint(&dir,&owner,&bound).is_none());
            bound["publishedFile"] = native.clone();
            let Step::Verified(proof) = plan.checkpoint(&dir,&owner,&bound).unwrap() else {
                panic!("must not resave when both streams are confirmed")
            };
            assert_eq!(proof["hostFileView"]["size"],proof["rhinoFileView"]["size"]);
            assert_ne!(proof["hostFileView"]["id"],proof["rhinoFileView"]["id"]);
            plan.settle(&dir,&mut owner,&mut db,&mut lease,proof).unwrap();
            let (resume,_file) = inventory_recovery::pinned_resume(&dir,&owner,&db,&lease).unwrap().unwrap();
            let saved = &resume["savedModelDraft"];
            assert_eq!(saved["verifyOnly"],true);
            assert_eq!(saved["verifyPublishedFile"],native);
            assert!(inventory_recovery::resume_verified(&owner,saved,&bound));
            for field in ["/publishedFile/id","/publishedReadback/objects/0/id","/publishedReadback/publishedVerified",
                "/publishedReadback/objects/0/max/0","/identity/processStartTimeUtcTicks","/target/slotId","/sessionKey"] {
                let mut wrong = bound.clone();
                *wrong.pointer_mut(field).unwrap() = Value::Null;
                assert!(!inventory_recovery::resume_verified(&owner,saved,&wrong),"{field}");
            }
            // Neither a recorded digest nor the native audit field may be
            // edited after commitment, even if disk contents did not change.
            db.db.execute("UPDATE operations SET receipt=json_set(receipt,'$.checkpoint.rhinoFileView.id',?1) WHERE id=?2",
                [&hash("changed"),old["operationId"].as_str().unwrap()]).unwrap();
            assert!(saved_model_binding(&dir,&owner,&db,&lease).is_none());
            assert!(inventory_recovery::pinned_resume(&dir,&owner,&db,&lease).is_err());
        }

        #[test]
        fn size_mismatch_rejects_changed_owner_identity_journal_or_file_without_dispatch() {
            use inventory_recovery::Plan;
            assert!(checked_call_arguments("run_python",&json!({"recoverMismatchedCheckpoint":true})).is_err());
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            let (owner,db,lease,old,bound) = size_conflict(temp.path(), false, false, false);
            let mut wrong = owner.clone();
            wrong.account_id = "another".into();
            assert!(Plan::load(&dir,&wrong,&db,&lease).is_none());
            for field in ["/birthProof/pid","/identity/documentId","/identity/processStartTimeUtcTicks",
                "/identity/documentModified","/sessionKey","/recoveredMismatchedCheckpoint","/target/slotId"] {
                let mut changed = bound.clone();
                *changed.pointer_mut(field).unwrap() = Value::Null;
                let mut plan = Plan::load(&dir,&owner,&db,&lease).unwrap();
                assert!(plan.checkpoint(&dir,&owner,&changed).is_none(),"{field}");
            }
            let path = dir.join("workpiece/working.3dm");
            assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(),1);
            let original = fs::read(&path).unwrap();
            fs::write(&path,&original[..538259]).unwrap();
            assert!(Plan::load(&dir,&owner,&db,&lease).is_none());
            fs::write(&path,&original).unwrap();
            db.db.execute("DELETE FROM events WHERE operation_id=?1 AND json_extract(value,'$.outcome')='completed'",
                [old["operationId"].as_str().unwrap()]).unwrap();
            assert!(Plan::load(&dir,&owner,&db,&lease).is_none());
        }

        #[test]
        fn rebind_a_settled_model_only_through_its_last_verified_checkpoint() {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            fs::create_dir_all(dir.join("workpiece")).unwrap();
            let path = dir.join("workpiece/working.3dm");
            fs::write(&path, b"model").unwrap();
            let mut local = Store::open(dir.clone()).unwrap();
            let mut owner = scope();
            let spawn = format!("spawn-{}", owner.session_key);
            let birth = json!({"v":1,"pregrant":false,"pid":123,"originalPort":8999,
                "spawnOperationId":spawn,"processToken":target()["processToken"]});
            owner.origin_spawn = Some(birth.clone());
            let mut lease = TargetLease::open_at(temp.path(), &target(), &owner, &local, false).unwrap();
            lease.begin(&owner).unwrap();
            owner.has_checkpoint = true;
            let granted = json!({"operationId":spawn,"outcome":"completed","target":target(),"birthProof":birth});
            local.save(&owner, Some((&spawn,&hash(&spawn),Some(&granted)))).unwrap();
            let mut saved = empty_probe();
            saved["mode"] = json!("draft");
            saved["afterSnapshot"]["objectCount"] = json!(1);
            saved["afterSnapshot"]["objects"] = json!([{"id":"abc","name":"rim","geometryType":"Rhino.Geometry.Mesh",
                "valid":true,"fingerprint":"mesh-v1"}]);
            saved["files"] = json!([{"path":path,"size":5,"id":hash("model"),"format":"3dm"}]);
            saved["readback"] = json!({"verified":true,"objectCount":1,"objects":[{"id":"abc","name":"rim",
                "type":"Mesh","valid":true}],"units":"Millimeters"});
            saved["checkpoint"] = json!({"operationId":"call-probe:checkpoint","outcome":"completed","mode":"draft",
                "target":target(),"files":saved["files"],"readback":saved["readback"],
                "sourceState":{"pid":123,"processToken":target()["processToken"],"documentId":42,"pathPreserved":true,
                    "modifiedBefore":true,"modifiedAfter":true,"modifiedPreserved":true,"pathBefore":"","pathAfter":""}});
            local.save(&owner, Some(("call-probe","digest",Some(&saved)))).unwrap();
            local.save(&owner, Some(("context","read",Some(&json!({"outcome":"completed"}))))).unwrap();
            let check = |s: &Scope, db: &Store| saved_model_binding(&dir, s, db, &lease).map(|(v,_)| v);
            assert_eq!(check(&owner,&local).unwrap()["savedModelDraft"]["snapshot"], saved["afterSnapshot"]);
            assert!(saved_empty_binding(&dir,&owner,&local,&lease).is_none());
            let mut wrong = owner.clone();
            wrong.pending = Some(json!({"operationId":"pending"}));
            assert!(check(&wrong,&local).is_none());
            wrong = owner.clone();
            wrong.workspace_id = "another".into();
            assert!(check(&wrong,&local).is_none());
            fs::write(&path, b"other").unwrap();
            assert!(check(&owner,&local).is_none());
            fs::write(&path, b"model").unwrap();
            for (key,value) in [("/target/port",json!(9001)),("/checkpoint/sourceState/modifiedAfter",json!(false)),
                ("/afterSnapshot/objects/0/id",json!("changed")),("/afterSnapshot/documentId",json!(99)),
                ("/outcome",json!("unknown")),("/checkpoint/operationId",json!("stale"))] {
                let mut changed = saved.clone();
                *changed.pointer_mut(key).unwrap() = value;
                local.save(&owner,Some(("call-probe","digest",Some(&changed)))).unwrap();
                assert!(check(&owner,&local).is_none(),"{key}");
            }
            local.save(&owner,Some(("call-probe","digest",Some(&saved)))).unwrap();
            local.save(&owner,Some(("later","unknown",None))).unwrap();
            assert!(check(&owner,&local).is_none());
        }
        #[test]
        fn legacy_export_requires_the_original_completed_event_and_matching_working_file() {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            fs::create_dir_all(dir.join("workpiece")).unwrap();
            let path = dir.join("workpiece/working.3dm");
            let bytes = b"new 3dm from export";
            fs::write(&path, bytes).unwrap();
            let mut local = Store::open(dir.clone()).unwrap();
            let mut owner = scope();
            owner.has_checkpoint = true;
            let spawn = format!("spawn-{}", owner.session_key);
            let birth = json!({"v":1,"pregrant":false,"pid":123,"originalPort":8999,
                "spawnOperationId":spawn,"processToken":target()["processToken"]});
            owner.origin_spawn = Some(birth.clone());
            let granted = json!({"operationId":spawn,"outcome":"completed","target":target(),"birthProof":birth});
            local.save(&owner, Some((&spawn,&hash(&spawn),Some(&granted)))).unwrap();
            let mut lease = TargetLease::open_at(temp.path(), &target(), &owner, &local, false).unwrap();
            lease.begin(&owner).unwrap();
            let mut snapshot = empty_probe()["afterSnapshot"].clone();
            snapshot["objectCount"] = json!(1);
            snapshot["objects"] = json!([{"id":"abc","name":"侧面","geometryType":"Rhino.Geometry.Brep",
                "valid":true,"fingerprint":"v2"}]);
            let readback = json!({"verified":true,"units":"Millimeters","objectCount":1,
                "objects":[{"id":"abc","name":"侧面","valid":true,"type":"Brep","volume":8.5123456789}]});
            let checkpoint = |id: &str, data: &[u8]| {
                let files = json!([{"id":hash(data),"path":path,"size":data.len(),"format":"3dm"}]);
                let line = format!("DRAWER_RHINO_CHECKPOINT_V1 [{{file: {}, size: {}}}]", hash(data), data.len());
                json!({"mode":"draft","operationId":id,"target":target(),"outcome":"completed",
                    "sourceState":{"pid":123,"processToken":target()["processToken"],"documentId":42,
                        "pathBefore":"","pathAfter":"","pathPreserved":true,"modifiedPreserved":true,
                        "modifiedBefore":true,"modifiedAfter":true},
                    "result":{"content":[{"type":"text","text":line}]},
                    "files":files,"readback":readback})
            };
            let previous = checkpoint("call-build:checkpoint", b"prior");
            let build = json!({"mode":"draft","operationId":"call-build","target":target(),"outcome":"completed",
                "sessionKey":owner.session_key,"checkpoint":previous,"afterSnapshot":snapshot,
                "toolOutcome":"completed","files":previous["files"],"readback":readback});
            let read = json!({"mode":"draft","operationId":"call-view","target":target(),"outcome":"completed",
                "sessionKey":owner.session_key});
            for (tool, receipt) in [("run_python", &build), ("get_viewport_image", &read)] {
                let id = receipt["operationId"].as_str().unwrap();
                let request = json!({"operationId":id,"action":"call","name":tool});
                local.save_event(&owner, Some((id,"d",None)), Some(JournalFact::Dispatch(&request))).unwrap();
                local.save(&owner, Some((id,"d",Some(receipt)))).unwrap();
            }
            let id = "export-once";
            let digest = hash(serde_json::to_vec(&target()).unwrap());
            let mut old_export = checkpoint(id, bytes);
            old_export["sessionKey"] = json!(owner.session_key);
            let delivered = json!({"source":"rhino","documentId":0,"target":target(),"readback":readback,
                "files":[{"id":"copy","path":"copy.3dm","format":"3dm","size":bytes.len()}]});
            for receipt in [None, Some(&old_export), Some(&delivered)] {
                local.save(&owner, Some((id, &digest, receipt))).unwrap();
            }
            let bind = || saved_model_binding(&dir, &owner, &local, &lease).map(|(v,_)| v);
            assert_eq!(bind().unwrap()["savedModelDraft"]["snapshot"], snapshot);
            assert_eq!(local.receipt(id, &digest).unwrap().unwrap(), delivered);
            fs::write(&path, vec![0; bytes.len()]).unwrap();
            assert!(bind().is_none());
            fs::write(&path, bytes).unwrap();
            assert!(bind().is_some());
            local.db.execute("UPDATE events SET value=json_set(value,'$.receiptSha256',?1)
                WHERE operation_id=?2 AND json_extract(value,'$.outcome')='completed'",
                params![hash("other checkpoint"), id]).unwrap();
            assert!(bind().is_none());
        }
        #[test]
        fn rebind_after_export_uses_the_latest_private_checkpoint_even_when_copy_failed() {
            for case in ["published", "protected", "copy-error", "missing-snapshot", "wrong-session", "bad-source"] {
                let temp = tempfile::tempdir().unwrap();
                let dir = temp.path().join("session");
                fs::create_dir_all(dir.join("workpiece")).unwrap();
                let path = dir.join("workpiece/working.3dm");
                let bytes = b"the current native checkpoint";
                fs::write(&path, bytes).unwrap();
                let mut local = Store::open(dir.clone()).unwrap();
                let mut owner = scope();
                let spawn = format!("spawn-{}", owner.session_key);
                let birth = json!({"v":1,"pregrant":false,"pid":123,"originalPort":8999,
                    "spawnOperationId":spawn,"processToken":target()["processToken"]});
                owner.origin_spawn = Some(birth.clone());
                let granted = json!({"operationId":spawn,"outcome":"completed","target":target(),"birthProof":birth});
                local.save(&owner, Some((&spawn,&hash(&spawn),Some(&granted)))).unwrap();
                let id = format!("export-{}", hash("export-once"));
                let digest = hash(serde_json::to_vec(&target()).unwrap());
                let mut lease = TargetLease::open_at(temp.path(), &target(), &owner, &local, false).unwrap();
                owner.pending = Some(json!({"action":"exportModel","operationId":id,"digest":digest}));
                local.save(&owner, Some((&id, &digest, None))).unwrap();
                lease.begin(&owner).unwrap();
                let mut snapshot = empty_probe()["afterSnapshot"].clone();
                snapshot["objectCount"] = json!(1);
                snapshot["objects"] = json!([{"id":"abc","name":"侧面 02","geometryType":"Rhino.Geometry.Mesh",
                    "valid":true,"fingerprint":"mesh-v2"}]);
                let mut native = json!({"operationId":id,"sessionKey":owner.session_key,
                    "target":target(),"mode":"draft","outcome":"completed","afterSnapshot":snapshot,
                    "sourceState":{"pid":123,"processToken":target()["processToken"],"documentId":42,
                        "pathBefore":"","pathAfter":"","pathPreserved":true,"modifiedPreserved":true,
                        "modifiedBefore":true,"modifiedAfter":true},
                    "files":[{"path":path,"id":hash(bytes),"size":bytes.len(),"format":"3dm"}],
                    "readback":{"verified":true,"units":"Millimeters","objectCount":1,
                        "objects":[{"id":"abc","name":"侧面 02","valid":true,"type":"Mesh"}]}});
                match case {
                    "protected" => {
                        native["hostFileView"] = json!({"size":bytes.len(),"id":hash(bytes)});
                        native["rhinoFileView"] = json!({"size":bytes.len(),"id":hash("native")});
                        native["readback"]["publishedVerified"] = json!(true);
                        for (key,point) in [("min",json!([0,0,0])),("max",json!([1,2,3]))] {
                            snapshot["objects"][0][key] = point.clone();
                            native["readback"]["objects"][0][key] = point;
                        }
                        native["afterSnapshot"] = snapshot.clone();
                    }
                    "missing-snapshot" => { native.as_object_mut().unwrap().remove("afterSnapshot"); }
                    "wrong-session" => native["sessionKey"] = json!("other"),
                    "bad-source" => native["sourceState"]["documentId"] = json!(43),
                    _ => {}
                }
                record_mutation_reply(&mut local, &mut owner, &id, &digest, &native).unwrap();
                let public = json!({"source":"rhino","documentId":0,"target":target(),"readback":native["readback"],
                    "files":[{"id":"public-copy","path":"delivered.3dm","format":"3dm","size":bytes.len()}]});
                let result = tauri::async_runtime::block_on(finish_export(&mut local, &mut owner, &mut lease, &dir, (&id, &digest),
                    native.clone(), async |_, _, _| if case == "copy-error" {
                        Err("copy failed".into())
                    } else { Ok(public.clone()) }));
                assert_eq!(result.is_err(), case == "copy-error");
                local.save(&owner, Some(("later-read", "context", Some(&json!({"outcome":"completed"}))))).unwrap();
                drop(lease);
                drop(local);
                let mut local = Store::open(dir.clone()).unwrap();
                let mut owner = local.load().unwrap().unwrap();
                let mut lease = TargetLease::open_at(temp.path(), &target(), &owner, &local, false).unwrap();
                let cached = local.receipt(&id, &digest).unwrap().unwrap();
                assert_eq!(cached, if case == "copy-error" { native } else { public.clone() });
                assert!(local.receipt(&id, "changed-digest").is_err());
                let replay = tauri::async_runtime::block_on(finish_export(&mut local, &mut owner, &mut lease, &dir, (&id, &digest),
                    cached, async |_, _, _| panic!("a cached export cannot be published again")));
                if case == "copy-error" { assert!(replay.is_err()); } else { assert_eq!(replay.unwrap(), public); }
                let binding = saved_model_binding(&dir, &owner, &local, &lease).map(|(v,_)| v);
                if case == "protected" {
                    let (pinned, _file) = inventory_recovery::pinned_resume(&dir,&owner,&local,&lease).unwrap().unwrap();
                    assert_eq!(pinned["savedModelDraft"]["verifyPublishedFile"]["id"],hash("native"));
                }
                if !matches!(case, "published" | "protected" | "copy-error") {
                    assert!(binding.is_none(), "{case}");
                    continue;
                }
                assert_eq!(binding.unwrap()["savedModelDraft"]["snapshot"], snapshot);
                assert!(saved_empty_binding(&dir, &owner, &local, &lease).is_none());
                fs::write(&path, vec![0; bytes.len()]).unwrap();
                assert!(saved_model_binding(&dir, &owner, &local, &lease).is_none());
                fs::write(&path, bytes).unwrap();
                local.db.execute("UPDATE operations SET receipt=receipt || ' ' WHERE id=?1", [&id]).unwrap();
                assert!(saved_model_binding(&dir, &owner, &local, &lease).is_none());
            }
        }
        #[test]
        fn rebind_only_the_verified_saved_empty_draft_on_its_granted_target() {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            fs::create_dir_all(dir.join("workpiece")).unwrap();
            let path = dir.join("workpiece/working.3dm");
            fs::write(&path, b"empty").unwrap();
            let mut local = Store::open(dir.clone()).unwrap();
            let mut owner = scope();
            let spawn = format!("spawn-{}",owner.session_key);
            let birth = json!({"v":1,"pregrant":false,"pid":123,"originalPort":8999,
                "spawnOperationId":spawn,"processToken":target()["processToken"]});
            owner.origin_spawn = Some(birth.clone());
            let mut lease = TargetLease::open_at(temp.path(), &target(), &owner, &local, false).unwrap();
            lease.begin(&owner).unwrap();
            owner.has_checkpoint = true;
            let granted = json!({"operationId":spawn,"outcome":"completed","target":target(),"birthProof":birth});
            local.save(&owner, Some((&spawn,&hash(&spawn),Some(&granted)))).unwrap();
            let mut saved = empty_probe();
            saved["files"] = json!([{"path":path,"size":5,"id":hash("empty"),"format":"3dm"}]);
            saved["readback"] = json!({"verified":true,"objectCount":0,"objects":[],"units":"Millimeters"});
            saved["checkpoint"] = json!({"operationId":"call-probe:checkpoint","outcome":"completed",
                "target":target(),"files":saved["files"],"readback":saved["readback"],
                "sourceState":{"pid":123,"processToken":target()["processToken"],"documentId":42,
                    "modifiedBefore":false,"modifiedAfter":false,"pathBefore":"","pathAfter":""}});
            local.save(&owner, Some(("call-probe","digest",Some(&saved)))).unwrap();
            local.save(&owner, Some(("context","read",Some(&json!({"outcome":"completed"}))))).unwrap();
            let check = |s: &Scope| saved_empty_binding(&dir, s, &local, &lease).is_some();
            assert!(check(&owner));
            let mut wrong = owner.clone();
            wrong.pending = Some(json!({"operationId":"pending"}));
            assert!(!check(&wrong));
            wrong = owner.clone();
            wrong.workspace_id = "another".into();
            assert!(!check(&wrong));
            fs::write(&path, b"other").unwrap();
            assert!(!check(&owner));
            fs::write(&path, b"empty").unwrap();
            for (key,value) in [("/target/port",json!(9001)),("/checkpoint/sourceState/modifiedAfter",json!(true)),
                ("/readback/objectCount",json!(1)),("/afterSnapshot/tolerance", json!(0.1)),
                ("/outcome",json!("unknown")),("/checkpoint/operationId",json!("stale"))] {
                let mut invalid = saved.clone();
                *invalid.pointer_mut(key).unwrap() = value;
                local.save(&owner, Some(("call-probe","digest",Some(&invalid)))).unwrap();
                assert!(saved_empty_binding(&dir,&owner,&local,&lease).is_none(),"{key}");
            }
        }
        #[test]
        fn only_reconcile_an_explicit_empty_save_failure_on_the_same_clean_draft() {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path().join("session");
            fs::create_dir_all(dir.join("workpiece")).unwrap();
            let mut local = Store::open(dir.clone()).unwrap();
            let mut owner = scope();
            let id = "call-probe";
            let digest = "probe-digest";
            owner.origin_spawn = Some(json!({"v":1,"pregrant":false,"pid":123,
                "spawnOperationId":format!("spawn-{}",owner.session_key),"processToken":target()["processToken"]}));
            let mut lease = TargetLease::open_at(temp.path(), &target(), &owner, &local, false).unwrap();
            owner.pending = Some(json!({"operationId":id,"action":"call","name":"run_python","digest":digest}));
            lease.begin(&owner).unwrap();
            // Older builds recorded the digest only in the target lease.
            owner.pending = Some(json!({"operationId":id,"action":"checkpoint","reason":"missing proof"}));
            let mut receipt = empty_probe();
            receipt["outcome"] = json!("unknown");
            receipt["adapterOutcome"] = json!("completed");
            receipt["error"] = json!({"code":"RHINO_CHECKPOINT_UNCONFIRMED"});
            let error = json!({"payload":{"error":"Failed",
                "message":"The independent Rhino checkpoint could not be written."}});
            receipt["checkpoint"] = json!({"operationId":"call-probe:checkpoint","outcome":"unknown",
                "toolOutcome":"completed","target":target(),"checkpointFailed":true,
                "error":{"code":"RHINO_MCP_CHECKPOINT_FAILED"},
                "receipt":{"content":[{"type":"text","text":error.to_string()}]}});
            for (path, value) in [
                ("/adapterOutcome", json!("unknown")),
                ("/checkpoint/receipt", Value::Null),
                ("/checkpoint/error/code", json!("RHINO_MCP_CHECKPOINT_UNVERIFIED")),
                ("/checkpoint/receipt/content/0/text", json!("connection lost")),
                ("/afterSnapshot/objectCount", json!(1)),
            ] {
                let mut wrong = receipt.clone();
                *wrong.pointer_mut(path).unwrap() = value;
                local.save(&owner, Some((id,digest,Some(&wrong)))).unwrap();
                assert!(EmptyDraftRecovery::load(&dir,&owner,&local,&lease).is_err(), "{path}");
            }
            local.save(&owner, Some((id,digest,Some(&receipt)))).unwrap();
            let mut other = owner.clone();
            other.workspace_id = "other".into();
            assert!(EmptyDraftRecovery::load(&dir,&other,&local,&lease).is_err());
            let binding = json!({"outcome":"completed","target":target(),
                "birthProof":owner.origin_spawn,"recoveredEmptyDraft":true,
                "identity":{"pid":123,"documentId":42,"processStartTimeUtcTicks":"638000000000000000",
                    "processToken":"638000000000000000",
                    "objectCount":0,"documentModified":false,"documentPath":""}});
            for (path, value) in [
                ("/outcome", json!("unknown")),
                ("/recoveredEmptyDraft", json!(false)),
                ("/birthProof", Value::Null),
                ("/identity/documentId", json!(43)),
                ("/identity/processStartTimeUtcTicks", json!("638000000000000001")),
                ("/identity/documentModified", json!(true)),
                ("/identity/objectCount", json!(2)),
                ("/identity/documentPath", json!("other.3dm")),
            ] {
                let mut wrong = binding.clone();
                *wrong.pointer_mut(path).unwrap() = value;
                let recovery = EmptyDraftRecovery::load(&dir,&owner,&local,&lease).unwrap();
                assert!(recovery.settle(&dir,&mut owner,&mut local,&mut lease,&wrong).is_err(), "{path}");
                assert!(local.load().unwrap().unwrap().pending.is_some());
                assert!(lease.store.load().unwrap().unwrap().pending.is_some());
            }
            let recovery = EmptyDraftRecovery::load(&dir,&owner,&local,&lease).unwrap();
            recovery.settle(&dir,&mut owner,&mut local,&mut lease,&binding).unwrap();
            let saved = local.load().unwrap().unwrap();
            assert!(saved.pending.is_none() && !saved.has_checkpoint);
            assert!(lease.store.load().unwrap().unwrap().pending.is_none());
            let cached = local.receipt(id,digest).unwrap().unwrap();
            assert_eq!(cached["outcome"],"completed");
            assert_eq!(cached["result"],receipt["result"]);
            assert_eq!(cached["checkpointReconciliation"]["priorCheckpoint"],receipt["checkpoint"]);
            assert!(cached["files"].is_null() && cached["readback"].is_null());
            assert!(EmptyDraftRecovery::load(&dir,&saved,&local,&lease).is_err());
        }
        #[test]
        fn completed_transport_receipt_is_saved_while_validation_remains_pending() {
            let temp = tempfile::tempdir().unwrap();
            let mut store = Store::open(temp.path().join("session")).unwrap();
            let mut scope = scope();
            let reply = json!({"outcome":"completed","target":target(),"result":{"content":"original"}});
            scope.pending = Some(json!({"operationId":"write-1"}));
            store.save(&scope, Some(("write-1","digest",None))).unwrap();
            record_mutation_reply(&mut store, &mut scope, "write-1", "digest", &reply).unwrap();
            assert_eq!(store.receipt("write-1", "digest").unwrap(), Some(reply.clone()));
            assert_eq!(store.load().unwrap().unwrap().pending, scope.pending);
            assert!(scope.pending.is_some());
            scope.pending = None;
            store.save(&scope, None).unwrap();
            assert!(store.load().unwrap().unwrap().pending.is_none());
            assert_eq!(store.receipt("write-1", "digest").unwrap(), Some(reply));
        }
        #[test]
        fn target_identity_requires_exact_kernel_document_owner_and_version() {
            let target = target();
            let identity = json!({"pid":123,"documentId":42,"processStartTimeUtcTicks":"638000000000000000","objectCount":0});
            assert!(target_valid(&target, Some(&identity), "draft", 9).is_ok());
            for (key, value) in [
                ("slotId", json!(1)),
                ("pid", json!(0)),
                ("port", json!(65536)),
                ("owned", json!(false)),
                ("version", json!("8")),
                ("documentId", json!(0)),
                ("processToken", json!(638000000000000000u64)),
                ("processToken", json!("638000000000000001")),
            ] {
                let mut invalid = target.clone();
                invalid[key] = value;
                assert!(target_valid(&invalid, Some(&identity), "draft", 9).is_err());
            }
            assert!(target_valid(
                &target,
                Some(&json!({"pid":124,"documentId":42,"objectCount":0})),
                "draft",
                9
            )
            .is_err());
            let mut unpinned = target.clone();
            unpinned.as_object_mut().unwrap().remove("processToken");
            assert!(target_valid(&unpinned, None, "draft", 9).is_err());
            assert!(target_valid(
                &target,
                Some(&json!({"pid":123,"documentId":43,"objectCount":0})),
                "draft",
                9
            )
            .is_err());
            assert!(target_valid(
                &target,
                Some(&json!({"pid":123,"documentId":42})),
                "draft",
                9
            )
            .is_err());
        }
        #[test]
        fn camera_look_at_points_are_distinct_from_the_native_document_binding() {
            let viewport = json!({
                "boxMin":{"x":-65,"y":-38,"z":-12}, "boxMax":{"x":65,"y":38,"z":14},
                "displayMode":"Shaded", "target":{"x":0,"y":0,"z":0},
                "cameraLocation":{"x":130,"y":-150,"z":105}, "width":900, "height":650
            });
            let args = checked_call_arguments("get_viewport_image", &viewport).unwrap();
            assert_eq!(args["target"], json!({"x":0,"y":0,"z":0}));
            let camera = json!({"location":{"x":3,"y":2,"z":1},"target":{"x":-1.25,"y":0,"z":0.5}});
            assert!(checked_call_arguments("set_camera", &camera).is_ok());
            for name in ["get_viewport_image", "set_camera"] {
                assert!(checked_call_arguments(name, &json!({})).is_ok());
            }
        }
        #[test]
        fn malformed_camera_points_report_a_correctable_argument_error() {
            for name in ["get_viewport_image", "set_camera"] {
                for point in [
                    Value::Null, json!("other-slot"), json!([0, 0, 0]), target(),
                    json!({"x":0,"y":0}), json!({"x":"0","y":0,"z":0}),
                    json!({"x":0,"y":false,"z":0}), json!({"x":0,"y":0,"z":null}),
                    json!({"x":0,"y":0,"z":{"documentId":42}}),
                    json!({"x":0,"y":0,"z":0,"slot":"other"}),
                    json!({"x":0,"y":0,"z":0,"path":"other.3dm"}),
                ] {
                    let args = json!({"target":point});
                    let error = checked_call_arguments(name, &args).unwrap_err();
                    assert!(error.starts_with("RHINO_INVALID_CAMERA_TARGET:"), "{name} {args}");
                }
            }
        }
        #[test]
        fn camera_exception_cannot_select_a_document_path_or_router() {
            let point = json!({"x":1,"y":2,"z":3});
            for name in ["get_viewport_image", "set_camera"] {
                for field in [
                    "slot", "slotId", "slot_id", "pid", "port", "documentId", "processToken",
                    "routerPath", "home", "workingDirectory", "originSpawn", "recoverEmptyDraft",
                    "repair", "repairOf", "emptyRetry", "emptyRetryOf", "path", "filePath", "savePath", "outputPath",
                ] {
                    let args = json!({"target":point, (field):"other"});
                    let error = checked_call_arguments(name, &args).unwrap_err();
                    assert!(error.contains("原生工作件绑定"), "{name} {field}");
                }
            }
            for name in ["run_python", "get_context", "set_camera_extra", "get_viewport_image_v2"] {
                assert!(checked_call_arguments(name, &json!({"target":point})).is_err());
            }
            for name in ["open_doc", "save_doc", "close_doc", "import_file", "export_doc", "spawn_slot"] {
                assert!(checked_call_arguments(name, &json!({})).is_err());
            }
        }
        #[test]
        fn capability_projection_keeps_code_files_and_viewport_side_effects_out_of_workspace_reads()
        {
            let catalog = json!({"tools":[{"name":"run_python","annotations":{"readOnlyHint":true}},{"name":"run_csharp"},{"name":"get_context"},{"name":"get_viewport_image"},{"name":"save_doc"},{"name":"close_doc"},{"name":"set_layer_material"}]});
            let workspace = catalog_view(&catalog, HarnessPermission::Workspace).unwrap();
            assert_eq!(
                workspace["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|tool| tool["name"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                vec!["get_context", "set_layer_material"]
            );
            assert_eq!(workspace["requiresFullPermission"], true);
            let full = catalog_view(&catalog, HarnessPermission::Full).unwrap();
            assert_eq!(full["tools"].as_array().unwrap().len(), 5);
            let readonly = catalog_view(&catalog, HarnessPermission::ReadOnly).unwrap();
            assert_eq!(readonly["tools"], json!([{"name":"get_context","annotations":{"readOnlyHint":true}}]));
            assert!(geometry_read("get_viewport_image"));
            assert!(!diagnostic_read("get_viewport_image"));
            assert!(!safe_read("get_viewport_image"));
        }
        #[test]
        fn official_catalog_exposes_the_same_geometry_read_policy_as_the_tool_dispatcher() {
            let catalog = json!({"tools":[
                {"name":"get_context"},
                {"name":"make_surface","annotations":{"readOnlyHint":true,"destructiveHint":true}},
                {"name":"run_python","annotations":{"readOnlyHint":true}},
                {"name":"get_viewport_image","annotations":null}
            ]});
            let full = catalog_view(&catalog, HarnessPermission::Full).unwrap();
            for tool in full["tools"].as_array().unwrap() {
                let name = tool["name"].as_str().unwrap();
                assert_eq!(tool["annotations"]["readOnlyHint"], geometry_read(name), "{name}");
            }
            assert_eq!(full["tools"][1]["annotations"]["destructiveHint"], true);
        }
        #[test]
        fn pending_and_raw_tool_completion_survive_reopen_and_diagnostics_do_not_clear_unknown() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            let mut stored = scope();
            stored.pending = Some(json!({"operationId":"write","action":"call"}));
            let raw = json!({"outcome":"unknown","toolOutcome":"completed","result":{"content":[{"type":"text","text":"real tool result"}]},"checkpoint":{"outcome":"unknown"}});
            {
                let mut store = Store::open(directory.clone()).unwrap();
                store
                    .save(&stored, Some(("write", "args-hash", Some(&raw))))
                    .unwrap();
            }
            let mut store = Store::open(directory.clone()).unwrap();
            let restored = store.load().unwrap().unwrap();
            assert_eq!(restored.pending, stored.pending);
            assert_eq!(
                store.receipt("write", "args-hash").unwrap(),
                Some(raw.clone())
            );
            assert!(store.receipt("write", "different").is_err());
            store
                .save(
                    &restored,
                    Some((
                        "diagnostic",
                        "read-hash",
                        Some(&json!({"outcome":"completed","result":{"content":[]}})),
                    )),
                )
                .unwrap();
            assert_eq!(store.load().unwrap().unwrap().pending, stored.pending);
            assert_eq!(store.receipt("write", "args-hash").unwrap(), Some(raw));
            assert!(store
                .save(&restored, Some(("write", "different", None)))
                .is_err());
        }
        #[test]
        fn inspect_reads_committed_pending_while_the_operation_owns_its_scope_lock() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            let mut store = Store::open(directory.clone()).unwrap();
            let mut stored = scope();
            stored.pending = Some(json!({"operationId":"running"}));
            store.save(&stored, None).unwrap();
            let before = std::time::Instant::now();
            let inspected = inspect_directory(&directory).unwrap().unwrap();
            assert_eq!(inspected.pending, stored.pending);
            assert!(before.elapsed() < Duration::from_secs(1));
            assert!(Store::open(directory.clone()).is_err());
            assert!(inspect_directory(&temp.path().join("missing"))
                .unwrap()
                .is_none());
            assert!(!temp.path().join("missing").exists());
        }
        #[test]
        fn complete_sixteen_megabyte_sdk_receipt_is_not_downgraded_by_native_storage() {
            let temp = tempfile::tempdir().unwrap();
            let mut store = Store::open(temp.path().join("session")).unwrap();
            let receipt = json!({"outcome":"completed","result":{"content":[{"type":"text","text":"x".repeat(16*1024*1024)}]}});
            store
                .save(&scope(), Some(("large", "same", Some(&receipt))))
                .unwrap();
            assert_eq!(store.receipt("large", "same").unwrap(), Some(receipt));
        }
        #[test]
        fn session_database_rejects_hardlinks_and_uses_the_verified_long_path() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp
                .path()
                .join("x".repeat(100))
                .join("y".repeat(100))
                .join("z".repeat(80));
            {
                let mut store = Store::open(directory.clone()).unwrap();
                store.save(&scope(), None).unwrap();
            }
            assert!(directory.to_string_lossy().len() > 260);
            assert_eq!(
                Store::open(directory.clone())
                    .unwrap()
                    .load()
                    .unwrap()
                    .unwrap()
                    .session_key,
                scope().session_key
            );
            let file = directory.join("rhino-official.sqlite3");
            let alias = temp.path().join("linked.sqlite3");
            fs::hard_link(file, alias).unwrap();
            assert!(Store::open(directory).is_err());
        }
        #[test]
        fn checkpoint_file_reports_only_bound_native_failures() {
            const DIFFERENT: &str = "Native checkpoint geometry differs from the bound document.";
            const UNKNOWN_REASON: &str = "Rhino 保存缺少实际 3DM 重读证据";
            let make = |message: &str| {
                let body = json!({"payload":{"error":"Failed","message":message}});
                json!({"operationId":"call-test","target":target(),"outcome":"completed",
                    "toolOutcome":"completed","checkpoint":{
                        "operationId":"call-test:checkpoint","target":target(),"outcome":"completed",
                        "checkpointFailed":true,"toolOutcome":"completed",
                        "error":{"code":"RHINO_MCP_CHECKPOINT_FAILED"},
                        "receipt":{"content":[{"type":"text","text":body.to_string()}]}
                    }})
            };
            let error = |reply: &Value| verify_checkpoint(Path::new("."), reply).unwrap_err();
            assert_eq!(error(&make(DIFFERENT)), "Rhino 草稿重读时，几何与原文档不一致。");
            let reply = make(&format!("{DIFFERENT} Object #2 (Brep)."));
            assert_eq!(error(&reply), "Rhino 草稿重读时，第 2 个对象（Brep）的几何与原文档不一致。");
            let mut export = make("Checkpoint object attributes changed during readback (material).")["checkpoint"].clone();
            export["operationId"] = json!("export-test");
            assert_eq!(error(&export), "Rhino 草稿重读时，对象材质与原文档不一致。");
            for tail in [" Object #2 (Brep). private", " Object #2 (private).", " Object #0 (Brep).",
                " Object #5001 (Mesh).", " Object #02 (SubD).", " Object #2 (Brep).\n"] {
                assert_eq!(error(&make(&format!("{DIFFERENT}{tail}"))), UNKNOWN_REASON);
            }
            for (path, value) in [
                ("/checkpoint/operationId", json!("another:checkpoint")),
                ("/checkpoint/target/documentId", json!(99)),
                ("/checkpoint/error/code", json!("RHINO_MCP_CHECKPOINT_UNVERIFIED")),
                ("/checkpoint/checkpointFailed", json!(false)),
                ("/checkpoint/toolOutcome", json!("unknown")),
                ("/checkpoint/receipt/content/0/text", json!("private")),
                ("/checkpoint/receipt/content/0/type", json!("image")),
            ] {
                let mut changed = reply.clone();
                *changed.pointer_mut(path).unwrap() = value;
                assert_eq!(error(&changed), UNKNOWN_REASON);
            }
        }
        #[test]
        fn checkpoint_file_reports_disk_and_receipt_size_errors_separately() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            fs::create_dir_all(directory.join("workpiece")).unwrap();
            let path = directory.join("workpiece/working.3dm");
            let mut proof = json!({
                "files": [{"id":hash(b"abc"), "path":path, "format":"3dm"}],
                "readback":{"verified":true, "objectCount":1}
            });
            let error = |reply: &Value| verify_checkpoint(&directory, reply).unwrap_err();
            fs::write(&path, b"").unwrap();
            assert_eq!(error(&proof), "Rhino 草稿文件为 0 字节，请检查磁盘剩余空间。");
            File::create(&path).unwrap().set_len(MAX_MODEL_BYTES + 1).unwrap();
            assert_eq!(error(&proof), "Rhino 草稿文件为 134217729 字节，超过 128 MiB 上限。");
            fs::write(&path, b"abc").unwrap();
            let invalid = "Rhino 草稿回执中的文件大小缺失或无效，磁盘文件为 3 字节。";
            assert_eq!(error(&proof), invalid);
            for size in [json!(null), json!(-1), json!(3.5), json!("3")] {
                proof["files"][0]["size"] = size;
                assert_eq!(error(&proof), invalid);
            }
            proof["files"][0]["size"] = json!(4);
            assert_eq!(error(&proof), "Rhino 草稿大小不一致，回执为 4 字节，磁盘文件为 3 字节。");
            proof["files"][0]["size"] = json!(3);
            assert!(verify_checkpoint(&directory, &proof).is_ok());
            fs::write(&path, b"xyz").unwrap();
            assert_eq!(error(&proof), "Rhino 保存文件 SHA256 不匹配");
        }
        #[test]
        fn checkpoint_file_must_match_the_exact_native_path_size_hash_and_readback() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            fs::create_dir_all(directory.join("workpiece")).unwrap();
            let path = directory.join("workpiece/working.3dm");
            fs::write(&path, b"fixture bytes, not a real model").unwrap();
            let bytes = fs::read(&path).unwrap();
            let proof = json!({"files":[{"id":hash(&bytes),"path":path,"format":"3dm","size":bytes.len()}],"readback":{"verified":true,"objectCount":1}});
            assert!(verify_checkpoint(&directory, &proof).is_ok());
            let mut wrong = proof.clone();
            wrong["files"][0]["path"] = json!(temp.path().join("other.3dm"));
            assert!(verify_checkpoint(&directory, &wrong).is_err());
            let mut wrong = proof.clone();
            wrong["files"][0]["id"] = json!("0".repeat(64));
            assert!(verify_checkpoint(&directory, &wrong).is_err());
            let mut wrong = proof.clone();
            wrong["readback"]["verified"] = json!(false);
            assert!(verify_checkpoint(&directory, &wrong).is_err());
            fs::write(&path, b"changed").unwrap();
            assert!(verify_checkpoint(&directory, &proof).is_err());
        }
        #[test]
        fn export_releases_verified_local_failures_but_keeps_uncertain_targets_blocked() {
            for case in ["copy-error", "empty", "success", "bad-hash", "unknown"] {
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path();
                let dir = root.join("session");
                fs::create_dir_all(dir.join("workpiece")).unwrap();
                let path = dir.join("workpiece/working.3dm");
                let bytes = b"checkpoint fixture";
                fs::write(&path, bytes).unwrap();
                let mut reply = json!({
                    "outcome":"completed", "operationId":"export-1",
                    "files":[{"id":hash(bytes),"path":path,"format":"3dm","size":bytes.len()}],
                    "readback":{"verified":true,"objectCount":1}
                });
                match case {
                    "bad-hash" => reply["files"][0]["id"] = json!("invalid"),
                    "empty" => reply["readback"]["objectCount"] = json!(0),
                    "unknown" => reply["outcome"] = json!("unknown"),
                    _ => {}
                }
                let mut local = Store::open(dir.clone()).unwrap();
                let mut owner = scope();
                let mut lease = TargetLease::open_at(root, &target(), &owner, &local, false).unwrap();
                owner.pending = Some(json!({"action":"exportModel","operationId":"export-1","digest":"d"}));
                lease.begin(&owner).unwrap();
                record_mutation_reply(&mut local, &mut owner, "export-1", "d", &reply).unwrap();
                let published = json!({"source":"rhino","readback":{"verified":true}});
                let delivery = tauri::async_runtime::block_on(finish_export(
                    &mut local, &mut owner, &mut lease, &dir, ("export-1", "d"), reply.clone(),
                    async |_, _, _| match case {
                        "copy-error" => Err("destination unavailable".into()),
                        "success" => Ok(published.clone()),
                        _ => panic!("must not attempt local publication for {case}"),
                    },
                ));
                let settled = matches!(case, "copy-error" | "empty" | "success");
                let saved = local.load().unwrap().unwrap();
                assert_eq!(saved.has_checkpoint, settled, "{case}");
                assert_eq!(saved.pending.is_none(), settled, "{case}");
                assert_eq!(lease.store.load().unwrap().unwrap().pending.is_none(), settled, "{case}");
                let receipt = local.receipt("export-1", "d").unwrap().unwrap();
                match case {
                    "success" => assert_eq!(delivery.unwrap(), published),
                    "unknown" => assert_eq!(delivery.unwrap(), reply),
                    _ => assert!(delivery.is_err(), "{case}"),
                }
                assert_eq!(receipt, if case == "success" { published } else { reply });
                if case == "copy-error" || case == "empty" {
                    assert!(tauri::async_runtime::block_on(finish_export(
                        &mut local, &mut owner, &mut lease, &dir, ("export-1", "d"), receipt,
                        async |_, _, _| panic!("must not publish the same operation twice"),
                    )).is_err());
                }
                drop(lease);
                let mut other = scope();
                other.session_key = "c".repeat(64);
                assert_eq!(TargetLease::open_at(root, &target(), &other, &local, false).is_ok(), settled);
            }
        }
        #[test]
        fn gate_is_shared_only_by_the_same_account_conversation_workspace() {
            let a = scope_gate("account-a:chat-a:workspace-a").unwrap();
            let again = scope_gate("account-a:chat-a:workspace-a").unwrap();
            let other = scope_gate("account-a:chat-b:workspace-b").unwrap();
            assert!(Arc::ptr_eq(&a, &again));
            assert!(!Arc::ptr_eq(&a, &other));
        }
        #[test]
        fn physical_target_quarantine_blocks_other_scopes_and_persists_for_diagnostics() {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let mut a = scope();
            a.pending = Some(json!({"operationId":"write-a","digest":"a-digest"}));
            let mut local_a = Store::open(root.join("local-a")).unwrap();
            local_a
                .save(&a, Some(("write-a", "a-digest", None)))
                .unwrap();
            let mut lease = TargetLease::open_at(root, &target(), &a, &local_a, false).unwrap();
            lease.begin(&a).unwrap();
            let mut b = scope();
            b.workspace_id = "other-workspace".into();
            b.session_key = "c".repeat(64);
            let local_b = Store::open(root.join("local-b")).unwrap();
            assert!(TargetLease::open_at(root, &target(), &b, &local_b, false).is_err());
            drop(lease);
            assert!(TargetLease::open_at(root, &target(), &b, &local_b, false).is_err());
            {
                let diagnostic = TargetLease::open_at(root, &target(), &b, &local_b, true).unwrap();
                assert_eq!(diagnostic.store.load().unwrap().unwrap().pending, a.pending);
            }
            let mut other = target();
            other["pid"] = json!(124);
            assert!(TargetLease::open_at(root, &other, &b, &local_b, false).is_ok());
            let mut reused = target();
            reused["processToken"] = json!("638000000000000001");
            assert!(TargetLease::open_at(root, &reused, &b, &local_b, false).is_ok());
            // A later scope must not clear even a known original completion.
            a.pending = None;
            local_a
                .save(
                    &a,
                    Some(("write-a", "a-digest", Some(&json!({"outcome":"completed"})))),
                )
                .unwrap();
            assert!(TargetLease::open_at(root, &target(), &b, &local_b, false).is_err());
            // The original scope can reconcile its own already durable terminal
            // fact after a crash between local commit and target-lease release.
            drop(TargetLease::open_at(root, &target(), &a, &local_a, false).unwrap());
            assert!(TargetLease::open_at(root, &target(), &b, &local_b, false).is_ok());
        }
        #[test]
        fn named_current_target_uses_the_real_document_filename_without_opening_a_file() {
            let identity =
                json!({"documentName":"Ä-模型.3dm","documentPath":"E:\\models\\Ä-模型.3dm"});
            assert!(matching_name(&identity, Some("ä-模型.3dm")).is_ok());
            assert!(matching_name(&identity, Some("different.3dm")).is_err());
            assert!(matching_name(&identity, Some("../Ä-模型.3dm")).is_err());
        }
        #[test]
        fn private_transport_predispatch_rejections_are_distinct_from_unknown_dispatch() {
            let before = transport_failure(
                "call",
                Some(&target()),
                "钱包账户已切换，Rhino 操作尚未发送".into(),
            );
            assert_eq!(before["outcome"], "rejected");
            assert_eq!(before["toolsNotDispatched"], true);
            let after = transport_failure(
                "call",
                Some(&target()),
                "NATIVE_EXECUTION_OUTCOME_UNKNOWN: response expired".into(),
            );
            assert_eq!(after["outcome"], "unknown");
            assert!(after.get("toolsNotDispatched").is_none());
        }
        #[test]
        fn recheck_only_the_same_completed_spawn_after_a_failed_identity_probe() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            let mut owner = scope();
            owner.target = None;
            let id = format!("spawn-{}", owner.session_key);
            let digest = hash(&id);
            let birth = json!({"v":1,"pregrant":false,"spawnOperationId":id,
                "pid":123,"version":"9","processToken":target()["processToken"],
                "scopeHash":"d".repeat(64),"receipt":{"content":[]}});
            owner.origin_spawn = Some(birth.clone());
            owner.pending = Some(json!({"operationId":id,"action":"spawnDraft","digest":digest}));
            let reply = json!({"outcome":"completed","operationId":id,"target":target(),"birthProof":birth,
                "sessionKey":owner.session_key,"mode":"draft",
                "identity":{"pid":123,"documentId":42,"processStartTimeUtcTicks":target()["processToken"],
                    "documentModified":false,"documentPath":"","objectCount":0}});
            let mut store = Store::open(directory.clone()).unwrap();
            record_mutation_reply(&mut store, &mut owner, &id, &digest, &reply).unwrap();
            let failed = json!({"outcome":"rejected","error":{"code":"RHINO_MCP_IDENTITY_UNAVAILABLE"}});
            let error = confirm_spawn_binding(&reply, &failed).unwrap_err();
            assert!(error.starts_with("RHINO_PREPARATION_REJECTED:") && error.contains("原文档"));
            drop(store);
            let mut store = Store::open(directory).unwrap();
            let retained = store.load().unwrap().unwrap();
            let original = pending_spawn_for_recheck(&retained, &store).unwrap();
            assert_eq!(original, reply);
            assert!(confirm_spawn_binding(&original, &reply).is_ok());
            for (field, value) in [("documentPath",json!("existing.3dm")), ("documentModified",json!(true)), ("documentModified",Value::Null)] {
                let mut changed = reply.clone();
                changed["identity"][field] = value;
                assert!(confirm_spawn_binding(&changed, &changed).is_err());
            }
            // A router can switch ports during startup. The final endpoint in
            // the completed receipt must match the new probe, not the launch port.
            let mut moved = reply.clone();
            moved["target"]["port"] = json!(9010);
            assert!(confirm_spawn_binding(&original, &moved).is_err());
            for (field, changed) in [("/target/documentId", json!(43)), ("/identity/documentModified",json!(true)),
                ("/identity/documentPath",json!("other.3dm")),
                ("/target/processToken",json!("638000000000000001")), ("/birthProof/pregrant",json!(true)),
                ("/identity/objectCount",json!(1)), ("/outcome",json!("unknown"))] {
                let mut invalid = reply.clone();
                *invalid.pointer_mut(field).unwrap() = changed;
                assert!(confirm_spawn_binding(&original, &invalid).is_err(), "{field}");
                store.save(&owner, Some((&id,&digest,Some(&invalid)))).unwrap();
                assert!(pending_spawn_for_recheck(&retained, &store).is_err(), "{field}");
            }
            store.save(&owner, Some((&id,&digest,Some(&reply)))).unwrap();
            for action in ["call", "checkpoint", "exportModel", "closeOwned"] {
                let mut wrong = retained.clone();
                wrong.pending.as_mut().unwrap()["action"] = json!(action);
                assert_eq!(pending_spawn_for_recheck(&wrong, &store).unwrap_err(), UNKNOWN);
            }
            let mut wrong = retained.clone();
            wrong.pending.as_mut().unwrap()["digest"] = json!("stale");
            assert!(pending_spawn_for_recheck(&wrong, &store).is_err());
            let mut wrong = retained.clone();
            wrong.target = Some(target());
            assert!(pending_spawn_for_recheck(&wrong, &store).is_err());
            let timeout = json!({"outcome":"unknown","spawnFailure":"startup_timeout"});
            store.save(&owner, Some((&id,&digest,Some(&timeout)))).unwrap();
            let message = pending_spawn_for_recheck(&retained, &store).unwrap_err();
            assert!(message.starts_with("RHINO_OUTCOME_UNKNOWN:") && message.contains("许可"));
            assert!(message.contains("_MCPStatus") && message.contains("在本对话中请求重试"));
            let failed = json!({"outcome":"unknown","spawnFailure":"nuget_unavailable"});
            store.save(&owner, Some((&id,&digest,Some(&failed)))).unwrap();
            let failure = pending_spawn_for_recheck(&retained, &store).unwrap_err();
            assert!(failure.contains("NuGet") && failure.contains("未派发建模"));
            let rejected = json!({"outcome":"rejected","error":{"code":"RHINO_MCP_NUGET_UNAVAILABLE"}});
            assert!(prepare_failure(false, &rejected).contains("NuGet"));
            let legacy = json!({"outcome":"unknown", "receivedTerminalReceipt":true,
                "result":{"content":[{"type":"text","text":json!({"error":{"code":"startup_timeout",
                    "message":"private path or arbitrary router text"}}).to_string()}]}});
            store.save(&owner, Some((&id,&digest,Some(&legacy)))).unwrap();
            let original = store.receipt(&id, &digest).unwrap().unwrap();
            assert_eq!(pending_spawn_for_recheck(&retained, &store).unwrap_err(), message);
            assert_eq!(store.receipt(&id, &digest).unwrap().unwrap(), original);
            let no_code = json!({"receivedTerminalReceipt":true,
                "result":{"content":[{"type":"text","text":"startup_timeout"}]}});
            assert!(legacy_spawn_timeout(&no_code).is_none());
            store.save(&owner, Some((&id,&digest,None))).unwrap();
            let missing = pending_spawn_for_recheck(&retained, &store).unwrap_err();
            assert!(missing.contains("当前对话不会重复启动") && missing.contains("新建对话"));
            assert_eq!(store.load().unwrap().unwrap().pending, owner.pending);
        }
        #[test]
        fn startup_timeout_diagnostics_match_legacy_receipts_and_never_echo_router_output() {
            let legacy = |message: &str| json!({
                "outcome":"unknown", "spawnFailure":"startup_timeout", "receivedTerminalReceipt":true,
                "result":{"content":[{"type":"text","text":json!({
                    "error":{"code":"startup_timeout","message":message}
                }).to_string()}]}
            });
            for (code, detail, raw) in [
                ("exited_before_bind", "Rhino 进程在建模服务连接前退出",
                 "Rhino private/path exited with code 144 before binding port 4567"),
                ("window_not_ready", "Rhino 进程已在运行，但启动界面尚未就绪",
                 "Rhino private/path is running but never created a main window"),
                ("listener_not_ready", "Rhino 已创建窗口，但建模服务未监听",
                 "Rhino private/path has a main window but did not bind port 4567"),
                ("concurrent_launch", "另一次 Rhino 启动尚未就绪",
                 "Rhino private/path was already being launched by another router but never became ready"),
                ("concurrent_launch", "另一次 Rhino 启动尚未就绪",
                 "Waited 120s for a sibling Rhino private/path to become ready but none did."),
            ] {
                let current = unconfirmed_spawn(&json!({
                    "outcome":"unknown", "spawnFailure":"startup_timeout", "spawnDiagnostic":code, "error":{"message":"private/path"}
                }));
                assert!(current.starts_with("RHINO_OUTCOME_UNKNOWN: "));
                assert!(current.contains(detail) && current.contains("启动") && current.contains("未派发建模"));
                assert!(!current.contains("private") && !current.contains("4567"));
                let mut old = legacy(raw);
                assert_eq!(unconfirmed_spawn(&old), current);
                old.as_object_mut().unwrap().remove("spawnFailure");
                assert_eq!(unconfirmed_spawn(&old), current);
            }
            let generic = unconfirmed_spawn(&json!({"outcome":"unknown","spawnFailure":"startup_timeout"}));
            let mut ambiguous = legacy("is running but never created a main window; has a main window but did not bind port 4567");
            assert_eq!(unconfirmed_spawn(&ambiguous), generic);
            ambiguous["receivedTerminalReceipt"] = json!(false);
            assert_eq!(unconfirmed_spawn(&ambiguous), generic);
            let mut untrusted = legacy("is running but never created a main window");
            untrusted["result"]["content"][0]["type"] = json!("image");
            assert_eq!(unconfirmed_spawn(&untrusted), generic);
            let oversized = legacy(&format!("{} is running but never created a main window", "x".repeat(16384)));
            assert_eq!(unconfirmed_spawn(&oversized), generic);
            assert_eq!(unconfirmed_spawn(&json!({"outcome":"unknown","spawnFailure":"startup_timeout",
                "spawnDiagnostic":"private path", "error":{"message":"is running but never created a main window"}})), generic);
        }

        #[test]
        fn direct_default_version_selects_only_an_available_official_fresh_draft() {
            let draft = json!({"action":"prepare","mode":"draft","useExistingWorkspace":false});
            assert_eq!(select_major(&draft, None, |major| major == 8).unwrap(), 8);
            assert_eq!(select_major(&draft, None, |_| true).unwrap(), 9);
            assert_eq!(select_major(&draft, None, |_| false).unwrap(), 9);
            let no_probe = |_| panic!("explicit or existing target must not be probed");
            let mut saved = scope();
            saved.major = 8;
            assert_eq!(select_major(&draft, Some(&saved), no_probe).unwrap(), 8);
            for (field, value) in [("mode", json!("live")), ("action", json!("direct3dm")),
                ("useExistingWorkspace", json!(true)), ("documentName", json!("part.3dm")),
                ("selection", json!({"slotId":"known"}))] {
                let mut pinned = draft.clone();
                pinned[field] = value;
                assert_eq!(select_major(&pinned, None, no_probe).unwrap(), 9);
            }
            let mut explicit = draft;
            for major in [8, 9] {
                explicit["requestedMajor"] = json!(major);
                assert_eq!(select_major(&explicit, None, no_probe).unwrap(), major);
            }
            explicit["requestedMajor"] = json!(7);
            assert!(select_major(&explicit, None, no_probe).is_err());
        }

        #[test]
        fn direct_unavailable_requires_the_original_draft_preflight_receipt() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            let mut owner = scope();
            owner.target = None;
            let inspect = || inspect_session(&directory, &owner.account_id, &owner.conversation_id,
                &owner.workspace_id, &owner.session_key).unwrap();
            let mut store = Store::open(directory.clone()).unwrap();
            assert!(inspect().get("direct3dmAvailable").is_none());
            store.save(&owner, None).unwrap();
            assert!(inspect().get("direct3dmAvailable").is_none());
            direct::record_missing_install(&mut store, &owner).unwrap();
            drop(store);
            let facts = inspect();
            assert_eq!(facts["direct3dmAvailable"], true);
            assert_eq!(facts["startupFailure"], direct::UNAVAILABLE);
            assert!(facts["pending"].is_null());
            let store = Store::open(directory.clone()).unwrap();
            for (field, value) in [
                ("major", json!(8)), ("mode", json!("live")), ("sessionKey", json!("other")),
                ("target", target()), ("originSpawn", json!({"v":1})), ("closed", json!(true)),
                ("hasCheckpoint", json!(true)), ("pending", json!({"action":"checkpoint"})),
            ] {
                let mut altered = serde_json::to_value(&owner).unwrap();
                altered[field] = value;
                assert!(!direct::recorded_missing_install(&serde_json::from_value(altered).unwrap(), &store.db), "{field}");
            }
            store.db.execute("UPDATE operations SET receipt=NULL", []).unwrap();
            assert!(inspect().get("direct3dmAvailable").is_none());
        }

        #[test]
        fn inspect_reports_only_the_matching_failed_startup_without_writing_the_journal() {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            let mut owner = scope();
            owner.target = None;
            owner.origin_spawn = Some(json!({"receipt":"private/birth"}));
            let id = format!("spawn-{}", owner.session_key);
            let digest = hash(&id);
            owner.pending = Some(json!({"action":"spawnDraft","operationId":id,"digest":digest}));
            let inspect = |expected: &Scope| inspect_session(&directory, &expected.account_id,
                &expected.conversation_id, &expected.workspace_id, &expected.session_key);
            assert!(inspect(&owner).unwrap().get("startupFailure").is_none());
            assert!(!directory.exists());
            let mut store = Store::open(directory.clone()).unwrap();
            let failure = json!({"outcome":"unknown","sessionKey":owner.session_key,"operationId":id,
                "mode":"draft","spawnFailure":"startup_timeout","spawnDiagnostic":"listener_not_ready",
                "error":{"message":"private/path"}});
            store.save(&owner, Some((&id, &digest, None))).unwrap();
            assert!(inspect(&owner).unwrap().get("startupFailure").is_none());
            store.save(&owner, Some((&id, &digest, Some(&failure)))).unwrap();
            let db_path = directory.join("rhino-official.sqlite3");
            let before = fs::read(&db_path).unwrap();
            let facts = inspect(&owner).unwrap();
            assert_eq!(facts["startupFailure"], unconfirmed_spawn(&failure));
            assert_eq!(facts["pending"], *owner.pending.as_ref().unwrap());
            assert!(!facts.to_string().contains("private"));
            assert_eq!(fs::read(&db_path).unwrap(), before);
            assert_eq!(store.receipt(&id, &digest).unwrap(), Some(failure.clone()));
            assert_eq!(pending_spawn_for_recheck(&owner, &store).unwrap_err(), unconfirmed_spawn(&failure));
            for field in ["accountId", "conversationId", "workspaceId", "sessionKey"] {
                let mut other = serde_json::to_value(&owner).unwrap();
                other[field] = json!("another");
                assert!(inspect(&serde_json::from_value(other).unwrap()).is_err(), "{field}");
            }
            for (field, value) in [
                ("/closed", json!(true)), ("/mode", json!("live")), ("/hasCheckpoint", json!(true)),
                ("/target", target()), ("/pending/action", json!("call")),
                ("/pending/operationId", json!("other")), ("/pending/digest", json!("other")),
                ("/pending", Value::Null),
            ] {
                let mut changed = serde_json::to_value(&owner).unwrap();
                *changed.pointer_mut(field).unwrap() = value;
                store.save(&serde_json::from_value(changed).unwrap(), None).unwrap();
                assert!(inspect(&owner).unwrap().get("startupFailure").is_none(), "{field}");
            }
            for (field, value) in [
                ("outcome", "completed"), ("outcome", "rejected"), ("operationId", "other"),
                ("sessionKey", "other"), ("mode", "live"),
            ] {
                let mut reply = failure.clone();
                reply[field] = json!(value);
                store.save(&owner, Some((&id, &digest, Some(&reply)))).unwrap();
                assert!(inspect(&owner).unwrap().get("startupFailure").is_none(), "{field}");
            }
            store.save(&owner, Some((&id, &digest, Some(&failure)))).unwrap();
            store.db.execute("UPDATE operations SET digest='other' WHERE id=?1", [&id]).unwrap();
            assert!(inspect(&owner).unwrap().get("startupFailure").is_none());
        }

        #[test]
        fn startup_diagnostics_are_fixed_and_never_suggest_an_existing_target() {
            for (diagnostic, detail) in [
                ("slot_missing", "服务端口"), ("probe_unavailable", "有效的文档身份"),
                ("endpoint_unstable", "连续两次"), ("identity_conflict", "身份发生冲突"),
                ("document_occupied", "已含有对象"), ("private/path", "未能确认新实例"),
            ] {
                let message = prepare_failure(false, &json!({"outcome":"unknown", "spawnFailure":"identity_unconfirmed",
                    "spawnDiagnostic":diagnostic,"error":{"message":"private/path"}}));
                assert!(message.contains(detail) && message.contains("本轮未派发建模"));
                assert!(!message.contains("private") && !message.contains("在当前 Rhino 文档中建模"));
            }
        }
        #[test]
        fn rejected_preparation_and_lost_ready_target_are_not_fictitious_unknown_writes() {
            let rejected =
                json!({"outcome":"rejected","error":{"message":"requested version not installed"}});
            assert!(prepare_failure(false, &rejected).starts_with("RHINO_PREPARATION_REJECTED:"));
            assert!(prepare_failure(true, &rejected).starts_with("RHINO_TARGET_LOST:"));
            assert_eq!(
                prepare_failure(false, &json!({"outcome":"unknown"})),
                UNKNOWN
            );
        }
    }
}
