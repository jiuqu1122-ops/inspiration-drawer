//! Receipt-backed local image and HTML previews. Never trust renderer-supplied
//! scope, tool metadata, or file contents.
use super::{paths, reveal, PREVIEWS};
use super::super::native_delivery;
use crate::agent::{desktop_harness, AgentRuntimeState};
use base64::Engine;
use desktop_harness::{dsh_turn, HarnessPermission};
use rusqlite::{params, Connection, OpenFlags};
use screenshots::image::{self, ImageFormat};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    io::{Cursor, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::{AppHandle, Manager, State, WebviewWindow};

const DENIED: &str = "没有当前账户、会话和消息对应的预览回执";
const CHANGED: &str = "文件可能已移动、被替换或不再可读，无法预览文件";
const INVALID: &str = "仅支持大小和尺寸在预览范围内的 PNG、JPEG、WebP 或 GIF 图片";
const LIMIT: u64 = 16 * 1024 * 1024;

struct Receipt {
    turn: String,
    delivered: bool,
    presented: bool,
    archive: Option<PathBuf>,
    digest: Option<String>,
    size: Option<u64>,
    dimensions: Option<(u64, u64)>,
    start: u64,
    end: u64,
}

fn local_path(value: &Value) -> Option<PathBuf> {
    value
        .as_str()
        .filter(|s| !s.starts_with(['/', '\\']))
        .and_then(|s| paths::absolute(Path::new(s)).ok())
}

fn same_path(value: &Value, path: &Path) -> bool {
    local_path(value)
        .is_some_and(|candidate| candidate.as_os_str().eq_ignore_ascii_case(path.as_os_str()))
}

// An older reply may have presented a package alongside a workspace image
// without separately presenting the image. Only consider an unambiguous ZIP
// created beside it. Its delivered copy and the exact member are verified below.
fn package_for_image<'a>(files: &'a [Value], path: &Path) -> Option<(PathBuf, &'a Value)> {
    let parent = path.parent()?;
    let mut matches = files.iter().filter_map(|file| {
        let source = local_path(&file["sourcePath"])?;
        let package = local_path(&file["path"])?;
        (source
            .parent()?
            .as_os_str()
            .eq_ignore_ascii_case(parent.as_os_str())
            && package.extension()?.eq_ignore_ascii_case("zip")
            && package.file_name()? == source.file_name()?)
        .then_some((package, file))
    });
    let package = matches.next()?;
    matches.next().is_none().then_some(package)
}

