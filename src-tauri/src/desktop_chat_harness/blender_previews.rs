use super::{conversation_execution_directory, desktop_harness_permission, desktop_harness_project, validate_session, AgentRuntimeState, HarnessPermission};
use base64::Engine;
use crate::commands::{chat_files::preview::paths, license};
use rusqlite::{params, Connection, OpenFlags};
use screenshots::image::{codecs::jpeg::JpegEncoder, io::Reader, ImageFormat};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs::{self, File}, io::{Cursor, Read, Write}, path::{Path, PathBuf}, time::{Duration, UNIX_EPOCH}};
use tauri::{AppHandle, Manager, State, WebviewWindow};

const MAX_RENDER_BYTES: u64 = 32_000_000;
const DISPLAY_LIMIT: usize = 16;
const REVIEW_LIMIT: usize = 2;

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

fn frame_key(rendered: &str) -> Option<(&str, &str, u64)> {
    let (stem, extension) = rendered.rsplit_once('.')?;
    let prefix = stem.trim_end_matches(|ch: char| ch.is_ascii_digit());
    Some((prefix, extension, stem[prefix.len()..].parse().ok()?))
}

fn prioritize_sequence(renders: &mut [(usize, &str)], slots: usize) {
    if slots < 2 || renders.len() <= slots { return; }
    let Some((prefix, extension, first)) = frame_key(renders[0].1) else { return; };
    // Only a single continuous run of logged files is a sequence. Mixed
    // views, changed directories and numbering gaps keep the original order.
    for (offset, (_, path)) in renders.iter().enumerate().skip(1) {
        let Some(number) = first.checked_add(offset as u64) else { return; };
        if frame_key(path) != Some((prefix, extension, number)) { return; }
    }
    // Prefer both ends and evenly spaced intermediate frames. Leave all
    // other logged candidates available if a preferred image fails validation.
    let intervals = slots - 1;
    for i in 1..slots {
        let index = (i * (renders.len() - 1) + intervals / 2) / intervals;
        renders.swap(i, index);
    }
}

fn render_format(path: &Path) -> Option<ImageFormat> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some(ImageFormat::Png),
        "jpg" | "jpeg" => Some(ImageFormat::Jpeg),
        "webp" => Some(ImageFormat::WebP),
        _ => None,
    }
}

fn verified_render(path: &Path, roots: &[PathBuf], started: u64, finished: u64) -> Option<(PathBuf, Vec<u8>)> {
    let expected_format = render_format(path)?;
    let path = path.canonicalize().ok()?;
    if !roots.iter().any(|root| path.starts_with(root)) {
        return None;
    }
    let file = File::open(&path).ok()?;
    read_render(path, file, expected_format, started, finished)
}

fn verified_native_render(path: &Path, root: &Path, started: u64, finished: u64) -> Option<(PathBuf, Vec<u8>)> {
    // A command's cwd and stdout never grant access outside its actual authoring workspace.
    let expected_format = render_format(path)?;
    let path = PathBuf::from(crate::display_local_path(path));
    let relative = path.strip_prefix(root).ok()?;
    if relative.iter().any(|part| {
        let name = part.to_string_lossy();
        name.starts_with('.') || name.eq_ignore_ascii_case("AppData")
    }) {
        return None;
    }
    let file = paths::open_result_file(&path).ok()?;
    let canonical = path.canonicalize().ok()?;
    if !crate::display_local_path(&canonical).eq_ignore_ascii_case(path.to_str()?) { return None; }
    read_render(canonical, file, expected_format, started, finished)
}

fn read_render(path: PathBuf, file: File, expected_format: ImageFormat, started: u64, finished: u64) -> Option<(PathBuf, Vec<u8>)> {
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

fn native_workspace(
    app: &AppHandle, conn: &Connection, conversation: &str, message: &str, project: Option<&Path>,
) -> Option<(String, PathBuf)> {
    // Resolve the already-admitted turn locally. Never refresh auth or create a workspace for a preview.
    let owner = license::cached_cloud_account_key()?;
    let turn: String = conn.query_row(
        "SELECT json_extract(metadata_json, '$.dshTurnId') FROM chat_messages
         WHERE id=?1 AND conversation_id=?2 AND role='assistant'",
        params![message, conversation], |row| row.get(0),
    ).ok()?;
    let runtime = app.path().app_data_dir().ok()?.join("dsh-runtime-v2");
    let workspace = super::dsh_turn::preview_workspace(&runtime, &owner, conversation, &turn).ok()?;
    let root = project.unwrap_or(&workspace);
    Some((owner, PathBuf::from(crate::display_local_path(root))))
}

fn render_stdout<'a>(tool: &str, args: &Value, result: &'a Value) -> Option<&'a str> {
    if !args["command"].as_str()?.to_ascii_lowercase().contains("blender")
        || result["exitCode"].as_i64() != Some(0) || result["timedOut"] == true || result["sandbox"]["denied"] == true
    {
        return None;
    }
    match tool {
        "local_project" if args["operation"] == "run" => result["stdout"].as_str(),
        "run_command" if native_ok(tool, result) && result["kind"] == "foreground"
            => result["stdout"]["text"].as_str(),
        _ => None,
    }
}

