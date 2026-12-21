// A protected 3DM can expose different streams to Rhino and to the host.
// Bind the final, public copy to both streams before the export transaction
// commits. Neither a tool result nor a size delta can grant this proof.
use super::*;

const UNVERIFIED: &str = "Rhino 交付副本未通过最终路径重读，已保留工作件，请重新导出。";

fn model_for_check(scope: &Scope, cp: &Value, path: &Path) -> Option<Value> {
    let target = scope.target.as_ref()?;
    if scope.mode != "draft"
        || cp["mode"] != "draft"
        || cp["target"] != *target
        || cp["sessionKey"] != scope.session_key
        || cp["outcome"] != "completed"
        || !cp["hostFileView"].is_object()
        || !cp["rhinoFileView"].is_object()
    {
        return None;
    }
    let mut model = json!({"target":target, "documentModified":cp["sourceState"]["modifiedAfter"],
        "snapshot":cp["afterSnapshot"], "verifyDeliveryPath":path});
    inventory_recovery::resume_view(cp, &mut model)?;
    Some(model)
}

fn delivery_check(scope: &Scope, model: &Value, cp: &Value, bound: &Value) -> Option<Value> {
    if bound["verifiedDeliveryPath"] != model["verifyDeliveryPath"]
        || !bound["verifiedDeliveryPath"].is_string()
        || bound["publishedReadback"] != cp["readback"]
        || !inventory_recovery::resume_verified(scope, model, bound)
    {
        return None;
    }
    // The complete readback already belongs to the same authenticated
    // journal event. Do not duplicate the full inventory or arbitrary logs.
    let mut check = json!({});
    for key in [
        "verifiedDeliveryPath",
        "publishedFile",
        "birthProof",
        "target",
        "identity",
        "sessionKey",
        "mode",
        "outcome",
        "recoveredMismatchedCheckpoint",
        "resumedModelDraft",
    ] {
        check[key] = bound.get(key)?.clone();
    }
    Some(check)
}

pub(super) async fn verify_published_copy(
    app: &AppHandle,
    runtime: &AgentRuntimeState,
    scope: &Scope,
    cp: &mut Value,
    public: &Value,
) -> Result<(), String> {
    let path = paths::absolute(Path::new(
        public["files"][0]["path"].as_str().ok_or(UNVERIFIED)?,
    ))?;
    let _dirs = paths::lock_directories(path.parent().ok_or(UNVERIFIED)?, false)?;
    let mut file = paths::open_result_file(&path)?;
    let host = model_signature(&mut file).map_err(|_| UNVERIFIED)?;
    if cp["files"][0]["id"] != host.1
        || cp["files"][0]["size"] != host.0
        || public["files"][0]["size"] != host.0
        || !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id)
    {
        return Err(UNVERIFIED.into());
    }
    if cp.get("hostFileView").is_none() && cp.get("rhinoFileView").is_none() {
        return Ok(());
    }
    let model = model_for_check(scope, cp, &path).ok_or(UNVERIFIED)?;
    let reply = send(
        app,
        runtime,
        scope,
        json!({"action":"bindTarget","target":scope.target,
        "originSpawn":scope.origin_spawn,"savedModelDraft":model}),
    )
    .await
    .map_err(|_| UNVERIFIED)?;
    if model_signature(&mut file).map_err(|_| UNVERIFIED)? != host
        || !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id)
    {
        return Err(UNVERIFIED.into());
    }
    cp["deliveryCheck"] = delivery_check(scope, &model, cp, &reply).ok_or(UNVERIFIED)?;
    Ok(())
}

