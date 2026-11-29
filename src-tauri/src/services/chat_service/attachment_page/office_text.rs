use super::{AttachmentSection, ExtractedAttachment};
use quick_xml::{escape::resolve_xml_entity, events::Event, name::ResolveResult, NsReader};
use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use zip::{CompressionMethod, ZipArchive};

const MAX_PACKAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 8_192;
const MAX_PART_BYTES: u64 = 32 * 1024 * 1024;
const MAX_XML_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 24 * 1024 * 1024;
const MAX_XML_DEPTH: usize = 128;
const MAX_REL_ID_BYTES: usize = 256;
const MAX_PART_NAME_BYTES: usize = 1_024;

const INVALID_PACKAGE: &str = "无法读取 Office 附件压缩包";
const INVALID_XML: &str = "Office 附件的 XML 内容无效";
const INVALID_LINK: &str = "Office 附件的内部部件索引缺失或无效";
const XML_LIMIT: &str = "Office 附件的解压后 XML 超过读取上限";
const TEXT_LIMIT: &str = "Office 附件的提取文本超过 24 MiB，无法完整读取";

const WORD_SCOPE: &str = "DOCX 读取范围为正文段落和表格，表格按单元格顺序展开。页眉页脚、批注、脚注和尾注、文本框、公式、图片及嵌入或链接对象的内容未提取。";
const SLIDE_SCOPE: &str = "PPTX 按演示文稿顺序读取幻灯片中的形状文字和表格。演讲者备注、批注、母版、图表、SmartArt、公式、图片及嵌入或链接对象的内容未提取。";
const ALTERNATE_SCOPE: &str = "Office 附件中的兼容性替代内容未提取。";

pub(super) fn extract(file: File, extension: &str) -> Result<ExtractedAttachment, String> {
    let extension = extension.trim_start_matches('.');
    let is_word = extension.eq_ignore_ascii_case("docx");
    if !is_word && !extension.eq_ignore_ascii_case("pptx") {
        return Err("只支持 DOCX 和 PPTX Office 附件".into());
    }

    let mut package = Package::open(file)?;
    let mut output = ExtractedAttachment {
        text: String::new(),
        sections: Vec::new(),
        has_searchable_text: false,
        warnings: vec![if is_word { WORD_SCOPE } else { SLIDE_SCOPE }.into()],
    };
    let mut skipped_alternate = false;
    if is_word {
        let main = package.main_part("word/document.xml")?;
        let xml = package.part(&main)?;
        read_word(&xml, &mut output.text, &mut skipped_alternate)?;
        output.sections.push(AttachmentSection {
            label: "正文".into(),
            offset: 0,
        });
    } else {
        let main = package.main_part("ppt/presentation.xml")?;
        read_presentation(&mut package, &main, &mut output, &mut skipped_alternate)?;
    }
    if skipped_alternate {
        output.warnings.push(ALTERNATE_SCOPE.into());
    }
    output.has_searchable_text = !output.text.trim().is_empty();
    if !output.has_searchable_text {
        output.warnings.push("未提取到可读取的 Office 文本".into());
    }
    Ok(output)
}

struct Package {
    archive: ZipArchive<BufReader<File>>,
    compressed_remaining: u64,
    xml_remaining: u64,
}

impl Package {
    fn open(file: File) -> Result<Self, String> {
        let metadata = file.metadata().map_err(|_| INVALID_PACKAGE)?;
        if !metadata.is_file() || metadata.len() > MAX_PACKAGE_BYTES {
            return Err("Office 附件不是普通文件或超过 32 MiB".into());
        }
        let archive = ZipArchive::new(BufReader::new(file)).map_err(|_| INVALID_PACKAGE)?;
        if archive.len() > MAX_ENTRIES {
            return Err("Office 附件压缩包包含过多部件".into());
        }
        Ok(Self {
            archive,
            compressed_remaining: metadata.len(),
            xml_remaining: MAX_XML_BYTES,
        })
    }

