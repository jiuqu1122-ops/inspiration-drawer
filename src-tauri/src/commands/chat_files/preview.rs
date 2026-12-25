//! Locally preview only an authorized document snapshot. Source paths are never
//! sent to the converter or returned to the renderer.
pub(crate) mod paths;
pub mod reply_image;
pub mod reveal;
pub mod rhino;
#[cfg(all(test, windows))]
mod tests;

use crate::agent::{desktop_harness, AgentRuntimeState};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Semaphore;

const MAX_TEXT_BYTES: u64 = 512 * 1024;
const MAX_OFFICE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PDF_BYTES: u64 = 24 * 1024 * 1024;
const MAX_CACHE_BYTES: u64 = 96 * 1024 * 1024;
const MAX_CACHE_FILES: usize = 64;
const MAX_CACHE_SCAN: usize = 256;
const INVALID_PDF: &str = "未能读取有效的 PDF 预览";
static PREVIEWS: Semaphore = Semaphore::const_new(2);
static CACHE: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentPreviewSource {
    Generated,
    Project,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DocumentPreview {
    Pdf { path: PathBuf },
    Markdown { content: String },
    Text { content: String },
}

#[derive(Clone, Copy)]
enum Format {
    Pdf,
    Office(&'static str),
    Markdown,
    Text,
}

impl Format {
    fn from_path(path: &Path) -> Result<Self, String> {
        let ext = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default();
        match ext.to_ascii_lowercase().as_str() {
            "pdf" => Ok(Self::Pdf),
            "docx" => Ok(Self::Office("docx")),
            "pptx" => Ok(Self::Office("pptx")),
            "ppt" => Ok(Self::Office("ppt")),
            "md" | "markdown" => Ok(Self::Markdown),
            "txt" => Ok(Self::Text),
            _ => Err("文档预览支持 PDF、DOCX、PPTX、PPT、Markdown 和 TXT".into()),
        }
    }

    fn limit(self) -> u64 {
        match self {
            Self::Pdf => MAX_PDF_BYTES,
            Self::Office(_) => MAX_OFFICE_BYTES,
            Self::Markdown | Self::Text => MAX_TEXT_BYTES,
        }
    }
}

fn parts_below<'a>(path: &'a Path, root: &Path) -> Vec<&'a str> {
    path.strip_prefix(root)
        .ok()
        .into_iter()
        .flat_map(Path::components)
        .filter_map(|part| part.as_os_str().to_str())
        .collect()
}

