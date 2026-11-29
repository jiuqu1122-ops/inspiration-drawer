use super::{decode, figure_size, Block, Document, Kind};
use super::super::{add_zip_text, xml_escape};
use std::{fs::File, io::Write, path::Path};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

fn styles() -> String {
    let mut headings = String::new();
    for (i, size) in [36, 30, 26, 24, 23, 22].iter().enumerate() {
        let n = i + 1;
        headings.push_str(&format!(r#"<w:style w:type="paragraph" w:styleId="Heading{n}"><w:name w:val="heading {n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="120" w:after="80"/><w:outlineLvl w:val="{i}"/></w:pPr><w:rPr><w:b/><w:sz w:val="{size}"/></w:rPr></w:style>"#));
    }
    format!(r#"<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Microsoft YaHei"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="280" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>{headings}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="360" w:hanging="240"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="Caption"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepLines/><w:spacing w:after="140"/><w:jc w:val="center"/></w:pPr><w:rPr><w:color w:val="404850"/><w:sz w:val="20"/></w:rPr></w:style></w:styles>"#)
}

fn paragraph(style: &str, text: &str) -> String {
    let runs = text.split('\t').map(|s| format!(r#"<w:t xml:space="preserve">{}</w:t>"#, xml_escape(s))).collect::<Vec<_>>().join("<w:tab/>");
    format!(r#"<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr><w:r>{runs}</w:r></w:p>"#)
}

fn drawing(id: usize, media: usize, width_pt: f32, height_pt: f32, caption: &str) -> String {
    let cx = (width_pt * 12_700.0).round() as u64;
    let cy = (height_pt * 12_700.0).round() as u64;
    let alt = xml_escape(caption);
    format!(r#"<w:p><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="60" w:after="40" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="{cx}" cy="{cy}"/><wp:docPr id="{id}" name="Figure {id}" descr="{alt}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="{id}" name="Figure {id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImage{media}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"#)
}

pub(super) fn write(path: &Path, title: &str, doc: &Document) -> Result<usize, String> {
    for image in &doc.media { decode(image)?; }
    let mut types = String::new();
    for (ext, mime) in [("png", "image/png"), ("jpg", "image/jpeg")] {
        if doc.media.iter().any(|im| im.extension == ext) {
            types.push_str(&format!(r#"<Default Extension="{ext}" ContentType="{mime}"/>"#));
        }
    }
    let file = File::create(path).map_err(|error| format!("创建 Word 文件失败：{error}"))?;
    let mut zip = ZipWriter::new(file);
    add_zip_text(
        &mut zip,
        "[Content_Types].xml",
        &format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>{types}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>"#),
    )?;
    add_zip_text(
        &mut zip,
        "_rels/.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>"#,
    )?;
    let mut relationships = String::new();
    for (i, image) in doc.media.iter().enumerate() {
        let n = i + 1;
        let target = format!("media/image{n}.{}", image.extension);
        relationships.push_str(&format!(r#"<Relationship Id="rIdImage{n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="{target}"/>"#));
        zip.start_file(format!("word/{target}"), SimpleFileOptions::default().compression_method(CompressionMethod::Stored)).map_err(|e| e.to_string())?;
        zip.write_all(&image.bytes).map_err(|e| format!("写入 Word 图片失败：{e}"))?;
    }
    add_zip_text(&mut zip, "word/_rels/document.xml.rels", &format!(r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>{relationships}</Relationships>"#))?;
    add_zip_text(&mut zip, "word/styles.xml", &styles())?;
    let mut paragraphs = String::new();
    let mut drawn = 0;
    for block in &doc.blocks {
        match block {
            Block::Text(kind, text) => {
                let style = match kind {
                    Kind::Heading(n) => format!("Heading{n}"), Kind::Bullet => "ListParagraph".into(), _ => "Normal".into(),
                };
                paragraphs.push_str(&paragraph(&style, text));
            }
            Block::Figure { media, caption } => {
                drawn += 1;
                let (width, height) = figure_size(doc.media[*media], (11906.0-2880.0)/20.0);
                paragraphs.push_str(&drawing(drawn, media+1, width, height, caption));
                paragraphs.push_str(&paragraph("Caption", caption));
            }
        }
    }
    let document = format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>{paragraphs}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>"#);
    add_zip_text(&mut zip, "word/document.xml", &document)?;
    let now = chrono::Utc::now().to_rfc3339();
    add_zip_text(
        &mut zip,
        "docProps/core.xml",
        &format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>{}</dc:title><dc:creator>Inspiration Drawer AI</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">{now}</dcterms:created></cp:coreProperties>"#,
            xml_escape(title)
        ),
    )?;
    add_zip_text(
        &mut zip,
        "docProps/app.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Inspiration Drawer</Application></Properties>"#,
    )?;
    zip.finish().map_err(|e| format!("完成 Word 文件失败：{e}"))?.flush().map_err(|e| format!("保存 Word 文件失败：{e}"))?;
    Ok(drawn)
}
