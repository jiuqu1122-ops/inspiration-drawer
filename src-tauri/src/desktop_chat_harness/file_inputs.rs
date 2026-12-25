//! Import this conversation's user attachments or verified web image collection results.
//! The model supplies an attachment identity, never the source filesystem path.
use crate::{
    chat_reference_images::{reference_filename, MAX_REFERENCE_BYTES},
    commands::chat_files::preview::paths, db::connection::database_path,
    public_page_source::page_url, services::chat_service,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::{self, File, OpenOptions}, io::{Read, Seek, Write}, path::{Path, PathBuf}};
use tauri::AppHandle;
use tokio::sync::watch;

const COPY_UNCONFIRMED: &str = "附件工作副本未通过回读，请先核对当前工作区和原附件 ID";

fn confirm_import(
    path: &Path, expected_size: u64, expected_sha: &str, cancelled: Option<&watch::Receiver<bool>>,
) -> Result<(), String> {
    // Reopen the name clients actually consume. Neither a successful write nor
    // the source file's digest proves the destination can be used in this scope.
    let mut file = paths::open_result_file(path).map_err(|_| COPY_UNCONFIRMED)?;
    if file.metadata().map_err(|_| COPY_UNCONFIRMED)?.len() != expected_size {
        return Err(COPY_UNCONFIRMED.into());
    }
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    let mut count = 0u64;
    loop {
        if cancelled.is_some_and(|cancel| *cancel.borrow()) {
            return Err("任务已停止，副本回读已取消".into());
        }
        let size = file.read(&mut buffer).map_err(|_| COPY_UNCONFIRMED)?;
        if size == 0 { break; }
        count += size as u64;
        if count > expected_size { return Err(COPY_UNCONFIRMED.into()); }
        hash.update(&buffer[..size]);
    }
    if count != expected_size || hex::encode(hash.finalize()) != expected_sha {
        return Err(COPY_UNCONFIRMED.into());
    }
    Ok(())
}

fn copy_input(
    source_path: &Path, source: &mut File, version: &chat_service::AttachmentFileVersion,
    destination_root: &Path, identity: &str, cancelled: Option<watch::Receiver<bool>>,
) -> Result<Value,String> {
    let source_size = source.metadata().map_err(|_| "无法读取附件状态")?.len();
    let name = source_path.file_name().and_then(|name| name.to_str()).ok_or("附件名称无效")?;
    // Validate Windows names and ancestors using the same guarded native paths as delivery.
    let workspace = paths::absolute(destination_root)?;
    let relative = format!("imports/{:032x}/{name}", rand::random::<u128>());
    let destination = paths::absolute(&workspace.join(paths::relative(&relative)?))?;
    let folder = destination.parent().ok_or("附件工作区路径无效")?;
    let held = paths::lock_directories(folder, true)?;
    let mut options = OpenOptions::new(); options.write(true).create_new(true);
    #[cfg(windows)] {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1).custom_flags(0x00200000); // share read; never follow reparse points
    }
    let mut output = options.open(&destination).map_err(|_| "无法创建独立附件副本")?;
    let copied = (|| {
        let mut hash = Sha256::new(); let mut count = 0u64; let mut buffer = [0u8;65536];
        loop {
            if cancelled.as_ref().is_some_and(|cancel| *cancel.borrow()) { return Err("任务已停止，附件未导入".to_string()); }
            let size = source.read(&mut buffer).map_err(|_| "无法读取附件")?;
            if size == 0 { break; }
            count = count.checked_add(size as u64).filter(|count| *count <= source_size)
                .ok_or("附件在导入中发生变化，请重新上传")?;
            hash.update(&buffer[..size]); output.write_all(&buffer[..size]).map_err(|_| "附件副本写入失败")?;
        }
        chat_service::confirm_version(source_path,source,version)?;
        if count != source_size { return Err("附件在导入中发生变化，请重新上传".into()); }
        let sha = hex::encode(hash.finalize());
        if identity.starts_with("sha256:") && identity != format!("sha256:{sha}") { return Err("附件内容与上传引用不符".into()); }
        output.sync_all().map_err(|_| "附件副本保存失败")?;
        Ok(sha)
    })();
    drop(output);
    let sha = match copied {
        Ok(sha) => sha,
        Err(error) => {
            let _ = fs::remove_file(&destination);
            drop(held);
            let _ = fs::remove_dir(folder);
            return Err(error);
        }
    };
    confirm_import(&destination, source_size, &sha, cancelled.as_ref())?;
    Ok(json!({"attachmentId":identity,"path":destination,"name":name,"bytes":source_size,"sha256":sha,
        "imported":true,"copyVerified":true,"workspace":workspace,"workspaceRelativePath":relative}))
}

