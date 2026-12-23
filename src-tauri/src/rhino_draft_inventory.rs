// Recover only a proved inventory omission or a size conflict after a
// completed tool call. Neither recovery can dispatch the original operation.
use super::*;
use std::collections::BTreeMap;

pub(super) struct Plan {
    id: String,
    digest: String,
    receipt: Value,
    expected: Value,
    recovery: Recovery,
    files: RecoveryFiles,
}

enum Recovery {
    Omitted(Vec<String>),
    Size {
        signature: (u64, String),
        same_hash: bool,
    },
}

pub(super) enum Step {
    Verified(Value),
    Save(Value),
}

// A native save replaces working.3dm before its final probe and journal commit.
// Keep the exact preceding checkpoint through that window, including a crash.
// Copies are never the result of the operation and never published as a delivery.
struct RecoveryFiles {
    current: Option<File>,
    _pinned: Vec<File>,
}

fn pinned_copy(path: &Path, expected: &(u64, String), source: Option<&mut File>) -> Option<File> {
    match fs::symlink_metadata(path) {
        Ok(_) => (),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let input = source?;
            input.rewind().ok()?;
            let mut temp = tempfile::NamedTempFile::new_in(path.parent()?).ok()?;
            if std::io::copy(input, &mut temp).ok()? != expected.0 {
                return None;
            }
            temp.as_file().sync_all().ok()?;
            drop(temp.persist_noclobber(path).ok()?);
        }
        Err(_) => return None,
    }
    let mut copy = paths::open_result_file(path).ok()?;
    (model_signature(&mut copy).ok()? == *expected).then_some(copy)
}

impl RecoveryFiles {
    fn size_mismatch(
        directory: &Path,
        pending: &Value,
        receipt: &Value,
    ) -> Option<(Self, Recovery)> {
        let (path, file) = checkpoint_file(directory, receipt).ok()?;
        let pinned = paths::lock_revision_parent(path.parent()?, false).ok()?;
        let mut current = paths::open_result_file(&path).ok()?;
        let signature = model_signature(&mut current).ok()?;
        let actual = signature.0;
        let reported = file["size"].as_u64()?;
        let claimed = file["id"].as_str()?;
        let reason = if actual == reported {
            "Rhino 保存文件 SHA256 不匹配".to_owned()
        } else {
            format!("Rhino 草稿大小不一致，回执为 {reported} 字节，磁盘文件为 {actual} 字节。")
        };
        if actual == reported && signature.1 == claimed
            || !(1..=MAX_MODEL_BYTES).contains(&reported)
            || !sha256_id(claimed)
            || pending["reason"] != reason
            || receipt["error"]["message"] != reason
        {
            return None;
        }
        let same_hash = signature.1 == claimed;
        Some((
            Self {
                current: Some(current),
                _pinned: pinned,
            },
            Recovery::Size {
                signature,
                same_hash,
            },
        ))
    }

    fn prepare(directory: &Path, operation: &str, digest: &str, prior: &Value) -> Option<Self> {
        let (working, file) = checkpoint_file(directory, prior).ok()?;
        let parent = working.parent()?;
        // Pin ancestors against replacement but allow the native checkpoint's
        // atomic rename inside this one workpiece directory.
        let mut pinned = paths::lock_revision_parent(parent, false).ok()?;
        let expected = (file["size"].as_u64()?, file["id"].as_str()?.to_owned());
        let key = hash(format!("{operation}\0{digest}\0{}", expected.1));
        let previous = parent.join(format!("~p{:.20}.3dm", key));
        let mut current = match fs::symlink_metadata(&working) {
            Ok(_) => Some(paths::open_result_file(&working).ok()?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return None,
        };
        let actual = current.as_mut().map(model_signature).transpose().ok()?;
        let matches = actual.as_ref() == Some(&expected);
        // A changed or missing workpiece can never seed the prior proof.
        pinned.push(pinned_copy(
            &previous,
            &expected,
            if matches { current.as_mut() } else { None },
        )?);
        if let Some(signature) = actual.filter(|_| !matches) {
            // Preserve the interrupted candidate as well. It supplies no
            // evidence for resuming and cannot displace a previous copy.
            let candidate = parent.join(format!("~c{:.20}.3dm", signature.1));
            pinned.push(pinned_copy(&candidate, &signature, current.as_mut())?);
        }
        Some(Self {
            current,
            _pinned: pinned,
        })
    }
}

fn sha256_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// The host journals the completed call, then replaces its receipt if the
// independently opened working file fails validation. Check both facts.
fn original_completion(store: &Store, id: &str, digest: &str) -> Option<()> {
    let mut events = store
        .db
        .prepare("SELECT value FROM events WHERE operation_id=?1 ORDER BY seq LIMIT 4")
        .ok()?;
    let history = events
        .query_map([id], |row| row.get::<_, String>(0))
        .ok()?
        .map(|row| serde_json::from_str::<Value>(&row.ok()?).ok())
        .collect::<Option<Vec<_>>>()?;
    if !sha256_id(id.strip_prefix("call-")?)
        || !sha256_id(digest)
        || history.len() != 3
        || history[1]["digest"] != digest
        || history[1]["outcome"] != "completed"
        || !history[0]["receiptSha256"].is_null()
    {
        return None;
    }
    // Preserve raw decimal spellings (notably volumes) across upgrades.
    let completed: String = store.db.query_row(
        "SELECT json_set(json_remove(receipt,'$.error','$.adapterOutcome'),
            '$.outcome','completed','$.checkpoint.outcome','completed') FROM operations WHERE id=?1",
        [id], |row| row.get(0)).ok()?;
    (history[1]["receiptSha256"] == hash(&completed)).then_some(())
}

// The snapshot rounds coordinates and volume to six decimals. Match the
// adapter's independent 3DM readback at the same precision, once per ID.
fn complete_inventory(target: &Value, snapshot: &Value, cp: &Value) -> Option<()> {
    let source = &cp["sourceState"];
    if cp["mode"] != "draft"
        || cp["target"] != *target
        || !cp["error"].is_null()
        || cp["result"]["isError"] == true
        || [
            "checkpointFailed",
            "checkpointNotDispatched",
            "inspectionFailed",
            "writeBlocked",
            "cancelled",
            "outcomeUnknown",
            "resultOmitted",
            "reusedCompletedReceipt",
        ]
        .iter()
        .any(|field| cp[*field] == true)
        || source["pid"] != target["pid"]
        || source["processToken"] != target["processToken"]
        || source["documentId"] != target["documentId"]
        || source["pathPreserved"] != true
        || source["pathBefore"] != ""
        || source["pathAfter"] != ""
        || source["modifiedPreserved"] != true
        || source["modifiedBefore"] != true
        || source["modifiedAfter"] != true
    {
        return None;
    }
    full_readback(target, snapshot, &cp["readback"])
}