    fn part(&mut self, name: &str) -> Result<Vec<u8>, String> {
        let index = self.archive.index_for_name(name).ok_or(INVALID_LINK)?;
        let raw = self
            .archive
            .by_index_raw(index)
            .map_err(|_| INVALID_PACKAGE)?;
        let size = raw.size();
        let compressed_size = raw.compressed_size();
        let limit = self.xml_remaining.min(MAX_PART_BYTES);
        if size > limit {
            return Err(XML_LIMIT.into());
        }
        if compressed_size > self.compressed_remaining {
            return Err(INVALID_PACKAGE.into());
        }
        if !raw.is_file()
            || raw.encrypted()
            || !matches!(
                raw.compression(),
                CompressionMethod::Stored | CompressionMethod::Deflated
            )
        {
            return Err("Office 附件中含有无法读取的压缩部件".into());
        }
        drop(raw);

        // Read through EOF for CRC validation, with a hard limit independent of the ZIP headers.
        let mut xml = Vec::with_capacity(size as usize);
        self.archive
            .by_index(index)
            .map_err(|_| INVALID_PACKAGE)?
            .take(limit + 1)
            .read_to_end(&mut xml)
            .map_err(|_| INVALID_PACKAGE)?;
        if xml.len() as u64 > limit {
            return Err(XML_LIMIT.into());
        }
        if xml.len() as u64 != size {
            return Err(INVALID_PACKAGE.into());
        }
        self.compressed_remaining -= compressed_size;
        self.xml_remaining -= size;
        Ok(xml)
    }

