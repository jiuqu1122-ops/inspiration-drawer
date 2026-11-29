use super::{desktop_harness_permission, execution_directory, AgentRuntimeState, HarnessPermission};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, State, WebviewWindow};

// Read only MP4 box headers and the video handler. The payload can be large.
fn mp4_boxes(file: &mut File, start: u64, end: u64) -> std::io::Result<Vec<([u8; 4], u64, u64)>> {
    let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    let mut boxes = Vec::new();
    let mut offset = start;
    while offset < end {
        if end - offset < 8 || boxes.len() >= 4096 {
            return Err(invalid());
        }
        file.seek(SeekFrom::Start(offset))?;
        let mut header = [0; 8];
        file.read_exact(&mut header)?;
        let short_size = u32::from_be_bytes(header[..4].try_into().unwrap());
        let (length, header_len) = match short_size {
            0 => (end - offset, 8),
            1 => {
                let mut extended = [0; 8];
                file.read_exact(&mut extended)?;
                (u64::from_be_bytes(extended), 16)
            }
            n => (u64::from(n), 8),
        };
        if length < header_len || length > end - offset {
            return Err(invalid());
        }
        boxes.push((header[4..].try_into().unwrap(), offset + header_len, offset + length));
        offset += length;
    }
    Ok(boxes)
}

fn has_video_track(file: &mut File, size: u64) -> std::io::Result<bool> {
    let top = mp4_boxes(file, 0, size)?;
    if !top.iter().any(|(kind, start, end)| kind == b"ftyp" && end - start >= 8)
        || !top.iter().any(|(kind, start, end)| kind == b"mdat" && end > start) {
        return Ok(false);
    }
    for (_, start, end) in top.into_iter().filter(|(kind, ..)| kind == b"moov") {
        for (_, start, end) in mp4_boxes(file, start, end)?.into_iter().filter(|(kind, ..)| kind == b"trak") {
            for (_, start, end) in mp4_boxes(file, start, end)?.into_iter().filter(|(kind, ..)| kind == b"mdia") {
                for (_, start, _) in mp4_boxes(file, start, end)?.into_iter()
                    .filter(|(kind, start, end)| kind == b"hdlr" && end - start >= 12) {
                    let mut handler = [0; 4];
                    file.seek(SeekFrom::Start(start + 8))?;
                    file.read_exact(&mut handler)?;
                    if &handler == b"vide" { return Ok(true); }
                }
            }
        }
    }
    Ok(false)
}

fn executable_on_path(name: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    let executable = crate::media_tool_binary_name(name);
    std::env::split_paths(&path).filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(&executable)).find(|candidate| candidate.is_file())
}

fn inspect_render(root: &Path, relative: &Path, started_at: u64) -> Result<Value, String> {
    if relative.as_os_str().is_empty()
        || !relative.components().all(|part| matches!(part, Component::Normal(_)))
        || !relative.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("mp4")) {
        return Err("请提供工作区内生成的 MP4 相对路径。".into());
    }
    let root = root.canonicalize().map_err(|_| "无法读取当前工作区")?;
    let path = root.join(relative).canonicalize().map_err(|_| "没找到渲染出的 MP4，请检查命令输出。")?;
    if !path.starts_with(&root) || !path.is_file() {
        return Err("只可交付工作区内的 MP4 文件。".into());
    }
    let mut file = File::open(&path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    let threshold = UNIX_EPOCH + Duration::from_millis(started_at.saturating_sub(2000));
    if started_at == 0 || threshold > SystemTime::now()
        || metadata.modified().map_or(true, |changed| changed < threshold) {
        return Err("这个文件在本轮开始前已存在，请提供本轮实际渲染的 MP4。".into());
    }
    if !has_video_track(&mut file, metadata.len()).unwrap_or(false) {
        return Err("这个 MP4 没有有效的视频轨道，请检查渲染和编码是否完成。".into());
    }
    let name = path.file_name().and_then(|name| name.to_str()).ok_or("视频文件名无效")?;
    Ok(json!({ "source": "local-render", "media": [{
        "name": name, "path": crate::display_local_path(&path), "type": "video"
    }] }))
}

#[tauri::command]
pub fn desktop_harness_local_video(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    operation: String,
    path: Option<String>,
    started_at: Option<u64>,
) -> Result<Value, String> {
    let permission = desktop_harness_permission(window.clone(), app.clone(), state.clone(), conversation_id.clone(), None)?;
    if permission == HarnessPermission::ReadOnly {
        return Err("请允许在工作区内修改后再渲染并交付视频。".into());
    }
    let root = execution_directory(window, app, state, conversation_id, permission)?;
    match operation.as_str() {
        "environment" => {
            let ffmpeg = executable_on_path("ffmpeg").or_else(|| {
                crate::bundled_media_tool_path("ffmpeg").ok().filter(|path| path.is_file())
            });
            let python = executable_on_path("python");
            Ok(json!({
                "ffmpeg": ffmpeg.as_deref().map(crate::display_local_path),
                "python": python.as_deref().map(crate::display_local_path),
                "outputFormat": "mp4"
            }))
        }
        "publish" => inspect_render(&root, Path::new(path.as_deref().ok_or("缺少 MP4 相对路径")?),
            started_at.ok_or("缺少本轮开始时间")?),
        _ => Err("未知的本地视频操作。".into()),
    }
}
