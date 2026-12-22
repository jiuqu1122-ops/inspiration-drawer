use super::paths;
use crate::agent::{desktop_harness, AgentRuntimeState};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::sync::Semaphore;

#[cfg(all(windows, test))]
mod tests;

const MAX_MODEL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_PNG_BYTES: u64 = 2_475_000;
static PREVIEWS: Semaphore = Semaphore::const_new(1);

#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PreviewView {
    #[default]
    Sheet,
    Render,
    Product,
    Exploded,
}

fn session_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn below_path(path: &Path, root: &Path) -> bool {
    let mut components = path.iter();
    root.iter().all(|part| components.next().is_some_and(|p| p.eq_ignore_ascii_case(part)))
}

struct ModelRoots {
    generated: PathBuf,
    other_generated: Vec<PathBuf>,
    private_workdir: PathBuf,
    private_office: PathBuf,
    delivery: Option<(String, PathBuf)>,
    project: Option<PathBuf>,
}

impl ModelRoots {
    fn generated_root(&self, path: &Path) -> Option<&PathBuf> {
        std::iter::once(&self.generated)
            .chain(&self.other_generated)
            .filter(|root| below_path(path, root))
            .max_by_key(|root| root.components().count())
    }

    fn is_delivery_path(&self, path: &Path) -> bool {
        below_path(path, &self.private_office)
            || self.generated_root(path).is_some_and(|root| below_path(path, &root.join("office")))
    }

    fn allows(&self, conversation: &str, path: &Path) -> bool {
        if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("3dm")) {
            return false;
        }
        // Deliveries live under an account + conversation hash, not a session
        // directory. Authorize only the exact receipted file, including when
        // checking its resolved path or when a project contains the result root.
        if let Some((session, file)) = &self.delivery {
            return session == conversation && path == file;
        }
        if self.is_delivery_path(path) {
            return false;
        }
        if let Some(root) = self.generated_root(path) {
            return session_component(conversation)
                && path.iter().nth(root.iter().count()).is_some_and(|id| id == conversation);
        }
        let below = |root: &Path| below_path(path, root);
        if self.private_workdir.parent().is_some_and(below) {
            return below(&self.private_workdir);
        }
        self.project
            .as_deref()
            .is_some_and(|root| root.parent().is_some() && below(root))
    }
}

