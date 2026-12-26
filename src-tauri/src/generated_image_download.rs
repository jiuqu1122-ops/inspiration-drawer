use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Instant;
use url::Url;

// Keep user-facing diagnostics separate from exported fields. In particular,
// system errors and request URLs can contain local paths or signed queries.
#[derive(Debug)]
pub(crate) struct DeliveryFailure {
    pub message: String,
    stage: &'static str,
    reason: &'static str,
    status: Option<u16>,
}

impl DeliveryFailure {
    pub fn http(status: u16) -> Self {
        let partial = (200..300).contains(&status);
        Self {
            message: format!("下载失败，HTTP 状态码：{status}"),
            stage: "download",
            reason: if partial { "incomplete" } else { "http" },
            status: Some(status),
        }
    }

    pub fn invalid(message: String) -> Self {
        Self {
            message,
            stage: "validate",
            reason: "invalid_image",
            status: None,
        }
    }

    pub fn io(error: std::io::Error) -> Self {
        Self {
            reason: io_reason(&error).unwrap_or("filesystem"),
            message: error.to_string(),
            stage: "save",
            status: None,
        }
    }

    pub fn transfer(error: reqwest::Error) -> Self {
        use std::error::Error;
        let mut cause = error.source();
        let mut reason = if error.is_timeout() {
            "timeout"
        } else if error.is_connect() {
            "connection"
        } else if error.is_body() || error.is_decode() {
            "incomplete"
        } else {
            "transport"
        };
        let mut stage = "download";
        while let Some(err) = cause {
            if let Some(io) = err.downcast_ref::<std::io::Error>() {
                if let Some(local) = io_reason(io) {
                    stage = "save";
                    reason = local;
                    break;
                }
                if io.kind() == std::io::ErrorKind::TimedOut {
                    reason = "timeout";
                }
            }
            cause = err.source();
        }
        Self {
            message: format!("下载或写入图片失败：{}", error.without_url()),
            stage,
            reason,
            status: None,
        }
    }

    pub fn local(&self) -> bool {
        self.stage == "save"
    }

    fn details(&self, started: Instant, fallback: bool) -> serde_json::Value {
        let mut details = serde_json::json!({
            "stage": self.stage, "reason": self.reason,
            "durationMs": started.elapsed().as_millis() as u64, "fallback": fallback,
        });
        if let Some(code) = self.status {
            details["httpStatus"] = code.into();
        }
        details
    }

    pub fn record(&self, app: Option<&tauri::AppHandle>, started: Instant, fallback: bool) {
        if let Some(app) = app {
            crate::renderer_diagnostics::record(
                app,
                "main",
                "generated_image_delivery",
                self.details(started, fallback),
            );
        }
    }
}

fn io_reason(error: &std::io::Error) -> Option<&'static str> {
    match error.raw_os_error() {
        #[cfg(windows)]
        Some(206) => Some("path_too_long"),
        #[cfg(windows)]
        Some(32 | 33) => Some("file_locked"),
        #[cfg(windows)]
        Some(39 | 112) => Some("disk_full"),
        #[cfg(unix)]
        Some(28) => Some("disk_full"),
        _ if error.kind() == std::io::ErrorKind::PermissionDenied => Some("permission"),
        _ => None,
    }
}

// Keep the display path usable by Win32 consumers after stripping the verbatim
// prefix. Count UTF-16 code units, including the separator and terminating NUL.
const MAX_CACHE_NAME: usize = 48;

pub(crate) fn usable_cache_path(path: &Path) -> bool {
    !cfg!(windows) || crate::display_local_path(path).encode_utf16().count() < 260
}

pub(crate) fn is_image_cache(input: &str, name: Option<&str>, generated: bool) -> bool {
    if input.starts_with("data:") {
        return generated && input.starts_with("data:image/");
    }
    if delivery_urls(input).is_some() {
        return true;
    }
    if !generated || crate::is_wallet_ai_video_result_url(input)
        || crate::generated_oss_video_result_key(input).is_some() {
        return false;
    }
    let ext = name.and_then(crate::image_ext_from_name_or_url)
        .or_else(|| crate::image_ext_from_name_or_url(input));
    !matches!(ext.as_deref(), Some("mp4" | "webm" | "mov" | "m4v" | "avi" | "mkv"))
}

