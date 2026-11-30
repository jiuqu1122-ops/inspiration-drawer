#[cfg(windows)]
#[path = "desktop_pet_keyboard.rs"]
mod keyboard;

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot::{self, Sender};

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
            && ["data:image/png;base64,", "data:image/gif;base64,", "data:image/webp;base64,", "data:video/webm;base64,"]
                .iter()
                .filter_map(|prefix| self.url.strip_prefix(prefix))
                .any(|data| !data.is_empty() && data.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || b"+/=".contains(&byte)
                }))
            && (self.frames == 1 || self.url.starts_with("data:image/png;base64,"))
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
    tap: Option<PetMotion>,
    drag: Option<PetMotion>,
    typing: Option<PetMotion>,
}

#[derive(Default)]
pub struct DesktopPetState {
    visibility: tokio::sync::Mutex<()>,
    pet: Mutex<Option<DesktopPet>>,
    #[cfg(windows)]
    keyboard: Mutex<Option<keyboard::KeyboardActivity>>,
    activity: Mutex<DesktopPetActivity>,
    turn: Mutex<Option<DesktopPetTurn>>,
}

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPetActivity {
    title: String,
    busy: bool,
    waiting: bool,
}

#[derive(Clone, Serialize)]
pub struct PetPrompt {
    id: String,
    text: String,
}

