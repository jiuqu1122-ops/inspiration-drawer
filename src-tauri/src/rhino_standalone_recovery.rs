//! Recover a conversation whose standalone Rhino installation cannot run geometry.
use crate::commands::chat_files::preview::paths;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Seek},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};
use winapi::um::{winbase::FILE_FLAG_OPEN_REPARSE_POINT, winnt::FILE_ATTRIBUTE_REPARSE_POINT};

// This exact Rhino 9 build failed the first LineCurve in an external host,
// including with McNeel's .NET resolver. Leave other installations on discovery.
pub(super) fn needs_plugin(version: &str) -> bool {
    matches!(version.trim(), "9.0.26300.09401" | "9.0.26300.9401")
}

fn kernel_lock(directory: &Path) -> Result<File, String> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(directory.join("kernel.lock"))
        .map_err(|_| "Rhino 工作件正在使用，稍后可重试恢复。")?;
    let meta = lock.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("Rhino 工作件锁无效。".into());
    }
    Ok(lock)
}

fn checkpoint(directory: &Path) -> Result<Option<File>, String> {
    let path = directory.join("working.3dm");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
        Ok(_) => paths::open_result_file(&path).map(Some),
    }
}

fn digest(file: &mut File) -> Result<sha2::digest::Output<Sha256>, String> {
    file.rewind().map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let size = io::copy(file, &mut hash).map_err(|e| e.to_string())?;
    if size == 0 {
        return Err("Rhino 工作稿为空。".into());
    }
    Ok(hash.finalize())
}

// Keep both directory trees, the old kernel and the delivered bytes pinned until
// the authenticated host reopens them and the new binding is persisted.
pub(super) fn pin_workpiece(source: &Path, native: &Path) -> Result<Vec<File>, String> {
    let mut pins = paths::lock_revision_parent(source, false)?;
    pins.extend(paths::lock_revision_parent(native, false)?);
    if fs::canonicalize(source).map_err(|e| e.to_string())?
        == fs::canonicalize(native).map_err(|e| e.to_string())?
    {
        if let Some(file) = checkpoint(source)? {
            pins.push(file);
        }
        return Ok(pins);
    }
    pins.push(kernel_lock(source)?);
    let _native_lock = kernel_lock(native)?;
    let original = checkpoint(source)?;
    let existing = checkpoint(native)?;
    let conflict = "Rhino 插件目录含有另一份工作稿。已保留原工作件和绑定。";
    let Some(mut original) = original else {
        if existing.is_some() {
            return Err(conflict.into());
        }
        return Ok(pins);
    };
    let hash = digest(&mut original)?;
    let mut target = match existing {
        Some(file) => file,
        None => {
            original.rewind().map_err(|e| e.to_string())?;
            let mut staged = tempfile::NamedTempFile::new_in(native).map_err(|e| e.to_string())?;
            io::copy(&mut original, staged.as_file_mut()).map_err(|e| e.to_string())?;
            staged.as_file().sync_all().map_err(|e| e.to_string())?;
            if digest(staged.as_file_mut())? != hash {
                return Err("Rhino 工作稿副本校验失败。".into());
            }
            let path = native.join("working.3dm");
            staged
                .persist_noclobber(&path)
                .map_err(|e| e.error.to_string())?;
            paths::open_result_file(&path)?
        }
    };
    if digest(&mut target)? != hash {
        return Err(conflict.into());
    }
    pins.push(target);
    Ok(pins)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_the_workaround_to_the_confirmed_build() {
        for version in ["9.0.26300.09401", "9.0.26300.9401"] {
            assert!(needs_plugin(version));
        }
        for version in ["9.0.26300.9402", "9.2.26300.9401", "8.0.26300.9401", ""] {
            assert!(!needs_plugin(version));
        }
    }

    #[test]
    fn preserves_the_original_and_only_resumes_the_exact_checkpoint() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("original");
        let target = temp.path().join("native");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&target).unwrap();
        let from = source.join("working.3dm");
        let to = target.join("working.3dm");
        fs::write(&to, b"another model").unwrap();
        assert!(pin_workpiece(&source, &target).is_err());
        fs::write(&from, b"original model").unwrap();
        assert!(pin_workpiece(&source, &target).is_err());
        assert_eq!(fs::read(&to).unwrap(), b"another model");
        fs::remove_file(&to).unwrap();
        let busy = kernel_lock(&target).unwrap();
        assert!(pin_workpiece(&source, &target).is_err());
        drop(busy);
        let pins = pin_workpiece(&source, &target).unwrap();
        assert!(fs::write(&to, b"overwritten").is_err());
        assert!(kernel_lock(&source).is_err());
        assert_eq!(fs::read(&from).unwrap(), fs::read(&to).unwrap());
        drop(pins);
        drop(pin_workpiece(&source, &target).unwrap());
        drop(pin_workpiece(&source, &source).unwrap());
    }
}