fn name_budget(dir: &Path) -> std::io::Result<usize> {
    #[cfg(windows)]
    {
        let used = crate::display_local_path(&dir.join("x"))
            .encode_utf16()
            .count();
        let available = 260usize.saturating_sub(used);
        // Six random characters and either ".part" or a four-letter extension.
        if available < 11 {
            return Err(std::io::Error::from_raw_os_error(206));
        }
        Ok(available.min(MAX_CACHE_NAME))
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        Ok(MAX_CACHE_NAME)
    }
}

// The staging file lives beside its final destination. It is already reserved
// with create_new, has no request ID, and is removed automatically on failure.
pub(crate) struct CacheFile {
    staging: tempfile::TempPath,
    budget: usize,
}

impl CacheFile {
    pub fn new(dir: &Path) -> std::io::Result<Self> {
        let budget = name_budget(dir)?;
        let staging = tempfile::Builder::new()
            .prefix("")
            .suffix(".part")
            .rand_bytes(6)
            .tempfile_in(dir)?
            .into_temp_path();
        Ok(Self { staging, budget })
    }

    pub fn path(&self) -> &Path {
        &self.staging
    }

    fn destination(&self, name: &str, ext: &str, nonce: u64) -> PathBuf {
        let stem = if name.starts_with("canvas_ai_") || name.starts_with("chat-image-") {
            "AI"
        } else {
            Path::new(name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("AI")
        };
        let space = self.budget - 1 - ext.len();
        let token = format!("{nonce:016x}");
        let token = &token[..space.min(token.len())];
        let mut remaining = space.saturating_sub(token.len() + 1);
        let label: String = stem
            .chars()
            .take_while(|c| {
                let Some(left) = remaining.checked_sub(c.len_utf16()) else {
                    return false;
                };
                remaining = left;
                true
            })
            .collect();
        let label = label.trim_end_matches([' ', '.']);
        let separator = if label.is_empty() { "" } else { "-" };
        self.path()
            .with_file_name(format!("{label}{separator}{token}.{ext}"))
    }

    pub fn publish(self, name: &str, ext: &str) -> std::io::Result<PathBuf> {
        self.publish_with_nonce(name, ext, rand::random())
    }

    fn publish_with_nonce(
        mut self,
        name: &str,
        ext: &str,
        mut nonce: u64,
    ) -> std::io::Result<PathBuf> {
        if ext.is_empty() || ext.len() > 4 || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "图片扩展名无效",
            ));
        }
        // A collision gets a new token of the same length. Retry Windows
        // sharing violations locally without fetching the image again.
        for attempt in 0..=5 {
            let destination = self.destination(name, ext, nonce);
            match self.staging.persist_noclobber(&destination) {
                Ok(()) => return Ok(destination),
                Err(failure) => {
                    let error = failure.error;
                    if attempt == 5 {
                        return Err(error);
                    }
                    if error.kind() == std::io::ErrorKind::AlreadyExists {
                        nonce = rand::random();
                    } else if cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)) {
                        std::thread::sleep(std::time::Duration::from_millis(20 << attempt));
                    } else {
                        return Err(error);
                    }
                    self.staging = failure.path;
                }
            }
        }
        unreachable!()
    }
}

