use super::HarnessPermission;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs, io, path::Path};

fn describe(error: io::Error) -> String {
    if matches!(error.raw_os_error(), Some(32 | 33)) && cfg!(windows) {
        "会话权限文件正被占用，权限未更改。请稍后重试。".to_owned()
    } else {
        format!("无法访问会话权限文件，权限未更改。{error}")
    }
}

// Only the caller holding this conversation's write gate can supply a value.
// Never replace the shared legacy file: old sessions may still have it open.
pub(super) fn access(
    root: &Path,
    id: &str,
    value: Option<HarnessPermission>,
) -> Result<HarnessPermission, String> {
    let directory = root.join("chat-permissions");
    let path = directory.join(format!("{:x}.json", Sha256::digest(id.as_bytes())));
    if let Some(next) = value {
        fs::create_dir_all(&directory).map_err(describe)?;
        let mut tmp = tempfile::NamedTempFile::new_in(&directory).map_err(describe)?;
        serde_json::to_writer(tmp.as_file_mut(), &next).map_err(|e| e.to_string())?;
        tmp.as_file().sync_all().map_err(describe)?;
        tmp.persist(&path).map_err(|e| describe(e.error))?;
        return Ok(next);
    }
    match fs::read(path) {
        Ok(bytes) => {
            return serde_json::from_slice(&bytes)
                .map_err(|_| "会话权限记录损坏，请检查本地数据。".into())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(describe(error)),
    }
    match fs::read(root.join("chat-harness-permissions.json")) {
        Ok(bytes) => {
            let legacy: HashMap<String, HarnessPermission> = serde_json::from_slice(&bytes)
                .map_err(|_| "旧版会话权限记录损坏，请检查本地数据。")?;
            Ok(legacy.get(id).copied().unwrap_or_default())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(HarnessPermission::default()),
        Err(error) => Err(describe(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use HarnessPermission::*;

    #[test]
    fn session_records_override_legacy_and_never_fall_back_on_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(
            root.join("chat-harness-permissions.json"),
            r#"{"existing":"full"}"#,
        )
        .unwrap();
        assert!(access(root, "existing", None).unwrap() == Full);
        assert!(access(root, "new", None).unwrap() == Workspace);
        access(root, "existing", Some(ReadOnly)).unwrap();
        assert!(access(root, "existing", None).unwrap() == ReadOnly);
        let file = fs::read_dir(root.join("chat-permissions"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap();
        fs::write(file.path(), "bad").unwrap();
        assert!(access(root, "existing", None).is_err());
        assert!(access(root, "new", None).unwrap() == Workspace);
    }

    #[cfg(windows)]
    #[test]
    fn another_session_can_change_mode_while_windows_denies_file_replacement() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let path = root.join("chat-harness-permissions.json");
        fs::write(&path, r#"{"running":"read_only"}"#).unwrap();
        let _lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        let pending = root.join("chat-harness-permissions.pending");
        fs::write(&pending, "{}").unwrap();
        assert!(matches!(
            fs::rename(&pending, path).unwrap_err().raw_os_error(),
            Some(5 | 32)
        ));
        let _busy = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&pending)
            .unwrap();
        assert_eq!(
            fs::write(&pending, "{}").unwrap_err().raw_os_error(),
            Some(32)
        );
        assert!(access(root, "running", None).unwrap() == ReadOnly);
        access(root, "new", Some(Full)).unwrap();
        let file = fs::read_dir(root.join("chat-permissions"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap();
        let _lock2 = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(file.path())
            .unwrap();
        access(root, "other", Some(ReadOnly)).unwrap();
        assert!(access(root, "new", None).unwrap() == Full);
        assert!(access(root, "other", None).unwrap() == ReadOnly);
        assert!(access(root, "running", None).unwrap() == ReadOnly);
    }
}
