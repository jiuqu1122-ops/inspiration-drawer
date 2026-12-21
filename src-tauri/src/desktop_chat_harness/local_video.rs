use super::{desktop_harness_permission, execution_directory, AgentRuntimeState, HarnessPermission};
use base64::{engine::general_purpose::STANDARD, Engine};
use screenshots::image::{self, ImageFormat};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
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

// This path is private to the bound Rhino replay. Neither an executable, an
// output name nor an input path can be specified in the model's tool arguments.
const MEDIA_MANIFEST_SHA256: &str = "2c83ac37b8df3053eadbf628cd1e52b07989628a9cebfbbdafead6585e496551";
const INVALID_RUNTIME: &str = "内置视频编码组件缺失或校验未通过。";
const INVALID_CAPTURE: &str = "Rhino 视口帧无效或不完整，未导出视频。";

// Same pinned Win64 runtime as dsh-media-native.mjs. Never search the project,
// system PATH or a user-configured plugin directory for an encoder.
fn rhino_media_bin(runtime: &Path) -> Result<PathBuf, String> {
    let media = runtime.join("media-runtime");
    let manifest = media.join("media-runtime.json");
    if fs::metadata(&manifest).map_err(|_| INVALID_RUNTIME)?.len() > 4 * 1024 * 1024 {
        return Err(INVALID_RUNTIME.into());
    }
    let bytes = fs::read(manifest).map_err(|_| INVALID_RUNTIME)?;
    if hex::encode(Sha256::digest(&bytes)) != MEDIA_MANIFEST_SHA256 {
        return Err(INVALID_RUNTIME.into());
    }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID_RUNTIME)?;
    let bin = media.join("ffmpeg/bin");
    let mut tools = (false, false);
    for entry in data["files"].as_array().ok_or(INVALID_RUNTIME)? {
        let Some(name) = entry["path"].as_str().and_then(|s| s.strip_prefix("ffmpeg/bin/")) else { continue };
        if name == "ffmpeg.exe" { tools.0 = true; }
        else if name == "ffprobe.exe" { tools.1 = true; }
        else if !name.ends_with(".dll") { continue; }
        let path = bin.join(name);
        let info = fs::symlink_metadata(&path).map_err(|_| INVALID_RUNTIME)?;
        if !info.is_file() || Some(info.len()) != entry["bytes"].as_u64() {
            return Err(INVALID_RUNTIME.into());
        }
        let mut file = File::open(path).map_err(|_| INVALID_RUNTIME)?;
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash).map_err(|_| INVALID_RUNTIME)?;
        if hex::encode(hash.finalize()) != entry["sha256"].as_str().ok_or(INVALID_RUNTIME)? {
            return Err(INVALID_RUNTIME.into());
        }
    }
    if tools != (true, true) { return Err(INVALID_RUNTIME.into()); }
    Ok(bin)
}

// (capture fps, encoded frame count). Each assembly stage lasts one second.
fn rhino_video_timing(count: usize, motion: bool) -> Result<(usize, usize), String> {
    match (motion, count) {
        (true, 61) => Ok((12, 61)),
        (false, 12..=48) if count % 6 == 0 => Ok((6, count / 6 * 12)),
        _ => Err(INVALID_CAPTURE.into()),
    }
}