    fn main_part(&mut self, conventional_name: &str) -> Result<String, String> {
        const PACKAGE_RELS: &str = "_rels/.rels";
        if self.archive.index_for_name(PACKAGE_RELS).is_none() {
            return Ok(conventional_name.into());
        }
        let xml = self.part(PACKAGE_RELS)?;
        let mut relationships = read_relationships(&xml, "/officeDocument")?;
        if relationships.len() != 1 {
            return Err(INVALID_LINK.into());
        }
        let target = relationships.drain().next().ok_or(INVALID_LINK)?.1;
        resolve_part("", &target)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ns {
    Word,
    Presentation,
    Drawing,
    OfficeRel,
    PackageRel,
    Compatibility,
    Math,
    Unbound,
    Other,
}

impl Ns {
    fn resolve(namespace: ResolveResult<'_>) -> Result<Self, String> {
        use Ns::*;
        let ResolveResult::Bound(uri) = namespace else {
            return match namespace {
                ResolveResult::Unbound => Ok(Unbound),
                _ => Err(INVALID_XML.into()),
            };
        };
        Ok(match uri.as_ref() {
            b"http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            | b"http://purl.oclc.org/ooxml/wordprocessingml/main" => Word,
            b"http://schemas.openxmlformats.org/presentationml/2006/main"
            | b"http://purl.oclc.org/ooxml/presentationml/main" => Presentation,
            b"http://schemas.openxmlformats.org/drawingml/2006/main"
            | b"http://purl.oclc.org/ooxml/drawingml/main" => Drawing,
            b"http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            | b"http://purl.oclc.org/ooxml/officeDocument/relationships" => OfficeRel,
            b"http://schemas.openxmlformats.org/package/2006/relationships" => PackageRel,
            b"http://schemas.openxmlformats.org/markup-compatibility/2006" => Compatibility,
            b"http://schemas.openxmlformats.org/officeDocument/2006/math"
            | b"http://purl.oclc.org/ooxml/officeDocument/math" => Math,
            _ => Other,
        })
    }
}

type XmlReader<'a> = NsReader<&'a [u8]>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tag {
    WordRoot,
    WordBody,
    WordParagraph,
    WordRun,
    WordText,
    WordTab,
    WordBreak,
    WordHardHyphen,
    WordSoftHyphen,
    SkippedWordContent,
    PresentationRoot,
    SlideList,
    SlideId,
    SlideRoot,
    CommonSlide,
    ShapeTree,
    Shape,
    ShapeTextBody,
    DrawingParagraph,
    DrawingRun,
    DrawingText,
    DrawingBreak,
    Table,
    TableRow,
    TableCell,
    TableTextBody,
    Relationships,
    Relationship,
    Alternate,
    Other,
}

impl Tag {
    fn from_name(namespace: Ns, name: &[u8]) -> Self {
        use Tag::*;
        match (namespace, name) {
            (Ns::Word, b"document") => WordRoot,
            (Ns::Word, b"body") => WordBody,
            (Ns::Word, b"p") => WordParagraph,
            (Ns::Word, b"r") => WordRun,
            (Ns::Word, b"t") => WordText,
            (Ns::Word, b"tab" | b"ptab") => WordTab,
            (Ns::Word, b"br" | b"cr") => WordBreak,
            (Ns::Word, b"noBreakHyphen") => WordHardHyphen,
            (Ns::Word, b"softHyphen") => WordSoftHyphen,
            (Ns::Math, _)
            | (
                Ns::Word,
                b"del" | b"moveFrom" | b"drawing" | b"pict" | b"object" | b"txbxContent",
            ) => SkippedWordContent,
            (Ns::Presentation, b"presentation") => PresentationRoot,
            (Ns::Presentation, b"sldIdLst") => SlideList,
            (Ns::Presentation, b"sldId") => SlideId,
            (Ns::Presentation, b"sld") => SlideRoot,
            (Ns::Presentation, b"cSld") => CommonSlide,
            (Ns::Presentation, b"spTree") => ShapeTree,
            (Ns::Presentation, b"sp") => Shape,
            (Ns::Presentation, b"txBody") => ShapeTextBody,
            (Ns::Drawing, b"p") => DrawingParagraph,
            (Ns::Drawing, b"r" | b"fld") => DrawingRun,
            (Ns::Drawing, b"t") => DrawingText,
            (Ns::Drawing, b"br") => DrawingBreak,
            (Ns::Drawing, b"tbl") => Table,
            (Ns::Drawing, b"tr") => TableRow,
            (Ns::Drawing, b"tc") => TableCell,
            (Ns::Drawing, b"txBody") => TableTextBody,
            (Ns::PackageRel, b"Relationships") => Relationships,
            (Ns::PackageRel, b"Relationship") => Relationship,
            (Ns::Compatibility, b"AlternateContent") => Alternate,
            _ => Other,
        }
    }
}

use Tag::*;

fn read_xml(
    xml: &[u8],
    root: Tag,
    mut visit: impl for<'xml> FnMut(&XmlReader<'xml>, &[Tag], Event<'xml>) -> Result<(), String>,
) -> Result<(), String> {
    let xml = decode_xml(xml)?;
    let mut reader = NsReader::from_str(&xml);
    reader.config_mut().expand_empty_elements = true;
    let mut path = Vec::new();
    let mut seen_root = false;
    loop {
        let event = reader.read_event().map_err(|_| INVALID_XML)?;
        match &event {
            Event::Start(element) => {
                if path.len() == MAX_XML_DEPTH {
                    return Err("Office 附件的 XML 嵌套过深".into());
                }
                let (namespace, name) = reader.resolve_element(element.name());
                let tag = Tag::from_name(Ns::resolve(namespace)?, name.as_ref());
                if path.is_empty() {
                    if seen_root || tag != root {
                        return Err(INVALID_XML.into());
                    }
                    seen_root = true;
                }
                path.push(tag);
            }
            Event::End(_) => {
                path.pop().ok_or(INVALID_XML)?;
                continue;
            }
            Event::DocType(_) => return Err(INVALID_XML.into()),
            Event::Eof if seen_root && path.is_empty() => return Ok(()),
            Event::Eof => return Err(INVALID_XML.into()),
            Event::Text(value) if path.is_empty() => {
                if !value
                    .iter()
                    .all(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))
                {
                    return Err(INVALID_XML.into());
                }
                continue;
            }
            Event::CData(_) | Event::GeneralRef(_) if path.is_empty() => {
                return Err(INVALID_XML.into());
            }
            Event::Text(_) | Event::CData(_) | Event::GeneralRef(_) => {}
            _ => continue,
        }
        visit(&reader, &path, event)?;
    }
}

fn decode_xml(xml: &[u8]) -> Result<Cow<'_, str>, String> {
    let (bytes, from_bytes) = match xml {
        [0xff, 0xfe, bytes @ ..] => (bytes, u16::from_le_bytes as fn([u8; 2]) -> u16),
        [0xfe, 0xff, bytes @ ..] => (bytes, u16::from_be_bytes as fn([u8; 2]) -> u16),
        _ => {
            return std::str::from_utf8(xml)
                .map(Cow::Borrowed)
                .map_err(|_| INVALID_XML.into())
        }
    };
    let units = bytes.chunks_exact(2);
    if !units.remainder().is_empty() {
        return Err(INVALID_XML.into());
    }
    char::decode_utf16(units.map(|pair| from_bytes([pair[0], pair[1]])))
        .collect::<Result<String, _>>()
        .map(Cow::Owned)
        .map_err(|_| INVALID_XML.into())
}