fn receipt(
    db: &Connection,
    conversation: &str,
    message: &str,
    path: &Path,
    call_id: Option<&str>,
) -> Result<Receipt, String> {
    let mut query = db.prepare(
        "SELECT json_extract(m.metadata_json,'$.dshTurnId'),m.created_at,t.completed_at,
                t.tool_name,t.arguments_json,t.result_json
         FROM chat_messages m JOIN chat_tool_calls t ON t.message_id=m.id
         WHERE m.id=?1 AND m.conversation_id=?2 AND m.role='assistant'
           AND (?3 IS NULL OR t.id=?3)
           AND t.status='completed' AND t.tool_name IN ('view_image','read_image','present','document_render')
           AND t.completed_at>=m.created_at AND t.completed_at>=t.created_at
           AND length(t.result_json)<=2097152 ORDER BY t.completed_at DESC"
    ).map_err(|_| DENIED)?;
    let mut rows = query
        .query(params![message, conversation, call_id])
        .map_err(|_| DENIED)?;
    let mut package = None;
    let mut ambiguous = false;
    while let Some(row) = rows.next().map_err(|_| DENIED)? {
        let tool: String = row.get(3).map_err(|_| DENIED)?;
        let raw: String = row.get(5).map_err(|_| DENIED)?;
        let Ok(result) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if result["source"] != "dsh-native"
            || result["nativeTool"] != tool
            || !result["error"].is_null()
            || result["outcomeUnknown"] == true
        {
            continue;
        }
        let delivered = matches!(tool.as_str(), "present" | "document_render");
        let mut archive = None;
        let (sha, size, dimensions) = if delivered {
            let Some(files) = result["files"].as_array() else {
                continue;
            };
            let file = if let Some(file) = files.iter().find(|file| same_path(&file["path"], path))
            {
                file
            } else if tool == "present" && call_id.is_none() && image_format(path).is_some() {
                let Some((zip, file)) = package_for_image(files, path) else {
                    continue;
                };
                archive = Some(zip);
                file
            } else {
                continue;
            };
            let size = file["bytes"].as_u64().ok_or(DENIED)?;
            (file.get("sha256"), Some(size), None)
        } else {
            if result["operation"] != "image_view" || result["imageCount"] != 1 {
                continue;
            }
            let legacy = tool == "view_image"
                && result.get("sourcePath").is_none()
                && result.get("sourceSha256").is_none();
            let source = if legacy {
                &result["sourceInput"]
            } else {
                &result["sourcePath"]
            };
            if !same_path(source, path) {
                continue;
            }
            let raw: String = row.get(4).map_err(|_| DENIED)?;
            let args: Value = serde_json::from_str(&raw).map_err(|_| DENIED)?;
            let key = if tool == "read_image" {
                "file_path"
            } else {
                "input"
            };
            if args[key].as_str().is_none() || args[key] != result["sourceInput"] {
                continue;
            }
            if legacy {
                (
                    None,
                    None,
                    Some((
                        result["width"].as_u64().ok_or(DENIED)?,
                        result["height"].as_u64().ok_or(DENIED)?,
                    )),
                )
            } else {
                (Some(&result["sourceSha256"]), None, None)
            }
        };
        let digest = sha
            .map(|value| {
                value
                    .as_str()
                    .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
                    .map(str::to_owned)
                    .ok_or(DENIED)
            })
            .transpose()?;
        let proof = Receipt {
            turn: row.get(0).map_err(|_| DENIED)?,
            start: row.get(1).map_err(|_| DENIED)?,
            end: row.get(2).map_err(|_| DENIED)?,
            delivered,
            presented: tool == "present",
            archive,
            digest,
            size,
            dimensions,
        };
        if proof.archive.is_none() {
            return Ok(proof);
        }
        // Prefer direct receipts, including ones whose original has since
        // changed. Never use a ZIP to override a direct read or delivery.
        ambiguous |= package.replace(proof).is_some();
    }
    package.filter(|_| !ambiguous).ok_or_else(|| DENIED.into())
}

fn verified_bytes(path: &Path, proof: &Receipt, limit: u64) -> Result<Vec<u8>, String> {
    let bytes = {
        let _held =
            paths::lock_directories(path.parent().ok_or(DENIED)?, false).map_err(|_| CHANGED)?;
        let file = paths::open_result_file(path).map_err(|_| CHANGED)?;
        let resolved =
            paths::absolute(&path.canonicalize().map_err(|_| CHANGED)?).map_err(|_| CHANGED)?;
        if !resolved.as_os_str().eq_ignore_ascii_case(path.as_os_str()) {
            return Err(DENIED.into());
        }
        let info = file.metadata().map_err(|_| CHANGED)?;
        let modified = info
            .modified()
            .map_err(|_| CHANGED)?
            .duration_since(UNIX_EPOCH)
            .map_err(|_| CHANGED)?
            .as_millis() as u64;
        if !(1..=limit).contains(&info.len())
            || proof.size.is_some_and(|size| size != info.len())
            || proof.digest.is_none() && !(proof.start..=proof.end).contains(&modified)
        {
            return Err(CHANGED.into());
        }
        let mut bytes = Vec::with_capacity(info.len() as usize);
        file.take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| CHANGED)?;
        if bytes.len() as u64 != info.len() {
            return Err(CHANGED.into());
        }
        bytes
    };
    if proof
        .digest
        .as_ref()
        .is_some_and(|sha| !sha.eq_ignore_ascii_case(&hex::encode(Sha256::digest(&bytes))))
    {
        return Err(CHANGED.into());
    }
    Ok(bytes)
}

