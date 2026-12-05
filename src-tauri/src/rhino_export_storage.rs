//! Publish the native, read-back-verified archive and its preview as one delivery.
use crate::commands::chat_files::preview::paths;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{self, Seek, Write},
    mem::{size_of, MaybeUninit},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
use winapi::um::{
    fileapi::{
        GetFileInformationByHandle, SetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_RENAME_INFO,
    },
    minwinbase::FileRenameInfo,
    winbase::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT},
    winnt::{DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ},
};

fn copy_verified(source: &Path, staged: &Path, size: Option<u64>) -> io::Result<()> {
    let invalid = |msg| io::Error::new(io::ErrorKind::InvalidData, msg);
    let mut input = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(source)?;
    let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    if unsafe { GetFileInformationByHandle(input.as_raw_handle().cast(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    let meta = input.metadata()?;
    if !meta.is_file()
        || meta.len() == 0
        || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || info.nNumberOfLinks != 1
        || size.is_some_and(|n| n != meta.len())
    {
        return Err(invalid("原生导出文件类型、链接或大小无效"));
    }
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .read(true)
        .share_mode(0)
        .open(staged)?;
    if io::copy(&mut input, &mut file)? != meta.len() {
        return Err(invalid("导出文件复制不完整"));
    }
    file.flush()?;
    file.sync_all()?;
    input.rewind()?;
    file.rewind()?;
    let (mut original, mut copied) = (Sha256::new(), Sha256::new());
    io::copy(&mut input, &mut original)?;
    io::copy(&mut file, &mut copied)?;
    if original.finalize() != copied.finalize() {
        return Err(invalid("导出文件副本校验失败"));
    }
    Ok(())
}

// Keep the directory itself pinned from the first write through publication. Renaming
// by handle also prevents a swapped staging pathname from being returned as a delivery.
fn pin_staging(path: &Path) -> io::Result<File> {
    let directory = OpenOptions::new()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = directory.metadata()?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "暂存目录无效"));
    }
    Ok(directory)
}

