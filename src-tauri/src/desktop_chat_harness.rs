#[path = "desktop_chat_harness/dsh_turn.rs"]
pub mod dsh_turn;
#[path = "desktop_chat_harness/local_video.rs"]
pub mod local_video;
pub(crate) use local_video::encode_rhino_video;
#[path = "desktop_chat_harness/blender_previews.rs"]
pub mod blender_previews;
#[path = "desktop_chat_harness/capability_transport.rs"]
mod capability_transport;
#[path = "desktop_chat_harness/authoring_scope.rs"]
pub mod authoring_scope;
#[path = "desktop_chat_harness/rhino_transport.rs"]
mod rhino_transport;
pub(crate) use rhino_transport::trusted_rhino_feature_request;
#[path = "desktop_chat_harness/file_inputs.rs"]
mod file_inputs;
#[path = "desktop_chat_harness/private_scratch.rs"]
mod private_scratch;
#[cfg(windows)]
#[path = "desktop_chat_harness/local_computer.rs"]
mod local_computer;

use super::{
    run_model_provider_request, validate_chat_request_size, AgentOpenAiChatRequest, AgentOpenAiChatResult,
    AgentRuntimeState,
};
use futures_util::future::{join, select, Either};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{path::BaseDirectory, AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, watch};
use tokio::time::timeout;

const RUNTIME: &str = "h";
#[cfg(debug_assertions)]
const DEVELOPMENT_RUNTIME: &str = "chat-harness/runtime";
const START_TIMEOUT: Duration = Duration::from_secs(15);
const FINISH_TIMEOUT: Duration = Duration::from_secs(4);

pub(crate) fn runtime_path(app: &AppHandle) -> Option<PathBuf> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return None;
    }
    let installed = app.path().resolve(RUNTIME, BaseDirectory::Resource).ok();
    #[cfg(debug_assertions)]
    let installed = installed
        .filter(|path| path.join("worker.mjs").is_file())
        .or_else(|| {
            Some(
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("resources")
                    .join(DEVELOPMENT_RUNTIME),
            )
        });
    installed.filter(|path| path.join("worker.mjs").is_file() && path.join("node.exe").is_file())
}

#[tauri::command]
pub fn desktop_harness_computer_available(window: WebviewWindow, app: AppHandle) -> bool {
    window.label() == "main"
        && runtime_path(&app).is_some_and(|root| root.join("cua/dsh-cua-windows.exe").is_file())
}

#[tauri::command]
pub fn desktop_harness_project_available(window: WebviewWindow, app: AppHandle) -> bool {
    window.label() == "main" && runtime_path(&app).is_some()
}

#[tauri::command]
pub async fn desktop_harness_blender_environment(window: WebviewWindow, conversation_id: String) -> Result<Value, String> {
    validate_session(&window, &conversation_id)?;
    #[cfg(windows)]
    {
        let system = std::env::var_os("SystemRoot").ok_or("无法定位 Windows 系统目录")?;
        let mut probe = Command::new(PathBuf::from(system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
        probe.args(["-NoProfile", "-NonInteractive", "-Command", include_str!("../harness-host/features/blender-locator.ps1")])
            .creation_flags(0x08000000).kill_on_drop(true);
        let result = timeout(Duration::from_secs(12), probe.output()).await
            .map_err(|_| "查找 Blender 超时")?.map_err(|e| e.to_string())?;
        if !result.status.success() { return Err("无法读取 Blender 安装信息".into()); }
        let path = PathBuf::from(String::from_utf8_lossy(&result.stdout).trim());
        if path.is_absolute() && path.is_file() {
            return Ok(json!({"executable": path}));
        }
    }
    Ok(json!({"executable": null, "detail": "没有在 PATH 或已登记的安装目录找到 Blender。便携版可使用用户指定的程序路径。"}))
}

#[tauri::command]
pub fn desktop_harness_system_available(window: WebviewWindow) -> bool {
    cfg!(windows) && window.label() == "main"
}

fn project_bindings(app: &AppHandle) -> HashMap<String, PathBuf> {
    let file = crate::get_user_data_dir(app).join("chat-harness-projects.json");
    fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub(crate) fn validate_session(window: &WebviewWindow, conversation_id: &str) -> Result<(), String> {
    if window.label() != "main"
        || conversation_id.trim().is_empty()
        || conversation_id.chars().any(char::is_control)
        || conversation_id.len() > 160
    {
        return Err("无效的灵感抽屉会话".into());
    }
    Ok(())
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HarnessPermission {
    ReadOnly,
    #[default]
    Workspace,
    Full,
}

#[path = "desktop_chat_harness/permission_store.rs"]
mod permission_store;

// Native callers read the current mode. Renderer writes go through the
// asynchronous authoring_scope command so old jobs drain before a change.
pub fn desktop_harness_permission(
    window: WebviewWindow,
    app: AppHandle,
    _state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    permission: Option<HarnessPermission>,
) -> Result<HarnessPermission, String> {
    validate_session(&window, &conversation_id)?;
    // authoring_scope serializes permission changes per conversation. Readers
    // only see complete records, including while another conversation is busy.
    let root = crate::get_user_data_dir(&app);
    permission_store::access(&root, &conversation_id, permission)
}

fn allows_local_operation(permission: HarnessPermission, tool: &str, operation: &str) -> bool {
    match (tool, operation) {
        ("local_project", "list" | "read") => true,
        ("local_project", "ssh") => permission == HarnessPermission::Full,
        ("local_project", "mkdir" | "write" | "replace" | "insert" | "run") => permission != HarnessPermission::ReadOnly,
        ("local_computer", "volumes" | "list" | "inspect" | "read_text" | "create_directory" | "create_text" | "copy_file" | "run_command") => permission == HarnessPermission::Full,
        ("desktop_control", "get_capabilities" | "list_apps" | "list_windows" | "observe" | "list_actions" | "screenshot") => true,
        ("desktop_control", "focus" | "click" | "type" | "press_key") => permission == HarnessPermission::Full,
        _ => false,
    }
}

#[tauri::command]
pub fn desktop_harness_project(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
) -> Result<Option<PathBuf>, String> {
    validate_session(&window, &conversation_id)?;
    Ok(bound_project(&app, &state, &conversation_id)?.map(project_tool_path))
}

// Keep the persisted canonical path for identity checks and revision hashes,
// including bindings created before the display/command path was normalized.
fn bound_project(app: &AppHandle, state: &AgentRuntimeState, conversation_id: &str) -> Result<Option<PathBuf>, String> {
    let _lock = state
        .harness_project_lock
        .lock()
        .map_err(|_| "无法读取本地项目")?;
    Ok(project_bindings(app).remove(conversation_id))
}

// File imports use ordinary DOS paths. Give the model and PowerShell the
// same spelling; never turn a special Windows namespace into a local path.
fn project_tool_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(dos) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        if let Ok(local) = crate::commands::chat_files::preview::paths::absolute(&path) {
            if local.to_str().is_some_and(|s| s.eq_ignore_ascii_case(dos)) {
                return local;
            }
        }
    }
    path
}

fn execution_directory(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    permission: HarnessPermission,
) -> Result<PathBuf, String> {
    let project = desktop_harness_project(window, app.clone(), state, conversation_id.clone())?;
    let private = project.is_none() && permission != HarnessPermission::Full;
    let path = local_project_root(&app, &conversation_id, permission, project)?;
    if private {
        fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    }
    Ok(path)
}

// Readback must resolve the same base as local_project without creating a missing directory.
pub(crate) fn local_project_root(
    app: &AppHandle,
    conversation_id: &str,
    permission: HarnessPermission,
    project: Option<PathBuf>,
) -> Result<PathBuf, String> {
    if let Some(path) = project {
        return Ok(path);
    }
    if permission == HarnessPermission::Full {
        return app.path().home_dir().map_err(|error| error.to_string());
    }
    Ok(conversation_execution_directory(app, conversation_id))
}

pub(crate) fn conversation_execution_directory(app: &AppHandle, conversation_id: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let session = hex::encode(Sha256::digest(conversation_id.as_bytes()));
    crate::get_user_data_dir(app).join("harness").join("working-directories").join(session)
}

fn plugin_draft_workspace(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
) -> Result<PathBuf, String> {
    if !conversation_id.starts_with("chat-conversation-") {
        return Err("请在主聊天中创建 Harness 插件".into());
    }
    if desktop_harness_permission(window.clone(), app.clone(), state.clone(), conversation_id.clone(), None)?
        == HarnessPermission::ReadOnly {
        return Err("该会话当前为只读权限".into());
    }
    let root = match desktop_harness_project(window, app.clone(), state, conversation_id)? {
        Some(root) => root,
        None => fs::canonicalize(crate::get_user_data_dir(&app))
            .map_err(|error| format!("无法定位插件保存目录：{error}"))?,
    };
    Ok(PathBuf::from(crate::display_local_path(&root)))
}

#[tauri::command]
pub async fn desktop_harness_choose_project(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    directory: Option<PathBuf>,
    clear: Option<bool>,
) -> Result<Option<PathBuf>, String> {
    validate_session(&window, &conversation_id)?;
    let path = if clear == Some(true) {
        None
    } else {
        let directory = if let Some(directory) = directory {
            directory
        } else {
            let (selected, selection) = tokio::sync::oneshot::channel();
            app.dialog()
                .file()
                .set_title("选择本会话可使用的项目文件夹")
                .pick_folder(move |path| {
                    let _ = selected.send(path);
                });
            let Some(path) = selection.await.map_err(|_| "未能打开文件夹选择器")? else {
                return Ok(None);
            };
            path.into_path().map_err(|error| error.to_string())?
        };
        let path = fs::canonicalize(directory).map_err(|error| error.to_string())?;
        if !path.is_dir() {
            return Err("所选工作区不是文件夹".into());
        }
        Some(path)
    };
    let gate = authoring_scope::gate(&state, &conversation_id)?;
    let mut generation = gate.write().await;
    if bound_project(&app, &state, &conversation_id)? == path {
        return Ok(path.map(project_tool_path));
    }
    authoring_scope::revoke(&state, &conversation_id, &mut generation).await?;
    let _lock = state
        .harness_project_lock
        .lock()
        .map_err(|_| "无法保存本地项目")?;
    let mut projects = project_bindings(&app);
    if let Some(path) = &path {
        projects.insert(conversation_id, path.clone());
    } else if projects.remove(&conversation_id).is_none() {
        return Ok(None);
    }
    let file = crate::get_user_data_dir(&app).join("chat-harness-projects.json");
    let pending = file.with_extension("pending");
    fs::write(
        &pending,
        serde_json::to_vec(&projects).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    fs::rename(pending, file).map_err(|error| error.to_string())?;
    Ok(path.map(project_tool_path))
}

fn system_command_args(args: &Value) -> Result<Value, String> {
    let fields = args.as_object().ok_or("本机命令需要参数对象")?;
    if fields.keys().any(|key| !matches!(key.as_str(), "operation" | "command" | "timeoutMs")) {
        return Err("run_command 仅接受 operation、command 和 timeoutMs".into());
    }
    let command = args["command"].as_str().filter(|text| !text.trim().is_empty() && text.encode_utf16().count() <= 4000)
        .ok_or("command 需要 1 至 4000 个字符的有效命令")?;
    let mut shell = json!({"operation": "run", "command": command});
    if let Some(value) = args.get("timeoutMs") {
        let timeout = value.as_u64().filter(|ms| (1..=600_000).contains(ms))
            .ok_or("timeoutMs 必须是 1 至 600000 之间的整数（毫秒）")?;
        shell["timeoutMs"] = json!(timeout);
    }
    Ok(shell)
}

#[tauri::command]
pub async fn desktop_harness_local_tool(
    window: WebviewWindow,
    on_app_access: Option<tauri::ipc::JavaScriptChannelId>,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    request_id: String,
    tool: String,
    args: Value,
) -> Result<Value, String> {
    validate_session(&window, &conversation_id)?;
    let desktop_scope = if tool == "desktop_control" {
        let gate = authoring_scope::gate(&state, &conversation_id)?;
        let generation = *gate.read().await;
        Some((gate, generation))
    } else { None };
    let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), conversation_id.clone(), None)?;
    let operation = args.get("operation").and_then(Value::as_str).unwrap_or_default();
    if !allows_local_operation(permission, &tool, operation) {
        return Err("当前会话权限不允许此操作".into());
    }
    let system = tool == "local_computer";
    if system && (!cfg!(windows) || !conversation_id.starts_with("chat-conversation-")) {
        return Err("请在 Windows 主聊天中使用本机工具".into());
    }
    let shell_args = if system && operation == "run_command" { Some(system_command_args(&args)?) } else { None };
    let runtime = if system && shell_args.is_none() { None } else {
        Some(runtime_path(&app).ok_or("DeepSeek Harness 运行组件不可用")?)
    };
    let desktop_access = desktop_scope.map(|(gate, generation)| DesktopAccess {
        conversation: &conversation_id, permission, gate, generation,
        channel: on_app_access.map(|id| id.channel_on(window.as_ref().clone())),
    });
    let root = match tool.as_str() {
        "local_project" => Some(execution_directory(window, app.clone(), state.clone(), conversation_id.clone(), permission)?),
        "local_computer" if shell_args.is_some() => Some(app.path().home_dir().map_err(|error| error.to_string())?),
        "local_computer" => None,
        "desktop_control" if runtime.as_ref().is_some_and(|runtime| runtime.join("cua/dsh-cua-windows.exe").is_file()) => None,
        _ => return Err("本地工具不可用".into()),
    };
    // Only an application-owned root may receive explicit sandbox ACL rights.
    // A redirected user TEMP or user project must never be repaired in place.
    let scratch = if cfg!(windows) && tool == "local_project" && matches!(operation, "run" | "mkdir") && permission == HarnessPermission::Workspace {
        let app_data = app.path().app_local_data_dir().map_err(|error| format!("SANDBOX_PREPARATION_FAILED: 无法确认应用临时目录，命令未运行：{error}"))?;
        Some(private_scratch::PrivateScratch::create(&app_data,"local-project",root.as_deref())?)
    } else { None };
    let (cancel, cancelled) = watch::channel(false);
    {
        let mut active = state
            .harness_cancellations
            .lock()
            .map_err(|_| "无法开始本地工具")?;
        if active.contains_key(&request_id) {
            return Err("该工具正在执行".into());
        }
        active.insert(request_id.clone(), cancel);
    }
    let project_write = tool == "local_project" && matches!(operation, "write" | "replace" | "insert");
    let project_run = ((tool == "local_project" && operation == "run" || shell_args.is_some())
        && permission == HarnessPermission::Full)
        .then(|| dsh_turn::present::run_hash(&args));
    let mut result = if let Some(runtime) = runtime {
        let sandbox_mode = match permission {
            HarnessPermission::ReadOnly => "read-only",
            HarnessPermission::Workspace => "workspace-write",
            HarnessPermission::Full => "danger-full-access",
        };
        let frame = if let Some(shell_args) = shell_args {
            json!({"type":"start", "tool":"local_project", "root":root, "sandboxMode":sandbox_mode, "args":shell_args})
        } else {
            json!({"type":"start", "tool":tool, "root":root, "sandboxMode":sandbox_mode, "args":args})
        };
        dispatch_local(runtime, frame, cancelled, &state, desktop_access, scratch.as_ref().map(|scratch|scratch.path())).await
    } else {
        #[cfg(windows)]
        { tokio::task::spawn_blocking(move || local_computer::execute(args, cancelled))
            .await.map_err(|error| error.to_string()).and_then(|result| result) }
        #[cfg(not(windows))]
        { Err("当前平台不支持本机工具".into()) }
    };
    if let Ok(mut active) = state.harness_cancellations.lock() {
        active.remove(&request_id);
    }
    if let (Some(hash), Some(root), Ok(receipt)) = (project_run, root.as_deref(), &result) {
        dsh_turn::present::record(&app, &conversation_id, root, &hash, receipt).await;
    }
    if project_write {
        if let (Some(root), Ok(receipt)) = (root.as_deref(), &mut result) {
            dsh_turn::verification::bind_local_project_receipt(receipt, &conversation_id, root);
        }
    }
    result
}

#[tauri::command]
pub fn desktop_harness_answer_app_access(window: WebviewWindow, state: State<'_, AgentRuntimeState>,
    challenge: String, allowed: bool) -> Result<(), String> {
    if window.label() != "main" { return Err("应用授权只能在主窗口中确认".into()); }
    state.harness_access_replies.lock().map_err(|_| "无法读取授权请求")?
        .remove(&challenge).ok_or("此应用授权请求已结束")?.send(allowed).map_err(|_| "此应用授权请求已结束".into())
}

struct AppAccessPrompt<'a> {
    challenge: String,
    channel: &'a tauri::ipc::Channel<Value>,
    state: &'a AgentRuntimeState,
}