// Called only with the canonical public path and a fresh SHA from the file
// handle held by the artifact verifier. A subsequent edit to working.3dm
// does not invalidate an already exported revision.
fn journal_readback(
    db: &Connection,
    scope: &Scope,
    directory: &Path,
    path: &Path,
    file_id: &str,
    size: u64,
    sha: &str,
) -> Result<Option<Value>, String> {
    let mut query = db
        .prepare(
            "SELECT id,digest,receipt,
            (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq DESC LIMIT 1)
         FROM operations o WHERE id GLOB 'export-*'
         AND json_extract(receipt,'$.files[0].id')=?1 LIMIT 2",
        )
        .map_err(|_| UNVERIFIED)?;
    let mut rows = query.query([file_id]).map_err(|_| UNVERIFIED)?;
    let Some(row) = rows.next().map_err(|_| UNVERIFIED)? else {
        return Ok(None);
    };
    let (id, digest, raw, text): (String, String, String, String) = (
        row.get(0).map_err(|_| UNVERIFIED)?,
        row.get(1).map_err(|_| UNVERIFIED)?,
        row.get(2).map_err(|_| UNVERIFIED)?,
        row.get(3).map_err(|_| UNVERIFIED)?,
    );
    if rows.next().map_err(|_| UNVERIFIED)?.is_some() {
        return Err(UNVERIFIED.into());
    }
    let event: Value = serde_json::from_str(&text).map_err(|_| UNVERIFIED)?;
    let cp = &event["draftExport"];
    if cp.get("deliveryCheck").is_none() {
        return Ok(None);
    }
    let encoded: String = db
        .query_row("SELECT json_extract(?1,'$.draftExport')", [&text], |r| {
            r.get(0)
        })
        .map_err(|_| UNVERIFIED)?;
    let public: Value = serde_json::from_str(&raw).map_err(|_| UNVERIFIED)?;
    let target = scope.target.as_ref().ok_or(UNVERIFIED)?;
    let file = &public["files"][0];
    let birth = scope.origin_spawn.as_ref().ok_or(UNVERIFIED)?;
    let expected_path = paths::absolute(Path::new(file["path"].as_str().ok_or(UNVERIFIED)?))?;
    if event["digest"] != digest
        || digest != hash(serde_json::to_vec(target).map_err(|_| UNVERIFIED)?)
        || event["receiptSha256"] != hash(&raw)
        || event["draftExportDigest"] != hash(encoded)
        || cp["operationId"] != id
        || public["source"] != "rhino"
        || public["documentId"] != 0
        || public["target"] != *target
        || public["readback"] != cp["readback"]
        || birth["pregrant"] != false
        || birth["spawnOperationId"] != format!("spawn-{}", scope.session_key)
        || birth["pid"] != target["pid"]
        || birth["processToken"] != target["processToken"]
        || !public["files"]
            .as_array()
            .is_some_and(|files| files.len() == 1)
        || file["format"] != "3dm"
        || file["size"] != size
        || file["id"] != file_id
        || expected_path != path
        || cp["hostFileView"] != json!({"id":sha,"size":size})
        || checkpoint_file(directory, cp).is_err()
    {
        return Err(UNVERIFIED.into());
    }
    let model = model_for_check(scope, cp, path).ok_or(UNVERIFIED)?;
    let mut bound = cp["deliveryCheck"].clone();
    if !bound.is_object() {
        return Err(UNVERIFIED.into());
    }
    bound["publishedReadback"] = cp["readback"].clone();
    if delivery_check(scope, &model, cp, &bound).as_ref() != Some(&cp["deliveryCheck"]) {
        return Err(UNVERIFIED.into());
    }
    Ok(Some(
        json!({"ok":true,"parsed":true,"readbackVerified":true,
        "geometryValid":true,"objectCount":cp["readback"]["objectCount"],"observedRevision":sha}),
    ))
}

