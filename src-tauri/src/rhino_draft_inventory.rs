// A write can finish before an old visible-only enumeration rejects the saved
// archive. Reconcile only this case. Never invoke the original modeling tool.
use super::*;
use std::collections::BTreeMap;

pub(super) struct Plan {
    id: String,
    digest: String,
    receipt: Value,
    expected: Value,
    omitted: Vec<String>,
    files: RecoveryFiles,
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

impl Plan {
    pub(super) fn load(
        directory: &Path,
        scope: &Scope,
        store: &Store,
        lease: &TargetLease,
    ) -> Option<Self> {
        let spawn = draft_origin(scope, store, lease)?;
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
                    || cp["checkpointFailed"] != true
                    || cp["target"] != *target
                    || cp["operationId"] != format!("{id}:checkpoint")
                    || cp["error"]["code"] != "RHINO_MCP_CHECKPOINT_FAILED"
                    || payload(cp)?["message"]
                        != "Checkpoint units or object count changed during readback."
                    || !payload(&data)?["error"].is_null()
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
            omitted,
            files,
        })
    }

    pub(super) fn binding(&self, scope: &Scope) -> Value {
        json!({"action":"bindTarget","target":scope.target,"originSpawn":scope.origin_spawn,
            "savedModelDraft":{"target":scope.target,"documentModified":true,"snapshot":self.expected,
                "legacyOmittedIds":self.omitted}})
    }

    pub(super) fn checkpoint(&mut self, scope: &Scope, bound: &Value) -> Option<Value> {
        let identity = &bound["identity"];
        if bound["outcome"] != "completed"
            || bound["resumedModelDraft"] != true
            || bound.get("target") != scope.target.as_ref()
            || scope.origin_spawn.as_ref() != bound.get("birthProof")
            || identity["objectCount"] != self.expected["objectCount"]
            || identity["documentPath"] != ""
            || identity["documentModified"] != true
        {
            return None;
        }
        // Keep the parent and immutable copies pinned through settle, releasing
        // only the workpiece which the native save needs to replace.
        drop(self.files.current.take());
        Some(
            json!({"action":"checkpoint","target":scope.target,"operationId":format!("{}:checkpoint",self.id)}),
        )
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
            || !reconciles(&self.expected, &self.omitted, &saved["afterSnapshot"])
        {
            return Err(UNKNOWN.into());
        }
        let _file = verify_checkpoint(directory, &saved)?;
        let receipt = &mut self.receipt;
        receipt["checkpointReconciliation"] = json!({"priorError":receipt["error"],"priorCheckpoint":receipt["checkpoint"],
            "priorSnapshot":receipt["afterSnapshot"],"originalPending":scope.pending,"saved":true,"replayed":false});
        receipt.as_object_mut().ok_or(UNKNOWN)?.remove("error");
        receipt["outcome"] = json!("completed");
        for key in ["readback", "files", "afterSnapshot"] {
            receipt[key] = saved[key].clone();
        }
        receipt["checkpoint"] = saved;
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
