//! A generation receipt can name an image outside the workspace. Only the
//! native pixel check of that exact result may admit it for later review.
use super::{context, present, turns, Active, ObservationTarget};
use crate::commands::chat_files::preview::paths;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::{
    fs::File,
    path::{Path, PathBuf},
};
use tauri::AppHandle;

#[derive(Clone)]
pub(super) struct Image {
    path: PathBuf,
    digest: String,
    ids: Vec<String>,
}

impl Image {
    pub(super) fn same_path(&self, path: &Path) -> bool {
        self.path.as_os_str().eq_ignore_ascii_case(path.as_os_str())
    }

    pub(super) fn pin(self) -> Result<(PathBuf, Vec<File>), String> {
        let pinned = present::pin_regular(self.path, &[]).ok_or("生成图片已移动或无法读取")?;
        if pinned.1.last().and_then(present::image_digest).as_ref() != Some(&self.digest) {
            return Err("生成图片已更改或超出图片读取容量，无法核对原图".into());
        }
        Ok(pinned)
    }
}

pub(super) fn resolve(images: &[Image], input: &str) -> Result<Option<Image>, String> {
    let absolute = paths::absolute(Path::new(input)).ok();
    let mut matches = images.iter().filter(|image| {
        if let Some(path) = &absolute {
            return image.same_path(path);
        }
        !input.contains(['/', '\\'])
            && (image.ids.iter().any(|id| id == input)
                || image
                    .path
                    .file_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case(std::ffi::OsStr::new(input))))
    });
    let first = matches.next();
    if matches.next().is_some() {
        return Err("本轮有多个生成结果匹配，请提供唯一的图片 ID 或完整路径。".into());
    }
    Ok(first.cloned())
}

fn settled(item: &Value) -> bool {
    item["success"] != false
        && item["isError"] != true
        && item["cancelled"] != true
        && item["pending"] != true
        && item["outcomeUnknown"] != true
        && item["dispatched"] != false
}

fn successful(item: &Value) -> bool {
    settled(item) && item["error"].is_null() && item["ok"] != false
}

// The provider sees only IDs for batch outputs. Resolve these from the full
// receipt, never from messages, prompts, arguments, URLs or thumbnails.
fn visit_receipts(
    db: &Connection,
    session: &str,
    run: Option<&str>,
    id: Option<&str>,
    mut visit: impl FnMut(&str, &str, &Path, &str),
) -> rusqlite::Result<()> {
    let mut query = db.prepare(
        "SELECT t.tool_name,t.result_json,m.id,
            json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json END,'$.dshTurnId') AS origin
         FROM chat_messages m
         JOIN chat_tool_calls t ON t.message_id=m.id
         WHERE m.conversation_id=?1 AND m.role='assistant'
           AND (?2 IS NULL OR origin=?2)
           AND t.status='completed' AND t.completed_at>=t.created_at
           AND t.tool_name IN ('generate_image','edit_image','generate_image_variants','batch_image_operation')
           AND length(t.result_json) BETWEEN 1 AND 2097152
           AND (?3 IS NULL OR instr(t.result_json, json_quote(?3))>0)"
    )?;
    let mut rows = query.query(rusqlite::params![session, run, id])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        let message: String = row.get(2)?;
        let Ok(origin) = row.get::<_, String>(3) else {
            continue;
        };
        if origin.is_empty() {
            continue;
        }
        let Ok(receipt) = serde_json::from_str::<Value>(&row.get::<_, String>(1)?) else {
            continue;
        };
        // Multi-output requests report ok=false when even one sibling is
        // missing. Only media actually delivered count toward succeeded.
        let direct = matches!(name.as_str(), "generate_image" | "edit_image");
        let partial = direct
            && receipt["partial"] == true
            && receipt["error"].is_null()
            && receipt["media"].as_array().is_some_and(|items| {
                !items.is_empty() && receipt["succeeded"].as_u64() == Some(items.len() as u64)
            });
        if !settled(&receipt) || (!successful(&receipt) && !partial) {
            continue;
        }
        let mut collect = |item: &Value| {
            for media in item["media"].as_array().into_iter().flatten() {
                if media["type"] != "image" || !successful(media) {
                    continue;
                }
                let Some(local) = media["path"]
                    .as_str()
                    .and_then(|s| paths::absolute(Path::new(s)).ok())
                else {
                    continue;
                };
                for key in ["id", "assetId"] {
                    if let Some(id) = media[key]
                        .as_str()
                        .filter(|id| (1..=256).contains(&id.len()))
                    {
                        visit(&message, &origin, &local, id);
                    }
                }
            }
        };
        if direct {
            collect(&receipt);
        } else if receipt["operation"] == name && receipt["ok"] == true {
            for result in receipt["results"].as_array().into_iter().flatten() {
                // Only batch_image_operation can deliver several images for
                // one input. A sibling failure may set error on a partial row.
                let partial = name == "batch_image_operation"
                    && result["status"] == "partial"
                    && settled(result)
                    && result["ok"] != false;
                if (result["status"] == "completed" && successful(result)) || partial {
                    collect(result);
                }
            }
        }
    }
    Ok(())
}