pub(super) fn is_generated_name(name: &str) -> bool {
    let mut parts = name.splitn(3, '-');
    let (Some(timestamp), Some(nonce), Some(label)) = (parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    !timestamp.is_empty()
        && timestamp.len() <= 20
        && timestamp.bytes().all(|b| b.is_ascii_digit())
        && nonce.len() == 8
        && nonce.bytes().all(|b| b.is_ascii_hexdigit())
        && !label.is_empty()
}

fn is_uuid_v4(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes[14] == b'4'
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn is_office_folder(value: &str) -> bool {
    value.strip_prefix("artifact-").is_some_and(|suffix| {
        suffix.len() == 6 && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

pub(super) fn is_office_name(parts: &[&str]) -> bool {
    match parts {
        [folder, uuid, _name] => is_office_folder(folder) && is_uuid_v4(uuid),
        // An earlier Office host kept the UUID and display name in one component.
        [folder, name] => {
            is_office_folder(folder)
                && name.get(..36).is_some_and(is_uuid_v4)
                && name.as_bytes().get(36) == Some(&b'-')
        }
        _ => false,
    }
}

fn generated_path(
    path: &str,
    conversation_id: &str,
    generated: &Path,
    office: &Path,
) -> Result<PathBuf, String> {
    let candidate = paths::absolute(Path::new(path))?;
    let generated = paths::absolute(generated)?;
    let office = paths::absolute(office)?;
    let conversation = super::sanitize_component(conversation_id, "conversation", 80);
    // A lossy/truncated directory name cannot prove which session owns it.
    let own_generated = conversation == conversation_id
        && matches!(parts_below(&candidate, &generated.join(&conversation)).as_slice(),
            [name] if is_generated_name(name));
    let office_scope = hex::encode(Sha256::digest(conversation_id.as_bytes()));
    let scoped = generated.join(super::conversation_directory(conversation_id));
    if own_generated || matches!(parts_below(&candidate, &scoped).as_slice(), [name] if is_generated_name(name))
        || is_office_name(&parts_below(&candidate, &office.join(&office_scope)))
        || is_office_name(&parts_below(&candidate, &generated.join("office").join(office_scope))) {
        Ok(candidate)
    } else {
        Err(paths::INVALID_PATH.into())
    }
}

fn text_result(kind: Format, bytes: Vec<u8>) -> Result<DocumentPreview, String> {
    let text = String::from_utf8(bytes).map_err(|_| "只支持 UTF-8 文本预览")?;
    let content = text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned();
    if content
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err("文件包含无法作为文本预览的内容".into());
    }
    Ok(match kind {
        Format::Markdown => DocumentPreview::Markdown { content },
        _ => DocumentPreview::Text { content },
    })
}

fn verify_pdf(bytes: &[u8]) -> Result<(), String> {
    let tail = bytes
        .iter()
        .rev()
        .take(1_024)
        .skip_while(|b| b.is_ascii_whitespace())
        .take(5);
    if bytes.len() as u64 > MAX_PDF_BYTES
        || !bytes.starts_with(b"%PDF-")
        || !tail.eq(b"%%EOF".iter().rev())
    {
        return Err(INVALID_PDF.into());
    }
    Ok(())
}

fn cache_name(file_name: &str) -> bool {
    file_name
        .strip_suffix(".pdf")
        .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn make_cache_room(cache: &Path, new_bytes: u64) -> Result<(), String> {
    let mut existing = Vec::new();
    let mut total: u64 = 0;
    for (index, entry) in fs::read_dir(cache).map_err(|_| INVALID_PDF)?.enumerate() {
        if index >= MAX_CACHE_SCAN {
            return Err("文档预览缓存已满".into());
        }
        let entry = entry.map_err(|_| INVALID_PDF)?;
        let ty = entry.file_type().map_err(|_| INVALID_PDF)?;
        if !ty.is_file() || !entry.file_name().to_str().is_some_and(cache_name) {
            continue;
        }
        let meta = fs::symlink_metadata(entry.path()).map_err(|_| INVALID_PDF)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                continue;
            }
        }
        existing.push((
            meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
            meta.len(),
            entry.path(),
        ));
        total = total.saturating_add(meta.len());
    }
    let mut count = existing.len();
    existing.sort_unstable();
    for (_, size, path) in existing {
        if count < MAX_CACHE_FILES && total.saturating_add(new_bytes) <= MAX_CACHE_BYTES {
            break;
        }
        if fs::remove_file(path).is_ok() {
            count -= 1;
            total = total.saturating_sub(size);
        }
    }
    if count >= MAX_CACHE_FILES || total.saturating_add(new_bytes) > MAX_CACHE_BYTES {
        return Err("文档预览缓存已满".into());
    }
    Ok(())
}

fn publish_pdf(
    cache: &Path,
    conversation_id: &str,
    bytes: &[u8],
) -> Result<DocumentPreview, String> {
    verify_pdf(bytes)?;
    let _cache = CACHE.lock().map_err(|_| INVALID_PDF)?;
    let cache = paths::absolute(cache)?;
    let _cache_dirs = paths::lock_directories(&cache, true)?;
    let mut identity = Sha256::new();
    identity.update(conversation_id.as_bytes());
    identity.update([0]);
    identity.update(bytes);
    let path = cache.join(format!("{}.pdf", hex::encode(identity.finalize())));
    match fs::symlink_metadata(&path) {
        Ok(_) => {
            if paths::snapshot(&path, MAX_PDF_BYTES)? != bytes {
                return Err(INVALID_PDF.into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            make_cache_room(&cache, bytes.len() as u64)?;
            let mut file = File::create_new(&path).map_err(|_| INVALID_PDF)?;
            if file.write_all(bytes).is_err() {
                drop(file);
                let _ = fs::remove_file(&path);
                return Err(INVALID_PDF.into());
            }
        }
        Err(_) => return Err(INVALID_PDF.into()),
    }
    // paths::absolute retains DOS spelling, even when Rust received a verbatim
    // Windows path. It is suitable for Tauri's asset protocol.
    Ok(DocumentPreview::Pdf { path })
}

async fn convert_office(runtime: &Path, extension: &str, bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    let valid = match extension {
        "docx" | "pptx" => bytes.starts_with(b"PK\x03\x04"),
        "doc" | "ppt" => bytes.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"),
        _ => false,
    };
    if bytes.len() as u64 > MAX_OFFICE_BYTES || !valid {
        return Err("不是有效的 Office 文件，或文件超过本地转换上限。".into());
    }
    const UNAVAILABLE: &str = "本机暂未提供 Office 预览组件";
    const CONVERSION_FAILED: &str = "此 Office 文件无法转换为 PDF";
    let script = runtime.join("dsh-office-product.mjs");
    if !script.is_file() {
        return Err(UNAVAILABLE.into());
    }
    let mut command = Command::new(runtime.join("node.exe"));
    command
        .arg(script)
        .arg(format!("--chat-preview-{extension}"))
        .current_dir(runtime)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_clear()
        .kill_on_drop(true);
    for key in [
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = command.spawn().map_err(|_| UNAVAILABLE)?;
    let mut input = child.stdin.take().ok_or(UNAVAILABLE)?;
    let mut output = child
        .stdout
        .take()
        .ok_or(UNAVAILABLE)?
        .take(MAX_PDF_BYTES + 1);
    let exchange = async {
        // Windows pipe shutdown flushes pending writes. Dropping the writer
        // sends the EOF that the byte-only sidecar transport waits for.
        let write = async move {
            input
                .write_all(&bytes)
                .await
                .map_err(|_| CONVERSION_FAILED)?;
            input.shutdown().await.map_err(|_| CONVERSION_FAILED)
        };
        let read = async {
            let mut pdf = Vec::new();
            output
                .read_to_end(&mut pdf)
                .await
                .map_err(|_| CONVERSION_FAILED)?;
            if pdf.len() as u64 > MAX_PDF_BYTES {
                return Err(CONVERSION_FAILED);
            }
            Ok(pdf)
        };
        let ((), pdf) = futures_util::future::try_join(write, read).await?;
        if !child.wait().await.map_err(|_| CONVERSION_FAILED)?.success() {
            return Err(CONVERSION_FAILED);
        }
        Ok(pdf)
    };
    let pdf = tokio::time::timeout(Duration::from_secs(50), exchange)
        .await
        .map_err(|_| "Office 文档预览转换超时")??;
    verify_pdf(&pdf)?;
    Ok(pdf)
}

async fn publish_preview_pdf(
    app: &AppHandle,
    conversation_id: &str,
    pdf: Vec<u8>,
) -> Result<DocumentPreview, String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| INVALID_PDF)?
        .join("chat-document-preview");
    let conversation_id = conversation_id.to_owned();
    tauri::async_runtime::spawn_blocking(move || publish_pdf(&cache, &conversation_id, &pdf))
        .await
        .map_err(|_| INVALID_PDF)?
}

/// Prepare the PDF preview of an attachment the caller has already authorized and snapshotted.
pub(crate) async fn prepare_attachment_pdf_preview(
    app: &AppHandle,
    conversation_id: &str,
    source_extension: &str,
    bytes: Vec<u8>,
) -> Result<DocumentPreview, String> {
    let _capacity = PREVIEWS
        .try_acquire()
        .map_err(|_| "正在打开其他文档，请稍后再试")?;
    let pdf = match source_extension {
        "pdf" => bytes,
        "doc" | "ppt" => {
            let runtime = crate::agent::desktop_harness::runtime_path(app)
                .ok_or("当前安装包缺少 Office 转换组件。")?;
            convert_office(&runtime, source_extension, bytes).await?
        }
        _ => return Err("当前附件无法转换为 PDF。".into()),
    };
    publish_preview_pdf(app, conversation_id, pdf).await
}

#[tauri::command]
pub async fn chat_preview_document(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    source: DocumentPreviewSource,
    path: String,
) -> Result<DocumentPreview, String> {
    desktop_harness::validate_session(&window, &conversation_id)?;
    let owner = crate::commands::license::cached_cloud_account_key()
        .ok_or("请登录文件所属账号后预览。")?;
    super::open_owned_chat(&app, &conversation_id, &owner)?;
    let account = desktop_harness::automation_account_key(&app).await.ok();
    let assert_account = || {
        if !crate::commands::license::cached_cloud_account_key_matches(&owner) {
            Err("钱包账户已切换，文档预览已停止".to_string())
        } else { Ok(()) }
    };
    assert_account()?;
    let _capacity = PREVIEWS
        .try_acquire()
        .map_err(|_| "正在打开其他文档，请稍后再试")?;
    let source = match source {
        DocumentPreviewSource::Project => {
            let relative = paths::relative(&path)?;
            let root = desktop_harness::desktop_harness_project(
                window,
                app.clone(),
                state,
                conversation_id.clone(),
            )?
            .ok_or("请先为当前会话绑定项目文件夹")?;
            paths::absolute(&root)?.join(relative)
        }
        DocumentPreviewSource::Generated => {
            let roots = crate::result_storage::chat_roots(&app)?;
            let office = app
                .path()
                .app_data_dir()
                .map_err(|_| paths::INVALID_PATH)?
                .join("harness")
                .join("local-features")
                .join("office");
            match roots.iter().find_map(|root| generated_path(&path, &conversation_id, root, &office).ok()) {
                Some(path) => path,
                None => {
                    let account = account.as_deref().ok_or("请登录文件所属的钱包账户后预览")?;
                    super::native_delivery::authorized(&app,Path::new(&path),account,&conversation_id,&roots,&office)?
                        .ok_or(paths::INVALID_PATH)?
                }
            }
        }
    };
    let kind = Format::from_path(&source)?;
    let bytes =
        tauri::async_runtime::spawn_blocking(move || paths::snapshot(&source, kind.limit()))
            .await
            .map_err(|_| paths::INVALID_PATH)??;
    assert_account()?;
    let pdf = match kind {
        Format::Text | Format::Markdown => return text_result(kind, bytes),
        Format::Pdf => bytes,
        Format::Office(extension) => {
            let runtime =
                desktop_harness::runtime_path(&app).ok_or("本机暂未提供 Office 预览组件")?;
            convert_office(&runtime, extension, bytes).await?
        }
    };
    assert_account()?;
    let preview = publish_preview_pdf(&app, &conversation_id, pdf).await?;
    assert_account()?;
    Ok(preview)
}
