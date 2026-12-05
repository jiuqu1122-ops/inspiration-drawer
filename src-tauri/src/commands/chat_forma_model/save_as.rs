use super::{
    blend_export, engine, normalize_code, snapshot, validate_glb, validate_png,
    CODE_LIMIT,
};
use crate::agent::desktop_harness;
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_fs::FsExt;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Format {
    Glb,
    Png,
    Source,
    Blend,
    Convert(&'static str),
}

impl Format {
    fn from_path(path: &Path) -> Result<Self, String> {
        let ext = path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        match ext.as_str() {
            "step" | "stp" => Ok(Self::Convert("step")),
            "stl" => Ok(Self::Convert("stl")),
            "obj" => Ok(Self::Convert("obj")),
            "3mf" => Ok(Self::Convert("3mf")),
            "svg" => Ok(Self::Convert("svg")),
            "blend" => Ok(Self::Blend),
            "glb" => Ok(Self::Glb),
            "png" => Ok(Self::Png),
            "forma" => Ok(Self::Source),
            _ => Err("请选择支持的 Forma 导出格式。".into()),
        }
    }

    fn read_input(self, dir: &Path) -> Result<Vec<u8>, String> {
        match self {
            Self::Glb | Self::Blend => {
                let bytes = snapshot(&dir.join("scene.glb"), 64 << 20)?;
                validate_glb(&bytes, std::iter::empty())?;
                Ok(bytes)
            }
            Self::Png => {
                let bytes = snapshot(&dir.join("preview.png"), 4 << 20)?;
                validate_png(&bytes)?;
                Ok(bytes)
            }
            Self::Source | Self::Convert(_) => {
                let code = super::read_text(&dir.join("scene.forma"), CODE_LIMIT)?;
                if matches!(self, Self::Source) {
                    Ok(code.into_bytes())
                } else {
                    Ok(normalize_code(code)?.into_bytes())
                }
            }
        }
    }
}

pub(crate) fn save_path(roots: &[PathBuf], destination: &Path) -> Result<PathBuf, String> {
    if !destination.is_absolute() {
        return Err("请选择完整的另存路径。".into());
    }
    let name = destination.file_name().ok_or("请选择文件名。")?;
    let parent = fs::canonicalize(destination.parent().ok_or("另存位置无效。")?)
        .map_err(|e| format!("读取另存目录失败：{e}"))?;
    for root in roots {
        let models = match fs::canonicalize(root.join("forma")) {
            Ok(models) => models,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("读取模型目录失败：{e}")),
        };
        if parent.starts_with(models) {
            return Err("请选择模型版本目录以外的位置另存。".into());
        }
    }
    Ok(parent.join(name))
}

fn publish(destination: &Path, mut content: impl io::Read) -> Result<(), String> {
    // Publish only the finished export, including when replacing a file selected in the save dialog.
    let mut write = || -> io::Result<()> {
        let mut temp = tempfile::NamedTempFile::new_in(
            destination.parent().ok_or(io::ErrorKind::InvalidInput)?,
        )?;
        if io::copy(&mut content, temp.as_file_mut())? == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "导出文件为空"));
        }
        temp.as_file().sync_all()?;
        temp.persist(destination)?;
        Ok(())
    };
    write().map_err(|e| format!("另存文件失败：{e}"))
}