fn receipt_ids(
    db: &Connection,
    session: &str,
    run: &str,
    path: &Path,
) -> rusqlite::Result<Vec<String>> {
    let mut ids = Vec::new();
    visit_receipts(db, session, Some(run), None, |_, _, local, id| {
        if local.as_os_str().eq_ignore_ascii_case(path.as_os_str())
            && ids.len() < 256
            && !ids.iter().any(|seen| seen == id)
        {
            ids.push(id.to_owned());
        }
    })?;
    Ok(ids)
}

// Keep generation grants separate from plain path hashes in the existing
// account/conversation journal. The ledger contains no media IDs or filenames.
fn proof_key(run: &str, path: &Path, id: &str) -> String {
    context::hash_json(&serde_json::json!([
        "generated-image-v1",
        run,
        path.to_string_lossy().to_ascii_lowercase(),
        id
    ]))
}

const UNVERIFIED: &str = "未能核对该生成图的原始回执与内容摘要，请核对本会话中的图片 ID。";

// Older releases persisted the original digest only when this exact ID
// had been reviewed successfully. A path, thumbnail or preview hash alone
// is never a grant, even if the cache still contains the file.
fn previous_review(
    db: &Connection,
    message: &str,
    path: &Path,
    id: &str,
) -> rusqlite::Result<Option<String>> {
    let mut query = db.prepare(
        "SELECT tool_name,arguments_json,result_json FROM chat_tool_calls
         WHERE message_id=?1 AND tool_name IN ('read_image','view_image')
           AND status='completed' AND completed_at>=created_at
           AND length(result_json) BETWEEN 1 AND 2097152",
    )?;
    let mut rows = query.query([message])?;
    let mut digest = None;
    while let Some(row) = rows.next()? {
        let tool: String = row.get(0)?;
        let Ok(args) = serde_json::from_str::<Value>(&row.get::<_, String>(1)?) else {
            continue;
        };
        let Ok(review) = serde_json::from_str::<Value>(&row.get::<_, String>(2)?) else {
            continue;
        };
        let key = if tool == "read_image" {
            "file_path"
        } else {
            "input"
        };
        if !successful(&review)
            || review["nativeTool"] != tool
            || review["source"] != "dsh-native"
            || review["operation"] != "image_view"
            || review["imageCount"] != 1
            || args[key] != id
            || review["sourceInput"] != id
            || !review["sourcePath"]
                .as_str()
                .and_then(|s| paths::absolute(Path::new(s)).ok())
                .is_some_and(|local| local.as_os_str().eq_ignore_ascii_case(path.as_os_str()))
        {
            continue;
        }
        let Some(sha) = review["sourceSha256"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        else {
            continue;
        };
        if digest
            .replace(sha.to_ascii_lowercase())
            .is_some_and(|old| !old.eq_ignore_ascii_case(sha))
        {
            return Ok(None);
        }
    }
    Ok(digest)
}

fn lookup(
    db: &Connection,
    runtime: &Value,
    cache: &Path,
    input: &str,
    current: Option<Image>,
) -> Result<Option<Image>, String> {
    let session = runtime["conversationId"].as_str().ok_or(UNVERIFIED)?;
    let mut found = None;
    let mut ambiguous = false;
    visit_receipts(db, session, None, Some(input), |message, run, path, id| {
        if id != input {
            return;
        }
        let candidate = (message.to_owned(), run.to_owned(), path.to_owned());
        if found
            .as_ref()
            .is_some_and(|previous| previous != &candidate)
        {
            ambiguous = true;
        }
        found = Some(candidate);
    })
    .map_err(|_| UNVERIFIED)?;
    if ambiguous {
        return Err("本会话有多个生成结果匹配，请使用唯一的图片 ID。".into());
    }
    let Some((message, run, path)) = found else {
        // A removed receipt must not keep working through the active ID cache.
        if current
            .as_ref()
            .is_some_and(|image| image.ids.iter().any(|id| id == input))
        {
            return Err(UNVERIFIED.into());
        }
        return Ok(current);
    };
    if let Some(image) = current {
        if runtime["runId"] != run
            || !image.same_path(&path)
            || !image.ids.iter().any(|id| id == input)
        {
            return Err(UNVERIFIED.into());
        }
        return Ok(Some(image));
    }
    let root = paths::absolute(&cache.canonicalize().map_err(|_| UNVERIFIED)?)?;
    if !path
        .parent()
        .is_some_and(|p| p.as_os_str().eq_ignore_ascii_case(root.as_os_str()))
    {
        return Err(UNVERIFIED.into());
    }
    let digest = match context::image_export_digest(runtime, &proof_key(&run, &path, input)) {
        Some(digest) => digest,
        None => {
            // Require an admitted native run in this same wallet and chat.
            context::preview_workspace(
                Path::new(runtime["root"].as_str().ok_or(UNVERIFIED)?),
                runtime["accountId"].as_str().ok_or(UNVERIFIED)?,
                session,
                &run,
            )?;
            previous_review(db, &message, &path, input)
                .map_err(|_| UNVERIFIED)?
                .ok_or(UNVERIFIED)?
        }
    };
    Ok(Some(Image {
        path,
        digest,
        ids: vec![input.to_owned()],
    }))
}

pub(super) fn resolve_history(
    app: &AppHandle,
    runtime: &Value,
    account: &str,
    session: &str,
    input: &str,
    current: Option<Image>,
) -> Result<Option<Image>, String> {
    // Only opaque IDs may consult history. Names and paths retain their
    // original workspace, current-turn or verified delivery scope.
    if !(1..=256).contains(&input.len())
        || !input
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Ok(current);
    }
    if runtime["accountId"] != account
        || runtime["conversationId"] != session
        || !crate::commands::license::cached_cloud_account_key_matches(account)
    {
        return Err(UNVERIFIED.into());
    }
    let db = Connection::open_with_flags(
        crate::db::connection::database_path(app),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|_| UNVERIFIED)?;
    if !crate::repositories::chat_repository::owns_chat(&db, session)? {
        return Err(UNVERIFIED.into());
    }
    let cache =
        crate::result_storage::media_directory(app, || crate::read_web_image_cache_dir(app))?;
    let image = lookup(&db, runtime, &cache, input, current)?;
    if !crate::commands::license::cached_cloud_account_key_matches(account) {
        return Err(UNVERIFIED.into());
    }
    Ok(image)
}

