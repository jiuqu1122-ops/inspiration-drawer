use super::{conversation_execution_directory, desktop_harness_permission, desktop_harness_project, validate_session, AgentRuntimeState, HarnessPermission};
use base64::Engine;
use rusqlite::params;
use screenshots::image::{codecs::jpeg::JpegEncoder, io::Reader, ImageFormat};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs::{self, File}, io::{Cursor, Read, Write}, path::{Path, PathBuf}, time::{Duration, UNIX_EPOCH}};
use tauri::{AppHandle, Manager, State, WebviewWindow};

const MAX_RENDER_BYTES: u64 = 32_000_000;

fn saved_renders(stdout: &str) -> impl Iterator<Item = &str> {
    stdout.lines().filter_map(|line| {
        let line = line.trim();
        let value = line.strip_prefix("Saved: ")
            .or_else(|| line.split_once("| Saved: ").map(|(_, value)| value))?
            .trim();
        value.strip_prefix('\'').and_then(|value| value.strip_suffix('\''))
            .or_else(|| value.strip_prefix('"').and_then(|value| value.strip_suffix('"')))
            .filter(|value| !value.is_empty() && value.len() <= 2048 && !value.chars().any(char::is_control))
    })
}

fn verified_render(path: &Path, roots: &[PathBuf], started: u64, finished: u64) -> Option<(PathBuf, Vec<u8>)> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    let expected_format = match extension.as_str() {
        "png" => ImageFormat::Png,
        "jpg" | "jpeg" => ImageFormat::Jpeg,
        "webp" => ImageFormat::WebP,
        _ => return None,
    };
    let path = path.canonicalize().ok()?;
    if !roots.iter().any(|root| path.starts_with(root)) {
        return None;
    }
    let file = File::open(&path).ok()?;
    let metadata = file.metadata().ok()?;
    let modified = metadata.modified().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_RENDER_BYTES
        || modified < UNIX_EPOCH + Duration::from_millis(started.saturating_sub(2500))
        || modified > UNIX_EPOCH + Duration::from_millis(finished.saturating_add(2500))
    {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_RENDER_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != metadata.len() { return None; }
    let reader = Reader::new(Cursor::new(&bytes)).with_guessed_format().ok()?;
    if reader.format() != Some(expected_format) {
        return None;
    }
    let (width, height) = reader.into_dimensions().ok()?;
    (width != 0 && height != 0 && u64::from(width) * u64::from(height) <= 40_000_000).then_some((path, bytes))
}

fn cache_render(cache: &Path, original: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    fs::create_dir_all(cache)?;
    let extension = original.extension().unwrap_or_default().to_string_lossy();
    let path = cache.join(format!("{}.{extension}", hex::encode(Sha256::digest(bytes))));
    if !path.is_file() {
        let mut file = tempfile::NamedTempFile::new_in(cache)?;
        file.write_all(bytes)?;
        match file.persist_noclobber(&path) {
            Ok(_) => (),
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.error),
        }
    }
    Ok(path)
}

fn previews_from_message(app: &AppHandle, conversation_id: &str, message_id: &str, roots: Vec<PathBuf>, names: Option<&[String]>) -> Result<Vec<Value>, String> {
    let conn = crate::db::connection::open_connection(app)?;
    let mut statement = conn.prepare(
        "SELECT t.id, t.arguments_json, t.result_json, t.created_at, t.completed_at
         FROM chat_tool_calls t JOIN chat_messages m ON t.message_id = m.id
         WHERE m.conversation_id = ?1 AND m.id = ?2 AND m.role = 'assistant'
           AND t.tool_name = 'local_project' AND t.status = 'completed'
           AND t.result_json IS NOT NULL AND t.completed_at IS NOT NULL
         ORDER BY t.created_at DESC LIMIT 80",
    ).map_err(|error| error.to_string())?;
    let rows = statement.query_map(params![conversation_id, message_id], |row| Ok((
        row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,
        row.get::<_, u64>(3)?, row.get::<_, u64>(4)?,
    ))).map_err(|error| error.to_string())?;
    let display_roots: Vec<_> = roots.iter().map(|root| PathBuf::from(crate::display_local_path(root))).collect();
    let cache = crate::get_user_data_dir(app).join("harness").join("blender-preview-cache");
    let limit = if names.is_some() { 2 } else { 8 };
    let mut seen = HashSet::new();
    let mut previews = Vec::new();
    for row in rows {
        let (id, args, result, started, finished) = row.map_err(|error| error.to_string())?;
        let Ok(args) = serde_json::from_str::<Value>(&args) else { continue; };
        if args["operation"] != "run" || !args["command"].as_str().is_some_and(|command| command.to_ascii_lowercase().contains("blender")) {
            continue;
        }
        let Ok(result) = serde_json::from_str::<Value>(&result) else { continue; };
        if result["exitCode"].as_i64() != Some(0) || result["timedOut"] == true || result["sandbox"]["denied"] == true {
            continue;
        }
        let Some(stdout) = result["stdout"].as_str() else { continue; };
        for (index, rendered) in saved_renders(stdout).enumerate() {
            let path = Path::new(rendered);
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else { continue; };
            if !path.is_absolute() || !display_roots.iter().chain(&roots).any(|root| path.starts_with(root))
                || names.is_some_and(|names| !names.is_empty() && !names.iter().any(|item| item == name)) {
                continue;
            }
            let Some((path, bytes)) = verified_render(path, &roots, started, finished) else { continue; };
            if seen.insert(path.clone()) {
                let cached = cache_render(&cache, &path, &bytes).map_err(|error| error.to_string())?;
                previews.push(json!({
                    "id": format!("{id}:blender:{index}"),
                    "type": "image",
                    "path": crate::display_local_path(&cached),
                    "name": name
                }));
            }
            if previews.len() >= limit { return Ok(previews); }
        }
    }
    Ok(previews)
}