fn native_ok(tool: &str, result: &Value) -> bool {
    result["source"] == "dsh-native" && result["nativeTool"] == tool
        && result["dispatched"] != false && result["notDispatched"] != true
        && result["timedOut"] != true && result["aborted"] != true && result["cancelled"] != true
        && result["outcomeUnknown"] != true && result["commandFailed"] != true
        && result["code"] != "NATIVE_EXECUTION_OUTCOME_UNKNOWN"
        && result["sandbox"]["denied"] != true && result["sandbox"]["runnerFailed"] != true
        && result["signal"].is_null() && result["error"].is_null()
}

// job_output consumes a delta. A render may have logged every image before
// the final, empty poll. Only join those deltas after a successful exit, to a
// single launch in this reply. Neither a job label nor a path grants access.
fn completed_render_job(
    conn: &Connection, message: &str, args: &Value, result: &Value, observed: u64,
) -> Option<(String, u64, u64, String)> {
    let job = &result["job"];
    let id = job["id"].as_str()?;
    let started = job["startedAt"].as_u64()?;
    let finished = job["finishedAt"].as_u64()?;
    if id.is_empty() || id.len() > 256 || args["job_id"] != id || !native_ok("job_output", result)
        || job["status"] != "completed" || job["exitCode"].as_i64() != Some(0)
        || result["pending"] != false || started > finished || finished > observed
    { return None; }
    let mut statement = conn.prepare(
        "SELECT id, tool_name, arguments_json, result_json, created_at
         FROM chat_tool_calls WHERE message_id = ?1 AND status = 'completed'
           AND tool_name IN ('run_command','job_output') AND completed_at BETWEEN ?2 AND ?3
           AND instr(result_json, ?4) > 0
         ORDER BY completed_at, created_at, id"
    ).ok()?;
    let mut rows = statement.query(params![message, started, observed, id]).ok()?;
    let mut launch = None;
    let mut log = String::new();
    while let Some(row) = rows.next().ok()? {
        let tool: String = row.get(1).ok()?;
        let value: Value = serde_json::from_str(&row.get::<_, String>(3).ok()?).ok()?;
        if !native_ok(&tool, &value) { continue; }
        let input: Value = serde_json::from_str(&row.get::<_, String>(2).ok()?).ok()?;
        let created: u64 = row.get(4).ok()?;
        let output = if tool == "run_command" && value["jobId"] == id {
            if launch.is_some() || created > started || value["pending"] != true
                || !matches!(value["kind"].as_str(), Some("background" | "promoted"))
                || !input["command"].as_str()?.to_ascii_lowercase().contains("blender")
            { return None; }
            launch = Some((row.get::<_, String>(0).ok()?, created));
            // The SDK consumes the initial output when a slow command
            // automatically moves from foreground to background.
            value["output"].as_str().unwrap_or_default()
        } else if tool == "job_output" && input["job_id"] == id && value["job"]["id"] == id
            && value["job"]["startedAt"] == started
        {
            let current = &value["job"];
            if !(current["status"] == "running" && value["pending"] == true
                || current["status"] == "completed" && current["exitCode"].as_i64() == Some(0)
                    && current["finishedAt"] == finished && value["pending"] == false)
            { return None; }
            value["text"].as_str()?
        } else { continue; };
        let part = output.split("[stderr]\n").next()?;
        if log.len().saturating_add(part.len()) > 2 * 1024 * 1024 { return None; }
        log.push_str(part);
    }
    let (call, created) = launch?;
    Some((call, created, finished, log))
}

