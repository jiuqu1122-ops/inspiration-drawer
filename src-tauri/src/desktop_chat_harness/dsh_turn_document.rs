//! Render observations originate in the admitted native document request. The
//! renderer can retrieve them once, but cannot select a pathname or forge pixels.
use super::{context, present, turns, ObservationTarget, Turns, BAD_FRAME, NOT_PENDING, STOPPED};
use base64::Engine;
use screenshots::image::{self, ImageFormat};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Cursor, Read},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, WebviewWindow};

pub(super) struct Capture {
    images: Option<Vec<String>>,
    hashes: Vec<String>,
    uri_bytes: usize,
    tool: String,
}
#[derive(Clone)]
pub(crate) struct Binding {
    session: String,
    run: String,
    account: String,
    call: String,
    round: u32,
    input: String,
    args_hash: String,
    tool: String,
}
fn hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn bind(
    book: &Turns,
    session: &str,
    round: u32,
    call: &str,
    args: &Value,
) -> Result<Option<Binding>, String> {
    let ledger = book.0.lock().map_err(|_| STOPPED)?;
    let Some((run, live)) = ledger
        .active
        .iter()
        .find(|(_, live)| live.session == session)
    else {
        return Ok(None);
    };
    if *live.cancel.borrow() {
        return Err(STOPPED.into());
    }
    let (input,args_hash,tool) = match live.pending.get(&(round,call.to_owned())) {
        Some(Some(ObservationTarget::Document {input,args_hash})) => (input,args_hash,"document_render"),
        Some(Some(ObservationTarget::NativeFile {name,input,args_hash})) => (input,args_hash,name.as_str()),
        _ => return Err(NOT_PENDING.into()),
    };
    if context::hash_json(args) != *args_hash {
        return Err(BAD_FRAME.into());
    }
    Ok(Some(Binding {
        session: session.into(),
        run: run.clone(),
        account: live
            .runtime
            .as_ref()
            .and_then(|runtime| runtime["accountId"].as_str())
            .ok_or(BAD_FRAME)?
            .into(),
        call: call.into(),
        round,
        input: input.clone(),
        args_hash: args_hash.clone(),
        tool:tool.into(),
    }))
}
pub(crate) fn begin(
    app: &AppHandle,
    session: &str,
    round: u32,
    call: &str,
    args: &Value,
) -> Result<Option<Binding>, String> {
    bind(&turns(app), session, round, call, args)
}

fn batch_limit(tool: &str) -> usize {
    match tool {
        "document_render" => super::MAX_DOCUMENT_BATCH_IMAGES,
        "read_image" | "view_image" => 1,
        _ => 4,
    }
}

fn encode_png(bytes: Vec<u8>, batch_size: usize) -> Result<String, String> {
    // Only scale the model observations. Leave the original render untouched.
    // Reserve a quarter of the turn's encoded budget for other observations.
    let encoded_share = super::MAX_DOCUMENT_IMAGE_BYTES * 3 / 4 / batch_size.max(1);
    let png_limit = (encoded_share.saturating_sub("data:image/png;base64,".len()) / 4 * 3)
        .min(1_450_000);
    let mut reader = image::io::Reader::with_format(Cursor::new(bytes), ImageFormat::Png);
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    let mut image = reader.decode().map_err(|_| "无法解码图片或图片尺寸超限")?;
    let (width, height) = (image.width(), image.height());
    if width > 1800 || height > 1800 {
        image = image.thumbnail(1800, 1800);
    }
    for _ in 0..8 {
        let mut output = Cursor::new(Vec::new());
        image
            .write_to(&mut output, ImageFormat::Png)
            .map_err(|_| "图片编码失败")?;
        if output.get_ref().len() <= png_limit {
            return Ok(format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(output.into_inner())
            ));
        }
        image = image.thumbnail(
            (image.width() * 3 / 4).max(1),
            (image.height() * 3 / 4).max(1),
        );
    }
    Err("图片超过本次视觉读取容量".into())
}