fn prepare_rhino_frames(dir: &Path, frames: &[Value], motion: bool) -> Result<(usize, usize), String> {
    let timing = rhino_video_timing(frames.len(), motion)?;
    let static_video = "Rhino 视口帧完全相同，未将静止画面作为动画交付。";
    if frames.iter().all(|frame| frame == &frames[0]) { return Err(static_video.into()); }
    let mut remaining = 6 * 1024 * 1024usize;
    let mut first = None;
    let mut changed = false;
    for (index, value) in frames.iter().enumerate() {
        let encoded = value.as_str().ok_or(INVALID_CAPTURE)?;
        remaining = remaining.checked_sub(encoded.len()).ok_or(INVALID_CAPTURE)?;
        let jpeg = STANDARD.decode(encoded).map_err(|_| INVALID_CAPTURE)?;
        if !jpeg.starts_with(&[0xff, 0xd8]) || !jpeg.ends_with(&[0xff, 0xd9]) {
            return Err(INVALID_CAPTURE.into());
        }
        let mut reader = image::io::Reader::with_format(io::Cursor::new(&jpeg), ImageFormat::Jpeg);
        let mut limits = image::io::Limits::default();
        limits.max_image_width = Some(960);
        limits.max_image_height = Some(600);
        limits.max_alloc = Some(8 * 1024 * 1024);
        reader.limits(limits);
        let frame = reader.decode().map_err(|_| INVALID_CAPTURE)?;
        if (frame.width(), frame.height()) != (960, 600) { return Err(INVALID_CAPTURE.into()); }
        // Changing JPEG metadata alone does not prove that a viewport moved.
        if !changed {
            let rgb = frame.into_rgb8();
            if let Some(ref baseline) = first { changed = baseline != &rgb; }
            else { first = Some(rgb); }
        }
        File::create_new(dir.join(format!("frame{index:03}.jpg")))
            .and_then(|mut file| file.write_all(&jpeg))
            .map_err(|_| "无法写入 Rhino 视口帧，请检查结果目录的可用空间。")?;
    }
    if !changed { return Err(static_video.into()); }
    Ok(timing)
}

fn render_rhino_frames(bin: &Path, dir: &Path, (input_fps, output_frames): (usize, usize)) -> Result<(), String> {
    let run = |tool: &str, args: &[&str]| {
        let mut command = Command::new(bin.join(tool));
        command.current_dir(dir).env_clear().args(args);
        for key in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(key) { command.env(key, value); }
        }
        crate::run_hidden_command_with_timeout(&mut command, "Rhino 视频编码", Duration::from_secs(45))
    };
    let rate = input_fps.to_string();
    let expected = output_frames.to_string();
    run("ffmpeg.exe", &[
        "-nostdin", "-v", "error", "-xerror", "-n", "-protocol_whitelist", "file",
        "-f", "image2", "-framerate", &rate, "-start_number", "0", "-c:v", "mjpeg",
        "-i", "frame%03d.jpg", "-an", "-vf", "fps=12", "-frames:v", &expected,
        "-c:v", "libopenh264", "-b:v", "2400k", "-pix_fmt", "yuv420p",
        "-movflags", "+faststart", "capture.mp4",
    ]).map_err(|_| "Rhino 视口视频编码失败，请检查结果目录的可用空间。")?;
    let probe = run("ffprobe.exe", &[
        "-v", "error", "-protocol_whitelist", "file", "-f", "mov", "-select_streams", "v:0",
        "-count_frames", "-show_entries", "stream=codec_name,width,height,nb_read_frames",
        "-of", "json", "capture.mp4",
    ]).map_err(|_| INVALID_CAPTURE)?;
    let data: Value = serde_json::from_str(&probe).map_err(|_| INVALID_CAPTURE)?;
    let video = &data["streams"][0];
    if video["codec_name"] != "h264" || video["width"] != 960 || video["height"] != 600
        || video["nb_read_frames"].as_str() != Some(expected.as_str()) {
        return Err(INVALID_CAPTURE.into());
    }
    Ok(())
}

