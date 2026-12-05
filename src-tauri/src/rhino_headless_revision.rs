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

/// Only an authenticated native context can supply this directory. The kernel
/// fixes the suffix, even when its Windows profile differs from the desktop.
pub(super) fn plugin_workspace(
    reported: Option<&Path>, desktop_roaming: &Path, conversation: &str, workspace: &str,
) -> Result<PathBuf, String> {
    let suffix = Path::new("com.inspirationdrawer.app/generated/chat")
        .join(conversation).join("rhino").join(workspace);
    let Some(reported) = reported else { return Ok(desktop_roaming.join(suffix)); };
    let directory = crate::commands::chat_files::preview::paths::absolute(reported)?;
    if !directory.ends_with(suffix) {
        return Err("Rhino 插件回报的工作目录与此对话或工作件不匹配。".into());
    }
    Ok(directory)
}

pub(super) fn legacy_export_workspace(
    export: &Value, inventory: &Value, roaming: &Path, conversation: &str, workspace: &str,
) -> Result<PathBuf, String> {
    let invalid = "Rhino 交付回执与当前工作件的对象清单不符。";
    let ids = |objects: &Value| -> Option<std::collections::BTreeSet<String>> {
        let objects = objects.as_array()?;
        let ids = objects.iter().map(|o| Some(o["id"].as_str()?.to_ascii_lowercase()))
            .collect::<Option<std::collections::BTreeSet<_>>>()?;
        (!ids.is_empty() && ids.len() == objects.len()).then_some(ids)
    };
    let expected = ids(inventory).ok_or(invalid)?;
    if export["readback"]["verified"] != true || ids(&export["readback"]["objects"]) != Some(expected) {
        return Err(invalid.into());
    }
    let file = &export["files"][0];
    let path = Path::new(file["path"].as_str().ok_or(invalid)?);
    let id = file["id"].as_str().ok_or(invalid)?;
    if file["format"] != "3dm" || id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || path.file_name().and_then(|s| s.to_str()) != Some(format!("{id}.3dm").as_str()) {
        return Err(invalid.into());
    }
    plugin_workspace(Some(path.parent().ok_or(invalid)?), roaming, conversation, workspace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn recovers_an_old_plugins_export_directory_only_for_the_bound_inventory_and_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let native = temp.path().join("plugin-profile/com.inspirationdrawer.app/generated/chat/chat-a/rhino/session");
        let id = "2028aff03e944abcacee059db00e7a0c";
        let objects = json!([{"id":"7fa646cc-f1a8-4cda-847d-55b67148ec22"}]);
        let mut exported = json!({"readback":{"verified":true,"objects":objects},"files":[{
            "id":id,"format":"3dm","path":native.join(format!("{id}.3dm"))
        }]});
        assert_eq!(legacy_export_workspace(&exported, &objects, temp.path(), "chat-a", "session").unwrap(), native);
        assert!(legacy_export_workspace(&exported, &objects, temp.path(), "chat-b", "session").is_err());
        assert!(legacy_export_workspace(&exported, &json!([{"id":"different"}]), temp.path(), "chat-a", "session").is_err());
        exported["readback"]["verified"] = json!(false);
        assert!(legacy_export_workspace(&exported, &objects, temp.path(), "chat-a", "session").is_err());
    }

    #[test]
    fn hashes_the_bound_file_and_pins_its_bytes_through_the_preview() {
        let temp = tempfile::tempdir().unwrap();
        let local = temp.path().join("beta-workspace");
        let plugin_folder = plugin_workspace(None, temp.path(), "chat-a", "session").unwrap();
        let plugin = Checkpoint::bound(&plugin_folder, true, 9);
        let standalone = Checkpoint::bound(&local, false, 9);
        let other_folder = plugin_workspace(None, temp.path(), "chat-b", "session").unwrap();
        let other = Checkpoint::bound(&other_folder, true, 9);
        let foreign_profile = temp.path().join("other-profile")
            .join("com.inspirationdrawer.app/generated/chat/chat-a/rhino/session");
        assert_eq!(plugin_workspace(Some(&foreign_profile), temp.path(), "chat-a", "session").unwrap(), foreign_profile);
        assert!(plugin_workspace(Some(&foreign_profile), temp.path(), "chat-b", "session").is_err());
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
        folder: &Path,
        plugin: bool,
        major: u8,
    ) -> Self {
        Self {
            path: folder.join("working.3dm"),
            host: if plugin { "plugin" } else { "standalone" },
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
