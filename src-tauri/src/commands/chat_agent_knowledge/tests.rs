use super::*;
use std::io::Cursor;

struct Fixture(PathBuf);

#[test]
fn bundled_drowm_search_needs_no_import_or_write_and_is_selection_scoped() {
    let fixture = Fixture::new();
    let ids = ["8447d5123ccc284f9e6ffba1be649474".to_owned()];
    for term in ["产品CMF设计", "一键溶图", "产品分镜生成", "UV替换模板", "漫画画面"] {
        let result = search::search(&fixture.store(), &ids, term, Some(3)).unwrap();
        assert!(result.unavailable_file_ids.is_empty());
        assert!(result.matches.iter().any(|hit| hit.file_id == ids[0]
            && hit.excerpt.contains(term) && hit.line_start > 0), "{term}");
    }
    assert!(search::search(&fixture.store(), &[], "产品CMF设计", None).unwrap().matches.is_empty());
    assert!(!fixture.store().exists());
}

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "drawer-knowledge-test-{:032x}",
            rand::random::<u128>()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn store(&self) -> PathBuf {
        self.0.join(STORE)
    }

    fn source(&self, name: &str, contents: impl AsRef<[u8]>) -> PathBuf {
        let path = self.0.join(name);
        fs::write(&path, contents).unwrap();
        path
    }

    fn import(&self, name: &str, contents: impl AsRef<[u8]>) -> KnowledgeFile {
        import_file(&self.store(), &self.source(name, contents)).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn imports_immutable_snapshot_and_uses_camel_case_contract() {
    let f = Fixture::new();
    let source = f.source("目录.MD", "\u{feff}引言\r\n工业设计，CMF 材质\r\n");
    let original = fs::read(&source).unwrap();
    let a = import_file(&f.store(), &source).unwrap();
    let b = import_file(&f.store(), &source).unwrap();
    assert_ne!(a.id, b.id);
    assert!(valid_id(&a.id));
    // The TypeScript tests use this same fixture at both import entry points.
    let mut expected: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../src/features/chat/skills/testSupport/nativeKnowledgeReceipt.json"
    ))
    .unwrap();
    assert!(valid_id(expected["id"].as_str().unwrap()));
    expected["id"] = serde_json::json!(a.id);
    assert_eq!(serde_json::to_value(&a).unwrap(), expected);
    fs::write(&source, "已改动").unwrap();
    fs::remove_file(source).unwrap();
    assert_eq!(
        fs::read(f.store().join(&a.id).join("original.md")).unwrap(),
        original
    );

    let searched = search::search(&f.store(), &[a.id.clone()], "工业设计 cmf", None).unwrap();
    assert_eq!(
        serde_json::to_value(searched).unwrap(),
        serde_json::json!({
            "matches": [{"fileId": a.id, "fileName": "目录.MD", "excerpt": "工业设计，CMF 材质", "lineStart": 2, "lineEnd": 2}]
        })
    );
}

#[test]
fn picker_formats_are_supported_and_failed_imports_leave_no_entries() {
    let f = Fixture::new();
    for extension in [
        "md", "markdown", "txt", "csv", "tsv", "json", "pdf", "docx", "xlsx", "pptx", "xls", "ods",
    ] {
        assert_eq!(
            super::extension(&format!("Knowledge.{extension}")).unwrap(),
            extension
        );
    }
    let malformed = [
        ("e.md", b" \r\n  ".as_slice()),
        ("e.txt", b"\xff\xff"),
        ("e.docx", b"not a ZIP"),
        ("e.pdf", b"not a PDF"),
        ("e.bat", b"echo bad"),
    ];
    for (name, bytes) in malformed {
        assert!(import_file(&f.store(), &f.source(name, bytes)).is_err());
    }
    let oversized = f.source("oversized.txt", []);
    File::options()
        .write(true)
        .open(&oversized)
        .unwrap()
        .set_len(MAX_SOURCE_BYTES + 1)
        .unwrap();
    assert!(import_file(&f.store(), &oversized)
        .unwrap_err()
        .contains("24 MiB"));
    assert_eq!(fs::read_dir(f.store()).unwrap().count(), 0);
}

