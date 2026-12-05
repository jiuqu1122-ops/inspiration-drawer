use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

fn model_path(value: &str) -> Result<PathBuf, String> {
    let input = Path::new(value);
    if !input.is_absolute() || !matches!(value.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', b'/' | b'\\', ..]) || value[2..].contains(':') {
        return Err("需要本地模型文件的绝对路径".into());
    }
    let path = fs::canonicalize(input).map_err(|e| format!("找不到模型文件：{e}"))?;
    let ext = path.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase();
    if !path.is_file() || !matches!(ext.as_str(), "blend" | "3dm" | "step" | "stp" | "iges" | "igs" | "obj" | "fbx" | "stl" | "3mf" | "glb" | "gltf" | "c4d" | "skp" | "fcstd" | "usd" | "usda" | "usdc" | "usdz") {
        return Err("请选择支持的模型文件".into());
    }
    Ok(path)
}

#[tauri::command]
pub async fn chat_save_model_copy(app: tauri::AppHandle, path: String, destination: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = model_path(&path)?;
        let target = crate::commands::chat_forma_model::save_as::save_path(
            &crate::result_storage::chat_roots(&app)?, Path::new(&destination))?;
        if fs::canonicalize(&target).ok().as_ref() == Some(&source) { return Ok(()); }
        let parent = target.parent().filter(|p| p.is_absolute()).ok_or("另存位置无效")?;
        let mut input = File::open(source).map_err(|e| e.to_string())?;
        let mut copy = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        io::copy(&mut input, copy.as_file_mut()).map_err(|e| format!("复制模型失败：{e}"))?;
        copy.persist(target).map_err(|e| format!("保存模型失败：{e}"))?;
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn chat_read_model_text(path: String) -> Result<String, String> {
    let source = model_path(&path)?;
    let ext = source.extension().unwrap().to_string_lossy().to_ascii_lowercase();
    if !matches!(ext.as_str(), "obj" | "gltf" | "step" | "stp" | "iges" | "igs" | "usda") {
        return Err("此格式请使用「复制文件」".into());
    }
    const LIMIT: u64 = 8 * 1024 * 1024;
    let mut bytes = Vec::new();
    File::open(source).map_err(|e| e.to_string())?.take(LIMIT + 1)
        .read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT { return Err("模型文本超过 8 MB，请使用「另存为」".into()); }
    if bytes.contains(&0) { return Err("此文件含有二进制数据".into()); }
    String::from_utf8(bytes).map_err(|_| "此文件不是 UTF-8 文本".into())
}

#[cfg(windows)]
fn vscode_executable() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local).join("Programs/Microsoft VS Code/Code.exe"));
    }
    for key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(key) {
            candidates.push(PathBuf::from(root).join("Microsoft VS Code/Code.exe"));
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths).filter(|p| p.is_absolute()) {
            if dir.join("code.cmd").is_file() {
                if let Some(parent) = dir.parent() { candidates.push(parent.join("Code.exe")); }
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

#[tauri::command]
pub fn chat_open_model_with(window: tauri::WebviewWindow, path: String, application: String) -> Result<(), String> {
    let model = model_path(&path)?;
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::{SHOpenWithDialog, OPENASINFO, OAIF_EXEC, OAIF_HIDE_REGISTRATION};
        let display = crate::display_local_path(&model);
        match application.as_str() {
            "vscode" => {
                let editor = vscode_executable().ok_or("未找到 VS Code，请用「打开方式」选择应用。")?;
                std::process::Command::new(editor).arg(display).spawn().map_err(|e| e.to_string())?;
                Ok(())
            }
            "choose" => {
                let wide: Vec<_> = std::ffi::OsStr::new(&display).encode_wide().chain(Some(0)).collect();
                let info = OPENASINFO { pcszFile: wide.as_ptr(), pcszClass: std::ptr::null(),
                    oaifInFlags: OAIF_EXEC | OAIF_HIDE_REGISTRATION };
                let parent = window.hwnd().map_err(|e| e.to_string())?;
                let result = unsafe { SHOpenWithDialog(parent.0 as _, &info) };
                if result < 0 && result != 0x800704C7u32 as i32 {
                    return Err(format!("无法显示应用选择器（{result:#x}）"));
                }
                Ok(())
            }
            _ => Err("未知的打开方式".into()),
        }
    }
    #[cfg(not(windows))]
    { let _ = (window, application, model); Err("当前平台尚不支持此打开方式".into()) }
}