fn valid_png(bytes: &[u8]) -> bool {
    if bytes.len() < 33
        || bytes.len() as u64 > MAX_PNG_BYTES
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
    {
        return false;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    (1..=2048).contains(&width)
        && (1..=2048).contains(&height)
        && resvg::tiny_skia::Pixmap::decode_png(bytes).is_ok()
}

#[cfg(windows)]
fn prepare_preview(
    roots: &ModelRoots,
    cache: &Path,
    conversation: &str,
    path: &Path,
    view: PreviewView,
    render: impl FnOnce(&Path, bool) -> Result<Vec<u8>, String>,
) -> Result<Option<PathBuf>, String> {
    let Ok(source) = paths::absolute(path) else {
        return Ok(None);
    };
    let allowed = |path: &Path| roots.allows(conversation, path);
    if !allowed(&source) {
        return Ok(None);
    }
    let bytes = match paths::snapshot_where(&source, MAX_MODEL_BYTES, &allowed) {
        Ok(bytes) => bytes,
        Err(error) if error == paths::INVALID_PATH => return Ok(None),
        Err(error) => return Err(error),
    };
    if !bytes.starts_with(b"3D Geometry File Format ") {
        return Err("无效的 Rhino 3DM 文件。".into());
    }
    let cache = paths::absolute(cache)?;
    let _directories = paths::lock_directories(&cache, true)?;
    let mut key = Sha256::new();
    key.update(conversation.as_bytes());
    key.update([0]);
    key.update(&bytes);
    let key = hex::encode(key.finalize());
    // Old sheets can be wireframes. Never reuse one as an opaque model render.
    let key = match view {
        PreviewView::Sheet => key,
        PreviewView::Render => format!("render-v2-{key}"),
        PreviewView::Product => format!("cycles-product-v1-{key}"),
        PreviewView::Exploded => format!("cycles-exploded-v1-{key}"),
    };
    let use_nine = crate::rhino_headless::prefer_rhino9(&bytes);
    // An earlier desktop may have cached an 8-rendered image for a v90 file.
    let key = if use_nine { format!("r9-{key}") } else { key };
    let (output, hit) = cache_slot(&cache, &key)?;
    if hit {
        return Ok(Some(output));
    }
    let temp = tempfile::tempdir_in(&cache).map_err(|e| e.to_string())?;
    let _temp_dirs = paths::lock_directories(temp.path(), false)?;
    fs::File::create_new(temp.path().join("snapshot.3dm"))
        .and_then(|mut f| f.write_all(&bytes))
        .map_err(|e| e.to_string())?;
    drop(bytes);
    let png = render(temp.path(), use_nine)?;
    if !valid_png(&png) {
        return Err("Rhino 未生成有效的预览图像。".into());
    }
    // MoveFileEx requires write sharing on the destination directory, which is
    // deliberately pinned against reparse changes. Create a new file exclusively
    // instead. No reader can observe a partial PNG; crash debris gets a new slot.
    use std::os::windows::fs::OpenOptionsExt;
    let mut destination = output;
    loop {
        match fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .share_mode(0)
            .open(&destination)
        {
            Ok(mut file) => {
                file.write_all(&png)
                    .map_err(|e| format!("写入模型预览缓存失败：{e}"))?;
                return Ok(Some(destination));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let (next, hit) = cache_slot(&cache, &key)?;
                if hit {
                    return Ok(Some(next));
                }
                destination = next;
            }
            Err(e) => return Err(format!("创建模型预览缓存失败：{e}")),
        }
    }
}

fn cache_slot(cache: &Path, key: &str) -> Result<(PathBuf, bool), String> {
    // Keep a fresh asset URL after corruption. Never replace a file or follow a
    // link at a colliding cache name, even if another process created it.
    for revision in 0..128 {
        let name = if revision == 0 {
            format!("{key}.png")
        } else {
            format!("{key}-{revision}.png")
        };
        let path = cache.join(name);
        match fs::symlink_metadata(&path) {
            Ok(_) if paths::snapshot(&path, MAX_PNG_BYTES).is_ok_and(|bytes| valid_png(&bytes)) => {
                return Ok((path, true))
            }
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((path, false)),
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("模型预览缓存损坏的条目过多。".into())
}

#[tauri::command]
pub async fn chat_rhino_model_preview(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    path: PathBuf,
    view: Option<PreviewView>,
) -> Result<Option<PathBuf>, String> {
    if desktop_harness::validate_session(&window, &conversation_id).is_err() {
        return Ok(None);
    }
    #[cfg(windows)]
    {
        let private = desktop_harness::conversation_execution_directory(&app, &conversation_id);
        let project = desktop_harness::desktop_harness_project(
            window,
            app.clone(),
            state,
            conversation_id.clone(),
        )?;
        let mut roots = ModelRoots {
            generated: paths::absolute(&crate::result_storage::default_chat_root(&app)?)?,
            other_generated: crate::result_storage::chat_roots(&app)?.iter()
                .map(|root| paths::absolute(root)).collect::<Result<_, _>>()?,
            private_workdir: paths::absolute(&private)?,
            private_office: paths::absolute(&crate::get_user_data_dir(&app).join("harness/local-features/office"))?,
            delivery: None,
            project: project.and_then(|p| paths::absolute(&p).ok()),
        };
        let Ok(path) = paths::absolute(&path) else { return Ok(None) };
        let account = if roots.is_delivery_path(&path) {
            Some(desktop_harness::automation_account_key(&app).await
                .map_err(|_| "请登录文件所属的钱包账户后预览")?)
        } else {
            None
        };
        let cache = app
            .path()
            .app_cache_dir()
            .map_err(|e| e.to_string())?
            .join("chat-rhino-preview-v1");
        let permit = PREVIEWS.acquire().await.map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            if let Some(account) = account.as_deref() {
                if !super::super::is_native_delivered_file(&app, &conversation_id, account, &path)? {
                    return Ok(None);
                }
                roots.delivery = Some((conversation_id.clone(), path.clone()));
            }
            let view = view.unwrap_or_default();
            let result = prepare_preview(&roots, &cache, &conversation_id, &path, view, |dir, use_nine| {
                if matches!(view, PreviewView::Product | PreviewView::Exploded) {
                    return crate::rhino_headless::render_studio(&app, dir, use_nine, matches!(view, PreviewView::Exploded));
                }
                crate::rhino_headless::render_archive(
                    &app,
                    dir,
                    use_nine,
                    matches!(view, PreviewView::Render),
                )
            })?;
            if account.as_deref().is_some_and(|key| !crate::commands::license::cached_cloud_account_key_matches(key)) {
                return Err("钱包账户已切换，模型预览已停止".into());
            }
            Ok(result)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, state, path, view);
        Ok(None)
    }
}
