use crate::services::chat_service::{
    confirm_version, extract_office_attachment, open_attachment, open_user_file_attachment,
    AttachmentFileVersion,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

mod search;
#[cfg(test)]
mod tests;

const MAX_SOURCE_BYTES: u64 = 24 * 1024 * 1024;
const MAX_TEXT_BYTES: u64 = 8 * 1024 * 1024;
const MAX_PDF_PAGES: usize = 1_000;
const MAX_PDF_STREAM_BYTES: usize = 4 * 1024 * 1024;
const MAX_METADATA_BYTES: u64 = 32 * 1024;
const MAX_FILE_IDS: usize = 24;
const STORE: &str = "agent-knowledge-v1";
const METADATA: &str = "metadata.json";
const TEXT: &str = "text.utf8";
const OPEN_STAGING: &str = "open.pending";
const INVALID_ID: &str = "无效的知识文件 ID";
const INVALID_STORAGE: &str = "知识库文件缺失、损坏或不是应用管理的文件";
const STORE_ERROR: &str = "无法访问本机知识库";
const TEXT_LIMIT: &str = "知识文件的提取文本超过 8 MiB，请拆分后重新导入";
// Serialize local store access and document parsing, including imports dispatched in parallel.
static ACCESS: Mutex<()> = Mutex::new(());

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeFile {
    id: String,
    name: String,
    size_bytes: u64,
    text_bytes: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

async fn in_store<T: Send + 'static>(
    window: tauri::WebviewWindow,
    operation: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    if window.label() != "main" {
        return Err("当前窗口不能访问智能体知识库".into());
    }
    let root = window
        .path()
        .app_data_dir()
        .map_err(|_| STORE_ERROR)?
        .join(STORE);
    tauri::async_runtime::spawn_blocking(move || {
        let _access = ACCESS.lock().unwrap_or_else(|error| error.into_inner());
        operation(&root)
    })
    .await
    .map_err(|_| "本机知识库操作未能完成".to_owned())?
}

#[tauri::command]
pub async fn chat_agent_knowledge_import(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<KnowledgeFile, String> {
    in_store(window, move |root| import_file(root, Path::new(&path))).await
}

#[tauri::command]
pub async fn chat_agent_knowledge_import_attachment(
    window: tauri::WebviewWindow,
    conversation_id: String,
    attachment_id: String,
) -> Result<KnowledgeFile, String> {
    let attachment_app = window.app_handle().clone();
    in_store(window, move |root| {
        let (path, file, version) =
            open_user_file_attachment(&attachment_app, &conversation_id, &attachment_id)?;
        import_snapshot(root, &path, file, &version)
    })
    .await
}

#[tauri::command]
pub async fn chat_agent_knowledge_remove(
    window: tauri::WebviewWindow,
    file_ids: Vec<String>,
) -> Result<(), String> {
    in_store(window, move |root| remove_files(root, &file_ids)).await
}

#[tauri::command]
pub async fn chat_agent_knowledge_search(
    window: tauri::WebviewWindow,
    file_ids: Vec<String>,
    query: String,
    limit: Option<usize>,
) -> Result<search::SearchResult, String> {
    in_store(window, move |root| {
        search::search(root, &file_ids, &query, limit)
    })
    .await
}

#[tauri::command]
pub async fn chat_agent_knowledge_open(
    window: tauri::WebviewWindow,
    file_id: String,
) -> Result<(), String> {
    // The opener sees a separate copy. External editors cannot change the stored
    // source or its searchable text through the path handed to the OS.
    in_store(window, move |root| {
        let snapshot = open_snapshot(root, &file_id)?;
        open::that(snapshot).map_err(|_| "无法用系统应用打开该知识文件".into())
    })
    .await
}

fn extension(name: &str) -> Result<String, String> {
    let extension = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match extension.as_str() {
        "txt" | "md" | "markdown" | "csv" | "tsv" | "json" | "pdf" | "docx" | "pptx" | "xlsx"
        | "xls" | "ods" => Ok(extension),
        _ => Err("不支持此知识文件格式".into()),
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn distinct_ids(ids: &[String]) -> Result<Vec<&str>, String> {
    let mut seen = HashSet::new();
    let mut distinct = Vec::new();
    for id in ids.iter().map(String::as_str) {
        if seen.insert(id) {
            if distinct.len() == MAX_FILE_IDS {
                return Err(format!("每次最多处理 {MAX_FILE_IDS} 个知识文件"));
            }
            distinct.push(id);
        }
    }
    Ok(distinct)
}

fn is_link(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x0400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    false
}

fn present(path: &Path, directory: bool) -> Result<Option<Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata)
            if !is_link(&metadata)
                && if directory {
                    metadata.is_dir()
                } else {
                    metadata.is_file()
                } =>
        {
            Ok(Some(metadata))
        }
        Ok(_) => Err(INVALID_STORAGE.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(STORE_ERROR.into()),
    }
}

fn open_owned(path: &Path, max_bytes: u64) -> Result<File, String> {
    let metadata = present(path, false)?.ok_or(INVALID_STORAGE)?;
    if metadata.len() > max_bytes {
        return Err(INVALID_STORAGE.into());
    }
    File::open(path).map_err(|_| STORE_ERROR.into())
}

fn read_bounded(file: File, max_bytes: u64, too_large: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| STORE_ERROR)?;
    if bytes.len() as u64 > max_bytes {
        return Err(too_large.into());
    }
    Ok(bytes)
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = File::create_new(path).map_err(|_| STORE_ERROR)?;
    file.write_all(bytes).map_err(|_| STORE_ERROR)?;
    file.sync_all().map_err(|_| STORE_ERROR.into())
}

fn remove_if_present(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法删除本机知识文件，文件可能正在使用".into()),
    }
}

