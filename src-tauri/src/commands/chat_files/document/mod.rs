//! DOCX and PDF consume the same ordered text/figure plan. The wire format carries
//! IDs only; neither renderer can interpret a model-supplied path, URL or data URI.
use super::{resolve_presentation_images, strip_inline_markdown, ChatPresentation, GeneratedFormat, PresentationImage, MAX_SOURCE_BYTES};
use rusqlite::Connection;
use screenshots::image::{self, DynamicImage, ImageFormat};
use serde::Deserialize;
use std::{collections::{HashMap, HashSet}, io::Cursor, path::Path};

mod docx;
mod pdf;
#[cfg(test)]
mod tests;

const MAX_FIGURES: usize = 40;
const MAX_PARAGRAPHS: usize = 25_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatDocumentImage {
    pub image_attachment_id: String,
    pub after_heading: Option<String>,
    pub caption: Option<String>,
}

fn printable(ch: char) -> bool {
    matches!(ch, '\t' | '\r' | '\n') || (ch >= ' ' && ch != '\u{fffe}' && ch != '\u{ffff}')
}

pub(super) fn validate_inputs(content: &str, figures: &[ChatDocumentImage]) -> Result<(), String> {
    if content.len() > MAX_SOURCE_BYTES { return Err("文档正文不能超过 2 MB".into()); }
    if !content.chars().all(printable) { return Err("文档正文包含不支持的控制字符".into()); }
    if figures.len() > MAX_FIGURES { return Err(format!("文档最多支持 {MAX_FIGURES} 处插图")); }
    if !figures.is_empty() && content.trim().is_empty() { return Err("图文文档缺少正文 content".into()); }
    for (index, figure) in figures.iter().enumerate() {
        let id = &figure.image_attachment_id;
        if id.is_empty() || id.len() > 180 || matches!(id.as_str(), "." | "..") || id.contains(['/', '\\', ':'])
            || id.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(format!("documentImages[{index}].imageAttachmentId 必须是当前会话的真实图片 ID，不能是路径、URL 或占位符"));
        }
        for (field, value) in [("afterHeading", &figure.after_heading), ("caption", &figure.caption)] {
            if let Some(text) = value {
                if text.chars().count() > 512 || text.chars().any(|c| !printable(c) || c.is_control()) {
                    return Err(format!("documentImages[{index}].{field} 须为最多 512 字符的单行文本"));
                }
            }
        }
        if figure.after_heading.as_deref().is_some_and(|s| s.trim().is_empty()) {
            return Err(format!("documentImages[{index}].afterHeading 不能为空；文末插图请省略该字段"));
        }
    }
    Ok(())
}

pub(super) fn resolve_images(conn: &Connection, conversation: &str, figures: &[ChatDocumentImage]) -> Result<HashMap<String, PresentationImage>, String> {
    // The existing resolver's public interface takes slides. Project ONLY the
    // IDs onto that interface; never duplicate its database or filesystem policy.
    let slides: Vec<_> = figures.iter().map(|f| serde_json::json!({"title":"", "imageAttachmentId": f.image_attachment_id})).collect();
    let refs: ChatPresentation = serde_json::from_value(serde_json::json!({"title":"", "slides":slides})).map_err(|e| e.to_string())?;
    resolve_presentation_images(conn, conversation, &refs).map_err(|e| e.replace("PPT", "文档"))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Kind { Body, Heading(u8), Bullet, Code }

enum Block {
    Text(Kind, String),
    Figure { media: usize, caption: String },
}

struct Document<'a> {
    blocks: Vec<Block>,
    // Multiple placements of one ID share a package part / PDF image object.
    media: Vec<&'a PresentationImage>,
}

// ATX headings: trim optional closing hashes only when separated by whitespace.
fn heading(line: &str) -> Option<(u8, &str)> {
    let line = line.trim();
    let level = line.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&level) || !line[level..].starts_with([' ', '\t']) { return None; }
    let text = line[level..].trim();
    let unclosed = text.trim_end_matches('#');
    Some((level as u8, if unclosed.ends_with([' ', '\t']) { unclosed.trim_end() } else { text }))
}

fn fence(line: &str) -> Option<(u8, usize)> {
    let first = *line.as_bytes().first()?;
    if !matches!(first, b'`' | b'~') { return None; }
    let n = line.bytes().take_while(|&b| b == first).count();
    (n >= 3).then_some((first, n))
}

// An image tag is NOT an alternate way to bind or download an illustration.
// Match markup rather than guessing intent from prose; keep literal code examples.
fn has_image_markup(line: &str) -> bool {
    let b = line.as_bytes();
    let mut i = 0;
    let mut ticks = 0;
    while i < b.len() {
        match b[i] {
            b'\\' if ticks == 0 => i += 2,
            b'`' => {
                let n = b[i..].iter().take_while(|&&c| c == b'`').count();
                if ticks == 0 { ticks = n; } else if ticks == n { ticks = 0; }
                i += n;
            }
            b'!' if ticks == 0 && b.get(i+1) == Some(&b'[') => return true,
            b'<' if ticks == 0 && b.get(i+1..i+4).is_some_and(|s| s.eq_ignore_ascii_case(b"img"))
                && b.get(i+4).is_some_and(|c| c.is_ascii_whitespace() || matches!(c,b'>'|b'/')) => return true,
            _ => i += 1,
        }
    }
    false
}