/// Only build a second GET from the image key. Never copy a signed query,
/// userinfo or a storage hostname to the API fallback.
pub(crate) fn delivery_urls(input: &str) -> Option<(String, String)> {
    let url = Url::parse(input).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let stable = url.host_str() == Some("api.unmind.art") && url.port().is_none();
    let key = if stable {
        url.path().strip_prefix("/v1/ai/image-results/")?
    } else {
        url.path().strip_prefix("/generated-images/")?
    };
    if key.is_empty()
        || key.len() > 80
        || !key.as_bytes()[0].is_ascii_alphanumeric()
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return None;
    }
    let canonical = format!("https://api.unmind.art/v1/ai/image-results/{key}");
    let direct = format!("{canonical}?delivery=direct");
    if !stable {
        // A working object link may be the only available copy. Try the
        // original URL first, keeping any credentials on that origin alone.
        Some((input.to_owned(), direct))
    } else if url
        .query_pairs()
        .any(|(k, v)| k == "delivery" && v == "direct")
    {
        Some((direct, canonical))
    } else {
        Some((canonical, direct))
    }
}

/// Reject error documents and incomplete common image formats before the
/// temporary file becomes a durable asset. No full-resolution pixel allocation.
pub(crate) fn saved_image_mime(path: &Path) -> Result<String, DeliveryFailure> {
    fn inspect(path: &Path) -> std::io::Result<Option<&'static str>> {
        let mut file = File::open(path)?;
        let size = file.metadata()?.len();
        if size < 16 {
            return Ok(None);
        }
        let mut prefix = [0u8; 16];
        file.read_exact(&mut prefix)?;
        if prefix.starts_with(b"RIFF") && &prefix[8..12] == b"WEBP" {
            let declared = u32::from_le_bytes(prefix[4..8].try_into().unwrap()) as u64 + 8;
            return Ok((declared > 16 && size >= declared).then_some("image/webp"));
        }
        if matches!(&prefix[4..12], b"ftypavif" | b"ftypavis") {
            return Ok((size > 24).then_some("image/avif"));
        }
        if prefix.starts_with(b"\x89PNG\r\n\x1a\n") && &prefix[12..] == b"IHDR" {
            // PNG chunks are length prefixed. Seek past large payloads rather
            // than reading the whole file again, and allow data after IEND.
            let mut pos = 8;
            let mut header = [0u8; 8];
            let mut image_data = false;
            while pos + 12 <= size {
                file.seek(SeekFrom::Start(pos))?;
                file.read_exact(&mut header)?;
                let len = u32::from_be_bytes(header[..4].try_into().unwrap()) as u64;
                pos += len + 12;
                if &header[4..] == b"IDAT" && len > 0 {
                    image_data = true;
                }
                if &header[4..] == b"IEND" {
                    return Ok((image_data && len == 0).then_some("image/png"));
                }
            }
            return Ok(None);
        }
        if prefix.starts_with(b"\xff\xd8\xff") {
            let mut tail = vec![0; size.min(65536) as usize];
            file.seek(SeekFrom::End(-(tail.len() as i64)))?;
            file.read_exact(&mut tail)?;
            return Ok(tail
                .windows(2)
                .any(|tag| tag == b"\xff\xd9")
                .then_some("image/jpeg"));
        }
        if prefix.starts_with(b"GIF87a") || prefix.starts_with(b"GIF89a") {
            let mut end = [0u8; 1];
            file.seek(SeekFrom::End(-1))?;
            file.read_exact(&mut end)?;
            return Ok((end[0] == 0x3b).then_some("image/gif"));
        }
        Ok(None)
    }
    inspect(path)
        .map_err(DeliveryFailure::io)?
        .map(str::to_owned)
        .ok_or_else(|| DeliveryFailure::invalid("图片内容无效或下载不完整".to_string()))
}

#[cfg(test)]
mod tests {
    use super::{delivery_urls, CacheFile, DeliveryFailure, Instant};
    use std::fs;

    #[test]
    fn short_names_are_limited_to_image_results() {
        use super::is_image_cache;
        let ordinary = "https://images.example/landscape.jpg";
        assert!(!is_image_cache(ordinary, Some("photo"), false));
        assert!(is_image_cache(ordinary, Some("generated"), true));
        assert!(is_image_cache("data:image/png;base64,AQ==", None, true));
        assert!(!is_image_cache("data:image/png;base64,AQ==", None, false));
        assert!(!is_image_cache("https://images.example/movie.mp4", None, true));
        assert!(!is_image_cache("https://api.unmind.art/v1/ai/video-results/clip", None, true));
        assert!(is_image_cache("https://api.unmind.art/v1/ai/image-results/result", None, false));
    }