#[test]
fn removal_validates_all_ids_and_refuses_unmanaged_directories() {
    let f = Fixture::new();
    let a = f.import("reference.md", "original");
    let root = f.store();
    assert!(remove_files(&root, &[a.id.clone(), "../reference.md".into()]).is_err());
    assert!(root.join(&a.id).is_dir());
    let unmanaged = root.join("f".repeat(32));
    fs::create_dir(&unmanaged).unwrap();
    fs::write(unmanaged.join("keep.txt"), b"outside ownership").unwrap();
    assert!(remove_files(&root, &[a.id.clone(), "f".repeat(32)]).is_err());
    assert!(root.join(&a.id).is_dir());
    assert!(unmanaged.join("keep.txt").is_file());

    remove_files(&root, &[a.id.clone(), a.id.clone()]).unwrap();
    remove_files(&root, &[a.id.clone()]).unwrap();
    assert!(!root.join(&a.id).exists());
    assert!(f.0.join("reference.md").is_file());
}

#[test]
fn search_falls_back_to_filename_reports_missing_and_never_scans_unrequested_ids() {
    let f = Fixture::new();
    let manual = f.import("铝合金色板.md", "\n# 哑光微砂\n喷涂前清洁表面");
    let ignored = f.import("铝合金色板-另一个.md", "铝合金色板仅限内部使用");
    let broken = f.import("损坏.txt", "这个文件的提取正文被清空");
    fs::write(f.store().join(&broken.id).join(TEXT), b"").unwrap();
    let ids = [
        manual.id.clone(),
        manual.id.clone(),
        broken.id.clone(),
        "../outside".into(),
    ];
    let found = search::search(&f.store(), &ids, "请帮我总结铝合金色板", None).unwrap();
    assert_eq!(found.matches.len(), 1);
    assert_eq!(found.matches[0].file_id, manual.id);
    assert_ne!(found.matches[0].file_id, ignored.id);
    assert_eq!(found.matches[0].excerpt, "# 哑光微砂");
    assert_eq!(found.matches[0].line_start, 2);
    assert_eq!(found.unavailable_file_ids, [broken.id, "../outside".into()]);
}

#[test]
fn finds_unicode_phrase_late_on_long_line_and_enforces_limits() {
    let f = Fixture::new();
    let text = format!(
        "production only\n{}Ａ１２ 外壳厚度 1.2 mm\n{}",
        "🧪".repeat(900),
        "A12\n".repeat(20)
    );
    let a = f.import("notes.txt", text);
    let ids = [a.id];
    let results = search::search(&f.store(), &ids, "a12 外壳厚度", Some(99)).unwrap();
    assert_eq!(results.matches.len(), 6);
    assert_eq!(results.matches[0].line_end, 2);
    assert!(results.matches[0].excerpt.contains("Ａ１２ 外壳厚度"));
    assert!(results.matches[0].excerpt.chars().count() <= 600);
    assert!(search::search(&f.store(), &ids, "product", None)
        .unwrap()
        .matches
        .is_empty());
    assert!(search::search(&f.store(), &ids, "a12", Some(0))
        .unwrap()
        .matches
        .is_empty());

    let mut requested: Vec<_> = (0..24)
        .map(|candidate| format!("{candidate:032x}"))
        .collect();
    let results = search::search(&f.store(), &requested, "a12", None).unwrap();
    assert_eq!(results.unavailable_file_ids.len(), 24);
    requested.push(ids[0].clone());
    assert!(search::search(&f.store(), &requested, "a12", None).is_err());
    assert!(search::search(&f.store(), &ids, &"字".repeat(257), None).is_err());
}

