//! Fixed-purpose local MCP host. Its workspace is selected by the desktop, not by model arguments.
use serde_json::Value;

#[cfg(windows)]
#[path = "rhino_headless_archive.rs"]
mod archive;
#[cfg(windows)]
pub(crate) use archive::{prefer_rhino9, render_archive};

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
    use serde::{Deserialize, Serialize};
    use serde_json::json;
    use std::{ffi::OsString, fs, io::{BufRead, BufReader, Read, Write}, os::windows::{ffi::OsStringExt, process::CommandExt}, path::{Path, PathBuf}, process::{Command, Stdio}, thread, time::{Duration, Instant}};
    use tauri::{path::BaseDirectory, Manager};
    use tokio::sync::Mutex;
    use winapi::um::winreg::{RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY};
    use winapi::shared::minwindef::HKEY;

    const WORKER: &str = "InspirationDrawer.Rhino.Headless.exe";
    const DRAWER_PLUGIN_ID: &str = "b55c8d32-2c2f-4da2-84ca-b7c88c1a8de5";
    const RESPONSE_LIMIT: usize = 4 * 1024 * 1024;
    static KERNEL: Mutex<()> = Mutex::const_new(());
    static LAUNCHED_RHINO9: Mutex<Option<u64>> = Mutex::const_new(None);

    #[derive(Serialize, Deserialize)]
    struct KernelBinding {
        major: u8,
        instance: Option<String>,
        #[serde(default)]
        guarded_remove: bool,
        #[serde(default)]
        native_workspace: Option<PathBuf>,
    }

    fn save_binding(path: &Path, binding: &KernelBinding) -> Result<(), String> {
        let bytes = serde_json::to_vec(binding).map_err(|e| e.to_string())?;
        let pending = path.with_extension("tmp");
        fs::write(&pending, bytes).and_then(|_| fs::rename(&pending, path))
            .map_err(|_| "无法保存 Rhino 后台会话".to_owned())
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

    pub(super) fn installed_system(major: u8) -> Option<PathBuf> {
        let key = format!(r"SOFTWARE\McNeel\Rhinoceros\{major}.0\Install");
        registry_path(HKEY_LOCAL_MACHINE, &key, "Path")
            .filter(|path| path.join("RhinoCommon.dll").is_file() && path.join("RhinoCore.dll").is_file())
    }

    fn requires_rhino9_plugin(major: u8) -> bool {
        major == 9 && registry_string(HKEY_LOCAL_MACHINE, r"SOFTWARE\McNeel\Rhinoceros\9.0\Install", "Version")
            .and_then(|v| v.into_string().ok()).is_some_and(|v| super::standalone_recovery::needs_plugin(&v))
    }

    fn rhino9_requires_plugin_confirmation() -> bool {
        let name = "LoadProtection";
        let wide_name: Vec<u16> = name.encode_utf16().chain([0]).collect();
        for branch in ["Global Options", "Global Settings"] {
            let subkey = format!(r"SOFTWARE\McNeel\Rhinoceros\9.0\{branch}\Plug-ins\{DRAWER_PLUGIN_ID}");
            if let Some(value) = registry_string(HKEY_CURRENT_USER, &subkey, name)
                .and_then(|value| value.to_str()?.trim().parse::<u32>().ok()) {
                return value == 2;
            }
            let wide_subkey: Vec<u16> = subkey.encode_utf16().chain([0]).collect();
            let mut value = 0u32;
            let mut size = std::mem::size_of::<u32>() as u32;
            let status = unsafe {
                RegGetValueW(HKEY_CURRENT_USER, wide_subkey.as_ptr(), wide_name.as_ptr(),
                    RRF_RT_REG_DWORD | RRF_SUBKEY_WOW6464KEY, std::ptr::null_mut(),
                    (&mut value as *mut u32).cast(), &mut size)
            };
            if status == 0 { return value == 2; }
        }
        false
    }

    fn launch_rhino9(system: PathBuf) -> Result<u64, String> {
        let registration = format!(r"SOFTWARE\McNeel\Rhinoceros\9.0\Plug-Ins\{DRAWER_PLUGIN_ID}\PlugIn");
        if !registry_path(HKEY_CURRENT_USER, &registration, "FileName").is_some_and(|path| path.is_file()) {
            return Err("请先在设置中安装或更新 Rhino 9 插件。".into());
        }
        if rhino9_requires_plugin_confirmation() {
            return Err("Rhino 9 的灵感抽屉插件需要加载确认。请在灵感抽屉设置中点「一键安装 / 更新插件」后重试。".into());
        }
        let exe = system.join("Rhino.exe");
        if !exe.is_file() { return Err("找不到 Rhino 9 启动程序。".into()); }
        let powershell = PathBuf::from(std::env::var_os("SystemRoot").ok_or("找不到 Windows 系统目录。")?)
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let output = Command::new(powershell)
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference = 'Stop'; (Start-Process -FilePath $env:DRAWER_RHINO_APP_EXE -WorkingDirectory $env:DRAWER_RHINO_APP_DIR -ArgumentList '/nosplash','/notemplate' -WindowStyle Hidden -PassThru).Id"])
            .env("DRAWER_RHINO_BACKGROUND_PARENT", std::process::id().to_string())
            .env("DRAWER_RHINO_APP_EXE", exe)
            .env("DRAWER_RHINO_APP_DIR", system)
            .creation_flags(0x08000000)
            .output().map_err(|_| "无法启动 Rhino 9 隐藏进程。".to_owned())?;
        if !output.status.success() { return Err("启动 Rhino 9 隐藏进程失败。".into()); }
        String::from_utf8_lossy(&output.stdout).trim().parse::<u64>()
            .ok().filter(|pid| *pid > 0).ok_or_else(|| "启动器未返回 Rhino 9 进程 ID。".to_owned())
    }

    async fn wait_for_hidden_rhino9(system: PathBuf) -> Result<String, String> {
        let mut launched = LAUNCHED_RHINO9.lock().await;
        let pid = match launched.filter(|pid| crate::rhino_beta::live_rhino_process(*pid)) {
            Some(pid) => pid,
            None => {
                let pid = tauri::async_runtime::spawn_blocking(move || launch_rhino9(system))
                    .await.map_err(|_| "Rhino 9 启动任务异常退出。".to_owned())??;
                *launched = Some(pid);
                pid
            }
        };
        let deadline = Instant::now() + Duration::from_secs(35);
        while Instant::now() < deadline {
            if let Some(instance) = crate::rhino_beta::rhino_background_connections()?.into_iter()
                .find(|connection| connection["processId"].as_u64() == Some(pid)
                    && connection["backgroundRhinoMajor"].as_u64() == Some(9)
                    && connection["backgroundOnly"].as_bool() == Some(true))
                .and_then(|connection| connection["instanceId"].as_str().map(str::to_owned)) {
                return Ok(instance);
            }
            if !crate::rhino_beta::live_rhino_process(pid) {
                return Err("Rhino 9 在后台连接就绪前退出，请检查本机授权。".into());
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        Err("Rhino 9 隐藏进程未在启动时限内连接。请确认 Rhino 已授权，且已更新灵感抽屉插件。".into())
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
            return Err("本机 Rhino 9 构建的独立后台进程无法可靠取得几何授权，需要使用 Rhino 9 后台插件。".into());
        }
        let worker = worker_path(app, major)?;
        let folder = folder.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || execute(&worker, &system, &folder, &request))
            .await.map_err(|_| "Rhino 后台任务异常退出".to_owned())?
    }

    async fn recover_standalone(app: &tauri::AppHandle, folder: &Path, conversation: &str, workspace: &str)
        -> Result<(KernelBinding, Value, Vec<fs::File>), String> {
        let instance = crate::rhino_beta::rhino_background_connections()?.into_iter()
            .filter(|c| c["backgroundRhinoMajor"] == 9)
            .max_by_key(|c| c["backgroundOnly"] == true)
            .and_then(|c| c["instanceId"].as_str().map(str::to_owned));
        let host = match instance {
            Some(host) => host,
            None => wait_for_hidden_rhino9(installed_system(9).ok_or("未找到原工作稿使用的 Rhino 9。")?).await?,
        };
        let probe = use_plugin(&host, 9, conversation, workspace, "context", &json!({})).await?;
        let reported = probe["nativeWorkspaceDirectory"].as_str()
            .ok_or("恢复原独立工作稿需要插件确认其工作目录。请更新 Rhino 9 插件后重试。")?;
        let roaming = app.path().data_dir().map_err(|e| e.to_string())?;
        let native = super::revision::plugin_workspace(Some(Path::new(reported)), &roaming, conversation, workspace)?;
        let (from, to) = (folder.to_owned(), native.clone());
        let pins = tauri::async_runtime::spawn_blocking(move || super::standalone_recovery::pin_workpiece(&from, &to))
            .await.map_err(|_| "恢复 Rhino 工作稿的任务异常退出。")??;
        let mut context = use_plugin(&host, 9, conversation, workspace, "context", &json!({})).await?;
        if context["nativeWorkspaceDirectory"] != reported || !context["objects"].is_array() {
            return Err("Rhino 插件未能重新打开已核对的工作件。".into());
        }
        let guarded_remove = context["capabilities"]["guardedRemove"] == true;
        let record = context.as_object_mut().ok_or("Rhino 插件未返回有效上下文。")?;
        record.remove("nativeWorkspaceDirectory");
        record.insert("kernelHost".into(), json!("rhino-plugin"));
        Ok((KernelBinding { major: 9, instance: Some(host), guarded_remove, native_workspace: Some(native) }, context, pins))
    }

    fn legacy_remove_guard(args: &Value, inventory: &Value) -> Result<(), String> {
        let invalid = "RHINO_HEADLESS_GEOMETRY_REJECTED: 请使用当前工作区检查回执中的对象 ID。";
        let ids = args["ids"].as_array().ok_or(invalid)?;
        let objects = inventory["objects"].as_array().ok_or("无法读取当前 Rhino 工作区对象清单，删除未执行。")?;
        let live: Vec<&str> = objects.iter().map(|obj| obj["id"].as_str().ok_or(invalid)).collect::<Result<_,_>>()?;
        // Accept IDs as returned by inspect. Guid.Parse also accepts compact and
        // braced forms which could bypass an unchecked string comparison.
        let mut targets = std::collections::HashSet::new();
        for id in ids {
            let id = id.as_str().ok_or(invalid)?;
            let current = live.iter().find(|value| value.eq_ignore_ascii_case(id)).ok_or(invalid)?;
            if !targets.insert(*current) { return Err(invalid.into()); }
        }
        if ids.is_empty() || ids.len() > 16 { return Err(invalid.into()); }
        if targets.len() == live.len() {
            return Err("RHINO_HEADLESS_GEOMETRY_REJECTED: WOULD_EMPTY_WORKSPACE: 本轮需要交付非空模型。删除未执行；如需替换，请先创建新部件，再移除旧件。".into());
        }
        Ok(())
    }

    #[cfg(test)]
    mod delivery_tests {
        use super::*;

        #[test]
        fn legacy_guard_checks_the_bound_inventory_before_deletion() {
            let inventory = json!({"objects":[{"id":"aa"},{"id":"bb"}]});
            assert!(legacy_remove_guard(&json!({"ids":["AA"]}), &inventory).is_ok());
            assert!(legacy_remove_guard(&json!({"ids":["BB","AA"]}), &inventory).unwrap_err().contains("WOULD_EMPTY_WORKSPACE"));
            for invalid in [json!([]), json!(["aa","AA"]), json!(["foreign"]), json!(["{aa}"])] {
                assert!(legacy_remove_guard(&json!({"ids":invalid}), &inventory).is_err());
            }
            assert!(legacy_remove_guard(&json!({"ids":["aa"]}), &json!({})).is_err());
            assert!(!serde_json::from_value::<KernelBinding>(json!({"major":9,"instance":"plugin"})).unwrap().guarded_remove);
        }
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
        if tool != "revision" {
            fs::create_dir_all(&folder).map_err(|_| "无法创建 Rhino 模型保存目录".to_owned())?;
        }
        let request = serde_json::to_vec(&json!({"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":tool,"arguments":args}})).map_err(|e|e.to_string())?;
        if request.len() > 64 * 1024 { return Err("Rhino 后台工具参数过大".into()); }
        let binding_path = folder.join("kernel-binding.json");
        let mut existing: Option<KernelBinding> = match fs::read(&binding_path) {
            Ok(bytes) => Some(serde_json::from_slice(&bytes).map_err(|_| "后台 Rhino 会话绑定损坏。".to_owned())?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::read_to_string(folder.join("kernel-version")).ok()
                .and_then(|text| text.parse::<u8>().ok())
                .map(|major| KernelBinding { major, instance: None, guarded_remove: false, native_workspace: None }),
            Err(error) => return Err(error.to_string()),
        };
        // Reconnect before the requested operation. A build or export is never replayed.
        if tool != "revision" && requested_major.is_none_or(|m| m == 9)
            && existing.as_ref().is_some_and(|b| b.instance.is_none() && requires_rhino9_plugin(b.major)) {
            let (binding, context, _pins) = recover_standalone(&app, &folder, &conversation, &workspace).await
                .map_err(|e| format!("恢复 Rhino 9 后台工作件失败。{e} 原工作目录：{}", folder.display()))?;
            save_binding(&binding_path, &binding)?;
            if tool == "context" { return Ok(context); }
            existing = Some(binding);
        }
        if tool != "context" {
            let mut bound = existing.ok_or("请先连接 Rhino 后台任务")?;
            let native_folder = if let Some(instance) = bound.instance.as_deref().filter(|_| matches!(tool.as_str(), "preview" | "revision" | "export")) {
                let roaming = app.path().data_dir().map_err(|_| "无法确定 Rhino 插件工作目录。")?;
                let native = locate_plugin_workspace(instance, &bound, &roaming, &conversation, &workspace).await?;
                if bound.native_workspace.as_ref() != Some(&native) {
                    bound.native_workspace = Some(native.clone());
                    save_binding(&binding_path, &bound)?;
                }
                native
            } else { folder.clone() };
            let run_bound = |name, input: Value, payload| {
                let (app, folder, conversation, workspace, bound) = (&app, &folder, &conversation, &workspace, &bound);
                async move {
                    if let Some(instance) = &bound.instance {
                        return use_plugin(instance, bound.major, conversation, workspace, name, &input).await;
                    }
                    let system = installed_system(bound.major).ok_or("原模型使用的 Rhino 版本已卸载。")?;
                    use_standalone(app, bound.major, system, folder, payload).await
                }
            };
            let draft_export = tool == "export" && args["draft"] == true;
            if matches!(tool.as_str(), "preview" | "revision" | "export") {
                let checkpoint = super::revision::Checkpoint::bound(&native_folder, bound.instance.is_some(), bound.major);
                if tool == "revision" {
                    return Ok(json!({ "headlessRevision": checkpoint.revision().await? }));
                }
                let operation = run_bound(&tool, args, request);
                let result = if tool == "preview" || draft_export {
                    checkpoint.with_stable_revision(operation).await?
                } else { operation.await? };
                if tool != "export" { return Ok(result); }
                if result["readback"]["verified"] != true {
                    return Err("Rhino 文件未通过 3DM 重读校验。".into());
                }
                let selected = crate::result_storage::chat_root(&app)?;
                let destination = selected.join(&relative);
                if destination == native_folder { return Ok(result); }
                return tauri::async_runtime::spawn_blocking(move ||
                    super::export_storage::publish(result, &native_folder, &destination)
                ).await.map_err(|_| "转存 Rhino 成果的任务异常退出。".to_owned())?;
            }
            // Older installed plug-ins and workers lack the atomic native guard.
            // Keep both calls under KERNEL and on the same bound workspace.
            if !bound.guarded_remove && tool == "build" && args["operation"] == "remove" && args["requireRemainingPart"] == true {
                let inspect = br#"{"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"inspect","arguments":{}}}"#.to_vec();
                let inventory = run_bound("inspect", json!({}), inspect).await?;
                legacy_remove_guard(&args, &inventory)?;
            }
            return run_bound(&tool, args, request).await;
        }
        let previous_major = existing.as_ref().map(|bound| bound.major);
        if let (Some(requested), Some(bound)) = (requested_major, previous_major) {
            let previous_folder = existing.as_ref().and_then(|b| b.native_workspace.as_deref()).unwrap_or(&folder);
            if requested != bound && previous_folder.join("working.3dm").exists() {
                return Err(format!("此对话的已保存模型绑定了 Rhino {bound}。请新建对话使用 Rhino {requested} 后台建模。"));
            }
        }
        // An explicit version restricts the probe; automatic mode prefers Rhino 9.
        let selected = requested_major.or(previous_major);
        let connections = crate::rhino_beta::rhino_background_connections()?;
        let mut failures = Vec::new();
        for major in [9u8, 8].into_iter().filter(|major| selected.is_none_or(|version| *major == version)) {
            // Reuse an already authorized Rhino process when available. The plugin
            // opens a separate workspace 3DM; it never uses the active Rhino document.
            let plugins: Vec<_> = connections.iter()
                .filter(|conn| conn["backgroundRhinoMajor"].as_u64() == Some(u64::from(major)))
                .filter_map(|conn| conn["instanceId"].as_str()).collect();
            let mut instance = existing.as_ref().and_then(|bound| bound.instance.as_deref())
                .filter(|instance| plugins.contains(instance)).or_else(|| plugins.first().copied()).map(str::to_owned);
            let result = match &instance {
                Some(instance) => use_plugin(instance, major, &conversation, &workspace, &tool, &args).await,
                None => match installed_system(major) {
                    Some(system) => match use_standalone(&app, major, system.clone(), &folder, request.clone()).await {
                        Err(standalone_error) if major == 9 => {
                            match wait_for_hidden_rhino9(system).await {
                                Ok(host) => {
                                    let result = use_plugin(&host, major, &conversation, &workspace, &tool, &args).await;
                                    instance = Some(host);
                                    result
                                }
                                Err(startup_error) => Err(format!("{standalone_error}\n{startup_error}")),
                            }
                        }
                        result => result,
                    },
                    None => continue,
                },
            };
            match result {
                Ok(mut context) => {
                    let native_workspace = if instance.is_some() {
                        let roaming = app.path().data_dir().map_err(|e| e.to_string())?;
                        let reported = context.as_object_mut().and_then(|o| o.remove("nativeWorkspaceDirectory"));
                        reported.as_ref().and_then(Value::as_str).map(|path|
                            super::revision::plugin_workspace(Some(Path::new(path)), &roaming, &conversation, &workspace)).transpose()?
                    } else { None };
                    let same_instance = existing.as_ref().is_some_and(|b| b.instance == instance);
                    let native_workspace = native_workspace.or_else(|| existing.as_ref().filter(|_| same_instance).and_then(|b| b.native_workspace.clone()));
                    if let Some(previous) = existing.as_ref().and_then(|b| b.native_workspace.as_deref()) {
                        if native_workspace.as_deref().unwrap_or(&folder) != previous && previous.join("working.3dm").is_file() {
                            return Err("已有 Rhino 工作模型绑定到另一个工作目录。请连接原建模实例以继续。".into());
                        }
                    }
                    if let Some(record) = context.as_object_mut() {
                        record.insert("kernelHost".into(), json!(if instance.is_some() { "rhino-plugin" } else { "standalone" }));
                    }
                    let guarded_remove = context["capabilities"]["guardedRemove"] == true;
                    save_binding(&binding_path, &KernelBinding { major, instance, guarded_remove, native_workspace })?;
                    return Ok(context);
                }
                Err(error) => failures.push(if error.starts_with(&format!("Rhino {major}")) { error } else { format!("Rhino {major}：{error}") }),
            }
        }
        if failures.is_empty() {
            return Err(match selected {
                Some(major) => format!("未检测到 Rhino {major}。请确认此版本已安装。"),
                None => "后台建模需要此电脑安装并授权 Rhino 8 或 Rhino 9。安装后可直接在画布 Chat 建模。".to_owned(),
            });
        }
        Err(format!("{}\n如果独立后台进程未能使用授权，请启动对应版本的 Rhino，更新并加载灵感抽屉插件，然后重试。", failures.join("\n")))
    }
}