impl Drop for AppAccessPrompt<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.state.harness_access_replies.lock() { pending.remove(&self.challenge); }
        let _ = self.channel.send(json!({"closed": true, "challenge": self.challenge}));
    }
}

struct DesktopAccess<'a> {
    conversation: &'a str,
    permission: HarnessPermission,
    gate: Arc<tokio::sync::RwLock<u64>>,
    generation: u64,
    channel: Option<tauri::ipc::Channel<Value>>,
}

impl DesktopAccess<'_> {
    async fn current(&self) -> Result<tokio::sync::RwLockReadGuard<'_, u64>, String> {
        let guard = self.gate.read().await;
        if *guard != self.generation { return Err("会话权限或工作区已更改，本次窗口访问已取消。".into()); }
        Ok(guard)
    }

    fn full_chat(&self) -> bool {
        self.permission == HarnessPermission::Full && ["chat-conversation-", "canvas-chat-conversation-"]
            .iter().any(|prefix| self.conversation.strip_prefix(*prefix).is_some_and(|id| !id.trim().is_empty()))
    }
}

async fn authorize_desktop_application(
    access: &DesktopAccess<'_>,
    state: &AgentRuntimeState,
    requested: &Value,
    list_windows: bool,
) -> Result<(Option<String>, bool), String> {
    let id = requested["id"].as_str().filter(|id| id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("窗口助手返回的应用身份无效")?;
    let name = requested["name"].as_str().filter(|name| !name.is_empty()).ok_or("应用名称无效")?;
    let name: String = name.chars().filter(|ch| !ch.is_control()).take(240).collect();
    if name.trim().is_empty() { return Err("应用名称无效".into()); }
    let path: String = requested["executablePath"].as_str().unwrap_or_default().chars()
        .filter(|ch| !ch.is_control()).take(1024).collect();
    let key = (access.conversation.to_owned(), id.to_owned());
    let mut grants = state.harness_application_grants.lock().await;
    drop(access.current().await?);
    let allowed = if let Some(allowed) = grants.get(&key) {
        *allowed
    } else if access.full_chat() {
        // The worker binds this single reply to the verified running app. Never
        // cache an implicit grant: a downgrade must restore the normal prompt.
        return Ok((Some(id.to_owned()), list_windows));
    } else {
        let (send, reply) = oneshot::channel();
        let prompt = AppAccessPrompt { challenge: format!("{:032x}", rand::random::<u128>()),
            channel: access.channel.as_ref().ok_or("请从主聊天窗口确认应用访问")?, state };
        state.harness_access_replies.lock().map_err(|_| "无法记录授权请求")?.insert(prompt.challenge.clone(), send);
        prompt.channel.send(json!({"challenge":prompt.challenge, "name":name, "path":path})).map_err(|_| "无法显示应用访问确认")?;
        let allowed = timeout(Duration::from_secs(300), reply).await
            .map_err(|_| "应用访问确认超时")?.map_err(|_| "应用访问确认已关闭")?;
        let _current = access.current().await?;
        grants.insert(key, allowed);
        allowed
    };
    Ok((allowed.then(|| id.to_owned()), false))
}

async fn dispatch_local(
    runtime: PathBuf,
    frame: Value,
    mut cancelled: watch::Receiver<bool>,
    state: &AgentRuntimeState,
    desktop_access: Option<DesktopAccess<'_>>,
    scratch: Option<&Path>,
) -> Result<Value, String> {
    let list_windows = frame["args"]["operation"] == "list_windows";
    let mut command = worker_command(&runtime);
    command.arg(runtime.join("local-tools.mjs"));
    if let Some(scratch) = scratch {
        command.env("TEMP", scratch).env("TMP", scratch).env("TMPDIR",scratch);
    }
    let mut worker = command.spawn().map_err(|error| format!("启动 DeepSeek Harness 失败：{error}"))?;
    let mut input = worker.stdin.take().ok_or("无法打开工具输入")?;
    let mut output = BufReader::new(worker.stdout.take().ok_or("无法读取工具输出")?).lines();
    let operation = async {
        let shell_timeout = frame["args"]["timeoutMs"].as_u64().unwrap_or(120_000).min(600_000);
        let deadline = if frame["tool"] == "local_project" && matches!(frame["args"]["operation"].as_str(), Some("run" | "mkdir" | "ssh")) {
            Duration::from_millis(shell_timeout + 30_000)
        } else {
            Duration::from_secs(105)
        };
        let desktop = frame["tool"] == "desktop_control";
        send(&mut input, frame).await.map_err(native_execution_unknown)?;
        let reply = recv(&mut output, deadline).await.map_err(native_execution_unknown)?;
        if desktop {
            if let Some(request) = reply.get("applicationAccess") {
                let access = desktop_access.as_ref().ok_or("未取得当前会话的桌面权限")?;
                let (allowed, ids_only) = authorize_desktop_application(access, state, request, list_windows).await?;
                let current = access.current().await?;
                send(&mut input, json!({"type":"application_access","allowedId":allowed})).await.map_err(native_execution_unknown)?;
                drop(current);
                let mut response = recv(&mut output, deadline).await.map_err(native_execution_unknown)?;
                if ids_only {
                    if let Some(result) = response.get_mut("result") {
                        let windows: Vec<_> = result["windows"].as_array().ok_or("窗口列表无效")?.iter()
                            .filter_map(|w| w["windowId"].as_str()).map(|id| json!({"windowId":id})).collect();
                        *result = json!({"appId":result["appId"], "windows":windows});
                    }
                }
                return Ok::<Value, String>(response);
            }
        }
        Ok(reply)
    };
    let reply = match select(Box::pin(cancelled.changed()), Box::pin(operation)).await {
        Either::Left(_) => None,
        Either::Right((reply, _)) => Some(reply),
    };
    let Some(reply) = reply else {
        let _ = send(&mut input, json!({"type":"cancel"})).await;
        let _ = recv(&mut output, FINISH_TIMEOUT).await;
        return Err("本地工具已停止".into());
    };
    let mut reply = reply?;
    if let Some(error) = reply.get("error").and_then(Value::as_str) {
        return Err(error.to_string());
    }
    let result = reply.get_mut("result").map(Value::take).ok_or("本地工具未返回结果")?;
    if result["source"] == "desktop" && result["mimeType"] == "image/png" {
        return tokio::task::spawn_blocking(move || prepare_desktop_screenshot(result))
            .await.map_err(|error| error.to_string())?;
    }
    Ok(result)
}

fn prepare_desktop_screenshot(mut result: Value) -> Result<Value, String> {
    use base64::Engine;
    let raw = result.as_object_mut().and_then(|object| object.remove("data")).ok_or("截图缺少图像")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(raw.as_str().ok_or("截图编码无效")?)
        .map_err(|_| "截图编码无效")?;
    let (bytes, mime, width, height) = crate::prepare_chat_vision_image_bytes(bytes, "image/png".into())?;
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    let url = format!("data:{mime};base64,{data}");
    if url.len() > 3_300_000 {
        return Err("当前窗口截图超出模型图像大小限制。".into());
    }
    result["screenshotCount"] = json!(1);
    result["modelWidth"] = json!(width);
    result["modelHeight"] = json!(height);
    result["screenshotImage"] = json!(url);
    Ok(result)
}

#[tauri::command]
pub async fn desktop_harness_chat(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    request: AgentOpenAiChatRequest,
) -> Result<AgentOpenAiChatResult, String> {
    validate_session(&window, &conversation_id)?;
    if !matches!(request.usage_context.as_deref(), Some("chat" | "system_internal")) {
        return Err("无效的 Chat 模型用量分类".into());
    }
    validate_chat_request_size(&request)?;
    let runtime = runtime_path(&app).ok_or("DeepSeek Harness 运行组件不可用")?;
    let request_id = request.request_id.clone();
    let (cancel, cancelled) = watch::channel(false);
    {
        let mut active = state
            .harness_cancellations
            .lock()
            .map_err(|_| "Harness cancellation lock failed")?;
        if active.contains_key(&request_id) {
            return Err("当前 Harness 请求正在执行".into());
        }
        active.insert(request_id.clone(), cancel);
    }
    let result = dispatch(
        runtime,
        app,
        state.clone(),
        conversation_id,
        request,
        cancelled,
    )
    .await;
    if let Ok(mut active) = state.harness_cancellations.lock() {
        active.remove(&request_id);
    }
    result
}

async fn send(input: &mut ChildStdin, frame: Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&frame).map_err(|error| error.to_string())?;
    bytes.push(b'\n');
    input
        .write_all(&bytes)
        .await
        .map_err(|error| error.to_string())
}