fn can_register(live: &Active, account: &str, ids: Option<&[String]>) -> bool {
    !*live.cancel.borrow()
        && live
            .runtime
            .as_ref()
            .is_some_and(|v| v["accountId"] == account)
        && live.pending.values().any(|target| match target {
            Some(ObservationTarget::GeneratingImage) => true,
            // A shared download can settle after the generator replied. In that
            // case only the exact pending review of this run's receipt qualifies.
            Some(ObservationTarget::NativeFile { name, input, .. }) => {
                matches!(name.as_str(), "read_image" | "view_image")
                    && ids.is_none_or(|ids| ids.contains(input))
            }
            _ => false,
        })
}

pub(super) fn remember(
    app: &AppHandle,
    account: &str,
    session: &str,
    path: PathBuf,
    evidence: &Value,
) -> Option<()> {
    if evidence["decodable"] != true {
        return None;
    }
    let digest = evidence["observedRevision"].as_str()?;
    let book = turns(app);
    let run = book
        .0
        .lock()
        .ok()?
        .active
        .iter()
        .find(|(_, live)| live.session == session && can_register(live, account, None))?
        .0
        .clone();
    let root = crate::result_storage::media_directory(app, || crate::read_web_image_cache_dir(app))
        .ok()?;
    let root = paths::absolute(&root.canonicalize().ok()?).ok()?;
    if !path
        .parent()?
        .as_os_str()
        .eq_ignore_ascii_case(root.as_os_str())
    {
        return None;
    }
    let db = Connection::open_with_flags(
        crate::db::connection::database_path(app),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    if !crate::repositories::chat_repository::owns_chat(&db, session).ok()? {
        return None;
    }
    let ids = receipt_ids(&db, session, &run, &path).ok()?;
    if ids.is_empty() || !crate::commands::license::cached_cloud_account_key_matches(account) {
        return None;
    }
    let runtime = book
        .scoped(session, &run, |live| {
            if !can_register(live, account, Some(&ids)) {
                return Ok(None);
            }
            // A deduplicated cache file may be reused for multiple successful results.
            // Never replace the original digest with a subsequent modification.
            if let Some(existing) = live
                .generated_images
                .iter_mut()
                .find(|image| image.same_path(&path))
            {
                if existing.digest != digest {
                    return Ok(None);
                }
                existing.ids.clone_from(&ids);
            } else if live.generated_images.len() < 256 {
                live.generated_images.push(Image {
                    path: path.clone(),
                    digest: digest.into(),
                    ids: ids.clone(),
                });
            } else {
                return Ok(None);
            }
            Ok(live.runtime.clone())
        })
        .ok()??;
    // Never hold the active-turn mutex during journal I/O. An unavailable
    // journal leaves the current run usable but grants nothing to future runs.
    let entries = ids
        .iter()
        .map(|id| (proof_key(&run, &path, id), digest.to_owned()))
        .collect::<Vec<_>>();
    context::remember_image_exports(&runtime, &entries).ok()
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    #[test]
    fn generated_review_requires_a_completed_image_in_the_exact_session_and_run() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            r#"
            CREATE TABLE chat_messages(id,conversation_id,role,metadata_json);
            CREATE TABLE chat_tool_calls(message_id,tool_name,status,created_at,completed_at,result_json);
            INSERT INTO chat_messages VALUES('assistant','chat','assistant','{"dshTurnId":"run"}'),
                ('user','chat','user','{"dshTurnId":"run"}');
        "#,
        )
        .unwrap();
        let path = Path::new(r"C:\media\generated.jpg");
        let insert = |role, tool, status, result: Value| {
            db.execute(
                "INSERT INTO chat_tool_calls VALUES(?1,?2,?3,1,2,?4)",
                rusqlite::params![role, tool, status, result.to_string()],
            )
            .unwrap();
        };
        let media = |id: &str| json!({"type":"image","path":path,"id":id});
        let row = json!({"media":[media("ignored")]});
        insert("user", "generate_image", "completed", row.clone());
        insert("assistant", "read", "completed", row.clone());
        insert("assistant", "generate_image", "error", row.clone());
        insert("assistant", "generate_image", "running", row.clone());
        insert(
            "assistant",
            "generate_image",
            "completed",
            json!({"outcomeUnknown":true,"media":row["media"]}),
        );
        insert(
            "assistant",
            "generate_image",
            "completed",
            json!({"media":[{"type":"video","id":"video","path":path}]}),
        );
        assert!(receipt_ids(&db, "chat", "run", path).unwrap().is_empty());
        insert(
            "assistant",
            "generate_image",
            "completed",
            json!({"media":[media("single")]}),
        );
        insert(
            "assistant",
            "edit_image",
            "completed",
            json!({"media":[media("edited")]}),
        );
        for tool in ["batch_image_operation", "generate_image_variants"] {
            insert(
                "assistant",
                tool,
                "completed",
                json!({"operation":tool,"ok":true,"results":[
                    {"status":"completed","media":[media(tool)]},
                    {"status":"error","media":[media("failed")]},
                    {"status":"completed","pending":true,"media":[media("pending")]}
                ]}),
            );
        }
        let mut ids = receipt_ids(&db, "chat", "run", path).unwrap();
        ids.sort();
        assert_eq!(
            ids,
            [
                "batch_image_operation",
                "edited",
                "generate_image_variants",
                "single"
            ]
        );
        assert!(receipt_ids(&db, "other", "run", path).unwrap().is_empty());
        assert!(receipt_ids(&db, "chat", "other", path).unwrap().is_empty());
        assert!(
            receipt_ids(&db, "chat", "run", Path::new(r"C:\media\other.jpg"))
                .unwrap()
                .is_empty()
        );
        insert(
            "assistant",
            "generate_image",
            "completed",
            json!({
                "ok":false,"partial":true,"requestedCount":3,"succeeded":1,"failed":0,
                "pendingCount":2,"media":[media("one-of-three")]
            }),
        );
        insert(
            "assistant",
            "generate_image",
            "completed",
            json!({
                "ok":false,"partial":true,"requestedCount":3,"succeeded":0,"media":[media("unconfirmed")]
            }),
        );
        insert(
            "assistant",
            "batch_image_operation",
            "completed",
            json!({
                "ok":true,"operation":"batch_image_operation","partial":true,"results":[
                    {"status":"partial","media":[media("batch-success")],"error":"sibling failed"},
                    {"status":"pending","media":[media("unconfirmed")]},
                    {"status":"partial","media":[media("unconfirmed")],"outcomeUnknown":true}
                ]
            }),
        );
        let ids = receipt_ids(&db, "chat", "run", path).unwrap();
        assert!(ids.iter().any(|id| id == "one-of-three"));
        assert!(ids.iter().any(|id| id == "batch-success"));
        assert!(!ids.iter().any(|id| id == "unconfirmed"));
    }

    #[test]
    fn generated_review_pins_only_the_same_pixels_by_id_or_unambiguous_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("original.png");
        screenshots::image::DynamicImage::new_rgb8(2, 2)
            .save(&path)
            .unwrap();
        let input = crate::display_local_path(&path);
        let image = Image {
            path: paths::absolute(&path).unwrap(),
            digest: hex::encode(Sha256::digest(std::fs::read(&path).unwrap())),
            ids: vec!["image-id".into()],
        };
        let images = [image.clone()];
        for lookup in ["image-id", "original.png", &input] {
            assert!(resolve(&images, lookup).unwrap().unwrap().pin().is_ok());
        }
        for lookup in [
            "../original.png",
            "other.png",
            "https://example.org/original.png",
            "other-id",
        ] {
            assert!(resolve(&images, lookup).unwrap().is_none());
        }
        let second = Image {
            path: dir.path().join("other/original.png"),
            ..image.clone()
        };
        let both = [image, second];
        assert!(resolve(&both, "image-id").is_err());
        assert!(resolve(&both, "original.png").is_err());
        assert!(resolve(&both, &input).unwrap().unwrap().pin().is_ok());
        std::fs::write(&path, b"changed").unwrap();
        assert!(resolve(&images, "image-id")
            .unwrap()
            .unwrap()
            .pin()
            .is_err());
    }

    #[test]
    fn historical_review_requires_a_unique_receipt_and_unchanged_native_digest() {
        let dir = tempfile::tempdir().unwrap();
        let root = paths::absolute(&dir.path().canonicalize().unwrap()).unwrap();
        let cache = root.join("media");
        std::fs::create_dir(&cache).unwrap();
        let path = cache.join("original.png");
        screenshots::image::DynamicImage::new_rgb8(2, 2)
            .save(&path)
            .unwrap();
        let digest = hex::encode(Sha256::digest(std::fs::read(&path).unwrap()));
        let mut runtime = json!({"version":2,"root":root.join("dsh-runtime-v2"),"accountId":"a".repeat(64),
            "conversationId":"chat", "runId":"one"});
        let messages = vec![json!({"role":"user","content":"preview"})];
        let hash = context::hash_messages(&messages);
        let manifest = json!({"version":1,"hashAlgorithm":"typed-json-v1","initial":{"version":1,
            "revision":"b".repeat(64),"budget":{},"sources":[],"compression":{}},
            "initialMessagesHash":hash,"protectedMessagesHash":hash,"protection":"unchanged"});
        context::record_manifest(&runtime, "one", &manifest, &messages).unwrap();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            r#"
            CREATE TABLE chat_messages(id,conversation_id,role,metadata_json);
            CREATE TABLE chat_tool_calls(message_id,tool_name,status,created_at,completed_at,result_json,arguments_json);
            INSERT INTO chat_messages VALUES('answer','chat','assistant','{"dshTurnId":"one"}');
            "#,
        ).unwrap();
        let insert = |local: &Path| {
            db.execute("INSERT INTO chat_tool_calls VALUES('answer','generate_image_variants','completed',1,2,?1,'{}')",
                [json!({"ok":true,"operation":"generate_image_variants","results":[
                    {"status":"completed","media":[{"id":"gen-a","assetId":"asset-a","path":local,"type":"image"}]},
                    {"status":"error","media":[{"id":"failed","path":local,"type":"image"}]}
                ]}).to_string()]).unwrap();
        };
        insert(&path);
        // The full result path and the complete receipt alone are insufficient.
        assert!(lookup(&db, &runtime, &cache, "gen-a", None).is_err());
        let proofs = ["gen-a", "asset-a"].map(|id| (proof_key("one", &path, id), digest.clone()));
        context::remember_image_exports(&runtime, &proofs).unwrap();
        runtime["runId"] = json!("two");
        context::record_manifest(&runtime, "two", &manifest, &messages).unwrap();
        let read = |id| lookup(&db, &runtime, &cache, id, None);
        for id in ["gen-a", "asset-a"] {
            assert!(read(id).unwrap().unwrap().pin().is_ok());
        }
        for id in ["original.png", "failed", "unknown", "gen", "Gen-a"] {
            assert!(read(id).unwrap().is_none());
        }
        let mut other = runtime.clone();
        other["conversationId"] = json!("other");
        assert!(lookup(&db, &other, &cache, "gen-a", None)
            .unwrap()
            .is_none());
        other = runtime.clone();
        other["accountId"] = json!("b".repeat(64));
        assert!(lookup(&db, &other, &cache, "gen-a", None).is_err());
        assert!(lookup(&db, &runtime, &root, "gen-a", None).is_err());
        std::fs::write(&path, b"changed").unwrap();
        assert!(read("gen-a").unwrap().unwrap().pin().is_err());
        insert(&cache.join("another.png"));
        assert!(read("gen-a").is_err());
        db.execute("DELETE FROM chat_tool_calls", []).unwrap();
        assert!(read("gen-a").unwrap().is_none());
    }

    #[test]
    fn previous_review_requires_the_exact_native_tool_input_and_original_digest() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE chat_tool_calls(message_id,tool_name,status,created_at,completed_at,result_json,arguments_json)").unwrap();
        let path = Path::new(r"C:\media\image.png");
        let proof = json!({"source":"dsh-native","nativeTool":"read_image","operation":"image_view","imageCount":1,
            "sourceInput":"image-id","sourcePath":path,"sourceSha256":"a".repeat(64)});
        db.execute(
            "INSERT INTO chat_tool_calls VALUES('msg','read_image','completed',1,2,?1,?2)",
            [
                proof.to_string(),
                json!({"file_path":"image-id"}).to_string(),
            ],
        )
        .unwrap();
        let check = || previous_review(&db, "msg", path, "image-id").unwrap();
        assert_eq!(check(), Some("a".repeat(64)));
        assert!(previous_review(&db, "other", path, "image-id")
            .unwrap()
            .is_none());
        assert!(previous_review(&db, "msg", path, "other-id")
            .unwrap()
            .is_none());
        assert!(
            previous_review(&db, "msg", Path::new(r"C:\media\other.png"), "image-id")
                .unwrap()
                .is_none()
        );
        for key in [
            "sourceSha256",
            "sourcePath",
            "nativeTool",
            "sourceInput",
            "operation",
            "source",
        ] {
            let mut invalid = proof.clone();
            invalid[key] = Value::Null;
            db.execute(
                "UPDATE chat_tool_calls SET result_json=?1",
                [invalid.to_string()],
            )
            .unwrap();
            assert!(check().is_none());
        }
        db.execute(
            "UPDATE chat_tool_calls SET result_json=?1,arguments_json='{}'",
            [proof.to_string()],
        )
        .unwrap();
        assert!(check().is_none());
    }

    #[test]
    fn only_live_generation_grants_under_the_same_wallet_can_register_reviews() {
        use super::super::{observation_target, Turns};
        let book = Turns::default();
        let turn = book
            .begin_with_runtime(
                "chat",
                "generated-image-review",
                Some(json!({"accountId":"wallet"})),
            )
            .unwrap();
        book.scoped(&turn.session, &turn.id, |live| {
            live.pending
                .insert((1, "read".into()), observation_target("read", "{}"));
            let ids = ["image-id".to_owned()];
            assert!(!can_register(live, "wallet", Some(&ids)));
            for (name, args) in [
                ("read_image", r#"{"file_path":"image-id"}"#),
                ("view_image", r#"{"input":"image-id"}"#),
            ] {
                live.pending
                    .insert((1, "review".into()), observation_target(name, args));
                assert!(can_register(live, "wallet", None));
                assert!(can_register(live, "wallet", Some(&ids)));
                assert!(!can_register(
                    live,
                    "wallet",
                    Some(&["other-id".to_owned()])
                ));
                assert!(!can_register(live, "other", Some(&ids)));
            }
            live.pending.clear();
            live.pending.insert(
                (1, "generate".into()),
                observation_target("generate_image", "{}"),
            );
            assert!(can_register(live, "wallet", Some(&ids)));
            assert!(!can_register(live, "other", Some(&ids)));
            live.stop();
            assert!(!can_register(live, "wallet", Some(&ids)));
            Ok(())
        })
        .unwrap();
    }
}
