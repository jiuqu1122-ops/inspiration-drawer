//! Close the previous command scope before committing a permission or workspace change.
use super::*;
use tokio::sync::RwLock;

// Keep a generation only while requests can still refer to it. Separate
// conversations make progress independently even when a process is draining.
pub(super) fn gate(state: &AgentRuntimeState, id: &str) -> Result<Arc<RwLock<u64>>, String> {
    let mut scopes = state.harness_command_scopes.lock().map_err(|_| "无法读取命令状态")?;
    scopes.retain(|_, gate| gate.strong_count() > 0);
    if let Some(gate) = scopes.get(id).and_then(std::sync::Weak::upgrade) {
        return Ok(gate);
    }
    let gate = Arc::new(RwLock::new(0));
    scopes.insert(id.to_owned(), Arc::downgrade(&gate));
    Ok(gate)
}

#[tauri::command]
pub async fn desktop_harness_permission(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    permission: Option<HarnessPermission>,
) -> Result<HarnessPermission, String> {
    validate_session(&window, &conversation_id)?;
    let Some(next) = permission else {
        return super::desktop_harness_permission(window, app, state, conversation_id, None);
    };
    let gate = gate(&state, &conversation_id)?;
    let mut generation = gate.write().await;
    let previous = super::desktop_harness_permission(
        window.clone(), app.clone(), state.clone(), conversation_id.clone(), None,
    )?;
    if next == previous {
        return Ok(previous);
    }
    revoke(&state, &conversation_id, &mut generation).await?;
    super::desktop_harness_permission(window, app, state, conversation_id, Some(next))
}

fn check_revoke_ack(ack: &Value) -> Result<(), String> {
    if ack["result"]["revoked"] == true && ack.get("error").is_none() {
        return Ok(());
    }
    if ack["error"] == "未注册的本地 Harness 操作" {
        return Err("本地运行组件版本不匹配，工作区和权限未更改。请退出应用后安装完整的最新版本。".into());
    }
    Err("无法确认旧命令已停止，工作区和权限未更改。请检查后台任务后重试。".into())
}

pub(super) async fn revoke(
    state: &AgentRuntimeState,
    conversation: &str,
    generation: &mut u64,
) -> Result<(), String> {
    *generation = generation.wrapping_add(1);
    let Some(account) = crate::commands::license::cached_cloud_account_key() else {
        return Ok(());
    };
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let id = format!("revoke-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let (sender, reply) = oneshot::channel();
    let (requests, input) = {
        let mut current = state.harness_local_features.lock().await;
        let Some(host) = current.as_mut() else { return Ok(()) };
        if host.scratch.as_ref().is_none_or(|scratch| scratch.scope() != account)
            || host.process.try_wait().map_err(|e| e.to_string())?.is_some()
        {
            return Ok(());
        }
        host.register_request(&id, &Value::Null, sender)?;
        (host.requests.clone(), host.input.clone())
    };
    let frame = json!({"id":id, "operation":"revoke_authoring_jobs",
        "accountId":account, "conversationId":conversation});
    let result = async {
        capability_transport::write_frame(input, frame, Duration::from_secs(5)).await?;
        let ack = timeout(Duration::from_secs(12), reply).await
            .map_err(|_| "等待旧命令停止超时，未切换工作区或权限")?
            .map_err(|_| "无法确认旧命令已停止，未切换工作区或权限")?;
        check_revoke_ack(&ack)?;
        if !crate::commands::license::cached_cloud_account_key_matches(&account) {
            return Err("钱包账户已切换，未更改工作区或权限".to_owned());
        }
        Ok(())
    }.await;
    if let Ok(mut entries) = requests.lock() { entries.remove(&id); }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_clean_revocation_allows_switching() {
        assert!(check_revoke_ack(&json!({"result":{"revoked":true}})).is_ok());
        let incompatible = json!({"error":"未注册的本地 Harness 操作"});
        assert!(check_revoke_ack(&incompatible).unwrap_err().contains("版本不匹配"));
        for ack in [
            json!({}), json!({"result":{"revoked":false}}), json!({"result":{"revoked":"true"}}),
            json!({"result":{"revoked":true},"error":"private details"}),
        ] {
            let error = check_revoke_ack(&ack).unwrap_err();
            assert!(error.contains("未更改"));
            assert!(!error.contains("private details"));
        }
    }

    #[test]
    fn commands_admit_before_revocation_and_reject_stale_replies() {
        tauri::async_runtime::block_on(async {
            let state = AgentRuntimeState::default();
            let first = gate(&state, "first").unwrap();
            let control = gate(&state, "first").unwrap();
            let other = gate(&state, "other").unwrap();
            let admission = first.read().await;
            assert!(control.try_write().is_err());
            let previous = *admission;
            drop(admission);
            let mut changing = control.write().await;
            assert!(first.try_read().is_err());
            assert!(other.try_read().is_ok());
            revoke(&state, "first", &mut changing).await.unwrap();
            drop(changing);
            assert_ne!(previous, *first.read().await);
            assert_eq!(*other.read().await, 0);
        });
    }
}