/// Authoring roots are bound to the current account and conversation, or an
/// explicitly selected project. File age is not evidence of access in either.
fn workspace_image(root: &Path, input: &str, excluded: &[PathBuf]) -> Option<(PathBuf, Vec<File>)> {
    let path = present::scoped_path(root, input)?;
    present::pin_regular(path, excluded)
}

fn is_image_review(tool: &str) -> bool {
    matches!(tool, "read_image" | "view_image")
}

/// Only the exact pending read may reuse a successful home-directory export.
/// A user-supplied path alone is not proof that this turn created that file.
pub(crate) fn home_output(
    app: &AppHandle,
    binding: Option<&Binding>,
    account: &str,
    tool: &str,
    input: &str,
) -> Result<Option<(PathBuf, Vec<File>)>, String> {
    let Some(binding) = binding else { return Ok(None) };
    if !matches!(tool, "inspect_cad" | "read_media") || binding.tool != tool
        || binding.account != account || binding.input != input {
        return Err(NOT_PENDING.into());
    }
    let runs = turns(app).scoped(&binding.session, &binding.run, |live| {
        Ok(live.project_outputs.iter().cloned().collect::<Vec<_>>())
    })?;
    Ok(super::present::pin_home_output(app, input, &runs))
}

/// Authorize the exact path and keep its handles locked while the SDK reads it.
/// Neither the renderer nor tool arguments supply the provider's model or paths.
pub(crate) fn authorize_image(
    app: &AppHandle,
    binding: Option<&Binding>,
    account: &str,
    root: &Path,
    project_bound: bool,
    unbound_full: bool,
    request: &mut Value,
) -> Result<Vec<File>, String> {
    let binding = binding.filter(|b| is_image_review(&b.tool)
        && request["name"] == b.tool && b.account == account).ok_or(NOT_PENDING)?;
    let input = binding.input.as_str();
    if request["supportsImages"] != true || request["args"].as_object().is_none_or(|a| a.len() != 1)
        || input.is_empty() || input.len() > 3072
        || (input.starts_with(['\\', '/']) && !input.starts_with(r"\\?\"))
    {
        return Err("请提供当前对话工作区或已授权项目中的单张图片路径".into());
    }
    let (home, model, generated, runtime) = turns(app).scoped(&binding.session, &binding.run, |live| {
        let model = live.review_model.clone().ok_or("本次会话未启用图片检查")?;
        let runtime = live.runtime.clone().ok_or(NOT_PENDING)?;
        let home = unbound_full.then(|| live.project_outputs.iter().cloned().collect::<Vec<_>>());
        let generated = super::generated::resolve(&live.generated_images, input)?;
        Ok((home, model, generated, runtime))
    })?;
    let generated = super::generated::resolve_history(
        app, &runtime, account, &binding.session, input, generated,
    )?;
    // A broad project (e.g. a drive) may contain private app and chat data.
    // Never authorize those through the project's directory grant.
    let mut excluded = Vec::new();
    if project_bound {
        excluded = crate::result_storage::chat_roots(app)?;
        excluded.push(crate::get_user_data_dir(app));
        excluded.push(app.path().app_local_data_dir().map_err(|_| "无法确认应用数据目录")?);
    }
    let mut pinned = workspace_image(root, input, &excluded);
    if let Some(image) = generated {
        if pinned.as_ref().is_some_and(|(path, _)| !image.same_path(path)) {
            return Err("工作区与生成图片的名称重复，请用唯一的图片 ID 或工作区完整路径。".into());
        }
        pinned = Some(image.pin()?);
    }
    if pinned.is_none() && Path::new(input).is_absolute() {
        if project_bound {
            let private = super::authoring_directory(app, account, &binding.session)?;
            pinned = workspace_image(&private, input, &[]);
        }
        if pinned.is_none() {
            let path = crate::commands::chat_files::preview::paths::absolute(Path::new(input))?;
            if crate::commands::chat_files::is_native_delivered_file(app, &binding.session, account, &path)? {
                pinned = present::pin_regular(path, &[]);
            }
        }
    }
    if let (None, Some(runs)) = (&pinned, home) {
        pinned = present::pin_home_image(app, input, &runs, &runtime);
    }
    let (path, guards) = pinned.ok_or(if unbound_full {
        "未找到可读取的图片。请核对当前对话工作区的相对路径，或使用本对话已验证的交付路径。主目录中的图片需由生成命令另起一行输出绝对路径。"
    } else {
        "未找到可读取的图片。请核对当前对话工作区、已授权项目中的路径或本对话已验证的交付路径。"
    })?;
    if guards.last().and_then(|f| f.metadata().ok()).is_none_or(|m| !(1..=16 * 1024 * 1024).contains(&m.len())) {
        return Err("请提供 16 MiB 以内的非空图片".into());
    }
    request["trustedInput"] = serde_json::json!(path);
    request["trustedReviewModel"] = Value::String(model);
    Ok(guards)
}

fn review_pixels(result: &Value, encoded: &Value) -> Result<String, String> {
    let data = encoded.as_str().filter(|s| s.len() <= 1_933_336).ok_or(BAD_FRAME)?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| BAD_FRAME)?;
    let image = &result["image"];
    let media = image["mediaType"].as_str().ok_or(BAD_FRAME)?;
    if result["imageCount"] != 1 || bytes.len() > 1_450_000 || bytes.len() != image["bytes"].as_u64().ok_or(BAD_FRAME)? as usize
        || image["attachmentId"] != format!("sha256:{}", hex::encode(Sha256::digest(&bytes)))
        || !matches!(media, "image/png" | "image/jpeg" | "image/webp")
    {
        return Err(BAD_FRAME.into());
    }
    let url = format!("data:{media};base64,{data}");
    if !super::valid_viewport_image(&url) {
        return Err(BAD_FRAME.into());
    }
    Ok(url)
}
fn images_from_files(result: &Value) -> Result<Vec<String>, String> {
    let limit = batch_limit(result["nativeTool"].as_str().unwrap_or_default());
    let files = result["files"]
        .as_array()
        .filter(|files| !files.is_empty() && files.len() <= limit)
        .ok_or("原生文档渲染缺少页图回执")?;
    let mut images = Vec::new();
    for file in files {
        let path = crate::commands::chat_files::preview::paths::absolute(Path::new(
            file["path"].as_str().ok_or(BAD_FRAME)?,
        ))?;
        if !path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("png"))
        {
            return Err("原生文档页格式不符".into());
        }
        let _held = crate::commands::chat_files::preview::paths::lock_directories(
            path.parent().ok_or(BAD_FRAME)?,
            false,
        )?;
        let mut source = crate::commands::chat_files::preview::paths::open_result_file(&path)?;
        let mut bytes = Vec::new();
        Read::by_ref(&mut source)
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "原生文档页读取失败")?;
        if bytes.len() > 16 * 1024 * 1024 {
            return Err("原生文档页超过读取容量".into());
        }
        images.push(encode_png(bytes, files.len())?);
    }
    Ok(images)
}
fn store(book: &Turns, binding: &Binding, images: Vec<String>) -> Result<(), String> {
    if images.is_empty() || images.len() > batch_limit(&binding.tool) {
        return Err(BAD_FRAME.into());
    }
    let uri_bytes = images.iter().map(String::len).sum::<usize>();
    book.scoped(&binding.session, &binding.run, |live| {
        if live.runtime.as_ref().and_then(|runtime| runtime["accountId"].as_str()) != Some(binding.account.as_str())
            || !match live.pending.get(&(binding.round,binding.call.clone())) {
                Some(Some(ObservationTarget::Document {input,args_hash})) => binding.tool=="document_render" && input==&binding.input && args_hash==&binding.args_hash,
                Some(Some(ObservationTarget::NativeFile {name,input,args_hash})) => name==&binding.tool && input==&binding.input && args_hash==&binding.args_hash,
                _ => false,
            }
            || live.document_observations.contains_key(&binding.call) { return Err(NOT_PENDING.into()); }
        // A parallel tool may have taken its pixels before deliver() charges
        // them. Reserve all undelivered observations under this same lock.
        let mut remaining = super::MAX_DOCUMENT_IMAGES.saturating_sub(live.document_image_count);
        let mut bytes_left = super::MAX_DOCUMENT_IMAGE_BYTES.saturating_sub(live.document_image_bytes);
        for capture in live.document_observations.values() {
            remaining = remaining.saturating_sub(capture.hashes.len());
            bytes_left = bytes_left.saturating_sub(capture.uri_bytes);
        }
        if remaining == 0 || bytes_left == 0 {
            return Err("本轮视觉读取容量已用完，请依据已有预览继续".into());
        }
        if images.len() > remaining || uri_bytes > bytes_left {
            return Err(format!(
                "本轮视觉读取还可用 {remaining} 张、{bytes_left} 字节（编码后）。请减少图片数量、缩小图片，或依据已有预览继续。"
            ));
        }
        let hashes = images.iter().map(|image| hash(image)).collect();
        live.document_observations.insert(binding.call.clone(), Capture {
            images: Some(images), hashes, uri_bytes, tool: binding.tool.clone(),
        });
        Ok(())
    })
}
pub(crate) async fn record(
    app: &AppHandle,
    binding: Option<Binding>,
    result: &mut Value,
) -> Result<(), String> {
    let encoded = result.as_object_mut().and_then(|o| o.remove("nativeObservation"));
    let Some(binding) = binding else {
        return Ok(());
    };
    if result["source"] != "dsh-native"
        || result["nativeTool"] != binding.tool
        || result["operation"] != expected_operation(&binding.tool)
        || result["sourceInput"] != binding.input
    {
        return Err("原生文档渲染回执与请求不符".into());
    }
    let images = if is_image_review(&binding.tool) {
        let pixels = review_pixels(result, &encoded.ok_or(BAD_FRAME)?)?;
        result["width"] = result["image"]["width"].clone();
        result["height"] = result["image"]["height"].clone();
        vec![pixels]
    } else {
        if binding.tool != "document_render" && result["imageCount"] == 0 { return Ok(()); }
        let source = result.clone();
        tauri::async_runtime::spawn_blocking(move || images_from_files(&source))
            .await
            .map_err(|_| "原生文档页读取未完成")??
    };
    if result["imageCount"].as_u64() != Some(images.len() as u64) {
        return Err("原生文档页数量不符".into());
    }
    if !crate::commands::license::cached_cloud_account_key_matches(&binding.account) {
        return Err("钱包账户已切换，文档页读取已停止".into());
    }
    store(&turns(app), &binding, images)
}
pub(super) fn matches(
    capture: Option<&Capture>,
    urls: &[String],
    output: &Value,
    input: &str,
) -> bool {
    capture.is_some_and(|capture| {
        capture.hashes.len() == urls.len()
            && capture
                .hashes
                .iter()
                .zip(urls)
                .all(|(expected, actual)| *expected == hash(actual))
            && output["nativeTool"]==capture.tool && output["operation"]==expected_operation(&capture.tool)
    }) && output["source"] == "dsh-native"
        && output["sourceInput"] == input
        && output["imageCount"].as_u64() == Some(urls.len() as u64)
}
fn expected_operation(tool: &str) -> &'static str {
    match tool {"inspect_cad"=>"cad_inspect","read_media"=>"media_read","read_image"|"view_image"=>"image_view",_=>"render"}
}
fn take(book: &Turns, account: &str, session: &str, call: &str) -> Result<Vec<String>, String> {
    let mut ledger = book.0.lock().map_err(|_| STOPPED)?;
    let live = ledger
        .active
        .values_mut()
        .find(|live| live.session == session)
        .ok_or(NOT_PENDING)?;
    if *live.cancel.borrow()
        || live
            .runtime
            .as_ref()
            .and_then(|runtime| runtime["accountId"].as_str())
            != Some(account)
        || !live.pending.keys().any(|(_, id)| id == call)
    {
        return Err(NOT_PENDING.into());
    }
    live.document_observations
        .get_mut(call)
        .and_then(|capture| capture.images.take())
        .ok_or_else(|| NOT_PENDING.into())
}
#[tauri::command]
pub async fn desktop_runtime_document_observation(
    window: WebviewWindow,
    app: AppHandle,
    conversation_id: String,
    call_id: String,
) -> Result<Vec<String>, String> {
    super::super::validate_session(&window, &conversation_id)?;
    let account = super::super::automation_account_key(&app).await?;
    let images = take(&turns(&app), &account, &conversation_id, &call_id)?;
    if !crate::commands::license::cached_cloud_account_key_matches(&account) {
        return Err("钱包账户已切换，文档页读取已停止".into());
    }
    Ok(images)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn media_contact_sheets_authorize_only_the_four_native_observation_files() {
        let directory = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        for index in 0..4 {
            let path = directory.path().join(format!("sheet-{index}.png"));
            let image = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
                16, 16, image::Rgb([index * 60, 40, 90]),
            ));
            image.save_with_format(&path, ImageFormat::Png).unwrap();
            files.push(json!({"path":path,"mediaType":"image/png"}));
        }
        // The richer metadata must never turn individual frame paths into extra
        // authorized image reads or silently increase the per-call image budget.
        let mut receipt = json!({"nativeTool":"read_media","files":files,"imageCount":4,
            "sampling":{"mode":"editing","frameCount":16,"observationImageCount":4},
            "frames":(0..16).map(|index| json!({"timestampSeconds":index,
                "path":directory.path().join(format!("not-authorized-{index}.png"))})).collect::<Vec<_>>()});
        let images = images_from_files(&receipt).unwrap();
        assert_eq!(images.len(), 4);
        assert_ne!(images[0], images[3]);
        receipt["files"].as_array_mut().unwrap().push(files[0].clone());
        assert!(images_from_files(&receipt).is_err());
    }
    #[test]
    fn file_captures_bind_the_exact_tool_and_original_arguments() {
        for (tool, operation) in [("inspect_cad", "cad_inspect"), ("read_media", "media_read"), ("read_image", "image_view"), ("view_image", "image_view")] {
            let book = Turns::default();
            let account = "a".repeat(64);
            let mut turn = book.begin_with_runtime("conversation", "native-file-capture",
                Some(json!({"accountId":account}))).unwrap();
            let args = if tool == "read_media" { json!({"input":"attachment-id","startSeconds":120,"frameCount":1}) }
                else if tool == "read_image" { json!({"file_path":"attachment-id"}) }
                else { json!({"input":"attachment-id"}) };
            book.scoped(&turn.session, &turn.id, |live| {
                live.pending.insert((1, "inspect".into()), super::super::observation_target(tool, &args.to_string()));
                Ok(())
            }).unwrap();
            let mut altered = args.clone();
            altered[if tool == "read_image" { "file_path" } else { "input" }] = json!("different-attachment");
            assert!(bind(&book, "conversation", 1, "inspect", &altered).is_err());
            let binding = bind(&book, "conversation", 1, "inspect", &args).unwrap().unwrap();
            assert_eq!(binding.tool, tool);
            let mut png = Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(2, 2).write_to(&mut png, ImageFormat::Png).unwrap();
            let uri = encode_png(png.into_inner(), 1).unwrap();
            if is_image_review(tool) {
                assert!(store(&book, &binding, vec![uri.clone(), uri.clone()]).is_err());
            }
            store(&book, &binding, vec![uri]).unwrap();
            let urls = take(&book, &account, "conversation", "inspect").unwrap();
            let output = json!({"source":"dsh-native","nativeTool":tool,"operation":operation,"sourceInput":"attachment-id","imageCount":1});
            book.scoped(&turn.session, &turn.id, |live| {
                let capture = live.document_observations.get("inspect");
                assert!(matches(capture, &urls, &output, "attachment-id"));
                let mut forged = output.clone();
                forged["nativeTool"] = json!("document_render");
                assert!(!matches(capture, &urls, &forged, "attachment-id"));
                Ok(())
            }).unwrap();
            book.deliver(&turn.session, &turn.id, super::super::ToolReply {
                round:1,call_id:"inspect".into(),is_error:false,outcome:None,output,observation_images:urls,
            }).unwrap();
            assert_eq!(turn.replies.try_recv().unwrap().observation_images.len(), 1);
            assert!(take(&book, &account, "conversation", "inspect").is_err());
        }
    }
    #[test]
    #[cfg(windows)]
    fn workspace_preview_reads_older_regular_images_and_matches_sdk_digest() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let input = "预览 01.png";
        let path = root.join(input);
        let mut data = Cursor::new(Vec::new());
        let image = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(8, 4, image::Rgb([23, 54, 182])));
        image.write_to(&mut data, ImageFormat::Png).unwrap();
        let bytes = data.into_inner();
        std::fs::write(&path, &bytes).unwrap();
        std::fs::File::options().write(true).open(&path).unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000)).unwrap();
        let (pinned, guards) = workspace_image(&root, input, &[]).unwrap();
        assert_eq!(pinned.canonicalize().unwrap(), path);
        assert!(guards.len() >= 2);
        drop(guards);
        let data = json!(base64::engine::general_purpose::STANDARD.encode(&bytes));
        let mut receipt = json!({"imageCount":1,"image":{"mediaType":"image/png","bytes":bytes.len(),
            "attachmentId":format!("sha256:{}",hex::encode(Sha256::digest(&bytes)))}});
        let url = review_pixels(&receipt, &data).unwrap();
        let decoded = base64::engine::general_purpose::STANDARD.decode(url.split_once(',').unwrap().1).unwrap();
        assert_eq!(decoded, bytes);
        assert!(review_pixels(&receipt, &json!("forged")).is_err());
        receipt["image"]["attachmentId"] = json!("forged");
        assert!(review_pixels(&receipt, &data).is_err());
        let absolute = crate::display_local_path(&path).to_ascii_uppercase().replace('\\', "/");
        assert!(workspace_image(&root, &absolute, &[]).is_some());
        assert!(workspace_image(&root, "./预览 01.png", &[]).is_some());
        for bad in ["../private.png", r"\\server\share\x.png", "AppData/private.png", "a.png:stream", ".private/hidden.png"] {
            assert!(workspace_image(&root, bad, &[]).is_none());
        }
        std::fs::hard_link(&path, root.join("alias.png")).unwrap();
        assert!(workspace_image(&root, "alias.png", &[]).is_none());
    }

    #[test]
    #[cfg(windows)]
    fn previous_workspace_images_follow_the_account_and_conversation_not_a_parent_project() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("private");
        let workspace = |owner: char, session: &str| super::super::authoring_directory_in(
            app.clone(), &owner.to_string().repeat(64), session,
        ).unwrap();
        let work = workspace('a', "chat-1");
        let image = work.join("preview.png");
        std::fs::write(&image, b"workspace file").unwrap();
        let input = crate::display_local_path(&image);
        let next_turn = workspace('a', "chat-1");
        assert!(workspace_image(&next_turn, &input, &[]).is_some());
        assert!(workspace_image(&next_turn, "preview.png", &[]).is_some());
        for other in [workspace('a', "chat-2"), workspace('b', "chat-1")] {
            assert!(workspace_image(&other, &input, &[]).is_none());
            assert!(workspace_image(&other, "preview.png", &[]).is_none());
        }
        let results = temp.path().join("saved");
        std::fs::create_dir(&results).unwrap();
        std::fs::write(results.join("other.png"), b"private").unwrap();
        std::fs::write(temp.path().join("public.png"), b"project").unwrap();
        let excluded = [app, results];
        assert!(workspace_image(temp.path(), &input, &excluded).is_none());
        assert!(workspace_image(temp.path(), "saved/other.png", &excluded).is_none());
        assert!(workspace_image(temp.path(), "public.png", &excluded).is_some());
    }
    #[test]
    fn capture_binds_arguments_account_one_use_and_exact_native_pixels() {
        let book = Turns::default();
        let account = "a".repeat(64);
        let turn = book
            .begin_with_runtime(
                "conversation",
                "document-native-test",
                Some(json!({"accountId":account})),
            )
            .unwrap();
        let args = json!({"input":"report.pptx","pages":[1]});
        book.scoped(&turn.session, &turn.id, |live| {
            live.pending.insert(
                (1, "render".into()),
                Some(ObservationTarget::Document {
                    input: "report.pptx".into(),
                    args_hash: context::hash_json(&args),
                }),
            );
            Ok(())
        })
        .unwrap();
        assert!(bind(
            &book,
            "conversation",
            1,
            "render",
            &json!({"input":"other.pptx"})
        )
        .is_err());
        let binding = bind(&book, "conversation", 1, "render", &args)
            .unwrap()
            .unwrap();
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let uri = encode_png(png.into_inner(), 1).unwrap();
        store(&book, &binding, vec![uri.clone()]).unwrap();
        assert!(take(&book, &"b".repeat(64), "conversation", "render").is_err());
        assert_eq!(
            take(&book, &account, "conversation", "render").unwrap(),
            [uri.clone()]
        );
        assert!(take(&book, &account, "conversation", "render").is_err());
        let output = json!({"source":"dsh-native","nativeTool":"document_render","operation":"render","sourceInput":"report.pptx","imageCount":1});
        book.scoped(&turn.session, &turn.id, |live| {
            assert!(matches(
                live.document_observations.get("render"),
                &[uri.clone()],
                &output,
                "report.pptx"
            ));
            assert!(!matches(
                live.document_observations.get("render"),
                &[format!("{uri}x")],
                &output,
                "report.pptx"
            ));
            Ok(())
        })
        .unwrap();
        assert!(encode_png(b"fake png".to_vec(), 1).is_err());
    }

    #[test]
    fn oversized_document_batch_is_recoverable_with_an_image_in_flight() {
        use super::super::{observation_target, ToolReply, MAX_DOCUMENT_IMAGES, MAX_DOCUMENT_IMAGE_BYTES};
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2).write_to(&mut png, ImageFormat::Png).unwrap();
        let uri = encode_png(png.into_inner(), 1).unwrap();
        for (count, bytes) in [(MAX_DOCUMENT_IMAGES - 3, 0), (0, MAX_DOCUMENT_IMAGE_BYTES - 3 * uri.len())] {
            let book = Turns::default();
            let account = "a".repeat(64);
            let mut turn = book.begin_with_runtime("conversation", "document-budget",
                Some(json!({"accountId":account}))).unwrap();
            let request = |call: &str, tool: &str, args: Value| {
                book.scoped(&turn.session, &turn.id, |live| {
                    live.pending.insert((1, call.into()), observation_target(tool, &args.to_string()));
                    Ok(())
                }).unwrap();
                bind(&book, "conversation", 1, call, &args).unwrap().unwrap()
            };
            book.scoped(&turn.session, &turn.id, |live| {
                live.document_image_count = count;
                live.document_image_bytes = bytes;
                Ok(())
            }).unwrap();
            let single = request("image", "read_image", json!({"file_path":"preview.png"}));
            store(&book, &single, vec![uri.clone()]).unwrap();
            let in_flight = take(&book, &account, "conversation", "image").unwrap();

            let large = request("large", "document_render", json!({"input":"deck.pptx","pages":[1,2,3]}));
            let error = store(&book, &large, vec![uri.clone(); 3]).unwrap_err();
            assert!(error.contains("减少图片数量"));
            assert!(take(&book, &account, "conversation", "large").is_err());
            book.deliver(&turn.session, &turn.id, ToolReply {
                round: 1, call_id: "large".into(), is_error: true, outcome: None,
                output: json!({"error":error}), observation_images: vec![],
            }).unwrap();
            assert!(turn.replies.try_recv().unwrap().is_error);

            let small = request("small", "document_render", json!({"input":"deck.pptx","pages":[1,2]}));
            store(&book, &small, vec![uri.clone(); 2]).unwrap();
            let pages = take(&book, &account, "conversation", "small").unwrap();
            for (binding, urls) in [(small, pages), (single, in_flight)] {
                book.deliver(&turn.session, &turn.id, ToolReply {
                    round: 1, call_id: binding.call, is_error: false, outcome: None,
                    output: json!({"source":"dsh-native","nativeTool":binding.tool,
                        "operation":expected_operation(&binding.tool),"sourceInput":binding.input,"imageCount":urls.len()}),
                    observation_images: urls,
                }).unwrap();
                assert!(!turn.replies.try_recv().unwrap().is_error);
            }
            let cad = request("cad", "inspect_cad", json!({"input":"scene.3dm"}));
            assert!(store(&book, &cad, vec![uri.clone()]).unwrap_err().contains("已用完"));
            book.scoped(&turn.session, &turn.id, |live| {
                assert_eq!(live.document_image_count, count + 3);
                assert_eq!(live.document_image_bytes, bytes + 3 * uri.len());
                assert!(live.document_observations.is_empty());
                Ok(())
            }).unwrap();
        }
    }

    #[test]
    fn twenty_page_handoff_uses_native_pixels_and_rejects_forgery_and_late_capture() {
        let directory = tempfile::tempdir().unwrap();
        let pages = (1u8..=20).collect::<Vec<_>>();
        let files = pages.iter().map(|index| {
            let path = directory.path().join(format!("page-{index}.png"));
            let image = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
                16, 16, image::Rgb([*index, 40, 90]),
            ));
            image.save_with_format(&path, ImageFormat::Png).unwrap();
            json!({"path":path,"mediaType":"image/png"})
        }).collect::<Vec<_>>();
        let mut receipt = json!({"nativeTool":"document_render","files":files,"imageCount":20});
        let images = images_from_files(&receipt).unwrap();
        assert_eq!(images.len(), 20);
        assert_ne!(images[0], images[19]);
        receipt["files"].as_array_mut().unwrap().push(files[0].clone());
        assert!(images_from_files(&receipt).is_err());
        for forged in [false, true] {
            let book = Turns::default();
            let account = "a".repeat(64);
            let mut turn = book.begin_with_runtime("conversation", "document-twenty-page",
                Some(json!({"accountId":account}))).unwrap();
            let args = json!({"input":"slides.pptx","pages":pages});
            book.scoped(&turn.session, &turn.id, |live| {
                live.pending.insert((1,"render".into()), super::super::observation_target("document_render", &args.to_string()));
                Ok(())
            }).unwrap();
            let binding = bind(&book,"conversation",1,"render",&args).unwrap().unwrap();
            assert!(store(&book,&binding,vec![images[0].clone();21]).is_err());
            store(&book,&binding,images.clone()).unwrap();
            let mut urls = take(&book,&account,"conversation","render").unwrap();
            if forged { urls[19].push('x'); }
            let result = book.deliver(&turn.session,&turn.id,super::super::ToolReply {
                round:1,call_id:"render".into(),is_error:false,outcome:None,
                output:json!({"source":"dsh-native","nativeTool":"document_render","operation":"render","sourceInput":"slides.pptx","imageCount":20}),
                observation_images:urls,
            });
            assert_eq!(result.is_ok(),!forged);
            if !forged {
                assert_eq!(turn.replies.try_recv().unwrap().observation_images.len(),20);
                assert!(take(&book,&account,"conversation","render").is_err());
                book.stop(&turn.session,&turn.id).unwrap();
            }
            assert!(store(&book,&binding,images.clone()).is_err());
        }
    }
}
