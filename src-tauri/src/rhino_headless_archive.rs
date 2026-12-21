use super::windows_host::{execute_with_timeout, installed_system, use_plugin, worker_path};
use crate::commands::chat_files::preview::paths;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{fs::File, io::Write, path::Path, time::Duration};
use tauri::{AppHandle, Manager};

#[path = "rhino_studio.rs"]
mod studio;
pub(crate) use studio::render_studio;

const PREVIEW: &[u8] = br#"{"jsonrpc":"2.0","id":1,"method":"drawer/previewArchive"}"#;
// Use a distinct method so an older worker cannot return a wireframe as a render.
const RENDER: &[u8] = br#"{"jsonrpc":"2.0","id":1,"method":"drawer/renderArchive"}"#;
const INVENTORY: &[u8] = br#"{"jsonrpc":"2.0","id":1,"method":"drawer/previewInventory"}"#;
const PREPARE: &[u8] = br#"{"jsonrpc":"2.0","id":1,"method":"drawer/preparePluginPreview"}"#;

pub(crate) fn prefer_rhino9(bytes: &[u8]) -> bool {
    let version = bytes
        .get(24..32)
        .and_then(|v| std::str::from_utf8(v).ok())
        .and_then(|v| v.trim().parse::<u32>().ok())
        .unwrap_or_default();
    installed_system(9).is_some() && (version >= 90 || installed_system(8).is_none())
}

fn decode_png(value: &Value) -> Result<Vec<u8>, String> {
    STANDARD
        .decode(value.as_str().ok_or("Rhino 预览结果无效")?)
        .map_err(|_| "Rhino 预览图像编码无效".into())
}

fn matching_inventories(first: &Value, second: &Value) -> bool {
    first.as_str().is_some_and(|s| {
        s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) && first == second
    })
}

// Some Rhino 9 builds can read a Brep but fail to create a render mesh.
// Compare the full inventory first. Never convert, save, or rebind a document.
fn compatible_preview(
    dir: &Path,
    request: &[u8],
    primary: (&Path, &Path),
    alternate: (&Path, &Path),
) -> Result<Vec<u8>, String> {
    use std::os::windows::fs::OpenOptionsExt;
    let _snapshot = File::options()
        .read(true)
        .share_mode(winapi::um::winnt::FILE_SHARE_READ)
        .open(dir.join("snapshot.3dm"))
        .map_err(|e| format!("无法锁定预览快照：{e}"))?;
    let inspect = |(worker, system): (&Path, &Path)| {
        execute_with_timeout(worker, system, dir, INVENTORY, Duration::from_secs(20))
    };
    if !matching_inventories(&inspect(primary)?, &inspect(alternate)?) {
        return Err("两个 Rhino 版本读出的模型不一致，已停止跨版本预览。".into());
    }
    let png = execute_with_timeout(alternate.0, alternate.1, dir, request, Duration::from_secs(75))?;
    decode_png(&png)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_two_matching_preview_inventories() {
        let digest = json!("A1".repeat(32));
        assert!(matching_inventories(&digest, &digest));
        assert!(!matching_inventories(&digest, &json!("B2".repeat(32))));
        for invalid in [Value::Null, json!(""), json!("invalid"), json!("z".repeat(64)), json!({})] {
            assert!(!matching_inventories(&invalid, &invalid));
        }
    }

    #[test]
    #[ignore = "requires installed Rhino 8 and 9 and a test 3DM directory"]
    fn compatible_preview_from_real_workers() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/rhino-headless");
        let worker = |v: &str| root.join(v).join("InspirationDrawer.Rhino.Headless.exe");
        let source = std::env::var_os("DRAWER_CROSS_PREVIEW_DIR").unwrap();
        let temp = tempfile::tempdir().unwrap();
        let model = temp.path().join("snapshot.3dm");
        std::fs::copy(Path::new(&source).join("snapshot.3dm"), &model).unwrap();
        let bytes = std::fs::read(&model).unwrap();
        let (w9, s9) = (worker("9"), installed_system(9).unwrap());
        let (w8, s8) = (worker("8"), installed_system(8).unwrap());
        for request in [RENDER, PREVIEW] {
            let data = compatible_preview(temp.path(), request, (&w9, &s9), (&w8, &s8)).unwrap();
            assert!(data.starts_with(b"\x89PNG\r\n\x1a\n"));
            assert!(resvg::tiny_skia::Pixmap::decode_png(&data).is_ok());
            assert_eq!(std::fs::read(&model).unwrap(), bytes);
        }
    }
}