fn preview_html(path: &Path, proof: &Receipt) -> Result<String, String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    if !proof.presented || !(ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm")) {
        return Err(DENIED.into());
    }
    // Older present receipts have no digest. verified_bytes still checks the
    // byte count and the original message-to-receipt modification time window.
    let bytes = verified_bytes(path, proof, 2_000_000)?;
    let source = String::from_utf8(bytes).map_err(|_| "HTML 预览仅支持 UTF-8 文本")?;
    if source.trim().is_empty() || source.contains('\0') {
        return Err("HTML 内容为空或格式无效".into());
    }
    Ok(source)
}

fn image_format(path: &Path) -> Option<ImageFormat> {
    Some(
        match path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "png" => ImageFormat::Png,
            "jpg" | "jpeg" => ImageFormat::Jpeg,
            "webp" => ImageFormat::WebP,
            "gif" => ImageFormat::Gif,
            _ => return None,
        },
    )
}

fn packaged_image(path: &Path, archive: &Path, proof: &Receipt) -> Result<Vec<u8>, String> {
    let name = path.file_name().and_then(|s| s.to_str()).ok_or(DENIED)?;
    let source = verified_bytes(archive, proof, LIMIT)?;
    let mut zip = zip::ZipArchive::new(Cursor::new(source)).map_err(|_| INVALID)?;
    let index = zip.index_for_name(name).ok_or(DENIED)?;
    {
        let entry = zip.by_index_raw(index).map_err(|_| INVALID)?;
        if !entry.is_file()
            || entry.is_symlink()
            || !(1..=LIMIT).contains(&entry.size())
            || !matches!(
                entry.compression(),
                zip::CompressionMethod::Stored | zip::CompressionMethod::Deflated
            )
        {
            return Err(INVALID.into());
        }
    }
    // Never extract to disk or grant access to arbitrary archive contents.
    // Both the workspace file and its delivered duplicate must still agree.
    let entry = zip.by_index(index).map_err(|_| INVALID)?;
    let size = entry.size();
    let mut bytes = Vec::with_capacity(size as usize);
    entry
        .take(size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    if bytes.len() as u64 != size {
        return Err(INVALID.into());
    }
    let original = Receipt {
        turn: proof.turn.clone(),
        delivered: false,
        presented: false,
        archive: None,
        digest: None,
        size: Some(size),
        dimensions: None,
        start: proof.start,
        end: proof.end,
    };
    if verified_bytes(path, &original, LIMIT)? != bytes {
        return Err(CHANGED.into());
    }
    Ok(bytes)
}

fn preview(path: &Path, proof: &Receipt) -> Result<String, String> {
    if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("svg")) {
        if !proof.presented || proof.archive.is_some() {
            return Err(DENIED.into());
        }
        let bytes = verified_bytes(path, proof, 8 * 1024 * 1024)?;
        let png = dsh_turn::verification::render_svg(&bytes, 1600.0)
            .ok_or("无法预览此 SVG 文件")?;
        return Ok(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        ));
    }
    let format = image_format(path).ok_or(INVALID)?;
    let bytes = match &proof.archive {
        Some(archive) => packaged_image(path, archive, proof)?,
        None => verified_bytes(path, proof, LIMIT)?,
    };
    if image::guess_format(&bytes).ok() != Some(format) {
        return Err(INVALID.into());
    }
    let (width, height) = image::io::Reader::with_format(Cursor::new(&bytes), format)
        .into_dimensions()
        .map_err(|_| INVALID)?;
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 24 * 1024 * 1024
    {
        return Err(INVALID.into());
    }
    if proof
        .dimensions
        .is_some_and(|pair| pair != (width.into(), height.into()))
    {
        return Err(CHANGED.into());
    }
    let mut reader = image::io::Reader::with_format(Cursor::new(bytes), format);
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    let mut decoded = reader.decode().map_err(|_| INVALID)?;
    if width > 1600 || height > 1600 {
        decoded = decoded.thumbnail(1600, 1600);
    }
    let mut output = Cursor::new(Vec::new());
    decoded
        .to_rgba8()
        .write_to(&mut output, ImageFormat::Png)
        .map_err(|_| INVALID)?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(output.into_inner())
    ))
}

#[tauri::command]
pub async fn chat_preview_reply_image(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    message_id: String,
    path: String,
    call_id: Option<String>,
) -> Result<String, String> {
    load_preview(
        window,
        app,
        state,
        conversation_id,
        message_id,
        path,
        call_id,
        preview,
    )
    .await
}

