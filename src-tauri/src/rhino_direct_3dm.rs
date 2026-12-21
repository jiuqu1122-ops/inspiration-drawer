use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};

pub(super) const UNAVAILABLE: &str =
    "RHINO_OUTCOME_UNKNOWN: 未安装所选版本的 Rhino，尚未派发建模。";

pub(super) fn unbound_draft(scope: &Scope) -> bool {
    scope.mode == "draft"
        && scope.target.is_none()
        && scope.origin_spawn.is_none()
        && scope.pending.is_none()
        && !scope.closed
        && !scope.has_checkpoint
}

// Inspect the original preflight result even if the user has since installed
// Rhino. A later install or uninstall must not change a saved model's identity.
fn missing_install_fact(scope: &Scope) -> (String, String, Value) {
    let id = format!("missing-install-{}", scope.session_key);
    let digest = hash(format!("{id}/{}", scope.major));
    (id, digest, json!({"outcome":"not_installed"}))
}

pub(super) fn record_missing_install(store: &mut Store, scope: &Scope) -> Result<(), String> {
    let (id, digest, fact) = missing_install_fact(scope);
    store.save(scope, Some((&id, &digest, Some(&fact))))
}

pub(super) fn recorded_missing_install(scope: &Scope, db: &Connection) -> bool {
    if !unbound_draft(scope) {
        return false;
    }
    let (id, digest, fact) = missing_install_fact(scope);
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM operations WHERE id=?1 AND digest=?2 AND receipt=?3)",
        params![id, digest, fact.to_string()],
        |row| row.get(0),
    )
    .unwrap_or(false)
}

// Only a concluded, unsuccessful launch. Unconfirmed identities, busy slots,
// cancelled calls and all operations after binding must stay on the original path.
pub(super) fn terminal_launch_failure(reply: &Value) -> bool {
    reply["outcome"] == "unknown"
        && reply["spawnFailure"] == "startup_timeout"
        && reply["receivedTerminalReceipt"] == true
        && matches!(
            reply["spawnDiagnostic"].as_str(),
            None | Some("exited_before_bind" | "window_not_ready" | "listener_not_ready")
        )
        && reply["target"].is_null()
        && reply["birthProof"].is_null()
}

const INVALID: &str = "免启动 3DM 未通过几何或文件回读校验，未交付模型";
fn decode(reply: &Value, plan: &Value) -> Result<Vec<u8>, String> {
    let summary = &reply["summary"];
    let count = plan["objects"].as_array().ok_or(INVALID)?.len();
    if !(1..=128).contains(&count)
        || summary["units"] != "mm"
        || summary["readbackVerified"] != true
        || summary["geometryValid"] != true
        || summary["objectCount"] != count
        || summary["objects"].as_array().map(Vec::len) != Some(count)
    {
        return Err(INVALID.into());
    }
    let data = STANDARD
        .decode(reply["base64"].as_str().ok_or(INVALID)?)
        .map_err(|_| INVALID)?;
    if data.len() > 10 * 1024 * 1024
        || !data.starts_with(b"3D Geometry File Format ")
        || reply["sha256"] != hash(&data)
    {
        return Err(INVALID.into());
    }
    Ok(data)
}

fn verified_file(path: &Path, digest: &str) -> Result<File, String> {
    let mut file = paths::open_result_file(path)?;
    let (_, actual) = model_signature(&mut file).map_err(|_| INVALID)?;
    if actual != digest {
        return Err("3DM 文件内容已变更，已保留原件并停止本次操作".into());
    }
    Ok(file)
}