pub(crate) fn encode_rhino_video(
    app: &AppHandle, root: &Path, frames: &[Value], motion: bool,
) -> Result<Value, String> {
    let runtime = super::runtime_path(app).ok_or(INVALID_RUNTIME)?;
    let started = crate::current_time_millis() as u64;
    fs::create_dir_all(root).map_err(|_| "无法创建视频结果目录。")?;
    let temp = tempfile::tempdir_in(root).map_err(|_| "无法创建 Rhino 视频临时目录。")?;
    let timing = prepare_rhino_frames(temp.path(), frames, motion)?;
    render_rhino_frames(&rhino_media_bin(&runtime)?, temp.path(), timing)?;
    let relative = Path::new("capture.mp4");
    inspect_render(temp.path(), relative, started)?;
    let name = format!("Rhino-{}-{started}.mp4", if motion { "motion" } else { "steps" });
    let output = crate::result_storage::publish_asset(&root.join(name), |file| {
        let mut source = File::open(temp.path().join(relative)).map_err(|_| INVALID_CAPTURE)?;
        io::copy(&mut source, file).map_err(|_| "无法保存 Rhino 视频，请检查可用空间。")?;
        Ok(())
    })?;
    inspect_render(root, Path::new(output.file_name().ok_or(INVALID_CAPTURE)?), started)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg(width: u32, color: u8) -> Value {
        let pixels = image::RgbImage::from_pixel(width, 600, image::Rgb([color, 42, 76]));
        let mut bytes = vec![];
        image::codecs::jpeg::JpegEncoder::new(&mut bytes).encode_image(&pixels).unwrap();
        Value::String(STANDARD.encode(bytes))
    }

    #[test]
    fn rhino_video_preserves_hinge_speed_and_records_one_second_per_stage() {
        assert_eq!(rhino_video_timing(61, true).unwrap(), (12, 61));
        for count in [0, 60, 62] {
            assert!(rhino_video_timing(count, true).is_err());
        }
        for stages in 2..=8 {
            assert_eq!(rhino_video_timing(stages * 6, false).unwrap(), (6, stages * 12));
        }
        for count in [0, 2, 6, 8, 11, 13, 47, 49, 54, 61] {
            assert!(rhino_video_timing(count, false).is_err());
        }
    }

    #[test]
    fn rhino_video_rejects_malformed_oversize_or_incomplete_sequences() {
        let dir = tempfile::tempdir().unwrap();
        let prepare = |frames: &[Value], motion| prepare_rhino_frames(dir.path(), frames, motion);
        assert!(prepare(&[], false).is_err());
        assert!(prepare(&[json!("a"), json!("b")], true).is_err());
        for invalid in [json!("../x.jpg"), Value::String("A".repeat(6 * 1024 * 1024 + 1)), jpeg(959, 20)] {
            let mut frames = vec![Value::Null; 12];
            frames[0] = invalid;
            assert!(prepare(&frames, false).is_err());
        }
        assert!(prepare(&vec![jpeg(960, 20); 61], true).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn rhino_video_compares_decoded_pixels_and_never_replaces_an_existing_frame() {
        let dir = tempfile::tempdir().unwrap();
        let start = jpeg(960, 20);
        let mut data = STANDARD.decode(start.as_str().unwrap()).unwrap();
        // Insert a JPEG comment. The bytes change but the displayed pixels do not.
        data.splice(2..2, [0xff, 0xfe, 0, 3, b'x']);
        let same = Value::String(STANDARD.encode(data));
        let mut frames = vec![start; 12];
        frames[11] = same;
        let result = prepare_rhino_frames(dir.path(), &frames, false);
        assert!(result.unwrap_err().contains("完全相同"));
        frames[6..].fill(jpeg(960, 180));
        let fresh = tempfile::tempdir().unwrap();
        assert_eq!(prepare_rhino_frames(fresh.path(), &frames, false).unwrap(), (6, 24));
        let file = fresh.path().join("frame000.jpg");
        let before = fs::read(&file).unwrap();
        frames.reverse();
        assert!(prepare_rhino_frames(fresh.path(), &frames, false).is_err());
        assert_eq!(fs::read(file).unwrap(), before);
    }

    #[test]
    fn rhino_video_uses_the_same_manifest_pin_as_the_packaged_media_tools() {
        assert!(include_str!("../../harness-host/dsh-media-native.mjs")
            .contains(&format!("MEDIA_MANIFEST_SHA256='{MEDIA_MANIFEST_SHA256}'")));
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("media-runtime");
        fs::create_dir_all(&media).unwrap();
        fs::write(media.join("media-runtime.json"), b"{}").unwrap();
        assert!(rhino_media_bin(dir.path()).is_err());
    }
}
