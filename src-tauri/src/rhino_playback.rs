use super::*;

pub(super) const UNAVAILABLE: &str = "RHINO_PLAYBACK_UNAVAILABLE: 原文档暂时无法播放。请检查绑定的 Rhino 文档是否仍在运行。没有新建模型或生成替代视频。";
const INVALID: &str =
    "RHINO_PLAYBACK_UNVERIFIED: 未能核实原视口画面、几何或视图恢复状态，请保留原文档。";

// The model may nominate rigid transforms, never Python source. The adapter
// rechecks this against a fresh, pinned viewport snapshot before drawing.
pub(super) fn checked_tracks(plan: &Value) -> Result<&Value, String> {
    require_keys(plan, &["sourceKey", "tracks"])?;
    if !plan["sourceKey"].as_str().is_some_and(|key| {
        key.len() == 64
            && key
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) {
        return Err(INVALID.into());
    }
    let tracks = plan["tracks"]
        .as_array()
        .filter(|v| (1..=6).contains(&v.len()))
        .ok_or(INVALID)?;
    let mut ids = std::collections::HashSet::new();
    for track in tracks {
        require_keys(track, &["ids", "axis", "pivot", "move", "degrees"])?;
        for id in track["ids"]
            .as_array()
            .filter(|a| !a.is_empty())
            .ok_or(INVALID)?
        {
            let text = id.as_str().ok_or(INVALID)?;
            if text.len() != 36
                || !text.bytes().enumerate().all(|(i, b)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        b == b'-'
                    } else {
                        b.is_ascii_hexdigit()
                    }
                })
                || text == "00000000-0000-0000-0000-000000000000"
                || !ids.insert(text.to_ascii_lowercase())
                || ids.len() > 128
            {
                return Err(INVALID.into());
            }
        }
        let degrees = track["degrees"]
            .as_f64()
            .filter(|d| d.abs() <= 360.)
            .ok_or(INVALID)?;
        for key in ["move", "axis", "pivot"] {
            let xyz = track[key]
                .as_array()
                .filter(|v| v.len() == 3)
                .ok_or(INVALID)?;
            if !xyz
                .iter()
                .all(|v| v.as_f64().is_some_and(|n| n.abs() <= 1e9))
                || (key == "axis" || key == "move" && degrees == 0.)
                    && xyz.iter().all(|v| v.as_f64() == Some(0.))
            {
                return Err(INVALID.into());
            }
        }
    }
    Ok(&plan["tracks"])
}

pub(super) fn context(scope: &Scope, reply: Value) -> Result<Value, String> {
    let target = scope.target.as_ref().ok_or(UNAVAILABLE)?;
    if reply["outcome"] != "completed"
        || reply["sessionKey"] != scope.session_key
        || reply["mode"] != scope.mode
        || reply["target"] != *target
        || !reply["error"].is_null()
        || target_valid(target, Some(&reply["identity"]), &scope.mode, scope.major).is_err()
        || !reply["context"]["objects"]
            .as_array()
            .is_some_and(|a| a.len() <= 128)
    {
        return Err(UNAVAILABLE.into());
    }
    Ok(reply["context"].clone())
}

fn verify(
    scope: &Scope,
    reply: &Value,
    motion: bool,
    record: bool,
    groups: Option<usize>,
) -> Result<Value, String> {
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
    if let Some(count) = groups {
        if !motion || count == 0 || stages != count as u64 {
            return Err(INVALID.into());
        }
    } else if stages < 2 {
        return Err("RHINO_PLAYBACK_UNAVAILABLE: 当前视口里可分步展示的零件不足两个。".into());
    }
    if motion && proof["animated"] == false && proof["frames"] == 0 {
        return Err("RHINO_PLAYBACK_UNAVAILABLE: 无法从原模型中确定唯一的活动盖板和转轴。请核对零件分层、名称与铰链几何。".into());
    }
    let count = if motion {
        61
    } else if record {
        stages * 6
    } else {
        stages
    };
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

// Build the companion only from bundled code. No model text, document names,
// local paths or script fragments from the conversation are interpolated.
fn player_source(key: &str, motion: bool, plan: Option<&Value>) -> Result<String, String> {
    if key.len() != 64
        || !key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(INVALID.into());
    }
    let tracks = match plan {
        Some(value) if motion => checked_tracks(value)?.to_string(),
        Some(_) => return Err(INVALID.into()),
        None => "None".to_owned(),
    };
    let program = include_str!("../harness-host/features/rhino-native-playback.py");
    let (replay, _) = program
        .rsplit_once("print(\"DRAWER_PROCESS_REPLAY_V1 ")
        .ok_or(INVALID)?;
    let enable = if motion { "True" } else { "False" };
    Ok(format!(
        "#! python 3\n# Rhino 8/9 · 请打开对应的原始 3DM，再运行本脚本。\n{replay}\n{}\n_drawer_motion_plan = {tracks}\n_drawer_open_player('{key}', {enable})\n",
        include_str!("rhino_replay_controls.py")
    ))
}

