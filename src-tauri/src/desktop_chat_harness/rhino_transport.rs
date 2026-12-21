//! Private Native handoff to persistent official Rhino MCP routers. These
//! hosts have their own account lanes: rotating an office worker must not
//! close a router and consequently destroy its owned Rhino draft processes.
use super::*;

pub(crate) async fn trusted_rhino_feature_request(
    app: &AppHandle,
    state: &AgentRuntimeState,
    account: &str,
    mut request: Value,
    budget: Duration,
) -> Result<Value, String> {
    if request["operation"] != "rhino_native_mcp" || !request.is_object()
        || request.to_string().len() > 256_000
        || account.len() != 64 || !account.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("无效的原生 Rhino 会话请求".into());
    }
    if !crate::commands::license::cached_cloud_account_key_matches(account) {
        return Err("钱包账户已切换，Rhino 操作尚未发送".into());
    }
    let conversation = request["conversationId"].as_str().ok_or("缺少 Rhino 会话")?;
    let cancelled = dsh_turn::session_cancellation(app, conversation)?;
    if cancelled.as_ref().is_some_and(|cancel| *cancel.borrow()) {
        return Err("当前任务已停止，Rhino 操作尚未发送".into());
    }
    let runtime = runtime_path(app).ok_or("官方 Rhino MCP 运行组件不可用")?;
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let id = format!("rhino-{}", SEQUENCE.fetch_add(1, Ordering::Relaxed));
    request["id"] = json!(&id);
    let (sender, reply) = oneshot::channel();
    let identity_probe = matches!(request["action"].as_str(), Some("identity" | "playback" | "motionContext"));
    let (requests, input) = {
        let mut hosts = state.harness_rhino_features.lock().await;
        let needs_start = match hosts.get_mut(account) {
            Some(host) => host.process.try_wait().map_err(|error| error.to_string())?.is_some(),
            None => true,
        };
        if needs_start {
            // A review may inspect only an existing router session. Starting a
            // fresh worker cannot recover its in-memory document binding.
            if identity_probe {
                return Err("原 Rhino 会话不在线".into());
            }
            if !hosts.contains_key(account) && hosts.len() >= 8 {
                return Err("保留的 Rhino 账户运行组件已达上限，请保存工作件并关闭旧会话后重启应用；本次操作未发送".into());
            }
            // Separate from both extensible capabilities and rotating local-file
            // workers. No API credentials, provider profile or custom RHP.
            let scratch = if cfg!(windows) {
                let local = app.path().app_local_data_dir().map_err(|error| error.to_string())?;
                Some(private_scratch::PrivateScratch::create(&local, &format!("rhino:{account}"), None)?)
            } else { None };
            let directory = crate::get_user_data_dir(app).join("harness").join("rhino-mcp").join(account);
            hosts.insert(account.to_owned(), CapabilityHost::start_with_scratch(&runtime, directory, true, scratch)?);
        }
        let host = hosts.get(account).ok_or("Rhino MCP 运行组件未启动")?;
        if host.requests.lock().map_err(|_| "无法核对 Rhino 请求")?.len() >= 64 {
            return Err("Rhino 请求繁忙，本次操作尚未发送".into());
        }
        host.register_request(&id, &request, sender)?;
        (host.requests.clone(), host.input.clone())
    };
    let cancel = json!({"id":format!("cancel-{id}"),"operation":"rhino_native_mcp_cancel","targetId":&id});
    if let Err(error) = capability_transport::write_frame_with_cancel(
        input.clone(), request, Duration::from_secs(5), Some(cancel.clone()),
    ).await {
        if let Ok(mut entries) = requests.lock() { entries.remove(&id); }
        return Err(error);
    }
    let drain = Duration::from_secs(if identity_probe { 1 } else { 10 });
    let response = capability_transport::wait_reply(reply, cancelled, budget, drain, || async {
        let _ = capability_transport::write_frame(input, cancel, Duration::from_secs(2)).await;
    }).await;
    if let Ok(mut entries) = requests.lock() { entries.remove(&id); }
    let response = response?;
    if !crate::commands::license::cached_cloud_account_key_matches(account) {
        return Err(native_execution_unknown("钱包账户已切换，原 Rhino 操作的回执停止转发"));
    }
    if let Some(error) = response["error"].as_str() { return Err(native_execution_unknown(error)); }
    response.get("result").cloned().ok_or_else(|| native_execution_unknown("Rhino MCP 缺少终态回执"))
}
