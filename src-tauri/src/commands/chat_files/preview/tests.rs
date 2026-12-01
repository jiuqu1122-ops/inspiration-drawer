use super::*;
use std::os::windows::fs::symlink_dir;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("drawer-doc-preview-{:016x}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn project_preview_requires_a_real_relative_path() {
    for value in [
        "..",
        "../outside.pdf",
        "sub\\..\\outside.pdf",
        ".\\draft.txt",
        "C:/work/report.pdf",
        r"C:report.pdf",
        r"\report.pdf",
        r"\\host\share\report.txt",
        r"\\?\C:\report.txt",
        "file.txt:alt",
        "NUL.txt",
        "foo./file.txt",
        "foo//file.txt",
        "bar.txt ",
        "",
    ] {
        assert!(paths::relative(value).is_err(), "{value}");
    }
    assert_eq!(
        paths::relative("设计/初稿.md").unwrap(),
        Path::new(r"设计\初稿.md")
    );
}

#[test]
fn generated_paths_are_bound_to_the_current_native_conversation() {
    let temp = Fixture::new();
    let generated = temp.0.join("generated");
    let office = temp.0.join("office");
    let own = generated.join(r"chat-a\1790000000000-1234abcd-report.pdf");
    let fake = generated.join(r"chat-a\report.pdf");
    assert_eq!(
        generated_path(own.to_str().unwrap(), "chat-a", &generated, &office).unwrap(),
        own
    );
    assert!(generated_path(own.to_str().unwrap(), "chat-b", &generated, &office).is_err());
    assert!(generated_path(fake.to_str().unwrap(), "chat-a", &generated, &office).is_err());
    let scope = office.join(hex::encode(Sha256::digest(b"chat-a")));
    let own = scope.join(r"artifact-XyZ123\0ec8e906-aeba-4e1f-9cf3-81ea095d3342\设计.docx");
    let old = scope.join(r"artifact-knLm45\0ec8e906-aeba-4e1f-9cf3-81ea095d3342-设计.md");
    for file in [own, old] {
        assert_eq!(
            generated_path(file.to_str().unwrap(), "chat-a", &generated, &office).unwrap(),
            file
        );
        assert!(generated_path(file.to_str().unwrap(), "chat-b", &generated, &office).is_err());
    }
    let engine = scope.join(r"engine-XyZ123\0ec8e906-aeba-4e1f-9cf3-81ea095d3342\source.docx");
    assert!(generated_path(engine.to_str().unwrap(), "chat-a", &generated, &office).is_err());
}

#[test]
fn snapshots_reject_links_and_oversized_files_and_keep_text_utf8() {
    let temp = Fixture::new();
    let root = temp.0.join("root");
    fs::create_dir(&root).unwrap();
    let outside = temp.0.join("outside");
    fs::create_dir(&outside).unwrap();
    let input = root.join("report.md");
    fs::write(&input, "\u{feff}# 报告\r\n内容").unwrap();
    let bytes = paths::snapshot(&input, MAX_TEXT_BYTES).unwrap();
    assert_eq!(
        text_result(Format::Markdown, bytes).unwrap(),
        DocumentPreview::Markdown {
            content: "# 报告\r\n内容".into()
        }
    );
    assert!(text_result(Format::Text, b"bad\x00".to_vec()).is_err());
    assert!(text_result(Format::Text, b"bad\xff".to_vec()).is_err());
    assert!(paths::snapshot(&input, 2).is_err());
    assert!(paths::snapshot(&root, MAX_TEXT_BYTES).is_err());
    let private = outside.join("private.txt");
    fs::write(&private, "external").unwrap();
    fs::hard_link(&private, root.join("hard.txt")).unwrap();
    assert!(paths::snapshot(&root.join("hard.txt"), MAX_TEXT_BYTES).is_err());
    let junction = root.join("link");
    if let Err(error) = symlink_dir(&outside, &junction) {
        assert_eq!(error.raw_os_error(), Some(1314), "{error}");
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "New-Item -Type Junction -Path $env:DRAWER_TEST_JUNCTION -Target $env:DRAWER_TEST_OUTSIDE | Out-Null"])
            .env("DRAWER_TEST_JUNCTION", &junction).env("DRAWER_TEST_OUTSIDE", &outside)
            .status().unwrap();
        assert!(status.success());
    }
    assert!(paths::snapshot(&junction.join("private.txt"), MAX_TEXT_BYTES).is_err());
    assert!(paths::lock_directories(&junction.join("cache"), true).is_err());
    assert!(!outside.join("cache").exists());
    fs::remove_dir(junction).unwrap();
}

#[test]
fn pdf_previews_live_in_a_bounded_app_cache_with_ordinary_drive_paths() {
    let temp = Fixture::new();
    let root = temp.0.join("cache").join("document-preview");
    let pdf = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\r\n";
    let preview = publish_pdf(&root, "chat-a", pdf).unwrap();
    let DocumentPreview::Pdf { ref path } = preview else {
        panic!("expected PDF")
    };
    assert!(path.is_absolute() && !path.to_str().unwrap().starts_with(r"\\?\"));
    assert_eq!(fs::read(path).unwrap(), pdf);
    assert_eq!(
        serde_json::to_value(&preview).unwrap(),
        serde_json::json!({"kind":"pdf", "path":path})
    );
    assert_eq!(preview, publish_pdf(&root, "chat-a", pdf).unwrap());
    assert_ne!(preview, publish_pdf(&root, "chat-b", pdf).unwrap());
    assert!(publish_pdf(&root, "chat-a", b"<html>").is_err());
    assert!(publish_pdf(&root, "chat-a", b"%PDF-1.0\nmissing EOF").is_err());
    for index in 0..MAX_CACHE_FILES {
        fs::write(root.join(format!("{index:064x}.pdf")), pdf).unwrap();
    }
    publish_pdf(&root, "chat-c", pdf).unwrap();
    assert!(fs::read_dir(root).unwrap().count() <= MAX_CACHE_FILES);
}

#[test]
fn packaged_docx_preview_converts_a_generated_file_without_changing_it() {
    let Some(runtime) = std::env::var_os("DRAWER_DOC_PREVIEW_RUNTIME") else {
        eprintln!("set DRAWER_DOC_PREVIEW_RUNTIME to the extracted Win64 Harness runtime to exercise conversion");
        return;
    };
    let fixture = Fixture::new();
    let output = super::super::create_file_in(
        &fixture.0,
        &super::super::ChatCreateFileRequest {
            conversation_id: "chat-fixture".into(),
            file_name: "报告.docx".into(),
            format: "docx".into(),
            content: Some("# Preview fixture\nA real local document.".into()),
            document_images: None,
            sheets: None,
            presentation: None,
        },
        || panic!("text-only DOCX does not use a database"),
    )
    .unwrap();
    let input = PathBuf::from(&output.files[0].path);
    let original = paths::snapshot(&input, MAX_OFFICE_BYTES).unwrap();
    let runner = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let pdf = runner
        .block_on(convert_office(&PathBuf::from(runtime), "docx", original.clone()))
        .unwrap();
    assert!(pdf.len() > 1_000);
    verify_pdf(&pdf).unwrap();
    assert_eq!(fs::read(input).unwrap(), original);
}