fn source_name(extension: &str) -> String {
    format!("original.{extension}")
}

fn open_name(extension: &str) -> String {
    format!("open.{extension}")
}

struct ImportStaging {
    path: PathBuf,
    source_name: String,
    committed: bool,
}

impl Drop for ImportStaging {
    fn drop(&mut self) {
        if !self.committed {
            for name in [self.source_name.as_str(), TEXT, METADATA] {
                let _ = remove_if_present(&self.path.join(name));
            }
            let _ = fs::remove_dir(&self.path);
        }
    }
}

fn import_file(root: &Path, source: &Path) -> Result<KnowledgeFile, String> {
    let (file, version) = open_attachment(source, None)?;
    import_snapshot(root, source, file, &version)
}

fn import_snapshot(
    root: &Path,
    source: &Path,
    mut file: File,
    version: &AttachmentFileVersion,
) -> Result<KnowledgeFile, String> {
    let name = source
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.contains(['/', '\\', ':']) && !name.chars().any(char::is_control))
        .ok_or("无效的知识文件名称")?;
    let extension = extension(name)?;
    let size_bytes = file.metadata().map_err(|_| "无法读取知识文件")?.len();
    if size_bytes > MAX_SOURCE_BYTES {
        return Err("知识文件原件最多 24 MiB，请拆分后重新导入".into());
    }

    if present(root, true)?.is_none() {
        fs::create_dir_all(root).map_err(|_| STORE_ERROR)?;
        present(root, true)?.ok_or(STORE_ERROR)?;
    }
    let id = format!("{:032x}", rand::random::<u128>());
    let destination = root.join(&id);
    if present(&destination, true)?.is_some() {
        return Err(STORE_ERROR.into());
    }
    let path = root.join(format!(".import-{id}"));
    fs::create_dir(&path).map_err(|_| STORE_ERROR)?;
    let mut staging = ImportStaging {
        path,
        source_name: source_name(&extension),
        committed: false,
    };
    let original = staging.path.join(&staging.source_name);

    let mut output = File::create_new(&original).map_err(|_| STORE_ERROR)?;
    let copied = io::copy(&mut (&mut file).take(MAX_SOURCE_BYTES + 1), &mut output)
        .map_err(|_| STORE_ERROR)?;
    if copied != size_bytes {
        return Err("知识文件在导入过程中发生了更改，请重试".into());
    }
    confirm_version(source, &file, version)?;
    output.sync_all().map_err(|_| STORE_ERROR)?;
    drop(output);

    let file = File::open(&original).map_err(|_| STORE_ERROR)?;
    let (text, mut warnings) = extract(file, &extension)?;
    if text.len() as u64 > MAX_TEXT_BYTES {
        return Err(TEXT_LIMIT.into());
    }
    if text.trim().is_empty() {
        return Err("没有提取到可检索的正文。扫描版 PDF 需先识别文字。".into());
    }
    if warnings.len() > 15 {
        warnings.truncate(15);
        warnings.push("还有其他内容提取警告。".into());
    }
    for warning in &mut warnings {
        if let Some((end, _)) = warning.char_indices().nth(256) {
            warning.truncate(end);
        }
    }
    let receipt = KnowledgeFile {
        id,
        name: name.into(),
        size_bytes,
        text_bytes: text.len() as u64,
        warnings,
    };
    write_new(&staging.path.join(TEXT), text.as_bytes())?;
    let metadata = serde_json::to_vec(&receipt).map_err(|_| STORE_ERROR)?;
    if metadata.len() as u64 > MAX_METADATA_BYTES {
        return Err("知识文件元数据超出大小限制".into());
    }
    write_new(&staging.path.join(METADATA), &metadata)?;
    // Make all three files visible under the public ID at once.
    fs::rename(&staging.path, destination).map_err(|_| STORE_ERROR)?;
    staging.committed = true;
    Ok(receipt)
}