#[test]
fn native_open_prepares_a_replaceable_copy_and_cleans_it_on_removal() {
    let f = Fixture::new();
    let a = f.import("记录.MD", "immutable source");
    assert!(open_snapshot(&f.store(), "../记录.MD").is_err());
    let preview = open_snapshot(&f.store(), &a.id).unwrap();
    assert_eq!(preview.extension().unwrap(), "md");
    fs::write(&preview, b"external edits").unwrap();
    assert_eq!(
        fs::read(f.store().join(&a.id).join("original.md")).unwrap(),
        b"immutable source"
    );
    let refreshed = open_snapshot(&f.store(), &a.id).unwrap();
    assert_eq!(refreshed, preview);
    assert_eq!(fs::read(&refreshed).unwrap(), b"immutable source");
    remove_files(&f.store(), &[a.id]).unwrap();
    assert!(!preview.exists());
}

fn package(parts: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, xml) in parts {
        zip.start_file(*name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(xml.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[test]
fn reuses_word_and_worksheet_extraction_and_rejects_empty_workbooks() {
    let f = Fixture::new();
    let word = f.import("规程.docx", package(&[("word/document.xml", r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>第二阶段试制验证</w:t></w:r></w:p></w:body></w:document>"#)]));
    assert!(word.warnings.iter().any(|warning| warning.contains("DOCX")));
    let workbook = |cells: &str| {
        package(&[
            (
                "[Content_Types].xml",
                r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId0" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="校验" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                &format!(
                    r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>{cells}</sheetData></worksheet>"#
                ),
            ),
        ])
    };
    let excel = f.import(
        "校验.xlsx",
        workbook(r#"<row r="9"><c r="B9" t="inlineStr"><is><t>试制验证硬度</t></is></c></row>"#),
    );
    let empty = f.source("空.xlsx", workbook(""));
    assert!(import_file(&f.store(), &empty)
        .unwrap_err()
        .contains("没有提取到可检索"));
    let response = search::search(&f.store(), &[word.id, excel.id], "试制验证", None).unwrap();
    assert_eq!(response.matches.len(), 2);
    assert_eq!(response.matches[0].excerpt, "第二阶段试制验证");
    assert_eq!(response.matches[1].excerpt, "B9\t\"试制验证硬度\"");
    assert_eq!(response.matches[1].line_start, 2);
}

fn make_pdf(text: Option<&str>) -> Vec<u8> {
    use lopdf::content::{Content, Operation};
    use lopdf::{dictionary, Document, Object, Stream};
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let font = doc.add_object(dictionary! {"Type"=>"Font", "Subtype"=>"Type1", "BaseFont"=>"Helvetica", "Encoding"=>"WinAnsiEncoding"});
    let resources = doc.add_object(dictionary! {"Font"=>dictionary! {"F1"=>font}});
    let operations = text.map_or_else(Vec::new, |text| {
        vec![
            Operation::new("BT", vec![]),
            Operation::new("Tf", vec![Object::Name(b"F1".to_vec()), 12.into()]),
            Operation::new("Tj", vec![Object::string_literal(text)]),
            Operation::new("ET", vec![]),
        ]
    });
    let contents = doc.add_object(Stream::new(
        dictionary! {},
        Content { operations }.encode().unwrap(),
    ));
    let page = doc.add_object(dictionary! {"Type"=>"Page", "Parent"=>pages, "Contents"=>contents});
    doc.objects.insert(
        pages,
        Object::Dictionary(dictionary! {"Type"=>"Pages", "Count"=>1,
        "Kids"=>vec![page.into()], "MediaBox"=>vec![0.into(),0.into(),600.into(),800.into()],
        "Resources"=>resources}),
    );
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
    doc.trailer.set("Root", catalog);
    let mut data = Vec::new();
    doc.save_to(&mut data).unwrap();
    data
}

#[test]
fn searches_pdf_text_layer_and_rejects_pages_without_text() {
    let f = Fixture::new();
    let pdf = f.import("Notes.pdf", make_pdf(Some("Latency threshold is 300 ms.")));
    let blank = f.source("Scan.pdf", make_pdf(None));
    assert!(import_file(&f.store(), &blank)
        .unwrap_err()
        .contains("先识别文字"));
    let found = search::search(&f.store(), &[pdf.id], "latency threshold", None).unwrap();
    assert_eq!(found.matches[0].excerpt, "Latency threshold is 300 ms.");
    assert_eq!(found.matches[0].line_start, 1);
}
