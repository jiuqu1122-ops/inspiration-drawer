use super::*;
use crate::commands::{
    chat_files::copy::chat_copy_generated_file,
    chat_forma_model::{chat_forma_model, save_as::chat_export_forma_model},
};
use serde_json::{json, Value};
use tauri_plugin_fs::FsExt;

#[test]
#[ignore = "requires Windows WebView2, Node and the verified Forma CLI"]
fn desktop_commands_preserve_revisions_and_follow_selected_storage() {
    let scratch = tempfile::tempdir().unwrap();
    let output = std::env::var_os("DRAWER_STORAGE_QA_ROOT").map(PathBuf::from);
    let temp = tempfile::Builder::new()
        .prefix("storage-")
        .tempdir_in(output.as_deref().unwrap_or(scratch.path()))
        .unwrap();
    let root = temp.path().to_owned();
    let profile = root.join("profile");
    fs::create_dir_all(&profile).unwrap();
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().identifier = profile.to_str().unwrap().into();
    ctx.config_mut().app.windows.clear();
    let app = tauri::Builder::default()
        .any_thread()
        .plugin(tauri_plugin_fs::init())
        .manage(crate::agent::AgentRuntimeState::default())
        .build(ctx)
        .unwrap();
    let handle = app.handle().clone();
    assert_eq!(data(&handle).unwrap(), profile);
    let win = tauri::WebviewWindowBuilder::new(
        &app,
        "main",
        tauri::WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .data_directory(root.join("webview"))
    .visible(false)
    .build()
    .unwrap();
    let a = root.join("A 本地");
    let b = root.join("B");
    fs::create_dir(&a).unwrap();
    fs::create_dir(&b).unwrap();
    let alias = std::env::var_os("DRAWER_STORAGE_QA_LINK").map(|p| {
        PathBuf::from(p)
            .join(root.file_name().unwrap())
            .join("A 本地")
    });
    set(&profile, Some(alias.as_ref().unwrap_or(&a).clone())).unwrap();
    assert_eq!(custom(&handle).unwrap().as_ref(), Some(&a));
    let cid = "chat-storage-qa";
    let model = |op: &str, id: Option<&str>, rev: Option<u32>, width: Option<u32>| {
        tauri::async_runtime::block_on(chat_forma_model(
            win.clone(),
            handle.clone(),
            cid.into(),
            op.into(),
            id.map(str::to_owned),
            rev,
            id.is_none().then(|| "参数化件".to_owned()),
            width.map(|w| format!("p = box({w},12,3)")),
        ))
        .map(|v| serde_json::to_value(v).unwrap())
    };
    let first = model("build", None, None, Some(20)).unwrap();
    let id = first["modelId"].as_str().unwrap();
    let path = |v: &Value, key: &str| PathBuf::from(v[key].as_str().unwrap());
    let first_file = path(&first, "modelPath");
    let before = fs::read(&first_file).unwrap();
    assert!(first_file.starts_with(a.join("chat/forma")));
    set(&profile, Some(b.clone())).unwrap();
    let second = model("build", Some(id), Some(1), Some(30)).unwrap();
    assert!(path(&second, "modelPath").starts_with(b.join("chat/forma")));
    assert_eq!(second["title"], first["title"]);
    assert!(model("build", Some(id), Some(1), Some(22)).is_err());
    assert_eq!(model("read", Some(id), Some(1), None).unwrap(), first);
    let export = |rev: u32, dst: &Path| {
        win.fs_scope().allow_file(dst).unwrap();
        tauri::async_runtime::block_on(chat_export_forma_model(
            win.clone(),
            handle.clone(),
            cid.into(),
            id.into(),
            rev,
            dst.to_owned(),
        ))
    };
    let copied = root.join("old.glb");
    export(1, &copied).unwrap();
    assert_eq!(fs::read(copied).unwrap(), before);
    assert!(export(2, &first_file).unwrap_err().contains("版本目录"));
    let png = screenshots::image::open(path(&second, "previewPath")).unwrap();
    let crop = PathBuf::from(
        crate::crop_image_file_to_file_impl(
            &handle,
            second["previewPath"].as_str().unwrap(),
            0.,
            0.,
            8.,
            8.,
            png.width().into(),
            png.height().into(),
            Some("capture.png"),
        )
        .unwrap(),
    );
    assert!(crop.starts_with(b.join("media")));
    assert_eq!(screenshots::image::open(&crop).unwrap().width(), 8);
    use base64::{engine::general_purpose::STANDARD, Engine};
    let url = format!(
        "data:image/png;base64,{}",
        STANDARD.encode(fs::read(&crop).unwrap())
    );
    let canvas = PathBuf::from(
        crate::save_dropped_file(handle.clone(), "view.png".into(), url.clone(), Some(true))
            .unwrap(),
    );
    let import = PathBuf::from(
        crate::save_dropped_file(handle.clone(), "reference.png".into(), url, None).unwrap(),
    );
    assert!(canvas.starts_with(b.join("media")));
    assert!(import.starts_with(profile.join("uploads")));
    fs::write(profile.join(SETTINGS), b"{").unwrap();
    assert_eq!(custom(&handle).unwrap(), Some(b.clone()));
    reset_result_directory(handle.clone()).unwrap();
    let third = model("build", Some(id), Some(2), Some(40)).unwrap();
    assert!(path(&third, "modelPath").starts_with(profile.join("generated/chat/forma")));
    assert_eq!(model("read", Some(id), None, None).unwrap(), third);
    assert_eq!(model("read", Some(id), Some(2), None).unwrap(), second);
    assert_eq!(fs::read(&first_file).unwrap(), before);
    let dest = root.join("historical.glb");
    win.fs_scope().allow_file(&dest).unwrap();
    let copy = |owner: &str| {
        tauri::async_runtime::block_on(chat_copy_generated_file(
            win.clone(),
            handle.clone(),
            owner.into(),
            first_file.clone(),
            dest.clone(),
        ))
    };
    assert!(copy("different-qa-chat").is_err());
    assert!(!dest.exists());
    copy(cid).unwrap();
    assert_eq!(fs::read(&dest).unwrap(), before);
    let report = json!({"root":root,"selectedVia":alias,"first":first,"second":second,"afterReset":third,
        "crop":crop,"canvas":canvas,"import":import,"historicalCopy":dest});
    if output.is_some() {
        fs::write(
            root.join("receipts.json"),
            serde_json::to_vec_pretty(&report).unwrap(),
        )
        .unwrap();
        eprintln!("storage receipts: {}", temp.keep().display());
    }
}