async fn recv(
    output: &mut Lines<BufReader<ChildStdout>>,
    limit: Duration,
) -> Result<Value, String> {
    let line = timeout(limit, output.next_line())
        .await
        .map_err(|_| "DeepSeek Harness 响应超时")?
        .map_err(|error| error.to_string())?
        .ok_or("DeepSeek Harness 已退出")?;
    serde_json::from_str(&line).map_err(|_| "DeepSeek Harness 返回了无效响应".into())
}

fn native_execution_unknown(reason: impl std::fmt::Display) -> String {
    format!("NATIVE_EXECUTION_OUTCOME_UNKNOWN: 原生工具已派发，但没有取得可靠回执：{reason}")
}

async fn dispatch(
    runtime: PathBuf,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    session_id: String,
    request: AgentOpenAiChatRequest,
    mut cancelled: watch::Receiver<bool>,
) -> Result<AgentOpenAiChatResult, String> {
    let mut worker = spawn_worker(&runtime, "worker.mjs")?;
    let mut input = worker.stdin.take().ok_or("无法打开 Harness 输入")?;
    let mut output = BufReader::new(worker.stdout.take().ok_or("无法读取 Harness 输出")?).lines();
    drive_provider(
        &mut input,
        &mut output,
        app,
        state,
        session_id,
        request,
        &mut cancelled,
    )
    .await
}

