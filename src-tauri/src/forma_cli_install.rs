use flate2::read::GzDecoder;
use sha2::{Digest, Sha512};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

const VERSION: &str = "0.4.5";
const ARCHIVE_URL: &str = "https://registry.npmjs.org/forma-3d/-/forma-3d-0.4.5.tgz";
// SHA-512 of the published npm tarball, checked before unpacking or running it.
const ARCHIVE_SHA512: &str = "2b8a8ca53352f553bfb8f8c31758cb964fc3db6aeee2c156d6fd09a6de59c7774b67c4f12d7484b6eab03b3ece5a967aedf2860648c17575cd0ca0b6065ca323";
const MAX_DOWNLOAD: u64 = 4 * 1024 * 1024;
static INSTALL_LOCK: Mutex<()> = Mutex::new(());

fn installed_cli(root: &Path) -> Option<PathBuf> {
    let cli = root.join("bin/forma.mjs");
    (cli.is_file()
        && root.join("wasm/forma.wasm").is_file()
        && root.join("lib/index.mjs").is_file())
    .then_some(cli)
}

fn install_archive(parent: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    if hex::encode(Sha512::digest(bytes)) != ARCHIVE_SHA512 {
        return Err("Forma 引擎下载不完整或版本校验未通过，请重试。".into());
    }
    // Only the exact upstream archive is accepted. No npm install hooks are executed.
    let staging = tempfile::tempdir_in(parent).map_err(|error| error.to_string())?;
    tar::Archive::new(GzDecoder::new(bytes))
        .unpack(staging.path())
        .map_err(|error| format!("解压 Forma 引擎失败：{error}"))?;
    let package = staging.path().join("package");
    if installed_cli(&package).is_none() {
        return Err("Forma 压缩包缺少运行文件。".into());
    }
    let version_dir = parent.join(VERSION);
    if let Err(error) = fs::rename(package, &version_dir) {
        // Another app instance may already have published the same complete package.
        return installed_cli(&version_dir).ok_or_else(|| format!("保存 Forma 引擎失败：{error}"));
    }
    Ok(version_dir.join("bin/forma.mjs"))
}

pub(super) fn ensure_cli(app_local_dir: &Path) -> Result<PathBuf, String> {
    let parent = app_local_dir.join("tools/forma-3d");
    let _install = INSTALL_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(cli) = installed_cli(&parent.join(VERSION)) {
        return Ok(cli);
    }
    fs::create_dir_all(&parent).map_err(|error| format!("创建 Forma 引擎目录失败：{error}"))?;
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    client
        .get(ARCHIVE_URL)
        .send()
        .and_then(|response| response.error_for_status())
        .map_err(|error| format!("首次建模需要联网下载 Forma 引擎：{error}"))?
        .take(MAX_DOWNLOAD + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取 Forma 引擎下载失败：{error}"))?;
    if bytes.len() as u64 > MAX_DOWNLOAD {
        return Err("Forma 引擎下载大小异常。".into());
    }
    install_archive(&parent, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_download_does_not_publish_a_runnable_engine() {
        let dir = tempfile::tempdir().unwrap();
        assert!(install_archive(dir.path(), b"invalid archive").is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
