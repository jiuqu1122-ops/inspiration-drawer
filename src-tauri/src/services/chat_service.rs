use crate::db::connection::open_connection;
use crate::repositories::chat_repository::*;

mod attachment_page;
mod file_image;
pub(crate) use file_image::{detect_file_image, image_source_version, FileImage};
pub(crate) use attachment_page::{
    attachment_pdf_snapshot, confirm_version, extract_office_attachment, file_attachment_version,
    open_attachment, open_user_file_attachment, open_user_media_attachment, read_attachment_page, AttachmentFileVersion,
    ChatAttachmentPage,
};

fn repository(app_handle: &tauri::AppHandle) -> Result<ChatRepository, String> {
    Ok(ChatRepository::new(open_connection(app_handle)?).with_memory_notifier(app_handle.clone()))
}

pub fn conversation_count(app_handle: tauri::AppHandle) -> Result<i64, String> {
    repository(&app_handle)?.conversation_count()
}

pub fn list_conversations(
    app_handle: tauri::AppHandle,
    options: ChatConversationListOptions,
) -> Result<Vec<ChatConversationRecord>, String> {
    repository(&app_handle)?.list_conversations(options)
}

pub fn upsert_conversation(
    app_handle: tauri::AppHandle,
    conversation: ChatConversationRecord,
) -> Result<ChatConversationRecord, String> {
    repository(&app_handle)?.upsert_conversation(conversation)
}

pub fn delete_conversation(app_handle: tauri::AppHandle, id: String) -> Result<bool, String> {
    let directory = crate::agent::desktop_harness::dsh_turn::conversation_reviews(&app_handle, &id)?;
    let removed = repository(&app_handle)?.delete_conversation(&id)?;
    match std::fs::remove_dir_all(directory) {
        Ok(()) => Ok(removed),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(removed),
        Err(e) => Err(format!("清理本轮文件变更记录时出错：{e}")),
    }
}

pub fn list_messages(
    app_handle: tauri::AppHandle,
    options: ChatMessageListOptions,
) -> Result<ChatMessagePage, String> {
    repository(&app_handle)?.list_messages(options)
}

pub fn upsert_message(
    app_handle: tauri::AppHandle,
    message: ChatMessageRecord,
    replace_assistant: bool,
) -> Result<ChatMessageRecord, String> {
    let repo = repository(&app_handle)?;
    if replace_assistant { repo.replace_assistant_message(message) } else { repo.upsert_message(message) }
}

pub fn upsert_attachment(
    app_handle: tauri::AppHandle,
    attachment: ChatAttachmentRecord,
) -> Result<ChatAttachmentRecord, String> {
    repository(&app_handle)?.upsert_attachment(attachment)
}

pub fn upsert_tool_call(
    app_handle: tauri::AppHandle,
    call: ChatToolCallRecord,
) -> Result<ChatToolCallRecord, String> {
    repository(&app_handle)?.upsert_tool_call(call)
}

pub fn get_summary(
    app_handle: tauri::AppHandle,
    conversation_id: String,
) -> Result<Option<ChatSummaryRecord>, String> {
    repository(&app_handle)?.get_summary(&conversation_id)
}

pub fn upsert_summary(
    app_handle: tauri::AppHandle,
    summary: ChatSummaryRecord,
) -> Result<ChatSummaryRecord, String> {
    repository(&app_handle)?.upsert_summary(summary)
}

pub fn migrate_legacy(
    app_handle: tauri::AppHandle,
    payload: LegacyChatMigrationPayload,
) -> Result<usize, String> {
    repository(&app_handle)?.migrate_legacy(payload)
}