fn paragraphs(content: &str) -> Result<Vec<(Kind, String)>, String> {
    let mut lines = content.lines().peekable();
    let mut open_fence = None;
    let mut output = Vec::new();
    while let Some(line) = lines.next() {
        let trimmed = line.trim();
        let marker = fence(trimmed);
        let indented = line.starts_with("    ") || line.starts_with('\t');
        let (kind, text) = if let Some((ch, len)) = open_fence {
            if !indented && marker.is_some_and(|(c,n)| c == ch && n >= len && trimmed.len() == n) {
                open_fence = None;
                continue;
            }
            (Kind::Code, line.to_owned())
        } else if indented { (Kind::Code, line.to_owned()) }
        else if marker.is_some() { open_fence = marker; continue; }
        else {
            if has_image_markup(line) { return Err("正文中的 Markdown/HTML 图片或占位符不能代替实际配图；请改用 documentImages 和当前会话的 imageAttachmentId".into()); }
            if let Some((n, title)) = heading(line) { (Kind::Heading(n), strip_inline_markdown(title)) }
            else if let Some(item) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")) {
                (Kind::Bullet, format!("• {}", strip_inline_markdown(item)))
            } else if !trimmed.is_empty() && lines.peek().is_some_and(|s| {
                let s = s.trim(); !s.is_empty() && (s.bytes().all(|b| b == b'=') || s.bytes().all(|b| b == b'-'))
            }) {
                let level = if lines.next().unwrap().trim().starts_with('=') { 1 } else { 2 };
                (Kind::Heading(level), strip_inline_markdown(trimmed))
            } else { (Kind::Body, strip_inline_markdown(line)) }
        };
        if output.len() == MAX_PARAGRAPHS { return Err("文档段落过多，请拆分文件".into()); }
        output.push((kind, text));
    }
    Ok(output)
}

impl<'a> Document<'a> {
    fn new(content: &str, figures: &[ChatDocumentImage], images: &'a HashMap<String, PresentationImage>) -> Result<Self, String> {
        validate_inputs(content, figures)?;
        let mut anchors: HashMap<String, Vec<&ChatDocumentImage>> = HashMap::new();
        let mut tail = Vec::new();
        for f in figures {
            if let Some(h) = &f.after_heading {
                let text = heading(h).map_or(h.trim(), |(_, s)| s);
                anchors.entry(strip_inline_markdown(text)).or_default().push(f);
            } else { tail.push(f); }
        }
        let mut doc = Self { blocks: Vec::new(), media: Vec::new() };
        let mut seen = HashSet::new();
        let mut media_indices = HashMap::new();
        let mut ordinal = 0;
        let mut place = |doc: &mut Self, f: &ChatDocumentImage| -> Result<(), String> {
            let (key, image) = images.get_key_value(&f.image_attachment_id).ok_or_else(|| format!("当前会话没有可嵌入的图片 ID：{}", f.image_attachment_id))?;
            let media = *media_indices.entry(key).or_insert_with(|| { doc.media.push(image); doc.media.len()-1 });
            ordinal += 1;
            let caption = f.caption.as_deref().map(str::trim).filter(|s| !s.is_empty())
                .map(str::to_owned).unwrap_or_else(|| format!("图 {ordinal}"));
            doc.blocks.push(Block::Figure { media, caption });
            Ok(())
        };
        for (kind, text) in paragraphs(content)? {
            let at = if matches!(kind, Kind::Heading(_)) { anchors.get_key_value(text.trim()) } else { None };
            doc.blocks.push(Block::Text(kind, text));
            if let Some((anchor, list)) = at {
                if !seen.insert(anchor) { return Err(format!("afterHeading 对应多个同名标题：{anchor}，请使用唯一标题")); }
                for f in list { place(&mut doc, f)?; }
            }
        }
        if let Some(h) = anchors.keys().find(|s| !seen.contains(s)) { return Err(format!("afterHeading 在源 Markdown 中找不到标题：{h}")); }
        for f in tail { place(&mut doc, f)?; }
        Ok(doc)
    }
}

// Only normalized, bounded PNG/JPEG bytes from the trusted resolver. Check even
// the writer boundary so a damaged map cannot produce an apparently valid file.
fn decode(image: &PresentationImage) -> Result<DynamicImage, String> {
    let format = match image.extension.as_str() { "png" => ImageFormat::Png, "jpg" => ImageFormat::Jpeg, _ => return Err("文档图片不是规范化的 PNG/JPEG".into()) };
    let dimensions = image::io::Reader::with_format(Cursor::new(&image.bytes), format).into_dimensions().map_err(|_| "文档图片头损坏")?;
    if dimensions != (image.width, image.height) || image.width == 0 || image.height == 0 || image.width.max(image.height) > 1920 {
        return Err("文档图片尺寸无效".into());
    }
    image::load_from_memory_with_format(&image.bytes, format).map_err(|_| "文档图片解码失败，未生成文件".into())
}

// Natural size at 96 dpi; contain (never crop/stretch) inside the printable area.
fn figure_size(image: &PresentationImage, available_width: f32) -> (f32,f32) {
    let scale = 0.75_f32.min(available_width / image.width as f32).min(288.0 / image.height as f32);
    (image.width as f32 * scale, image.height as f32 * scale)
}

pub(super) fn write(path: &Path, format: GeneratedFormat, title: &str, content: &str, figures: &[ChatDocumentImage], images: &HashMap<String, PresentationImage>) -> Result<usize, String> {
    let doc = Document::new(content, figures, images)?;
    match format {
        GeneratedFormat::Docx => docx::write(path, title, &doc),
        GeneratedFormat::Pdf => pdf::write(path, title, &doc),
        _ => unreachable!("document renderer requires DOCX/PDF"),
    }
}
