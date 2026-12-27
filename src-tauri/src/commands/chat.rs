use crate::repositories::chat_repository::*;
use crate::services::chat_service::{self, AttachmentFileVersion, ChatAttachmentPage};
use serde::Serialize;
use std::io::Read;

pub mod attachment_upload;
pub mod export;

#[derive(Serialize)]
pub struct ChatTextAttachmentPreview {
    text: String,
    truncated: bool,
    #[serde(rename = "fileVersion", skip_serializing_if = "Option::is_none")]
    file_version: Option<AttachmentFileVersion>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatFileAttachmentMetadata {
    file_version: AttachmentFileVersion,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_image: Option<chat_service::FileImage>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentPdf {
    file_name: String,
    path: std::path::PathBuf,
}

#[tauri::command]
pub async fn chat_file_attachment_metadata(
    window: tauri::WebviewWindow,
    path: String,
    detect_image: Option<bool>,
    image_source: Option<bool>,
    expected_version: Option<AttachmentFileVersion>,
) -> Result<ChatFileAttachmentMetadata, String> {
    if window.label() != "main" {
        return Err("当前窗口不能读取对话附件".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::Path::new(&path);
        let file_version = if image_source == Some(true) {
            chat_service::image_source_version(path)?
        } else {
            chat_service::file_attachment_version(path)?
        };
        if expected_version.as_ref().is_some_and(|expected| expected != &file_version) {
            return Err("附件文件已更改，请重新上传".into());
        }
        let file_image = if detect_image == Some(true) {
            chat_service::detect_file_image(path, &file_version)
        } else { None };
        Ok(ChatFileAttachmentMetadata { file_version, file_image })
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn chat_read_text_attachment(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<ChatTextAttachmentPreview, String> {
    if window.label() != "main" {
        return Err("当前窗口不能读取对话附件".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        const MAX_BYTES: usize = 24_000;
        let path = std::path::Path::new(&path);
        let extension = path.extension().and_then(|value| value.to_str()).unwrap_or_default();
        if !path.is_absolute() || !matches!(extension.to_ascii_lowercase().as_str(), "txt" | "md" | "markdown" | "csv" | "tsv" | "json") || !path.is_file() {
            return Err("不是可读取的文本附件".into());
        }
        let mut bytes = Vec::new();
        let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
        let file_version = file.metadata().ok().map(|metadata| AttachmentFileVersion::from_metadata(&metadata));
        file.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
        let truncated = bytes.len() > MAX_BYTES;
        bytes.truncate(MAX_BYTES);
        let text = match std::str::from_utf8(&bytes) {
            Ok(text) => text,
            Err(error) if truncated && error.error_len().is_none() => {
                std::str::from_utf8(&bytes[..error.valid_up_to()]).map_err(|error| error.to_string())?
            }
            Err(_) => return Err("附件正文需要使用 UTF-8 编码。".into()),
        }.trim_start_matches('\u{feff}').to_owned();
        Ok(ChatTextAttachmentPreview { text, truncated, file_version })
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn chat_read_attachment_page(
    window: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    conversation_id: String,
    attachment_id: String,
    offset: u64,
    archive_entry: Option<String>,
    encoding: Option<String>,
) -> Result<ChatAttachmentPage, String> {
    if window.label() != "main" {
        return Err("当前窗口不能读取对话附件".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        chat_service::read_attachment_page(
            &app_handle, &conversation_id, attachment_id, offset, archive_entry.as_deref(), encoding.as_deref(),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn chat_prepare_attachment_pdf(
    window: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    conversation_id: String,
    attachment_id: String,
) -> Result<ChatAttachmentPdf, String> {
    use crate::commands::chat_files::preview::{prepare_attachment_pdf_preview, DocumentPreview};
    if window.label() != "main" {
        return Err("当前窗口不能读取对话附件".into());
    }
    let app = app_handle.clone();
    let conversation = conversation_id.clone();
    let (file_name, extension, bytes) = tauri::async_runtime::spawn_blocking(move || {
        chat_service::attachment_pdf_snapshot(&app, &conversation, &attachment_id)
    }).await.map_err(|error| error.to_string())??;
    match prepare_attachment_pdf_preview(&app_handle, &conversation_id, &extension, bytes).await? {
        DocumentPreview::Pdf { path } => Ok(ChatAttachmentPdf { file_name, path }),
        _ => Err("没有收到有效的文档快照。".into()),
    }
}

pub(crate) mod search;
pub use search::ChatWebSearchResult;

#[tauri::command]
pub async fn chat_web_search(
    window: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    query: String,
    limit: Option<usize>,
    source_domain: Option<String>,
) -> Result<ChatWebSearchResult, String> {
    search::run(
        &query,
        limit,
        crate::effective_proxy(Some(&app_handle), None),
        source_domain.as_deref(),
        (window.label() == "main").then_some(&app_handle),
        None,
    )
    .await
}

#[tauri::command]
pub async fn chat_conversation_count(app_handle: tauri::AppHandle) -> Result<i64, String> {
    let account = crate::commands::license::cached_cloud_account_key();
    tauri::async_runtime::spawn_blocking(move || {
        chat_service::conversation_count(app_handle, account.as_deref())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn chat_list_conversations(
    app_handle: tauri::AppHandle,
    options: ChatConversationListOptions,
    expected_account_key: Option<String>,
) -> Result<Vec<ChatConversationRecord>, String> {
    let account = crate::commands::license::cached_cloud_account_key();
    if (expected_account_key.is_some() || options.conversation_id.is_some())
        && (account.is_none() || account != expected_account_key)
    {
        return Err("账号已切换，请重新加载对话列表。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        chat_service::list_conversations(app_handle, options, account.as_deref())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn chat_upsert_conversation(
    app_handle: tauri::AppHandle,
    conversation: ChatConversationRecord,
    expected_account_key: String,
) -> Result<ChatConversationRecord, String> {
    crate::services::chat_service::upsert_conversation(app_handle, conversation, &expected_account_key)
}

#[tauri::command]
pub fn chat_delete_conversation(app_handle: tauri::AppHandle, id: String) -> Result<bool, String> {
    crate::services::chat_service::delete_conversation(app_handle, id)
}

#[tauri::command]
pub fn chat_list_messages(
    app_handle: tauri::AppHandle,
    options: ChatMessageListOptions,
) -> Result<ChatMessagePage, String> {
    crate::services::chat_service::list_messages(app_handle, options)
}

#[tauri::command]
pub fn chat_upsert_message(
    app_handle: tauri::AppHandle,
    message: ChatMessageRecord,
    replace_assistant: Option<bool>,
) -> Result<ChatMessageRecord, String> {
    crate::services::chat_service::upsert_message(app_handle, message, replace_assistant.unwrap_or(false))
}

#[tauri::command]
pub fn chat_upsert_attachment(
    app_handle: tauri::AppHandle,
    attachment: ChatAttachmentRecord,
) -> Result<ChatAttachmentRecord, String> {
    crate::services::chat_service::upsert_attachment(app_handle, attachment)
}

#[tauri::command]
pub fn chat_upsert_tool_call(
    app_handle: tauri::AppHandle,
    call: ChatToolCallRecord,
) -> Result<ChatToolCallRecord, String> {
    crate::services::chat_service::upsert_tool_call(app_handle, call)
}

#[tauri::command]
pub fn chat_get_summary(
    app_handle: tauri::AppHandle,
    conversation_id: String,
) -> Result<Option<ChatSummaryRecord>, String> {
    crate::services::chat_service::get_summary(app_handle, conversation_id)
}

#[tauri::command]
pub fn chat_upsert_summary(
    app_handle: tauri::AppHandle,
    summary: ChatSummaryRecord,
) -> Result<ChatSummaryRecord, String> {
    crate::services::chat_service::upsert_summary(app_handle, summary)
}

#[tauri::command]
pub fn chat_migrate_legacy(
    app_handle: tauri::AppHandle,
    payload: LegacyChatMigrationPayload,
    expected_account_key: String,
) -> Result<usize, String> {
    crate::services::chat_service::migrate_legacy(app_handle, payload, &expected_account_key)
}
