//! Local Forma-Pipe models. A nonempty revision directory is the commit record.
mod engine;
mod blend_export;
#[cfg(windows)]
pub(crate) use blend_export::installed_blender;
pub mod save_as;
#[path = "../forma_cli_install.rs"]
mod forma_cli_install;

use crate::agent::desktop_harness;
use screenshots::image::{self, ImageFormat};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::sync::watch;

const CODE_LIMIT: usize = 64 * 1024;
const CONFLICT: &str = "模型版本已更改，请重新读取模型后再修改。";
const STOPPED: &str = "建模已取消";
const INVALID_GLB: &str = "Forma GLB 场景或几何数据不完整";
const INVALID_PNG: &str = "Forma PNG 预览不完整";

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    model_id: String,
    revision: u32,
    title: String,
    code: String,
    model_path: PathBuf,
    preview_path: PathBuf,
    source_path: PathBuf,
}

struct Cancel(Option<watch::Receiver<bool>>);
impl Cancel {
    fn check(&self) -> Result<(), String> {
        if self
            .0
            .as_ref()
            .is_some_and(|rx| rx.has_changed().is_err() || *rx.borrow())
        {
            return Err(STOPPED.into());
        }
        Ok(())
    }

    async fn stopped(&self) {
        if let Some(mut rx) = self.0.clone() {
            if !*rx.borrow_and_update() {
                let _ = rx.changed().await;
            }
        } else {
            std::future::pending::<()>().await;
        }
    }
}

fn normalize_code(input: String) -> Result<String, String> {
    const DEFAULT: &str = "units(\"mm\")\n";
    if input.trim().is_empty() || input.len() > CODE_LIMIT || input.contains('\0') {
        return Err("请提供 64 KiB 以内的 Forma-Pipe 几何代码".into());
    }
    // File operations are not part of the accepted language. Strings and
    // comments are data. The CLI always parses Pipe, never a shell or JS.
    let mut words = Vec::new();
    let mut chars = input.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c.is_ascii_whitespace() {
            continue;
        }
        if c == '#' {
            for (_, c) in chars.by_ref() {
                if c == '\n' {
                    break;
                }
            }
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            while chars
                .next_if(|(_, c)| c.is_ascii_alphanumeric() || *c == '_')
                .is_some()
            {}
        } else if matches!(c, '"' | '\'') {
            loop {
                match chars.next() {
                    Some((_, end)) if end == c => break,
                    Some((_, '\\' | '\n' | '\r')) | None => {
                        return Err("Forma 字符串须直接闭合，不支持转义或换行。".into())
                    }
                    _ => {}
                }
            }
        } else if !c.is_ascii_digit() && !".,:;|=()[]+-*/".contains(c) {
            return Err(format!("不支持的 Forma-Pipe 字符 {c}"));
        }
        words.push(&input[i..chars.peek().map_or(input.len(), |(end, _)| *end)]);
    }
    let builtins = "units box cyl cylinder cone sphere torus revolve arc_tube tube extrude2d pipe gear loft thread sweep text3d add union cut sub diff intersect bevel shell extrude inset subsurf subdiv move translate rot rotate scale align_z0 align on place_on mirror pattern_linear pattern_radial array radial mat material color decimate lod smooth flat solidify deform unwrap uv remesh bisect group inst range sqrt sin cos tan asin acos atan atan2 abs deg rad bezier nurbs clearance section checkpoint rollback undo del";
    let macros: HashSet<_> = words
        .windows(3)
        .filter(|t| t[0] == "def" && t[2] == "(")
        .map(|t| t[1])
        .collect();
    for token in words.windows(2).filter(|t| t[1] == "(").map(|t| t[0]) {
        if token
            .as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
            && (token.eq_ignore_ascii_case("load")
                || (!builtins.split_ascii_whitespace().any(|op| op == token)
                    && !macros.contains(token)))
        {
            return Err(format!("本地模型只允许几何运算，不支持 {token}()。"));
        }
    }
    if words.contains(&"units") {
        if words.iter().filter(|t| **t == "units").count() != 1
            || words.len() < 4
            || words[..2] != ["units", "("]
            || words[3] != ")"
            || !["m", "cm", "mm", "um", "in", "ft"]
                .iter()
                .any(|u| words[2] == format!("\"{u}\"") || words[2] == format!("'{u}'"))
        {
            return Err("请在第一条语句用 units(\"mm\") 声明单位（m/cm/mm/um/in/ft），整份模型使用同一单位。".into());
        }
        Ok(input)
    } else if input.len() <= CODE_LIMIT - DEFAULT.len() {
        Ok(format!("{DEFAULT}{input}"))
    } else {
        Err("补全毫米单位声明后，Forma-Pipe 源码超过 64 KiB。".into())
    }
}