fn previews_from_message(
    conn: &Connection, cache: &Path, conversation_id: &str, message_id: &str,
    roots: &[PathBuf], native_root: Option<&Path>, names: Option<&[String]>,
) -> Result<Vec<Value>, String> {
    let display = names.is_none();
    let mut statement = conn.prepare(
        "SELECT t.id, t.arguments_json, t.result_json, t.created_at, t.completed_at, t.tool_name
         FROM chat_tool_calls t JOIN chat_messages m ON t.message_id = m.id
         WHERE m.conversation_id = ?1 AND m.id = ?2 AND m.role = 'assistant'
           AND (t.tool_name = 'local_project' OR (?3 AND (t.tool_name = 'run_command'
             OR (t.tool_name = 'job_output' AND instr(t.result_json, '\"completed\"') > 0))))
           AND t.status = 'completed'
           AND t.result_json IS NOT NULL AND t.completed_at IS NOT NULL
         ORDER BY t.completed_at DESC, t.created_at DESC, t.id DESC LIMIT 80",
    ).map_err(|error| error.to_string())?;
    let rows = statement.query_map(params![conversation_id, message_id, display && native_root.is_some()], |row| Ok((
        row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,
        row.get::<_, u64>(3)?, row.get::<_, u64>(4)?, row.get::<_, String>(5)?,
    ))).map_err(|error| error.to_string())?;
    let display_roots: Vec<_> = roots.iter().map(|root| PathBuf::from(crate::display_local_path(root))).collect();
    let limit = if display { DISPLAY_LIMIT } else { REVIEW_LIMIT };
    let mut seen = HashSet::new();
    let mut jobs = HashSet::new();
    let mut previews = Vec::new();
    for row in rows {
        let (id, args, result, started, finished, tool) = row.map_err(|error| error.to_string())?;
        let Ok(args) = serde_json::from_str::<Value>(&args) else { continue; };
        let Ok(result) = serde_json::from_str::<Value>(&result) else { continue; };
        let job_log;
        let (id, started, finished, stdout) = if tool == "job_output" {
            let Some(job_id) = result["job"]["id"].as_str() else { continue; };
            if !jobs.insert(job_id.to_owned()) { continue; }
            let Some((call, start, end, log)) = completed_render_job(conn, message_id, &args, &result, finished) else { continue; };
            job_log = log;
            (call, start, end, job_log.as_str())
        } else {
            let Some(stdout) = render_stdout(&tool, &args, &result) else { continue; };
            (id, started, finished, stdout)
        };
        let mut renders: Vec<_> = saved_renders(stdout).enumerate().collect();
        let batch_start = previews.len();
        if names.is_none_or(|names| names.is_empty()) {
            prioritize_sequence(&mut renders, limit - batch_start);
        }
        let mut indices = Vec::new();
        for (index, rendered) in renders {
            let path = Path::new(rendered);
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else { continue; };
            if !path.is_absolute() || names.is_some_and(|names| !names.is_empty() && (
                !names.iter().any(|item| item == name) || previews.iter().any(|p: &Value| p["name"] == name)
            )) {
                continue;
            }
            let image = if tool == "run_command" || tool == "job_output" {
                native_root.and_then(|root| verified_native_render(path, root, started, finished))
            } else {
                if !display_roots.iter().chain(roots).any(|root| path.starts_with(root)) { continue; }
                verified_render(path, roots, started, finished)
            };
            let Some((path, bytes)) = image else { continue; };
            if seen.insert(path.clone()) {
                let cached = cache_render(cache, &path, &bytes).map_err(|error| error.to_string())?;
                let mut preview = json!({
                    "id": format!("{id}:blender:{index}"),
                    "type": "image",
                    "path": crate::display_local_path(&cached),
                    "name": name
                });
                if display {
                    preview["renderCallId"] = json!(id);
                    preview["sha256"] = json!(cached.file_stem().and_then(|s| s.to_str()));
                }
                // Fallback frames can arrive out of order. Keep the gallery
                // chronological and the ID tied to the original receipt.
                let at = indices.partition_point(|&other| other < index);
                indices.insert(at, index);
                previews.insert(batch_start + at, preview);
            }
            if previews.len() >= limit { return Ok(previews); }
        }
        // A single-view revision must not silently include a second image
        // from an older batch. Explicit filenames can still span revisions.
        if names.is_some_and(|names| names.is_empty()) && !previews.is_empty() {
            break;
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
    conversation_id: String, message_id: String, review_names: Option<Vec<String>>, include_native: Option<bool>,
) -> Result<Vec<Value>, String> {
    validate_session(&window, &conversation_id)?;
    let owner = license::cached_cloud_account_key().ok_or("请登录渲染图片所属账号。")?;
    let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), conversation_id.clone(), None)?;
    let project = desktop_harness_project(window, app.clone(), state, conversation_id.clone())?;
    let root = project.clone().or_else(|| (permission == HarnessPermission::Full).then(|| app.path().home_dir().ok()).flatten());
    let private = conversation_execution_directory(&app, &conversation_id);
    tauri::async_runtime::spawn_blocking(move || {
        let roots: Vec<_> = std::iter::once(private).chain(root).filter_map(|path| path.canonicalize().ok()).collect();
        if let Some(names) = &review_names {
            if names.len() > REVIEW_LIMIT || names.iter().any(|name| name.is_empty() || name.len() > 255 || name.contains(['/', '\\'])) {
                return Err("最多检查两张已渲染的图片，请使用文件名。".into());
            }
        }
        let conn = Connection::open_with_flags(crate::db::connection::database_path(&app), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;").map_err(|e| e.to_string())?;
        if !crate::repositories::chat_repository::owns_chat(&conn, &conversation_id)?
            || !license::cached_cloud_account_key_matches(&owner)
        {
            return Err("当前账号无法查看这条对话的渲染图片。".into());
        }
        let native = if include_native == Some(true) && review_names.is_none() {
            native_workspace(&app, &conn, &conversation_id, &message_id, project.as_deref())
        } else { None };
        let cache = crate::get_user_data_dir(&app).join("harness").join("blender-preview-cache");
        let mut previews = previews_from_message(&conn, &cache, &conversation_id, &message_id, &roots,
            native.as_ref().map(|(_, root)| root.as_path()), review_names.as_deref())?;
        if review_names.is_some() {
            review_thumbnails(&mut previews);
        }
        if !license::cached_cloud_account_key_matches(&owner)
            || native.as_ref().is_some_and(|(native_owner, _)| native_owner != &owner)
        {
            return Err("账号已切换，请重新打开当前会话。".into());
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
    fn native_requires_a_successful_blender_foreground_receipt() {
        let args = json!({"command":"& blender.exe --background"});
        let good = json!({"source":"dsh-native","nativeTool":"run_command","kind":"foreground",
            "exitCode":0,"stdout":{"text":"Saved: 'render.png'"}});
        assert_eq!(render_stdout("run_command", &args, &good), Some("Saved: 'render.png'"));
        assert!(render_stdout("run_command", &json!({"command":"echo"}), &good).is_none());
        assert!(render_stdout("local_project", &args, &good).is_none());
        for patch in [
            json!({"source":"plugin"}), json!({"nativeTool":"write"}), json!({"kind":"background"}),
            json!({"exitCode":1}), json!({"aborted":true}), json!({"timedOut":true}),
            json!({"outcomeUnknown":true}), json!({"dispatched":false}), json!({"signal":"SIGKILL"}),
            json!({"sandbox":{"denied":true}}), json!({"sandbox":{"runnerFailed":true}}),
            json!({"error":"failed"}), json!({"stdout":"Saved: 'render.png'"}),
        ] {
            let mut bad = good.clone();
            bad.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
            assert!(render_stdout("run_command", &args, &bad).is_none(), "{patch}");
        }
    }

    #[test]
    fn background_render_needs_matching_launch_and_success_before_replaying_consumed_output() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE chat_messages (id TEXT, conversation_id TEXT, role TEXT);
            INSERT INTO chat_messages VALUES ('reply', 'chat', 'assistant');
            CREATE TABLE chat_tool_calls (id TEXT, message_id TEXT, tool_name TEXT, arguments_json TEXT,
                result_json TEXT, created_at INTEGER, completed_at INTEGER, status TEXT);").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = PathBuf::from(crate::display_local_path(&dir.path().canonicalize().unwrap()));
        let cache = root.join("cache");
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        let mut lines = Vec::new();
        for i in 0..3 {
            let file = root.join(format!("image_{i}.png"));
            RgbImage::from_pixel(3, 3, Rgb([i, 30, 50])).save(&file).unwrap();
            lines.push(format!("render | Saved: '{}'\n", file.display()));
        }
        let add = |id: &str, tool: &str, args: Value, value: Value, start: u64, end: u64| {
            db.execute("INSERT INTO chat_tool_calls VALUES(?1,'reply',?2,?3,?4,?5,?6,'completed')",
                params![id, tool, args.to_string(), value.to_string(), start, end]).unwrap();
        };
        let read = || previews_from_message(&db, &cache, "chat", "reply", &[], Some(&root), None).unwrap();
        let launch = json!({"source":"dsh-native","nativeTool":"run_command","kind":"promoted",
            "jobId":"job-a","pending":true,"output":lines[0]});
        let args = json!({"job_id":"job-a"});
        let started = now - 100;
        let completed = json!({"source":"dsh-native","nativeTool":"job_output","pending":false,"text":"",
            "job":{"id":"job-a","startedAt":started,"finishedAt":now,"exitCode":0,"status":"completed"}});
        add("launch", "run_command", json!({"command":"blender -b"}), launch.clone(), started, started + 1);
        add("delta", "job_output", args.clone(), json!({"source":"dsh-native","nativeTool":"job_output","pending":true,
            "job":{"id":"job-a","startedAt":started,"status":"running"},"text":format!("{}[stderr]\n{}", lines[1], lines[2])}),
            started + 10, started + 20);
        assert!(read().is_empty());
        add("end", "job_output", args.clone(), completed.clone(), now, now + 1);
        let renders = read();
        assert_eq!(renders.len(), 2);
        assert_eq!(renders[0]["name"], "image_0.png");
        assert_eq!(renders[1]["name"], "image_1.png");
        assert_eq!(renders[1]["renderCallId"], "launch");
        assert_eq!(renders[0]["sha256"].as_str().unwrap().len(), 64);
        assert!(previews_from_message(&db, &cache, "chat", "reply", &[], None, None).unwrap().is_empty());
        assert!(previews_from_message(&db, &cache, "chat", "reply", &[], Some(&root), Some(&[])).unwrap().is_empty());
        for (key, value) in [("exitCode", json!(1)), ("status", json!("failed")), ("id", json!("other")),
            ("finishedAt", json!(now + 9000))] {
            let mut bad = completed.clone();
            bad["job"][key] = value;
            db.execute("UPDATE chat_tool_calls SET result_json=?1 WHERE id='end'", [bad.to_string()]).unwrap();
            assert!(read().is_empty());
        }
        db.execute("UPDATE chat_tool_calls SET result_json=?1 WHERE id='end'", [completed.to_string()]).unwrap();
        db.execute("UPDATE chat_tool_calls SET message_id='other' WHERE id='launch'", []).unwrap();
        assert!(read().is_empty());
        add("wrong", "run_command", json!({"command":"echo demo"}), launch, started, started + 1);
        assert!(read().is_empty());
    }

    #[test]
    fn batches_are_ordered_by_completion_and_never_extend_model_review_scope() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE chat_messages (id TEXT, conversation_id TEXT, role TEXT);
            INSERT INTO chat_messages VALUES ('message', 'chat', 'assistant');
            CREATE TABLE chat_tool_calls (id TEXT, message_id TEXT, tool_name TEXT, arguments_json TEXT,
                result_json TEXT, created_at INTEGER, completed_at INTEGER, status TEXT);").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let native = PathBuf::from(crate::display_local_path(&root)).join("native");
        fs::create_dir(&native).unwrap();
        let cache = root.join("cache");
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        let add_batch = |id: &str, count: u8, is_native: bool, start: u64, end: u64| {
            let mut stdout = String::new();
            let folder = if is_native { &native } else { &root };
            for i in 0..count {
                let file = folder.join(format!("{id}_{i}.png"));
                RgbImage::from_pixel(4, 4, Rgb([count, 20, i])).save(&file).unwrap();
                // Use the receipt clock even when a busy disk delays fixture creation.
                File::options().write(true).open(&file).unwrap()
                    .set_modified(UNIX_EPOCH + Duration::from_millis(end)).unwrap();
                stdout.push_str(&format!("render | Saved: '{}'\n", crate::display_local_path(&file)));
            }
            let (tool, result) = if is_native {
                ("run_command", json!({"source":"dsh-native","nativeTool":"run_command","kind":"foreground",
                    "exitCode":0,"stdout":{"text":stdout}}))
            } else {
                ("local_project", json!({"exitCode":0,"stdout":stdout}))
            };
            let args = json!({"operation":"run","command":"blender -b"});
            db.execute("INSERT INTO chat_tool_calls VALUES(?1,'message',?2,?3,?4,?5,?6,'completed')",
                params![id, tool, args.to_string(), result.to_string(), start, end]).unwrap();
        };
        add_batch("early", 5, false, now - 100, now);
        add_batch("latest", 5, true, now - 200, now + 100);
        let read = |conversation: &str, workspace: Option<&Path>, names: Option<&[String]>| {
            previews_from_message(&db, &cache, conversation, "message", std::slice::from_ref(&root), workspace, names).unwrap()
        };
        let images = read("chat", Some(&native), None);
        assert_eq!(images.len(), 10);
        assert_eq!(images[0]["id"], "latest:blender:0");
        assert_eq!(images[4]["name"], "latest_4.png");
        assert_eq!(images[4]["renderCallId"], "latest");
        assert_eq!(images[5]["renderCallId"], "early");
        assert!(images.iter().all(|image| image.get("imageData").is_none()));
        assert!(read("wrong-chat", Some(&native), None).is_empty());
        assert_eq!(read("chat", None, None).len(), 5);
        assert_eq!(read("chat", Some(&cache), None).len(), 5);
        let review = read("chat", Some(&native), Some(&[]));
        assert_eq!(review.len(), 2);
        assert_eq!(review[0]["name"], "early_0.png");
        assert!(review[0].get("renderCallId").is_none());
        assert!(read("chat", Some(&native), Some(&["latest_2.png".into()])).is_empty());
        add_batch("older", 9, false, now - 300, now - 200);
        assert_eq!(read("chat", Some(&native), None).len(), 16);
        // Started before the other runs, finished last. Only this new
        // single-image revision belongs to an unqualified review.
        add_batch("revision", 1, false, now - 400, now + 200);
        let latest = read("chat", Some(&native), Some(&[]));
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0]["id"], "revision:blender:0");
        let comparison = read("chat", None, Some(&["revision_0.png".into(), "early_1.png".into()]));
        assert_eq!(comparison.len(), 2);
        assert_eq!(comparison[1]["id"], "early:blender:1");
        assert_eq!(read("chat", None, None).len(), 15);

        add_batch("sequence", 36, false, now - 10, now + 400);
        let display = read("chat", None, None);
        assert_eq!(display.len(), DISPLAY_LIMIT);
        assert_eq!(display[0]["id"], "sequence:blender:0");
        assert_eq!(display[7]["id"], "sequence:blender:16");
        assert_eq!(display[15]["id"], "sequence:blender:35");
        let review = read("chat", None, Some(&[]));
        assert_eq!(review.len(), REVIEW_LIMIT);
        assert_eq!(review[0]["id"], "sequence:blender:0");
        assert_eq!(review[1]["id"], "sequence:blender:35");
        let named = read("chat", None, Some(&["sequence_11.png".into(), "sequence_12.png".into()]));
        assert_eq!(named[0]["id"], "sequence:blender:11");
        assert_eq!(named[1]["id"], "sequence:blender:12");
        fs::write(root.join("sequence_35.png"), b"invalid png").unwrap();
        let fallback = read("chat", None, None);
        assert_eq!(fallback.len(), DISPLAY_LIMIT);
        let indices: Vec<_> = fallback.iter().map(|p| frame_key(p["name"].as_str().unwrap()).unwrap().2).collect();
        assert!(indices.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(!indices.contains(&35));
    }

    #[test]
    fn sequence_sampling_uses_only_complete_logged_paths_and_does_not_reorder_mixed_views() {
        // A long Blender command can retain only the tail of its stdout.
        let log = "cut-off-0047.png'\nrender | Saved: 'D:\\动画\\0048.png'\nrender | Saved: 'D:\\动画\\0049.png'\nrender | Saved: 'D:\\动画\\0050.png'";
        let mut frames: Vec<_> = saved_renders(log).enumerate().collect();
        prioritize_sequence(&mut frames, 2);
        assert_eq!(frames[..2], [(0, r"D:\动画\0048.png"), (2, r"D:\动画\0050.png")]);
        for last in ["side.png", "other/frame0003.png", "frame0003.jpg", "frame0004.png", "detail0003.png"] {
            let original = [(0, "frame0001.png"), (1, "frame0002.png"), (2, last)];
            let mut views = original;
            prioritize_sequence(&mut views, 2);
            assert_eq!(views, original);
        }
    }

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