fn review_thumbnails(previews: &mut Vec<Value>) {
    previews.retain_mut(|preview| {
        let Some(path) = preview["path"].as_str() else { return false; };
        let Ok(image) = Reader::open(path).and_then(|reader| reader.with_guessed_format())
            .map_err(screenshots::image::ImageError::IoError).and_then(|reader| reader.decode()) else { return false; };
        let mut jpeg = Vec::new();
        if JpegEncoder::new_with_quality(&mut jpeg, 82).encode_image(&image.thumbnail(1080, 1080).to_rgb8()).is_err() {
            return false;
        }
        let data = base64::engine::general_purpose::STANDARD.encode(jpeg);
        if data.len() > 850_000 { return false; }
        preview["imageData"] = json!(format!("data:image/jpeg;base64,{data}"));
        true
    });
}

#[tauri::command]
pub async fn desktop_harness_blender_previews(
    window: WebviewWindow, app: AppHandle, state: State<'_, AgentRuntimeState>,
    conversation_id: String, message_id: String, review_names: Option<Vec<String>>,
) -> Result<Vec<Value>, String> {
    validate_session(&window, &conversation_id)?;
    let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), conversation_id.clone(), None)?;
    let project = desktop_harness_project(window, app.clone(), state, conversation_id.clone())?;
    let root = project.or_else(|| (permission == HarnessPermission::Full).then(|| app.path().home_dir().ok()).flatten());
    let private = conversation_execution_directory(&app, &conversation_id);
    tauri::async_runtime::spawn_blocking(move || {
        let roots = std::iter::once(private).chain(root).filter_map(|path| path.canonicalize().ok()).collect();
        if let Some(names) = &review_names {
            if names.len() > 2 || names.iter().any(|name| name.is_empty() || name.len() > 255 || name.contains(['/', '\\'])) {
                return Err("最多检查两张已渲染的图片，请使用文件名。".into());
            }
        }
        let mut previews = previews_from_message(&app, &conversation_id, &message_id, roots, review_names.as_deref())?;
        if review_names.is_some() {
            review_thumbnails(&mut previews);
        }
        Ok(previews)
    }).await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use screenshots::image::{Rgb, RgbImage};
    use std::time::SystemTime;

    #[test]
    fn uses_only_render_lines_and_fresh_images_inside_the_workspace() {
        let stdout = "00:05.172  render | Saved: 'C:\\A B\\front.png'\nInfo: Saved as \"model.blend\"\nSaved: \"detail.jpg\"";
        assert_eq!(saved_renders(stdout).collect::<Vec<_>>(), ["C:\\A B\\front.png", "detail.jpg"]);
        let workspace = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let valid = workspace.path().join("front.png");
        let outside = other.path().join("front.png");
        let image = RgbImage::from_pixel(4, 4, Rgb([50, 100, 150]));
        image.save(&valid).unwrap();
        image.save(&outside).unwrap();
        let root = workspace.path().canonicalize().unwrap();
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        assert_eq!(verified_render(&valid, std::slice::from_ref(&root), now, now).map(|(path, _)| path), valid.canonicalize().ok());
        assert_eq!(verified_render(&outside, std::slice::from_ref(&root), now, now), None);
        assert_eq!(verified_render(&valid, &[root], now - 10_000, now - 10_000), None);
    }
}
