use calamine::{Reader, Xlsx};
use sha2::{Digest, Sha256};
use std::{fs, io::{Cursor, Read}, path::Path, sync::Mutex, time::Duration};
use tauri::ipc::{InvokeBody, Request, Response};

const REVISION: &str = "0d3b403339b4674a82493d5e97964dd78089ddc8";
const MODELS: [(&str, usize, &str); 2] = [
    ("mobile_sam_image_encoder.onnx", 28_157_093, "580f5fb648ea1062c0aabc26217aed56921985f03f0cbbd852bba81d760cc749"),
    ("sam_mask_decoder_single.onnx", 16_501_323, "93915fc7c993ab9d59ab8c9ccd3bce37f7509c81ab4150a74abd4d2abbd8570d"),
];
static INSTALL: Mutex<()> = Mutex::new(());

fn verified(bytes: &[u8], model: (&str, usize, &str)) -> bool {
    bytes.len() == model.1 && hex::encode(Sha256::digest(bytes)) == model.2
}

fn load_model(dir: &Path, model: (&str, usize, &str), download: bool) -> Result<Vec<u8>, String> {
    let path = dir.join(model.0);
    if fs::metadata(&path).is_ok_and(|info| info.len() == model.1 as u64) {
        if let Ok(bytes) = fs::read(&path) {
            if verified(&bytes, model) { return Ok(bytes); }
        }
    }
    if !download { return Err("本地模型尚未安装或文件校验失败。".into()); }
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(180)).redirect(reqwest::redirect::Policy::limited(5))
        .build().map_err(|err| err.to_string())?;
    let url = format!("https://huggingface.co/Acly/MobileSAM/resolve/{REVISION}/{}", model.0);
    let response = client.get(url).send().and_then(|result| result.error_for_status())
        .map_err(|err| format!("下载 MobileSAM 失败：{err}"))?;
    let mut bytes = Vec::with_capacity(model.1);
    response.take((model.1 + 1) as u64).read_to_end(&mut bytes).map_err(|err| err.to_string())?;
    if !verified(&bytes, model) { return Err("MobileSAM 模型校验失败，请重试。".into()); }
    fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    let temp = path.with_extension("downloading");
    fs::write(&temp, &bytes).and_then(|_| fs::rename(&temp, &path)).map_err(|err| err.to_string())?;
    Ok(bytes)
}

#[tauri::command]
pub async fn cmf_read_model(app: tauri::AppHandle, index: usize, download: bool) -> Result<Response, String> {
    let model = *MODELS.get(index).ok_or("未知的 CMF 模型")?;
    let dir = crate::get_user_data_dir(&app).join("cmf-models").join(REVISION);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = INSTALL.lock().map_err(|_| "CMF 模型安装暂不可用")?;
        load_model(&dir, model, download).map(Response::new)
    }).await.map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn cmf_models_installed(app: tauri::AppHandle) -> bool {
    let dir = crate::get_user_data_dir(&app).join("cmf-models").join(REVISION);
    MODELS.iter().all(|(file, size, _)| fs::metadata(dir.join(file)).is_ok_and(|info| info.len() == *size as u64))
}

#[tauri::command]
pub fn cmf_read_bom(request: Request<'_>) -> Result<Vec<Vec<String>>, String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Err("请上传 Excel 文件。".into()); };
    if bytes.len() > 8 * 1024 * 1024 { return Err("BOM 文件最大为 8 MB。".into()); }
    let mut book: Xlsx<_> = Xlsx::new(Cursor::new(bytes)).map_err(|err| err.to_string())?;
    let sheet = book.worksheet_range_at(0).ok_or("BOM 没有可读的工作表。")?.map_err(|err| err.to_string())?;
    if sheet.height() > 1001 || sheet.width() > 100 { return Err("BOM 最多支持 1000 条部件和 100 列。".into()); }
    Ok(sheet.rows().map(|row| row.iter().map(|cell| cell.to_string()).collect()).collect())
}