pub(crate) fn render_archive(
    app: &AppHandle,
    dir: &Path,
    use_nine: bool,
    rendered: bool,
) -> Result<Vec<u8>, String> {
    let majors: &[u8] = if use_nine { &[9] } else { &[8, 9] };
    let mut failures = Vec::new();
    for &major in majors {
        let Some(system) = installed_system(major) else {
            continue;
        };
        let worker = match worker_path(app, major) {
            Ok(worker) => worker,
            Err(error) => {
                failures.push(error);
                continue;
            }
        };
        let seconds = if major == 9 { 20 } else { 75 };
        let request = if rendered { RENDER } else { PREVIEW };
        match execute_with_timeout(&worker, &system, dir, request, Duration::from_secs(seconds)) {
            Ok(data) => return decode_png(&data),
            Err(error) => failures.push(format!("Rhino {major} 独立内核：{error}")),
        }
        if use_nine && major == 9 {
            if let (Some(system8), Ok(worker8)) = (installed_system(8), worker_path(app, 8)) {
                match compatible_preview(dir, request, (&worker, &system), (&worker8, &system8)) {
                    Ok(png) => return Ok(png),
                    Err(error) => failures.push(format!("Rhino 8 兼容预览：{error}")),
                }
            }
        }
        if major == 9 && !rendered {
            match plugin_preview(app, &worker, &system, dir) {
                Ok(png) => return Ok(png),
                Err(error) => failures.push(format!("Rhino 9 后台插件：{error}")),
            }
        }
    }
    if failures.is_empty() {
        return Err("生成模型预览需要本机 Rhino 8 或 9。".into());
    }
    Err(failures.join("\n"))
}

fn plugin_preview(
    app: &AppHandle,
    worker: &Path,
    system: &Path,
    dir: &Path,
) -> Result<Vec<u8>, String> {
    // Discover only authenticated local hosts. Prefer the existing hidden process.
    // The backgroundModel route opens a separate headless document in either host.
    let connections = crate::rhino_beta::rhino_background_connections()?;
    let instance = connections
        .iter()
        .filter(|c| {
            c["backgroundRhinoMajor"].as_u64() == Some(9) && c["processId"].as_u64().is_some()
        })
        .max_by_key(|c| c["backgroundOnly"].as_bool() == Some(true))
        .and_then(|c| c["instanceId"].as_str())
        .ok_or("没有已连接的 Rhino 9 后台插件。")?;

    // A fresh reader extracts only geometry the installed plugin can render in
    // full. Never pass the original path or archive bytes over the transport.
    execute_with_timeout(worker, system, dir, PREPARE, Duration::from_secs(15))?;
    let checkpoint = paths::snapshot(&dir.join("plugin-preview.3dm"), 128 * 1024 * 1024)?;
    // Ask the authenticated kernel for its own profile before staging another
    // document. This reserved context never contains a user's geometry.
    let context = tauri::async_runtime::block_on(use_plugin(instance, 9, "rhino-preview-root", "locator", "context", &json!({})))?;
    let roaming = app.path().data_dir().map_err(|e| e.to_string())?;
    let locator = super::revision::plugin_workspace(context["nativeWorkspaceDirectory"].as_str().map(Path::new),
        &roaming, "rhino-preview-root", "locator")?;
    let root = locator.ancestors().nth(3).ok_or("Rhino 预览目录无效")?;
    let _root = paths::lock_directories(root, true)?;
    let scratch = tempfile::Builder::new()
        .prefix("rhino-preview-")
        .rand_bytes(24)
        .tempdir_in(root)
        .map_err(|e| e.to_string())?;
    let workspace = scratch.path().join("rhino").join("archive");
    let _dirs = paths::lock_directories(&workspace, true)?;
    File::create_new(workspace.join("working.3dm"))
        .and_then(|mut file| file.write_all(&checkpoint))
        .map_err(|e| format!("写入后台几何快照失败：{e}"))?;
    drop(checkpoint);
    let conversation = scratch
        .path()
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("无效的临时工作区")?;
    let reply = tauri::async_runtime::block_on(async {
        tokio::time::timeout(
            Duration::from_secs(30),
            use_plugin(instance, 9, conversation, "archive", "preview", &json!({})),
        )
        .await
        .map_err(|_| "后台归档预览超时")?
    })?;
    if reply["mimeType"] != "image/png" {
        return Err("后台插件未返回 PNG 预览。".into());
    }
    decode_png(&reply["data"])
}
