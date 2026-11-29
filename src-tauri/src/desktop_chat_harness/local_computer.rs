use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Write},
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::{Component, Path, PathBuf, Prefix},
    time::{Duration, Instant},
};
use tokio::sync::watch;
use winapi::shared::ntdef::ULARGE_INTEGER;
use winapi::um::{
    fileapi::{GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives},
    winbase::{MoveFileExW, DRIVE_FIXED, DRIVE_REMOVABLE},
};

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Volumes,
    List { path: PathBuf },
    Inspect { path: PathBuf },
    ReadText { path: PathBuf },
    CreateDirectory { path: PathBuf },
    CreateText { path: PathBuf, content: String },
    CopyFile { path: PathBuf, destination: PathBuf },
}

fn io_error(error: std::io::Error) -> String {
    error.to_string()
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn local_drive(path: &Path) -> Result<PathBuf, String> {
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return Err("请使用本机磁盘的绝对路径".into());
    };
    let Prefix::Disk(drive) = prefix.kind() else {
        return Err("请使用本机磁盘的绝对路径".into());
    };
    if parts.next() != Some(Component::RootDir) {
        return Err("请使用本机磁盘的绝对路径".into());
    }
    for component in parts {
        let Component::Normal(name) = component else {
            return Err("路径不得包含上级目录".into());
        };
        let name = name.to_string_lossy();
        let stem = name
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        if name.ends_with(['.', ' '])
            || name
                .chars()
                .any(|c| c.is_control() || ":*?<>|\"".contains(c))
            || matches!(
                stem.as_str(),
                "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
            )
            || ["COM", "LPT"].iter().any(|p| {
                stem.strip_prefix(p).is_some_and(|s| {
                    matches!(
                        s,
                        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            })
        {
            return Err("路径含有无效或保留的文件名".into());
        }
    }
    let root = PathBuf::from(format!("{}:\\", char::from(drive)));
    if !matches!(
        unsafe { GetDriveTypeW(wide(&root).as_ptr()) },
        DRIVE_FIXED | DRIVE_REMOVABLE
    ) {
        return Err("请选择本机磁盘上的路径".into());
    }
    Ok(root)
}

fn link(metadata: &Metadata) -> bool {
    metadata.file_attributes() & 0x400 != 0
}

fn checked_path(path: &Path, create: bool) -> Result<PathBuf, String> {
    local_drive(path)?;
    let base = if create {
        path.parent().ok_or("请选择目标文件或目录名")?
    } else {
        path
    };
    for ancestor in base.ancestors().filter(|p| p.has_root()) {
        if link(&fs::symlink_metadata(ancestor).map_err(io_error)?) {
            return Err("请直接指定链接或目录联接指向的实际位置".into());
        }
    }
    let resolved = fs::canonicalize(base).map_err(io_error)?;
    if create {
        Ok(resolved.join(path.file_name().ok_or("缺少目标名称")?))
    } else {
        Ok(resolved)
    }
}

fn space(path: &Path) -> Result<Value, String> {
    let zero = || unsafe { std::mem::zeroed::<ULARGE_INTEGER>() };
    let (mut available, mut total, mut free) = (zero(), zero(), zero());
    if unsafe { GetDiskFreeSpaceExW(wide(path).as_ptr(), &mut available, &mut total, &mut free) }
        == 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let (available, total, free) =
        unsafe { (*available.QuadPart(), *total.QuadPart(), *free.QuadPart()) };
    Ok(json!({ "root": path, "availableBytes": available, "totalBytes": total, "freeBytes": free }))
}

fn check(cancel: &watch::Receiver<bool>) -> Result<(), String> {
    if *cancel.borrow() {
        Err("本地操作已停止".into())
    } else {
        Ok(())
    }
}

fn inspect(path: &Path, cancel: &watch::Receiver<bool>) -> Result<Value, String> {
    let path = checked_path(path, false)?;
    let root = fs::symlink_metadata(&path).map_err(io_error)?;
    let mut bytes = if root.is_file() { root.len() } else { 0 };
    let mut files = usize::from(root.is_file());
    let mut skipped = 0;
    let mut visited = 0;
    let mut stack = Vec::new();
    if root.is_dir() {
        stack.push(fs::read_dir(&path).map_err(io_error)?);
    }
    let started = Instant::now();
    while let Some(entries) = stack.last_mut() {
        check(cancel)?;
        if visited >= 100_000 || started.elapsed() >= Duration::from_secs(8) {
            break;
        }
        let Some(entry) = entries.next() else {
            stack.pop();
            continue;
        };
        visited += 1;
        let Ok(entry) = entry else {
            skipped += 1;
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            skipped += 1;
            continue;
        };
        if link(&meta) {
            skipped += 1;
        } else if meta.is_file() {
            files += 1;
            bytes = bytes.saturating_add(meta.len());
        } else if meta.is_dir() {
            match fs::read_dir(entry.path()) {
                Ok(children) => stack.push(children),
                Err(_) => skipped += 1,
            }
        }
    }
    Ok(
        json!({ "path": crate::display_local_path(&path), "bytes": bytes, "files": files,
        "skipped": skipped, "truncated": !stack.is_empty() }),
    )
}

struct StagedFile(PathBuf);
impl Drop for StagedFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn publish(
    destination: &Path,
    cancel: &watch::Receiver<bool>,
    write: impl FnOnce(&mut File) -> Result<Value, String>,
) -> Result<Value, String> {
    let temp = destination.with_file_name(format!(".drawer-{:016x}.tmp", rand::random::<u64>()));
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(io_error)?;
    let staging = StagedFile(temp);
    let result =
        write(&mut output).and_then(|receipt| output.sync_all().map(|_| receipt).map_err(io_error));
    drop(output);
    let result = result?;
    check(cancel)?;
    // The staging file and destination share a directory. With flags=0 Windows
    // publishes the complete file atomically and fails if the destination exists.
    if unsafe { MoveFileExW(wide(&staging.0).as_ptr(), wide(destination).as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(result)
}

pub(super) fn execute(args: Value, cancel: watch::Receiver<bool>) -> Result<Value, String> {
    let request: Request = serde_json::from_value(args).map_err(|_| "本机工具参数无效")?;
    check(&cancel)?;
    match request {
        Request::Volumes => {
            let mask = unsafe { GetLogicalDrives() };
            if mask == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let mut volumes = Vec::new();
            for bit in 0..26 {
                if mask & (1 << bit) == 0 {
                    continue;
                }
                let root = PathBuf::from(format!("{}:\\", char::from(b'A' + bit)));
                if matches!(
                    unsafe { GetDriveTypeW(wide(&root).as_ptr()) },
                    DRIVE_FIXED | DRIVE_REMOVABLE
                ) {
                    volumes.push(
                        space(&root)
                            .unwrap_or_else(|error| json!({ "root": root, "error": error })),
                    );
                }
            }
            Ok(json!({ "volumes": volumes }))
        }
        Request::List { path } => {
            let path = checked_path(&path, false)?;
            let mut entries = Vec::new();
            let mut skipped = 0;
            let mut rows = fs::read_dir(&path).map_err(io_error)?;
            for row in rows.by_ref().take(120) {
                check(&cancel)?;
                let Ok(row) = row else {
                    skipped += 1;
                    continue;
                };
                let Ok(meta) = fs::symlink_metadata(row.path()) else {
                    skipped += 1;
                    continue;
                };
                let kind = if link(&meta) {
                    "link"
                } else if meta.is_dir() {
                    "directory"
                } else {
                    "file"
                };
                entries.push(
                    json!({ "name": row.file_name().to_string_lossy(), "kind": kind,
                    "bytes": (kind == "file").then_some(meta.len()) }),
                );
            }
            Ok(
                json!({ "path": crate::display_local_path(&path), "entries": entries, "skipped": skipped, "truncated": rows.next().is_some() }),
            )
        }
        Request::Inspect { path } => inspect(&path, &cancel),
        Request::ReadText { path } => {
            let path = checked_path(&path, false)?;
            let file = File::open(&path).map_err(io_error)?;
            let len = file.metadata().map_err(io_error)?.len();
            let mut content = Vec::new();
            file.take(32_000)
                .read_to_end(&mut content)
                .map_err(io_error)?;
            let truncated = len > content.len() as u64;
            let text = match std::str::from_utf8(&content) {
                Ok(text) => text,
                Err(e) if truncated && e.error_len().is_none() => {
                    std::str::from_utf8(&content[..e.valid_up_to()]).map_err(|_| "无法读取文本")?
                }
                Err(_) => return Err("请选择 UTF-8 文本文件".into()),
            };
            if text.contains('\0') {
                return Err("请选择文本文件".into());
            }
            Ok(
                json!({ "path": crate::display_local_path(&path), "content": text, "truncated": truncated }),
            )
        }
        Request::CreateDirectory { path } => {
            let path = checked_path(&path, true)?;
            fs::create_dir(&path).map_err(io_error)?;
            Ok(json!({ "path": crate::display_local_path(&path), "created": true }))
        }
        Request::CreateText { path, content } => {
            let path = checked_path(&path, true)?;
            if content.len() > 192_000 {
                return Err("单次文本写入上限为 192 KB".into());
            }
            publish(&path, &cancel, |file| {
                file.write_all(content.as_bytes()).map_err(io_error)?;
                Ok(
                    json!({ "path": crate::display_local_path(&path), "created": true, "bytes": content.len() }),
                )
            })
        }
        Request::CopyFile { path, destination } => {
            let source = checked_path(&path, false)?;
            let destination = checked_path(&destination, true)?;
            let mut input = OpenOptions::new()
                .read(true)
                .open(source)
                .map_err(io_error)?;
            let metadata = input.metadata().map_err(io_error)?;
            if !metadata.is_file() {
                return Err("请选择要复制的单个文件".into());
            }
            publish(&destination, &cancel, |output| {
                let mut copied = 0;
                let mut hash = Sha256::new();
                let mut buffer = vec![0; 256 * 1024];
                loop {
                    check(&cancel)?;
                    let count = input.read(&mut buffer).map_err(io_error)?;
                    if count == 0 {
                        break;
                    }
                    output.write_all(&buffer[..count]).map_err(io_error)?;
                    hash.update(&buffer[..count]);
                    copied += count as u64;
                }
                if copied != metadata.len()
                    || input
                        .metadata()
                        .map_err(io_error)?
                        .modified()
                        .map_err(io_error)?
                        != metadata.modified().map_err(io_error)?
                {
                    return Err("源文件在复制期间发生变化，请重试".into());
                }
                Ok(
                    json!({ "path": crate::display_local_path(&destination), "bytes": copied, "sha256": hex::encode(hash.finalize()) }),
                )
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_unsafe_paths_and_unknown_operations() {
        for path in [
            r"relative.txt",
            r"C:relative.txt",
            r"\\server\share\file",
            r"C:\folder\..\file",
            r"C:\file.txt:stream",
            r"C:\folder\NUL.txt",
        ] {
            assert!(local_drive(Path::new(path)).is_err(), "{path}");
        }
        let (_stop, cancel) = watch::channel(false);
        assert!(execute(
            json!({"operation":"copy_file","path":"C:/x","destination":"D:/x","overwrite":true}),
            cancel
        )
        .is_err());
    }

    #[test]
    fn copies_to_a_new_path_and_preserves_existing_files() {
        let dir = std::env::temp_dir().join(format!(
            "drawer-local-computer-{:016x}",
            rand::random::<u64>()
        ));
        fs::create_dir(&dir).unwrap();
        let source = dir.join("source.txt");
        let target = dir.join("copy.txt");
        let (_stop, cancel) = watch::channel(false);
        let created = execute(
            json!({"operation":"create_text","path":source,"content":"fixture"}),
            cancel.clone(),
        )
        .unwrap();
        assert_eq!(created["bytes"], 7);
        let copy = json!({"operation":"copy_file","path":source,"destination":target});
        let receipt = execute(copy.clone(), cancel.clone()).unwrap();
        assert_eq!(receipt["sha256"], hex::encode(Sha256::digest(b"fixture")));
        assert_eq!(fs::read(&target).unwrap(), fs::read(&source).unwrap());
        assert!(execute(copy, cancel.clone()).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"fixture");
        let report = execute(json!({"operation":"inspect","path":dir}), cancel).unwrap();
        assert_eq!(report["bytes"], 14);
        assert_eq!(report["files"], 2);
        assert_eq!(report["truncated"], false);
        fs::remove_file(source).unwrap();
        fs::remove_file(target).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
