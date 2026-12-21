// Read-only evidence for a user asking what happened to an existing model.
// No Tool arguments, paths, terminal text, or reusable binding credentials leave Rust.
use super::*;
use std::collections::HashSet;

pub(super) fn read(
    scope: Scope,
    db: &Connection,
    directory: &Path,
    account: &str,
    conversation: &str,
    workspace: &str,
    key: &str,
) -> Result<(Scope, Value), String> {
    if scope.version != 1
        || scope.account_id != account
        || scope.conversation_id != conversation
        || scope.workspace_id != workspace
        || scope.session_key != key
        || !matches!(scope.mode.as_str(), "draft" | "live")
        || !matches!(scope.major, 8 | 9)
    {
        return Err("Rhino 会话所有者或绑定不匹配".into());
    }
    let target = scope.target.as_ref().ok_or("此会话尚未绑定 Rhino 文档")?;
    target_valid(target, None, &scope.mode, scope.major)?;
    let checkpoint = scope.mode == "draft"
        && scope
            .pending
            .as_ref()
            .is_some_and(|p| p["action"] == "checkpoint");
    let mut facts = json!({
        "mode":scope.mode,
        "pending":scope.pending.is_some(),
        "hasExistingRevision":scope.has_checkpoint,
        "checkpointUnconfirmed":checkpoint,
    });
    if checkpoint {
        // A corrupt or older journal can never turn into a count of zero.
        let _ = record_checkpoint(db, directory, &scope, target, &mut facts);
    }
    Ok((scope, facts))
}

pub(super) fn identity_request(scope: &Scope) -> Option<Value> {
    if scope.closed
        || scope
            .pending
            .as_ref()
            .is_some_and(|p| p["action"] != "checkpoint")
    {
        return None;
    }
    let target = scope.target.as_ref()?;
    let mut pinned = json!({});
    for field in [
        "transport",
        "slotId",
        "pid",
        "port",
        "documentId",
        "processToken",
        "owned",
        "version",
    ] {
        pinned[field] = target[field].clone();
    }
    (pinned == *target).then(|| json!({"action":"identity","target":pinned}))
}

pub(super) fn record_identity(scope: &Scope, reply: &Value, facts: &mut Value) {
    let Some(target) = scope.target.as_ref() else {
        return;
    };
    let identity = &reply["identity"];
    if reply["outcome"] == "completed"
        && reply["sessionKey"] == scope.session_key
        && reply["mode"] == scope.mode
        && reply["target"] == *target
        && reply["error"].is_null()
        && reply["cancelled"] != true
        && identity["processToken"] == target["processToken"]
        && target_valid(target, Some(identity), &scope.mode, scope.major).is_ok()
    {
        facts["liveObjectCount"] = identity["objectCount"].clone();
    }
}

fn inventory_count(inventory: &Value) -> Option<usize> {
    let objects = inventory["objects"].as_array()?;
    if inventory["objectCount"] != objects.len() || objects.len() > 5000 {
        return None;
    }
    let mut ids = HashSet::new();
    for item in objects {
        if !ids.insert(item["id"].as_str().filter(|id| valid_id(id))?) {
            return None;
        }
    }
    Some(objects.len())
}

fn record_checkpoint(
    db: &Connection,
    directory: &Path,
    scope: &Scope,
    target: &Value,
    facts: &mut Value,
) -> Option<()> {
    let pending = scope.pending.as_ref()?;
    let id = pending["operationId"].as_str()?.strip_prefix("call-")?;
    let digest = pending["digest"].as_str()?;
    if ![id, digest]
        .iter()
        .all(|value| value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return None;
    }
    let id = pending["operationId"].as_str()?;
    // Follow only this pending operation, including when a later read-only
    // diagnostic is the most recent row. Verify the final journal commitment.
    let (raw, event): (String, String) = db.query_row(
        "SELECT receipt, (SELECT value FROM events WHERE operation_id=o.id ORDER BY seq DESC LIMIT 1)
         FROM operations o WHERE id=?1 AND digest=?2 AND length(CAST(receipt AS BLOB)) BETWEEN 1 AND ?3",
        params![id, digest, MAX_RECEIPT as i64], |row| Ok((row.get(0)?, row.get(1)?)),
    ).ok()?;
    let event: Value = serde_json::from_str(&event).ok()?;
    if event["digest"] != digest
        || event["receiptSha256"] != hash(&raw)
        || event["outcome"] != "unknown"
    {
        return None;
    }
    let reply: Value = serde_json::from_str(&raw).ok()?;
    if reply["operationId"] != id
        || reply["sessionKey"] != scope.session_key
        || reply["mode"] != "draft"
        || reply["target"] != *target
        || reply["outcome"] != "unknown"
        || reply["adapterOutcome"] != "completed"
        || reply["toolOutcome"] != "completed"
        || reply["inspectionFailed"] == true
        || reply["writeBlocked"] == true
        || reply["cancelled"] == true
        || reply["error"]["code"] != "RHINO_CHECKPOINT_UNCONFIRMED"
    {
        return None;
    }
    let before = &reply["beforeSnapshot"];
    let after = &reply["afterSnapshot"];
    for snapshot in [before, after] {
        if snapshot["version"] != 1
            || snapshot["readOnly"] != true
            || snapshot["documentChanged"] != false
            || snapshot["documentId"] != target["documentId"]
        {
            return None;
        }
    }
    let cp = &reply["checkpoint"];
    let source = &cp["sourceState"];
    let readback = &cp["readback"];
    let verified = cp["operationId"] == format!("{id}:checkpoint")
        && cp["outcome"] == "unknown"
        && cp["mode"] == "draft"
        && cp["target"] == *target
        && cp["error"].is_null()
        && cp["checkpointFailed"] != true
        && source["pid"] == target["pid"]
        && source["processToken"] == target["processToken"]
        && source["documentId"] == target["documentId"]
        && readback["verified"] == true
        && *readback == reply["readback"];
    // The archive and the viewport can have different object counts. Neither
    // count authorizes a save, a successful delivery, or a second write.
    let counts = (inventory_count(before)?, inventory_count(after)?);
    facts["beforeObjectCount"] = json!(counts.0);
    facts["afterObjectCount"] = json!(counts.1);
    if !verified {
        return None;
    }
    facts["readbackObjectCount"] = json!(inventory_count(readback)?);
    // Do not follow a path from a receipt. checkpoint_file requires the exact
    // private workpiece of this scope, and check_checkpoint pins the opened file.
    if scope.closed || cp["files"] != reply["files"] {
        return None;
    }
    checkpoint_file(directory, &reply).ok()?;
    let state = match check_checkpoint(directory, &reply) {
        Ok(_) => "matches",
        Err(CheckpointError::Empty) => "empty",
        Err(CheckpointError::Oversize(_)) => "oversize",
        Err(CheckpointError::InvalidSize(_)) => "invalid_size",
        Err(CheckpointError::SizeMismatch { actual, reported }) => {
            // The actual length was bounded by MAX_MODEL_BYTES. Never round a
            // larger-than-safe receipt number in the WebView.
            if reported <= (1_u64 << 53) - 1 {
                facts["actualBytes"] = json!(actual);
                facts["reportedBytes"] = json!(reported);
            }
            "size_mismatch"
        }
        Err(CheckpointError::HashMismatch) => "hash_mismatch",
        Err(CheckpointError::Unavailable(_)) => "unavailable",
    };
    facts["fileState"] = json!(state);
    Some(())
}