fn full_readback(target: &Value, snapshot: &Value, read: &Value) -> Option<()> {
    let objects = snapshot["objects"].as_array()?;
    let inventory = read["objects"].as_array()?;
    if read["verified"] != true
        || snapshot["documentId"] != target["documentId"]
        || snapshot["version"] != 1
        || snapshot["readOnly"] != true
        || snapshot["documentChanged"] != false
        || !valid_id(snapshot["units"].as_str()?)
        || snapshot["units"] != read["units"]
        || snapshot["tolerance"].as_f64()? <= 0.0
        || objects.is_empty()
        || objects.len() > 5000
        || objects.len() != inventory.len()
        || read["objectCount"] != objects.len()
        || snapshot["objectCount"] != objects.len()
    {
        return None;
    }
    let mut by_id = BTreeMap::new();
    for item in inventory {
        if item["valid"] != true || by_id.insert(item["id"].as_str()?, item).is_some() {
            return None;
        }
    }
    for obj in objects {
        let id = obj["id"].as_str()?;
        let item = by_id.remove(id)?;
        let kind = item["type"].as_str()?;
        if !valid_id(id)
            || !valid_id(kind)
            || obj["valid"] != true
            || obj["isValid"] == false
            || obj["fingerprint"].as_str()?.trim().is_empty()
            || obj["name"].as_str()? != item["name"].as_str()?
            || obj["geometryType"] != format!("Rhino.Geometry.{kind}")
        {
            return None;
        }
        // Match savedModelMatches in the MCP adapter. Rhino has independently
        // re-opened the final file and compared its geometry. Re-measuring
        // extrema of a curved solid can still drift within document tolerance.
        let epsilon = if read["publishedVerified"] == true
            && snapshot["units"] == "Millimeters"
            && kind == "Brep"
            && item["closed"] == true
            && obj["isSolid"] == true
            && item["volume"].as_f64()? > 0.0
            && obj["volume"].as_f64()? > 0.0
        {
            snapshot["tolerance"].as_f64()?.clamp(1e-6, 0.001)
        } else {
            1e-6
        };
        for field in ["min", "max"] {
            let a = obj[field].as_array()?;
            let b = item[field].as_array()?;
            if a.len() != 3 || b.len() != 3 {
                return None;
            }
            for (x, y) in a.iter().zip(b) {
                if (x.as_f64()? - y.as_f64()?).abs() > epsilon {
                    return None;
                }
            }
        }
        if kind == "Brep" {
            let solid = obj["isSolid"].as_bool()?;
            if item["closed"] != solid
                || solid && (item["volume"].as_f64()?.abs() - obj["volume"].as_f64()?).abs() > 1e-6
            {
                return None;
            }
        }
    }
    Some(())
}

#[test]
fn published_solid_bounds_use_document_precision_only_for_the_reopened_file() {
    let target = json!({"documentId":1});
    let mut part = json!({"id":"solid","name":"surface","valid":true,"isSolid":true,
        "fingerprint":"original","geometryType":"Rhino.Geometry.Brep","volume":321.0,
        "min":[0,0,0],"max":[9,7,6]});
    let mut snapshot = json!({"objects":[part],"readOnly":true,"documentChanged":false,
        "documentId":1,"units":"Millimeters","objectCount":1,"tolerance":0.001,"version":1});
    part["type"] = json!("Brep");
    part["closed"] = json!(true);
    part["max"][2] = json!(6.00012);
    let mut read = json!({"verified":true,"publishedVerified":true,"units":"Millimeters","objects":[part],"objectCount":1});
    assert!(full_readback(&target, &snapshot, &read).is_some());
    snapshot["tolerance"] = json!(0.00001);
    assert!(full_readback(&target, &snapshot, &read).is_none());
    snapshot["tolerance"] = json!(0.1);
    read["publishedVerified"] = json!(false);
    assert!(full_readback(&target, &snapshot, &read).is_none());
    read["publishedVerified"] = json!(true);
    read["objects"][0]["max"][2] = json!(6.002);
    assert!(full_readback(&target, &snapshot, &read).is_none());
}

fn file_view(file: &Value) -> Value {
    json!({"id": file["id"], "size": file["size"]})
}

// A completed native operation and a failed host file check are different
// facts. Retain the live endpoint and snapshot, never publish the suspect
// bytes or let an older checkpoint stand in for the current revision.
fn live_snapshot<'a>(scope: &Scope, id: &str, reply: &'a Value) -> Option<&'a Value> {
    let target = scope.target.as_ref()?;
    let nested = id.starts_with("call-");
    let cp = if nested { &reply["checkpoint"] } else { reply };
    let snapshot = &reply["afterSnapshot"];
    let source = &cp["sourceState"];
    let objects = snapshot["objects"].as_array()?;
    if scope.mode != "draft"
        || scope.closed
        || target["owned"] != true
        || reply["operationId"] != id
        || reply["sessionKey"] != scope.session_key
        || (!nested && !id.starts_with("export-"))
        || nested
            && (reply["toolOutcome"] != "completed"
                || cp["operationId"] != format!("{id}:checkpoint"))
        || [reply, cp].iter().any(|r| {
            r["outcome"] != "completed"
                || r["target"] != *target
                || r["mode"] != "draft"
                || !r["error"].is_null()
                || r["cancelled"] == true
                || r["outcomeUnknown"] == true
                || r["inspectionFailed"] == true
                || r["writeBlocked"] == true
                || r["checkpointFailed"] == true
                || r["reusedCompletedReceipt"] == true
                || r["resultOmitted"] == true
        })
        || cp["readback"] != reply["readback"]
        || cp["readback"]["verified"] != true
        || cp["readback"]["objectCount"] != objects.len()
        || cp["readback"]["units"] != snapshot["units"]
        || source["pid"] != target["pid"]
        || source["processToken"] != target["processToken"]
        || source["documentId"] != target["documentId"]
        || source["pathPreserved"] != true
        || source["pathBefore"] != ""
        || source["pathAfter"] != ""
        || source["modifiedPreserved"] != true
        || !source["modifiedBefore"].is_boolean()
        || source["modifiedAfter"] != source["modifiedBefore"]
        || snapshot["documentId"] != target["documentId"]
        || snapshot["version"] != 1
        || snapshot["readOnly"] != true
        || snapshot["documentChanged"] != false
        || snapshot["objectCount"] != objects.len()
        // The snapshot describes what exists, not what is deliverable.
        // A failed construction or a layer edit may leave no geometry.
        || !cp["readback"]["objects"].as_array().is_some_and(|rows| rows.len() == objects.len())
        || !snapshot["units"].as_str().is_some_and(valid_id)
        || !snapshot["tolerance"].as_f64().is_some_and(|v| v > 0.0)
        || objects.len() > 5000
        || objects.iter().any(|o| {
            o["valid"] != true || !o["fingerprint"].as_str().is_some_and(|s| !s.is_empty())
        })
    {
        return None;
    }
    Some(snapshot)
}

