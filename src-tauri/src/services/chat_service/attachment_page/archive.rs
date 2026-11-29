use super::{contains_binary_controls, ExtractedAttachment};
use flate2::read::MultiGzDecoder;
use std::io::{Read, Seek};
use std::path::Path;
use zip::ZipArchive;

const MAX_ENTRIES: usize = 4_096;
const MAX_SCAN_BYTES: u64 = 128 * 1024 * 1024;
const MAX_MEMBER_BYTES: u64 = 2 * 1024 * 1024;
const MAX_NAME_LEN: usize = 1_024;
const INVALID: &str = "无法读取压缩包，文件可能损坏或超过扫描限制。";

pub(super) enum ArchiveKind {
    Zip,
    Tar,
    TarGzip,
}

impl ArchiveKind {
    pub(super) fn from_file(path: &Path, extension: &str) -> Option<Self> {
        match extension {
            "zip" => Some(Self::Zip),
            "tar" => Some(Self::Tar),
            "tgz" => Some(Self::TarGzip),
            "gz" if path
                .file_name()?
                .to_str()?
                .to_ascii_lowercase()
                .ends_with(".tar.gz") =>
            {
                Some(Self::TarGzip)
            }
            _ => None,
        }
    }
}

pub(super) fn read(
    file: impl Read + Seek,
    kind: ArchiveKind,
    selected: Option<&str>,
) -> Result<ExtractedAttachment, String> {
    if selected.is_some_and(|name| !valid_name(name)) {
        return Err("请使用目录中的完整包内名称。".into());
    }
    let mut entries = ArchiveContents {
        selected,
        member: None,
        listing: String::new(),
    };
    let truncated = match kind {
        ArchiveKind::Zip => read_zip(file, &mut entries)?,
        ArchiveKind::Tar => read_tar(file, &mut entries)?,
        ArchiveKind::TarGzip => read_tar(MultiGzDecoder::new(file), &mut entries)?,
    };
    let text = if selected.is_some() {
        entries.member.ok_or(if truncated {
            "在扫描范围内没有找到这个包内文件。"
        } else {
            "压缩包里没有这个普通文件。"
        })?
    } else {
        entries.listing
    };
    let warnings = if truncated {
        vec!["压缩包目录达到扫描上限。".into()]
    } else {
        vec![]
    };
    Ok(ExtractedAttachment {
        has_searchable_text: !text.is_empty(),
        text,
        sections: vec![],
        warnings,
    })
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_LEN
        && !name.chars().any(char::is_control)
        && !name.starts_with(['/', '\\'])
        && !name.contains(':')
        && !name.split(['/', '\\']).any(|part| part == "..")
}

struct ArchiveContents<'a> {
    selected: Option<&'a str>,
    member: Option<String>,
    listing: String,
}

impl ArchiveContents<'_> {
    fn visit(&mut self, name: &str, size: u64, entry: impl Read) -> Result<bool, String> {
        if !valid_name(name) {
            return Ok(false);
        }
        let Some(selected) = self.selected else {
            use std::fmt::Write;
            let _ = writeln!(self.listing, "{name}\t{size} B");
            return Ok(false);
        };
        if selected != name {
            return Ok(false);
        }
        if size > MAX_MEMBER_BYTES {
            return Err("包内文件超过文本读取上限。".into());
        }
        let mut bytes = Vec::new();
        entry
            .take(MAX_MEMBER_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| INVALID)?;
        if bytes.len() as u64 != size {
            return Err(INVALID.into());
        }
        if contains_binary_controls(&bytes) {
            return Err("包内文件无法按 UTF-8 文本读取。".into());
        }
        let text = String::from_utf8(bytes).map_err(|_| "包内文件无法按 UTF-8 文本读取。")?;
        self.member = Some(
            text.strip_prefix('\u{feff}')
                .map(str::to_owned)
                .unwrap_or(text),
        );
        Ok(true)
    }
}

fn read_zip(file: impl Read + Seek, contents: &mut ArchiveContents<'_>) -> Result<bool, String> {
    let mut archive = ZipArchive::new(file).map_err(|_| INVALID)?;
    for index in 0..archive.len().min(MAX_ENTRIES) {
        let mut entry = archive.by_index_raw(index).map_err(|_| INVALID)?;
        if !entry.is_file() || entry.is_symlink() || entry.enclosed_name().is_none() {
            continue;
        }
        let name = entry.name().to_owned();
        let size = entry.size();
        if contents.selected == Some(name.as_str()) && valid_name(&name) {
            drop(entry);
            entry = archive.by_index(index).map_err(|_| INVALID)?;
        }
        if contents.visit(&name, size, entry)? {
            return Ok(false);
        }
    }
    Ok(archive.len() > MAX_ENTRIES)
}

fn read_tar(reader: impl Read, contents: &mut ArchiveContents<'_>) -> Result<bool, String> {
    let mut archive = tar::Archive::new(reader.take(MAX_SCAN_BYTES));
    for (index, entry) in archive.entries().map_err(|_| INVALID)?.enumerate() {
        if index >= MAX_ENTRIES {
            return Ok(true);
        }
        let entry = entry.map_err(|_| INVALID)?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let raw_name = entry.path_bytes();
        let Ok(name) = std::str::from_utf8(&raw_name) else {
            continue;
        };
        let name = name.to_owned();
        if contents.visit(&name, entry.size(), entry)? {
            return Ok(false);
        }
    }
    Ok(archive.into_inner().limit() == 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    #[test]
    fn lists_and_reads_a_tgz_without_installing_it() {
        let mut file = Cursor::new(Vec::new());
        let mut tar = tar::Builder::new(GzEncoder::new(&mut file, Compression::default()));
        let mut header = tar::Header::new_gnu();
        let source = b"{\"name\":\"example-plugin\"}\n";
        header.set_size(source.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, "package/package.json", &source[..])
            .unwrap();
        tar.into_inner().unwrap().finish().unwrap();
        file.rewind().unwrap();
        assert!(read(&mut file, ArchiveKind::TarGzip, None)
            .unwrap()
            .text
            .contains("package/package.json"));
        file.rewind().unwrap();
        assert_eq!(
            read(
                &mut file,
                ArchiveKind::TarGzip,
                Some("package/package.json")
            )
            .unwrap()
            .text
            .as_bytes(),
            source
        );
        assert!(read(&mut file, ArchiveKind::TarGzip, Some("../outside")).is_err());
    }

    #[test]
    fn reads_a_compressed_zip_member_as_text() {
        let mut file = Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(&mut file);
        zip.start_file(
            "src/main.ts",
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(b"export const answer = 42;").unwrap();
        zip.finish().unwrap();
        file.rewind().unwrap();
        assert!(read(&mut file, ArchiveKind::Zip, None)
            .unwrap()
            .text
            .contains("src/main.ts"));
        file.rewind().unwrap();
        assert_eq!(
            read(&mut file, ArchiveKind::Zip, Some("src/main.ts"))
                .unwrap()
                .text,
            "export const answer = 42;"
        );
    }
}