#[tauri::command]
pub async fn chat_preview_reply_html(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    message_id: String,
    path: String,
    call_id: String,
) -> Result<String, String> {
    load_preview(
        window,
        app,
        state,
        conversation_id,
        message_id,
        path,
        Some(call_id),
        preview_html,
    )
    .await
}

async fn load_preview(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    message_id: String,
    path: String,
    call_id: Option<String>,
    render: fn(&Path, &Receipt) -> Result<String, String>,
) -> Result<String, String> {
    let permission = desktop_harness::desktop_harness_permission(
        window.clone(),
        app.clone(),
        state.clone(),
        conversation_id.clone(),
        None,
    )?;
    let project = desktop_harness::desktop_harness_project(
        window,
        app.clone(),
        state,
        conversation_id.clone(),
    )?;
    let unbound_full = project.is_none() && permission == HarnessPermission::Full;
    let work = paths::absolute(&desktop_harness::local_project_root(
        &app,
        &conversation_id,
        permission,
        project,
    )?)?;
    if !Path::new(&path).is_absolute() {
        return Err(DENIED.into());
    }
    let item = reveal::resolve(&path, &work, None)?;
    let data = app.path().app_data_dir().map_err(|_| DENIED)?;
    let private = desktop_harness::conversation_execution_directory(&app, &conversation_id);
    let roots = crate::result_storage::chat_roots(&app)?;
    let account = desktop_harness::automation_account_key(&app).await?;
    let owner = account.clone();
    let permit = PREVIEWS.acquire().await.map_err(|_| CHANGED)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let db = Connection::open_with_flags(
            data.join("library.db"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|_| DENIED)?;
        db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")
            .map_err(|_| DENIED)?;
        if !crate::repositories::chat_repository::owns_chat(&db, &conversation_id)?
            || !crate::commands::license::cached_cloud_account_key_matches(&owner)
        {
            return Err(DENIED.into());
        }
        // A trace thumbnail must never resolve to a newer render of the same filename.
        let proof = receipt(
            &db,
            &conversation_id,
            &message_id,
            &item,
            call_id.as_deref(),
        )?;
        let workspace = dsh_turn::preview_workspace(
            &data.join("dsh-runtime-v2"),
            &owner,
            &conversation_id,
            &proof.turn,
        )?;
        let office = data.join("harness/local-features/office");
        if proof.delivered {
            if proof.archive.is_some() && !reveal::below(&item, &workspace) {
                return Err(DENIED.into());
            }
            native_delivery::candidate(
                proof.archive.as_deref().unwrap_or(&item),
                &owner,
                &conversation_id,
                &roots,
                &office,
            )?
            .ok_or(DENIED)?;
        } else if reveal::below(&item, &office) || roots.iter().any(|r| reveal::below(&item, r)) {
            // A later read_image call may refer to a file delivered by an
            // earlier message. Require both receipts and check the read digest.
            if proof.digest.is_none() || !verified_delivery(&db, &item, &owner, &conversation_id, &roots, &office)? {
                return Err(DENIED.into());
            }
        } else if !(reveal::below(&item, &workspace)
            || reveal::work_item(&item, &work, &private, &data, unbound_full))
        {
            return Err(DENIED.into());
        }
        render(&item, &proof)
    })
    .await
    .map_err(|_| CHANGED)??;
    if !crate::commands::license::cached_cloud_account_key_matches(&account) {
        return Err(DENIED.into());
    }
    Ok(result)
}