pub(super) fn retain_live(
    directory: &Path,
    scope: &mut Scope,
    store: &mut Store,
    lease: &mut TargetLease,
    id: &str,
    digest: &str,
    reply: &mut Value,
    error: &CheckpointError,
) -> Result<bool, String> {
    if !matches!(
        error,
        CheckpointError::SizeMismatch { .. } | CheckpointError::HashMismatch
    ) || live_snapshot(scope, id, reply).is_none()
        || matching_draft_origin(scope, store, lease).is_none()
        || !scope
            .pending
            .as_ref()
            .is_some_and(|p| p["operationId"] == id && p["digest"] == digest)
    {
        return Ok(false);
    }
    let (path, file) = checkpoint_file(directory, reply)?;
    if !file["id"].as_str().is_some_and(sha256_id)
        || !file["size"]
            .as_u64()
            .is_some_and(|v| (1..=MAX_MODEL_BYTES).contains(&v))
    {
        return Ok(false);
    }
    let _dirs = paths::lock_revision_parent(path.parent().ok_or(UNKNOWN)?, false)?;
    let mut current = paths::open_result_file(&path)?;
    let Ok(signature) = model_signature(&mut current) else {
        return Ok(false);
    };
    // Preserve the conflicting representation before a later edit can
    // replace working.3dm. This private copy is never a delivery.
    let copy = path.with_file_name(format!("~c{:.20}.3dm", signature.1));
    // File filters may also transform the private backup. Its digest
    // cannot determine whether a completed document operation ran.
    let backup = pinned_copy(&copy, &signature, Some(&mut current));
    let warning = json!({"code":"RHINO_CHECKPOINT_FILE_UNVERIFIED","reportedBytes":file["size"],
        "hostBytes":signature.0,"hostVerified":false,"backupVerified":backup.is_some()});
    reply["checkpointWarning"] = warning;
    reply.as_object_mut().unwrap().remove("files");
    if let Some(cp) = reply["checkpoint"].as_object_mut() {
        cp.remove("files");
        cp.insert("hostVerified".into(), json!(false));
    }
    scope.has_checkpoint = false;
    scope.pending = None;
    store.save(scope, Some((id, digest, Some(reply))))?;
    lease.settle(scope, id)?;
    Ok(true)
}

// Only rebind the living original. Never load an unverified file, adopt
// another document or play back the model's script.
pub(super) fn live_binding(scope: &Scope, store: &Store, lease: &TargetLease) -> Option<Value> {
    if scope.has_checkpoint
        || scope.pending.is_some()
        || lease.store.load().ok()??.pending.is_some()
    {
        return None;
    }
    let (id, reply) = latest_draft_checkpoint(store)?;
    if reply["checkpointWarning"]["hostVerified"] != false {
        return None;
    }
    let spawn = matching_draft_origin(scope, store, lease)?;
    let snapshot = live_snapshot(scope, &id, &reply)?;
    let cp = if id.starts_with("call-") {
        &reply["checkpoint"]
    } else {
        &reply
    };
    Some(
        json!({"action":"bindTarget","target":scope.target,"originSpawn":spawn["birthProof"],
        "savedModelDraft":{"target":scope.target,"snapshot":snapshot,"documentModified":cp["sourceState"]["modifiedAfter"],
        "verifyOnly":true,"recoverMismatchedCheckpoint":true}}),
    )
}

pub(super) fn live_matches(scope: &Scope, proof: &Value, bound: &Value) -> bool {
    matches_original(scope, &proof["snapshot"], &proof["documentModified"], bound).is_some()
}

fn binding_matches(scope: &Scope, snapshot: &Value, bound: &Value) -> Option<()> {
    matches_original(scope, snapshot, &Value::Bool(true), bound)
}

fn matches_original(
    scope: &Scope,
    snapshot: &Value,
    modified: &Value,
    bound: &Value,
) -> Option<()> {
    let target = scope.target.as_ref()?;
    let identity = &bound["identity"];
    target_valid(target, Some(identity), "draft", scope.major).ok()?;
    (bound["outcome"] == "completed"
        && bound["mode"] == "draft"
        && bound["sessionKey"] == scope.session_key
        && bound["target"] == *target
        && bound["birthProof"] == *scope.origin_spawn.as_ref()?
        && bound["error"].is_null()
        && bound["recoveredMismatchedCheckpoint"] == true
        && bound["resumedModelDraft"] == true
        && identity["documentPath"] == ""
        && modified.is_boolean()
        && identity["documentModified"] == *modified
        && identity["objectCount"] == snapshot["objectCount"])
        .then_some(())
}

// A file filter can expose distinct streams to Rhino and the host. It is
// never enough to observe a size delta. Require the exact original digest
// from Rhino on the pinned final path, plus a second independent read of
// the host stream and the full inventory. Only the latter stream is used
// for future native copies, exports and on-disk validation.
fn published_proof(
    scope: &Scope,
    snapshot: &Value,
    cp: &Value,
    bound: &Value,
    current: &mut File,
    signature: &(u64, String),
) -> Option<Value> {
    binding_matches(scope, snapshot, bound)?;
    let native = file_view(&cp["files"][0]);
    if bound["publishedFile"] != native
        || bound["publishedReadback"]["publishedVerified"] != true
        || native["id"] == signature.1
        || !sha256_id(native["id"].as_str()?)
        || !(1..=MAX_MODEL_BYTES).contains(&native["size"].as_u64()?)
        || model_signature(current).ok()? != *signature
    {
        return None;
    }
    let mut proof = cp.clone();
    proof["readback"] = bound["publishedReadback"].clone();
    complete_inventory(scope.target.as_ref()?, snapshot, &proof)?;
    proof["rhinoFileView"] = native;
    proof["files"][0]["size"] = json!(signature.0);
    proof["files"][0]["id"] = json!(signature.1);
    proof["hostFileView"] = file_view(&proof["files"][0]);
    Some(proof)
}