pub(super) async fn build(
    app: &AppHandle,
    runtime: &AgentRuntimeState,
    scope: &Scope,
    request: &Value,
) -> Result<Value, String> {
    let directory = crate::result_storage::chat_root(app)?
        .join(&scope.conversation_id)
        .join("rhino-official")
        .join(&scope.workspace_id);
    let _pin = paths::lock_revision_parent(&directory, true)?;
    let _prior = if let Some(previous) = request.get("previous") {
        require_keys(previous, &["id", "digest"])?;
        let id = previous["id"].as_str().ok_or(INVALID)?;
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(INVALID.into());
        }
        Some(verified_file(
            &directory.join(format!("{id}.3dm")),
            previous["digest"].as_str().ok_or(INVALID)?,
        )?)
    } else {
        None
    };
    let plan = &request["plan"];
    let response = trusted_rhino_feature_request(
        app,
        runtime,
        &scope.account_id,
        json!({
            "operation":"rhino_native_mcp", "action":"direct3dm",
            "conversationId":scope.conversation_id, "plan":plan
        }),
        Duration::from_secs(60),
    )
    .await?;
    let bytes = decode(&response, plan)?;
    let digest = hash(&bytes);
    let mut staged = tempfile::NamedTempFile::new_in(&directory).map_err(|e| e.to_string())?;
    staged.write_all(&bytes).map_err(|e| e.to_string())?;
    staged.as_file().sync_all().map_err(|e| e.to_string())?;
    let id = format!("{:032x}", rand::random::<u128>());
    let path = directory.join(format!("{id}.3dm"));
    if !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id) {
        return Err("钱包账户已切换，停止交付文件".into());
    }
    drop(
        staged
            .persist_noclobber(&path)
            .map_err(|e| e.error.to_string())?,
    );
    let _file = verified_file(&path, &digest)?;
    let mut readback = response["summary"].clone();
    readback["verified"] = json!(true);
    Ok(json!({
        "source":"rhino3dm", "directPlan":plan, "workspaceId":scope.workspace_id, "digest":digest,
        "files":[{"id":id,"name":"Rhino-model.3dm","path":path,"format":"3dm",
            "mimeType":"model/vnd.rhino","size":bytes.len()}], "readback":readback
    }))
}

#[cfg(test)]
mod direct_tests {
    use super::*;

    #[test]
    fn only_terminal_startup_timeouts_can_offer_a_new_file() {
        let mut result = json!({"outcome":"unknown","spawnFailure":"startup_timeout"});
        assert!(!terminal_launch_failure(&result));
        result["receivedTerminalReceipt"] = json!(true);
        assert!(terminal_launch_failure(&result));
        for reason in [
            "exited_before_bind",
            "window_not_ready",
            "listener_not_ready",
        ] {
            result["spawnDiagnostic"] = json!(reason);
            assert!(terminal_launch_failure(&result));
        }
        for reason in [
            "concurrent_launch",
            "identity_conflict",
            "document_occupied",
        ] {
            result["spawnDiagnostic"] = json!(reason);
            assert!(!terminal_launch_failure(&result));
        }
        for cause in ["identity_unconfirmed", "nuget_unavailable", "unknown"] {
            assert!(!terminal_launch_failure(
                &json!({"outcome":"unknown","spawnFailure":cause})
            ));
        }
        assert!(!terminal_launch_failure(
            &json!({"outcome":"unknown","spawnFailure":"startup_timeout","target":{"pid":123}})
        ));
    }

    #[test]
    fn verify_transferred_bytes_and_the_independent_readback() {
        let data = b"3D Geometry File Format 80";
        let plan = json!({"objects":[{}]});
        let mut response = json!({"base64":STANDARD.encode(data), "sha256":hash(data),
            "summary":{"readbackVerified":true,"geometryValid":true,"objectCount":1,"objects":[{}],"units":"mm"}});
        assert_eq!(decode(&response, &plan).unwrap(), data);
        response["summary"]["geometryValid"] = json!(false);
        assert!(decode(&response, &plan).is_err());
        response["summary"]["geometryValid"] = json!(true);
        response["base64"] = json!(STANDARD.encode(b"3D Geometry File Format 81"));
        assert!(decode(&response, &plan).is_err());
    }
}