#[tauri::command]
pub async fn chat_export_forma_model(
    window: WebviewWindow,
    app: AppHandle,
    conversation_id: String,
    model_id: String,
    revision: u32,
    destination_path: PathBuf,
) -> Result<PathBuf, String> {
    desktop_harness::validate_session(&window, &conversation_id)?;
    if revision == 0 {
        return Err("请选择已有的模型版本。".into());
    }
    let format = Format::from_path(&destination_path)?;
    if !window.fs_scope().is_allowed(&destination_path) {
        return Err("请通过另存为对话框选择保存位置。".into());
    }
    let roots = crate::result_storage::chat_roots(&app)?;
    let dirs = super::model_dirs(&roots, &conversation_id, &model_id)?;
    let (dir, _) = super::locate_revision(&dirs, Some(revision))?.ok_or("找不到此对话中的模型版本。")?;
    let version = dir.join(format!("rev-{revision}"));
    let dest = save_path(&roots, &destination_path)?;
    let bytes = tokio::task::spawn_blocking(move || format.read_input(&version))
        .await
        .map_err(|e| e.to_string())??;
    if matches!(format, Format::Source | Format::Glb | Format::Png) {
        tokio::task::spawn_blocking(move || publish(&dest, &bytes[..]))
            .await
            .map_err(|e| e.to_string())??;
        return Ok(destination_path);
    }

    let stage = tempfile::Builder::new()
        .prefix("forma-export-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let output = match format {
        Format::Blend => {
            let glb = stage.path().join("scene.glb");
            fs::write(&glb, bytes).map_err(|e| e.to_string())?;
            let output = stage.path().join("export.blend");
            blend_export::export_scene(&glb, &output).await?;
            output
        }
        Format::Convert(ext) => {
            fs::write(stage.path().join("scene.forma"), bytes).map_err(|e| e.to_string())?;
            let local = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
            let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
            let node =
                engine::node(desktop_harness::runtime_path(&app).map(|p| p.join("node.exe")))?;
            let cli = tokio::task::spawn_blocking(move || engine::locate(&local, &data))
                .await
                .map_err(|e| e.to_string())??;
            engine::export_scene(&node, &cli, stage.path(), ext).await?;
            stage.path().join(format!("export.{ext}"))
        }
        _ => unreachable!(),
    };
    tokio::task::spawn_blocking(move || {
        let _stage = stage;
        let file = fs::File::open(output).map_err(|e| format!("读取导出结果失败：{e}"))?;
        publish(&dest, file)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(destination_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_size_stored_source_can_be_exported_again() {
        let input = "part = box(1,2,3)\n#";
        let prefix = "units(\"mm\")\n";
        let code = format!(
            "{input}{}",
            "x".repeat(CODE_LIMIT - prefix.len() - input.len())
        );
        assert!(normalize_code(format!("{code}x")).is_err());
        let saved = normalize_code(code).unwrap();
        assert_eq!(saved.len(), CODE_LIMIT);
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("scene.forma"), &saved).unwrap();
        assert_eq!(
            Format::Convert("step").read_input(dir.path()).unwrap(),
            saved.as_bytes()
        );
    }

    #[test]
    fn extensions_select_real_formats_and_both_step_suffixes() {
        for (suffix, kind) in [
            ("stp", Format::Convert("step")),
            ("STEP", Format::Convert("step")),
            ("svg", Format::Convert("svg")),
            ("3mf", Format::Convert("3mf")),
            ("obj", Format::Convert("obj")),
            ("stl", Format::Convert("stl")),
            ("blend", Format::Blend),
            ("glb", Format::Glb),
            ("png", Format::Png),
            ("forma", Format::Source),
        ] {
            assert_eq!(
                Format::from_path(Path::new(&format!("模型.v2.{suffix}"))).unwrap(),
                kind
            );
        }
        for name in ["model", "model.step.exe"] {
            assert!(Format::from_path(Path::new(name)).is_err());
        }
    }

    #[test]
    fn exports_keep_revisions_and_prior_destination_on_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let model = super::super::model_dir(root, "chat", "plate").unwrap();
        let output = root.join("plate.forma");
        for n in [1, 2] {
            let revision = model.join(format!("rev-{n}"));
            fs::create_dir_all(&revision).unwrap();
            fs::write(revision.join("scene.forma"), format!("part = box({n},4,8)")).unwrap();
        }
        assert!(save_path(&[root.to_owned()], &model.join("rev-2/scene.forma")).is_err());
        let current = root.join("another-root");
        fs::create_dir_all(current.join("forma")).unwrap();
        assert!(save_path(&[current, root.to_owned()], &model.join("rev-1/scene.forma")).is_err());
        let target = save_path(&[root.to_owned()], &output).unwrap();
        for n in [2, 1] {
            let bytes = Format::Source
                .read_input(&model.join(format!("rev-{n}")))
                .unwrap();
            publish(&target, bytes.as_slice()).unwrap();
            assert_eq!(
                fs::read_to_string(&output).unwrap(),
                format!("part = box({n},4,8)")
            );
        }
        assert!(publish(&target, io::empty()).is_err());
        assert_eq!(fs::read_to_string(&output).unwrap(), "part = box(1,4,8)");
    }
}