// A later bind may consume an existing pair only. Do not reinterpret a
// changed host file, a missing proof or a different native digest as a new
// representation of the previous save.
pub(super) fn resume_view(cp: &Value, proof: &mut Value) -> Option<()> {
    if cp.get("hostFileView").is_none() && cp.get("rhinoFileView").is_none() {
        return Some(());
    }
    let native = &cp["rhinoFileView"];
    let host = &cp["hostFileView"];
    if *host != file_view(&cp["files"][0])
        || native["id"] == host["id"]
        || !sha256_id(native["id"].as_str()?)
        || *native != file_view(native)
        || !(1..=MAX_MODEL_BYTES).contains(&native["size"].as_u64()?)
        || cp["readback"]["publishedVerified"] != true
    {
        return None;
    }
    complete_inventory(&cp["target"], &proof["snapshot"], cp)?;
    proof["recoverMismatchedCheckpoint"] = json!(true);
    proof["verifyOnly"] = json!(true);
    proof["verifyPublishedFile"] = native.clone();
    Some(())
}

pub(super) fn resume_verified(scope: &Scope, model: &Value, bound: &Value) -> bool {
    if let Some(view) = model.get("verifyPublishedFile") {
        let read = &bound["publishedReadback"];
        return binding_matches(scope, &model["snapshot"], bound).is_some()
            && bound["publishedFile"] == *view
            && read["publishedVerified"] == true
            && full_readback(&bound["target"], &model["snapshot"], read).is_some();
    }
    true
}

// A still-running Rhino can outlive the chat router. For a protected
// checkpoint, resume only through both original views, even on a warm
// connection. Never substitute the latest desktop window or a new session.
pub(super) fn pinned_resume(
    directory: &Path,
    scope: &Scope,
    store: &Store,
    lease: &TargetLease,
) -> Result<Option<(Value, File)>, String> {
    if scope.mode != "draft" || !scope.has_checkpoint || scope.pending.is_some() {
        return Ok(None);
    }
    let paired = store.db.query_row(
        "SELECT coalesce(json_type(receipt,'$.checkpoint.hostFileView'),
                         json_type(receipt,'$.checkpoint.rhinoFileView'),
                         json_type(receipt,'$.hostFileView'),json_type(receipt,'$.rhinoFileView'),
                         (SELECT json_type(value,'$.draftExportDigest') FROM events WHERE operation_id=o.id ORDER BY seq DESC LIMIT 1))
            IS NOT NULL FROM operations o WHERE receipt IS NULL OR json_type(receipt,'$.checkpoint') IS NOT NULL
            OR json_type(receipt,'$.files') IS NOT NULL OR json_type(receipt,'$.beforeSnapshot') IS NOT NULL
            OR id GLOB 'export-*' ORDER BY rowid DESC LIMIT 1",
        [], |row| row.get::<_, bool>(0)).optional().map_err(|_| UNKNOWN)?.unwrap_or(false);
    if !paired {
        return Ok(None);
    }
    let (resume, file) = saved_model_binding(directory, scope, store, lease).ok_or(UNKNOWN)?;
    if !resume["savedModelDraft"]["verifyPublishedFile"].is_object() {
        return Err(UNKNOWN.into());
    }
    Ok(Some((resume, file)))
}

pub(super) async fn resume_pinned(
    app: &AppHandle,
    runtime: &AgentRuntimeState,
    scope: &Scope,
    (request, _file): (Value, File),
) -> Result<Value, String> {
    if !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id) {
        return Err(UNKNOWN.into());
    }
    let bound = send(app, runtime, scope, request.clone()).await?;
    if !resume_verified(scope, &request["savedModelDraft"], &bound)
        || !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id)
    {
        return Err(UNKNOWN.into());
    }
    Ok(bound)
}

// New writes, exports and guarded re-checkpoints can be settled immediately
// despite different file views, with no additional save or model mutation.
pub(super) async fn reconcile_published(
    app: &AppHandle,
    runtime: &AgentRuntimeState,
    directory: &Path,
    scope: &Scope,
    receipt: &mut Value,
) -> Option<File> {
    let target = scope.target.as_ref()?;
    let birth = scope.origin_spawn.as_ref()?;
    let nested = receipt.get("checkpoint").is_some();
    let cp = if nested {
        &receipt["checkpoint"]
    } else {
        &*receipt
    };
    let snapshot = &receipt["afterSnapshot"];
    if scope.mode != "draft"
        || scope.closed
        || receipt["outcome"] != "completed"
        || receipt["target"] != *target
        || receipt["sessionKey"] != scope.session_key
        || cp["outcome"] != "completed"
        || cp["readback"]["publishedVerified"] != true
        || cp["files"] != receipt["files"]
        || cp["readback"] != receipt["readback"]
        || !receipt["error"].is_null()
        || receipt["writeBlocked"] == true
        || receipt["inspectionFailed"] == true
        || receipt["cancelled"] == true
        || cp.get("hostFileView").is_some()
        || cp.get("rhinoFileView").is_some()
        || (nested
            && (receipt["toolOutcome"] != "completed"
                || cp["operationId"] != format!("{}:checkpoint", receipt["operationId"].as_str()?)))
    {
        return None;
    }
    let (path, file) = checkpoint_file(directory, cp).ok()?;
    let _pinned = paths::lock_revision_parent(path.parent()?, false).ok()?;
    let mut current = paths::open_result_file(&path).ok()?;
    let signature = model_signature(&mut current).ok()?;
    if file["size"] == signature.0 && file["id"] == signature.1 {
        return None;
    }
    complete_inventory(target, snapshot, cp)?;
    if !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id) {
        return None;
    }
    if !sha256_id(file["id"].as_str()?) || !(1..=MAX_MODEL_BYTES).contains(&file["size"].as_u64()?)
    {
        return None;
    }
    let request = json!({"action":"bindTarget","target":target,"originSpawn":birth,
        "savedModelDraft":{"target":target,"documentModified":true,"snapshot":snapshot,
        "recoverMismatchedCheckpoint":true,"verifyOnly":true,"verifyPublishedFile":file_view(file)}});
    let bound = send(app, runtime, scope, request).await.ok()?;
    if !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id) {
        return None;
    }
    let proof = published_proof(scope, snapshot, cp, &bound, &mut current, &signature)?;
    if nested {
        receipt["readback"] = proof["readback"].clone();
        receipt["files"] = proof["files"].clone();
        receipt["checkpoint"] = proof;
    } else {
        *receipt = proof;
    }
    Some(current)
}

