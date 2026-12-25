mod archive;
mod office_text;
mod spreadsheet;

use crate::db::connection::database_path;
use crate::repositories::chat_repository::ChatRepository;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{File, Metadata};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

const PAGE_BYTES: u64 = 8_000;
const MAX_SAFE_OFFSET: u64 = (1 << 53) - 1;
const CHANGED: &str = "附件文件已更改，请重新上传";
const UNSUPPORTED: &str = "无法按 UTF-8 读取此文本附件";
const INVALID_OFFSET: &str = "附件偏移量无效";
const MAX_OFFICE_SOURCE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: usize = 24 * 1024 * 1024;
const MAX_EXTRACTED_CACHE_BYTES: usize = 32 * 1024 * 1024;
static EXTRACTED: Mutex<VecDeque<CachedAttachment>> = Mutex::new(VecDeque::new());

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttachmentFileVersion {
    total_bytes: u64,
    modified_at: Option<(u64, u32)>,
}

impl AttachmentFileVersion {
    pub(crate) fn from_metadata(metadata: &Metadata) -> Self {
        Self {
            total_bytes: metadata.len(),
            modified_at: metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| (duration.as_secs(), duration.subsec_nanos())),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentPreviewMetadata {
    file_version: Option<AttachmentFileVersion>,
}

#[derive(Debug, Serialize)]
pub(super) struct AttachmentSection {
    pub(super) label: String,
    pub(super) offset: u64,
}

pub(super) struct ExtractedAttachment {
    pub(super) text: String,
    pub(super) sections: Vec<AttachmentSection>,
    pub(super) warnings: Vec<String>,
    pub(super) has_searchable_text: bool,
}

struct CachedAttachment {
    conversation_id: String,
    attachment_id: String,
    path: PathBuf,
    version: AttachmentFileVersion,
    value: Arc<ExtractedAttachment>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentPage {
    attachment_id: String,
    file_name: String,
    offset: u64,
    next_offset: Option<u64>,
    total_bytes: u64,
    text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sections: Vec<AttachmentSection>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

fn attachment_connection(app_handle: &tauri::AppHandle) -> Result<Connection, String> {
    Connection::open_with_flags(database_path(app_handle), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| error.to_string())
}

fn lookup_attachment(
    connection: Connection,
    conversation_id: &str,
    attachment_id: &str,
) -> Result<(PathBuf, Option<AttachmentFileVersion>), String> {
    let (path, metadata_json) = ChatRepository::new(connection)
        .find_user_file_attachment(conversation_id, attachment_id)?
        .ok_or("当前对话中没有此用户上传的文件附件")?;
    let expected_version = metadata_json
        .as_deref()
        .and_then(|json| serde_json::from_str::<AttachmentPreviewMetadata>(json).ok())
        .and_then(|metadata| metadata.file_version);
    Ok((PathBuf::from(path), expected_version))
}

pub(crate) fn open_user_file_attachment(
    app_handle: &tauri::AppHandle,
    conversation_id: &str,
    attachment_id: &str,
) -> Result<(PathBuf, File, AttachmentFileVersion), String> {
    open_user_file_attachment_from(attachment_connection(app_handle)?, conversation_id, attachment_id)
}

pub(crate) fn open_user_media_attachment(
    connection: Connection, conversation_id: &str, attachment_id: &str,
) -> Result<(PathBuf, File, AttachmentFileVersion),String> {
    let (path,metadata) = ChatRepository::new(connection)
        .find_user_media_attachment(conversation_id,attachment_id)?
        .ok_or("当前对话中没有此用户上传的附件")?;
    let expected = metadata.as_deref().and_then(|raw| serde_json::from_str::<AttachmentPreviewMetadata>(raw).ok()).and_then(|value| value.file_version);
    let path = PathBuf::from(path); let (file,version) = open_attachment(&path,expected.as_ref())?;
    Ok((path,file,version))
}

fn open_user_file_attachment_from(
    connection: Connection,
    conversation_id: &str,
    attachment_id: &str,
) -> Result<(PathBuf, File, AttachmentFileVersion), String> {
    let (path, expected_version) = lookup_attachment(connection, conversation_id, attachment_id)?;
    let (file, version) = open_attachment(&path, expected_version.as_ref())?;
    Ok((path, file, version))
}

pub(crate) fn read_attachment_page(
    app_handle: &tauri::AppHandle,
    conversation_id: &str,
    attachment_id: String,
    offset: u64,
    archive_entry: Option<&str>,
    encoding: Option<&str>,
) -> Result<ChatAttachmentPage, String> {
    if offset > MAX_SAFE_OFFSET {
        return Err(INVALID_OFFSET.into());
    }
    let (path, expected_version) = lookup_attachment(attachment_connection(app_handle)?, conversation_id, &attachment_id)?;
    match encoding {
        Some("hex") if archive_entry.is_none() => return read_hex_page(&path, attachment_id, offset, expected_version.as_ref()),
        Some("hex") => return Err("文件字节读取和包内文本读取请分别调用。".into()),
        None | Some("text") => {}
        _ => return Err("无法使用这个附件读取格式。".into()),
    }
    let extension = extension(&path).unwrap_or_default();
    if let Some(kind) = archive::ArchiveKind::from_file(&path, &extension) {
        let (file, version) = open_attachment(&path, expected_version.as_ref())?;
        let extracted = archive::read(&file, kind, archive_entry)?;
        confirm_version(&path, &file, &version)?;
        return page_extracted(attachment_id, file_name(&path)?, &extracted, offset);
    }
    if archive_entry.is_some() {
        return Err("只有 ZIP、TAR 和 TAR.GZ/TGZ 附件可以读取包内文件。".into());
    }
    match extension.as_str() {
        "docx" | "pptx" | "xlsx" | "xls" | "ods" => read_office_page(
            &path,
            &extension,
            conversation_id,
            attachment_id,
            offset,
            expected_version.as_ref(),
        ),
        "doc" | "ppt" | "pdf" => Err("这种附件需要匹配的文档读取组件。".into()),
        _ => read_text_page(&path, attachment_id, offset, expected_version),
    }
}

pub(crate) fn attachment_pdf_snapshot(
    app_handle: &tauri::AppHandle,
    conversation_id: &str,
    attachment_id: &str,
) -> Result<(String, String, Vec<u8>), String> {
    let (path, expected_version) = lookup_attachment(attachment_connection(app_handle)?, conversation_id, attachment_id)?;
    let kind = extension(&path)?;
    let limit = match kind.as_str() {
        "pdf" => 24 * 1024 * 1024,
        "doc" | "ppt" => 16 * 1024 * 1024,
        _ => return Err("当前附件不能通过文档转换通道打开。".into()),
    };
    let (file, version) = open_attachment(&path, expected_version.as_ref())?;
    if version.total_bytes > limit {
        return Err("该附件超过本机文档解析大小限制。".into());
    }
    let mut bytes = Vec::new();
    (&file)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(file_error)?;
    if bytes.len() as u64 != version.total_bytes {
        return Err(CHANGED.into());
    }
    confirm_version(&path, &file, &version)?;
    Ok((file_name(&path)?, kind, bytes))
}

fn file_error(error: io::Error) -> String {
    match error.kind() {
        io::ErrorKind::NotFound => "找不到附件文件，请重新上传",
        io::ErrorKind::UnexpectedEof => CHANGED,
        _ => "无法读取附件文件",
    }
    .into()
}

fn extension(path: &Path) -> Result<String, String> {
    path.extension()
        .and_then(|suffix| suffix.to_str())
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| "附件没有受支持的扩展名".into())
}

fn file_name(path: &Path) -> Result<String, String> {
    path.file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned)
        .ok_or_else(|| "附件名无效".into())
}

pub(crate) fn open_attachment(
    path: &Path,
    expected: Option<&AttachmentFileVersion>,
) -> Result<(File, AttachmentFileVersion), String> {
    if !path.is_absolute() {
        return Err("附件路径无效".into());
    }
    let path_metadata = path.metadata().map_err(file_error)?;
    if !path_metadata.is_file() {
        return Err("附件不是普通文件".into());
    }
    let file = File::open(path).map_err(file_error)?;
    let open_metadata = file.metadata().map_err(file_error)?;
    let version = AttachmentFileVersion::from_metadata(&open_metadata);
    if !open_metadata.is_file()
        || version != AttachmentFileVersion::from_metadata(&path_metadata)
        || expected.is_some_and(|value| value != &version)
    {
        return Err(CHANGED.into());
    }
    Ok((file, version))
}

pub(crate) fn confirm_version(
    path: &Path,
    file: &File,
    version: &AttachmentFileVersion,
) -> Result<(), String> {
    if *version != AttachmentFileVersion::from_metadata(&file.metadata().map_err(file_error)?)
        || *version != AttachmentFileVersion::from_metadata(&path.metadata().map_err(file_error)?)
    {
        return Err(CHANGED.into());
    }
    Ok(())
}

pub(crate) fn file_attachment_version(path: &Path) -> Result<AttachmentFileVersion, String> {
    open_attachment(path, None).map(|(_, version)| version)
}

fn read_office_page(
    path: &Path,
    extension: &str,
    conversation_id: &str,
    attachment_id: String,
    offset: u64,
    expected: Option<&AttachmentFileVersion>,
) -> Result<ChatAttachmentPage, String> {
    let (file, version) = open_attachment(path, expected)?;
    if version.total_bytes > MAX_OFFICE_SOURCE_BYTES {
        return Err("Office 附件超过本机解析大小限制（32 MB）。".into());
    }
    let cached = EXTRACTED.lock().ok().and_then(|mut cache| {
        let position = cache.iter().position(|entry| {
            entry.conversation_id == conversation_id
                && entry.attachment_id == attachment_id
                && entry.path == path
                && entry.version == version
        })?;
        let entry = cache.remove(position)?;
        let value = Arc::clone(&entry.value);
        cache.push_front(entry);
        Some(value)
    });
    let extracted = if let Some(value) = cached {
        value
    } else {
        let parse_file = file.try_clone().map_err(file_error)?;
        let value = parse_office_attachment(parse_file, extension)?;
        if value.text.len() > MAX_EXTRACTED_BYTES {
            return Err("提取出的正文超过本机解析大小限制（24 MB）。".into());
        }
        confirm_version(path, &file, &version)?;
        let value = Arc::new(value);
        if let Ok(mut cache) = EXTRACTED.lock() {
            while cache.len() >= 4
                || value.text.len()
                    + cache
                        .iter()
                        .map(|entry| entry.value.text.len())
                        .sum::<usize>()
                    > MAX_EXTRACTED_CACHE_BYTES
            {
                cache.pop_back();
            }
            cache.push_front(CachedAttachment {
                conversation_id: conversation_id.into(),
                attachment_id: attachment_id.clone(),
                path: path.to_owned(),
                version: version.clone(),
                value: Arc::clone(&value),
            });
        }
        value
    };
    confirm_version(path, &file, &version)?;
    page_extracted(attachment_id, file_name(path)?, &extracted, offset)
}

fn parse_office_attachment(file: File, extension: &str) -> Result<ExtractedAttachment, String> {
    match extension {
        "docx" | "pptx" => office_text::extract(file, extension),
        _ => spreadsheet::extract(file, extension),
    }
}

pub(crate) fn extract_office_attachment(
    file: File,
    extension: &str,
) -> Result<(String, Vec<String>), String> {
    let extracted = parse_office_attachment(file, extension)?;
    if !extracted.has_searchable_text {
        return Err("没有提取到可检索的正文".into());
    }
    Ok((extracted.text, extracted.warnings))
}

fn page_extracted(
    attachment_id: String,
    file_name: String,
    extracted: &ExtractedAttachment,
    offset: u64,
) -> Result<ChatAttachmentPage, String> {
    let start = usize::try_from(offset).map_err(|_| INVALID_OFFSET)?;
    if (start != 0 && start >= extracted.text.len()) || !extracted.text.is_char_boundary(start) {
        return Err(INVALID_OFFSET.into());
    }
    let mut end = (start + PAGE_BYTES as usize).min(extracted.text.len());
    while !extracted.text.is_char_boundary(end) {
        end -= 1;
    }
    Ok(ChatAttachmentPage {
        attachment_id,
        file_name,
        offset,
        next_offset: (end < extracted.text.len()).then_some(end as u64),
        total_bytes: extracted.text.len() as u64,
        text: extracted.text[start..end].into(),
        sections: (offset == 0)
            .then(|| {
                extracted
                    .sections
                    .iter()
                    .take(200)
                    .map(|section| AttachmentSection {
                        label: section.label.clone(),
                        offset: section.offset,
                    })
                    .collect()
            })
            .unwrap_or_default(),
        warnings: (offset == 0)
            .then(|| {
                let mut warnings = extracted.warnings.clone();
                if extracted.sections.len() > 200 {
                    warnings.push("只列出前 200 个章节定位点，其余内容仍可继续分页读取。".into());
                }
                warnings
            })
            .unwrap_or_default(),
    })
}

fn read_hex_page(
    path: &Path,
    attachment_id: String,
    offset: u64,
    expected: Option<&AttachmentFileVersion>,
) -> Result<ChatAttachmentPage, String> {
    let (mut file, version) = open_attachment(path, expected)?;
    let total_bytes = version.total_bytes.checked_mul(2).filter(|&bytes| bytes <= MAX_SAFE_OFFSET)
        .ok_or("附件过大")?;
    if offset % 2 != 0 || (offset != 0 && offset >= total_bytes) {
        return Err(INVALID_OFFSET.into());
    }
    file.seek(SeekFrom::Start(offset / 2)).map_err(file_error)?;
    let mut bytes = vec![0; ((total_bytes - offset).min(PAGE_BYTES) / 2) as usize];
    file.read_exact(&mut bytes).map_err(file_error)?;
    confirm_version(path, &file, &version)?;
    let end = offset + (bytes.len() as u64) * 2;
    Ok(ChatAttachmentPage {
        attachment_id,
        file_name: file_name(path)?,
        offset,
        next_offset: (end < total_bytes).then_some(end),
        total_bytes,
        text: hex::encode(bytes),
        sections: vec![],
        warnings: vec![],
    })
}

fn contains_binary_controls(bytes: &[u8]) -> bool {
    bytes.iter().any(|byte| matches!(byte, 0..=8 | 14..=31))
}

fn read_text_page(
    path: &Path,
    attachment_id: String,
    offset: u64,
    expected_version: Option<AttachmentFileVersion>,
) -> Result<ChatAttachmentPage, String> {
    let file_name = file_name(path)?;
    let (mut file, version) = open_attachment(path, expected_version.as_ref())?;

    let total_bytes = version.total_bytes;
    if total_bytes > MAX_SAFE_OFFSET {
        return Err("附件文件过大".into());
    }
    // A returned cursor always points to an unread byte. Only a first read
    // can legitimately yield an empty page.
    if offset != 0 && offset >= total_bytes {
        return Err("附件偏移量超出文件范围，或文件已更改".into());
    }

    file.seek(SeekFrom::Start(offset)).map_err(file_error)?;
    let remaining = total_bytes - offset;
    let mut bytes = vec![0; remaining.min(PAGE_BYTES) as usize];
    file.read_exact(&mut bytes).map_err(file_error)?;
    confirm_version(path, &file, &version)?;
    if bytes.first().is_some_and(|byte| byte & 0xc0 == 0x80) && offset != 0 {
        return Err(INVALID_OFFSET.into());
    }
    if contains_binary_controls(&bytes) {
        return Err(UNSUPPORTED.into());
    }
    let page = match std::str::from_utf8(&bytes) {
        Ok(page) => page,
        Err(error) if error.error_len().is_none() && remaining > PAGE_BYTES => {
            // The page ended inside a code point. Resume at its first byte.
            std::str::from_utf8(&bytes[..error.valid_up_to()]).map_err(|_| UNSUPPORTED)?
        }
        Err(_) => return Err(UNSUPPORTED.into()),
    };
    let end_offset = offset + page.len() as u64;
    let text = if offset == 0 {
        page.strip_prefix('\u{feff}').unwrap_or(page)
    } else {
        page
    };

    Ok(ChatAttachmentPage {
        attachment_id,
        file_name,
        offset,
        next_offset: (end_offset < total_bytes).then_some(end_offset),
        total_bytes,
        text: text.into(),
        sections: vec![],
        warnings: vec![],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(bytes: &[u8]) -> Self {
            let root = std::env::temp_dir().join(format!(
                "inspiration-attachment-page-{}",
                rand::random::<u64>()
            ));
            fs::create_dir(&root).unwrap();
            let fixture = Self(root.join("笔记.MD"));
            fs::write(&fixture.0, bytes).unwrap();
            fixture
        }

        fn read(&self, offset: u64) -> Result<ChatAttachmentPage, String> {
            read_text_page(&self.0, "attachment".into(), offset, None)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
            let _ = fs::remove_dir(self.0.parent().unwrap());
        }
    }

    #[test]
    fn knowledge_attachment_uses_exact_conversation_and_checks_recorded_version() {
        fn database(path: &Path, version: &AttachmentFileVersion) -> Connection {
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch(
                "CREATE TABLE chat_conversations(id TEXT, account_key TEXT);
                 INSERT INTO chat_conversations VALUES ('original','test-account');
                 CREATE TABLE chat_messages(id TEXT, conversation_id TEXT, role TEXT, created_at INTEGER);
                 CREATE TABLE chat_attachments(id TEXT, message_id TEXT, type TEXT, path TEXT, metadata_json TEXT, created_at INTEGER);
                 INSERT INTO chat_messages VALUES ('user-message','original','user',1),
                                                  ('assistant-message','original','assistant',2);",
            )
            .unwrap();
            let metadata = serde_json::json!({ "fileVersion": version }).to_string();
            for (id, message, kind) in [
                ("reference", "user-message", "file"),
                ("image", "user-message", "image"),
                ("output", "assistant-message", "file"),
            ] {
                conn.execute(
                    "INSERT INTO chat_attachments VALUES (?1,?2,?3,?4,?5,1)",
                    rusqlite::params![id, message, kind, path.to_string_lossy(), metadata],
                )
                .unwrap();
            }
            conn
        }

        let fixture = Fixture::new("文档内容".as_bytes());
        let saved = file_attachment_version(&fixture.0).unwrap();
        let (_, mut file, version) = open_user_file_attachment_from(
            database(&fixture.0, &saved), "original", "reference",
        )
        .unwrap();
        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!(text, "文档内容");
        assert_eq!(version, saved);
        drop(file);
        for (conversation, id) in [("other", "reference"), ("original", "image"), ("original", "output")] {
            assert!(open_user_file_attachment_from(database(&fixture.0, &saved), conversation, id)
                .unwrap_err().contains("当前对话"));
        }
        fs::write(&fixture.0, "changed").unwrap();
        assert_eq!(open_user_file_attachment_from(database(&fixture.0, &saved), "original", "reference")
            .unwrap_err(), CHANGED);
    }

    #[test]
    fn attachment_page_uses_absolute_utf8_offsets_and_omits_the_first_bom() {
        let prefix = "x".repeat(PAGE_BYTES as usize - 4);
        let contents = format!("\u{feff}{prefix}🧪\r\n末尾\u{feff}");
        let fixture = Fixture::new(contents.as_bytes());
        let first = fixture.read(0).unwrap();
        assert_eq!(first.text, prefix);
        assert_eq!(first.offset, 0);
        assert_eq!(first.next_offset, Some(PAGE_BYTES - 1));
        assert_eq!(first.total_bytes, contents.len() as u64);

        let last = fixture.read(first.next_offset.unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(last).unwrap(),
            serde_json::json!({
                "attachmentId": "attachment",
                "fileName": "笔记.MD",
                "offset": PAGE_BYTES - 1,
                "nextOffset": null,
                "totalBytes": contents.len(),
                "text": "🧪\r\n末尾\u{feff}"
            })
        );
        assert_eq!(fixture.read(PAGE_BYTES).unwrap_err(), INVALID_OFFSET);
    }

    #[test]
    fn attachment_page_reports_missing_changed_and_unsupported_files() {
        let fixture = Fixture::new(b"test file");
        let version = AttachmentFileVersion::from_metadata(&fixture.0.metadata().unwrap());
        fs::write(&fixture.0, b"short").unwrap();
        let changed = read_text_page(&fixture.0, "attachment".into(), 0, Some(version));
        assert_eq!(changed.unwrap_err(), CHANGED);
        assert!(fixture.read(5).unwrap_err().contains("超出"));

        fs::write(&fixture.0, [0xff, 0xfe, 0x61, 0x00]).unwrap();
        assert_eq!(fixture.read(0).unwrap_err(), UNSUPPORTED);
        let source = fixture.0.with_file_name("README");
        fs::write(&source, b"plain text").unwrap();
        assert_eq!(read_text_page(&source, "attachment".into(), 0, None).unwrap().text, "plain text");
        fs::write(&source, b"opaque\0data").unwrap();
        assert_eq!(read_text_page(&source, "attachment".into(), 0, None).unwrap_err(), UNSUPPORTED);
        fs::remove_file(source).unwrap();

        fs::remove_file(&fixture.0).unwrap();
        assert!(fixture.read(0).unwrap_err().contains("找不到"));
    }

    #[test]
    fn attachment_page_allows_empty_and_bom_only_text() {
        for bytes in [b"".as_slice(), b"\xef\xbb\xbf".as_slice()] {
            let fixture = Fixture::new(bytes);
            let page = fixture.read(0).unwrap();
            assert!(page.text.is_empty());
            assert_eq!(page.next_offset, None);
            assert_eq!(page.total_bytes, bytes.len() as u64);
        }
    }
}
