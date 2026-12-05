use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    future::Future,
    io,
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
use winapi::um::{
    winbase::FILE_FLAG_OPEN_REPARSE_POINT,
    winnt::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ},
};

const UNREADABLE: &str = "无法读取当前后台 Rhino 工作件的几何版本。请确认原工作件存在后重新取景。";
const CHANGED: &str = "后台 Rhino 工作件在取景期间已变化，请重新获取四视图。";

pub(super) struct Checkpoint {
    path: PathBuf,
    host: &'static str,
    major: u8,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn hashes_the_bound_file_and_pins_its_bytes_through_the_preview() {
        let temp = tempfile::tempdir().unwrap();
        let local = temp.path().join("beta-workspace");
        let plugin = Checkpoint::bound(&local, Some(temp.path()), "chat-a", "session", 9);
        let standalone = Checkpoint::bound(&local, None, "chat-a", "session", 9);
        let other = Checkpoint::bound(&local, Some(temp.path()), "chat-b", "session", 9);
        assert_eq!(
            plugin.path,
            temp.path()
                .join("com.inspirationdrawer.app/generated/chat/chat-a/rhino/session/working.3dm")
        );
        assert_eq!(standalone.path, local.join("working.3dm"));
        fs::create_dir_all(plugin.path.parent().unwrap()).unwrap();
        fs::create_dir_all(&local).unwrap();
        fs::write(&plugin.path, b"abc").unwrap();
        fs::write(&standalone.path, b"beta app checkpoint").unwrap();
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(async {
                let expected =
                    "plugin:9:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
                let receipt = plugin
                    .with_stable_revision(async {
                        assert!(fs::write(&plugin.path, b"changed").is_err());
                        assert!(fs::rename(&plugin.path, temp.path().join("moved")).is_err());
                        Ok(json!({"data":"pixels","headlessRevision":"untrusted"}))
                    })
                    .await
                    .unwrap();
                assert_eq!(
                    receipt,
                    json!({"data":"pixels","headlessRevision":expected})
                );
                assert_eq!(plugin.revision().await.unwrap(), expected);
                assert!(standalone
                    .revision()
                    .await
                    .unwrap()
                    .starts_with("standalone:9:"));
                assert!(other.revision().await.is_err());
                fs::write(&plugin.path, b"abd").unwrap();
                assert_ne!(plugin.revision().await.unwrap(), expected);
                assert_eq!(
                    plugin
                        .with_stable_revision(async { Err("renderer cancelled".into()) })
                        .await
                        .unwrap_err(),
                    "renderer cancelled"
                );
                fs::write(&plugin.path, b"").unwrap();
                assert!(plugin
                    .with_stable_revision(async { panic!("empty checkpoint must not be rendered") })
                    .await
                    .is_err());
            });
    }
}

impl Checkpoint {
    pub(super) fn bound(
        standalone_workspace: &Path,
        plugin_roaming: Option<&Path>,
        conversation: &str,
        workspace: &str,
        major: u8,
    ) -> Self {
        // Installed plug-ins (including older versions) use this fixed roaming root,
        // even for a beta desktop with a different application identifier.
        let (folder, host) = match plugin_roaming {
            Some(roaming) => (
                roaming
                    .join("com.inspirationdrawer.app/generated/chat")
                    .join(conversation)
                    .join("rhino")
                    .join(workspace),
                "plugin",
            ),
            None => (standalone_workspace.to_owned(), "standalone"),
        };
        Self {
            path: folder.join("working.3dm"),
            host,
            major,
        }
    }

    async fn read(&self) -> Result<(File, String), String> {
        let path = self.path.clone();
        let (host, major) = (self.host, self.major);
        tokio::task::spawn_blocking(move || {
            // Pin this file against both in-place writes and atomic replacement.
            let mut file = OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)
                .map_err(|_| UNREADABLE)?;
            let meta = file.metadata().map_err(|_| UNREADABLE)?;
            if !meta.is_file()
                || meta.len() == 0
                || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            {
                return Err(UNREADABLE.to_owned());
            }
            let mut digest = Sha256::new();
            io::copy(&mut file, &mut digest).map_err(|_| UNREADABLE)?;
            Ok((file, format!("{host}:{major}:{:x}", digest.finalize())))
        })
        .await
        .map_err(|_| UNREADABLE.to_owned())?
    }

    pub(super) async fn revision(&self) -> Result<String, String> {
        self.read().await.map(|(_, revision)| revision)
    }

    pub(super) async fn with_stable_revision(
        &self,
        operation: impl Future<Output = Result<Value, String>>,
    ) -> Result<Value, String> {
        let (_pin, before) = self.read().await?;
        let mut result = operation.await?;
        if self.revision().await? != before {
            return Err(CHANGED.into());
        }
        result
            .as_object_mut()
            .ok_or("后台 Rhino 工作件回执无效。")?
            .insert("headlessRevision".into(), Value::String(before));
        Ok(result)
    }
}