fn attribute<'a>(
    reader: &XmlReader<'a>,
    element: &quick_xml::events::BytesStart<'a>,
    namespace: Ns,
    name: &[u8],
    max_bytes: usize,
) -> Result<Option<String>, String> {
    let mut value = None;
    for attribute in element.attributes() {
        let attribute = attribute.map_err(|_| INVALID_XML)?;
        let (resolved, local) = reader.resolve_attribute(attribute.key);
        if local.as_ref() == name && Ns::resolve(resolved)? == namespace {
            if value.is_some() || attribute.value.len() > max_bytes {
                return Err(INVALID_LINK.into());
            }
            let decoded = attribute
                .decode_and_unescape_value(reader.decoder())
                .map_err(|_| INVALID_XML)?;
            value = Some(decoded.into_owned());
        }
    }
    Ok(value)
}

fn read_relationships(xml: &[u8], kind: &str) -> Result<HashMap<String, String>, String> {
    let mut relationships = HashMap::new();
    read_xml(xml, Relationships, |reader, path, event| {
        let Event::Start(element) = event else {
            return Ok(());
        };
        if path != [Relationships, Relationship] {
            return Ok(());
        }
        let relation_type =
            attribute(reader, &element, Ns::Unbound, b"Type", 256)?.ok_or(INVALID_LINK)?;
        let recognized_type = [
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
            "http://purl.oclc.org/ooxml/officeDocument/relationships",
        ]
        .iter()
        .any(|base| relation_type.strip_prefix(base) == Some(kind));
        if !recognized_type {
            return Ok(());
        }
        let mode = attribute(reader, &element, Ns::Unbound, b"TargetMode", 32)?;
        if !matches!(mode.as_deref(), None | Some("Internal")) {
            return Ok(());
        }
        let id = attribute(reader, &element, Ns::Unbound, b"Id", MAX_REL_ID_BYTES)?
            .ok_or(INVALID_LINK)?;
        let target = attribute(
            reader,
            &element,
            Ns::Unbound,
            b"Target",
            MAX_PART_NAME_BYTES,
        )?
        .ok_or(INVALID_LINK)?;
        if id.is_empty()
            || relationships.len() == MAX_ENTRIES
            || relationships.insert(id, target).is_some()
        {
            return Err(INVALID_LINK.into());
        }
        Ok(())
    })?;
    Ok(relationships)
}

fn resolve_part(source: &str, target: &str) -> Result<String, String> {
    // Targets are OPC part names. Resolve them only within the open archive.
    if target.contains(['\\', ':', '?', '#']) || target.chars().any(char::is_control) {
        return Err(INVALID_LINK.into());
    }
    let (directory, _) = source.rsplit_once('/').unwrap_or(("", source));
    let (directory, target) = target
        .strip_prefix('/')
        .map_or((directory, target), |rest| ("", rest));
    let mut parts: Vec<_> = directory
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    for part in target.split('/') {
        match part {
            "" => return Err(INVALID_LINK.into()),
            "." => {}
            ".." => {
                parts.pop().ok_or(INVALID_LINK)?;
            }
            name => parts.push(name),
        }
    }
    let name = parts.join("/");
    if name.is_empty() || name.len() > MAX_PART_NAME_BYTES {
        return Err(INVALID_LINK.into());
    }
    Ok(name)
}

