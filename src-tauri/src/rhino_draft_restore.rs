// A verified saved draft survives the router that created it. Every restore
// has its own journal, process, workpiece and grant. The root journal selects
// it only after the new document has passed the entire checkpoint protocol.
use super::*;

const MISSING: &str = "RHINO_RESTORE_UNAVAILABLE: 原 Rhino 已退出，未能核实这段对话的最新 3DM，原文件已保留，未重新建模。";
const INVALID: &str = "RHINO_RESTORE_UNVERIFIED: 恢复副本与原模型的对象或几何核对未通过，原文件已保留，未执行本次修改。";

pub(super) fn selected(root: &Path, base: &str) -> Result<(PathBuf, String), String> {
    let nonce = read_directory(root, |_, db| -> rusqlite::Result<Option<String>> {
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='draft_revision')",[],|r| r.get::<_,bool>(0))? {
            return Ok(None);
        }
        db.query_row("SELECT nonce FROM draft_revision WHERE id=1", [], |row| {
            row.get(0)
        })
        .map(Some)
    })?
    .transpose()
    .map_err(|_| MISSING)?
    .flatten();
    let Some(nonce) = nonce else {
        return Ok((root.into(), base.into()));
    };
    if nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(MISSING.into());
    }
    let key = revision_key(base, &nonce);
    let path = root.with_file_name(&key);
    let current = inspect_directory(&path)?.ok_or(MISSING)?;
    if current.session_key != key || current.mode != "draft" || current.target.is_none() {
        return Err(MISSING.into());
    }
    Ok((path, key))
}

fn revision_key(base: &str, nonce: &str) -> String {
    hash(format!("rhino-draft-revision-v1\0{base}\0{nonce}"))
}