fn worker_command(runtime: &std::path::Path) -> Command {
    let mut command = Command::new(runtime.join("node.exe"));
    command
        .current_dir(runtime)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

fn spawn_worker(runtime: &std::path::Path, worker: &str) -> Result<Child, String> {
    worker_command(runtime).arg(runtime.join(worker)).spawn()
        .map_err(|error| format!("启动 DeepSeek Harness 失败：{error}"))
}

#[tauri::command]
pub async fn desktop_harness_store_chat_attachment(
    window: WebviewWindow,
    app: AppHandle,
    path: String,
) -> Result<Option<Value>, String> {
    if window.label() != "main" || !Path::new(&path).is_absolute() {
        return Err("附件路径无效".into());
    }
    let Some(runtime) = runtime_path(&app) else { return Ok(None); };
    let mut worker = spawn_worker(&runtime, "local-tools.mjs")?;
    let mut input = worker.stdin.take().ok_or("无法打开附件接收通道")?;
    let mut output = BufReader::new(worker.stdout.take().ok_or("无法打开附件回执通道")?).lines();
    send(&mut input, json!({
        "type": "store_attachment", "path": path,
        "dshHome": crate::get_user_data_dir(&app).join("harness"),
    })).await?;
    let reply = recv(&mut output, Duration::from_secs(180)).await?;
    if let Some(error) = reply["error"].as_str() { return Err(error.into()); }
    if reply["result"]["path"].as_str().is_none() || !reply["result"]["reference"].is_object() {
        return Err("DSH 没有返回文件附件回执。".into());
    }
    Ok(Some(reply["result"].clone()))
}

struct CapabilityRequest {
    reply: oneshot::Sender<Value>,
    public_pages: Option<(u8, watch::Sender<()>)>,
}

type CapabilityRequests = Arc<Mutex<HashMap<String, CapabilityRequest>>>;
type CapabilityInput = Arc<tokio::sync::Mutex<ChildStdin>>;

pub(super) struct CapabilityHost {
    process: Child,
    input: CapabilityInput,
    requests: CapabilityRequests,
    scratch: Option<private_scratch::PrivateScratch>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginPageRequest {
    parent_id: String,
    fetch_id: String,
    url: String,
}

fn serve_plugin_page(
    frame: Value,
    requests: &CapabilityRequests,
    input: &CapabilityInput,
    slots: &Arc<tokio::sync::Semaphore>,
) {
    let Ok(request) = serde_json::from_value::<PluginPageRequest>(frame) else { return };
    if request.fetch_id.len() != 32 || !request.fetch_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        || request.url.len() > 8192 { return; }
    let Some((mut lifetime, exhausted)) = requests.lock().ok().and_then(|mut pending| {
        let entry = pending.get_mut(&request.parent_id)?;
        if entry.reply.is_closed() { return None; }
        let (remaining, owner) = entry.public_pages.as_mut()?;
        let exhausted = *remaining == 0;
        *remaining = remaining.saturating_sub(1);
        Some((owner.subscribe(), exhausted))
    }) else { return };
    let input = input.clone();
    let slot = slots.clone().try_acquire_owned();
    tauri::async_runtime::spawn(async move {
        let result = match &slot {
            Ok(_) if !exhausted => {
                match select(Box::pin(lifetime.changed()), Box::pin(crate::public_page_source::fetch_public_plugin_page(&request.url))).await {
                    Either::Left(_) => return,
                    Either::Right((result, _)) => result,
                }
            }
            _ => Err("插件网页读取达到本次调用上限，请减少抓取地址后重试".into()),
        };
        let mut input = input.lock().await;
        if lifetime.has_changed().is_err() { return; }
        let mut response = json!({ "type": "public_page_response", "fetchId": request.fetch_id });
        match result {
            Ok(page) => response["result"] = page,
            Err(error) => response["error"] = json!(error),
        }
        let _ = send(&mut input, response).await;
    });
}

const PLUGIN_SURFACE: &str = "drawer-harness-plugin-surface";

// The plugin guest never gains desktop navigation or opener access. This one
// browser handoff must match the Figma plugin's PKCE flow, including callback.
#[cfg(any(windows, test))]
fn is_figma_plugin_login(url: &tauri::Url) -> bool {
    if url.as_str().len() > 2048
        || url.origin().ascii_serialization() != "https://www.figma.com"
        || !url.username().is_empty() || url.password().is_some()
        || url.path() != "/oauth/mcp" || url.fragment().is_some()
    {
        return false;
    }
    let pairs = url.query_pairs().collect::<Vec<_>>();
    let query = |name: &str| pairs.iter().find(|(k, _)| k == name)
        .map(|(_, v)| v.as_ref()).unwrap_or("");
    let base64url = |s: &str| s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    let Ok(callback) = tauri::Url::parse(query("redirect_uri")) else { return false };
    let Some(port) = callback.port().filter(|port| *port >= 1024) else { return false };
    pairs.len() == 7 && query("redirect_uri") == format!("http://127.0.0.1:{port}/callback")
        && query("response_type") == "code" && query("scope") == "mcp:connect"
        && query("code_challenge_method") == "S256"
        && (1..=256).contains(&query("client_id").len()) && base64url(query("client_id"))
        && query("state").len() == 22 && base64url(query("state"))
        && query("code_challenge").len() == 43 && base64url(query("code_challenge"))
}

#[test]
fn plugin_oauth_restricts_origin_scope_and_loopback_callback() {
    let login = format!("https://www.figma.com/oauth/mcp?response_type=code&client_id=figma_123&redirect_uri=http%3A%2F%2F127.0.0.1%3A51976%2Fcallback&scope=mcp%3Aconnect&state={}&code_challenge={}&code_challenge_method=S256", "a".repeat(22), "b".repeat(43));
    let check = |s: &str| is_figma_plugin_login(&tauri::Url::parse(s).unwrap());
    assert!(check(&login));
    for (old, new) in [
        ("www.figma.com", "www.figma.com.example.org"), ("127.0.0.1", "example.org"),
        ("51976", "80"), ("www.figma.com", "x@www.figma.com"), ("https:", "http:"),
        ("/oauth/mcp", "/oauth"), ("mcp%3Aconnect", "file_read"), ("S256", "plain"),
        ("state=", "state=x"), ("client_id=", "redirect_uri="),
    ] {
        assert!(!check(&login.replace(old, new)));
    }
    assert!(!check(&format!("{login}&state=other")));
    assert!(!check(&format!("{login}#extra")));
}

#[cfg(windows)]
async fn open_plugin_surface(app: &AppHandle, source: &str) -> Result<(), String> {
    let url = tauri::Url::parse(source).map_err(|_| "插件界面地址无效")?;
    let ticket = url.query_pairs().filter(|(name, _)| name == "ticket").count() == 1
        && url.query_pairs().all(|(name, value)| name == "ticket" && value.len() == 43
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'));
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.port().is_none()
        || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some()
        || url.path() != "/drawer-plugin-launch" || !ticket {
        return Err("插件界面地址无效".into());
    }
    let origin = url.origin();
    if let Some(window) = app.get_webview_window(PLUGIN_SURFACE) {
        window.destroy().map_err(|error| error.to_string())?;
    }
    let main = app.get_webview_window("main").ok_or("主窗口已经关闭")?;
    let auth_app = app.clone();
    let login_pending = Arc::new(AtomicBool::new(false));
    let guest = WebviewWindowBuilder::new(app, PLUGIN_SURFACE, WebviewUrl::External(
        tauri::Url::parse("about:blank").expect("valid initial guest URL"),
    ))
        .parent_raw(main.hwnd().map_err(|error| error.to_string())?)
        .visible(false).focused(false).decorations(false).shadow(false).skip_taskbar(true)
        .data_directory(crate::get_user_data_dir(app).join("harness-plugin-window"))
        .devtools(false)
        .disable_drag_drop_handler()
        .on_navigation(move |next| next.as_str() == "about:blank" || next.origin() == origin)
        .on_new_window(move |url, _| {
            if is_figma_plugin_login(&url) && !login_pending.swap(true, Ordering::SeqCst) {
                let pending = login_pending.clone();
                let app = auth_app.clone();
                // The guest is untrusted. Never open a URL silently or expose
                // the state, callback or authorization code to the main view.
                auth_app.dialog().message("仅在你刚刚点击了 Figma 登录时继续。此第三方插件可能以 Claude Code 的名称申请授权，请核对账号与权限。")
                    .title("Figma 插件授权")
                    .buttons(MessageDialogButtons::OkCancelCustom("在浏览器中打开 Figma".into(), "取消".into()))
                    .show(move |allowed| {
                        use tauri_plugin_opener::OpenerExt;
                        pending.store(false, Ordering::SeqCst);
                        if allowed && app.get_webview_window(PLUGIN_SURFACE).is_some()
                            && app.opener().open_url(url.as_str(), None::<&str>).is_err()
                        {
                            app.dialog().message("未能打开 Figma，请检查默认浏览器后重试。").show(|_| {});
                        }
                    });
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build().map_err(|error| error.to_string())?;

    let (complete, ready) = oneshot::channel();
    let result = async {
        guest.with_webview(move |view| {
            let settings = unsafe {
                (|| {
                    let settings = view.controller().CoreWebView2()?.Settings()?;
                    settings.SetIsWebMessageEnabled(false)?;
                    settings.SetAreHostObjectsAllowed(false)
                })()
            };
            let _ = complete.send(settings.map_err(|error| error.to_string()));
        }).map_err(|error| error.to_string())?;
        ready.await.map_err(|_| "无法隔离插件界面".to_string())??;
        guest.navigate(url).map_err(|error| error.to_string())
    }.await;
    if result.is_err() { let _ = guest.destroy(); }
    result
}

#[cfg(not(windows))]
async fn open_plugin_surface(_: &AppHandle, _: &str) -> Result<(), String> {
    Err("当前平台无法在工作台显示插件界面".into())
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum PluginSurfaceOperation {
    Select { id: String },
    Theme { dark: bool, #[serde(rename = "themeId")] theme_id: Option<String> },
    Bounds { bounds: crate::workbench_browser::BrowserBounds },
    Hide,
    Close,
}

#[tauri::command]
pub async fn workbench_plugin_surface(window: WebviewWindow, request: PluginSurfaceOperation) -> Result<(), String> {
    if window.label() != "main" {
        return Err("无效的插件界面请求".into());
    }
    let Some(guest) = window.app_handle().get_webview_window(PLUGIN_SURFACE) else {
        return match request {
            PluginSurfaceOperation::Hide | PluginSurfaceOperation::Close => Ok(()),
            _ => Err("插件界面已经关闭".into()),
        };
    };
    match request {
        PluginSurfaceOperation::Hide => {
            #[cfg(windows)]
            return crate::workbench_browser::hide_workbench_guest(&guest);
            #[cfg(not(windows))]
            guest.hide().map_err(|error| error.to_string())
        }
        PluginSurfaceOperation::Close => guest.destroy().map_err(|error| error.to_string()),
        PluginSurfaceOperation::Theme { dark, theme_id } => {
            let detail = serde_json::json!({
                "mode": if dark { "dark" } else { "light" },
                "themeId": theme_id,
            });
            guest.eval(format!("window.dispatchEvent(new CustomEvent('drawer-plugin-theme', {{detail:{detail}}}))"))
                .map_err(|error| error.to_string())
        }
        PluginSurfaceOperation::Select { id } => {
            if id.is_empty() || id.len() > 128 || !id.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || b"_@./:-".contains(&byte)
            }) {
                return Err("无效的插件入口".into());
            }
            let id = serde_json::to_string(&id).map_err(|error| error.to_string())?;
            guest.eval(format!("window.dispatchEvent(new CustomEvent('drawer-plugin-select', {{detail:{id}}}))"))
                .map_err(|error| error.to_string())
        }
        PluginSurfaceOperation::Bounds { bounds } => {
            #[cfg(windows)]
            return crate::workbench_browser::position_workbench_guest(
                &guest, bounds, window.scale_factor().map_err(|error| error.to_string())?,
            );
            #[cfg(not(windows))]
            {
                let _ = bounds;
                Err("当前平台无法在工作台显示插件界面".into())
            }
        }
    }
}

fn local_feature_environment(command: &mut Command) {
    // Keep provider credentials, PATH and inherited startup flags out of the local host.
    command.env_clear();
    for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(value) = std::env::var_os(key) { command.env(key, value); }
    }
    // Without PATHEXT PowerShell can open even an absolute node.exe as a
    // document, losing its exit status and pipes. Never inherit custom extensions.
    #[cfg(windows)]
    command.env("PATHEXT", ".COM;.EXE;.BAT;.CMD");
}

impl CapabilityHost {
    fn register_request(&self, id: &str, request: &Value, reply: oneshot::Sender<Value>) -> Result<(), String> {
        let public_pages = (request["operation"] == "plugin_call" && request["name"].as_str()
            .is_some_and(|name| name.starts_with("dsh_plugin__")))
            .then(|| (8, watch::channel(()).0));
        self.requests.lock().map_err(|_| "无法注册 Harness 请求")?
            .insert(id.to_owned(), CapabilityRequest { reply, public_pages });
        Ok(())
    }

    #[cfg(test)]
    async fn send_request(&self, id: &str, request: Value, reply: oneshot::Sender<Value>) -> Result<(), String> {
        self.register_request(id,&request,reply)?;
        if let Err(error) = capability_transport::write_frame(self.input.clone(),request,Duration::from_secs(5)).await {
            if let Ok(mut requests) = self.requests.lock() { requests.remove(id); }
            return Err(native_execution_unknown(error));
        }
        Ok(())
    }

    #[cfg(test)]
    fn start(runtime: &std::path::Path, directory: PathBuf, local_only: bool) -> Result<Self, String> {
        Self::start_with_scratch(runtime,directory,local_only,None)
    }

    fn start_with_scratch(runtime: &std::path::Path, directory: PathBuf, local_only: bool,
        scratch: Option<private_scratch::PrivateScratch>) -> Result<Self, String> {
        let script = if local_only { "features-host.mjs" } else { "capabilities.mjs" };
        if !runtime.join(script).is_file() {
            return Err("当前安装包缺少 Harness 扩展运行组件".into());
        }
        let mut command = worker_command(runtime);
        if local_only {
            local_feature_environment(&mut command);
        } else {
            command.arg("--expose-internals");
        }
        if let Some(scratch)=&scratch {
            command.env("TEMP",scratch.path()).env("TMP",scratch.path()).env("TMPDIR",scratch.path());
        }
        let mut process = command
            .arg(runtime.join(script))
            .arg(&directory)
            .env("DSH_HOME", &directory)
            .spawn().map_err(|error| error.to_string())?;
        let input = Arc::new(tokio::sync::Mutex::new(process.stdin.take().ok_or("无法打开 Harness 扩展输入")?));
        let mut output = BufReader::new(process.stdout.take().ok_or("无法打开 Harness 扩展输出")?).lines();
        let requests: CapabilityRequests = Arc::default();
        let pending = requests.clone();
        let provider_input = input.clone();
        let page_slots = Arc::new(tokio::sync::Semaphore::new(4));
        tauri::async_runtime::spawn(async move {
            while let Ok(Some(line)) = output.next_line().await {
                let Ok(reply) = serde_json::from_str::<Value>(&line) else { continue };
                if !local_only && reply["type"] == "public_page_request" {
                    serve_plugin_page(reply, &pending, &provider_input, &page_slots);
                    continue;
                }
                let Some(id) = reply["id"].as_str() else { continue };
                let request = pending.lock().ok().and_then(|mut entries| entries.remove(id));
                if let Some(request) = request { let _ = request.reply.send(reply); }
            }
            if let Ok(mut entries) = pending.lock() { entries.clear(); }
        });
        Ok(Self { process, input, requests, scratch })
    }
}

// This manifest is compiled into the trusted host and shipped with the JS sidecar.
// Only the native host binds project roots; payload fields cannot choose another root/session.
fn local_feature_scope(operation: &str) -> Option<&'static str> {
    static ROUTES: OnceLock<Value> = OnceLock::new();
    ROUTES.get_or_init(|| serde_json::from_str(include_str!("../harness-host/features/routes.json"))
        .expect("valid built-in Harness feature routes")).get(operation)?.get("scope")?.as_str()
}

fn capability_scratch_workspace<'a>(local_only: bool, operation: &str, request: &'a Value) -> Option<&'a Path> {
    // Only the native model terminal route binds a workspace for the shared
    // capabilities process. Ignore unrelated renderer fields, including on stop.
    if local_only || matches!(operation, "model_terminal_start" | "model_terminal_send") {
        request["root"].as_str().map(Path::new)
    } else {
        None
    }
}

fn capability_scratch(
    app_local: &Path,
    local_only: bool,
    temp_owner: Option<&str>,
    workspace: Option<&Path>,
) -> Result<private_scratch::PrivateScratch, String> {
    // An MCP or plugin request may start the shared host before the first
    // model terminal. Its process environment must already have a private TEMP.
    let owner = if local_only { temp_owner.unwrap_or("local-ui") } else { "capabilities" };
    private_scratch::PrivateScratch::create(app_local, owner, workspace)
}

#[derive(Clone, PartialEq, Eq)]
struct PluginApprovalRequest {
    conversation: String,
    message: String,
    call: String,
    tool: String,
    outcome: String,
}

impl PluginApprovalRequest {
    fn from_request(conversation: &str, request: &Value, review: bool) -> Option<Self> {
        let tool = request[if review { "toolName" } else { "name" }].as_str()?;
        if tool != "plugin_manager" && tool != "plugin_market" && !tool.starts_with("dsh_plugin__") {
            return None;
        }
        let outcome = if review {
            if request["allowOnce"].as_bool()? { "allowed-once" } else { "rejected" }
        } else {
            request["outcome"].as_str().filter(|value| matches!(*value, "allowed-once" | "rejected"))?
        };
        let field = |name| request[name].as_str().filter(|value| !value.is_empty() && value.len() <= 300);
        Some(Self { conversation: conversation.into(), message: field("messageId")?.into(),
            call: field("callId")?.into(), tool: tool.into(), outcome: outcome.into() })
    }

    fn matches_receipt(&self, result: &Value) -> bool {
        result["conversationId"].as_str() == Some(&self.conversation)
            && result["messageId"].as_str() == Some(&self.message)
            && result["callId"].as_str() == Some(&self.call)
            && result["outcome"].as_str() == Some(&self.outcome)
    }
}

struct PluginApproval {
    request: PluginApprovalRequest,
    token: String,
    expires: Instant,
}

fn harness_plugin_approvals() -> &'static Mutex<Vec<PluginApproval>> {
    static APPROVALS: OnceLock<Mutex<Vec<PluginApproval>>> = OnceLock::new();
    APPROVALS.get_or_init(|| Mutex::new(Vec::new()))
}

fn issue_plugin_approval(approval: PluginApprovalRequest) -> Result<String, String> {
    let now = Instant::now();
    let mut grants = harness_plugin_approvals().lock().map_err(|_| "无法记录插件确认")?;
    grants.retain(|grant| grant.expires > now
        && !(grant.request.conversation == approval.conversation && grant.request.call == approval.call));
    if grants.len() >= 256 { return Err("等待提交的插件确认太多，请稍后再试".into()); }
    let token = format!("{:032x}", rand::random::<u128>());
    grants.push(PluginApproval { request: approval, token: token.clone(), expires: now + Duration::from_secs(300) });
    Ok(token)
}

fn consume_plugin_approval(approval: PluginApprovalRequest, token: &str) -> Result<(), String> {
    let now = Instant::now();
    let mut grants = harness_plugin_approvals().lock().map_err(|_| "无法读取插件确认")?;
    grants.retain(|grant| grant.expires > now);
    let index = grants.iter().position(|grant| grant.request == approval && grant.token == token)
        .ok_or("未找到此插件调用对应的一次性确认")?;
    grants.swap_remove(index);
    Ok(())
}

pub(crate) async fn automation_account_key(app: &AppHandle) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let token = crate::commands::license::cloud_access_token(app).await?;
    let subject = crate::commands::license::cloud_account_subject(&token)
        .ok_or("无法识别自动化所属的钱包账户。")?;
    Ok(hex::encode(Sha256::digest(subject.as_bytes())))
}