#[cfg(windows)]
use super::chat_files::preview::paths::{
    lock_revision_parent as lock_directories, revision_snapshot as snapshot,
};

#[cfg(not(windows))]
fn lock_directories(path: &Path, create: bool) -> Result<(), String> {
    for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if create && !dir.exists() {
            if let Err(e) = fs::create_dir(dir) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.to_string());
                }
            }
        }
        if !fs::symlink_metadata(dir)
            .map_err(|e| e.to_string())?
            .is_dir()
        {
            return Err("模型目录不是普通目录".into());
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn snapshot(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    use std::os::unix::fs::MetadataExt;
    lock_directories(path.parent().ok_or("无效的模型路径")?, false)?;
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.nlink() != 1 || meta.len() > limit {
        return Err("模型文件无效或超过大小上限".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|e| e.to_string())?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("模型文件超过大小上限".into());
    }
    Ok(bytes)
}

fn validate_glb<'a>(bytes: &[u8], names: impl Iterator<Item = &'a str>) -> Result<(), String> {
    if bytes.get(..4) != Some(b"glTF")
        || bytes.get(8..12) != Some(&(bytes.len() as u32).to_le_bytes())
    {
        return Err(INVALID_GLB.into());
    }
    let glb = gltf::Gltf::from_slice(bytes).map_err(|_| INVALID_GLB)?;
    let bin = glb.blob.as_ref().ok_or(INVALID_GLB)?;
    if glb.buffers().count() != 1
        || glb
            .buffers()
            .any(|b| !matches!(b.source(), gltf::buffer::Source::Bin) || b.length() > bin.len())
        || glb
            .images()
            .any(|i| matches!(i.source(), gltf::image::Source::Uri { .. }))
        || glb
            .views()
            .any(|v| v.offset().saturating_add(v.length()) > v.buffer().length())
        || glb.accessors().any(|a| {
            a.view().is_none_or(|v| {
                a.count() == 0
                    || a.offset()
                        .saturating_add(
                            v.stride().unwrap_or(a.size()).saturating_mul(a.count() - 1),
                        )
                        .saturating_add(a.size())
                        > v.length()
            })
        })
    {
        return Err(INVALID_GLB.into());
    }
    let mut stack: Vec<_> = glb.default_scene().ok_or(INVALID_GLB)?.nodes().collect();
    let mut seen = HashSet::new();
    let mut mesh_names = HashSet::new();
    while let Some(node) = stack.pop() {
        if !seen.insert(node.index()) {
            return Err(INVALID_GLB.into());
        }
        stack.extend(node.children());
        if let Some(mesh) = node.mesh() {
            if mesh.primitives().len() == 0
                || mesh.primitives().any(|p| {
                    p.mode() != gltf::mesh::Mode::Triangles
                        || p.get(&gltf::Semantic::Positions).is_none_or(|a| {
                            a.count() < 3 || a.dimensions() != gltf::accessor::Dimensions::Vec3
                        })
                })
            {
                return Err(INVALID_GLB.into());
            }
            mesh_names.insert(node.name().unwrap_or(""));
        }
    }
    if mesh_names.is_empty() || names.into_iter().any(|name| !mesh_names.contains(name)) {
        return Err(INVALID_GLB.into());
    }
    Ok(())
}

fn validate_png(bytes: &[u8]) -> Result<(), String> {
    if !bytes.ends_with(b"\x00\x00\x00\x00IEND\xae\x42\x60\x82") {
        return Err(INVALID_PNG.into());
    }
    let mut png = image::io::Reader::with_format(std::io::Cursor::new(bytes), ImageFormat::Png);
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(512);
    limits.max_image_height = Some(512);
    png.limits(limits);
    let image = png.decode().map_err(|_| INVALID_PNG)?;
    if image.width() != 512 || image.height() != 512 {
        return Err(INVALID_PNG.into());
    }
    Ok(())
}

fn model_dir(root: &Path, session: &str, id: &str) -> Result<PathBuf, String> {
    if id.is_empty()
        || id.len() > 96
        || !id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_')
    {
        return Err("模型编号无效".into());
    }
    // Exact session bytes stay distinct even on case-insensitive filesystems.
    Ok(root
        .join("forma")
        .join(hex::encode(Sha256::digest(session.as_bytes())))
        .join(format!("model-{id}")))
}

fn latest(dir: &Path) -> Result<u32, String> {
    let mut latest = 0;
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let name = entry.map_err(|e| e.to_string())?.file_name();
        if let Some(n) = name
            .to_str()
            .and_then(|s| s.strip_prefix("rev-"))
            .and_then(|s| s.parse::<u32>().ok())
        {
            latest = latest.max(n);
        }
    }
    Ok(latest)
}