fn publish_directory(directory: &File, to: &Path) -> io::Result<()> {
    let name: Vec<u16> = to.as_os_str().encode_wide().collect();
    let name_bytes = name.len() * size_of::<u16>();
    let length = size_of::<FILE_RENAME_INFO>() + name_bytes;
    // A zeroed, pointer-aligned FILE_RENAME_INFO with a variable-length UTF-16 name.
    // RootDirectory is null (absolute target) and ReplaceIfExists is false.
    let mut buffer = vec![0usize; length.div_ceil(size_of::<usize>())];
    unsafe {
        let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        (*info).FileNameLength = name_bytes as u32;
        std::ptr::copy_nonoverlapping(
            name.as_ptr(),
            std::ptr::addr_of_mut!((*info).FileName).cast(),
            name.len(),
        );
        if SetFileInformationByHandle(
            directory.as_raw_handle().cast(),
            FileRenameInfo,
            info.cast(),
            length as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub(super) fn publish(
    result: Value,
    source: &Path,
    destination: &Path,
) -> Result<Value, String> {
    let require_preview = result["previewUnavailable"] != true;
    publish_files(result, source, destination, require_preview)
}

pub(super) fn publish_files(
    mut result: Value,
    source: &Path,
    destination: &Path,
    require_preview: bool,
) -> Result<Value, String> {
    let invalid = "Rhino 原生导出回执缺少已验证的 3DM 或对应预览";
    if result["readback"]["verified"] != true {
        return Err(invalid.into());
    }
    let files = result["files"]
        .as_array_mut()
        .filter(|a| !a.is_empty())
        .ok_or(invalid)?;
    let _source_dirs = paths::lock_directories(source, false)?;
    let _destination_dirs = paths::lock_revision_parent(destination, true)?;
    let fail = |e: io::Error| format!("Rhino 成果转存失败，原工作区的导出文件已保留：{e}");
    let staging = tempfile::Builder::new()
        .prefix(".rhino-pending-")
        .tempdir_in(destination)
        .map_err(fail)?;
    let directory = pin_staging(staging.path()).map_err(fail)?;
    for file in files.iter() {
        let id = file["id"].as_str().ok_or(invalid)?;
        // The native publisher uses Guid.ToString("N") for the archive and its matching PNG.
        if file["format"] != "3dm" || id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(invalid.into());
        }
        let size = file["size"].as_u64().ok_or(invalid)?;
        for (key, ext, length) in [("path", "3dm", Some(size)), ("previewPath", "png", None)] {
            if key == "previewPath" && !require_preview && file.get(key).is_none() { continue; }
            let name = format!("{id}.{ext}");
            let expected = source.join(&name);
            let path = Path::new(file[key].as_str().ok_or(invalid)?);
            if path != expected {
                return Err(invalid.into());
            }
            copy_verified(&expected, &staging.path().join(name), length).map_err(fail)?;
        }
    }
    let stem = files[0]["id"].as_str().ok_or(invalid)?;
    let mut bundle = destination.join(stem);
    loop {
        match publish_directory(&directory, &bundle) {
            Ok(()) => break,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                bundle = destination.join(format!("{stem}-{:016x}", rand::random::<u64>()));
            }
            Err(e) => return Err(fail(e)),
        }
    }
    let _ = staging.keep();
    for file in files {
        for key in ["path", "previewPath"] {
            let Some(name) = file[key].as_str() else { continue };
            let old = PathBuf::from(name);
            file[key] = Value::from(
                bundle
                    .join(old.file_name().expect("validated native filename"))
                    .to_string_lossy()
                    .into_owned(),
            );
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    const ID: &str = "aec06b0441c54789a56cd806bbd3301a";

    fn receipt(folder: &Path) -> Value {
        json!({"readback":{"verified":true,"objects":[{"name":"fixture","transparency":0.7}]},"files":[{
            "id":ID,"format":"3dm","name":"模型.3dm","size":5,
            "path":folder.join(format!("{ID}.3dm")),"previewPath":folder.join(format!("{ID}.png"))
        }]})
    }
    #[test]
    fn publishes_verified_pair_and_preserves_native_and_existing_deliveries() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("default/chat-a/rhino/work");
        let dest = temp.path().join("custom/chat-a/rhino/work");
        fs::create_dir_all(&source).unwrap();
        let original = receipt(&source);
        fs::write(source.join(format!("{ID}.3dm")), b"model").unwrap();
        fs::write(source.join(format!("{ID}.png")), b"preview").unwrap();
        fs::write(source.join("working.3dm"), b"draft").unwrap();
        let first = publish(original.clone(), &source, &dest).unwrap();
        let second = publish(original.clone(), &source, &dest).unwrap();
        assert_ne!(first["files"][0]["path"], second["files"][0]["path"]);
        for r in [first, second] {
            assert_eq!(r["readback"], original["readback"]);
            let model = Path::new(r["files"][0]["path"].as_str().unwrap());
            let png = Path::new(r["files"][0]["previewPath"].as_str().unwrap());
            assert!(model.starts_with(&dest) && model.parent() == png.parent());
            assert_eq!(fs::read(model).unwrap(), b"model");
            assert_eq!(fs::read(png).unwrap(), b"preview");
        }
        assert_eq!(fs::read(source.join("working.3dm")).unwrap(), b"draft");
        assert_eq!(fs::read_dir(dest).unwrap().count(), 2);
    }

    #[test]
    fn concurrent_exports_do_not_overwrite_a_collision_or_each_other() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("native");
        let dest = temp.path().join("已选目录");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&dest).unwrap();
        fs::write(dest.join(ID), b"pre-existing").unwrap();
        fs::write(source.join(format!("{ID}.3dm")), b"model").unwrap();
        fs::write(source.join(format!("{ID}.png")), b"preview").unwrap();
        let run = || publish(receipt(&source), &source, &dest).unwrap();
        let (first, second) = std::thread::scope(|scope| {
            let worker = scope.spawn(run);
            (run(), worker.join().unwrap())
        });
        assert_ne!(first["files"][0]["path"], second["files"][0]["path"]);
        assert_eq!(fs::read(dest.join(ID)).unwrap(), b"pre-existing");
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 3);
    }

    #[test]
    fn rejects_missing_foreign_linked_or_unverified_files_without_partial_publication() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("old");
        let dest = temp.path().join("new");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&dest).unwrap();
        let original = receipt(&source);
        fs::write(source.join(format!("{ID}.3dm")), b"model").unwrap();
        let rejected = |r| {
            assert!(publish(r, &source, &dest).is_err());
            assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
        };
        rejected(original.clone()); // Missing PNG after the model was staged.
        let outside = temp.path().join("outside.png");
        fs::write(&outside, b"private").unwrap();
        let mut foreign = original.clone();
        foreign["files"][0]["previewPath"] = json!(outside);
        rejected(foreign);
        fs::hard_link(&outside, source.join(format!("{ID}.png"))).unwrap();
        rejected(original.clone());
        let mut bad_size = original.clone();
        bad_size["files"][0]["size"] = json!(12);
        rejected(bad_size);
        let mut unverified = original;
        unverified["readback"]["verified"] = json!(false);
        rejected(unverified);
        assert_eq!(fs::read(outside).unwrap(), b"private");
    }
}