#[tauri::command]
pub async fn desktop_harness_capability(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: Option<String>,
    mut request: Value,
) -> Result<Value, String> {
    if window.label() != "main" || !request.is_object() || request.to_string().len() > 256_000 {
        return Err("无效的 Harness 请求".into());
    }
    let operation = request["operation"].as_str().unwrap_or_default().to_string();
    let mut project_revision = None;
    let mut plugin_approval = None;
    let mut scoped_feature_account = None;
    let mut history_account = None;
    let mut document_binding = None;
    let mut office_cancellation = None;
    let mut office_steering = None;
    let mut native_file_tool = None;
    // Serialize admission through the complete pipe write, never through the
    // command's execution. A rebind can then interrupt even long foreground jobs.
    let command_scope = if matches!(operation.as_str(), "plugin_draft_prepare" | "plugin_draft_create")
        || operation == "plugin_install_authored" && conversation_id.is_some()
        || operation == "product_office_execute" &&
        matches!(request["name"].as_str(), Some("run_command" | "job_list" | "job_output" | "job_kill" | "import_attachment")) {
        let id = conversation_id.as_deref().ok_or("请先打开 Chat 会话")?;
        validate_session(&window, id)?;
        Some(authoring_scope::gate(&state, id)?)
    } else { None };
    let admission = match &command_scope {
        Some(gate) => Some(gate.read().await),
        None => None,
    };
    let mut file_input_guards = None;
    let mut present_guards = Vec::new();
    // Keep the validated attachment snapshot alive while DSH inspects and installs it.
    let _plugin_snapshot;
    match operation.as_str() {
        "mcp_probe" if request.get("verifyApplication").is_some() => {
            // Opt-in, unscoped settings probe only. The host also verifies the
            // current bundled runtime and owns both empty-argument reads.
            if conversation_id.is_some()
                || request != json!({"operation":"mcp_probe", "name":"keyshot", "verifyApplication":true})
            {
                return Err("仅支持在设置中测试预置 KeyShot 的应用与场景连接。".into());
            }
        }
        "rhino_native_mcp" | "rhino_native_mcp_cancel" => {
            return Err("Rhino 官方 MCP 只能通过原生文档绑定调用".into());
        }
        "web_fetch" => {
            let url = request["url"].as_str().ok_or("请提供网页 URL")?;
            // Use the same anonymous, DNS-pinned transport as plugin web requests.
            let page = crate::public_page_source::fetch_public_plugin_page(url).await?;
            request = json!({"operation":"web_fetch", "page":page});
        }
        "github_public_files" => return crate::public_page_source::read_public_github_files(
            &request, crate::effective_proxy(Some(&app), None).as_deref(),
        ).await,
        "design_memory_graph" => {
            if request.get("root").is_some() || conversation_id.is_some() {
                return Err("设计记忆关系图不接收会话或目录绑定".into());
            }
            request["conversationId"] = json!("drawer-design-memory");
        }
        op if local_feature_scope(op) == Some("automation") => {
            if request.get("root").is_some() || conversation_id.is_some() {
                return Err("自动化操作不能覆盖会话或工作区绑定".into());
            }
            request["account"] = json!(automation_account_key(&app).await?);
            request["conversationId"] = json!("drawer-automation");
        }
        "plugin_draft_workspace" => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            return Ok(json!(plugin_draft_workspace(window, app, state, id)?));
        }
        op if local_feature_scope(op).is_some() => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            if request.get("root").is_some() { return Err("项目根目录只能由原生工作区绑定".into()); }
            if operation == "approval_review" {
                plugin_approval = PluginApprovalRequest::from_request(&id, &request, true);
            }
            match local_feature_scope(op) {
                Some("project") => {
                    let office = matches!(operation.as_str(), "product_office_catalog" | "product_office_execute");
                    let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)?;
                    let office_read = matches!(request["name"].as_str(), Some("read" | "load_workspace_dependencies" | "document_render" | "office_render" | "present" | "inspect_cad" | "read_media"));
                    if (matches!(operation.as_str(), "turn_change_apply" | "turn_change_revert_all")
                        || operation == "product_office_execute" && !office_read)
                        && permission == HarnessPermission::ReadOnly
                    {
                        return Err("该会话当前为只读权限".into());
                    }
                    let root = if office {
                        if operation == "product_office_execute" {
                            native_file_tool = request["name"].as_str().map(str::to_owned);
                            let interruptible = match native_file_tool.as_deref() {
                                Some("run_command") => request["args"]["run_in_background"] != true,
                                Some("job_output") => request["args"]["wait"] == true,
                                _ => false,
                            };
                            (office_cancellation, office_steering) = dsh_turn::office_signals(&app, &id, interruptible)?;
                            if office_cancellation.as_ref().is_some_and(|cancel| *cancel.borrow()) {
                                return Err("当前任务已停止，原生文件操作尚未开始".into());
                            }
                            if matches!(request["name"].as_str(),Some("document_render" | "inspect_cad" | "read_media" | "read_image" | "view_image")) {
                                document_binding = dsh_turn::document::begin(&app, &id,
                                    request["round"].as_u64().and_then(|round| u32::try_from(round).ok()).unwrap_or(0),
                                    request["callId"].as_str().unwrap_or("standalone-render"), &request["args"])?;
                            }
                        }
                        let account = automation_account_key(&app).await?;
                        let project = bound_project(&app, &state, &id)?;
                        let project_bound = project.is_some();
                        let unbound_full = !project_bound && permission == HarnessPermission::Full;
                        let root = match project {
                            Some(root) => root,
                            None => dsh_turn::authoring_directory(&app, &account, &id)?,
                        };
                        let revision = crate::stable_hash_hex(&format!("{}:{}",account,root.to_string_lossy()));
                        if operation == "product_office_execute" && request["projectRevision"].as_str()!=Some(revision.as_str()) {
                            return Err("项目或账户已切换，请在当前工作区重新发起".into());
                        }
                        request["accountId"] = json!(&account);
                        request["sandboxMode"] = json!(match permission {
                            HarnessPermission::ReadOnly => "read-only", HarnessPermission::Workspace => "workspace-write",
                            HarnessPermission::Full => "danger-full-access",
                        });
                        request["primaryRuntime"] = json!(runtime_path(&app).ok_or("原生文件运行组件不可用")?.join("primary-runtime"));
                        request["nativeRuntime"] = json!(runtime_path(&app).ok_or("原生文件运行组件不可用")?);
                        request.as_object_mut().expect("object").remove("trustedInput");
                        request.as_object_mut().expect("object").remove("trustedReviewModel");
                        request.as_object_mut().expect("object").remove("trustedPresentInputs");
                        if unbound_full && operation == "product_office_execute" && request["name"] == "present" {
                            present_guards = dsh_turn::present::bind(&app, &account, &id, &mut request);
                        }
                        request["inputRoots"] = json!([]);
                        if operation == "product_office_execute" && matches!(request["name"].as_str(), Some("read_image" | "view_image")) {
                            present_guards = dsh_turn::document::authorize_image(&app, document_binding.as_ref(), &account, &root, project_bound, unbound_full, &mut request)?;
                        }
                        if operation == "product_office_execute" && request["name"] == "import_attachment" {
                            let identity = request["args"].as_object().filter(|args| args.len() == 1)
                                .and_then(|args| args.get("attachmentId")).and_then(Value::as_str)
                                .ok_or(r#"导入参数仅接受 {"attachmentId":"本会话中的附件 ID"}，可使用历史轮次的 ID，无需提供源路径或目标目录。"#)?;
                            let mut imported = file_inputs::import(&app,&account,&id,identity,root.clone(),office_cancellation.clone()).await?;
                            if !crate::commands::license::cached_cloud_account_key_matches(&account) {
                                return Err(native_execution_unknown("钱包账户已切换，附件副本回执停止转发"));
                            }
                            imported["source"] = json!("dsh-native"); imported["nativeTool"] = json!("import_attachment");
                            return Ok(imported);
                        }
                        if operation == "product_office_execute" && matches!(request["name"].as_str(),Some("inspect_cad" | "read_media")) {
                            let input = request["args"]["input"].as_str().ok_or("缺少文件或附件 ID")?;
                            let candidate = std::path::Path::new(input);
                            let home_output = if unbound_full && !input.starts_with("sha256:") {
                                dsh_turn::document::home_output(&app, document_binding.as_ref(), &account,
                                    request["name"].as_str().unwrap_or_default(), input)?
                            } else {
                                None
                            };
                            let is_reference = input.starts_with("sha256:") || (!candidate.is_absolute() && !root.join(candidate).is_file());
                            let actual = if let Some((file, guards)) = home_output {
                                if !candidate.is_absolute() && !is_reference {
                                    return Err("用户主目录和会话目录中都有此文件，请提供已确认的绝对路径".into());
                                }
                                // The native reader receives a single locked file, never a
                                // renderer-selected root or permission to list the profile.
                                present_guards = guards;
                                request["inputRoots"] = json!([file.parent().ok_or("文件路径无效")?]);
                                file
                            } else if is_reference {
                                let private = dsh_turn::authoring_directory(&app,&account,&id)?;
                                let imported = file_inputs::import(&app,&account,&id,input,private.clone(),office_cancellation.clone()).await?;
                                request["inputRoots"] = json!([private]);
                                PathBuf::from(imported["path"].as_str().ok_or("附件副本缺少路径")?)
                            } else {
                                let candidate = if candidate.is_absolute() { candidate.to_owned() } else {root.join(candidate)};
                                let actual = std::fs::canonicalize(candidate).map_err(|_|"无法打开文件")?;
                                let canonical_root = std::fs::canonicalize(&root).map_err(|_|"工作区不可用")?;
                                if !actual.starts_with(canonical_root) { return Err("文件不在当前工作区，请使用附件 ID".into()); }
                                actual
                            };
                            let actual = crate::commands::chat_files::preview::paths::absolute(&actual)?;
                            let held = crate::commands::chat_files::preview::paths::lock_directories(actual.parent().ok_or("文件路径无效")?,false)?;
                            let source = crate::commands::chat_files::preview::paths::open_result_file(&actual)?;
                            file_input_guards = Some((held,source));
                            request["trustedInput"] = json!(actual);
                        }
                        scoped_feature_account = Some(account);
                        root
                    } else if matches!(operation.as_str(), "plugin_draft_prepare" | "plugin_draft_create") {
                        // Both stages use the current native permission. Never trust the
                        // renderer or turn this into an approval on the user's behalf.
                        request["directDraftWrite"] = json!(permission == HarnessPermission::Full);
                        plugin_draft_workspace(window.clone(), app.clone(), state.clone(), id.clone())?
                    } else {
                        desktop_harness_project(window, app.clone(), state.clone(), id.clone())?
                            .ok_or("请先选择项目文件夹")?
                    };
                    if office {
                        let revision = crate::stable_hash_hex(&format!("{}:{}", scoped_feature_account.as_deref().ok_or("原生文件账户未绑定")?, root.to_string_lossy()));
                        if operation.ends_with("_execute") && request["projectRevision"].as_str() != Some(revision.as_str()) {
                            return Err("项目已切换，请在当前项目重新发起".into());
                        }
                        request.as_object_mut().expect("validated request object").remove("projectRevision");
                        project_revision = Some(revision);
                    }
                    if matches!(operation.as_str(), "turn_change_apply" | "turn_change_revert_all") {
                        dsh_turn::workspace_idle(&app, &id)?;
                    }
                    if matches!(operation.as_str(), "turn_change_selection" | "turn_change_apply" | "turn_change_revert_all") {
                        let turn = request["requestId"].as_str().ok_or("缺少变更所属的任务")?;
                        request["reviewDir"] = json!(dsh_turn::review_directory(&app, &id, turn)?);
                    }
                    request["root"] = json!(project_tool_path(root));
                }
                Some("optional-project") => {
                    let root = bound_project(&app, &state, &id)?;
                    let revision = root.as_ref().map(|folder| crate::stable_hash_hex(&folder.to_string_lossy()))
                        .unwrap_or_else(|| "user-skills".to_owned());
                    if operation != "project_skill_catalog" && request["projectRevision"].as_str() != Some(revision.as_str()) {
                        return Err("技能来源所属的项目已切换，请重新查看技能目录。".into());
                    }
                    request.as_object_mut().expect("validated request object").remove("projectRevision");
                    project_revision = Some(revision);
                    if let Some(root) = root {
                        request["root"] = json!(project_tool_path(root));
                    }
                }
                Some("conversation") if matches!(op, "session_history_search" | "session_project_transcript") => {
                    // Bind history to the native identity, even if the UI supplied a stale owner.
                    let owner = crate::commands::license::cached_cloud_account_key()
                        .ok_or("请登录后读取会话历史。")?;
                    request["accountId"] = json!(&owner);
                    history_account = Some(owner);
                }
                Some("conversation") => (),
                _ => return Err("无效的本地 Harness 能力范围".into()),
            }
            request["conversationId"] = json!(id);
        }
        "terminal_open" | "terminal_poll" | "terminal_write" | "terminal_resize" | "terminal_close" | "mcp_tools" | "mcp_call" | "mcp_cancel" | "mcp_connect" => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            let full = desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)? == HarnessPermission::Full;
            if !full && matches!(operation.as_str(), "terminal_open" | "terminal_poll" | "terminal_write" | "terminal_resize" | "mcp_connect") {
                return Err("此操作需要会话的完全权限".into());
            }
            if matches!(operation.as_str(), "mcp_tools" | "mcp_call") {
                request["referenceOnly"] = json!(!full || request["referenceOnly"].as_bool() == Some(true));
                if operation == "mcp_call" && request["referenceOnly"] == true
                    && matches!(request["name"].as_str(), Some("list_mcp_resources" | "list_mcp_resource_templates" | "read_mcp_resource"))
                {
                    return Err("读取 MCP 服务器资源需要会话的完全权限".into());
                }
            }
            if operation == "terminal_open" {
                request["root"] = json!(desktop_harness_project(window, app.clone(), state.clone(), id.clone())?
                    .ok_or("请先选择项目文件夹")?);
            }
            if operation.starts_with("terminal_") && !request["terminalId"].as_str().is_some_and(|id| id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')) {
                return Err("无效的终端会话".into());
            }
            request["conversationId"] = json!(id);
            if matches!(operation.as_str(), "mcp_call" | "mcp_cancel") && !request["callId"].as_str().is_some_and(|id| !id.is_empty() && id.len() <= 300) {
                return Err("MCP 工具缺少执行标识".into());
            }
        }
        "model_terminal_start" | "model_terminal_list" | "model_terminal_read" | "model_terminal_inspect" | "model_terminal_send" | "model_terminal_stop" => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)?;
            if operation != "model_terminal_stop" && permission == HarnessPermission::ReadOnly {
                return Err("只读执行范围不运行交互终端".into());
            }
            if operation != "model_terminal_list" && !request["terminalId"].as_str().is_some_and(|id| id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')) {
                return Err("无效的模型终端标识".into());
            }
            if operation != "model_terminal_stop" {
                request["root"] = json!(execution_directory(window, app.clone(), state.clone(), id.clone(), permission)?);
                request["sandboxMode"] = json!(if permission == HarnessPermission::Full { "danger-full-access" } else { "workspace-write" });
            }
            request["conversationId"] = json!(id);
        }
        "worktree_status" | "worktree_create" | "worktree_collect" | "forge_list" => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            if !id.starts_with("chat-conversation-") {
                return Err("此能力仅在桌面主聊天中可用".into());
            }
            if matches!(operation.as_str(), "worktree_create" | "worktree_collect")
                && desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)? == HarnessPermission::ReadOnly
            {
                return Err("当前会话权限不允许修改工作区".into());
            }
            if matches!(operation.as_str(), "worktree_create" | "worktree_collect") { dsh_turn::workspace_idle(&app, &id)?; }
            request["root"] = json!(desktop_harness_project(window, app.clone(), state.clone(), id.clone())?
                .ok_or("请先选择项目文件夹")?);
            request["conversationId"] = json!(id);
        }
        "service_start" | "service_list" | "service_poll" | "service_stop" | "plugin_project_event" => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            if id.starts_with("canvas-chat-conversation-") || id.starts_with("rhino-chat-conversation-") {
                return Err("此能力仅在桌面主聊天中可用".into());
            }
            if operation != "service_stop" {
                let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)?;
                if operation == "plugin_project_event" && permission == HarnessPermission::ReadOnly
                    || operation.starts_with("service_") && permission != HarnessPermission::Full {
                    return Err("当前会话权限不允许此项目操作".into());
                }
                let root = desktop_harness_project(window.clone(), app.clone(), state.clone(), id.clone())?
                    .ok_or("请先选择项目文件夹")?;
                if operation == "plugin_project_event" {
                    if request["receipts"].to_string().len() > 64_000
                        || !request["requestId"].as_str().is_some_and(|id| id.starts_with("dsh-turn-") && id.len() <= 128) {
                        return Err("无效的会话项目回执".into());
                    }
                    if request["workspace"].as_str() != root.to_str() {
                        return Err("项目已切换，本次回执未交给插件".into());
                    }
                    request["workspace"] = json!(root);
                } else {
                    if operation == "service_start" && request["expectedRoot"].as_str() != root.to_str() {
                        return Err("项目已切换，请核对启动目录后重试".into());
                    }
                    request["root"] = json!(root);
                }
            }
            request["conversationId"] = json!(id);
        }
        "plugin_image_recipe_read" => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            if id.starts_with("canvas-chat-conversation-") || id.starts_with("rhino-chat-conversation-") {
                return Err("图片玩法需要在主聊天中打开".into());
            }
            request["conversationId"] = json!(id);
        }
        "plugin_install_chat_attachment" => {
            use std::io::Read as _;
            use crate::services::chat_service::{confirm_version, open_user_file_attachment};
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)?;
            if permission == HarnessPermission::ReadOnly {
                return Err("只读会话无法安装插件。".into());
            }
            let attachment = request["attachmentId"].as_str().filter(|id| !id.is_empty() && id.len() <= 256)
                .ok_or("请指定当前会话中的插件包附件")?;
            let (source, mut file, version) = open_user_file_attachment(&app, &id, attachment)?;
            let name = source.file_name().and_then(|value| value.to_str())
                .filter(|name| { let lower = name.to_ascii_lowercase(); lower.ends_with(".tgz") || lower.ends_with(".tar.gz") })
                .ok_or("请选择 .tgz 或 .tar.gz 的 DSH 插件包")?;
            let max_bytes = 8_000_000;
            if file.metadata().map_err(|error| error.to_string())?.len() > max_bytes {
                return Err("插件包超过本地安装支持的 8 MB。".into());
            }
            let snapshot = tempfile::tempdir().map_err(|error| error.to_string())?;
            let path = snapshot.path().join(crate::sanitize_file_name(name));
            let mut output = fs::File::create(&path).map_err(|error| error.to_string())?;
            let size = std::io::copy(&mut (&mut file).take(max_bytes + 1), &mut output)
                .map_err(|error| error.to_string())?;
            if size > max_bytes { return Err("插件包超过本地安装支持的 8 MB。".into()); }
            confirm_version(&source, &file, &version)?;
            drop(output);
            if permission == HarnessPermission::Workspace {
                let (send, reply) = oneshot::channel();
                app.dialog().message(format!("安装聊天附件「{name}」？安装后，插件可以在本机运行，并会出现在插件管理中。"))
                    .title("安装 DSH 插件").buttons(MessageDialogButtons::OkCancelCustom("安装".into(), "取消".into()))
                    .show(move |allowed| { let _ = send.send(allowed); });
                let allowed = timeout(Duration::from_secs(300), reply).await
                    .map_err(|_| "插件安装确认超时")?.map_err(|_| "插件安装确认已关闭")?;
                if !allowed { return Err("用户取消了插件安装。".into()); }
                if desktop_harness_permission(window.clone(), app.clone(), state.clone(), id, None)? == HarnessPermission::ReadOnly {
                    return Err("当前会话已切换为只读权限。".into());
                }
            }
            request = json!({ "operation": "plugin_install_chat_attachment", "path": path });
            _plugin_snapshot = snapshot;
        }
        "plugin_tools" | "plugin_prepare" | "plugin_decide" | "plugin_call" | "plugin_cancel"
        | "plugin_canvas_list" | "plugin_canvas_set" => {
            let id = conversation_id.ok_or("请先打开 Chat 会话")?;
            validate_session(&window, &id)?;
            let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)?;
            let is_workspace_chat = permission == HarnessPermission::Workspace && !id.starts_with("canvas-chat-conversation-");
            let is_installed_tool = request["name"].as_str().is_some_and(|name| name.starts_with("dsh_plugin__"));
            match operation.as_str() {
                "plugin_cancel" | "plugin_canvas_list" => {}
                "plugin_canvas_set" if permission != HarnessPermission::ReadOnly => {}
                _ if permission == HarnessPermission::Full => {}
                "plugin_tools" if is_workspace_chat => {}
                "plugin_prepare" | "plugin_decide" | "plugin_call" if is_workspace_chat && is_installed_tool => {}
                _ => return Err("当前会话权限不允许这项插件操作".into()),
            }
            if operation == "plugin_tools" {
                request["workspacePluginToolsOnly"] = json!(is_workspace_chat);
            }
            if operation == "plugin_call" {
                request["permissionMode"] = json!(if permission == HarnessPermission::Full { "full" } else { "workspace" });
                request["directInstalledTool"] = json!(permission == HarnessPermission::Full && is_installed_tool);
            }
            if operation == "plugin_decide" {
                let approval = PluginApprovalRequest::from_request(&id, &request, false)
                    .ok_or("插件确认缺少有效的操作身份")?;
                let token = request["approvalToken"].as_str().ok_or("插件确认缺少凭据")?;
                consume_plugin_approval(approval, token)?;
                request.as_object_mut().expect("validated request object").remove("approvalToken");
            }
            request["conversationId"] = json!(id);
        }
        "plugin_install_authored" if conversation_id.is_some() => {
            // Automatic install after a full-access draft write. A file-card
            // click uses the separate, unscoped manual installation route.
            let id = conversation_id.ok_or("缺少插件所属的会话")?;
            if desktop_harness_permission(window.clone(), app.clone(), state.clone(), id.clone(), None)? != HarnessPermission::Full {
                return Err("会话权限已更改，插件包已保留，未自动安装。".into());
            }
            let root = plugin_draft_workspace(window, app.clone(), state.clone(), id)?;
            let path = request["path"].as_str().ok_or("未找到刚保存的插件包")?;
            if std::path::Path::new(path).ancestors().nth(3) != Some(root.as_path()) {
                return Err("插件包与当前工作区不匹配，未自动安装。".into());
            }
        }
        "plugin_list" | "plugin_inspect" | "plugin_install_check" | "plugin_install" | "plugin_install_authored" | "plugin_versions" | "plugin_update" | "plugin_enable" | "bundle_enable" | "bundle_remove" | "plugin_reload" | "plugin_ui_open" | "plugin_ui_catalog" | "plugin_ui_draft_ack"
        | "plugin_market_status" | "plugin_market_enable" | "plugin_market_sources" | "plugin_market_search" | "plugin_market_detail" | "plugin_market_install_check" | "plugin_market_install"
        | "mcp_list" | "mcp_catalog_tools" | "mcp_config" | "mcp_save" | "mcp_entry" | "mcp_reference" | "mcp_probe" | "mcp_restart" | "mcp_keyshot_status" | "mcp_keyshot_scripts" | "plugin_native_extensions" | "plugin_native_callback_enable" | "plugin_desktop_pet" | "plugin_theme_document"
        | "plugin_desktop_chat_enable" | "plugin_desktop_chat_claim" | "plugin_desktop_chat_result" | "plugin_desktop_chat_context" => {}
        "plugin_workbench_grant" | "plugin_workbench_claim" | "plugin_workbench_result" => {}
        _ => return Err("不支持的 Harness 操作".into()),
    }
    let runtime = runtime_path(&app).ok_or("DeepSeek Harness 运行组件不可用")?;
    if scoped_feature_account.as_deref().is_some_and(|account| !crate::commands::license::cached_cloud_account_key_matches(account)) {
        return Err("钱包账户已切换，原生文件操作尚未开始".into());
    }
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let id = SEQUENCE.fetch_add(1, Ordering::Relaxed).to_string();
    request["id"] = json!(&id);
    let (sender, reply) = oneshot::channel();
    let (requests, capability_input) = {
        let local_only = local_feature_scope(&operation).is_some();
        let slot = if local_only { &state.harness_local_features } else { &state.harness_capabilities };
        let mut current = slot.lock().await;
        if matches!(operation.as_str(), "terminal_close" | "model_terminal_stop" | "mcp_cancel" | "plugin_cancel" | "service_stop") && current.is_none() { return Ok(Value::Null); }
        let mut needs_start = match current.as_mut() {
            Some(host) => host.process.try_wait().map_err(|error| error.to_string())?.is_some(),
            None => true,
        };
        // Account-scoped file commands must not inherit another account's temp
        // root. Drain an idle sidecar before rotating it; never kill active RPCs.
        let temp_owner=local_only.then(||scoped_feature_account.as_deref()).flatten();
        let wrong_scope=temp_owner.is_some_and(|owner|current.as_ref().is_some_and(|host|
            host.scratch.as_ref().is_none_or(|scratch|scratch.scope()!=owner)));
        if wrong_scope && !needs_start {
            let pending=current.as_ref().ok_or("Harness 扩展未运行")?.requests.clone();
            let idle=tokio::time::timeout(Duration::from_secs(2),async {
                loop {
                    if pending.lock().map_err(|_|"无法核对原生文件请求")?.is_empty() {break Ok::<_,String>(());}
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }).await;
            if !matches!(idle,Ok(Ok(()))) {return Err("账户已切换，原生临时运行组件仍在处理已发出的请求，本次操作未执行，请稍后重试".into());}
            needs_start=true;
        }
        let workspace = capability_scratch_workspace(local_only, &operation, &request);
        if needs_start {
            let scratch=if cfg!(windows) {
                let app_local=app.path().app_local_data_dir().map_err(|error|format!("SANDBOX_PREPARATION_FAILED: 无法确认应用临时目录，命令未运行：{error}"))?;
                Some(capability_scratch(&app_local, local_only, temp_owner, workspace)?)
            } else {None};
            *current = Some(CapabilityHost::start_with_scratch(&runtime, crate::get_user_data_dir(&app).join("harness"), local_only,scratch)?);
        }
        let host = current.as_mut().ok_or("Harness 扩展未运行")?;
        if let (Some(scratch),Some(workspace))=(&host.scratch,workspace) {
            scratch.validate_workspace(workspace)?;
        }
        host.register_request(&id, &request, sender)?;
        (host.requests.clone(), host.input.clone())
    };
    // Do not hold the shared host slot while a pipe is blocked.
    let abandoned_cancel = (operation == "product_office_execute").then(||
        json!({"id":format!("cancel-{id}"),"operation":"cancel_office_request","targetId":id}));
    if let Err(error) = capability_transport::write_frame_with_cancel(capability_input.clone(),request,Duration::from_secs(5),abandoned_cancel).await {
        if let Ok(mut entries) = requests.lock() { entries.remove(&id); }
        return Err(error);
    }
    let admitted_generation = admission.map(|guard| *guard);
    let budget = if operation == "mcp_call" { 930 }
        else if matches!(operation.as_str(), "product_office_execute" | "plugin_install" | "plugin_install_authored" | "plugin_install_chat_attachment" | "plugin_update" | "bundle_remove" | "plugin_market_install" | "plugin_call") { 660 }
        else if operation == "plugin_project_event" { 5 }
        else { 65 };
    let command_stop = if native_file_tool.as_deref() == Some("run_command") {
        office_cancellation.clone().map(|cancel| (Arc::downgrade(&capability_input), cancel))
    } else { None };
    let steering_input = capability_input.clone();
    let waiting = capability_transport::wait_reply(reply,office_cancellation,
        Duration::from_secs(budget),Duration::from_secs(10), || async {
            if operation == "product_office_execute" {
                let _ = capability_transport::write_frame(capability_input,
                    json!({"id":format!("cancel-{id}"),"operation":"cancel_office_request","targetId":id}),Duration::from_secs(2)).await;
            }
        });
    let response = capability_transport::release_on_steering(waiting, office_steering, steering_input, &id).await;
    if let Ok(mut entries) = requests.lock() { entries.remove(&id); }
    let reply = response?;
    if history_account.as_deref().is_some_and(|owner| !crate::commands::license::cached_cloud_account_key_matches(owner)) {
        return Err("账号已切换，请重新打开会话历史。".into());
    }
    if let Some(gate) = command_scope {
        if Some(*gate.read().await) != admitted_generation {
            return Err(native_execution_unknown("工作区或权限已切换，旧命令回执已停止转发"));
        }
    }
    let _file_input_guards = file_input_guards;
    let _present_guards = present_guards;
    let mut result = reply["result"].clone();
    if native_file_tool.as_deref() == Some("run_command")
        && matches!(result["kind"].as_str(), Some("promoted" | "background"))
    {
        if !result["jobId"].as_str().is_some_and(|job| !job.is_empty()) {
            return Err(native_execution_unknown("后台命令缺少任务 ID，请通过 job_list 核对"));
        }
        // A job id acknowledges handoff, never command or artifact success.
        result["pending"] = json!(true);
        if let Some((input, stopped)) = command_stop {
            tauri::async_runtime::spawn(capability_transport::cancel_detached_on_stop(input, stopped, id.clone()));
        }
    }
    if scoped_feature_account.as_deref().is_some_and(|account| !crate::commands::license::cached_cloud_account_key_matches(account)) {
        return Err(native_execution_unknown("钱包账户已切换，原会话文件操作的回执已停止转发"));
    }
    if let Some(reason) = reply["error"].as_str() { return Err(reason.to_string()); }
    if let Some(tool) = native_file_tool.filter(|_| result.is_object()) {
        result["source"] = json!("dsh-native");
        result["nativeTool"] = json!(match tool.as_str() {
            "office_render" => "document_render", "office_convert" => "document_convert", "office_recalculate" => "document_recalculate", _ => tool.as_str(),
        });
    }
    dsh_turn::document::record(&app, document_binding, &mut result).await?;
    dsh_turn::verification::document_receipts(&mut result).await;
    if operation == "plugin_ui_open" {
        open_plugin_surface(&app, result["url"].as_str().ok_or("未收到插件界面地址")?).await?;
        return Ok(json!({ "opened": true }));
    }
    if let Some(approval) = plugin_approval {
        if !approval.matches_receipt(&result) { return Err("插件确认没有匹配的原生回执".into()); }
        result["approvalToken"] = json!(issue_plugin_approval(approval)?);
    }
    if matches!(operation.as_str(), "product_office_catalog" | "project_skill_catalog") && result.is_object() {
        result["projectRevision"] = json!(project_revision);
    }
    if operation == "product_office_catalog" && result.is_object() { result["accountId"] = json!(scoped_feature_account); }
    if scoped_feature_account.as_deref().is_some_and(|account| !crate::commands::license::cached_cloud_account_key_matches(account)) {
        return Err(native_execution_unknown("钱包账户已切换，原会话文件操作的回执已停止转发"));
    }
    Ok(result)
}

