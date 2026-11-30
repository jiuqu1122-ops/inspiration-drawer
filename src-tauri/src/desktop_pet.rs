use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LABEL: &str = "desktop-pet";
const MAX_ANIMATION_URL: usize = 5_592_440;

#[derive(Clone, Deserialize, Serialize)]
struct PetMotion {
    url: String,
    frames: u16,
    columns: u16,
    fps: u8,
}

impl PetMotion {
    fn valid(&self) -> bool {
        self.url.len() <= MAX_ANIMATION_URL
            && ["data:image/png;base64,", "data:image/gif;base64,", "data:image/webp;base64,"]
                .iter()
                .filter_map(|prefix| self.url.strip_prefix(prefix))
                .any(|data| !data.is_empty() && data.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || b"+/=".contains(&byte)
                }))
            && (1..=1024).contains(&self.frames)
            && (1..=self.frames).contains(&self.columns)
            && (1..=60).contains(&self.fps)
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct DesktopPet {
    provider: Option<String>,
    label: String,
    width: u16,
    height: u16,
    idle: Option<PetMotion>,
    active: Option<PetMotion>,
}

#[derive(Default)]
pub struct DesktopPetState(Mutex<Option<DesktopPet>>);

#[derive(Serialize)]
pub struct DesktopPetStatus {
    provider: Option<String>,
    label: String,
}

fn check_window(window: &WebviewWindow, accepted: &[&str]) -> Result<(), String> {
    if accepted.contains(&window.label()) {
        Ok(())
    } else {
        Err("无效的桌宠窗口请求".into())
    }
}

fn window_error(error: tauri::Error) -> String {
    error.to_string()
}

#[tauri::command]
pub async fn desktop_pet_show(
    origin: WebviewWindow,
    app: AppHandle,
    state: State<'_, DesktopPetState>,
    pet: DesktopPet,
) -> Result<(), String> {
    check_window(&origin, &["main"])?;
    if !(48..=320).contains(&pet.width)
        || !(48..=320).contains(&pet.height)
        || pet.label.trim().is_empty()
        || pet.label.chars().count() > 50
        || pet.provider.as_ref().is_some_and(|provider| provider.is_empty() || provider.len() > 214)
        || pet.provider.is_some() != pet.idle.is_some()
        || pet.idle.iter().chain(&pet.active).any(|motion| !motion.valid())
    {
        return Err("桌宠配置无效".into());
    }
    let width = f64::from(pet.width);
    let height = f64::from(pet.height);
    let window = match app.get_webview_window(LABEL) {
        Some(window) => window,
        None => {
            let mut builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("desktop-pet.html".into()))
                .title("桌宠")
                .inner_size(width, height)
                .resizable(false)
                .transparent(true)
                .decorations(false)
                .shadow(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .focused(false)
                .visible(false)
                .disable_drag_drop_handler();
            if let Some(monitor) = app.primary_monitor().map_err(window_error)? {
                let area = monitor.work_area();
                let scale = monitor.scale_factor();
                let x = f64::from(area.position.x) / scale + (f64::from(area.size.width) / scale - width - 24.0).max(0.0);
                let y = f64::from(area.position.y) / scale + (f64::from(area.size.height) / scale - height - 24.0).max(0.0);
                builder = builder.position(x, y);
            }
            builder.build().map_err(window_error)?
        }
    };
    window.set_size(LogicalSize::new(width, height)).map_err(window_error)?;
    *state.0.lock().map_err(|_| "读取桌宠状态失败")? = Some(pet);
    window.emit("desktop-pet-changed", ()).map_err(window_error)?;
    window.show().map_err(window_error)
}

#[tauri::command]
pub fn desktop_pet_status(
    origin: WebviewWindow,
    state: State<'_, DesktopPetState>,
) -> Result<Option<DesktopPetStatus>, String> {
    check_window(&origin, &["main"])?;
    Ok(state.0.lock().map_err(|_| "读取桌宠状态失败")?.as_ref().map(|pet| DesktopPetStatus {
        provider: pet.provider.clone(),
        label: pet.label.clone(),
    }))
}

#[tauri::command]
pub fn desktop_pet_get(
    origin: WebviewWindow,
    state: State<'_, DesktopPetState>,
) -> Result<Option<DesktopPet>, String> {
    check_window(&origin, &[LABEL])?;
    Ok(state.0.lock().map_err(|_| "读取桌宠状态失败")?.clone())
}

#[tauri::command]
pub fn desktop_pet_hide(
    origin: WebviewWindow,
    app: AppHandle,
    state: State<'_, DesktopPetState>,
    expected_provider: Option<String>,
) -> Result<(), String> {
    check_window(&origin, &["main", LABEL])?;
    {
        let mut current = state.0.lock().map_err(|_| "读取桌宠状态失败")?;
        if let Some(expected) = expected_provider.as_ref() {
            if current.as_ref().and_then(|pet| pet.provider.as_ref()) != Some(expected) {
                return Ok(());
            }
        }
        *current = None;
    }
    if let Some(window) = app.get_webview_window(LABEL) {
        window.hide().map_err(window_error)?;
        window.emit("desktop-pet-changed", ()).map_err(window_error)?;
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.emit("desktop-pet-hidden", ());
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_pet_drag(origin: WebviewWindow) -> Result<(), String> {
    check_window(&origin, &[LABEL])?;
    origin.start_dragging().map_err(window_error)
}
