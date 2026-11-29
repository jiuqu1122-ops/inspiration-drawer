use super::super::{
    tests::temp_path, write_generated_file, ChatCreateFileRequest, GeneratedFormat,
};
use super::PresentationImage;
use printpdf::{DictItem, Op, PdfDocument, RawImageData, XObject};
use screenshots::image::{DynamicImage, ImageOutputFormat, Rgb, RgbImage};
use serde_json::json;
use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Read},
};
use zip::ZipArchive;

const PIXEL: [u8; 3] = [12, 34, 56];

fn render(format: GeneratedFormat) -> Vec<u8> {
    let mut png = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(RgbImage::from_pixel(2, 1, Rgb(PIXEL)))
        .write_to(&mut png, ImageOutputFormat::Png)
        .unwrap();
    let images = HashMap::from([(
        "figure".into(),
        PresentationImage {
            width: 2,
            height: 1,
            extension: "png".into(),
            bytes: png.into_inner(),
        },
    )]);
    let request: ChatCreateFileRequest = serde_json::from_value(json!({
        "conversationId":"test", "fileName":"test", "format":format.extension(),
        "content":format!("# Section\n{}Last paragraph", "Body line\n".repeat(45)),
        "documentImages":[
            {"imageAttachmentId":"figure", "afterHeading":"Section", "caption":"First caption"},
            {"imageAttachmentId":"figure", "caption":"Last caption"}
        ]
    }))
    .unwrap();
    let path = temp_path(format.extension());
    let summary = write_generated_file(&path, format, &request, &images).unwrap();
    let bytes = fs::read(&path).unwrap();
    fs::remove_file(path).unwrap();
    assert_eq!(summary.embedded_image_count, Some(2));
    bytes
}

fn assert_text_order(mut text: &str) {
    for part in [
        "Section",
        "First caption",
        "Body line",
        "Last paragraph",
        "Last caption",
    ] {
        text = text
            .split_once(part)
            .unwrap_or_else(|| panic!("missing/out-of-order text: {part}"))
            .1;
    }
}

#[test]
fn docx_reuses_one_media_part_for_two_placements() {
    let mut zip = ZipArchive::new(Cursor::new(render(GeneratedFormat::Docx))).unwrap();
    assert_eq!(
        zip.file_names()
            .filter(|name| name.starts_with("word/media/"))
            .count(),
        1
    );
    let mut png = Vec::new();
    zip.by_name("word/media/image1.png")
        .unwrap()
        .read_to_end(&mut png)
        .unwrap();
    let image = screenshots::image::load_from_memory(&png)
        .unwrap()
        .to_rgb8();
    assert_eq!(image.into_raw(), PIXEL.repeat(2));
    let mut xml = String::new();
    zip.by_name("word/document.xml")
        .unwrap()
        .read_to_string(&mut xml)
        .unwrap();
    assert_eq!(xml.matches(r#"r:embed="rIdImage1""#).count(), 2);
    assert_text_order(&xml);
}

#[test]
fn pdf_reuses_one_real_image_and_keeps_paginated_text() {
    let bytes = render(GeneratedFormat::Pdf);
    let pdf = PdfDocument::parse(&bytes, &Default::default(), &mut Vec::new()).unwrap();
    assert!(pdf.pages.len() > 1);
    assert_text_order(&pdf.extract_text().concat().join("\n"));
    let draws: Vec<_> = pdf
        .pages
        .iter()
        .flat_map(|p| &p.ops)
        .filter_map(|op| match op {
            Op::UseXobject { id, .. } => Some(id),
            _ => None,
        })
        .collect();
    assert_eq!(draws.len(), 2);
    assert_eq!(draws[0], draws[1]);
    match &pdf.resources.xobjects.map[draws[0]] {
        // Without printpdf's optional image codecs, the parser preserves the PDF stream.
        XObject::External(object) => {
            let stream = &object.stream;
            assert_eq!(stream.dict["Subtype"], DictItem::Name(b"Image".to_vec()));
            assert_eq!(stream.dict["Width"], DictItem::Int(2));
            assert_eq!(stream.dict["Height"], DictItem::Int(1));
            assert_eq!(stream.decompressed_content(), PIXEL.repeat(2));
        }
        XObject::Image(image) => {
            assert_eq!((image.width, image.height), (2, 1));
            assert_eq!(image.pixels, RawImageData::U8(PIXEL.repeat(2)));
        }
        XObject::Form(_) => panic!("expected an embedded bitmap, got a form"),
    }
}