async fn drive_provider(
    input: &mut ChildStdin,
    output: &mut Lines<BufReader<ChildStdout>>,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    session_id: String,
    request: AgentOpenAiChatRequest,
    cancelled: &mut watch::Receiver<bool>,
) -> Result<AgentOpenAiChatResult, String> {
    let request_id = request.request_id.clone();
    let start = async {
        send(
            input,
            json!({
                "type": "start", "requestId": request_id, "sessionId": session_id,
                "messages": request.messages, "tools": request.tools, "model": request.model,
            }),
        )
        .await?;
        recv(output, START_TIMEOUT).await
    };
    let first = match select(Box::pin(cancelled.changed()), Box::pin(start)).await {
        Either::Left(_) => return Err("Chat 请求已取消".into()),
        Either::Right((frame, _)) => frame?,
    };
    if first.get("type").and_then(Value::as_str) != Some("provider")
        || first.get("requestId").and_then(Value::as_str) != Some(request_id.as_str())
    {
        return Err("DeepSeek Harness 未启动模型请求".into());
    }
    let provider_started = AtomicBool::new(false);
    let provider = Box::pin(async {
        provider_started.store(true, Ordering::Relaxed);
        run_model_provider_request(app, state, request).await
    });
    let result = match select(Box::pin(cancelled.changed()), provider).await {
        Either::Left((_, provider)) => {
            let stop_worker = async {
                let _ = timeout(FINISH_TIMEOUT, async {
                    send(input, json!({"type": "cancel", "requestId": request_id})).await?;
                    recv(output, FINISH_TIMEOUT).await
                })
                .await;
            };
            // The wallet poller owns the cancellation and task-journal cleanup.
            if provider_started.load(Ordering::Relaxed) {
                let _ = join(stop_worker, provider).await;
            } else {
                stop_worker.await;
            }
            return Err("Chat 请求已取消".into());
        }
        Either::Right((result, _)) => result?,
    };
    // The only billable execution already finished above. Do not replace its result
    // (particularly usage, tool calls or the request ID) with a JavaScript echo.
    if result.request_id != request_id {
        return Err("模型通道返回了其他请求的回执".into());
    }
    let finish = async {
        timeout(FINISH_TIMEOUT, async {
            send(input, json!({"type": "result", "requestId": request_id, "result": &result})).await?;
            recv(output, FINISH_TIMEOUT).await
        }).await.map_err(|_| "Harness 回执确认超时".to_owned())?
    };
    let acknowledgement = match select(Box::pin(cancelled.changed()), Box::pin(finish)).await {
        Either::Left(_) => return Err("Chat 请求已取消".into()),
        Either::Right((reply, _)) => reply,
    };
    Ok(settled_provider_result(result, acknowledgement))
}