fn verified_delivery(
    db: &Connection, path: &Path, owner: &str, conversation: &str, roots: &[PathBuf], office: &Path,
) -> Result<bool, String> {
    Ok(native_delivery::candidate(path, owner, conversation, roots, office)?.is_some()
        && native_delivery::receipt(db, conversation, path)?)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn fixture(tool: &str, args: Value, body: Value) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE chat_messages(id TEXT,conversation_id TEXT,role TEXT,metadata_json TEXT,created_at INTEGER);
            CREATE TABLE chat_tool_calls(message_id TEXT,tool_name TEXT,status TEXT,arguments_json TEXT,result_json TEXT,created_at INTEGER,completed_at INTEGER,id TEXT);
            INSERT INTO chat_messages VALUES('msg','chat','assistant','{\"dshTurnId\":\"turn\"}',1);").unwrap();
        db.execute(
            "INSERT INTO chat_tool_calls VALUES('msg',?1,'completed',?2,?3,2,3999999999999,'first')",
            params![tool, args.to_string(), body.to_string()],
        )
        .unwrap();
        db
    }

    #[test]
    fn svg_preview_renders_large_present_files_and_checks_legacy_and_current_receipts() {
        let temp = tempfile::tempdir().unwrap();
        let path = paths::absolute(&temp.path().join("vector.SVG")).unwrap();
        let source = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1000"><path fill="red" d="M0 0H2000V1000H0Z"/><!--{}--></svg>"#,
            "a".repeat(1_260_000)
        );
        fs::write(&path, &source).unwrap();
        let db = fixture("present", json!({}), json!({"source":"dsh-native","nativeTool":"present",
            "files":[{"path":path,"bytes":source.len(),"sha256":hex::encode(Sha256::digest(source.as_bytes()))}]}));
        let mut proof = receipt(&db, "chat", "msg", &path, Some("first")).unwrap();
        let url = preview(&path, &proof).unwrap();
        let png = base64::engine::general_purpose::STANDARD
            .decode(url.strip_prefix("data:image/png;base64,").unwrap()).unwrap();
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(image.dimensions(), (1600, 800));
        assert_eq!(image.get_pixel(100, 100).0, [255, 0, 0, 255]);
        fs::write(&path, source.replace("red", "tan")).unwrap();
        assert!(preview(&path, &proof).is_err());
        proof.digest = None;
        assert!(preview(&path, &proof).is_ok());
        proof.end = 2;
        assert!(preview(&path, &proof).is_err());
        proof.end = u64::MAX;
        proof.presented = false;
        assert!(preview(&path, &proof).is_err());
    }

    #[test]
    fn html_requires_the_exact_present_copy_and_refuses_changed_or_unrelated_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = paths::absolute(&temp.path().join("页面 01.html")).unwrap();
        let source = format!("<button>1</button><!--{}-->", "a".repeat(715_000));
        fs::write(&path, &source).unwrap();
        let digest = hex::encode(Sha256::digest(source.as_bytes()));
        let result = json!({"source":"dsh-native","nativeTool":"present",
            "files":[{"path":path,"bytes":source.len(),"sha256":digest}]});
        let db = fixture("present", json!({}), result);
        let mut proof = receipt(&db, "chat", "msg", &path, Some("first")).unwrap();
        assert_eq!(preview_html(&path, &proof).unwrap(), source);
        assert!(preview(&path, &proof).is_err());
        assert!(receipt(&db, "chat", "msg", &path, Some("other")).is_err());
        assert!(receipt(&db, "chat", "different", &path, Some("first")).is_err());
        assert!(preview_html(&path.with_extension("txt"), &proof).is_err());
        fs::write(&path, source.replace("1", "2")).unwrap();
        assert!(preview_html(&path, &proof).is_err());
        proof.digest = None;
        fs::write(&path, &source).unwrap();
        assert_eq!(preview_html(&path, &proof).unwrap(), source);
        proof.end = 2;
        assert!(preview_html(&path, &proof).is_err());
        proof.end = u64::MAX;
        proof.presented = false;
        assert!(preview_html(&path, &proof).is_err());
        proof.presented = true;
        for bytes in [vec![0xff], vec![0], vec![b'a'; 2_000_001]] {
            fs::write(&path, &bytes).unwrap();
            proof.size = Some(bytes.len() as u64);
            assert!(preview_html(&path, &proof).is_err());
        }
    }

    #[test]
    fn reply_image_matches_the_message_and_rejects_replacements_or_links() {
        let temp = tempfile::tempdir().unwrap();
        let path = paths::absolute(&temp.path().join("图片 01.png")).unwrap();
        image::DynamicImage::new_rgb8(12, 6).save(&path).unwrap();
        let original = fs::read(&path).unwrap();
        let digest = hex::encode(Sha256::digest(&original));
        let result = json!({"source":"dsh-native","nativeTool":"read_image","operation":"image_view",
            "imageCount":1,"sourcePath":path,"sourceInput":"图片 01.png","sourceSha256":digest});
        let db = fixture("read_image", json!({"file_path":"图片 01.png"}), result);
        let proof = receipt(&db, "chat", "msg", &path, None).unwrap();
        assert_eq!(proof.turn, "turn");
        assert!(preview(&path, &proof)
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(receipt(&db, "chat", "other", &path, None).is_err());
        assert!(receipt(&db, "other", "msg", &path, None).is_err());
        assert!(receipt(&db, "chat", "msg", &temp.path().join("other.png"), None).is_err());
        fs::hard_link(&path, temp.path().join("alias.png")).unwrap();
        assert!(preview(&path, &proof).is_err());
        fs::remove_file(temp.path().join("alias.png")).unwrap();
        image::DynamicImage::new_rgba8(12, 6).save(&path).unwrap();
        assert!(preview(&path, &proof).is_err());
        db.execute("UPDATE chat_tool_calls SET status='error'", [])
            .unwrap();
        assert!(receipt(&db, "chat", "msg", &path, None).is_err());
    }

    #[test]
    fn reply_image_steps_do_not_share_overwritten_pages() {
        let temp = tempfile::tempdir().unwrap();
        let path = paths::absolute(&temp.path().join("p1.png")).unwrap();
        image::DynamicImage::new_rgb8(12, 6).save(&path).unwrap();
        let digest = hex::encode(Sha256::digest(fs::read(&path).unwrap()));
        let old = json!({"source":"dsh-native","nativeTool":"read_image","operation":"image_view",
            "imageCount":1,"sourcePath":path,"sourceInput":"p1.png","sourceSha256":"0".repeat(64)});
        let db = fixture("read_image", json!({"file_path":"p1.png"}), old);
        db.execute("INSERT INTO chat_tool_calls SELECT message_id,tool_name,status,arguments_json,
            json_set(result_json,'$.sourceSha256',?1),created_at,completed_at+1,'second' FROM chat_tool_calls", [digest]).unwrap();
        let step = |id| receipt(&db, "chat", "msg", &path, Some(id));
        assert!(preview(&path, &step("first").unwrap()).is_err());
        assert!(preview(&path, &step("second").unwrap()).is_ok());
        assert!(step("unknown").is_err());
    }

    #[test]
    fn reply_image_legacy_receipts_require_time_and_original_dimensions() {
        let temp = tempfile::tempdir().unwrap();
        let path = paths::absolute(&temp.path().join("layout.png")).unwrap();
        image::DynamicImage::new_rgb8(380, 330).save(&path).unwrap();
        let result = json!({"source":"dsh-native","nativeTool":"view_image","operation":"image_view",
            "imageCount":1,"sourceInput":path,"width":380,"height":330});
        let db = fixture("view_image", json!({"input":path}), result);
        let mut proof = receipt(&db, "chat", "msg", &path, None).unwrap();
        assert!(preview(&path, &proof).is_ok());
        proof.dimensions = Some((381, 330));
        assert!(preview(&path, &proof).is_err());
        proof.dimensions = Some((380, 330));
        proof.end = 4;
        assert!(preview(&path, &proof).is_err());
    }

    #[test]
    fn previously_delivered_images_require_the_original_scope_and_receipt() {
        let temp = tempfile::tempdir().unwrap();
        let office = temp.path().join("office");
        let owner = "a".repeat(64);
        let path = office.join(native_delivery::scope(&owner, "chat").unwrap())
            .join("artifact-Ab3tY0/0ec8e906-aeba-4e1f-9cf3-81ea095d3342/preview.png");
        let db = fixture("present", json!({}), json!({"source":"dsh-native",
            "nativeTool":"present","files":[{"path":path}]}));
        assert!(verified_delivery(&db, &path, &owner, "chat", &[], &office).unwrap());
        assert!(!verified_delivery(&db, &path, &owner, "other", &[], &office).unwrap());
        assert!(!verified_delivery(&db, &path, &"b".repeat(64), "chat", &[], &office).unwrap());
        assert!(!verified_delivery(&db, &path.with_file_name("other.png"), &owner, "chat", &[], &office).unwrap());
        db.execute("UPDATE chat_tool_calls SET status='error'", []).unwrap();
        assert!(!verified_delivery(&db, &path, &owner, "chat", &[], &office).unwrap());
    }

    #[test]
    fn reply_image_delivery_only_authorizes_the_named_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = paths::absolute(&temp.path().join("image.png")).unwrap();
        let source = temp.path().join("unverified.png");
        image::DynamicImage::new_rgb8(64, 32).save(&path).unwrap();
        let bytes = fs::read(&path).unwrap();
        for tool in ["present", "document_render"] {
            let db = fixture(
                tool,
                json!({}),
                json!({"source":"dsh-native","nativeTool":tool,
                "files":[{"path":path,"sourcePath":source,"bytes":bytes.len(),"sha256":hex::encode(Sha256::digest(&bytes))}]}),
            );
            let proof = receipt(&db, "chat", "msg", &path, None).unwrap();
            assert!(proof.delivered);
            assert!(preview(&path, &proof).is_ok());
            assert!(receipt(&db, "chat", "msg", &source, None).is_err());
        }
    }

    #[test]
    fn reply_image_accepts_only_the_identical_workspace_copy_in_a_presented_package() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let root = paths::absolute(temp.path()).unwrap();
        let image = root.join("workspace").join("Preview.png");
        fs::create_dir(image.parent().unwrap()).unwrap();
        image::DynamicImage::new_rgb8(32, 24).save(&image).unwrap();
        let pixels = fs::read(&image).unwrap();
        let archive = root.join("Product.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
        zip.start_file("Preview.png", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&pixels).unwrap();
        drop(zip.finish().unwrap());
        let source = image.with_file_name("Product.zip");
        let file = json!({"path": archive, "sourcePath": source, "bytes": fs::metadata(&archive).unwrap().len()});
        let db = fixture(
            "present",
            json!({}),
            json!({"source":"dsh-native", "nativeTool":"present", "files":[file]}),
        );
        let proof = receipt(&db, "chat", "msg", &image, None).unwrap();
        assert_eq!(proof.archive.as_ref(), Some(&archive));
        assert!(preview(&image, &proof)
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(receipt(&db, "chat", "msg", &image, Some("first")).is_err());
        assert!(receipt(&db, "other", "msg", &image, None).is_err());
        assert!(receipt(&db, "chat", "other", &image, None).is_err());
        assert!(receipt(
            &db,
            "chat",
            "msg",
            &root.join("other").join("Preview.png"),
            None
        )
        .is_err());
        assert!(receipt(&db, "chat", "msg", &image.with_extension("html"), None).is_err());
        assert!(preview(&image.with_file_name("Unknown.png"), &proof).is_err());
        let mut wrong = pixels.clone();
        wrong[0] ^= 1;
        fs::write(&image, wrong).unwrap();
        assert!(matches!(preview(&image,&proof), Err(e) if e == CHANGED));
        fs::write(&image, pixels).unwrap();
        fs::write(&archive, b"changed").unwrap();
        assert!(matches!(preview(&image,&proof), Err(e) if e == CHANGED));
    }

    #[test]
    #[ignore = "requires an explicitly selected, local, read-only preview fixture"]
    fn reply_image_existing_receipt() {
        let db = Connection::open_with_flags(
            std::env::var_os("IMAGE_TEST_DB").unwrap(),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        db.execute_batch("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;")
            .unwrap();
        let image =
            paths::absolute(Path::new(&std::env::var_os("IMAGE_TEST_PATH").unwrap())).unwrap();
        let proof = receipt(
            &db,
            &std::env::var("IMAGE_TEST_CHAT").unwrap(),
            &std::env::var("IMAGE_TEST_MESSAGE").unwrap(),
            &image,
            None,
        )
        .unwrap();
        let url = preview(&image, &proof).unwrap();
        assert!(url.starts_with("data:image/png;base64,"));
        assert!(url.len() > 128);
    }
}