fn payload(reply: &Value) -> Option<Value> {
    let result = &reply["result"];
    let blocks = result["content"].as_array()?;
    if blocks.len() != 1 || blocks[0]["type"] != "text" || result["isError"] == true {
        return None;
    }
    let body: Value = serde_json::from_str(blocks[0]["text"].as_str()?).ok()?;
    Some(body["payload"].clone())
}

// Legacy context probes may count only visible objects or the whole model.
// Neither probe replaces the complete, ID-checked list required below.
fn inspection(tool: &str, data: &Value, write: &Value) -> bool {
    let after = &write["afterSnapshot"];
    if repair_read(tool, data, after, &mut None) {
        return true;
    }
    if tool != "get_context" {
        return false;
    }
    let mut ids = std::collections::HashSet::new();
    for snapshot in [&write["beforeSnapshot"], after] {
        let Some(objects) = snapshot["objects"].as_array() else {
            return false;
        };
        ids.extend(objects.iter().filter_map(|item| item["id"].as_str()));
    }
    let full = json!({"documentId":after["documentId"],"objectCount":ids.len()});
    repair_read(tool, data, &full, &mut None)
}

// A full enumeration supplies names and IDs only. Geometry for every omitted
// object must already exist in the verified pre-write snapshot.
fn reconstruct(before: &Value, after: &Value, list: &Value) -> Option<(Value, Vec<String>)> {
    let rows = list["objects"].as_array()?;
    if list["truncated"] != false
        || list["count"] != rows.len()
        || rows.len() > 5000
        || before["units"] != after["units"]
        || before["tolerance"] != after["tolerance"]
        || before["documentId"] != after["documentId"]
    {
        return None;
    }
    let mut objects = BTreeMap::new();
    for state in [before, after] {
        let items = state["objects"].as_array()?;
        let mut ids = std::collections::HashSet::new();
        if state["version"] != 1
            || state["readOnly"] != true
            || state["documentChanged"] != false
            || state["objectCount"] != items.len()
            || items.is_empty()
        {
            return None;
        }
        for item in items {
            let id = item["id"].as_str()?;
            if !valid_id(id)
                || !ids.insert(id)
                || item["valid"] != true
                || item["fingerprint"].as_str()?.is_empty()
            {
                return None;
            }
            objects.insert(id.to_owned(), item.clone());
        }
    }
    if rows.len() != objects.len() || rows.len() <= after["objects"].as_array()?.len() {
        return None;
    }
    let mut restored = BTreeMap::new();
    let mut omitted = Vec::new();
    let seen: std::collections::HashSet<_> = after["objects"]
        .as_array()?
        .iter()
        .filter_map(|o| o["id"].as_str())
        .collect();
    for row in rows {
        let id = row["id"].as_str()?;
        let mut entity = objects.remove(id)?;
        if row["type"] != entity["type"] || !row["name"].is_string() {
            return None;
        }
        if !seen.contains(id) {
            omitted.push(id.to_owned());
            entity["name"] = row["name"].clone();
        } else if row["name"] != entity["name"] {
            return None;
        }
        restored.insert(id, entity);
    }
    let mut expected = after.clone();
    expected["objectCount"] = json!(rows.len());
    expected["objects"] = Value::Array(restored.into_values().collect());
    Some((expected, omitted))
}

fn reconciles(expected: &Value, omitted: &[String], live: &Value) -> bool {
    let mut state = live.clone();
    let Some(items) = state["objects"].as_array_mut() else {
        return false;
    };
    for (index, item) in items.iter_mut().enumerate() {
        if item["id"]
            .as_str()
            .is_some_and(|id| omitted.iter().any(|k| k == id))
        {
            for field in ["visible", "hidden", "locked"] {
                if !item[field].is_boolean() {
                    return false;
                }
                item[field] = expected["objects"][index][field].clone();
            }
        }
    }
    state == *expected
}

fn native_completion(receipt: &Value) -> Option<Value> {
    let mut original = receipt.clone();
    original.as_object_mut()?.remove("error");
    original.as_object_mut()?.remove("adapterOutcome");
    original["outcome"] = json!("completed");
    original["checkpoint"]["outcome"] = json!("completed");
    Some(original)
}