fn locate_revision(dirs: &[PathBuf], requested: Option<u32>) -> Result<Option<(PathBuf, u32)>, String> {
    let mut found = None;
    for dir in dirs {
        if !dir.try_exists().map_err(|e| e.to_string())? { continue; }
        let _parents = lock_directories(dir, false)?;
        let revision = match requested {
            Some(n) if dir.join(format!("rev-{n}")).is_dir() => n,
            Some(_) => continue,
            None => latest(dir)?,
        };
        if revision > 0 && found.as_ref().is_none_or(|(_, n)| revision > *n) {
            found = Some((dir.clone(), revision));
        }
    }
    Ok(found)
}

fn model_dirs(roots: &[PathBuf], session: &str, id: &str) -> Result<Vec<PathBuf>, String> {
    let mut dirs = Vec::new();
    for root in roots {
        let location = root.as_path();
        #[cfg(windows)]
        let normalized = super::chat_files::preview::paths::absolute(location)?;
        #[cfg(windows)]
        let location = normalized.as_path();
        let dir = model_dir(location, session, id)?;
        if !dirs.contains(&dir) { dirs.push(dir); }
    }
    Ok(dirs)
}

fn known_revision(path: &Path) -> Result<u32, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "无法读取模型版本索引".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e.to_string()),
    }
}

fn current_revision(dirs: &[PathBuf], index: &Path) -> Result<Option<(PathBuf, u32)>, String> {
    let latest = locate_revision(dirs, None)?;
    if latest.as_ref().map_or(0, |(_, n)| *n) < known_revision(index)? {
        return Err("最近的模型版本不在可访问的结果目录中，请重新连接原目录。".into());
    }
    Ok(latest)
}

fn read_text(path: &Path, max: usize) -> Result<String, String> {
    String::from_utf8(snapshot(path, max as u64)?).map_err(|_| "模型文件不是 UTF-8".into())
}

fn receipt(dir: &Path, id: String, revision: u32, title: String, code: String) -> Model {
    Model {
        model_id: id,
        revision,
        title,
        code,
        model_path: dir.join("scene.glb"),
        preview_path: dir.join("preview.png"),
        source_path: dir.join("scene.forma"),
    }
}

fn read(dir: &Path, id: String, requested: Option<u32>) -> Result<Model, String> {
    let _dirs = lock_directories(dir, false).map_err(|_| "当前会话中找不到模型")?;
    let revision = requested.unwrap_or(latest(dir)?);
    if revision == 0 {
        return Err("模型尚无已提交版本".into());
    }
    let version = dir.join(format!("rev-{revision}"));
    let title = read_text(&version.join("title.txt"), 512)?;
    let code = read_text(&version.join("scene.forma"), CODE_LIMIT)?;
    // Only return paths to the immutable, validated exports of this revision.
    validate_glb(
        &snapshot(&version.join("scene.glb"), 64 << 20)?,
        std::iter::empty(),
    )?;
    validate_png(&snapshot(&version.join("preview.png"), 4 << 20)?)?;
    Ok(receipt(&version, id, revision, title, code))
}

struct Draft {
    _parents: Vec<fs::File>,
    stage: tempfile::TempDir,
    version: PathBuf,
    model: Model,
}

impl Draft {
    #[cfg(test)]
    fn prepare(
        dir: &Path,
        id: String,
        expected: Option<u32>,
        title: Option<String>,
        code: String,
    ) -> Result<Self, String> {
        let current = locate_revision(&[dir.to_owned()], None)?;
        Self::prepare_at(dir, id, expected, current, title, code)
    }

    fn prepare_at(
        dir: &Path, id: String, expected: Option<u32>, current: Option<(PathBuf, u32)>,
        title: Option<String>, code: String,
    ) -> Result<Self, String> {
        let code = normalize_code(code)?;
        #[cfg(windows)]
        let parents = lock_directories(dir, true)?;
        #[cfg(not(windows))]
        let parents = {
            lock_directories(dir, true)?;
            Vec::new()
        };
        let last = current.as_ref().map_or(0, |(_, n)| *n);
        if expected.unwrap_or(0) != last {
            return Err(CONFLICT.into());
        }
        let title = match title {
            Some(value)
                if !value.trim().is_empty()
                    && value.len() <= 512
                    && !value.chars().any(char::is_control) =>
            {
                value.trim().to_owned()
            }
            Some(_) => return Err("模型标题不能为空或超过 512 字节".into()),
            None => match current {
                Some((previous, n)) => read_text(&previous.join(format!("rev-{n}/title.txt")), 512)?,
                None => "参数化模型".into(),
            },
        };
        let revision = last.checked_add(1).ok_or("模型版本数已达上限")?;
        let stage = tempfile::Builder::new()
            .prefix(".build-")
            .tempdir_in(dir)
            .map_err(|e| e.to_string())?;
        fs::write(stage.path().join("scene.forma"), &code).map_err(|e| e.to_string())?;
        fs::write(stage.path().join("title.txt"), &title).map_err(|e| e.to_string())?;
        let version = dir.join(format!("rev-{revision}"));
        let model = receipt(&version, id, revision, title, code);
        Ok(Self {
            _parents: parents,
            stage,
            version,
            model,
        })
    }

