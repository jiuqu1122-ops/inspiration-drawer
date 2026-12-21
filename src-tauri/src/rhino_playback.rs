use super::*;

pub(super) const UNAVAILABLE: &str = "RHINO_PLAYBACK_UNAVAILABLE: 原文档暂时无法播放。请检查绑定的 Rhino 文档是否仍在运行。没有新建模型或生成替代视频。";
const INVALID: &str =
    "RHINO_PLAYBACK_UNVERIFIED: 未能核实原视口画面、几何或视图恢复状态，请保留原文档。";

fn verify(scope: &Scope, reply: &Value, motion: bool, record: bool) -> Result<Value, String> {
    if reply["outcome"] != "completed" {
        return Err(if reply["error"]["code"] == "RHINO_PLAYBACK_UNVERIFIED" {
            INVALID
        } else {
            UNAVAILABLE
        }
        .into());
    }
    let target = scope.target.as_ref().ok_or(UNAVAILABLE)?;
    let identity = &reply["identity"];
    if reply["target"] != *target
        || reply["mode"] != scope.mode
        || reply["sessionKey"] != scope.session_key
        || !reply["error"].is_null()
        || reply["cancelled"] == true
        || reply["geometryUnchanged"] != true
        || identity["processToken"] != target["processToken"]
        || target_valid(target, Some(identity), &scope.mode, scope.major).is_err()
    {
        return Err(INVALID.into());
    }
    let proof = &reply["proof"];
    let objects = proof["objectCount"].as_u64().ok_or(INVALID)?;
    let stages = proof["stageCount"].as_u64().ok_or(INVALID)?;
    if proof["restored"] != true
        || objects > identity["objectCount"].as_u64().ok_or(INVALID)?
        || objects > 5000
        || stages > objects.min(8)
    {
        return Err(INVALID.into());
    }
    if stages < 2 {
        return Err("RHINO_PLAYBACK_UNAVAILABLE: 当前视口里可分步展示的零件不足两个。".into());
    }
    if motion && proof["animated"] == false && proof["frames"] == 0 {
        return Err("RHINO_PLAYBACK_UNAVAILABLE: 无法从原模型中确定唯一的活动盖板和转轴。请核对零件分层、名称与铰链几何。".into());
    }
    let count = if motion { 61 } else { stages };
    if proof["animated"] != motion
        || proof["frames"] != count
        || (record
            && !proof["images"]
                .as_array()
                .is_some_and(|a| a.len() == count as usize))
        || (!record && !proof["images"].is_null())
    {
        return Err(INVALID.into());
    }
    Ok(
        json!({"geometryUnchanged":true, "restored":true, "animated":motion, "frames":count,
        "objectCount":objects, "stageCount":stages, "checkpointUnconfirmed":scope.pending.is_some()}),
    )
}

pub(super) async fn result(
    app: &AppHandle,
    scope: &Scope,
    mut reply: Value,
    motion: bool,
    record: bool,
) -> Result<Value, String> {
    let mut result = verify(scope, &reply, motion, record)?;
    if record {
        let frames = reply["proof"]["images"].take();
        let app = app.clone();
        let account = scope.account_id.clone();
        result["video"] = tauri::async_runtime::spawn_blocking(move || {
            if !crate::commands::license::cached_cloud_account_key_matches(&account) {
                return Err("钱包账户已切换".to_string());
            }
            let root = crate::result_storage::media_directory(&app, || {
                crate::get_user_data_dir(&app).join("uploads")
            })?;
            crate::agent::desktop_harness::encode_rhino_video(
                &app,
                &root,
                frames.as_array().ok_or(INVALID)?,
                motion,
            )
        })
        .await
        .map_err(|_| "RHINO_PLAYBACK_ENCODE_FAILED: 无法完成视频编码。")?
        .map_err(|e| format!("RHINO_PLAYBACK_ENCODE_FAILED: {e}"))?;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playback_rejects_missing_frames_or_unpinned_receipts() {
        let target = json!({"transport":"official-mcp","slotId":"original","pid":123,"port":9000,
            "documentId":42,"processToken":"638000000000000000","owned":true,"version":"9"});
        let scope = Scope {
            version: 1,
            account_id: "account".into(),
            conversation_id: "chat".into(),
            workspace_id: "ws".into(),
            session_key: "key".into(),
            mode: "draft".into(),
            major: 9,
            target: Some(target.clone()),
            origin_spawn: None,
            pending: Some(json!({"action":"checkpoint"})),
            has_checkpoint: false,
            closed: false,
        };
        let reply = json!({"outcome":"completed","sessionKey":"key","mode":"draft","target":target,
            "geometryUnchanged":true, "identity":{"pid":123,"documentId":42,"objectCount":7,
            "processToken":"638000000000000000","processStartTimeUtcTicks":"638000000000000000"},
            "proof":{"objectCount":7,"restored":true,"stageCount":3,"animated":true,"frames":61}});
        assert_eq!(
            verify(&scope, &reply, true, false).unwrap()["checkpointUnconfirmed"],
            true
        );
        assert!(verify(&scope, &reply, true, true).is_err());
        for key in [
            "/identity/documentId",
            "/target/pid",
            "/identity/processToken",
            "/proof/frames",
            "/proof/restored",
            "/sessionKey",
            "/geometryUnchanged",
        ] {
            let mut changed = reply.clone();
            *changed.pointer_mut(key).unwrap() = Value::Null;
            assert!(verify(&scope, &changed, true, false).is_err());
        }
    }
}
