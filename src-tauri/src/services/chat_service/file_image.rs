use super::{confirm_version, open_attachment, AttachmentFileVersion};
use screenshots::image::{self, ImageFormat};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{BufReader, Cursor, Read};
use std::path::Path;

const MAX_BYTES: u64 = 50 * 1024 * 1024;
const MAX_PIXELS: u64 = 64_000_000;
const MAX_DIMENSION: u32 = 65_535;
const CHANGED: &str = "图片附件已更改，请重新添加";

fn allowed_dimensions(width: u32, height: u32) -> bool {
    let pixels = u64::from(width) * u64::from(height);
    (1..=MAX_PIXELS).contains(&pixels) && width.max(height) <= MAX_DIMENSION
}

// Inspect the encoded source before any full-size raster is allocated. SVG and
// formats without an image header reader use their own decoder checks.
pub(crate) fn image_source_version(path: &Path) -> Result<AttachmentFileVersion, String> {
    let (file, version) = open_attachment(path, None)?;
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_BYTES {
        return Err("单张图片不能超过 50 MiB。".into());
    }
    let reader = image::io::Reader::new(BufReader::new(&file))
        .with_guessed_format().map_err(|e| e.to_string())?;
    if let Ok((width, height)) = reader.into_dimensions() {
        if !allowed_dimensions(width, height) {
            return Err(format!("图片尺寸为 {width}×{height}，单张最多 6400 万像素，长边最多 65535 像素。"));
        }
    }
    confirm_version(path, &file, &version)?;
    Ok(version)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileImage {
    file_version: AttachmentFileVersion,
    attachment_id: String,
    mime_type: String,
}

// Inspect only a local, extensionless file explicitly selected as a chat attachment.
// A magic number alone is insufficient. Bound both the encoded and decoded sizes.
fn read_candidate(path: &Path, version: &AttachmentFileVersion) -> Option<(Vec<u8>, &'static str)> {
    let name = path.file_name()?.to_str()?;
    if !path.is_absolute() || name.contains(['.', ':']) || path.is_symlink() {
        return None;
    }
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = path.components().next() {
        use std::path::Prefix;
        if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
            return None;
        }
    }
    let (mut file, _) = open_attachment(path, Some(version)).ok()?;
    let length = file.metadata().ok()?.len();
    if !(16..=MAX_BYTES).contains(&length) {
        return None;
    }
    let mut header = [0; 16];
    file.read_exact(&mut header).ok()?;
    let format = image::guess_format(&header).ok()?;
    let mime = match format {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Gif => "image/gif",
        ImageFormat::Bmp => "image/bmp",
        _ => return None,
    };
    let mut bytes = Vec::with_capacity(length as usize);
    bytes.extend_from_slice(&header);
    (&mut file).take(length - 16).read_to_end(&mut bytes).ok()?;
    confirm_version(path, &file, version).ok()?;
    if bytes.len() != length as usize {
        return None;
    }
    let (width, height) = image::io::Reader::with_format(Cursor::new(&bytes), format)
        .into_dimensions()
        .ok()?;
    if !allowed_dimensions(width, height) {
        return None;
    }
    Some((bytes, mime))
}

fn identity(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

pub(crate) fn detect_file_image(path: &Path, version: &AttachmentFileVersion) -> Option<FileImage> {
    let (bytes, mime) = read_candidate(path, version)?;
    image::load_from_memory(&bytes).ok()?;
    Some(FileImage {
        file_version: version.clone(),
        attachment_id: identity(&bytes),
        mime_type: mime.to_string(),
    })
}

impl FileImage {
    pub(crate) fn verified_bytes(&self, path: &Path) -> Result<Vec<u8>, String> {
        let (bytes, mime) = read_candidate(path, &self.file_version).ok_or(CHANGED)?;
        if mime != self.mime_type || identity(&bytes) != self.attachment_id {
            return Err(CHANGED.into());
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::chat_service::file_attachment_version;

    #[test]
    fn source_limits_apply_only_to_new_images() {
        assert!(allowed_dimensions(8_000, 8_000));
        assert!(allowed_dimensions(65_535, 1));
        assert!(!allowed_dimensions(8_001, 8_000));
        assert!(!allowed_dimensions(65_536, 1));
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sample.png");
        image::DynamicImage::new_rgb8(2, 2).save(&path).unwrap();
        assert!(image_source_version(&path).is_ok());
        std::fs::File::options().write(true).open(&path).unwrap().set_len(MAX_BYTES + 1).unwrap();
        assert!(image_source_version(&path).is_err());
        assert!(file_attachment_version(&path).is_ok());
    }

    #[test]
    fn extensionless_jpeg_requires_a_decodable_file_and_exact_content() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("1796401719965");
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(8, 4)
            .write_to(&mut bytes, ImageFormat::Jpeg)
            .unwrap();
        let bytes = bytes.into_inner();
        std::fs::write(&path, &bytes).unwrap();
        let version = file_attachment_version(&path).unwrap();
        let mut image = detect_file_image(&path, &version).unwrap();
        assert_eq!(image.mime_type, "image/jpeg");
        assert_eq!(image.verified_bytes(&path).unwrap(), bytes);
        image.attachment_id = "sha256:wrong".into();
        assert!(image.verified_bytes(&path).is_err());
        image.attachment_id = identity(&bytes);
        std::fs::write(&path, &bytes[..20]).unwrap();
        assert!(image.verified_bytes(&path).is_err());
        assert!(detect_file_image(&path, &file_attachment_version(&path).unwrap()).is_none());
    }

    #[test]
    fn extensionless_non_images_and_files_with_extensions_are_ignored() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("document");
        std::fs::write(&path, b"Some plain text in a file without any extension").unwrap();
        assert!(detect_file_image(&path, &file_attachment_version(&path).unwrap()).is_none());
        let png = temp.path().join("document.bin");
        image::DynamicImage::new_rgb8(2, 2)
            .save_with_format(&png, ImageFormat::Png)
            .unwrap();
        assert!(detect_file_image(&png, &file_attachment_version(&png).unwrap()).is_none());
    }
}
