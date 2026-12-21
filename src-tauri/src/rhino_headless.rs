//! Read-only compatibility for historical custom-kernel drafts; new workpieces use official MCP.
use serde_json::Value;

#[path = "rhino_legacy_draft.rs"]
mod legacy;

#[cfg(windows)]
#[path = "rhino_headless_archive.rs"]
mod archive;
#[cfg(windows)]
pub(crate) use archive::{prefer_rhino9, render_archive, render_studio};
#[cfg(windows)]
pub(crate) use windows_host::installed_system as installed_rhino_system;

#[cfg(windows)]
#[path = "rhino_standalone_recovery.rs"]
mod standalone_recovery;

#[cfg(windows)]
#[path = "rhino_headless_revision.rs"]
mod revision;

#[cfg(windows)]
#[path = "rhino_export_storage.rs"]
mod export_storage;

#[path = "rhino_live_export.rs"]
pub(crate) mod live;

#[tauri::command]
pub async fn rhino_headless_mcp_call(
    app_handle: tauri::AppHandle,
    conversation_id: String,
    workspace_id: String,
    tool: String,
    arguments: Value,
    requested_major: Option<u8>,
) -> Result<Value, String> {
    #[cfg(windows)]
    {
        windows_host::call(app_handle, conversation_id, workspace_id, tool, arguments, requested_major).await
    }
    #[cfg(not(windows))]
    {
        let _ = (app_handle, conversation_id, workspace_id, tool, arguments, requested_major);
        Err("本机后台 Rhino 建模当前支持 Windows。".to_owned())
    }
}

