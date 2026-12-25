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

fn history_repository(app: &tauri::AppHandle, account: &str) -> Result<ChatRepository, String> {
    let repo = repository(app)?;
    repo.check_owner(account)?;
    if repo.history_upgrade_pending()? {
        crate::commands::license::with_history_account(account, || repo.assign_legacy_history())?;
    }
    Ok(repo)
}

fn history_for_account<T: Default>(
    app: &tauri::AppHandle,
    account: Option<&str>,
    load: impl FnOnce(&ChatRepository) -> Result<T, String>,
) -> Result<T, String> {
    let Some(account) = account else { return Ok(T::default()) };
    let repo = history_repository(app, account)?;
    let result = load(&repo)?;
    if !crate::commands::license::cached_cloud_account_key_matches(account) {
        return Err("账号已切换，请重新加载对话列表。".into());
    }
    Ok(result)
}

pub fn conversation_count(app_handle: tauri::AppHandle, account: Option<&str>) -> Result<i64, String> {
    history_for_account(&app_handle, account, ChatRepository::conversation_count)
}

pub fn list_conversations(
    app_handle: tauri::AppHandle,
    options: ChatConversationListOptions,
    account: Option<&str>,
) -> Result<Vec<ChatConversationRecord>, String> {
    history_for_account(&app_handle, account, |repo| repo.list_conversations(options))
}

pub fn upsert_conversation(
    app_handle: tauri::AppHandle,
    conversation: ChatConversationRecord,
    expected_account_key: &str,
) -> Result<ChatConversationRecord, String> {
    let repo = repository(&app_handle)?;
    repo.check_owner(expected_account_key)?;
    repo.upsert_conversation(conversation)
}

pub fn delete_conversation(app_handle: tauri::AppHandle, id: String) -> Result<bool, String> {
    let directory = crate::agent::desktop_harness::dsh_turn::conversation_reviews(&app_handle, &id)?;
    let removed = repository(&app_handle)?.delete_conversation(&id)?;
    if !removed { return Ok(false); }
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
    expected_account_key: &str,
) -> Result<usize, String> {
    let mut repo = history_repository(&app_handle, expected_account_key)?;
    repo.migrate_legacy(payload)
}
