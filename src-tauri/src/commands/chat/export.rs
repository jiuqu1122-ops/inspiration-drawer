use crate::db::connection::open_connection;
use crate::repositories::chat_repository::{ChatMessageListOptions, ChatRepository};
use crate::services::chat_service::{confirm_version, open_attachment};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::HashMap, io, path::Path};
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatExportReceipt {
    files: usize,
    missing: Vec<String>,
}

#[tauri::command]
pub async fn chat_export_workspace(
    app_handle: AppHandle, window: WebviewWindow, conversation_id: String,
) -> Result<Option<ChatExportReceipt>, String> {
    if window.label() != "main" {
        return Err("当前窗口不能导出会话。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let repo = ChatRepository::new(open_connection(&app_handle)?);
        let conversation = repo.get_conversation(&conversation_id)?.ok_or("会话不存在。")?;
        let name = format!("{}-会话日志.zip", crate::sanitize_file_name(&conversation.title));
        let Some(destination) = app_handle.dialog().file().set_parent(&window)
            .set_file_name(name).add_filter("会话日志", &["zip"]).blocking_save_file()
        else { return Ok(None); };
        let path = destination.into_path().map_err(|error| error.to_string())?;
        export(&repo, conversation, &path).map(Some)
    }).await.map_err(|error| error.to_string())?
}

fn export(
    repo: &ChatRepository,
    conversation: crate::repositories::chat_repository::ChatConversationRecord,
    path: &Path,
) -> Result<ChatExportReceipt, String> {
    let mut options = ChatMessageListOptions {
        conversation_id: conversation.id.clone(),
        limit: Some(200),
        before_created_at: None,
        before_id: None,
    };
    let mut messages = Vec::new();
    loop {
        let page = repo.list_messages(options.clone())?;
        for message in page.messages.into_iter().rev() { messages.push(message); }
        if !page.has_more { break; }
        options.before_created_at = page.next_before_created_at;
        options.before_id = page.next_before_id;
        if options.before_created_at.is_none() { return Err("会话历史分页未完成。".into()); }
    }
    messages.reverse();

    let parent = path.parent().ok_or("导出位置无效。")?;
    let mut staging = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    let mut zip = ZipWriter::new(staging.as_file_mut());
    let mut saved: HashMap<String, String> = HashMap::new();
    let mut missing = Vec::new();
    let mut delegation_receipts = Vec::new();
    let mut file_count = 0;
    for message in &mut messages {
        for call in &message.tool_calls {
            if matches!(call.tool_name.as_str(), "delegate_team" | "subagent" | "fork_subagent" | "send_message") {
                delegation_receipts.push(call.clone());
            }
        }
        for attachment in &mut message.attachments {
            let source = Path::new(&attachment.path);
            let display = source.file_name().and_then(|name| name.to_str()).unwrap_or("附件");
            if !source.is_absolute() {
                if !attachment.path.starts_with("workflow://") {
                    missing.push(format!("附件 {}", attachment.id));
                }
                continue;
            }
            if let Some(relative) = saved.get(&attachment.path) {
                attachment.path = relative.clone();
                attachment.thumbnail_path = None;
                continue;
            }
            let (mut file, version) = match open_attachment(source, None) {
                Ok(opened) => opened,
                Err(_) => {
                    missing.push(display.chars().take(100).collect());
                    continue;
                }
            };
            let relative = format!("attachments/{:06}/{}", file_count + 1, crate::sanitize_file_name(display));
            let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored)
                .large_file(file.metadata().map_err(|e| e.to_string())?.len() >= u32::MAX as u64);
            zip.start_file(&relative, options).map_err(|error| error.to_string())?;
            io::copy(&mut file, &mut zip).map_err(|error| error.to_string())?;
            confirm_version(source, &file, &version)?;
            saved.insert(std::mem::replace(&mut attachment.path, relative.clone()), relative);
            attachment.thumbnail_path = None;
            file_count += 1;
        }
    }
    if !delegation_receipts.is_empty() {
        add_json(&mut zip, "subsessions/delegation-receipts.json", &json!(delegation_receipts))?;
    }
    add_json(&mut zip, "conversation.json", &json!({
        "summary": repo.get_summary(&conversation.id)?,
        "conversation": conversation,
        "messages": messages,
        "missingAttachments": missing,
    }))?;
    zip.finish().map_err(|error| error.to_string())?;
    staging.as_file().sync_all().map_err(|error| error.to_string())?;
    staging.persist(path).map_err(|error| error.to_string())?;
    Ok(ChatExportReceipt { files: file_count, missing })
}

fn add_json(
    zip: &mut ZipWriter<&mut std::fs::File>, name: &str, value: &Value,
) -> Result<(), String> {
    zip.start_file(name, SimpleFileOptions::default().compression_method(CompressionMethod::Deflated))
        .map_err(|error| error.to_string())?;
    serde_json::to_writer_pretty(zip, value).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Read};

    #[test]
    fn export_contains_original_bytes_and_relative_paths() {
        let store = tempfile::tempdir().unwrap();
        let original = store.path().join("原件.bin");
        let contents = [0, 0xff, 8, 19];
        fs::write(&original, contents).unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::schema::ensure_schema(&conn).unwrap();
        let repo = ChatRepository::new(conn);
        let conversation = repo.upsert_conversation(serde_json::from_value(json!({
            "id":"chat","title":"导出测试","model":"test","createdAt":1,"updatedAt":1,"archived":false
        })).unwrap()).unwrap();
        repo.upsert_message(serde_json::from_value(json!({
            "id":"user","conversationId":"chat","role":"user","status":"completed","content":"文件","createdAt":1
        })).unwrap()).unwrap();
        for (id, path) in [("file", original), ("missing", store.path().join("missing.bin"))] {
            repo.upsert_attachment(serde_json::from_value(json!({
                "id":id,"messageId":"user","type":"file","path":path,"createdAt":1
            })).unwrap()).unwrap();
        }

        let destination = store.path().join("chat.zip");
        let receipt = export(&repo, conversation, &destination).unwrap();
        assert_eq!(receipt.files, 1);
        assert_eq!(receipt.missing, ["missing.bin"]);
        let mut archive = zip::ZipArchive::new(fs::File::open(destination).unwrap()).unwrap();
        let mut bytes = Vec::new();
        let relative = "attachments/000001/原件.bin";
        archive.by_name(relative).unwrap().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, contents);
        let document: Value = serde_json::from_reader(archive.by_name("conversation.json").unwrap()).unwrap();
        assert_eq!(document["messages"][0]["attachments"][0]["path"], relative);
        assert_eq!(document["missingAttachments"], json!(["missing.bin"]));
    }
}