// Assistant attachments alone never authorize filesystem reads. Bind an exact
// collector receipt to the image on that same message, then reopen only the
// content-addressed file under the configured application cache.
fn import_collected_image(
    db: &Connection, conversation: &str, identity: &str, cache: &Path, destination: &Path,
    cancelled: Option<watch::Receiver<bool>>,
) -> Result<Option<Value>, String> {
    const BAD_RECEIPT: &str = "无法核对本会话的网络图片回执";
    const BAD_FILE: &str = "网络图片缓存不符或已变更，请重新收集图片";
    let mut query = db.prepare(
        "SELECT a.path, a.metadata_json, t.result_json
           FROM chat_attachments a
           JOIN chat_messages m ON m.id = a.message_id
           JOIN chat_tool_calls t ON t.message_id = m.id
          WHERE m.conversation_id = ?1 AND m.role = 'assistant'
            AND a.id = ?2 AND a.type = 'image' AND length(a.metadata_json) BETWEEN 1 AND 65536
            AND t.tool_name = 'collect_web_images' AND t.status = 'completed'
            AND t.completed_at IS NOT NULL AND length(t.result_json) BETWEEN 1 AND 1048576"
    ).map_err(|_| BAD_RECEIPT)?;
    let mut rows = query.query([conversation, identity]).map_err(|_| BAD_RECEIPT)?;
    while let Some(row) = rows.next().map_err(|_| BAD_RECEIPT)? {
        let raw: String = row.get(0).map_err(|_| BAD_RECEIPT)?;
        let metadata: String = row.get(1).map_err(|_| BAD_RECEIPT)?;
        let result: String = row.get(2).map_err(|_| BAD_RECEIPT)?;
        let metadata: Value = serde_json::from_str(&metadata).map_err(|_| BAD_RECEIPT)?;
        let Ok(receipt) = serde_json::from_str::<Value>(&result) else { continue };
        let Some(images) = receipt["images"].as_array() else { continue };
        if !(1..=30).contains(&images.len()) || receipt["saved"].as_u64() != Some(images.len() as u64)
            || !receipt["error"].is_null() || receipt["cancelled"] == true || receipt["isError"] == true
            || receipt["outcomeUnknown"] == true || receipt["resultOmitted"] == true
        { continue; }
        let mut matches = images.iter().filter(|image| image["id"] == identity);
        let Some(image) = matches.next() else { continue };
        if matches.next().is_some() || image["path"].as_str() != Some(raw.as_str())
            || !["sourceUrl", "pageUrl"].iter().all(|&key| image[key] == metadata[key]
                && image[key].as_str().is_some_and(|url| page_url(url, None).is_ok()))
        { continue; }

        let path = paths::absolute(Path::new(&raw))?;
        let root = paths::absolute(&cache.join("chat-references"))?;
        let name = path.file_name().and_then(|n| n.to_str()).ok_or(BAD_FILE)?;
        let (digest, ext) = name.split_once('.').ok_or(BAD_FILE)?;
        if path.parent() != Some(root.as_path()) || digest.len() != 64
            || !digest.bytes().all(|b| b.is_ascii_hexdigit()) || !matches!(ext, "png" | "jpg" | "webp" | "gif")
        { return Err(BAD_FILE.into()); }
        // The guarded handle rejects hardlinks and reparse points and excludes writers.
        let mut file = paths::open_result_file(&path).map_err(|_| BAD_FILE)?;
        let state = file.metadata().map_err(|_| BAD_FILE)?;
        if state.len() > MAX_REFERENCE_BYTES as u64 { return Err(BAD_FILE.into()); }
        let version = chat_service::AttachmentFileVersion::from_metadata(&state);
        let mut bytes = Vec::with_capacity(state.len() as usize);
        Read::by_ref(&mut file).take(MAX_REFERENCE_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|_| BAD_FILE)?;
        if bytes.len() as u64 != state.len() || reference_filename(&bytes)? != name {
            return Err(BAD_FILE.into());
        }
        file.rewind().map_err(|_| BAD_FILE)?;
        let mut output = copy_input(&path, &mut file, &version, destination, identity, cancelled)?;
        output["sourceUrl"] = image["sourceUrl"].clone();
        output["pageUrl"] = image["pageUrl"].clone();
        return Ok(Some(output));
    }
    Ok(None)
}