fn read_presentation(
    package: &mut Package,
    main: &str,
    output: &mut ExtractedAttachment,
    skipped_alternate: &mut bool,
) -> Result<(), String> {
    let xml = package.part(main)?;
    let mut slide_ids = Vec::new();
    read_xml(&xml, PresentationRoot, |reader, path, event| {
        if let Event::Start(element) = event {
            if path == [PresentationRoot, SlideList, SlideId] {
                if slide_ids.len() == MAX_ENTRIES {
                    return Err("PPTX 附件包含过多幻灯片".into());
                }
                let id = attribute(reader, &element, Ns::OfficeRel, b"id", MAX_REL_ID_BYTES)?
                    .ok_or(INVALID_LINK)?;
                slide_ids.push(id);
            } else if path.last() == Some(&Alternate) {
                *skipped_alternate = true;
            }
        }
        Ok(())
    })?;
    drop(xml);
    if slide_ids.is_empty() {
        return Ok(());
    }

    let rels_name = match main.rsplit_once('/') {
        Some((directory, name)) => format!("{directory}/_rels/{name}.rels"),
        None => format!("_rels/{main}.rels"),
    };
    let relationships = read_relationships(&package.part(&rels_name)?, "/slide")?;
    let mut slide_text = String::new();
    for (index, id) in slide_ids.iter().enumerate() {
        let target = relationships.get(id).ok_or(INVALID_LINK)?;
        let part = resolve_part(main, target)?;
        let xml = package.part(&part)?;
        slide_text.clear();
        let remaining = MAX_TEXT_BYTES - output.text.len();
        read_slide(&xml, &mut slide_text, remaining, skipped_alternate)?;
        let has_text = !slide_text.is_empty();
        if has_text && !output.text.is_empty() {
            append(&mut output.text, "\n\n", MAX_TEXT_BYTES)?;
        }
        output.sections.push(AttachmentSection {
            label: format!("第 {} 张幻灯片", index + 1),
            offset: output.text.len() as u64,
        });
        if has_text {
            append(&mut output.text, &slide_text, MAX_TEXT_BYTES)?;
        }
    }
    Ok(())
}

fn read_word(xml: &[u8], text: &mut String, skipped_alternate: &mut bool) -> Result<(), String> {
    let mut seen_body = false;
    let mut paragraphs = Paragraphs::new(text, MAX_TEXT_BYTES);
    read_xml(xml, WordRoot, |_, path, event| {
        let Some(body) = path.strip_prefix(&[WordRoot, WordBody]) else {
            return Ok(());
        };
        seen_body = true;
        if body.last() == Some(&Alternate) {
            *skipped_alternate = true;
        }
        if body
            .iter()
            .any(|tag| matches!(tag, Alternate | SkippedWordContent))
        {
            return Ok(());
        }
        match (body, event) {
            ([.., WordParagraph], Event::Start(_)) => paragraphs.start(),
            ([ancestors @ .., WordRun, element], event) if ancestors.contains(&WordParagraph) => {
                match (element, event) {
                    (WordText, event) => paragraphs.write_xml_text(event),
                    (WordTab, Event::Start(_)) => paragraphs.write("\t"),
                    (WordBreak, Event::Start(_)) => paragraphs.write("\n"),
                    (WordHardHyphen, Event::Start(_)) => paragraphs.write("\u{2011}"),
                    (WordSoftHyphen, Event::Start(_)) => paragraphs.write("\u{00ad}"),
                    _ => Ok(()),
                }
            }
            _ => Ok(()),
        }
    })?;
    seen_body.then_some(()).ok_or_else(|| INVALID_XML.into())
}