impl Plan {
    pub(super) fn load(
        directory: &Path,
        scope: &Scope,
        store: &Store,
        lease: &TargetLease,
    ) -> Option<Self> {
        let spawn = matching_draft_origin(scope, store, lease)?;
        let target = &spawn["target"];
        let pending = scope.pending.as_ref()?;
        let owner = lease.store.load().ok()??.pending?;
        let id = pending["operationId"].as_str()?;
        let digest = pending["digest"].as_str()?;
        if pending["action"] != "checkpoint"
            || owner["action"] != "call"
            || owner["operationId"] != id
            || owner["digest"] != digest
            || owner["name"] != pending["name"]
            || !matches!(pending["name"].as_str()?, "run_python" | "run_csharp")
        {
            return None;
        }

        let mut query = store.db.prepare(
            "SELECT o.id,o.digest,o.receipt,
                (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq LIMIT 1),
                (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq DESC LIMIT 1)
             FROM operations o WHERE o.rowid >= (SELECT rowid FROM operations WHERE id=?1) ORDER BY o.rowid"
        ).ok()?;
        let mut rows = query.query([id]).ok()?;
        let mut receipt = None;
        let mut list = None;
        while let Some(row) = rows.next().ok()? {
            let op: String = row.get(0).ok()?;
            let key: String = row.get(1).ok()?;
            let raw: String = row.get(2).ok()?;
            let first: Value = serde_json::from_str(&row.get::<_, String>(3).ok()?).ok()?;
            let last: Value = serde_json::from_str(&row.get::<_, String>(4).ok()?).ok()?;
            let data: Value = serde_json::from_str(&raw).ok()?;
            if first["outcome"] != "pending"
                || first["digest"] != key
                || last["digest"] != key
                || last["receiptSha256"] != hash(&raw)
                || last["outcome"] != data["outcome"]
                || data["target"] != *target
                || data["operationId"] != op
                || data["mode"] != "draft"
                || data["sessionKey"] != scope.session_key
                || data["cancelled"] == true
                || data["outcomeUnknown"] == true
                || data["inspectionFailed"] == true
                || data["writeBlocked"] == true
            {
                return None;
            }
            if op == id {
                let cp = &data["checkpoint"];
                if key != digest
                    || first["tool"] != pending["name"]
                    || data["outcome"] != "unknown"
                    || data["adapterOutcome"] != "completed"
                    || data["toolOutcome"] != "completed"
                    || data["error"]["code"] != "RHINO_CHECKPOINT_UNCONFIRMED"
                    || data["afterSnapshot"]["documentId"] != target["documentId"]
                    || cp["outcome"] != "unknown"
                    || cp["target"] != *target
                    || cp["operationId"] != format!("{id}:checkpoint")
                    || cp["checkpointFailed"] == true && !payload(&data)?["error"].is_null()
                {
                    return None;
                }
                receipt = Some(data);
            } else {
                let name = first["tool"].as_str()?;
                if data["outcome"] != "completed" || !inspection(name, &data, receipt.as_ref()?) {
                    return None;
                }
                if name == "list_objects" {
                    list = Some(payload(&data)?);
                }
            }
        }
        let receipt = receipt?;
        let cp = &receipt["checkpoint"];
        if cp["checkpointFailed"] != true {
            if receipt["files"] != cp["files"]
                || receipt["readback"] != cp["readback"]
                || receipt["resultOmitted"] == true
                || receipt["reusedCompletedReceipt"] == true
                || lease.store.load().ok()??.has_checkpoint != scope.has_checkpoint
                || spawn["birthProof"]["v"] != 1
                || receipt["beforeSnapshot"]["documentId"] != target["documentId"]
            {
                return None;
            }
            original_completion(store, id, digest)?;
            let expected = receipt["afterSnapshot"].clone();
            if complete_inventory(target, &expected, cp).is_none() {
                // Older clients put a completed script in quarantine when
                // comparing the file failed. Only the live model may resume.
                let original = native_completion(&receipt)?;
                live_snapshot(scope, id, &original)?;
            }
            let (files, recovery) = RecoveryFiles::size_mismatch(directory, pending, &receipt)?;
            return Some(Self {
                id: id.into(),
                digest: digest.into(),
                receipt,
                expected,
                recovery,
                files,
            });
        }
        if !scope.has_checkpoint
            || cp["error"]["code"] != "RHINO_MCP_CHECKPOINT_FAILED"
            || payload(cp)?["message"]
                != "Checkpoint units or object count changed during readback."
        {
            return None;
        }
        let prev: String = store.db.query_row(
            "SELECT receipt FROM operations WHERE rowid < (SELECT rowid FROM operations WHERE id=?1)
             AND (receipt IS NULL OR json_type(receipt,'$.beforeSnapshot') IS NOT NULL OR json_type(receipt,'$.files') IS NOT NULL)
             ORDER BY rowid DESC LIMIT 1", [id], |row| row.get(0)).ok()?;
        let prior: Value = serde_json::from_str(&prev).ok()?;
        if prior["target"] != *target
            || prior["outcome"] != "completed"
            || prior["sessionKey"] != scope.session_key
            || prior["afterSnapshot"] != receipt["beforeSnapshot"]
        {
            return None;
        }
        let (expected, omitted) = reconstruct(
            &receipt["beforeSnapshot"],
            &receipt["afterSnapshot"],
            &list?,
        )?;
        let files = RecoveryFiles::prepare(directory, id, digest, &prior)?;
        Some(Self {
            id: id.into(),
            digest: digest.into(),
            receipt,
            expected,
            recovery: Recovery::Omitted(omitted),
            files,
        })
    }

    pub(super) fn size_mismatch(&self) -> bool {
        matches!(self.recovery, Recovery::Size { .. })
    }

    pub(super) fn resume_live_only(
        &mut self,
        directory: &Path,
        scope: &mut Scope,
        store: &mut Store,
        lease: &mut TargetLease,
        bound: &Value,
    ) -> Result<bool, String> {
        let Recovery::Size { same_hash, .. } = &self.recovery else {
            return Ok(false);
        };
        let may_reconcile_file =
            *same_hash || self.receipt["readback"]["publishedVerified"] != true;
        if (may_reconcile_file && !self.live_only())
            || bound.get("publishedFile").is_some()
            || bound.get("publishedReadback").is_some()
            || matches_original(
                scope,
                &self.expected,
                &self.receipt["checkpoint"]["sourceState"]["modifiedAfter"],
                bound,
            )
            .is_none()
        {
            return Ok(false);
        }
        let mut original = native_completion(&self.receipt).ok_or(UNKNOWN)?;
        let problem = check_checkpoint(directory, &original)
            .err()
            .ok_or(UNKNOWN)?;
        if !retain_live(
            directory,
            scope,
            store,
            lease,
            &self.id,
            &self.digest,
            &mut original,
            &problem,
        )? {
            return Err(UNKNOWN.into());
        }
        Ok(true)
    }

    fn live_only(&self) -> bool {
        complete_inventory(
            &self.receipt["target"],
            &self.expected,
            &self.receipt["checkpoint"],
        )
        .is_none()
            || !payload(&self.receipt).is_some_and(|p| p.is_object() && p["error"].is_null())
    }

    pub(super) fn binding(&self, scope: &Scope) -> Value {
        let mut proof =
            json!({"target":scope.target,"documentModified":true,"snapshot":self.expected});
        match &self.recovery {
            Recovery::Omitted(ids) => proof["legacyOmittedIds"] = json!(ids),
            Recovery::Size { same_hash, .. } => {
                proof["recoverMismatchedCheckpoint"] = json!(true);
                proof["documentModified"] =
                    self.receipt["checkpoint"]["sourceState"]["modifiedAfter"].clone();
                let live_only = self.live_only();
                if live_only || *same_hash || self.receipt["readback"]["publishedVerified"] == true
                {
                    proof["verifyOnly"] = json!(true);
                }
                if !*same_hash && !live_only {
                    proof["verifyPublishedFile"] = file_view(&self.receipt["files"][0]);
                }
            }
        }
        json!({"action":"bindTarget","target":scope.target,"originSpawn":scope.origin_spawn,"savedModelDraft":proof})
    }

    pub(super) fn checkpoint(
        &mut self,
        directory: &Path,
        scope: &Scope,
        bound: &Value,
    ) -> Option<Step> {
        let identity = &bound["identity"];
        if self.size_mismatch() && self.live_only()
            || bound["outcome"] != "completed"
            || bound["resumedModelDraft"] != true
            || bound.get("target") != scope.target.as_ref()
            || scope.origin_spawn.as_ref() != bound.get("birthProof")
            || identity["objectCount"] != self.expected["objectCount"]
            || identity["documentPath"] != ""
            || identity["documentModified"] != true
        {
            return None;
        }
        let mut request = json!({"action":"checkpoint","target":scope.target,"operationId":format!("{}:checkpoint",self.id)});
        if let Recovery::Size {
            signature,
            same_hash,
        } = &self.recovery
        {
            binding_matches(scope, &self.expected, bound)?;
            complete_inventory(
                &self.receipt["target"],
                &self.expected,
                &self.receipt["checkpoint"],
            )?;
            if !*same_hash
                && (bound.get("publishedFile").is_some()
                    || bound.get("publishedReadback").is_some())
            {
                let mut proof = published_proof(
                    scope,
                    &self.expected,
                    &self.receipt["checkpoint"],
                    bound,
                    self.files.current.as_mut()?,
                    signature,
                )?;
                proof["outcome"] = json!("completed");
                proof["sessionKey"] = json!(scope.session_key);
                proof["afterSnapshot"] = self.expected.clone();
                return Some(Step::Verified(proof));
            }
            if *same_hash {
                // The original digest covers every byte. Correct only the
                // inconsistent length and retain the file lock through commit.
                let mut proof = self.receipt["checkpoint"].clone();
                proof["files"][0]["size"] = json!(signature.0);
                proof["outcome"] = json!("completed");
                proof["sessionKey"] = json!(scope.session_key);
                proof["afterSnapshot"] = self.expected.clone();
                return Some(Step::Verified(proof));
            }
            // Conflicting bytes are never promoted. Keep an immutable,
            // independently verified copy before permitting a guarded save.
            let copy = directory
                .join("workpiece")
                .join(format!("~c{:.20}.3dm", signature.1));
            self.files
                ._pinned
                .push(pinned_copy(&copy, signature, self.files.current.as_mut())?);
            request["recoverMismatchedCheckpoint"] = json!(true);
        }
        // Keep the parent and immutable copies pinned through settle, releasing
        // only the workpiece which the native save needs to replace.
        drop(self.files.current.take());
        Some(Step::Save(request))
    }

    pub(super) fn settle(
        mut self,
        directory: &Path,
        scope: &mut Scope,
        store: &mut Store,
        lease: &mut TargetLease,
        saved: Value,
    ) -> Result<(), String> {
        let source = &saved["sourceState"];
        let target = &self.receipt["target"];
        let (omitted, resaved) = match &self.recovery {
            Recovery::Omitted(ids) => (ids.as_slice(), true),
            Recovery::Size {
                signature,
                same_hash,
            } => {
                let resaved = self.files.current.is_none();
                if complete_inventory(target, &self.expected, &saved).is_none()
                    || resaved
                        && (*same_hash
                            || saved["recoveredMismatchedCheckpoint"] != true
                            || saved["readback"]["publishedVerified"] != true)
                    || !resaved
                        && (saved["files"][0]["id"] != signature.1
                            || saved["files"][0]["size"] != signature.0
                            || !*same_hash
                                && (saved["rhinoFileView"] != file_view(&self.receipt["files"][0])
                                    || saved["hostFileView"] != file_view(&saved["files"][0])
                                    || saved["readback"]["publishedVerified"] != true))
                {
                    return Err(UNKNOWN.into());
                }
                (&[][..], resaved)
            }
        };
        if saved["outcome"] != "completed"
            || saved["target"] != *target
            || saved["mode"] != "draft"
            || saved["operationId"] != format!("{}:checkpoint", self.id)
            || saved["sessionKey"] != scope.session_key
            || !saved["error"].is_null()
            || saved["checkpointFailed"] == true
            || saved["cancelled"] == true
            || source["pid"] != target["pid"]
            || source["documentId"] != target["documentId"]
            || source["processToken"] != target["processToken"]
            || source["pathBefore"] != ""
            || source["pathAfter"] != ""
            || source["pathPreserved"] != true
            || source["modifiedPreserved"] != true
            || source["modifiedBefore"] != true
            || source["modifiedAfter"] != true
            || saved["readback"]["objectCount"] != self.expected["objectCount"]
            || saved["readback"]["units"] != self.expected["units"]
            || !reconciles(&self.expected, omitted, &saved["afterSnapshot"])
        {
            return Err(UNKNOWN.into());
        }
        let _file = verify_checkpoint(directory, &saved)?;
        let receipt = &mut self.receipt;
        receipt["checkpointReconciliation"] = json!({"priorError":receipt["error"],"priorCheckpoint":receipt["checkpoint"],
            "priorSnapshot":receipt["afterSnapshot"],"originalPending":scope.pending,"saved":resaved,"replayed":false});
        if let Recovery::Size {
            signature,
            same_hash,
        } = &self.recovery
        {
            receipt["checkpointReconciliation"]["sizeMismatch"] = json!({
                "originalBytes":signature.0,"originalSha256":signature.1,"sameDigest":same_hash
            });
        }
        receipt.as_object_mut().ok_or(UNKNOWN)?.remove("error");
        receipt["outcome"] = json!("completed");
        for key in ["readback", "files", "afterSnapshot"] {
            receipt[key] = saved[key].clone();
        }
        receipt["checkpoint"] = saved;
        scope.has_checkpoint = true;
        scope.pending = None;
        store.save(scope, Some((&self.id, &self.digest, Some(receipt))))?;
        lease.settle(scope, &self.id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workpiece(dir: &Path) -> (PathBuf, Value) {
        let working = dir.join("workpiece/working.3dm");
        fs::create_dir(working.parent().unwrap()).unwrap();
        let bytes = b"previous valid model";
        fs::write(&working, bytes).unwrap();
        let proof = json!({"readback":{"verified":true},
            "files":[{"format":"3dm","id":hash(bytes),"size":bytes.len(),"path":working}]});
        (working, proof)
    }

    #[test]
    fn interrupted_checkpoint_keeps_both_copies_without_promoting_either() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let (working, prior) = workpiece(dir);
        let prepare = || RecoveryFiles::prepare(dir, "op", "digest", &prior);
        let mut first = prepare().unwrap();
        assert!(OpenOptions::new().write(true).open(&working).is_err());
        drop(first.current.take());
        fs::write(&working, b"uncommitted attempt").unwrap();
        drop(first);
        assert!(verify_checkpoint(dir, &prior).is_err());
        assert!(RecoveryFiles::prepare(dir, "different", "digest", &prior).is_none());
        assert!(RecoveryFiles::prepare(dir, "op", "changed", &prior).is_none());
        let mut next = prepare().unwrap();
        drop(next.current.take());
        fs::write(&working, b"retry after a crash").unwrap();
        let mut retained = Vec::new();
        for entry in fs::read_dir(working.parent().unwrap()).unwrap() {
            let path = entry.unwrap().path();
            if path != working {
                assert!(OpenOptions::new().write(true).open(&path).is_err());
                retained.push(fs::read(path).unwrap());
            }
        }
        retained.sort();
        assert_eq!(
            retained,
            [
                b"previous valid model".to_vec(),
                b"uncommitted attempt".to_vec()
            ]
        );
        assert_eq!(fs::read(&working).unwrap(), b"retry after a crash");
        drop(next);
        fs::remove_file(&working).unwrap();
        assert!(prepare().is_some());
    }

    #[test]
    fn refuses_substitution_collisions_and_links_without_overwriting() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let (working, prior) = workpiece(dir);
        let prepare = || RecoveryFiles::prepare(dir, "op", "digest", &prior);
        fs::write(&working, b"unexpected new model").unwrap();
        assert!(prepare().is_none());
        assert_eq!(fs::read(&working).unwrap(), b"unexpected new model");
        fs::write(&working, b"previous valid model").unwrap();
        drop(prepare().unwrap());
        let previous = fs::read_dir(working.parent().unwrap())
            .unwrap()
            .map(|item| item.unwrap().path())
            .find(|p| p != &working)
            .unwrap();
        fs::write(&previous, b"previous wrong model").unwrap();
        assert!(prepare().is_none());
        assert_eq!(fs::read(&previous).unwrap(), b"previous wrong model");
        let external = dir.join("external.3dm");
        fs::write(&external, b"previous valid model").unwrap();
        fs::remove_file(&previous).unwrap();
        fs::hard_link(&external, &previous).unwrap();
        assert!(prepare().is_none());
        fs::remove_file(&previous).unwrap();
        drop(prepare().unwrap());
        fs::remove_file(&working).unwrap();
        fs::hard_link(&external, &working).unwrap();
        assert!(prepare().is_none());
        assert_eq!(fs::read(&external).unwrap(), b"previous valid model");
    }

    #[test]
    fn context_accepts_visible_and_complete_counts_only_on_the_pinned_doc() {
        let (before, after, _) = fixture();
        let write = json!({"beforeSnapshot":before,"afterSnapshot":after});
        let context = |id, count| {
            let body = json!({"payload":{"document":{"objectCount":count,"documentId":id}}});
            json!({"result":{"content":[{"type":"text","text":body.to_string()}]}})
        };
        assert!(inspection("get_context", &context(22, 1), &write));
        assert!(inspection("get_context", &context(22, 2), &write));
        assert!(!inspection("get_context", &context(22, 3), &write));
        assert!(!inspection("get_context", &context(23, 2), &write));
        assert!(!inspection("run_python", &context(22, 2), &write));
        let mut failed = context(22, 2);
        failed["inspectionFailed"] = json!(true);
        assert!(!inspection("get_context", &failed, &write));
    }

    fn fixture() -> (Value, Value, Value) {
        let state = |key: &str| {
            json!({
                "version":1,"readOnly":true,"documentChanged":false,"units":"Millimeters",
                "tolerance":0.01,"documentId":22,"objectCount":1,
                "objects":[{"id":key,"valid":true,"fingerprint":format!("geometry-{key}"),
                    "name":key,"type":"Mesh","visible":true,"hidden":false,"locked":false}]
            })
        };
        (
            state("previous"),
            state("added"),
            json!({
                "count":2,"truncated":false,
                "objects":[{"id":"previous","name":"kept","type":"Mesh"},{"id":"added","name":"added","type":"Mesh"}]
            }),
        )
    }

    #[test]
    fn restores_known_geometry_only_and_accepts_visibility_changes_only_on_omitted_objects() {
        let (before, after, list) = fixture();
        let (expected, omitted) = reconstruct(&before, &after, &list).unwrap();
        assert_eq!(omitted, ["previous"]);
        assert_eq!(expected["objects"][1]["name"], "kept");
        assert_eq!(expected["objects"][1]["fingerprint"], "geometry-previous");
        let mut live = expected.clone();
        live["objects"][1]["hidden"] = json!(true);
        assert!(reconciles(&expected, &omitted, &live));
        for (pointer, replacement) in [
            ("/objects/0/hidden", json!(true)),
            ("/objects/1/hidden", Value::Null),
            ("/objects/1/id", json!("substitute")),
            ("/objects/1/fingerprint", json!("changed")),
            ("/objects/1/name", json!("unexpected")),
            ("/documentId", json!(23)),
            ("/tolerance", json!(0.001)),
        ] {
            let mut changed = live.clone();
            *changed.pointer_mut(pointer).unwrap() = replacement;
            assert!(!reconciles(&expected, &omitted, &changed), "{pointer}");
        }
    }

    #[test]
    fn rejects_incomplete_repeated_and_foreign_rows_or_a_mismatched_snapshot() {
        let (before, after, list) = fixture();
        for (pointer, replacement) in [
            ("/truncated", json!(true)),
            ("/objects/0/id", json!("foreign")),
            ("/objects/0/id", json!("added")),
            ("/objects/0/type", json!("Brep")),
            ("/objects/1/name", json!("edited")),
            ("/count", json!(1)),
        ] {
            let mut other = list.clone();
            *other.pointer_mut(pointer).unwrap() = replacement;
            assert!(reconstruct(&before, &after, &other).is_none(), "{pointer}");
        }
        for (pointer, replacement) in [
            ("/units", json!("Meters")),
            ("/tolerance", json!(0.1)),
            ("/documentId", json!(25)),
            ("/documentChanged", json!(true)),
            ("/objects/0/valid", json!(false)),
            ("/objects/0/fingerprint", json!("")),
        ] {
            let mut other = before.clone();
            *other.pointer_mut(pointer).unwrap() = replacement;
            assert!(reconstruct(&other, &after, &list).is_none(), "{pointer}");
        }
        assert!(reconstruct(&before, &before, &list).is_none());
    }
}
