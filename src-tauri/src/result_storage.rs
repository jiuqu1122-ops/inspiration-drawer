use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

static SETTINGS_WRITE: Mutex<()> = Mutex::new(());

#[derive(Default, Deserialize, Serialize)]
struct Locations {
    current: Option<PathBuf>,
    #[serde(default)]
    previous: Vec<PathBuf>,
}

fn data(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

const SETTINGS: &str = "result-directories.json";
const BACKUP: &str = "result-directories.backup.json";

pub(crate) fn publish_asset(
    path: &Path,
    encode: impl FnOnce(&mut fs::File) -> Result<(), String>,
) -> Result<PathBuf, String> {
    let parent = path.parent().ok_or("生成文件路径无效")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    encode(temp.as_file_mut())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    let mut destination = path.to_owned();
    loop {
        match temp.persist_noclobber(&destination) {
            Ok(_) => return Ok(destination),
            Err(e) if e.error.kind() == ErrorKind::AlreadyExists => {
                temp = e.file;
                let mut name = path.file_stem().unwrap_or_default().to_owned();
                name.push(format!("-{:016x}", rand::random::<u64>()));
                if let Some(ext) = path.extension() {
                    name.push(".");
                    name.push(ext);
                }
                destination = parent.join(name);
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("结果目录设置路径无效")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    file.write_all(bytes)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn read_locked(data: &Path) -> Result<Locations, String> {
    let path = data.join(SETTINGS);
    let damaged = match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<Locations>(&bytes) {
            Ok(mut value) => {
                // Upgrade pre-backup profiles once, retaining the user's registered roots.
                let backup = data.join(BACKUP);
                if !backup.try_exists().map_err(|e| e.to_string())? {
                    let mut changed = false;
                    for location in value.current.iter_mut().chain(value.previous.iter_mut()) {
                        if let Ok(resolved) = selected_directory(location.clone()) {
                            if *location != resolved {
                                *location = resolved;
                                changed = true;
                            }
                        }
                    }
                    let encoded = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
                    if changed {
                        write_atomic(&path, &encoded)?;
                    }
                    write_atomic(&backup, &encoded)?;
                }
                return Ok(value);
            }
            Err(_) => Some(bytes),
        },
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(format!("读取结果目录设置失败：{e}")),
    };
    let restored = match fs::read(data.join(BACKUP)) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(e) if e.kind() == ErrorKind::NotFound && damaged.is_none() => {
            return Ok(Locations::default())
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Locations::default(),
        Err(e) => return Err(format!("读取结果目录备份失败：{e}")),
    };
    if let Some(bytes) = damaged {
        let archive = data.join(format!(
            "result-directories.damaged-{:032x}.json",
            rand::random::<u128>()
        ));
        write_atomic(&archive, &bytes)?;
    }
    write_atomic(
        &path,
        &serde_json::to_vec(&restored).map_err(|e| e.to_string())?,
    )?;
    write_atomic(
        &data.join(BACKUP),
        &serde_json::to_vec(&restored).map_err(|e| e.to_string())?,
    )?;
    Ok(restored)
}

fn read(data: &Path) -> Result<Locations, String> {
    let _guard = SETTINGS_WRITE.lock().map_err(|e| e.to_string())?;
    read_locked(data)
}

fn selected_directory(dir: PathBuf) -> Result<PathBuf, String> {
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("请选择已有的本地文件夹。".into());
    }
    let resolved = fs::canonicalize(&dir).map_err(|e| format!("无法解析所选文件夹：{e}"))?;
    #[cfg(windows)]
    let resolved = {
        use crate::commands::chat_files::preview::paths;
        let resolved = paths::absolute(&resolved).map_err(|_| "请选择本地磁盘上的普通目录。")?;
        // Account for the nested output paths before accepting the selection.
        paths::absolute(&resolved.join("chat/session/rhino/workspace/bundle/file.3dm"))
            .map_err(|_| "所选文件夹层级过深，请选择更上层的本地目录。")?;
        resolved
    };
    #[cfg(windows)]
    let _dirs = crate::commands::chat_files::preview::paths::lock_revision_parent(&resolved, false)
        .map_err(|_| "所选位置无法作为本地生成结果目录。")?;
    let probe = tempfile::NamedTempFile::new_in(&resolved)
        .map_err(|e| format!("所选文件夹无法写入：{e}"))?;
    probe.close().map_err(|e| e.to_string())?;
    Ok(resolved)
}

fn set(data: &Path, next: Option<PathBuf>) -> Result<(), String> {
    let _guard = SETTINGS_WRITE.lock().map_err(|e| e.to_string())?;
    let mut locations = read_locked(data)?;
    let next = next.map(selected_directory).transpose()?;
    if next == locations.current {
        return Ok(());
    }
    if let Some(old) = locations.current.take() {
        if !locations.previous.contains(&old) {
            locations.previous.push(old);
        }
    }
    locations.previous.retain(|p| Some(p) != next.as_ref());
    locations.current = next;
    let bytes = serde_json::to_vec(&locations).map_err(|e| e.to_string())?;
    write_atomic(&data.join(SETTINGS), &bytes)?;
    write_atomic(&data.join(BACKUP), &bytes)
}

pub(crate) fn custom(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    Ok(read(&data(app)?)?.current)
}

pub(crate) fn processed_media(app: &AppHandle, engine: &Path) -> Result<PathBuf, String> {
    media_directory(app, || engine.join("outputs"))
}

pub(crate) fn media_directory(
    app: &AppHandle,
    default: impl FnOnce() -> PathBuf,
) -> Result<PathBuf, String> {
    Ok(custom(app)?
        .map(|dir| dir.join("media"))
        .unwrap_or_else(default))
}

pub(crate) fn default_chat_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data(app)?.join("generated").join("chat"))
}

pub(crate) fn chat_root(app: &AppHandle) -> Result<PathBuf, String> {
    chat_root_in(&data(app)?)
}

pub(crate) fn chat_root_in(data: &Path) -> Result<PathBuf, String> {
    Ok(read(data)?
        .current
        .unwrap_or_else(|| data.join("generated"))
        .join("chat"))
}

pub(crate) fn chat_roots(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
    let data = data(app)?;
    let locations = read(&data)?;
    let active = locations
        .current
        .clone()
        .unwrap_or_else(|| data.join("generated"));
    let mut roots = vec![active.join("chat")];
    for dir in locations
        .current
        .into_iter()
        .chain(locations.previous)
        .chain([data.join("generated")])
    {
        let root = dir.join("chat");
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    Ok(roots)
}

#[derive(Serialize)]
pub struct ResultDirectory {
    directory: PathBuf,
    customized: bool,
}

#[tauri::command]
pub fn get_result_directory(app: AppHandle) -> Result<ResultDirectory, String> {
    let data = data(&app)?;
    let current = read(&data)?.current;
    Ok(ResultDirectory {
        customized: current.is_some(),
        directory: current.unwrap_or_else(|| data.join("generated")),
    })
}

#[tauri::command]
pub async fn choose_result_directory(app: AppHandle) -> Result<ResultDirectory, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let current = get_result_directory(app.clone())?.directory;
    let mut dialog = app.dialog().file().set_title("选择生成结果保存目录");
    if current.is_dir() {
        dialog = dialog.set_directory(current);
    }
    dialog.pick_folder(move |path| {
        let _ = send.send(path);
    });
    if let Some(path) = receive.await.map_err(|e| e.to_string())? {
        set(
            &data(&app)?,
            Some(path.into_path().map_err(|e| e.to_string())?),
        )?;
    }
    get_result_directory(app)
}

#[tauri::command]
pub fn reset_result_directory(app: AppHandle) -> Result<ResultDirectory, String> {
    set(&data(&app)?, None)?;
    get_result_directory(app)
}

#[cfg(all(windows, test))]
mod integration_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn damaged_settings_restore_backup_or_archive_legacy_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let profile = temp.path().join("profile");
        let chosen = temp.path().join("results");
        fs::create_dir(&chosen).unwrap();
        set(&profile, Some(chosen.clone())).unwrap();
        fs::write(profile.join(SETTINGS), b"{").unwrap();
        assert_eq!(read(&profile).unwrap().current, Some(chosen.clone()));
        set(&profile, None).unwrap();
        assert_eq!(read(&profile).unwrap().previous, [chosen]);
        let old = temp.path().join("old-profile");
        fs::create_dir(&old).unwrap();
        fs::write(old.join(SETTINGS), b"damaged").unwrap();
        assert!(read(&old).unwrap().current.is_none());
        assert!(fs::read_dir(&old).unwrap().flatten().any(|entry| entry
            .file_name()
            .to_string_lossy()
            .starts_with("result-directories.damaged-")
            && fs::read(entry.path()).unwrap() == b"damaged"));
        set(&old, Some(temp.path().to_owned())).unwrap();
    }

    #[test]
    fn simultaneous_capture_names_preserve_all_original_bytes() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("capture.png");
        let save =
            |n| publish_asset(&path, |f| f.write_all(&[n]).map_err(|e| e.to_string())).unwrap();
        std::thread::scope(|s| {
            let a = s.spawn(|| save(1));
            let b = s.spawn(|| save(2));
            assert_eq!(fs::read(a.join().unwrap()).unwrap(), [1]);
            assert_eq!(fs::read(b.join().unwrap()).unwrap(), [2]);
        });
    }

    #[test]
    fn changes_persist_and_keep_old_deliveries_in_place() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("profile");
        let a = root.path().join("甲 作品");
        let b = root.path().join("乙 作品");
        for dir in [&a, &b] {
            fs::create_dir(dir).unwrap();
        }
        set(&data, Some(a.clone())).unwrap();
        fs::write(a.join("result.svg"), "<svg/>").unwrap();
        set(&data, Some(b.clone())).unwrap();
        assert_eq!(read(&data).unwrap().current, Some(b.clone()));
        assert!(set(&data, Some(b.join("absent"))).is_err());
        set(&data, None).unwrap();
        let restored = read(&data).unwrap();
        assert!(restored.current.is_none());
        assert_eq!(restored.previous, [a.clone(), b.clone()]);
        assert!(a.join("result.svg").is_file());
        assert!(!b.join("result.svg").exists());
    }
}