fn settled_provider_result(result: AgentOpenAiChatResult, acknowledgement: Result<Value, String>) -> AgentOpenAiChatResult {
    // A broken sidecar acknowledgement is not a reason to repeat a settled
    // request. Never emit the payload (it may contain private content).
    if !acknowledgement.as_ref().is_ok_and(|a| a["type"] == "done" && a["requestId"].as_str() == Some(result.request_id.as_str()) && a["cancelled"] == false) {
        eprintln!("Harness acknowledgement unavailable; preserving original provider receipt");
    }
    result
}

#[cfg(test)]
mod local_integration_tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn project_tool_path_only_converts_safe_local_drive_bindings() {
        let ordinary = PathBuf::from(r"D:\设计 项目\素材 [1]");
        let stored = PathBuf::from(r"\\?\D:\设计 项目\素材 [1]");
        assert_eq!(project_tool_path(stored), ordinary);
        assert_eq!(project_tool_path(ordinary.clone()), ordinary);
        for value in [
            r"\\?\UNC\host\share\folder", r"\\.\D:\folder", r"\\?\GLOBALROOT\Device\HarddiskVolume1",
            r"\\?\D:\folder\..\other", r"\\?\D:\folder:stream", r"\\?\D:\name.",
            r"\\?\D:\CON", r"\\?\D:/folder", r"D:relative",
        ] {
            assert_eq!(project_tool_path(PathBuf::from(value)).as_os_str(), value);
        }
    }

    #[cfg(windows)]
    #[test]
    fn model_terminal_start_checks_workspace_even_when_mcp_started_the_host() {
        let root = tempfile::tempdir().unwrap();
        let app_local = root.path().join("app-local");
        let project = root.path().join("project");
        fs::create_dir(&project).unwrap();
        let unrelated = json!({"root": root.path()});
        assert!(local_feature_scope("model_terminal_start").is_none());
        let initial = capability_scratch_workspace(false, "mcp_tools", &unrelated);
        assert!(initial.is_none());
        let scratch = capability_scratch(&app_local, false, None, initial).unwrap();
        assert_eq!(scratch.scope(), "capabilities");
        let request = json!({"root": project});
        for operation in ["model_terminal_start", "model_terminal_send"] {
            let bound = capability_scratch_workspace(false, operation, &request).unwrap();
            assert_eq!(bound, project.as_path());
            scratch.validate_workspace(bound).unwrap();
            let overlapping = capability_scratch_workspace(false, operation, &unrelated).unwrap();
            assert!(scratch.validate_workspace(overlapping).unwrap_err().starts_with("SANDBOX_INVALID_TEMP_ROOT:"));
            assert!(capability_scratch(&app_local, false, None, Some(overlapping)).is_err());
        }
        assert!(capability_scratch_workspace(false, "model_terminal_stop", &unrelated).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn local_shell_captures_native_program_streams_and_exit_status() {
        let windows = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
        let mut shell = Command::new(windows.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
        local_feature_environment(&mut shell);
        shell.creation_flags(0x08000000).kill_on_drop(true)
            .args(["-NoProfile", "-NonInteractive", "-Command", r#"
                if ($env:PATH -or $env:NODE_OPTIONS) { exit 10 }
                & "$env:SystemRoot\System32\cmd.exe" /D /C 'echo native-stdout&echo native-stderr 1>&2&exit /b 7' | Out-String
                exit $LASTEXITCODE
            "#]);
        let result = tauri::async_runtime::block_on(async {
            timeout(Duration::from_secs(10), shell.output()).await.unwrap().unwrap()
        });
        assert_eq!(result.status.code(), Some(7), "{result:?}");
        assert_eq!(String::from_utf8_lossy(&result.stdout).trim(), "native-stdout");
        assert!(String::from_utf8_lossy(&result.stderr).contains("native-stderr"));
    }

    #[cfg(windows)]
    #[test]
    fn local_capability_process_uses_private_scratch_without_changing_parent_temp() {
        let Some(node)=std::env::var_os("DRAWER_SCRATCH_NODE") else {return;};
        let root=tempfile::tempdir().unwrap();let runtime=root.path().join("runtime");
        fs::create_dir(&runtime).unwrap();
        if fs::hard_link(&node,runtime.join("node.exe")).is_err() {
            fs::copy(node,runtime.join("node.exe")).unwrap();
        }
        let probe=r#"
import os from 'node:os';
import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
 const frame=JSON.parse(line);
 console.log(JSON.stringify({id:frame.id,result:{temp:os.tmpdir(),TEMP:process.env.TEMP,TMP:process.env.TMP,TMPDIR:process.env.TMPDIR}}));
}
"#;
        let before=["TEMP","TMP","TMPDIR"].map(std::env::var_os);
        tauri::async_runtime::block_on(async {
            for (operation, script) in [("project_search", "features-host.mjs"), ("model_terminal_start", "capabilities.mjs")] {
                fs::write(runtime.join(script),probe).unwrap();
                let local_only = local_feature_scope(operation).is_some();
                let request = json!({"id":"scratch-probe","operation":operation,"root":runtime});
                let workspace = capability_scratch_workspace(local_only, operation, &request);
                let scratch = capability_scratch(&root.path().join("app-local"), local_only, None, workspace).unwrap();
                let expected=scratch.path().to_owned();
                let mut host=CapabilityHost::start_with_scratch(&runtime,root.path().join("profile"),local_only,Some(scratch)).unwrap();
                let (send,receive)=oneshot::channel();
                host.send_request("scratch-probe",request,send).await.unwrap();
                let reply=timeout(Duration::from_secs(5),receive).await.unwrap().unwrap();
                for field in ["temp","TEMP","TMP","TMPDIR"] {
                    assert_eq!(Path::new(reply["result"][field].as_str().unwrap()),expected);
                }
                host.process.kill().await.unwrap();
                host.process.wait().await.unwrap();
            }
        });
        assert_eq!(["TEMP","TMP","TMPDIR"].map(std::env::var_os),before);
    }

    #[test]
    fn system_command_forwards_only_valid_shell_arguments() {
        let mut args = json!({"operation":"run_command", "command":"Get-Location"});
        let mut expected = json!({"operation":"run", "command":"Get-Location"});
        assert_eq!(system_command_args(&args).unwrap(), expected);
        for timeout in [1, 20000, 600000] {
            args["timeoutMs"] = json!(timeout);
            expected["timeoutMs"] = json!(timeout);
            assert_eq!(system_command_args(&args).unwrap(), expected);
        }
        for invalid in [Value::Null, json!("20000"), json!(1.5), json!(-1), json!(0), json!(600001)] {
            args["timeoutMs"] = invalid;
            assert!(system_command_args(&args).is_err());
        }
        args["timeoutMs"] = json!(20000);
        args["sandboxMode"] = json!("full");
        assert!(system_command_args(&args).is_err());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "opt-in: requires the staged runtime, a local dsh-scrape-webpage package, and public network access"]
    fn installed_scraper_fetches_public_webpage() -> Result<(), String> {
        let runtime = PathBuf::from(std::env::var_os("DRAWER_PLUGIN_FETCH_SMOKE_RUNTIME").ok_or("missing staged runtime path")?);
        let plugin = PathBuf::from(std::env::var_os("DRAWER_PLUGIN_FETCH_SMOKE_PACKAGE").ok_or("missing scraper package path")?);
        let profile = std::env::temp_dir().join(format!("drawer-public-fetch-{:016x}", rand::random::<u64>()));
        fs::create_dir(&profile).map_err(|error| error.to_string())?;
        let result = tauri::async_runtime::block_on(async {
            let host = CapabilityHost::start(&runtime, profile.clone(), false)?;
            let sequence = AtomicU64::new(1);
            let rpc = |mut request: Value| {
                let id = sequence.fetch_add(1, Ordering::Relaxed).to_string();
                let host = &host;
                async move {
                    request["id"] = json!(&id);
                    let (sender, receiver) = oneshot::channel();
                    host.send_request(&id, request, sender).await?;
                    let frame = timeout(Duration::from_secs(35), receiver).await
                        .map_err(|_| "plugin smoke timed out")?.map_err(|_| "plugin host closed")?;
                    if let Some(error) = frame["error"].as_str() { return Err(error.to_string()); }
                    Ok(frame["result"].clone())
                }
            };
            let installed = rpc(json!({"operation": "plugin_install", "spec": format!("link:{}", plugin.display())})).await?;
            assert_eq!(installed["application"], "applied", "{installed}");
            let conversation = "chat-conversation-plugin-web-smoke";
            let tools = rpc(json!({"operation": "plugin_tools", "conversationId": conversation})).await?;
            let scraper = tools.as_array().and_then(|tools| tools.iter().find(|tool| {
                tool["name"].as_str().is_some_and(|name| name.ends_with("_scrape_webpage"))
            })).ok_or("scraper tool is not loaded")?;
            for (call_id, url) in [("public-read", "https://www.unmind.art/"), ("private-read", "http://127.0.0.1/")] {
                let mut request = json!({
                    "operation": "plugin_prepare", "conversationId": conversation, "messageId": "web-smoke",
                    "callId": call_id, "name": scraper["name"], "offer": scraper["offer"], "args": {"url": url},
                });
                rpc(request.clone()).await?;
                request["operation"] = json!("plugin_decide");
                request["outcome"] = json!("allowed-once");
                assert_eq!(rpc(request.clone()).await?["recorded"], true);
                request["operation"] = json!("plugin_call");
                let result = rpc(request).await;
                if call_id == "public-read" {
                    let page = result?;
                    assert_eq!(page["statusCode"], 200);
                    let title = page["title"].as_str().unwrap_or("");
                    assert!(!title.is_empty() && page["text"].as_str().is_some_and(|text| text.len() > 80));
                    println!("HTTP 200 | {title}");
                } else {
                    assert!(result.unwrap_err().contains("只允许公开网页"));
                }
            }
            Ok(())
        });
        // This isolated profile sits under the platform temp directory. The subprocess is dropped first.
        let _ = fs::remove_dir_all(profile);
        result
    }

    #[test]
    fn worker_cannot_change_a_settled_wallet_receipt_or_request_reexecution() {
        let original = json!({"requestId":"paid-once", "content":"real answer", "reasoning":"", "toolCalls":[], "finishReason":"stop", "usage":{"input_tokens":19,"output_tokens":4}});
        for ack in [
            Ok(json!({"type":"done","requestId":"paid-once","cancelled":false,"result":{"usage":null,"toolCalls":[{"name":"generate_image"}]}})),
            Ok(json!({"type":"provider","requestId":"again"})), Err("EOF".into()),
        ] {
            let actual = settled_provider_result(serde_json::from_value(original.clone()).unwrap(), ack);
            assert_eq!(serde_json::to_value(actual).unwrap(), original);
        }
    }

    #[test]
    fn desktop_access_is_bound_to_native_permission_scope_and_verified_app() {
        tauri::async_runtime::block_on(async {
            let state = AgentRuntimeState::default();
            let id = "a".repeat(64);
            let request = json!({"id":id, "name":"Fixture", "permission":"full", "sandboxMode":"danger-full-access"});
            let mut access = DesktopAccess {
                conversation: "chat-conversation-fixture", permission: HarnessPermission::Full,
                gate: authoring_scope::gate(&state, "chat-conversation-fixture").unwrap(),
                generation: 0, channel: None,
            };
            for listing in [true, false] {
                assert_eq!(authorize_desktop_application(&access, &state, &request, listing).await.unwrap(),
                    (Some(id.clone()), listing));
            }
            assert!(state.harness_application_grants.lock().await.is_empty());
            assert!(state.harness_access_replies.lock().unwrap().is_empty());
            for invalid in [json!({"id":"forged", "name":"Fixture"}), json!({"id":id, "name":"\n"})] {
                assert!(authorize_desktop_application(&access, &state, &invalid, false).await.is_err());
            }
            for restricted in [HarnessPermission::ReadOnly, HarnessPermission::Workspace] {
                access.permission = restricted;
                assert!(authorize_desktop_application(&access, &state, &request, false).await.unwrap_err().contains("确认应用访问"));
                assert!(!allows_local_operation(restricted, "local_computer", "run_command"));
            }
            access.permission = HarnessPermission::Full;
            state.harness_application_grants.lock().await.insert((access.conversation.into(), id.clone()), false);
            assert_eq!(authorize_desktop_application(&access, &state, &request, false).await.unwrap(), (None, false));
            access.conversation = "rhino-chat-conversation-other";
            assert!(authorize_desktop_application(&access, &state, &request, false).await.is_err());
            access.conversation = "canvas-chat-conversation-other";
            access.gate = authoring_scope::gate(&state, access.conversation).unwrap();
            assert_eq!(authorize_desktop_application(&access, &state, &request, false).await.unwrap(), (Some(id), false));
            *access.gate.write().await += 1;
            assert!(authorize_desktop_application(&access, &state, &request, false).await.unwrap_err().contains("权限或工作区已更改"));
        });
    }

    #[test]
    fn computer_inspection_does_not_grant_input_or_arbitrary_execution() {
        for mode in [HarnessPermission::ReadOnly, HarnessPermission::Workspace, HarnessPermission::Full] {
            for read in ["get_capabilities", "list_apps", "list_windows", "observe", "list_actions"] {
                assert!(allows_local_operation(mode, "desktop_control", read));
            }
            assert!(!allows_local_operation(mode, "desktop_control", "cua_run_code"));
            assert_eq!(allows_local_operation(mode, "desktop_control", "press_key"), mode == HarnessPermission::Full);
        }
    }

    #[test]
    fn native_feature_routes_are_exact_and_scoped() {
        assert_eq!(local_feature_scope("project_search"), Some("project"));
        for name in ["project_search_anywhere", "__proto__", "charge", "provider", "shell", "ssh"] {
            assert_eq!(local_feature_scope(name), None);
        }
    }
}


#[cfg(test)]
#[test]
fn plugin_approval_token_is_one_use_and_bound_to_the_exact_call() {
    let request = PluginApprovalRequest {
        conversation: "plugin-test-conversation".into(), message: "plugin-test-message".into(),
        call: "plugin-test-call".into(), tool: "plugin_manager".into(), outcome: "allowed-once".into(),
    };
    let signed = issue_plugin_approval(request.clone()).unwrap();
    let other = PluginApprovalRequest { outcome: "rejected".into(), ..request.clone() };
    assert!(consume_plugin_approval(other, &signed).is_err());
    assert!(consume_plugin_approval(request.clone(), "wrong").is_err());
    assert!(consume_plugin_approval(request.clone(), &signed).is_ok());
    assert!(consume_plugin_approval(request, &signed).is_err());
}
