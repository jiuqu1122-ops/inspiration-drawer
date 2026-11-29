use super::{decode, figure_size, Block, Document, Kind};
use printpdf::{
    Mm, Op, ParsedFont, PdfDocument, PdfFontHandle, PdfPage, PdfSaveOptions, Point, Pt, RawImage,
    RawImageData, RawImageFormat, TextItem, XObjectTransform,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn pdf_font_candidates() -> Vec<(PathBuf, usize)> {
    let mut candidates = Vec::new();
    if let Some(windows_dir) = std::env::var_os("WINDIR") {
        let fonts = PathBuf::from(windows_dir).join("Fonts");
        candidates.extend([
            (fonts.join("msyh.ttc"), 0),
            (fonts.join("simhei.ttf"), 0),
            (fonts.join("simsun.ttc"), 0),
        ]);
    }
    candidates.extend([
        (PathBuf::from("/System/Library/Fonts/PingFang.ttc"), 0),
        (
            PathBuf::from("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
            0,
        ),
        (
            PathBuf::from("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
            0,
        ),
    ]);
    candidates
}

fn wrap_text(value: &str, max_width: usize) -> Vec<String> {
    if value.trim().is_empty() {
        return vec![String::new()];
    }
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut width = 0usize;
    for character in value.chars() {
        let char_width = if character.is_ascii() { 1 } else { 2 };
        if width + char_width > max_width && !current.is_empty() {
            lines.push(current.trim_end().to_string());
            current.clear();
            width = 0;
        }
        current.push(character);
        width += char_width;
    }
    if !current.is_empty() {
        lines.push(current.trim_end().to_string());
    }
    lines
}

struct Page {
    ops: Vec<Op>,
    top: f32, // next available position in PDF points, measured from the bottom
}

impl Page {
    fn new() -> Self {
        Self {
            ops: Vec::new(),
            top: Mm(277.0).into_pt().0,
        }
    }

    fn reserve(&mut self, height: f32, pdf: &mut PdfDocument) {
        if self.top - height < Mm(20.0).into_pt().0 && !self.ops.is_empty() {
            pdf.pages
                .push(std::mem::replace(self, Self::new()).finish());
        }
    }

    fn finish(self) -> PdfPage {
        PdfPage::new(Mm(210.0), Mm(297.0), self.ops)
    }
}

pub(super) fn write(path: &Path, title: &str, doc: &Document<'_>) -> Result<usize, String> {
    let mut font_warnings = Vec::new();
    let font = pdf_font_candidates()
        .into_iter()
        .find_map(|(path, index)| {
            ParsedFont::from_bytes(&fs::read(path).ok()?, index, &mut font_warnings)
        })
        .ok_or("未找到可用于生成 PDF 的系统字体")?;
    let mut pdf = PdfDocument::new(title);
    let font = PdfFontHandle::External(pdf.add_font(&font));
    let mut image_ids = Vec::with_capacity(doc.media.len());
    for image in &doc.media {
        let decoded = decode(image)?;
        let (pixels, format) = if decoded.color().has_alpha() {
            (decoded.into_rgba8().into_raw(), RawImageFormat::RGBA8)
        } else {
            (decoded.into_rgb8().into_raw(), RawImageFormat::RGB8)
        };
        image_ids.push(pdf.add_image(&RawImage {
            pixels: RawImageData::U8(pixels),
            data_format: format,
            width: image.width as usize,
            height: image.height as usize,
            tag: Vec::new(),
        }));
    }

    let mut page = Page::new();
    let mut drawn = 0;
    let left = Mm(20.0).into_pt();
    let printable_width = Mm(170.0).into_pt().0;
    for block in &doc.blocks {
        let (lines, size, leading) = match block {
            Block::Text(kind, text) => {
                let (size, leading, width) = match kind {
                    Kind::Heading(1) => (22.0, 30.0, 48),
                    Kind::Heading(2) => (17.0, 24.0, 62),
                    Kind::Heading(_) => (14.0, 20.0, 74),
                    Kind::Bullet => (11.0, 17.0, 84),
                    Kind::Body | Kind::Code => (11.0, 17.0, 88),
                };
                (wrap_text(text, width), size, leading)
            }
            Block::Figure { media, caption } => {
                let image = doc.media[*media];
                let (w, h) = figure_size(image, printable_width);
                let lines = wrap_text(caption, 88);
                let leading = 17.0;
                page.reserve(h + leading * lines.len() as f32, &mut pdf);
                page.top -= h;
                page.ops.push(Op::UseXobject {
                    id: image_ids[*media].clone(),
                    transform: XObjectTransform {
                        translate_x: Some(Pt(left.0 + (printable_width - w) / 2.0)),
                        translate_y: Some(Pt(page.top)),
                        dpi: Some(72.0), // one unscaled pixel is one PDF point
                        scale_x: Some(w / image.width as f32),
                        scale_y: Some(h / image.height as f32),
                        ..Default::default()
                    },
                });
                drawn += 1;
                (lines, 11.0, leading)
            }
        };
        for line in lines {
            page.reserve(leading, &mut pdf);
            page.ops.extend([
                Op::StartTextSection,
                Op::SetFont {
                    font: font.clone(),
                    size: Pt(size),
                },
                Op::SetTextCursor {
                    pos: Point {
                        x: left,
                        y: Pt(page.top - size),
                    },
                },
                Op::ShowText {
                    items: vec![TextItem::Text(line)],
                },
                Op::EndTextSection,
            ]);
            page.top -= leading;
        }
    }
    pdf.pages.push(page.finish()); // an empty legacy request still produces one page
    let bytes = pdf.save(&PdfSaveOptions::default(), &mut Vec::new());
    fs::write(path, bytes).map_err(|error| format!("写入 PDF 文件失败：{error}"))?;
    Ok(drawn)
}
