use super::{send, worker_command, AgentOpenAiChatRequest, AgentRuntimeState};
use crate::commands::license::{cloud_access_token, cloud_account_subject};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path, sync::{Arc, Mutex}, time::Duration};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::{io::{AsyncBufReadExt, BufReader}, process::Child, time::timeout};

pub(in crate::agent) struct WebWorkbench {
    process: Child,
    launch_url: String,
    services: Vec<String>,
    account: String,
}

pub(super) async fn open(app: &AppHandle) -> Result<Value, String> {
    let state = app.state::<AgentRuntimeState>();
    let mut slot = state.harness_web_workbench.lock().await;
    let token = cloud_access_token(app).await?;
    let account = cloud_account_subject(&token).ok_or("无法识别钱包账户，请重新登录。")?;
    if let Some(workbench) = slot.as_mut() {
        if workbench.account == account && workbench.process.try_wait().map_err(|error| error.to_string())?.is_none() {
            return open_window(app, workbench);
        }
    }
    *slot = None;
    let runtime = super::runtime_path(app).ok_or("当前安装包没有 DeepSeek Harness 运行组件。")?;
    let models = crate::agent::agent_list_openai_models(app.clone()).await?;
    if models.is_empty() { return Err("钱包暂无可用聊天模型。".into()); }
    let workbench = start(app, &runtime, account, models).await?;
    let opened = open_window(app, &workbench)?;
    *slot = Some(workbench);
    Ok(opened)
}

fn validated_entry(raw: &str) -> Option<String> {
    let url = tauri::Url::parse(raw).ok()?;
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.port().is_none()
        || url.path() != "/" || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return None;
    }
    let mut parameters = url.query_pairs();
    let (name, token) = parameters.next()?;
    if name != "token" || token.is_empty() || token.len() > 256 || parameters.next().is_some() {
        return None;
    }
    Some(url.into())
}

fn open_window(app: &AppHandle, workbench: &WebWorkbench) -> Result<Value, String> {
    app.opener().open_url(&workbench.launch_url, None::<&str>).map_err(|_| "无法打开 DSH Web 工作台。")?;
    Ok(json!({ "opened": true, "services": workbench.services }))
}

async fn start(app: &AppHandle, runtime: &Path, account: String, models: Vec<String>) -> Result<WebWorkbench, String> {
    let entry = runtime.join("web-workbench.mjs");
    if !entry.is_file() { return Err("当前安装包缺少 DSH Web 工作台组件。".into()); }
    let profile = crate::get_user_data_dir(app).join("dsh-web").join(hex::encode(Sha256::digest(account.as_bytes())));
    let workspace = profile.join("workspace");
    std::fs::create_dir_all(&workspace).map_err(|error| error.to_string())?;
    let mut command = worker_command(runtime);
    command.env_clear();
    for key in ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "Path", "ComSpec", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(value) = std::env::var_os(key) { command.env(key, value); }
    }
    let mut process = command.current_dir(workspace).arg("--expose-internals").arg(entry).env("DSH_HOME", profile)
        .spawn().map_err(|error| error.to_string())?;
    let mut input = process.stdin.take().ok_or("无法连接 DSH Web 工作台。")?;
    let mut output = BufReader::new(process.stdout.take().ok_or("无法读取 DSH Web 工作台。")?).lines();
    send(&mut input, json!({ "models": &models })).await?;
    let (launch_url, services) = timeout(Duration::from_secs(60), async {
        while let Some(line) = output.next_line().await.map_err(|error| error.to_string())? {
            let Ok(frame) = serde_json::from_str::<Value>(&line) else { continue };
            match frame["type"].as_str() {
                Some("ready") => {
                    let url = frame["url"].as_str().and_then(validated_entry).ok_or("DSH Web 登录入口无效。")?;
                    let services = frame["services"].as_array().into_iter().flatten()
                        .filter_map(Value::as_str).map(str::to_owned).collect();
                    return Ok((url, services));
                }
                Some("failed") => return Err(frame["error"].as_str().unwrap_or("DSH Web 工作台启动失败。").to_owned()),
                _ => {}
            }
        }
        Err("DSH Web 进程已退出。".into())
    }).await.map_err(|_| "启动 DSH Web 工作台超时。")??;

    let owner = account.clone();
    let app = app.clone();
    let models = Arc::new(models);
    let input = Arc::new(tokio::sync::Mutex::new(input));
    let active = Arc::new(Mutex::new(HashMap::<String, bool>::new()));
    tauri::async_runtime::spawn(async move {
        while let Ok(Some(line)) = output.next_line().await {
            let Ok(frame) = serde_json::from_str::<Value>(&line) else { continue };
            let Some(id) = frame["id"].as_str().filter(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())) else { continue };
            if frame["type"] == "cancel" {
                cancel(&app, &active, id);
                continue;
            }
            if frame["type"] != "request" { continue; }
            let operation = frame["operation"].as_str().unwrap_or("").to_owned();
            let Ok(mut pending) = active.lock() else { break };
            if pending.len() >= 8 || pending.contains_key(id) { continue; }
            pending.insert(id.to_owned(), operation == "chat");
            drop(pending);
            let id = id.to_owned();
            let (app, owner, models, input, active) = (app.clone(), owner.clone(), models.clone(), input.clone(), active.clone());
            tauri::async_runtime::spawn(async move {
                let request_id = format!("dsh-web-{id}");
                let result = execute(&app, &owner, &models, &request_id, &operation, &frame["payload"]).await;
                let delivered = active.lock().ok().and_then(|mut active| active.remove(&id)).is_some();
                if !delivered { return; }
                let response = match &result {
                    Ok(value) => json!({ "type": "response", "id": id, "result": value }),
                    Err(error) => json!({ "type": "response", "id": id, "error": error }),
                };
                if send(&mut *input.lock().await, response).await.is_ok() && result.is_ok() && operation == "chat" {
                    let _ = crate::agent::agent_ack_wallet_task(app.clone(), app.state(), request_id);
                }
            });
        }
        let outstanding = active.lock().map(|pending| pending.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
        for id in outstanding { cancel(&app, &active, &id); }
    });
    Ok(WebWorkbench { process, launch_url, services, account })
}