struct DesktopPetTurn {
    prompt: Option<PetPrompt>,
    id: String,
    answer: Sender<String>,
}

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
        || pet.idle.iter().chain(&pet.active).chain(&pet.tap).chain(&pet.drag).chain(&pet.typing).any(|motion| !motion.valid())
    {
        return Err("桌宠配置无效".into());
    }
    let _visibility = state.visibility.lock().await;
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
    *state.pet.lock().map_err(|_| "读取桌宠状态失败")? = Some(pet);
    window.emit("desktop-pet-changed", ()).map_err(window_error)?;
    window.show().map_err(window_error)?;
    #[cfg(windows)]
    {
        let mut keyboard = state.keyboard.lock().map_err(|_| "读取桌宠互动状态失败")?;
        if keyboard.is_none() {
            let target = window.clone();
            match keyboard::KeyboardActivity::start(move || { let _ = target.emit("desktop-pet-typing", ()); }) {
                Ok(listener) => *keyboard = Some(listener),
                Err(error) => eprintln!("Desktop pet keyboard activity: {error}"),
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_pet_status(
    origin: WebviewWindow,
    state: State<'_, DesktopPetState>,
) -> Result<Option<DesktopPetStatus>, String> {
    check_window(&origin, &["main"])?;
    Ok(state.pet.lock().map_err(|_| "读取桌宠状态失败")?.as_ref().map(|pet| DesktopPetStatus {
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
    Ok(state.pet.lock().map_err(|_| "读取桌宠状态失败")?.clone())
}

#[tauri::command]
pub async fn desktop_pet_hide(
    origin: WebviewWindow,
    app: AppHandle,
    state: State<'_, DesktopPetState>,
    expected_provider: Option<String>,
) -> Result<(), String> {
    check_window(&origin, &["main", LABEL])?;
    let _visibility = state.visibility.lock().await;
    {
        let mut current = state.pet.lock().map_err(|_| "读取桌宠状态失败")?;
        if let Some(expected) = expected_provider.as_ref() {
            if current.as_ref().and_then(|pet| pet.provider.as_ref()) != Some(expected) {
                return Ok(());
            }
        }
        #[cfg(windows)]
        state.keyboard.lock().map_err(|_| "读取桌宠互动状态失败")?.take();
        *current = None;
    }
    state.turn.lock().map_err(|_| "读取桌宠状态失败")?.take();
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

#[tauri::command]
pub fn desktop_pet_panel(origin: WebviewWindow, state: State<'_, DesktopPetState>, expanded: bool) -> Result<(), String> {
    check_window(&origin, &[LABEL])?;
    let (width, height) = {
        let pet = state.pet.lock().map_err(|_| "读取桌宠状态失败")?;
        let pet = pet.as_ref().ok_or("桌宠已隐藏")?;
        if expanded { (360.0, 500.0) } else { (f64::from(pet.width), f64::from(pet.height)) }
    };
    let position = origin.outer_position().map_err(window_error)?;
    origin.set_size(LogicalSize::new(width, height)).map_err(window_error)?;
    if let Some(monitor) = origin.current_monitor().map_err(window_error)? {
        let area = monitor.work_area();
        let size = origin.outer_size().map_err(window_error)?;
        let max_x = area.position.x.saturating_add(area.size.width.saturating_sub(size.width) as i32);
        let max_y = area.position.y.saturating_add(area.size.height.saturating_sub(size.height) as i32);
        origin.set_position(tauri::PhysicalPosition::new(
            position.x.clamp(area.position.x, max_x),
            position.y.clamp(area.position.y, max_y),
        )).map_err(window_error)?;
    }
    if expanded { origin.set_focus().map_err(window_error)?; }
    Ok(())
}

#[tauri::command]
pub fn desktop_pet_activity(
    origin: WebviewWindow, app: AppHandle, state: State<'_, DesktopPetState>, activity: Option<DesktopPetActivity>,
) -> Result<DesktopPetActivity, String> {
    let mut current = state.activity.lock().map_err(|_| "读取桌宠状态失败")?;
    if let Some(mut activity) = activity {
        check_window(&origin, &["main"])?;
        activity.title = activity.title.chars().take(100).collect();
        if *current != activity {
            *current = activity;
            if let Some(window) = app.get_webview_window(LABEL) {
                let _ = window.emit("desktop-pet-activity", &*current);
            }
        }
    } else {
        check_window(&origin, &[LABEL])?;
    }
    Ok(current.clone())
}

#[tauri::command]
pub fn desktop_pet_open_chat(origin: WebviewWindow, app: AppHandle) -> Result<(), String> {
    check_window(&origin, &[LABEL])?;
    let main = app.get_webview_window("main").ok_or("主聊天暂不可用")?;
    main.show().map_err(window_error)?;
    main.set_focus().map_err(window_error)?;
    main.emit("desktop-pet-open-chat", ()).map_err(window_error)
}

#[tauri::command]
pub async fn desktop_pet_send(
    origin: WebviewWindow, app: AppHandle, state: State<'_, DesktopPetState>, text: String,
) -> Result<String, String> {
    check_window(&origin, &[LABEL])?;
    let text = text.trim();
    if text.is_empty() || text.len() > 12_000 || text.contains('\0') { return Err("请输入有效的消息。".into()); }
    let main = app.get_webview_window("main").ok_or("主聊天暂不可用")?;
    static NEXT_PROMPT: AtomicU64 = AtomicU64::new(1);
    let id = NEXT_PROMPT.fetch_add(1, Ordering::Relaxed).to_string();
    let (answer, reply) = oneshot::channel();
    {
        let pet = state.pet.lock().map_err(|_| "读取桌宠状态失败")?;
        if pet.is_none() { return Err("桌宠已隐藏。".into()); }
        let mut current = state.turn.lock().map_err(|_| "读取桌宠状态失败")?;
        if current.is_some() { return Err("上一条消息正在处理。".into()); }
        *current = Some(DesktopPetTurn { prompt: Some(PetPrompt { id: id.clone(), text: text.into() }), id: id.clone(), answer });
    }
    let response = match main.emit("desktop-pet-chat-request", ()) {
        Ok(()) => tokio::time::timeout(std::time::Duration::from_secs(31 * 60), reply)
            .await.map_err(|_| "请到主聊天查看回复。".to_string())
            .and_then(|result| result.map_err(|_| "桌宠会话已关闭。".to_string())),
        Err(error) => Err(window_error(error)),
    };
    let mut current = state.turn.lock().map_err(|_| "读取桌宠状态失败")?;
    if current.as_ref().is_some_and(|turn| turn.id == id) { current.take(); }
    response
}

#[tauri::command]
pub fn desktop_pet_take_prompt(origin: WebviewWindow, state: State<'_, DesktopPetState>) -> Result<Option<PetPrompt>, String> {
    check_window(&origin, &["main"])?;
    Ok(state.turn.lock().map_err(|_| "读取桌宠状态失败")?.as_mut().and_then(|turn| turn.prompt.take()))
}

#[tauri::command]
pub fn desktop_pet_answer(origin: WebviewWindow, state: State<'_, DesktopPetState>, id: String, text: String) -> Result<(), String> {
    check_window(&origin, &["main"])?;
    let mut current = state.turn.lock().map_err(|_| "读取桌宠状态失败")?;
    if current.as_ref().is_some_and(|turn| turn.id == id && turn.prompt.is_none()) {
        if let Some(turn) = current.take() { let _ = turn.answer.send(text.chars().take(12_000).collect()); }
    }
    Ok(())
}