fn read_slide(
    xml: &[u8],
    text: &mut String,
    limit: usize,
    skipped_alternate: &mut bool,
) -> Result<(), String> {
    let mut seen_tree = false;
    let mut paragraphs = Paragraphs::new(text, limit);
    read_xml(xml, SlideRoot, |_, path, event| {
        let Some(tree) = path.strip_prefix(&[SlideRoot, CommonSlide, ShapeTree]) else {
            return Ok(());
        };
        seen_tree = true;
        if tree.last() == Some(&Alternate) {
            *skipped_alternate = true;
        }
        if tree.contains(&Alternate) {
            return Ok(());
        }
        let (text_body, kind) = match tree {
            [body @ .., DrawingParagraph] => (body, DrawingParagraph),
            [body @ .., DrawingParagraph, DrawingBreak] => (body, DrawingBreak),
            [body @ .., DrawingParagraph, DrawingRun, DrawingText] => (body, DrawingText),
            _ => return Ok(()),
        };
        if !matches!(
            text_body,
            [.., Shape, ShapeTextBody] | [.., Table, TableRow, TableCell, TableTextBody]
        ) {
            return Ok(());
        }
        match (kind, event) {
            (DrawingParagraph, Event::Start(_)) => paragraphs.start(),
            (DrawingBreak, Event::Start(_)) => paragraphs.write("\n"),
            (DrawingText, event) => paragraphs.write_xml_text(event),
            _ => Ok(()),
        }
    })?;
    seen_tree.then_some(()).ok_or_else(|| INVALID_XML.into())
}

fn append(text: &mut String, value: &str, limit: usize) -> Result<(), String> {
    if value.len() > limit - text.len() {
        return Err(TEXT_LIMIT.into());
    }
    text.push_str(value);
    Ok(())
}

struct Paragraphs<'a> {
    text: &'a mut String,
    limit: usize,
    seen: bool,
}

impl<'a> Paragraphs<'a> {
    fn new(text: &'a mut String, limit: usize) -> Self {
        Self {
            text,
            limit,
            seen: false,
        }
    }

    fn start(&mut self) -> Result<(), String> {
        if self.seen {
            self.write("\n")?;
        }
        self.seen = true;
        Ok(())
    }

    fn write(&mut self, text: &str) -> Result<(), String> {
        append(self.text, text, self.limit)
    }