pub(super) async fn import(
    app: &AppHandle, account: &str, conversation: &str, identity: &str, destination: PathBuf,
    cancelled: Option<watch::Receiver<bool>>,
) -> Result<Value,String> {
    if identity.is_empty() || identity.len() > 256 || identity.chars().any(char::is_control) {
        return Err("请使用当前会话的附件 ID".into());
    }
    let app = app.clone(); let conversation = conversation.to_owned(); let identity = identity.to_owned();
    let account = account.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let attachments = Connection::open_with_flags(database_path(&app), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| "无法读取本会话的附件记录")?;
        if !crate::repositories::chat_repository::owns_chat(&attachments, &conversation)?
            || !crate::commands::license::cached_cloud_account_key_matches(&account)
        {
            return Err("当前账号无法使用这条对话的附件。".into());
        }
        let imported = match chat_service::open_user_media_attachment(attachments,&conversation,&identity) {
            Ok((path,mut source,version)) => copy_input(&path,&mut source,&version,&destination,&identity,cancelled),
            Err(error) => {
                let db = Connection::open_with_flags(database_path(&app), OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|_| "无法读取本会话的网络图片回执")?;
                if !crate::repositories::chat_repository::owns_chat(&db, &conversation)?
                    || !crate::commands::license::cached_cloud_account_key_matches(&account)
                {
                    return Err("当前账号无法使用这条对话的附件。".into());
                }
                import_collected_image(&db, &conversation, &identity, &crate::read_web_image_cache_dir(&app),
                    &destination, cancelled)?.ok_or(error)
            }
        };
        if !crate::commands::license::cached_cloud_account_key_matches(&account) {
            return Err("账号已切换，请重新打开当前会话。".into());
        }
        imported
    }).await.map_err(|_| "附件导入未完成")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn historical_attachment(run: impl FnOnce(&Path, &Value, &Path)) {
        let temp = tempfile::tempdir().unwrap();
        let original = temp.path().join("项目 [第 1 版] & user's page.html");
        let bytes = b"<!doctype html><h1>Original</h1>";
        fs::write(&original, bytes).unwrap();
        let version = chat_service::file_attachment_version(&original).unwrap();
        let identity = format!("sha256:{}", hex::encode(Sha256::digest(bytes)));
        let metadata = json!({"fileVersion":version,"dshFile":{"attachmentId":identity,"bytes":bytes.len()}});
        let database = temp.path().join("test.db");
        let db = Connection::open(&database).unwrap();
        crate::db::schema::ensure_schema(&db).unwrap();
        db.execute_batch(
            "INSERT INTO chat_conversations(id,title,model,created_at,updated_at,account_key)
                 VALUES ('room','test','model',1,2,'test-account'),('unrelated','test','model',1,2,'test-account');
             INSERT INTO chat_messages(id,conversation_id,role,status,created_at)
                 VALUES ('initial','room','user','completed',1),('later','room','user','completed',2);"
        ).unwrap();
        db.execute("INSERT INTO chat_attachments(id,message_id,type,path,metadata_json,created_at)
            VALUES ('first-file','initial','file',?1,?2,1)", [original.to_str().unwrap(), &metadata.to_string()]).unwrap();
        drop(db);
        let open = |room: &str, id: &str| chat_service::open_user_media_attachment(
            Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap(), room, id);
        assert!(open("unrelated", &identity).is_err());
        assert!(open("room", "wrong-id").is_err());
        assert!(open("room", "first-file").is_ok());
        let (path, mut file, version) = open("room", &identity).unwrap();
        let workspace = |owner: &str, room: &str| super::super::dsh_turn::authoring_directory_in(
            temp.path().join("应用 数据 [1]"), owner, room).unwrap();
        let first = workspace(&"a".repeat(64), "room");
        let next = workspace(&"a".repeat(64), "room");
        assert_eq!(first, next);
        let receipt = copy_input(&path, &mut file, &version, &next, &identity, None).unwrap();
        let relative = receipt["workspaceRelativePath"].as_str().unwrap();
        assert!(relative.starts_with("imports/") && !relative.contains('\\'));
        assert_eq!(receipt["copyVerified"], true);
        assert_eq!(receipt["workspace"], next.to_str().unwrap());
        let imported = next.join(relative);
        assert_eq!(Path::new(receipt["path"].as_str().unwrap()), imported);
        assert_eq!(fs::read(&imported).unwrap(), bytes);
        let unrelated = workspace(&"a".repeat(64), "unrelated");
        assert!(!unrelated.join(relative).exists());
        assert!(!workspace(&"b".repeat(64), "room").join(relative).exists());
        run(temp.path(), &receipt, &unrelated);
        assert_eq!(fs::read(&original).unwrap(), bytes);
        fs::write(&imported, vec![0u8; bytes.len()]).unwrap();
        assert!(confirm_import(&imported, bytes.len() as u64, receipt["sha256"].as_str().unwrap(), None).is_err());
        fs::write(&original, b"changed after upload").unwrap();
        assert!(open("room", &identity).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn previous_turn_attachment_uses_the_same_private_workspace_and_verified_copy() {
        historical_attachment(|_, _, _| {});
    }

    #[cfg(windows)]
    #[test]
    fn canonical_project_import_and_command_use_the_same_dos_path() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("项目 空间 [1]");
        fs::create_dir(&root).unwrap();
        let binding = root.canonicalize().unwrap();
        assert!(binding.to_str().unwrap().starts_with(r"\\?\"));
        let source = temp.path().join("副本 [1] & user's.txt");
        fs::write(&source, b"sample").unwrap();
        let version = chat_service::file_attachment_version(&source).unwrap();
        let mut input = File::open(&source).unwrap();
        let receipt = copy_input(&source, &mut input, &version, &binding, "input", None).unwrap();
        let cwd = super::super::project_tool_path(binding);
        assert_eq!(receipt["workspace"], cwd.to_str().unwrap());
        assert!(!cwd.to_str().unwrap().starts_with(r"\\?\"));
        let imported = cwd.join(receipt["workspaceRelativePath"].as_str().unwrap());
        assert_eq!(Path::new(receipt["path"].as_str().unwrap()), imported);
        assert_eq!(fs::read(imported).unwrap(), b"sample");
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires Node and the installed desktop harness dependencies"]
    fn previous_turn_attachment_through_native_file_tools() {
        historical_attachment(|home, receipt, unrelated| {
            let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/tests/fixtures/native-attachment.mjs");
            let mut command = std::process::Command::new("node");
            crate::hide_console_window(&mut command).arg(fixture).arg(json!({
                "home":home,"receipt":receipt,"unrelated":unrelated
            }).to_string());
            let output = command.output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        });
    }

    #[test]
    fn collected_image_import_binds_receipt_cache_and_content_to_this_conversation() {
        use screenshots::image::{DynamicImage, ImageFormat};
        let tmp = tempfile::tempdir().unwrap();
        let workspace = tmp.path().join("workspace");
        let cache = tmp.path().join("cache");
        let directory = cache.join("chat-references");
        fs::create_dir_all(&directory).unwrap();
        fs::create_dir(&workspace).unwrap();
        let png = |width| {
            let mut data = std::io::Cursor::new(Vec::new());
            DynamicImage::new_rgb8(width, 60).write_to(&mut data, ImageFormat::Png).unwrap();
            data.into_inner()
        };
        let bytes = png(80);
        let path = directory.join(reference_filename(&bytes).unwrap());
        fs::write(&path, &bytes).unwrap();
        let db = Connection::open_in_memory().unwrap();
        crate::db::schema::ensure_schema(&db).unwrap();
        db.execute_batch(
            "INSERT INTO chat_conversations(id,title,model,created_at,updated_at) VALUES ('room','deck','model',1,1);
             INSERT INTO chat_messages(id,conversation_id,role,status,created_at)
             VALUES ('answer','room','assistant','streaming',1),('prior','room','assistant','completed',1);"
        ).unwrap();
        let image = json!({"id":"photo","path":path,"sourceUrl":"https://example.org/lamp.png","pageUrl":"https://example.org/lamp"});
        db.execute("INSERT INTO chat_attachments(id,message_id,type,path,metadata_json,created_at)
                    VALUES ('photo','answer','image',?1,?2,1)", [path.to_str().unwrap(), &image.to_string()]).unwrap();
        let import = |room: &str, id: &str, base: &Path| import_collected_image(&db,room,id,base,&workspace,None);
        assert!(import("room","photo",&cache).unwrap().is_none());
        db.execute("INSERT INTO chat_tool_calls(id,message_id,tool_name,result_json,status,created_at,completed_at)
                    VALUES ('fetch','answer','collect_web_images',?1,'completed',1,2)",
                    [json!({"requested":1,"saved":1,"images":[image]}).to_string()]).unwrap();
        assert!(import("other","photo",&cache).unwrap().is_none());
        assert!(import("room","unknown",&cache).unwrap().is_none());
        assert!(import("room","photo",tmp.path()).is_err());
        for mutation in [
            "UPDATE chat_tool_calls SET status='error'",
            "UPDATE chat_tool_calls SET tool_name='generate_image'",
            "UPDATE chat_tool_calls SET message_id='prior'",
            "UPDATE chat_tool_calls SET result_json=json_set(result_json,'$.images[0].id','other')",
            "UPDATE chat_tool_calls SET result_json=json_set(result_json,'$.images[0].path','different.png')",
            "UPDATE chat_tool_calls SET result_json=json_set(result_json,'$.images[0].pageUrl','https://example.org/other')",
            "UPDATE chat_tool_calls SET result_json=json_set(result_json,'$.error','not saved')",
        ] {
            db.execute_batch("SAVEPOINT negative").unwrap();
            db.execute_batch(mutation).unwrap();
            assert!(import("room","photo",&cache).unwrap().is_none(), "{mutation}");
            db.execute_batch("ROLLBACK TO negative; RELEASE negative").unwrap();
        }
        fs::write(&path, png(90)).unwrap();
        assert!(import("room","photo",&cache).is_err());
        assert!(fs::read_dir(&workspace).unwrap().next().is_none());
        fs::write(&path, &bytes).unwrap();
        let receipt = import("room","photo",&cache).unwrap().unwrap();
        assert_eq!(receipt["attachmentId"], "photo");
        assert_eq!(receipt["sourceUrl"], image["sourceUrl"]);
        assert_eq!(receipt["pageUrl"], image["pageUrl"]);
        let copy = Path::new(receipt["path"].as_str().unwrap());
        assert!(copy.starts_with(workspace.join("imports")));
        assert_eq!(fs::read(copy).unwrap(),bytes);
    }

    #[test]
    fn imports_exact_bytes_without_overwrite_and_rejects_bad_hash_or_stop() {
        let temp = tempfile::tempdir().unwrap(); let input = temp.path().join("fixture.step");
        fs::write(&input,b"fixture exact bytes").unwrap();
        let root = temp.path().join("workspace"); fs::create_dir(&root).unwrap();
        let version = chat_service::file_attachment_version(&input).unwrap();
        let id = format!("sha256:{}",hex::encode(Sha256::digest(b"fixture exact bytes")));
        let mut source = File::open(&input).unwrap();
        let receipt = copy_input(&input,&mut source,&version,&root,&id,None).unwrap();
        assert_eq!(fs::read(receipt["path"].as_str().unwrap()).unwrap(),b"fixture exact bytes");
        assert_eq!(fs::read(&input).unwrap(),b"fixture exact bytes");
        assert!(copy_input(&input,&mut File::open(&input).unwrap(),&version,&root,&format!("sha256:{}","0".repeat(64)),None).is_err());
        let (_stop,receiver) = watch::channel(true);
        assert!(copy_input(&input,&mut File::open(&input).unwrap(),&version,&root,"user-file",Some(receiver)).is_err());
    }
}