#[cfg(windows)]
mod windows_host {
    use super::Value;
    use serde::Deserialize;
    use serde_json::json;
    use std::{ffi::OsString, fs, io::{BufRead, BufReader, Read, Write}, os::windows::{ffi::OsStringExt, process::CommandExt}, path::{Path, PathBuf}, process::{Command, Stdio}, thread, time::{Duration, Instant}};
    use tauri::{path::BaseDirectory, Manager};
    use tokio::sync::Mutex;
    use winapi::um::winreg::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY};
    use winapi::shared::minwindef::HKEY;

    const WORKER: &str = "InspirationDrawer.Rhino.Headless.exe";
    const RESPONSE_LIMIT: usize = 4 * 1024 * 1024;
    static KERNEL: Mutex<()> = Mutex::const_new(());

    #[derive(Deserialize)]
    struct KernelBinding {
        major: u8,
        instance: Option<String>,
        #[serde(default)]
        native_workspace: Option<PathBuf>,
    }

    async fn locate_plugin_workspace(instance: &str, binding: &KernelBinding, roaming: &Path,
        conversation: &str, workspace: &str) -> Result<PathBuf, String> {
        use super::revision::{legacy_export_workspace, plugin_workspace};
        if let Some(cached) = &binding.native_workspace {
            let cached = plugin_workspace(Some(cached), roaming, conversation, workspace)?;
            if cached.join("working.3dm").is_file() { return Ok(cached); }
        }
        let context = use_plugin(instance, binding.major, conversation, workspace, "context", &json!({})).await?;
        if let Some(path) = context["nativeWorkspaceDirectory"].as_str() {
            return plugin_workspace(Some(Path::new(path)), roaming, conversation, workspace);
        }
        // Legacy plug-ins only identify their real directory in an exported
        // file receipt. Recover it from the original kernel without rerunning a write.
        if context["objects"].as_array().is_some_and(|objects| !objects.is_empty()) {
            let exported = use_plugin(instance, binding.major, conversation, workspace, "export", &json!({"draft": true})).await?;
            return legacy_export_workspace(&exported, &context["objects"], roaming, conversation, workspace);
        }
        Err("当前 Rhino 实例的这份工作件尚无已保存的几何对象。".into())
    }

    fn registry_string(root: HKEY, subkey: &str, value_name: &str) -> Option<OsString> {
        let subkey: Vec<u16> = subkey.encode_utf16().chain([0]).collect();
        let name: Vec<u16> = value_name.encode_utf16().chain([0]).collect();
        let mut value = [0u16; 4096];
        let mut bytes = (value.len() * 2) as u32;
        // McNeel registers a 64-bit local installation, even when queried by a 32-bit client.
        let status = unsafe { RegGetValueW(root, subkey.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            std::ptr::null_mut(), value.as_mut_ptr().cast(), &mut bytes) };
        if status != 0 || bytes < 2 { return None; }
        Some(OsString::from_wide(&value[..(bytes as usize / 2) - 1]))
    }

    fn registry_path(root: HKEY, subkey: &str, value_name: &str) -> Option<PathBuf> {
        let path = PathBuf::from(registry_string(root, subkey, value_name)?);
        path.is_absolute().then_some(path)
    }

    pub(crate) fn installed_system(major: u8) -> Option<PathBuf> {
        let key = format!(r"SOFTWARE\McNeel\Rhinoceros\{major}.0\Install");
        registry_path(HKEY_LOCAL_MACHINE, &key, "Path")
            .filter(|path| path.join("RhinoCommon.dll").is_file() && path.join("RhinoCore.dll").is_file())
    }

    fn requires_rhino9_plugin(major: u8) -> bool {
        major == 9 && registry_string(HKEY_LOCAL_MACHINE, r"SOFTWARE\McNeel\Rhinoceros\9.0\Install", "Version")
            .and_then(|v| v.into_string().ok()).is_some_and(|v| super::standalone_recovery::needs_plugin(&v))
    }

    pub(super) fn worker_path(app: &tauri::AppHandle, major: u8) -> Result<PathBuf, String> {
        let relative = format!("rhino-headless/{major}/{WORKER}");
        let installed = app.path().resolve(&relative, BaseDirectory::Resource).map_err(|err| err.to_string())?;
        if installed.is_file() { return Ok(installed); }
        #[cfg(debug_assertions)]
        {
            let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join(relative);
            if dev.is_file() { return Ok(dev); }
        }
        Err(format!("安装包缺少 Rhino {major} 后台建模组件，请重新安装桌面客户端。"))
    }

    fn execute(worker: &Path, system: &Path, folder: &Path, request: &[u8]) -> Result<Value, String> {
        execute_with_timeout(worker, system, folder, request, Duration::from_secs(75))
    }

    pub(super) fn execute_with_timeout(worker: &Path, system: &Path, folder: &Path, request: &[u8], budget: Duration) -> Result<Value, String> {
        let mut child = Command::new(worker)
            .arg(system).arg(folder)
            .current_dir(system)
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().map_err(|_| "无法启动 Rhino 后台进程，请确认 Rhino 和对应的 .NET 桌面运行时已安装。".to_owned())?;
        let mut pipe = child.stdin.take().expect("piped input");
        let output = child.stdout.take().expect("piped output");
        let reader = thread::spawn(move || {
            let mut stream = BufReader::new(output).take(RESPONSE_LIMIT as u64 + 1);
            let mut data = Vec::new();
            stream.read_to_end(&mut data).map(|_| data)
        });
        let payload = request.to_vec();
        let writer = thread::spawn(move || {
            pipe.write_all(&payload).and_then(|_| pipe.write_all(b"\n"))
        });
        let timeout = Instant::now() + budget;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if Instant::now() < timeout => thread::sleep(Duration::from_millis(30)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err("Rhino 后台工具未在规定时间内完成。请检查 Rhino 授权，已保存的建模步骤可继续使用。".to_owned());
                }
            }
        };
        let _ = writer.join();
        let data = reader.join().ok().and_then(Result::ok).unwrap_or_default();
        status?;
        if data.len() > RESPONSE_LIMIT { return Err("Rhino 后台响应过大。".into()); }
        for line in BufReader::new(data.as_slice()).lines().map_while(Result::ok) {
            let Some(reply) = line.strip_prefix("IDRAW_MCP ") else { continue };
            let reply: Value = serde_json::from_str(reply).map_err(|_| "Rhino 后台没有返回有效结果".to_owned())?;
            if let Some(error) = reply["error"]["message"].as_str() { return Err(error.chars().take(500).collect()); }
            return reply.get("result").cloned().ok_or_else(|| "Rhino 后台没有返回结果".into());
        }
        Err("Rhino 后台进程未能初始化。请确认本机 Rhino 可正常授权，并已安装对应的 .NET 桌面运行时。".into())
    }

    pub(super) async fn use_plugin(instance: &str, major: u8, conversation: &str, workspace: &str, tool: &str, args: &Value) -> Result<Value, String> {
        let reply = crate::rhino_beta::rhino_beta_request(instance.to_owned(), "/mcp".to_owned(), json!({
            "jsonrpc": "2.0", "id": 1, "method": "drawer/backgroundModel",
            "params": {"conversationId": conversation, "workspaceId": workspace, "rhinoMajor": major, "tool": tool, "arguments": args}
        })).await?;
        if let Some(error) = reply["error"]["message"].as_str() {
            return Err(error.chars().take(500).collect());
        }
        reply.get("result").cloned().ok_or_else(|| "Rhino 插件未返回后台建模结果。".to_owned())
    }

    async fn use_standalone(app: &tauri::AppHandle, major: u8, system: PathBuf, folder: &Path, request: Vec<u8>) -> Result<Value, String> {
        if requires_rhino9_plugin(major) {
            return Err("RHINO_LEGACY_KERNEL_UNAVAILABLE: 原 Rhino 9 独立内核无法可靠取得几何授权。旧工作件已保留，不会自动迁移到插件或另一内核。".into());
        }
        let worker = worker_path(app, major)?;
        let folder = folder.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || execute(&worker, &system, &folder, &request))
            .await.map_err(|_| "Rhino 后台任务异常退出".to_owned())?
    }

    pub(super) async fn call(app: tauri::AppHandle, conversation: String, workspace: String, tool: String, args: Value, requested_major: Option<u8>) -> Result<Value, String> {
        let valid_id = |value: &str| !value.is_empty() && value.len() <= 128 && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'-'|b'_'));
        if !valid_id(&conversation) || !valid_id(&workspace)
            || !matches!(tool.as_str(), "context" | "inspect" | "build" | "preview" | "export" | "revision")
            || requested_major.is_some_and(|major| !matches!(major, 8 | 9) || tool != "context")
            || !args.is_object() {
            return Err("Rhino 后台请求无效".into());
        }
        let _kernel = KERNEL.lock().await;
        let default_root = crate::result_storage::default_chat_root(&app)?;
        let relative = Path::new(&conversation).join("rhino").join(&workspace);
        let folder = default_root.join(&relative);
        // Never create a legacy folder, select another connected process, or
        // rewrite its binding while a new official-MCP draft is being admitted.
        let binding_path = folder.join("kernel-binding.json");
        let bound: Option<KernelBinding> = match fs::read(&binding_path) {
            Ok(bytes) => Some(serde_json::from_slice(&bytes).map_err(|_| "后台 Rhino 会话绑定损坏，原工作件已保留。".to_owned())?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => match fs::read_to_string(folder.join("kernel-version")) {
                Ok(text) => Some(KernelBinding { major: text.trim().parse::<u8>().map_err(|_| "旧 Rhino 工作件版本记录损坏。")?, instance: None, native_workspace: None }),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error.to_string()),
            },
            Err(error) => return Err(error.to_string()),
        };
        super::legacy::authorize(&tool, bound.as_ref().map(|b| b.major), requested_major)?;
        let bound = bound.ok_or(super::legacy::OFFICIAL_DRAFT_REQUIRED)?;
        let request = serde_json::to_vec(&json!({"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":tool,"arguments":args}})).map_err(|e|e.to_string())?;
        if request.len() > 64 * 1024 { return Err("Rhino 后台工具参数过大".into()); }
        let native_folder = if let Some(instance) = bound.instance.as_deref().filter(|_| matches!(tool.as_str(), "preview" | "revision" | "export")) {
            let roaming = app.path().data_dir().map_err(|_| "无法确定原 Rhino 插件工作目录。")?;
            locate_plugin_workspace(instance, &bound, &roaming, &conversation, &workspace).await?
        } else { folder.clone() };
        let run_bound = |name, input: Value, payload| {
            let (app, folder, conversation, workspace, bound) = (&app, &folder, &conversation, &workspace, &bound);
            async move {
                if let Some(instance) = &bound.instance {
                    return use_plugin(instance, bound.major, conversation, workspace, name, &input).await;
                }
                let system = installed_system(bound.major).ok_or("原模型使用的 Rhino 版本已卸载，旧工作件已保留。")?;
                use_standalone(app, bound.major, system, folder, payload).await
            }
        };
        if tool == "context" {
            let mut context = run_bound("context", args, request).await?;
            let record = context.as_object_mut().ok_or("原 Rhino 内核未返回有效上下文。")?;
            record.remove("nativeWorkspaceDirectory");
            record.insert("kernelHost".into(), json!(if bound.instance.is_some() { "rhino-plugin" } else { "standalone" }));
            record.insert("legacyReadOnly".into(), json!(true));
            record.insert("legacyReadOnlyReason".into(), json!(super::legacy::LEGACY_READ_ONLY));
            return Ok(context);
        }
        if matches!(tool.as_str(), "preview" | "revision" | "export") {
            let checkpoint = super::revision::Checkpoint::bound(&native_folder, bound.instance.is_some(), bound.major);
            if tool == "revision" { return Ok(json!({ "headlessRevision": checkpoint.revision().await? })); }
            let draft_export = tool == "export" && args["draft"] == true;
            let operation = run_bound(&tool, args, request);
            let result = if tool == "preview" || draft_export { checkpoint.with_stable_revision(operation).await? } else { operation.await? };
            if tool != "export" { return Ok(result); }
            if result["readback"]["verified"] != true { return Err("Rhino 文件未通过 3DM 重读校验。".into()); }
            let selected = crate::result_storage::chat_root(&app)?;
            let destination = selected.join(&relative);
            if destination == native_folder { return Ok(result); }
            return tauri::async_runtime::spawn_blocking(move || super::export_storage::publish(result, &native_folder, &destination))
                .await.map_err(|_| "转存 Rhino 成果的任务异常退出。".to_owned())?;
        }
        run_bound(&tool, args, request).await
    }
}