fn cancel(app: &AppHandle, active: &Mutex<HashMap<String, bool>>, id: &str) {
    if active.lock().ok().and_then(|mut entries| entries.remove(id)) == Some(true) {
        if let Ok(mut cancellations) = app.state::<AgentRuntimeState>().openai_cancellations.lock() {
            cancellations.insert(format!("dsh-web-{id}"));
        }
    }
}

async fn execute(app: &AppHandle, account: &str, models: &[String], id: &str, operation: &str, payload: &Value) -> Result<Value, String> {
    let token = cloud_access_token(app).await?;
    if cloud_account_subject(&token).as_deref() != Some(account) { return Err("钱包账户已切换，请重新打开 DSH Web。".into()); }
    match operation {
        "chat" => {
            let model = payload["model"].as_str().filter(|model| models.iter().any(|id| id == model))
                .ok_or("所选模型已不可用，请重新打开 DSH Web 刷新钱包模型。")?;
            let request: AgentOpenAiChatRequest = serde_json::from_value(json!({
                "requestId": id, "model": model, "messages": payload["messages"], "tools": payload["tools"],
                "usageContext": "chat", "stream": true,
            })).map_err(|_| "无效的钱包聊天请求。")?;
            let result = crate::agent::run_model_provider_request_scoped(app.clone(), app.state(), request, Some(account))
                .await.map_err(|_| "模型繁忙".to_string())?;
            serde_json::to_value(result).map_err(|error| error.to_string())
        }
        "search" => {
            let query = payload["query"].as_str().ok_or("缺少搜索词。")?;
            let limit = payload["maxResults"].as_u64().map(|value| value.clamp(1, 8) as usize);
            let result = crate::commands::chat::search::run(query, limit, crate::effective_proxy(Some(app), None), None, Some(app), Some(account)).await?;
            let body = serde_json::to_value(result).map_err(|error| error.to_string())?;
            let sources: Vec<_> = body["results"].as_array().into_iter().flatten().map(|hit| {
                let mut source = json!({ "url": hit["url"], "title": hit["title"], "snippet": hit["snippet"] });
                if let Some(content) = hit["content"].as_str() { source["summary"] = json!(content); }
                if let Some(date) = hit["publishedAt"].as_str() { source["publishedAt"] = json!(date); }
                source
            }).collect();
            Ok(json!({ "sources": sources, "truncated": false }))
        }
        "fetch" => crate::public_page_source::fetch_public_plugin_page(payload["url"].as_str().ok_or("缺少网页地址。")?).await,
        _ => Err("不支持的 DSH Web 钱包操作。".into()),
    }
}