    fn publish(self, cancel: &Cancel) -> Result<Model, String> {
        // Keep the watch read lock through the atomic rename so a concurrent
        // stop is ordered before or after publication. Another writer with the
        // same base cannot replace a populated revision directory.
        let _permit = cancel.0.as_ref().map(|rx| rx.borrow());
        if _permit.as_ref().is_some_and(|v| **v)
            || cancel
                .0
                .as_ref()
                .is_some_and(|rx| rx.has_changed().is_err())
        {
            return Err(STOPPED.into());
        }
        fs::rename(self.stage.path(), &self.version).map_err(|e| {
            if self.version.exists() {
                CONFLICT.to_owned()
            } else {
                e.to_string()
            }
        })?;
        Ok(self.model)
    }
}

#[tauri::command]
pub async fn chat_forma_model(
    window: WebviewWindow,
    app: AppHandle,
    conversation_id: String,
    operation: String,
    model_id: Option<String>,
    expected_revision: Option<u32>,
    title: Option<String>,
    code: Option<String>,
) -> Result<Model, String> {
    desktop_harness::validate_session(&window, &conversation_id)?;
    let roots = crate::result_storage::chat_roots(&app)?;
    let id = model_id.clone().unwrap_or_else(|| format!("forma-{:032x}", rand::random::<u128>()));
    let dirs = model_dirs(&roots, &conversation_id, &id)?;
    let profile = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let index = model_dir(&profile.join("revision-index"), &conversation_id, &id)?.with_extension("json");
    if operation == "read" {
        model_id.ok_or("读取模型需要 modelId")?;
        return tokio::task::spawn_blocking(move || {
            let location = if expected_revision.is_some() { locate_revision(&dirs, expected_revision)? }
                else { current_revision(&dirs, &index)? };
            let (dir, revision) = location.ok_or("找不到此对话中的模型版本。")?;
            read(&dir, id, Some(revision))
        }).await.map_err(|e| e.to_string())?;
    }
    if operation != "build" {
        return Err("未知的模型操作".into());
    }
    if model_id.is_some() != expected_revision.is_some() || expected_revision == Some(0) {
        return Err(
            "新建请省略 modelId 和 expectedRevision；修改请提供模型编号与当前版本。".into(),
        );
    }
    let require_write = || {
        let permission = desktop_harness::desktop_harness_permission(
            window.clone(),
            app.clone(),
            app.state(),
            conversation_id.clone(),
            None,
        )?;
        if permission == desktop_harness::HarnessPermission::ReadOnly {
            return Err("当前会话为只读，无法构建模型。".to_owned());
        }
        Ok(())
    };
    require_write()?;
    let cancel = Cancel(desktop_harness::dsh_turn::session_cancellation(
        &app,
        &conversation_id,
    )?);
    cancel.check()?;
    // The lock uses a fixed profile path even when two windows choose different output roots.
    fs::create_dir_all(index.parent().ok_or("无效的模型索引")?).map_err(|e| e.to_string())?;
    let lock = fs::File::options().create(true).truncate(false).read(true).write(true)
        .open(index.with_extension("lock")).map_err(|e| e.to_string())?;
    lock.try_lock().map_err(|_| CONFLICT)?;
    let current = current_revision(&dirs, &index)?;
    let dir = dirs.first().ok_or("缺少生成结果目录")?;
    let draft = Draft::prepare_at(
        dir, id, expected_revision, current,
        title,
        code.ok_or("建模需要 code")?,
    )?;
    let local = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let node = engine::node(desktop_harness::runtime_path(&app).map(|r| r.join("node.exe")))?;
    let lookup = tokio::task::spawn_blocking(move || engine::locate(&local, &data));
    let cli = match futures_util::future::select(Box::pin(cancel.stopped()), lookup).await {
        futures_util::future::Either::Left(_) => return Err(STOPPED.into()),
        futures_util::future::Either::Right((res, _)) => res.map_err(|e| e.to_string())??,
    };
    engine::export(&node, &cli, draft.stage.path(), &cancel).await?;
    if app.get_webview_window(window.label()).is_none() {
        return Err(STOPPED.into());
    }
    require_write()?;
    let model = draft.publish(&cancel)?;
    crate::result_storage::write_atomic(&index, model.revision.to_string().as_bytes())?;
    Ok(model)
}

#[cfg(test)]
mod tests;
