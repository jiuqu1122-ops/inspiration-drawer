//! A generation receipt can name an image outside the workspace. Only the
//! initial native pixel check of that exact result may admit it for this run.
use super::{present, turns, Active, ObservationTarget};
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
        let pinned = present::pin_regular(self.path, &[]).ok_or("本轮生成图片已移动或无法读取")?;
        if pinned.1.last().and_then(present::image_digest).as_ref() != Some(&self.digest) {
            return Err("本轮生成图片已更改或超出图片读取容量，无法核对原图".into());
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
fn receipt_ids(db: &Connection, session: &str, run: &str, path: &Path) -> rusqlite::Result<Vec<String>> {
    let mut query = db.prepare(
        "SELECT t.tool_name,t.result_json FROM chat_messages m
         JOIN chat_tool_calls t ON t.message_id=m.id
         WHERE m.conversation_id=?1 AND m.role='assistant'
           AND json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json END,'$.dshTurnId')=?2
           AND t.status='completed' AND t.completed_at>=t.created_at
           AND t.tool_name IN ('generate_image','edit_image','generate_image_variants','batch_image_operation')
           AND length(t.result_json) BETWEEN 1 AND 2097152"
    )?;
    let mut rows = query.query([session, run])?;
    let mut ids: Vec<String> = Vec::new();
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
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
                if !local.as_os_str().eq_ignore_ascii_case(path.as_os_str()) {
                    continue;
                }
                for key in ["id", "assetId"] {
                    if let Some(id) = media[key].as_str().filter(|id| (1..=256).contains(&id.len())) {
                        if ids.len() < 256 && !ids.iter().any(|seen| seen == id) {
                            ids.push(id.to_owned());
                        }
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
    Ok(ids)
}

fn generating(live: &Active, account: &str) -> bool {
    !*live.cancel.borrow()
        && live.runtime.as_ref().is_some_and(|v| v["accountId"] == account)
        && live
            .pending
            .values()
            .any(|t| matches!(t, Some(ObservationTarget::GeneratingImage)))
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
        .find(|(_, live)| live.session == session && generating(live, account))?
        .0
        .clone();
    let root = crate::result_storage::media_directory(app, || crate::read_web_image_cache_dir(app)).ok()?;
    let root = paths::absolute(&root.canonicalize().ok()?).ok()?;
    if !path.parent()?.as_os_str().eq_ignore_ascii_case(root.as_os_str()) {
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
    book.scoped(session, &run, |live| {
        if !generating(live, account) {
            return Ok(());
        }
        // A deduplicated cache file may be reused for multiple successful results.
        // Never replace the original digest with a subsequent modification.
        if let Some(existing) = live
            .generated_images
            .iter_mut()
            .find(|image| image.same_path(&path))
        {
            if existing.digest == digest {
                existing.ids = ids;
            }
        } else if live.generated_images.len() < 256 {
            live.generated_images.push(Image {
                path,
                digest: digest.into(),
                ids,
            });
        }
        Ok(())
    })
    .ok()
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
        assert!(receipt_ids(&db, "chat", "run", Path::new(r"C:\media\other.jpg"))
            .unwrap()
            .is_empty());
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
        assert!(resolve(&images, "image-id").unwrap().unwrap().pin().is_err());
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
            assert!(!generating(live, "wallet"));
            live.pending
                .insert((1, "generate".into()), observation_target("generate_image", "{}"));
            assert!(generating(live, "wallet"));
            assert!(!generating(live, "other"));
            live.stop();
            assert!(!generating(live, "wallet"));
            Ok(())
        })
        .unwrap();
    }
}