fn select(root: &mut Store, nonce: &str) -> Result<(), String> {
    let tx = root.db.transaction().map_err(|e| e.to_string())?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS draft_revision (id INTEGER PRIMARY KEY CHECK(id=1), nonce TEXT NOT NULL);")
        .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT OR REPLACE INTO draft_revision VALUES(1,?1)",
        [nonce],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

// A minimized window, a stale port or access denied is not an exit. A reused
// PID belongs to another process and is never contacted.
pub(super) fn exited(target: &Value) -> bool {
    use winapi::shared::{minwindef::FILETIME, winerror::ERROR_INVALID_PARAMETER};
    use winapi::um::{
        handleapi::CloseHandle,
        processthreadsapi::{GetExitCodeProcess, GetProcessTimes, OpenProcess},
        winnt::PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let Some(pid) = target["pid"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .filter(|&p| p > 0)
    else {
        return false;
    };
    let Some(token) = target["processToken"]
        .as_str()
        .and_then(|t| t.parse::<u64>().ok())
    else {
        return false;
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return std::io::Error::last_os_error().raw_os_error()
                == Some(ERROR_INVALID_PARAMETER as i32);
        }
        let mut code = 0;
        let mut times = [FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        }; 4];
        let ended = GetExitCodeProcess(handle, &mut code) != 0 && code != 259;
        let read = GetProcessTimes(
            handle,
            &mut times[0],
            &mut times[1],
            &mut times[2],
            &mut times[3],
        ) != 0;
        CloseHandle(handle);
        let start = ((times[0].dwHighDateTime as u64) << 32) | times[0].dwLowDateTime as u64;
        // Compare .NET UtcTicks with Windows FILETIME (100 ns since 1601).
        ended
            || (read
                && start > 0
                && start
                    .checked_add(504_911_232_000_000_000)
                    .is_some_and(|v| v != token))
    }
}

// Rhino recomputes tight bounds on 3DM import. Require the exact geometry
// CRC and topology, allowing only sub-tolerance drift of the six extrema.
fn same_fingerprint(a: &Value, b: &Value, tolerance: f64) -> bool {
    let (Some(left), Some(right)) = (a["fingerprint"].as_str(), b["fingerprint"].as_str()) else {
        return false;
    };
    if left == right {
        return !left.is_empty();
    }
    let (Ok(mut x), Ok(mut y)) = (
        serde_json::from_str::<Value>(left),
        serde_json::from_str::<Value>(right),
    ) else {
        return false;
    };
    if !x["dataCrc"].as_str().is_some_and(|v| !v.is_empty()) || x["dataCrc"] != y["dataCrc"] {
        return false;
    }
    for key in ["min", "max"] {
        let (Some(p), Some(q)) = (x[key].as_array(), y[key].as_array()) else {
            return false;
        };
        if p.len() != 3
            || q.len() != 3
            || !p.iter().zip(q).all(|(a, b)| {
                a.as_f64()
                    .zip(b.as_f64())
                    .is_some_and(|(a, b)| (a - b).abs() <= tolerance.min(1.0e-5))
            })
        {
            return false;
        }
        x[key].take();
        y[key].take();
    }
    x == y
}

fn same_geometry(source: &Value, after: &Value) -> bool {
    let (Some(a), Some(b)) = (source["objects"].as_array(), after["objects"].as_array()) else {
        return false;
    };
    if a.is_empty()
        || a.len() != b.len()
        || source["units"] != after["units"]
        || source["tolerance"] != after["tolerance"]
    {
        return false;
    }
    let mut by_id: HashMap<_, _> = a
        .iter()
        .filter_map(|o| Some((o["id"].as_str()?, o)))
        .collect();
    by_id.len() == a.len()
        && b.iter().all(|obj| {
            obj["id"]
                .as_str()
                .and_then(|id| by_id.remove(id))
                .is_some_and(|original| {
                    same_fingerprint(original, obj, source["tolerance"].as_f64().unwrap_or(0.))
                        && obj["valid"] == true
                        && ["name", "visible", "hidden", "locked"]
                            .iter()
                            .all(|&key| original[key] == obj[key])
                })
        })
}

fn copy_verified(source: &mut File, path: &Path) -> Result<File, String> {
    let signature = model_signature(source).map_err(|_| MISSING)?;
    source.rewind().map_err(|_| MISSING)?;
    let mut output = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    std::io::copy(source, &mut output).map_err(|e| e.to_string())?;
    output.sync_all().map_err(|e| e.to_string())?;
    drop(output);
    let mut pinned = paths::open_result_file(path)?;
    if model_signature(&mut pinned).map_err(|_| MISSING)? != signature {
        return Err(MISSING.into());
    }
    Ok(pinned)
}

fn import_script(path: &Path, target: &Value, native: Option<&Value>) -> Result<String, String> {
    // Only private, host-generated paths, verified integers and a validated
    // native digest enter this fixed script. The host may see a different
    // stream from Rhino. Recheck both before importing into the new draft.
    let native_guard = if let Some(view) = native {
        let digest = view["id"]
            .as_str()
            .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or(INVALID)?;
        let size = view["size"]
            .as_u64()
            .filter(|n| (1..=MAX_MODEL_BYTES).contains(n))
            .ok_or(INVALID)?;
        format!(
            r#"import hashlib
native_sha = hashlib.sha256()
native_size = 0
with open(source, "rb") as stream:
    for chunk in iter(lambda: stream.read(65536), b""):
        native_size += len(chunk)
        if native_size > {size}:
            raise ValueError("Unexpected protected file length")
        native_sha.update(chunk)
if native_size != {size} or native_sha.hexdigest() != "{digest}":
    raise ValueError("Protected file does not match the original Rhino checkpoint")
"#
        )
    } else {
        String::new()
    };
    let file = serde_json::to_string(path.to_str().ok_or(INVALID)?).map_err(|_| INVALID)?;
    let pid = target["pid"].as_u64().ok_or(INVALID)?;
    let document = target["documentId"].as_u64().ok_or(INVALID)?;
    Ok(format!(
        r#"import Rhino
import System
doc = __rhino_doc__
if System.Diagnostics.Process.GetCurrentProcess().Id != {pid} or doc.RuntimeSerialNumber != {document} or doc.Path or doc.Modified or doc.Objects.Count:
    raise ValueError("Restore requires a newly verified empty document")
source = {file}
{native_guard}model = Rhino.FileIO.File3dm.Read(source)
if not model:
    raise ValueError("Missing source model")
try:
    settings = model.Settings
    doc.AdjustModelUnitSystem(settings.ModelUnitSystem, False)
    doc.ModelAbsoluteTolerance = settings.ModelAbsoluteTolerance
    doc.ModelAngleToleranceRadians = settings.ModelAngleToleranceRadians
    doc.ModelRelativeTolerance = settings.ModelRelativeTolerance
finally:
    model.Dispose()
if not doc.Import(source):
    raise ValueError("Could not import saved model")
doc.Objects.UnselectAll()
doc.Views.Redraw()
print("DRAWER_RESTORED_MODEL_V1")"#
    ))
}

pub(super) async fn recover(
    app: &AppHandle,
    runtime: &AgentRuntimeState,
    root: &Path,
    base: &str,
    directory: &Path,
    old: &mut Store,
    scope: &Scope,
) -> Result<(PathBuf, Store, Scope), String> {
    let original = scope.target.as_ref().ok_or(MISSING)?;
    let _original_lease = TargetLease::open(app, original, scope, old, false)?;
    let (binding, mut source) =
        saved_model_binding(directory, scope, old, &_original_lease).ok_or(MISSING)?;
    let snapshot = &binding["savedModelDraft"]["snapshot"];
    let nonce = format!("{:032x}", rand::random::<u128>());
    let key = revision_key(base, &nonce);
    let path = root.with_file_name(&key);
    fs::create_dir(&path).map_err(|e| e.to_string())?;
    let mut store = Store::open(path.clone())?;
    let copy = path.join("source.3dm");
    let _pin = copy_verified(&mut source, &copy)?;
    let mut next = Scope {
        session_key: key,
        target: None,
        origin_spawn: None,
        has_checkpoint: false,
        ..scope.clone()
    };
    client(app, runtime, &next, &path).await?;
    let spawn_id = format!("spawn-{}", next.session_key);
    let spawn = mutation(
        app,
        runtime,
        &mut store,
        &mut next,
        &spawn_id,
        &hash(&spawn_id),
        json!({"action":"spawnDraft","operationId":spawn_id}),
        None,
    )
    .await?;
    if spawn["outcome"] != "completed" {
        return Err(prepare_failure(false, &spawn));
    }
    let target = spawn["target"].clone();
    target_valid(&target, Some(&spawn["identity"]), "draft", scope.major)?;
    if spawn["birthProof"]["pregrant"] != false
        || target["processToken"] == original["processToken"] && target["pid"] == original["pid"]
    {
        return Err(INVALID.into());
    }
    let mut lease = TargetLease::open(app, &target, &next, &store, false)?;
    let bound = send(
        app,
        runtime,
        &next,
        json!({"action":"bindTarget","target":target}),
    )
    .await?;
    confirm_spawn_binding(&spawn, &bound)?;
    next.target = Some(target.clone());
    next.pending = None;
    store.save(&next, None)?;
    let id = format!("restore-{nonce}");
    let script = import_script(
        &copy,
        &target,
        binding["savedModelDraft"].get("verifyPublishedFile"),
    )?;
    let dispatch = json!({"action":"call","target":target,"operationId":id,"name":"run_python","args":{"script":script}});
    let receipt = mutation(
        app,
        runtime,
        &mut store,
        &mut next,
        &id,
        &hash(dispatch.to_string()),
        dispatch,
        Some(&mut lease),
    )
    .await?;
    if receipt["outcome"] != "completed"
        || receipt["sessionKey"] != next.session_key
        || receipt["result"]["isError"] == true
        || receipt["beforeSnapshot"]["objectCount"] != 0
        || !receipt["result"]["content"]
            .as_array()
            .is_some_and(|items| {
                items.iter().any(|v| {
                    v["text"]
                        .as_str()
                        .is_some_and(|text| text.contains("DRAWER_RESTORED_MODEL_V1"))
                })
            })
        || !same_geometry(snapshot, &receipt["afterSnapshot"])
    {
        return Err(INVALID.into());
    }
    verify_checkpoint(&path, &receipt)?;
    next.has_checkpoint = true;
    next.pending = None;
    store.save(&next, None)?;
    lease.settle(&next, &id)?;
    let _verified = saved_model_binding(&path, &next, &store, &lease).ok_or(INVALID)?;
    if !crate::commands::license::cached_cloud_account_key_matches(&scope.account_id) {
        return Err(INVALID.into());
    }
    if directory == root {
        select(old, &nonce)?;
    } else {
        let mut owner = Store::open(root.into())?;
        if selected(root, base)?.1 != scope.session_key {
            return Err(INVALID.into());
        }
        select(&mut owner, &nonce)?;
    }
    Ok((path, store, next))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revisions_are_account_scoped_atomic_and_never_fall_back_to_earlier_geometry() {
        let tmp = tempfile::tempdir().unwrap();
        let base = hash("root-workspace");
        let root = tmp.path().join(&base);
        let mut primary = Store::open(root.clone()).unwrap();
        let mut session = Scope {
            version: 1,
            session_key: base.clone(),
            account_id: "qa".into(),
            conversation_id: "chat".into(),
            workspace_id: "ws".into(),
            target: Some(json!({"pid":9})),
            mode: "draft".into(),
            major: 9,
            origin_spawn: None,
            pending: None,
            has_checkpoint: true,
            closed: false,
        };
        primary.save(&session, None).unwrap();
        assert_eq!(selected(&root, &base).unwrap().1, base);
        for nonce in ["a".repeat(32), "b".repeat(32)] {
            let key = revision_key(&base, &nonce);
            let dir = tmp.path().join(&key);
            let mut next = Store::open(dir.clone()).unwrap();
            session.session_key = key.clone();
            next.save(&session, None).unwrap();
            assert_ne!(selected(&root, &base).unwrap().1, key);
            select(&mut primary, &nonce).unwrap();
            assert_eq!(selected(&root, &base).unwrap(), (dir, key));
            assert!(selected(&root, "other").is_err());
        }
        select(&mut primary, &"c".repeat(32)).unwrap();
        assert!(selected(&root, &base).is_err());
        assert_eq!(primary.load().unwrap().unwrap().session_key, base);
    }

    #[test]
    fn import_keeps_ids_and_exact_geometry_even_if_tight_bounds_round_differently() {
        let snapshot = |crc: &str, n: f64| {
            let fingerprint =
                json!({"dataCrc":crc,"min":[0,0,0],"max":[10,n,10],"volume":100}).to_string();
            json!({"units":"mm","tolerance":0.001,"objects":[{"id":"a","fingerprint":fingerprint,"valid":true,"name":"A"},{"id":"b","fingerprint":fingerprint,"valid":true,"name":"B"}]})
        };
        let original = snapshot("1234", 1.);
        let mut same = snapshot("1234", 1.000005);
        same["objects"].as_array_mut().unwrap().reverse();
        assert!(same_geometry(&original, &same));
        assert!(!same_geometry(&original, &snapshot("1234", 1.00002)));
        assert!(!same_geometry(&original, &snapshot("4321", 1.)));
        for path in [
            "/objects/1/id",
            "/objects/0/name",
            "/objects/1/valid",
            "/units",
            "/tolerance",
        ] {
            let mut wrong = same.clone();
            *wrong.pointer_mut(path).unwrap() = Value::Null;
            assert!(!same_geometry(&original, &wrong));
        }
    }

    #[test]
    fn protected_import_verifies_the_native_stream_before_opening_the_archive() {
        let path = Path::new("fixture/source.3dm");
        let target = json!({"pid":123,"documentId":42});
        let native = json!({"size":538259,"id":hash(b"native stream")});
        let script = import_script(path, &target, Some(&native)).unwrap();
        let check = script.find("native_size != 538259").unwrap();
        assert!(check < script.find("File3dm.Read").unwrap());
        assert!(check < script.find("doc.Import").unwrap());
        assert!(script.contains(native["id"].as_str().unwrap()));
        for bad in [
            json!({"id":"unexpected","size":20}),
            json!({"id":native["id"],"size":0}),
        ] {
            assert!(import_script(path, &target, Some(&bad)).is_err());
        }
        assert!(!import_script(path, &target, None)
            .unwrap()
            .contains("native_size"));
    }

    #[test]
    fn restored_model_copy_rewinds_and_never_overwrites() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("working.3dm");
        let dest = tmp.path().join("source.3dm");
        fs::write(&src, b"verified model").unwrap();
        let mut input = File::open(&src).unwrap();
        let _ = model_signature(&mut input).ok().unwrap();
        let saved = copy_verified(&mut input, &dest).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"verified model");
        drop(saved);
        assert!(copy_verified(&mut input, &dest).is_err());
    }
}