fn extract(file: File, extension: &str) -> Result<(String, Vec<String>), String> {
    match extension {
        "docx" | "pptx" | "xlsx" | "xls" | "ods" => extract_office_attachment(file, extension),
        "pdf" => extract_pdf(file),
        _ => {
            let mut text = String::from_utf8(read_bounded(file, MAX_TEXT_BYTES, TEXT_LIMIT)?)
                .map_err(|_| "文本知识文件必须使用 UTF-8 编码")?;
            if text.starts_with('\u{feff}') {
                text.drain(..'\u{feff}'.len_utf8());
            }
            if text.contains('\0') {
                return Err("文本知识文件包含二进制内容".into());
            }
            Ok((text, vec![]))
        }
    }
}

fn extract_pdf(file: File) -> Result<(String, Vec<String>), String> {
    let bytes = read_bounded(file, MAX_SOURCE_BYTES, "PDF 原件超过 24 MiB")?;
    let document = lopdf::Document::load_mem_with_options(
        &bytes,
        lopdf::LoadOptions::with_max_decompressed_size(MAX_PDF_STREAM_BYTES),
    )
    .map_err(|_| "无法解析 PDF 或 PDF 已加密")?;
    if document.trailer.has(b"Encrypt") || document.is_encrypted() {
        return Err("知识库无法读取加密 PDF".into());
    }
    let pages = document.get_pages();
    let mut warnings = Vec::new();
    if pages.len() > MAX_PDF_PAGES {
        warnings.push(format!("仅提取 PDF 的前 {MAX_PDF_PAGES} 页。"));
    }
    let mut text = String::new();
    let mut unread = 0;
    for page in pages.keys().take(MAX_PDF_PAGES) {
        let Ok(extracted) = document.extract_text_with_limit(&[*page], MAX_PDF_STREAM_BYTES) else {
            unread += 1;
            continue;
        };
        let extracted = extracted.trim();
        if extracted.is_empty() {
            unread += 1;
            continue;
        }
        if text.len() + extracted.len() + 2 > MAX_TEXT_BYTES as usize {
            return Err(TEXT_LIMIT.into());
        }
        text.push_str(extracted);
        text.push_str("\n\n");
    }
    if unread > 0 {
        warnings.push(format!(
            "PDF 有 {unread} 页没有提取到文字，知识库不进行 OCR。"
        ));
    }
    Ok((text, warnings))
}