pub(crate) fn protected_delivery_evidence(
    app: &AppHandle,
    account: &str,
    conversation: &str,
    path: &Path,
    size: u64,
    sha: &str,
) -> Result<Option<Value>, String> {
    let Some(workspace_dir) = path.parent() else {
        return Ok(None);
    };
    let Some(workspace) = workspace_dir.file_name().and_then(|s| s.to_str()) else {
        return Ok(None);
    };
    let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
        return Ok(None);
    };
    if !valid_id(workspace)
        || workspace.len() > 128
        || !workspace
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        || id.len() != 32
        || !id.bytes().all(|c| c.is_ascii_hexdigit())
        || !crate::result_storage::chat_roots(app)?.iter().any(|dir| {
            paths::absolute(
                &dir.join(conversation)
                    .join("rhino-official")
                    .join(workspace)
                    .join(format!("{id}.3dm")),
            )
            .is_ok_and(|p| p == path)
        })
    {
        return Ok(None);
    }
    let base = hash(format!(
        "rhino-official-v1\0{account}\0{conversation}\0{workspace}"
    ));
    let root = crate::get_user_data_dir(app)
        .join("rhino-official")
        .join(account)
        .join(&base);
    let (directory, key) = restore::selected(&root, &base)?;
    read_directory(&directory, |scope, db| {
        if scope.session_key != key
            || scope.account_id != account
            || scope.conversation_id != conversation
            || scope.workspace_id != workspace
        {
            return Err(UNVERIFIED.into());
        }
        journal_readback(db, &scope, &directory, path, id, size, sha)
    })?
    .unwrap_or(Ok(None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_paired_public_revision_uses_the_final_rhino_readback() {
        for delta in [0, 4096] {
            let temp = tempfile::tempdir().unwrap();
            let directory = temp.path().join("session");
            let mut store = Store::open(directory.clone()).unwrap();
            let session = hash("draft");
            let token = "638000000000000000";
            let target = json!({"transport":"official-mcp","slotId":"draft","pid":123,"port":9000,
                "documentId":42,"processToken":token,"owned":true,"version":"9"});
            let birth = json!({"pregrant":false,"pid":123,"processToken":token,
                "spawnOperationId":format!("spawn-{session}")});
            let scope = Scope {
                version: 1,
                account_id: hash("owner"),
                conversation_id: "chat".into(),
                workspace_id: "workspace".into(),
                session_key: session,
                mode: "draft".into(),
                major: 9,
                target: Some(target.clone()),
                origin_spawn: Some(birth.clone()),
                pending: None,
                has_checkpoint: true,
                closed: false,
            };
            let op = format!("export-{}", hash("test"));
            let id = "a".repeat(32);
            let path = paths::absolute(&temp.path().join(format!("{id}.3dm"))).unwrap();
            let digest = hash(serde_json::to_vec(&target).unwrap());
            let mut bytes = vec![0u8; 538259 + delta];
            fs::write(&path, &bytes).unwrap();
            let sha = hash(&bytes);
            let size = bytes.len() as u64;
            let mut cp = json!({
                "outcome":"completed","operationId":op,"mode":"draft","sessionKey":scope.session_key,"target":target,
                "files":[{"id":sha,"size":size,"format":"3dm","path":directory.join("workpiece/working.3dm")}],
                "hostFileView":{"id":sha,"size":size},"rhinoFileView":{"id":hash("native"),"size":538259},
                "sourceState":{"pid":123,"processToken":token,"documentId":42,"pathPreserved":true,
                    "modifiedBefore":true,"modifiedAfter":true,"modifiedPreserved":true,"pathBefore":"","pathAfter":""},
                "afterSnapshot":{"version":1,"units":"Millimeters","tolerance":0.001,"objectCount":1,
                    "documentId":42,"documentChanged":false,"readOnly":true,"objects":[{"id":"part","name":"rim",
                        "geometryType":"Rhino.Geometry.Mesh","valid":true,"fingerprint":"mesh-v1","min":[0,0,0],"max":[1,2,3]}]},
                "readback":{"verified":true,"publishedVerified":true,"units":"Millimeters","objectCount":1,
                    "objects":[{"id":"part","name":"rim","valid":true,"type":"Mesh","min":[0,0,0],"max":[1,2,3]}]}
            });
            let bound = json!({"mode":"draft","sessionKey":scope.session_key,"outcome":"completed",
                "target":target,"birthProof":birth,"resumedModelDraft":true,"recoveredMismatchedCheckpoint":true,
                "identity":{"pid":123,"processStartTimeUtcTicks":token,"documentId":42,
                    "objectCount":1,"documentPath":"","documentModified":true},
                "verifiedDeliveryPath":path,"publishedFile":cp["rhinoFileView"],"publishedReadback":cp["readback"]});
            let model = model_for_check(&scope, &cp, &path).unwrap();
            assert_eq!(model["verifyPublishedFile"], cp["rhinoFileView"]);
            assert_eq!(model["verifyDeliveryPath"], json!(path));
            assert_eq!(model["verifyOnly"], true);
            for (field, wrong) in [
                ("/verifiedDeliveryPath", cp["files"][0]["path"].clone()),
                ("/publishedFile/id", json!(sha)),
                ("/publishedFile/size", json!(1)),
                ("/publishedReadback/publishedVerified", json!(false)),
                ("/publishedReadback/objects/0/id", json!("different")),
                ("/publishedReadback/objects/0/min/0", json!(-1)),
                ("/sessionKey", json!("another draft")),
                ("/identity/documentId", json!(2)),
                ("/birthProof/pid", json!(3)),
            ] {
                let mut altered = bound.clone();
                *altered.pointer_mut(field).unwrap() = wrong;
                assert!(
                    delivery_check(&scope, &model, &cp, &altered).is_none(),
                    "{field}"
                );
            }
            let public = json!({"source":"rhino","documentId":0,"target":target,"readback":cp["readback"],
                "files":[{"path":path,"format":"3dm","id":id,"size":size}]});
            let read = |store: &Store, path: &Path, size, sha: &str| {
                journal_readback(&store.db, &scope, &directory, path, &id, size, sha)
            };
            store
                .save_event(
                    &scope,
                    Some((&op, &digest, Some(&public))),
                    Some(JournalFact::PublishedDraft(cp.clone())),
                )
                .unwrap();
            assert_eq!(
                read(&store, &path, size, &sha).unwrap(),
                None,
                "old export lacks final-path proof"
            );
            cp["deliveryCheck"] = delivery_check(&scope, &model, &cp, &bound).unwrap();
            store
                .save_event(
                    &scope,
                    Some((&op, &digest, Some(&public))),
                    Some(JournalFact::PublishedDraft(cp)),
                )
                .unwrap();
            let evidence = read(&store, &path, size, &sha).unwrap().unwrap();
            assert_eq!(evidence["observedRevision"], sha);
            assert_eq!(evidence["readbackVerified"], true);
            assert_eq!(evidence["geometryValid"], true);
            assert_eq!(evidence["objectCount"], 1);
            assert!(read(&store, &path, size + 1, &sha).is_err());
            assert!(read(&store, &temp.path().join("other.3dm"), size, &sha).is_err());
            bytes[0] ^= 1;
            fs::write(&path, &bytes).unwrap();
            let changed = model_signature(&mut paths::open_result_file(&path).unwrap())
                .ok()
                .unwrap();
            assert!(read(&store, &path, changed.0, &changed.1).is_err());
            store
                .db
                .execute(
                    "UPDATE events SET value = json_set(value,'$.draftExportDigest','invalid')",
                    [],
                )
                .unwrap();
            assert!(read(&store, &path, size, &sha).is_err());
        }
    }
}