    #[test]
    fn publish_does_not_replace_colliding_names_or_split_unicode() {
        let root = tempfile::tempdir().unwrap();
        let label = format!("效果图{} 长标题.webp", "🏞".repeat(120));
        let cache = CacheFile::new(root.path()).unwrap();
        let existing = cache.destination(&label, "avif", 123);
        fs::write(&existing, b"previous").unwrap();
        fs::write(cache.path(), b"current").unwrap();
        let path = cache.publish_with_nonce(&label, "avif", 123).unwrap();
        assert_ne!(existing, path);
        assert_eq!(fs::read(existing).unwrap(), b"previous");
        assert_eq!(fs::read(&path).unwrap(), b"current");
        let file = path.file_name().unwrap().to_str().unwrap();
        assert!(file.starts_with("效果图🏞") && file.ends_with(".avif"));
        assert!(file.encode_utf16().count() <= super::MAX_CACHE_NAME);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn generated_ids_use_short_cache_names_and_abandoned_staging_is_removed() {
        let root = tempfile::tempdir().unwrap();
        let cache = CacheFile::new(root.path()).unwrap();
        for prefix in ["canvas_ai_default_", "chat-image-"] {
            let path = cache.destination(&format!("{prefix}{}.png", "a".repeat(106)), "webp", 62);
            let file = path.file_name().unwrap().to_str().unwrap();
            assert!(file.starts_with("AI-") && file.ends_with(".webp"));
            assert!(file.len() <= 24);
        }
        drop(cache);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn directory_budget_counts_utf16_and_redacts_impossible_paths() {
        let dir = std::path::PathBuf::from(r"\\?\UNC\server\share\private").join("🏞".repeat(120));
        let issue = DeliveryFailure::io(super::name_budget(&dir).unwrap_err());
        let details = issue.details(Instant::now(), false);
        assert_eq!(details["stage"], "save");
        assert_eq!(details["reason"], "path_too_long");
        assert!(!details.to_string().contains("private"));
    }

    #[test]
    fn diagnostics_never_include_raw_errors_or_disk_paths() {
        let problem = DeliveryFailure::io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "private/path?sign=private",
        ));
        let details = problem.details(Instant::now(), false);
        assert_eq!(details["stage"], "save");
        assert_eq!(details["reason"], "permission");
        assert!(!details.to_string().contains("private"));
        let http = DeliveryFailure::http(403).details(Instant::now(), true);
        assert_eq!(http["httpStatus"], 403);
        assert_eq!(http["fallback"], true);
        assert_eq!(DeliveryFailure::http(206).reason, "incomplete");
    }

    #[test]
    fn alternate_delivery_never_copies_temporary_credentials() {
        let stable = "https://api.unmind.art/v1/ai/image-results/xyz.png";
        let direct = format!("{stable}?delivery=direct");
        for input in [stable, &format!("{stable}?redirect=0")] {
            assert_eq!(
                delivery_urls(input),
                Some((stable.to_owned(), direct.clone()))
            );
        }
        let storage =
            "https://bucket.cos.ap-singapore.myqcloud.com/generated-images/xyz.png?sign=expired";
        assert_eq!(
            delivery_urls(storage),
            Some((storage.to_string(), direct.clone()))
        );
        assert_eq!(
            delivery_urls(&direct),
            Some((direct.clone(), stable.to_owned()))
        );
        for input in [
            "https://example.com/v1/ai/image-results/xyz.png",
            "https://api.unmind.art/v1/ai/video-results/xyz.mp4",
            "https://bucket.example/generated-images/a%2Fother",
            "http://api.unmind.art/v1/ai/image-results/xyz.png",
        ] {
            assert!(delivery_urls(input).is_none());
        }
    }
}