    fn write_xml_text(&mut self, event: Event<'_>) -> Result<(), String> {
        let text = match event {
            Event::Text(text) => text.xml10_content().map_err(|_| INVALID_XML)?,
            Event::CData(text) => text.xml10_content().map_err(|_| INVALID_XML)?,
            Event::GeneralRef(reference) => {
                if let Some(character) = reference.resolve_char_ref().map_err(|_| INVALID_XML)? {
                    return self.write(character.encode_utf8(&mut [0; 4]));
                }
                let name = reference.decode().map_err(|_| INVALID_XML)?;
                Cow::Borrowed(resolve_xml_entity(&name).ok_or(INVALID_XML)?)
            }
            _ => return Ok(()),
        };
        self.write(&text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use zip::{write::SimpleFileOptions, ZipWriter};

    const WORD_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    const PPT_NS: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
    const DRAWING_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
    const OFFICE_REL_NS: &str =
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const PACKAGE_REL_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(parts: &[(&str, &str)]) -> Self {
            Self::from_parts(parts.iter().map(|(name, xml)| (*name, xml.as_bytes())))
        }

        fn from_parts<'a>(parts: impl IntoIterator<Item = (&'a str, &'a [u8])>) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let (fixture, file) = loop {
                let path = std::env::temp_dir().join(format!(
                    "inspiration-office-text-{}-{}.zip",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                match OpenOptions::new().write(true).create_new(true).open(&path) {
                    Ok(file) => break (Self(path), file),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => panic!("could not create fixture: {error}"),
                }
            };
            let mut zip = ZipWriter::new(file);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, xml) in parts {
                zip.start_file(name, options).unwrap();
                zip.write_all(xml).unwrap();
            }
            zip.finish().unwrap();
            fixture
        }

        fn extract(&self, extension: &str) -> Result<ExtractedAttachment, String> {
            super::extract(File::open(&self.0).unwrap(), extension)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    fn document(body: &str) -> String {
        format!(
            r#"<w:document xmlns:w="{WORD_NS}" xmlns:r="{OFFICE_REL_NS}"
                         xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
                   <w:body>{body}</w:body>
               </w:document>"#
        )
    }

    fn presentation(slide_list: &str) -> String {
        format!(
            r#"<p:presentation xmlns:p="{PPT_NS}" xmlns:link="{OFFICE_REL_NS}">
                   <p:sldIdLst>{slide_list}</p:sldIdLst>
               </p:presentation>"#
        )
    }

    fn relationships(entries: &str) -> String {
        format!(r#"<Relationships xmlns="{PACKAGE_REL_NS}">{entries}</Relationships>"#)
    }

    fn slide(shapes: &str) -> String {
        format!(
            r#"<sld xmlns="{PPT_NS}" xmlns:a="{DRAWING_NS}">
                   <cSld><spTree>{shapes}</spTree></cSld>
               </sld>"#
        )
    }

    #[test]
    fn docx_keeps_body_and_table_order_and_reads_long_text() {
        let long = "长内容".repeat(4_000);
        let xml = document(&format!(
            r#"<w:p><w:r><w:t>前言 &amp; &#x1F9EA;</w:t><w:tab/></w:r>
                   <w:hyperlink r:id="external"><w:r><w:t>链接文字</w:t></w:r></w:hyperlink>
                   <w:r><w:instrText>FIELD_INSTRUCTION</w:instrText></w:r></w:p>
               <w:tbl><w:tr><w:tc><w:p><w:r><w:t>第一格</w:t></w:r></w:p></w:tc>
                   <w:tc><w:p><w:r><w:t>第二格</w:t><w:br/><w:t>换行</w:t></w:r></w:p></w:tc>
               </w:tr></w:tbl>
               <mc:AlternateContent><mc:Fallback><w:p><w:r><w:t>兼容性副本</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
               <w:p><w:del><w:r><w:t>删除记录</w:t></w:r></w:del><w:r><w:drawing>
                   <w:txbxContent><w:p><w:r><w:t>文本框</w:t></w:r></w:p></w:txbxContent>
               </w:drawing><w:t>{long}</w:t></w:r></w:p>
               <w:p><w:r><w:t><![CDATA[末段 <原文>]]></w:t></w:r></w:p>"#
        ));
        let fixture = Fixture::new(&[("word/document.xml", &xml), ("word/header1.xml", "ignored")]);
        let result = fixture.extract(".DOCX").unwrap();

        assert_eq!(
            result.text,
            format!("前言 & 🧪\t链接文字\n第一格\n第二格\n换行\n{long}\n末段 <原文>")
        );
        assert_eq!(result.sections.len(), 1);
        assert_eq!(result.sections[0].offset, 0);
        assert!(result
            .warnings
            .iter()
            .any(|warning| warning.contains("页眉")));
        assert!(result
            .warnings
            .iter()
            .any(|warning| warning == ALTERNATE_SCOPE));
    }

    #[test]
    fn pptx_uses_relationship_order_and_utf8_offsets_for_multiple_slides() {
        let main = presentation(
            r#"<p:sldId id="258" link:id="third"/>
            <p:sldId id="256" link:id="blank"/><p:sldId id="257" link:id="first"/>"#,
        );
        let root_rels = relationships(&format!(
            r#"<Relationship Id="deck" Type="{OFFICE_REL_NS}/officeDocument" Target="deck/main.xml"/>"#
        ));
        let slide_rels = relationships(&format!(
            r#"<Relationship Id="first" Type="{OFFICE_REL_NS}/slide" Target="slides/slide1.xml"/>
               <Relationship Id="third" Type="{OFFICE_REL_NS}/slide" Target="../slides/slide3.xml"/>
               <Relationship Id="blank" Type="{OFFICE_REL_NS}/slide" Target="/slides/empty.xml"/>"#
        ));
        let first = slide(r#"<sp><txBody><a:p><a:r><a:t>收尾</a:t></a:r></a:p></txBody></sp>"#);
        let third = slide(
            r#"<grpSp><sp><txBody>
                <a:p><a:r><a:t>三号 &lt;标题&gt;</a:t></a:r><a:br/><a:fld><a:t>3</a:t></a:fld></a:p>
                <a:p><a:r><a:t>第二段</a:t></a:r></a:p>
            </txBody></sp></grpSp>
            <graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody>
                <a:p><a:r><a:t>表格</a:t></a:r></a:p>
            </a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></graphicFrame>"#,
        );
        let blank = slide(r#"<pic/><sp><txBody><a:p/></txBody></sp>"#);
        let fixture = Fixture::new(&[
            ("_rels/.rels", &root_rels),
            ("deck/main.xml", &main),
            ("deck/_rels/main.xml.rels", &slide_rels),
            ("deck/slides/slide1.xml", &first),
            ("slides/slide3.xml", &third),
            ("slides/empty.xml", &blank),
            ("ppt/notesSlides/notesSlide3.xml", "ignored"),
        ]);
        let result = fixture.extract("pptx").unwrap();

        let first_slide_text = "三号 <标题>\n3\n第二段\n表格";
        assert_eq!(result.text, format!("{first_slide_text}\n\n收尾"));
        assert_eq!(result.sections.len(), 3);
        assert_eq!(result.sections[0].label, "第 1 张幻灯片");
        assert_eq!(result.sections[0].offset, 0);
        assert_eq!(result.sections[1].offset as usize, first_slide_text.len());
        assert_eq!(&result.text[result.sections[2].offset as usize..], "收尾");
        assert!(result
            .warnings
            .iter()
            .any(|warning| warning.contains("演讲者备注")));
    }

    #[test]
    fn pptx_rejects_missing_external_or_outside_package_slides() {
        let main = presentation(r#"<p:sldId id="256" link:id="rId1"/>"#);
        for attributes in [
            r#"Target="https://example.invalid/slide.xml" TargetMode="External""#,
            r#"Target="https://example.invalid/slide.xml""#,
            r#"Target="../../outside.xml""#,
            r#"Target="slides/missing.xml""#,
        ] {
            let rels = relationships(&format!(
                r#"<Relationship Id="rId1" Type="{OFFICE_REL_NS}/slide" {attributes}/>"#
            ));
            let fixture = Fixture::new(&[
                ("ppt/presentation.xml", &main),
                ("ppt/_rels/presentation.xml.rels", &rels),
            ]);
            assert!(matches!(fixture.extract("pptx"), Err(error) if error == INVALID_LINK));
        }
    }

    #[test]
    fn docx_rejects_dtds_and_incomplete_xml() {
        let dtd = format!(
            "<!DOCTYPE w:document [<!ENTITY sample SYSTEM 'file:///example'>]>{}",
            document("<w:p><w:r><w:t>&sample;</w:t></w:r></w:p>")
        );
        let incomplete = format!(r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p/>"#);
        for xml in [&dtd, &incomplete] {
            let fixture = Fixture::new(&[("word/document.xml", xml)]);
            assert!(matches!(fixture.extract("docx"), Err(error) if error == INVALID_XML));
        }
    }

    #[test]
    fn docx_accepts_bom_marked_utf16_and_strict_namespaces() {
        let xml = r#"<?xml version="1.0" encoding="UTF-16"?>
            <document xmlns="http://purl.oclc.org/ooxml/wordprocessingml/main">
                <body><p><r><t>原文 🧪</t></r></p></body>
            </document>"#;
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend(xml.encode_utf16().flat_map(u16::to_le_bytes));
        let fixture = Fixture::from_parts([("word/document.xml", bytes.as_slice())]);
        assert_eq!(fixture.extract("docx").unwrap().text, "原文 🧪");
    }

    #[test]
    fn docx_reports_text_and_decompression_limits() {
        let too_much_text = "文".repeat(MAX_TEXT_BYTES / 3 + 1);
        let xml = document(&format!("<w:p><w:r><w:t>{too_much_text}</w:t></w:r></w:p>"));
        let fixture = Fixture::new(&[("word/document.xml", &xml)]);
        assert!(matches!(fixture.extract("docx"), Err(error) if error == TEXT_LIMIT));

        let xml = document(&format!("<!--{}-->", "x".repeat(MAX_PART_BYTES as usize)));
        let fixture = Fixture::new(&[("word/document.xml", &xml)]);
        assert!(matches!(fixture.extract("docx"), Err(error) if error == XML_LIMIT));
    }
}
