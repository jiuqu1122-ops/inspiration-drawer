use std::sync::Mutex;
use tauri::{Emitter, Manager};

const OPEN_CANVAS_FLAG: &str = "--notification-open-canvas";
const OPEN_CANVAS_EVENT: &str = "notification-open-canvas";
static PENDING_CANVAS: Mutex<Option<String>> = Mutex::new(None);

fn canvas_protocol(identifier: &str) -> String {
    format!("{identifier}.canvas-notification")
}

fn valid_canvas_id(id: &str) -> bool {
    id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn canvas_activation_target<'a>(identifier: &str, args: &'a [String]) -> Option<&'a str> {
    let [_, flag, uri] = args else { return None };
    if flag != OPEN_CANVAS_FLAG {
        return None;
    }
    let prefix = format!("{}://open/", canvas_protocol(identifier));
    uri.strip_prefix(&prefix).filter(|id| valid_canvas_id(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_canvas_links_for_the_current_app() {
        let app = "com.inspirationdrawer.app";
        let target = |uri: &str| {
            let args = ["harness.exe", OPEN_CANVAS_FLAG, uri].map(str::to_owned);
            canvas_activation_target(app, &args).map(str::to_owned)
        };
        let prefix = format!("{}://open/", canvas_protocol(app));
        assert_eq!(
            target(&format!("{prefix}canvas-123")),
            Some("canvas-123".into())
        );
        assert_eq!(target(&prefix), Some(String::new()));
        assert_eq!(target(&format!("{prefix}../canvas-123")), None);
        assert_eq!(target("https://example.test/open/default"), None);
        assert_eq!(
            target("com.inspirationdrawer.other.canvas-notification://open/default"),
            None
        );
    }
}

pub fn queue_canvas_activation(app: &tauri::AppHandle, args: &[String]) -> bool {
    let Some(id) = canvas_activation_target(&app.config().identifier, args) else {
        return false;
    };
    if let Ok(mut pending) = PENDING_CANVAS.lock() {
        *pending = Some(id.to_owned());
    }
    let _ = app.emit_to("main", OPEN_CANVAS_EVENT, ());
    true
}

#[tauri::command]
pub fn take_canvas_notification_activation(window: tauri::WebviewWindow) -> Option<String> {
    if window.label() != "main" {
        return None;
    }
    PENDING_CANVAS.lock().ok()?.take()
}

#[tauri::command]
pub async fn show_system_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    canvas_id: Option<String>,
) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        show_windows_toast(&app, &title, &body, canvas_id.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?;

    #[cfg(not(windows))]
    {
        let _ = (app, title, body, canvas_id);
        Err("system notifications are only wired for Windows right now".to_string())
    }
}

#[cfg(windows)]
fn show_windows_toast(
    app: &tauri::AppHandle,
    title: &str,
    body: &str,
    canvas_id: Option<&str>,
) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::{fs, process::Command};

    fn ps_literal(value: &str) -> String {
        format!("'{}'", value.replace('\'', "''"))
    }

    let identifier = &app.config().identifier;
    let protocol = canvas_protocol(identifier);
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let icon = directory.join("harness-notification-icon.png");
    let icon_bytes = include_bytes!("../icons/128x128.png");
    if fs::read(&icon).ok().as_deref() != Some(icon_bytes.as_slice()) {
        fs::write(&icon, icon_bytes).map_err(|error| error.to_string())?;
    }
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let canvas_url = canvas_id
        .map(|id| {
            let target = if valid_canvas_id(id) { id } else { "" };
            format!("{protocol}://open/{target}")
        })
        .unwrap_or_default();
    let mut script = String::new();
    for (key, value) in [
        ("appId", format!("{identifier}.notifications")),
        ("protocol", protocol),
        ("activationFlag", OPEN_CANVAS_FLAG.to_owned()),
        ("exePath", exe.to_string_lossy().into_owned()),
        ("iconPath", icon.to_string_lossy().into_owned()),
        ("title", title.trim().chars().take(96).collect()),
        ("body", body.trim().chars().take(420).collect()),
        ("canvasUrl", canvas_url),
    ] {
        script.push_str(&format!("${key} = {}\n", ps_literal(&value)));
    }
    script.push_str(include_str!("windows_notification.ps1"));
    let encoded = STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    let output = crate::hide_console_window(&mut Command::new("powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_owned())
    }
}