fn deliver_player(
    app: &AppHandle,
    scope: &Scope,
    key: &str,
    motion: bool,
    plan: Option<&Value>,
) -> Result<Value, String> {
    use std::io::Write;
    let source = player_source(key, motion, plan)?;
    let root = crate::result_storage::chat_root(app)?
        .join(&scope.conversation_id)
        .join("rhino-official")
        .join(&scope.workspace_id);
    let _guard = paths::lock_revision_parent(&root, true)?;
    let id = format!("{:032x}", rand::random::<u128>());
    let path = crate::result_storage::publish_asset(&root.join(format!("{id}.py")), |file| {
        file.write_all(source.as_bytes()).map_err(|e| e.to_string())
    })?;
    let name = if motion {
        "Rhino-motion.py"
    } else {
        "Rhino-steps.py"
    };
    Ok(
        json!({"id":id,"path":path,"size":source.len(),"name":name,"format":"py","mimeType":"text/x-python"}),
    )
}

pub(super) async fn result(
    app: &AppHandle,
    scope: &Scope,
    mut reply: Value,
    motion: bool,
    record: bool,
    plan: Option<&Value>,
) -> Result<Value, String> {
    let groups = plan.and_then(|p| p["tracks"].as_array()).map(Vec::len);
    let mut result = verify(scope, &reply, motion, record, groups)?;
    if record {
        let frames = reply["proof"]["images"].take();
        let worker_app = app.clone();
        let account = scope.account_id.clone();
        result["video"] = tauri::async_runtime::spawn_blocking(move || {
            let app = worker_app;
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
        result["video"]["nativeRhino"] = json!(true);
        // Keep a successful recording if the additional .py cannot be written.
        if let Some(key) = reply["proof"]["modelKey"].as_str() {
            if !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id) {
                return Err("钱包账户已切换".into());
            }
            if let Ok(file) = deliver_player(app, scope, key, motion, plan) {
                result["video"]["files"] = json!([file]);
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn companion_uses_only_the_fixed_display_program_and_a_valid_model_key() {
        let key = "ab".repeat(32);
        let src = player_source(&key, true, None).unwrap();
        assert!(src.starts_with("#! python 3"));
        assert!(src.ends_with(&format!("_drawer_open_player('{key}', True)\n")));
        assert!(!src.contains("__rhino_doc__"));
        assert!(!src.contains("DRAWER_PROCESS_REPLAY_V1"));
        assert!(player_source(&"';print(1)#".repeat(6), false, None).is_err());
        assert!(player_source(&"z".repeat(64), false, None).is_err());
    }

    #[test]
    fn rigid_player_embeds_only_validated_numeric_tracks() {
        let key = "21".repeat(32);
        let track = json!({"ids":["412da5f8-7534-4611-b019-79a12d82ce25"],"move":[-42,0,0],"pivot":[0,0,1],"axis":[0,0,1],"degrees":0});
        let plan = json!({"sourceKey":key,"tracks":[track]});
        let script = player_source(&key, true, Some(&plan)).unwrap();
        assert!(script.contains(&format!("_drawer_motion_plan = {}", plan["tracks"])));
        assert!(player_source(&key, false, Some(&plan)).is_err());
        for (path, val) in [
            ("/tracks/0/axis", json!([0, 0, 0])),
            ("/tracks/0/degrees", json!(-420)),
            ("/tracks/0/ids/0", json!("x'); print(1)")),
            ("/tracks/0/pivot", json!([0, 0, 1e10])),
            ("/tracks/0/move", json!([0, 0, 0])),
            ("/sourceKey", json!("AF".repeat(32))),
            ("/tracks", json!([track, track])),
        ] {
            let mut invalid = plan.clone();
            *invalid.pointer_mut(path).unwrap() = val;
            assert!(player_source(&key, true, Some(&invalid)).is_err());
        }
    }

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
            verify(&scope, &reply, true, false, None).unwrap()["checkpointUnconfirmed"],
            true
        );
        assert!(verify(&scope, &reply, true, true, None).is_err());
        let mut single = reply.clone();
        single["proof"]["stageCount"] = json!(1);
        single["proof"]["objectCount"] = json!(1);
        assert!(verify(&scope, &single, true, false, Some(1)).is_ok());
        assert!(verify(&scope, &single, true, false, None).is_err());
        assert!(verify(&scope, &single, true, false, Some(2)).is_err());
        let mut steps = reply.clone();
        steps["proof"] = json!({"objectCount":7,"restored":true,"stageCount":3,
            "animated":false,"frames":18,"images":vec!["frame";18]});
        assert!(verify(&scope, &steps, false, true, None).is_ok());
        steps["proof"]["frames"] = json!(3);
        assert!(verify(&scope, &steps, false, true, None).is_err());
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
            assert!(verify(&scope, &changed, true, false, None).is_err());
        }
    }
}
