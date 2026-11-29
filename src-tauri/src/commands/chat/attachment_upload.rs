use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::{ipc::{InvokeBody, Request}, AppHandle, WebviewWindow};

const CHUNK_BYTES: usize = 512 * 1024;

struct Upload {
    directory: PathBuf,
    name: String,
    file: Option<File>,
    total: u64,
    written: u64,
    committed: bool,
}

impl Drop for Upload {
    fn drop(&mut self) {
        self.file.take();
        if !self.committed {
            let _ = fs::remove_file(self.directory.join(".upload"));
            let _ = fs::remove_dir(&self.directory);
        }
    }
}

fn uploads() -> &'static Mutex<HashMap<String, Upload>> {
    static UPLOADS: OnceLock<Mutex<HashMap<String, Upload>>> = OnceLock::new();
    UPLOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("当前窗口不能添加会话附件。".into());
    }
    Ok(())
}

#[tauri::command]
pub fn chat_attachment_upload_begin(
    window: WebviewWindow, app_handle: AppHandle, name: String, size: u64,
) -> Result<String, String> {
    require_main(&window)?;
    let name = crate::sanitize_file_name(&name);
    let id = format!("{:032x}", rand::random::<u128>());
    let directory = crate::get_user_data_dir(&app_handle).join("uploads").join(&id);
    fs::create_dir_all(directory.parent().ok_or("附件目录无效")?).map_err(|e| e.to_string())?;
    fs::create_dir(&directory).map_err(|e| e.to_string())?;
    let mut upload = Upload { directory, name, file: None, total: size, written: 0, committed: false };
    upload.file = Some(OpenOptions::new().write(true).create_new(true)
        .open(upload.directory.join(".upload")).map_err(|e| e.to_string())?);
    uploads().lock().map_err(|e| e.to_string())?.insert(id.clone(), upload);
    Ok(id)
}

#[tauri::command]
pub fn chat_attachment_upload_chunk(window: WebviewWindow, request: Request<'_>) -> Result<u64, String> {
    require_main(&window)?;
    let InvokeBody::Raw(data) = request.body() else { return Err("未收到附件内容。".into()); };
    let header = |name| request.headers().get(name).and_then(|value| value.to_str().ok());
    let id = header("x-chat-upload").ok_or("缺少附件编号")?;
    let offset = header("x-chat-offset").and_then(|value| value.parse::<u64>().ok())
        .ok_or("附件位置无效")?;
    let mut active = uploads().lock().map_err(|e| e.to_string())?;
    let upload = active.get_mut(id).ok_or("附件上传已取消。")?;
    let next = offset.checked_add(data.len() as u64).ok_or("附件大小无效")?;
    if data.is_empty() || data.len() > CHUNK_BYTES || offset != upload.written || next > upload.total {
        return Err("附件分块不连续或大小无效。".into());
    }
    upload.file.as_mut().ok_or("附件已关闭")?.write_all(data).map_err(|e| e.to_string())?;
    upload.written = next;
    Ok(next)
}

#[tauri::command]
pub fn chat_attachment_upload_finish(window: WebviewWindow, id: String) -> Result<String, String> {
    require_main(&window)?;
    let mut upload = uploads().lock().map_err(|e| e.to_string())?.remove(&id)
        .ok_or("附件上传已取消。")?;
    if upload.total != upload.written {
        return Err("附件上传还未完成。".into());
    }
    let file = upload.file.take().ok_or("附件已关闭")?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    let destination = upload.directory.join(&upload.name);
    fs::rename(upload.directory.join(".upload"), &destination).map_err(|e| e.to_string())?;
    upload.committed = true;
    Ok(destination.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn chat_attachment_upload_cancel(window: WebviewWindow, id: String) -> Result<(), String> {
    require_main(&window)?;
    uploads().lock().map_err(|e| e.to_string())?.remove(&id);
    Ok(())
}