fn entry(root: &Path, id: &str) -> Result<Option<(PathBuf, KnowledgeFile, String)>, String> {
    if !valid_id(id) {
        return Err(INVALID_ID.into());
    }
    if present(root, true)?.is_none() {
        return Ok(None);
    }
    let path = root.join(id);
    if present(&path, true)?.is_none() {
        return Ok(None);
    }
    let bytes = read_bounded(
        open_owned(&path.join(METADATA), MAX_METADATA_BYTES)?,
        MAX_METADATA_BYTES,
        INVALID_STORAGE,
    )?;
    let metadata: KnowledgeFile = serde_json::from_slice(&bytes).map_err(|_| INVALID_STORAGE)?;
    if metadata.id != id
        || metadata.size_bytes > MAX_SOURCE_BYTES
        || !(1..=MAX_TEXT_BYTES).contains(&metadata.text_bytes)
        || metadata.name.contains(['/', '\\', ':'])
        || metadata.name.chars().any(char::is_control)
    {
        return Err(INVALID_STORAGE.into());
    }
    let extension = extension(&metadata.name)?;
    Ok(Some((path, metadata, extension)))
}

fn remove_files(root: &Path, ids: &[String]) -> Result<(), String> {
    let ids = distinct_ids(ids)?;
    if ids.iter().any(|id| !valid_id(id)) {
        return Err(INVALID_ID.into());
    }
    let mut entries = Vec::new();
    for id in ids {
        if let Some((path, _, extension)) = entry(root, id)? {
            let known = [
                source_name(&extension),
                open_name(&extension),
                OPEN_STAGING.into(),
                TEXT.into(),
                METADATA.into(),
            ];
            for item in fs::read_dir(&path).map_err(|_| STORE_ERROR)? {
                let name = item.map_err(|_| STORE_ERROR)?.file_name();
                let name = name.to_str().ok_or(INVALID_STORAGE)?;
                if !known.iter().any(|allowed| allowed == name) {
                    return Err(INVALID_STORAGE.into());
                }
                present(&path.join(name), false)?;
            }
            entries.push((path, known));
        }
    }
    for (path, names) in entries {
        // Leave metadata until last so a file-system error can be retried by ID.
        for name in names {
            remove_if_present(&path.join(name))?;
        }
        fs::remove_dir(&path).map_err(|_| STORE_ERROR)?;
    }
    Ok(())
}

fn open_snapshot(root: &Path, id: &str) -> Result<PathBuf, String> {
    let (path, metadata, extension) = entry(root, id)?.ok_or(INVALID_STORAGE)?;
    let source = open_owned(&path.join(source_name(&extension)), metadata.size_bytes)?;
    let snapshot = path.join(open_name(&extension));
    present(&snapshot, false)?;
    let staging = path.join(OPEN_STAGING);
    present(&staging, false)?;
    remove_if_present(&staging)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staging)
        .map_err(|_| STORE_ERROR)?;
    let result = (|| {
        let size = io::copy(&mut source.take(metadata.size_bytes + 1), &mut output)
            .map_err(|_| STORE_ERROR)?;
        if size != metadata.size_bytes {
            return Err(INVALID_STORAGE);
        }
        output.sync_all().map_err(|_| STORE_ERROR)
    })();
    drop(output);
    let result = result.and_then(|()| fs::rename(&staging, &snapshot).map_err(|_| STORE_ERROR));
    if result.is_err() {
        let _ = remove_if_present(&staging);
    }
    result?;
    Ok(snapshot)
}
