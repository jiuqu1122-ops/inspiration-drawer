use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, State};

mod chat_reconnect;
#[path = "desktop_chat_harness.rs"]
pub mod desktop_harness;
mod task_events;
mod task_reconcile;

const AGENT_SETTINGS_FILE: &str = "agent_config.json";
const AGENT_WALLET_TASKS_FILE: &str = "agent_wallet_tasks.json";
const WALLET_TASK_SUBMISSION_TIMEOUT_SECS: u64 = 90;
const WALLET_PROVIDER: &str = "unmind-wallet";
const DEFAULT_WALLET_MODEL: &str = "unmind-agent";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct AgentPreferences {
    api_model: String,
    system_prompt: String,
    approval_mode: String,
    retain_history: bool,
}

impl Default for AgentPreferences {
    fn default() -> Self {
        Self {
            api_model: DEFAULT_WALLET_MODEL.to_string(),
            system_prompt: "你是灵感抽屉内置的通用 AI 助手。首要职责是像普通通用 AI 助手一样自然交流。只有当用户明确要求操作素材库、画布、生成图片或视频、运行 Workflow，或者请求确实需要这些能力时，才调用工具；如果普通文字即可回答，就直接回答。".to_string(),
            approval_mode: "ask".to_string(),
            retain_history: true,
        }
    }
}

impl AgentPreferences {
    fn normalized(mut self) -> Self {
        self.api_model = normalize_api_model(&self.api_model);
        if self.api_model.is_empty() {
            self.api_model = DEFAULT_WALLET_MODEL.to_string();
        }
        self.system_prompt = self.system_prompt.trim().to_string();
        self.approval_mode = if self.approval_mode == "auto" {
            "auto"
        } else {
            "ask"
        }
        .to_string();
        self
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettingsPublic {
    provider: &'static str,
    api_provider: &'static str,
    api_credential_source: &'static str,
    #[serde(flatten)]
    preferences: AgentPreferences,
}

impl From<AgentPreferences> for AgentSettingsPublic {
    fn from(preferences: AgentPreferences) -> Self {
        Self {
            provider: "openai-compatible",
            api_provider: WALLET_PROVIDER,
            api_credential_source: "cloud_wallet",
            preferences,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettingsInput {
    api_model: String,
    system_prompt: String,
    approval_mode: String,
    retain_history: bool,
}

#[derive(Default)]
pub struct AgentRuntimeState {
    openai_cancellations: Arc<Mutex<HashSet<String>>>,
    wallet_tasks: Arc<Mutex<HashMap<String, String>>>,
    wallet_pollers: Arc<Mutex<HashSet<String>>>,
    harness_cancellations: Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    harness_capabilities: tokio::sync::Mutex<Option<desktop_harness::CapabilityHost>>,
    harness_local_features: tokio::sync::Mutex<Option<desktop_harness::CapabilityHost>>,
    // Official Rhino routers own long-lived draft processes. Ordinary file
    // feature/profile rotation must never tear these sessions down.
    harness_rhino_features: tokio::sync::Mutex<HashMap<String, desktop_harness::CapabilityHost>>,
    harness_project_lock: Mutex<()>,
    harness_command_scopes: Mutex<HashMap<String, std::sync::Weak<tokio::sync::RwLock<u64>>>>,
    harness_application_grants: tokio::sync::Mutex<HashMap<(String, String), bool>>,
    harness_access_replies: Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
}

fn settings_path(app_handle: &tauri::AppHandle) -> std::path::PathBuf {
    crate::get_user_data_dir(app_handle).join(AGENT_SETTINGS_FILE)
}

fn wallet_tasks_path(app_handle: &tauri::AppHandle) -> std::path::PathBuf {
    crate::get_user_data_dir(app_handle).join(AGENT_WALLET_TASKS_FILE)
}

fn read_pending_wallet_tasks(app_handle: &tauri::AppHandle) -> HashMap<String, String> {
    fs::read_to_string(wallet_tasks_path(app_handle))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_pending_wallet_tasks(
    app_handle: &tauri::AppHandle,
    tasks: &HashMap<String, String>,
) -> Result<(), String> {
    let path = wallet_tasks_path(app_handle);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建 Agent 任务目录：{error}"))?;
    }
    let text = serde_json::to_string(tasks)
        .map_err(|error| format!("无法序列化 Agent 任务记录：{error}"))?;
    fs::write(path, text).map_err(|error| format!("无法保存 Agent 任务记录：{error}"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentConfigFile {
    #[serde(flatten)]
    preferences: AgentPreferences,
    provider: Option<String>,
    api_provider: Option<String>,
}

fn read_settings_from(path: &Path) -> AgentPreferences {
    let Some(config) = fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<AgentConfigFile>(&content).ok())
    else {
        return AgentPreferences::default();
    };
    let mut preferences = config.preferences;
    // Keep the selected wallet model from old wallet config files. Unqualified
    // names from legacy custom endpoints or the retired CLI may not be wallet models.
    let legacy_provider = config.provider.as_deref().map(str::trim);
    let legacy_api_provider = config.api_provider.as_deref().map(str::trim);
    let legacy_wallet_model = legacy_api_provider
        .filter(|provider| !provider.is_empty())
        .or(legacy_provider)
        .is_some_and(|provider| provider.eq_ignore_ascii_case(WALLET_PROVIDER));
    let legacy_cli = legacy_provider.is_some_and(|provider| provider.eq_ignore_ascii_case("codex"));
    if legacy_cli
        || ((legacy_provider.is_some() || legacy_api_provider.is_some()) && !legacy_wallet_model)
    {
        preferences.api_model = DEFAULT_WALLET_MODEL.to_string();
    }
    preferences.normalized()
}

fn read_settings(app_handle: &tauri::AppHandle) -> AgentPreferences {
    read_settings_from(&settings_path(app_handle))
}

fn write_settings(path: &Path, preferences: &AgentPreferences) -> Result<(), String> {
    let content = serde_json::to_string_pretty(preferences).map_err(|error| error.to_string())?;
    fs::write(path, content).map_err(|error| error.to_string())
}

fn normalize_api_model(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let normalized = trimmed
        .to_ascii_lowercase()
        .replace(char::is_whitespace, "");
    match normalized.as_str() {
        "5.5" | "gpt5.5" => "gpt-5.5".to_string(),
        "5.4" | "gpt5.4" => "gpt-5.4".to_string(),
        "5.4-mini" | "gpt5.4-mini" => "gpt-5.4-mini".to_string(),
        "4.1" | "gpt4.1" => "gpt-4.1".to_string(),
        "4.1-mini" | "gpt4.1-mini" => "gpt-4.1-mini".to_string(),
        "4.1-nano" | "gpt4.1-nano" => "gpt-4.1-nano".to_string(),
        _ => trimmed.to_string(),
    }
}

#[tauri::command]
pub fn agent_load_settings(app_handle: tauri::AppHandle) -> AgentSettingsPublic {
    read_settings(&app_handle).into()
}

#[tauri::command]
pub fn agent_save_settings(
    app_handle: tauri::AppHandle,
    input: AgentSettingsInput,
) -> Result<AgentSettingsPublic, String> {
    let preferences = AgentPreferences {
        api_model: input.api_model,
        system_prompt: input.system_prompt,
        approval_mode: input.approval_mode,
        retain_history: input.retain_history,
    }
    .normalized();
    write_settings(&settings_path(&app_handle), &preferences)?;
    Ok(preferences.into())
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOpenAiChatRequest {
    request_id: String,
    messages: Vec<Value>,
    #[serde(default)]
    tools: Vec<Value>,
    #[serde(default)]
    tool_choice: Option<Value>,
    #[serde(default)]
    model: Option<String>,
    // Keep the renderer's request shape while wallet completion uses task polling.
    #[allow(dead_code)]
    #[serde(default)]
    stream: bool,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    usage_context: Option<String>,
    #[serde(skip)]
    pub(crate) task_events: Option<tokio::sync::mpsc::Sender<Value>>,
    /// Native-only sha256(subject) binding from the admitted Runtime domain.
    #[serde(skip)]
    pub(crate) expected_wallet_account_key: Option<String>,
    /// Written only by Native after authenticating and querying the original task.
    #[serde(skip)]
    pub(crate) original_task_reconciliation: Option<OriginalTaskReconciliationSlot>,
}

pub(crate) type OriginalTaskReconciliationSlot = Arc<Mutex<Option<OriginalTaskReconciliation>>>;

#[derive(Clone, Debug)]
pub(crate) struct OriginalTaskReconciliation {
    pub(crate) task_id: String,
    pub(crate) request_id: String,
    pub(crate) account_key: Option<String>,
    pub(crate) queries: u32,
    pub(crate) outcome: &'static str,
}

fn validate_wallet_token_account_key(
    token: &str,
    expected_key: Option<&str>,
) -> Result<(), String> {
    let Some(expected) = expected_key else {
        return Ok(());
    };
    if expected.len() != 64
        || !expected
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("Runtime 钱包账户绑定无效；本次未提交模型请求。".into());
    }
    let subject = crate::commands::license::cloud_account_subject(token)
        .ok_or("无法确认当前钱包账户；本次未提交模型请求。")?;
    let actual = hex::encode(Sha256::digest(subject.as_bytes()));
    if actual != expected {
        return Err("钱包账户已切换，原 Runtime 任务已停止；不会使用新账户提交或接管请求。".into());
    }
    Ok(())
}

const MAX_INLINE_VISION_BYTES: usize = 5 * 1024 * 1024 / 2;
const CHAT_REQUEST_WARN_BYTES: usize = 1024 * 1024;

#[derive(Debug, Default, PartialEq, Eq)]
struct ChatRequestSizeStats {
    request_bytes: usize,
    message_count: usize,
    vision_image_count: usize,
    inline_image_bytes: usize,
}

fn approximate_data_url_bytes(value: &str) -> usize {
    let Some((header, payload)) = value.split_once(',') else {
        return value.len();
    };
    if !header.to_ascii_lowercase().contains(";base64") {
        return payload.len();
    }
    let payload = payload.trim();
    let padding = if payload.ends_with("==") {
        2
    } else if payload.ends_with('=') {
        1
    } else {
        0
    };
    (payload.len().saturating_mul(3) / 4usize).saturating_sub(padding)
}

fn prepare_inline_vision_part(part: &mut Value) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    if part.get("type").and_then(Value::as_str) != Some("image_url") {
        return Ok(());
    }
    let Some(field) = part.pointer_mut("/image_url/url") else {
        return Ok(());
    };
    let Some(url) = field.as_str() else {
        return Ok(());
    };
    if url.starts_with("data:image/") && approximate_data_url_bytes(url) > MAX_INLINE_VISION_BYTES {
        let (mime, bytes) = crate::decode_data_url(url)?;
        let (prepared, mime, _, _) = crate::prepare_chat_vision_image_bytes(bytes, mime)?;
        *field = Value::String(format!("data:{mime};base64,{}", STANDARD.encode(prepared)));
    }
    Ok(())
}

fn inspect_chat_vision_value(
    value: &Value,
    stats: &mut ChatRequestSizeStats,
) -> Result<(), String> {
    match value {
        Value::Array(values) => {
            for value in values {
                inspect_chat_vision_value(value, stats)?;
            }
        }
        Value::Object(record) => {
            if record.get("type").and_then(Value::as_str) == Some("image_url") {
                if let Some(url) = record
                    .get("image_url")
                    .and_then(Value::as_object)
                    .and_then(|image| image.get("url"))
                    .and_then(Value::as_str)
                {
                    stats.vision_image_count += 1;
                    if url.starts_with("data:image/") {
                        let bytes = approximate_data_url_bytes(url);
                        stats.inline_image_bytes = stats.inline_image_bytes.saturating_add(bytes);
                        if bytes > MAX_INLINE_VISION_BYTES {
                            return Err("单张图片附件超过 2.5 MB，请压缩后重试。".to_string());
                        }
                    }
                }
            }
            for value in record.values() {
                inspect_chat_vision_value(value, stats)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn validate_chat_request_size(
    request: &AgentOpenAiChatRequest,
) -> Result<ChatRequestSizeStats, String> {
    let request_bytes = serde_json::to_vec(&json!({
        "messages": &request.messages,
        "tools": &request.tools,
        "model": &request.model,
    }))
    .map_err(|error| format!("Chat 请求体序列化失败：{error}"))?
    .len();
    let mut stats = ChatRequestSizeStats {
        request_bytes,
        message_count: request.messages.len(),
        ..ChatRequestSizeStats::default()
    };
    for message in &request.messages {
        inspect_chat_vision_value(message, &mut stats)?;
    }
    if stats.request_bytes > CHAT_REQUEST_WARN_BYTES {
        eprintln!(
            "Chat request size warning: requestBytes={} messageCount={} visionImageCount={} inlineImageBytes={}",
            stats.request_bytes,
            stats.message_count,
            stats.vision_image_count,
            stats.inline_image_bytes,
        );
    }
    Ok(stats)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInspirationAnalysisRequest {
    item_id: String,
    image_source: String,
    #[serde(default)]
    user_tags: Vec<String>,
    #[serde(default)]
    user_notes: Vec<String>,
    existing_profile: Option<Value>,
}

fn build_inspiration_analysis_payload(request: &AgentInspirationAnalysisRequest) -> Value {
    json!({
        "itemId": request.item_id,
        "imageSource": request.image_source,
        "userTags": request.user_tags,
        "userNotes": request.user_notes,
        "existingProfile": request.existing_profile,
    })
}

#[tauri::command]
pub async fn agent_analyze_inspiration(
    app_handle: tauri::AppHandle,
    state: State<'_, AgentRuntimeState>,
    request: AgentInspirationAnalysisRequest,
) -> Result<Value, String> {
    let request_id = format!("inspiration-{}", uuid_like_id());
    let access_token = crate::commands::license::cloud_access_token(&app_handle).await?;
    let (client, direct_client) = crate::build_async_http_clients_with_direct_fallback(
        Some(&app_handle),
        None,
        WALLET_TASK_SUBMISSION_TIMEOUT_SECS,
    )?;
    let payload = build_inspiration_analysis_payload(&request);
    let (submission, use_direct) = submit_wallet_task(
        &app_handle,
        &WalletTaskSubmitClients::Standard {
            client: &client,
            direct_client: direct_client.as_ref(),
        },
        &access_token,
        &request_id,
        &request_id,
        "inspiration_analysis",
        &payload,
        || openai_request_cancelled(&state.openai_cancellations, &request_id),
    )
    .await?;
    let value = poll_wallet_task(
        &app_handle,
        &client,
        direct_client.as_ref(),
        use_direct,
        &access_token,
        &request_id,
        submission,
        &state.openai_cancellations,
        None,
    )
    .await
    .map_err(|error| error.message)?;
    Ok(value.get("profile").cloned().unwrap_or(value))
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenAiToolCallResult {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WalletTaskSubmission {
    task_id: String,
    status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WalletTaskError {
    code: String,
    message: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WalletTaskStatus {
    task_id: String,
    request_id: Option<String>,
    status: String,
    #[serde(default)]
    stage: String,
    #[serde(default)]
    progress: u8,
    result: Option<Value>,
    error: Option<WalletTaskError>,
}

fn wallet_task_error(value: &Value, fallback: &str) -> String {
    if value["error"] == "insufficient_credits" {
        return "INSUFFICIENT_CREDITS".into();
    }
    value
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or(fallback)
        .to_string()
}

fn wallet_task_submission_allows_legacy_tool_choice_retry(
    task_type: &str,
    payload: &Value,
    status: reqwest::StatusCode,
    response: &Value,
) -> bool {
    task_type == "agent_chat"
        && payload
            .as_object()
            .map(|record| record.contains_key("toolChoice"))
            .unwrap_or(false)
        && status == reqwest::StatusCode::BAD_REQUEST
        && response.get("error").and_then(Value::as_str) == Some("invalid_request")
        && response.get("message").and_then(Value::as_str) == Some("异步任务请求格式无效")
}

fn wallet_task_payload_without_tool_choice(payload: &Value) -> Option<Value> {
    let mut legacy_payload = payload.as_object()?.clone();
    legacy_payload.remove("toolChoice")?;
    Some(Value::Object(legacy_payload))
}

fn wallet_reconnect_progress(app: &tauri::AppHandle, request_id: &str, attempt: u32) {
    let _ = app.emit("agent-openai-stream", json!({
        "requestId": request_id, "kind": "status", "status": "running",
        "stage": "reconnecting", "retryAttempt": attempt,
    }));
}

async fn wait_for_wallet_reconnect(
    app: &tauri::AppHandle,
    request_id: &str,
    backoff: &mut chat_reconnect::Backoff,
    transient: bool,
    cancelled: &impl Fn() -> bool,
) -> Result<(), WalletTaskPollError> {
    let delay = backoff.next(transient, chat_reconnect::INITIAL_DELAY).ok_or_else(|| {
        WalletTaskPollError::recoverable("后台任务多次未返回有效响应，已保留原任务供后续接管")
    })?;
    wallet_reconnect_progress(app, request_id, backoff.attempt);
    // The caller re-enters its explicit cancellation branch after interruption.
    chat_reconnect::until_cancelled(tokio::time::sleep(delay), cancelled).await;
    Ok(())
}

// A long outage may outlive the token. Keep the original identity checks on
// each refreshed credential, and never interpret an auth failure as offline.
async fn wallet_reconnect_token(
    app: &tauri::AppHandle,
    request_id: &str,
    cancelled: &impl Fn() -> bool,
) -> Result<String, String> {
    use crate::commands::license::{cloud_access_token, CloudTransportErrorCategory as Category};
    let mut backoff = chat_reconnect::Backoff::default();
    loop {
        let result = chat_reconnect::until_cancelled(cloud_access_token(app), cancelled)
            .await.ok_or("Agent 请求已取消")?;
        match result {
            Err(error) if error.starts_with("cloud_unavailable:") => {
                let offline = [Category::Dns, Category::Connect, Category::Timeout, Category::Network,
                    Category::ConnectionClosed, Category::ConnectionReset, Category::ProxyConnect,
                    Category::Request, Category::ResponseBody]
                    .iter().any(|cause| error.contains(cause.label()));
                let Some(delay) = backoff.next(offline, chat_reconnect::INITIAL_DELAY) else {
                    return Err(error);
                };
                wallet_reconnect_progress(app, request_id, backoff.attempt);
                chat_reconnect::until_cancelled(tokio::time::sleep(delay), cancelled).await;
            }
            result => return result,
        }
    }
}

fn wallet_task_is_terminal(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "cancelled")
}

fn wallet_poll_status_is_retryable(status: reqwest::StatusCode) -> bool {
    matches!(
        status,
        reqwest::StatusCode::REQUEST_TIMEOUT | reqwest::StatusCode::TOO_MANY_REQUESTS
    ) || status.is_server_error()
}

#[derive(Debug)]
struct WalletTaskPollError {
    message: String,
    terminal: bool,
}

impl WalletTaskPollError {
    fn recoverable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            terminal: false,
        }
    }

    fn terminal(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            terminal: true,
        }
    }
}

fn wallet_task_mapping_should_be_removed<T>(result: &Result<T, WalletTaskPollError>) -> bool {
    result
        .as_ref()
        .err()
        .map(|error| error.terminal)
        .unwrap_or(false)
}

fn wallet_submission_allows_direct_retry(
    has_direct_client: bool,
    is_connect_error: bool,
    is_timeout: bool,
) -> bool {
    has_direct_client && is_connect_error && !is_timeout
}

enum WalletTaskSubmitClients<'a> {
    Standard {
        client: &'a reqwest::Client,
        direct_client: Option<&'a reqwest::Client>,
    },
    CanvasTextNoRedirect {
        client: reqwest::Client,
        direct_client: Option<reqwest::Client>,
    },
}

impl<'a> WalletTaskSubmitClients<'a> {
    fn for_context(
        app_handle: &tauri::AppHandle,
        usage_context: Option<&str>,
        client: &'a reqwest::Client,
        direct_client: Option<&'a reqwest::Client>,
    ) -> Result<Self, String> {
        if usage_context == Some("canvas_text_agent") {
            let (client, direct_client) =
                crate::build_wallet_task_submit_http_clients_with_direct_fallback(
                    Some(app_handle),
                    None,
                    WALLET_TASK_SUBMISSION_TIMEOUT_SECS,
                )?;
            Ok(Self::CanvasTextNoRedirect {
                client,
                direct_client,
            })
        } else {
            Ok(Self::Standard {
                client,
                direct_client,
            })
        }
    }

    fn primary(&self) -> &reqwest::Client {
        match self {
            Self::Standard { client, .. } => client,
            Self::CanvasTextNoRedirect { client, .. } => client,
        }
    }

    fn direct(&self) -> Option<&reqwest::Client> {
        match self {
            Self::Standard { direct_client, .. } => *direct_client,
            Self::CanvasTextNoRedirect { direct_client, .. } => direct_client.as_ref(),
        }
    }

    fn native_canvas_text(&self, body: &Value) -> bool {
        matches!(self, Self::CanvasTextNoRedirect { .. })
            && body.get("type").and_then(Value::as_str) == Some("agent_chat")
            && body
                .pointer("/payload/usageContext")
                .and_then(Value::as_str)
                == Some("canvas_text_agent")
    }
}

async fn send_wallet_task_submission(
    clients: &WalletTaskSubmitClients<'_>,
    endpoint: &str,
    access_token: &str,
    body: &Value,
    timeout: Duration,
) -> Result<(reqwest::Response, bool), String> {
    let response = clients
        .primary()
        .post(endpoint)
        .timeout(timeout)
        .bearer_auth(access_token)
        .json(body)
        .send()
        .await;
    match response {
        Ok(response) => Ok((response, false)),
        Err(primary_error) => {
            // Only this dedicated factory disables redirects and internal
            // retries, so a connector timeout proves no task POST was sent.
            // Other Agent requests keep their established timeout policy.
            let may_retry = if clients.native_canvas_text(body) {
                clients.direct().is_some()
                    && !primary_error.is_builder()
                    && primary_error.is_connect()
            } else {
                wallet_submission_allows_direct_retry(
                    clients.direct().is_some(),
                    primary_error.is_connect(),
                    primary_error.is_timeout(),
                )
            };
            if !may_retry {
                return Err(format!(
                    "提交后台任务失败：{}",
                    crate::describe_reqwest_error(&primary_error)
                ));
            }
            let primary_detail = crate::describe_reqwest_error(&primary_error);
            let response = clients
                .direct()
                .expect("direct client checked above")
                .post(endpoint)
                .timeout(timeout)
                .bearer_auth(access_token)
                .json(body)
                .send()
                .await
                .map_err(|error| {
                    format!(
                        "提交后台任务失败：自动代理线路 {primary_detail}；直连重试 {}",
                        crate::describe_reqwest_error(&error)
                    )
                })?;
            Ok((response, true))
        }
    }
}

fn openai_request_cancelled(cancellations: &Arc<Mutex<HashSet<String>>>, request_id: &str) -> bool {
    cancellations
        .lock()
        .map(|values| values.contains(request_id))
        .unwrap_or(false)
}

async fn submit_wallet_task(
    app_handle: &tauri::AppHandle,
    clients: &WalletTaskSubmitClients<'_>,
    access_token: &str,
    request_id: &str,
    event_request_id: &str,
    task_type: &str,
    payload: &Value,
    cancelled: impl Fn() -> bool,
) -> Result<(WalletTaskSubmission, bool), String> {
    let chat = task_type == "agent_chat" && payload["usageContext"].as_str() == Some("chat");
    let mut body = json!({
        "type": task_type,
        "requestId": request_id,
        "payload": payload,
    });
    if chat {
        body["protocolVersion"] = json!(2);
    }
    let endpoint = "https://api.unmind.art/v1/ai/tasks";
    let send = send_wallet_task_submission(
        clients,
        endpoint,
        access_token,
        &body,
        Duration::from_secs(WALLET_TASK_SUBMISSION_TIMEOUT_SECS),
    );
    let sent = if chat {
        chat_reconnect::until_cancelled(send, &cancelled).await
            .unwrap_or_else(|| Err("Agent 请求已取消".into()))
    } else {
        send.await
    };
    let client = clients.primary();
    let direct_client = clients.direct();
    let progress = |attempt| wallet_reconnect_progress(app_handle, event_request_id, attempt);
    let recover = async |used_direct, submitted: &Value, accepted, delay| {
        chat_reconnect::recover(
            client,
            direct_client,
            used_direct,
            endpoint,
            access_token,
            || wallet_reconnect_token(app_handle, event_request_id, &cancelled),
            submitted,
            &cancelled,
            progress,
            chat_reconnect::INITIAL_DELAY,
            accepted,
            delay,
        ).await
    };
    let (response, used_direct) = match sent {
        Ok(sent) => sent,
        Err(_) if chat => return recover(false, &body, false, Duration::ZERO).await,
        Err(error) => return Err(error),
    };
    let mut status = response.status();
    crate::commands::license::observe_cloud_auth_rejection(
        app_handle,
        access_token,
        status,
        "task_submit",
    );
    if chat && wallet_poll_status_is_retryable(status) {
        return recover(used_direct, &body, false, chat_reconnect::retry_after(&response)).await;
    }
    let read = response.json::<Value>();
    let content = if chat {
        match chat_reconnect::until_cancelled(read, &cancelled).await {
            Some(value) => value,
            None => return recover(used_direct, &body, status == reqwest::StatusCode::ACCEPTED, Duration::ZERO).await,
        }
    } else {
        read.await
    };
    let mut value = match content {
        Ok(value) => value,
        Err(error) => {
            crate::commands::license::observe_cloud_response_failure(
                app_handle,
                status,
                "task_submit",
                &error,
            );
            if chat && status == reqwest::StatusCode::ACCEPTED {
                return recover(used_direct, &body, true, Duration::ZERO).await;
            }
            return Err(format!("读取后台任务提交响应失败：{error}"));
        }
    };
    // A strict old server rejected this body before creating any task. Keep the
    // identical identity and payload when negotiating the older transport.
    if chat
        && status == reqwest::StatusCode::BAD_REQUEST
        && value["error"] == "invalid_request"
        && value["message"] == "异步任务请求格式无效"
    {
        body
            .as_object_mut()
            .unwrap()
            .remove("protocolVersion");
        let route = if used_direct {
            direct_client.unwrap_or(client)
        } else {
            client
        };
        let retry = route
            .post(endpoint)
            .timeout(Duration::from_secs(WALLET_TASK_SUBMISSION_TIMEOUT_SECS))
            .bearer_auth(access_token)
            .json(&body)
            .send();
        let retry = match chat_reconnect::until_cancelled(retry, &cancelled).await {
            Some(Ok(response)) => response,
            _ => return recover(used_direct, &body, false, Duration::ZERO).await,
        };
        status = retry.status();
        if wallet_poll_status_is_retryable(status) {
            return recover(used_direct, &body, false, chat_reconnect::retry_after(&retry)).await;
        }
        value = match chat_reconnect::until_cancelled(retry.json::<Value>(), &cancelled).await {
            Some(Ok(value)) => value,
            _ => return recover(used_direct, &body, status == reqwest::StatusCode::ACCEPTED, Duration::ZERO).await,
        };
    }
    if !clients.native_canvas_text(&body)
        && wallet_task_submission_allows_legacy_tool_choice_retry(
            task_type, payload, status, &value,
        )
    {
        let legacy_payload = wallet_task_payload_without_tool_choice(payload)
            .expect("toolChoice presence checked above");
        let legacy_body = json!({
            "type": task_type,
            "requestId": request_id,
            "payload": legacy_payload,
        });
        let retry_client = if used_direct {
            direct_client.unwrap_or(client)
        } else {
            client
        };
        let retry_response = retry_client
            .post("https://api.unmind.art/v1/ai/tasks")
            .timeout(Duration::from_secs(WALLET_TASK_SUBMISSION_TIMEOUT_SECS))
            .bearer_auth(access_token)
            .json(&legacy_body)
            .send()
            .await
            .map_err(|error| {
                format!(
                    "旧版服务端兼容重试失败：{}",
                    crate::describe_reqwest_error(&error)
                )
            })?;
        status = retry_response.status();
        value = retry_response
            .json::<Value>()
            .await
            .map_err(|error| format!("读取旧版服务端兼容重试响应失败：{error}"))?;
    }
    if status != reqwest::StatusCode::ACCEPTED {
        if status == reqwest::StatusCode::PAYLOAD_TOO_LARGE {
            eprintln!("Wallet task submission rejected with HTTP 413 (taskType={task_type})");
            return Err("发送内容过大，请减少附件数量或稍后重试。".to_string());
        }
        return Err(format!(
            "提交后台任务 HTTP {status}：{}",
            wallet_task_error(&value, "服务暂不可用")
        ));
    }
    match serde_json::from_value(value) {
        Ok(submission) => Ok((submission, used_direct)),
        Err(_) if chat => recover(used_direct, &body, true, Duration::ZERO).await,
        Err(error) => Err(format!("后台任务提交响应格式无效：{error}")),
    }
}

async fn poll_wallet_task(
    app_handle: &tauri::AppHandle,
    client: &reqwest::Client,
    direct_client: Option<&reqwest::Client>,
    use_direct: bool,
    access_token: &str,
    request_id: &str,
    submission: WalletTaskSubmission,
    cancellations: &Arc<Mutex<HashSet<String>>>,
    expected_account_key: Option<&str>,
) -> Result<Value, WalletTaskPollError> {
    // Non-DSH inspiration analysis has no SDK retry-proof destination. Chat,
    // including legacy SSE fallback, must use the recovery-aware entry below.
    poll_wallet_task_with_recovery(app_handle,client,direct_client,use_direct,access_token,request_id,
        submission,cancellations,expected_account_key,&mut task_reconcile::Budget::default(),None,false).await
}

fn record_original_task_reconciliation(slot: Option<&OriginalTaskReconciliationSlot>,
    access_token: &str, request_id: &str, task_id: &str, queries: u32, outcome: &'static str) {
    if let Some(slot)=slot {
        if let Ok(mut proof)=slot.lock() {
            let account_key=crate::commands::license::cloud_account_subject(access_token)
                .filter(|subject|!subject.is_empty()).map(|subject|hex::encode(Sha256::digest(subject.as_bytes())));
            *proof=Some(OriginalTaskReconciliation {task_id:task_id.to_owned(),request_id:request_id.to_owned(),account_key,queries,outcome});
        }
    }
}

async fn reconcile_original_wallet_task(
    app_handle: &tauri::AppHandle, client: &reqwest::Client, access_token: &str,
    request_id: &str, task_id: &str, cancellations: &Arc<Mutex<HashSet<String>>>,
    expected_account_key: Option<&str>, budget: &mut task_reconcile::Budget,
    reconciliation: Option<&OriginalTaskReconciliationSlot>,
) -> Result<WalletTaskStatus, WalletTaskPollError> {
    task_reconcile::recover_with_proof(client,&format!("https://api.unmind.art/v1/ai/tasks/{task_id}"),
        access_token,task_id,request_id,expected_account_key,task_reconcile::PollingRecovery{budget,reconciliation},
        ||crate::commands::license::cloud_access_token(app_handle),
        ||openai_request_cancelled(cancellations,request_id),
        |attempt|{let _=app_handle.emit("agent-openai-stream",json!({
            "requestId":request_id,"kind":"status","taskId":task_id,"status":"running",
            "stage":"checking_original","retryAttempt":attempt,"retryLimit":task_reconcile::LIMIT,
            "detail":format!("正在查询原任务（{attempt}/{}）",task_reconcile::LIMIT),
        }));},task_reconcile::Policy::default()).await
}

// A dropped connection never reaches DELETE. A user's explicit stop gets a
// short chance to receive a late settlement, even during an extended outage.
async fn cancel_wallet_task(
    route: &reqwest::Client,
    task_url: &str,
    token: &str,
    task_id: &str,
    request_id: &str,
) -> Result<Value, WalletTaskPollError> {
    let response = route.delete(task_url)
        .timeout(chat_reconnect::STOP_GRACE)
        .bearer_auth(token)
        .send()
        .await;
    if let Ok(response) = response {
        if response.status().is_success() {
            if let Ok(snapshot) = response.json::<Value>().await {
                if snapshot["taskId"].as_str() == Some(task_id)
                    && snapshot["requestId"].as_str() == Some(request_id)
                {
                    if snapshot["status"] == "succeeded" {
                        if let Some(result) = snapshot.get("result").filter(|value| !value.is_null()) {
                            return Ok(result.clone());
                        }
                    } else if wallet_task_is_terminal(snapshot["status"].as_str().unwrap_or("")) {
                        return Err(WalletTaskPollError::terminal("Agent 请求已取消"));
                    }
                }
            }
        }
    }
    Err(WalletTaskPollError::recoverable("取消结果尚未确认，保留原任务供后续对账"))
}

async fn poll_wallet_task_with_recovery(
    app_handle: &tauri::AppHandle, client: &reqwest::Client, direct_client: Option<&reqwest::Client>,
    mut use_direct: bool, access_token: &str, request_id: &str, submission: WalletTaskSubmission,
    cancellations: &Arc<Mutex<HashSet<String>>>, expected_account_key: Option<&str>,
    recovery_budget: &mut task_reconcile::Budget, reconciliation: Option<&OriginalTaskReconciliationSlot>,
    chat: bool,
) -> Result<Value, WalletTaskPollError> {
    let started_at = Instant::now();
    let mut backoff = chat_reconnect::Backoff::default();
    let mut poll_count = 0_u32;
    let task_id = submission.task_id;
    let task_url = format!("https://api.unmind.art/v1/ai/tasks/{task_id}");
    let cancelled = || openai_request_cancelled(cancellations, request_id);
    let mut token = access_token.to_owned();
    if !chat {
        let _ = app_handle.emit("agent-openai-stream", json!({
            "requestId": request_id, "kind": "status", "taskId": task_id,
            "status": submission.status, "stage": "queued", "progress": 0,
        }));
    }

    loop {
        let active_client = if use_direct { direct_client.unwrap_or(client) } else { client };
        if cancelled() {
            return cancel_wallet_task(active_client, &task_url, &token, &task_id, request_id).await;
        }
        if !chat && started_at.elapsed() > Duration::from_secs(12 * 60) {
            return Err(WalletTaskPollError::recoverable(
                "后台任务查询超时，任务可能仍在服务器运行；再次请求会继续接管原任务",
            ));
        }
        // Read a final or resumed chat snapshot immediately. Subsequent reads
        // follow the regular poll interval unless we already waited for retry.
        if (!chat || poll_count > 0) && backoff.attempt == 0 {
            if chat_reconnect::until_cancelled(tokio::time::sleep(Duration::from_secs(2)), &cancelled).await.is_none() {
                continue;
            }
        }
        poll_count = poll_count.saturating_add(1);
        let refreshed = if chat {
            wallet_reconnect_token(app_handle, request_id, &cancelled).await
        } else {
            crate::commands::license::cloud_access_token(app_handle).await
        };
        if cancelled() {
            continue;
        }
        let refreshed = refreshed.map_err(|error| WalletTaskPollError::recoverable(format!(
            "后台任务登录状态无法更新：{error}；原任务可能仍在运行"
        )))?;
        validate_wallet_token_account_key(&refreshed, expected_account_key)
            .map_err(WalletTaskPollError::recoverable)?;
        if !crate::commands::license::cloud_tokens_same_account(access_token, &refreshed) {
            return Err(WalletTaskPollError::recoverable(
                "当前账号已切换；原任务仍属于原账号，请切回后接管",
            ));
        }
        token = refreshed;

        let request = active_client.get(&task_url)
            .timeout(chat_reconnect::HANDSHAKE)
            .bearer_auth(&token)
            .send();
        let response = match chat_reconnect::until_cancelled(request, &cancelled).await {
            None => continue,
            Some(Ok(response)) => response,
            Some(Err(error)) => {
                if !chat_reconnect::disconnected(&error) {
                    return Err(WalletTaskPollError::recoverable("查询原任务连接失败，请检查连接设置"));
                }
                if direct_client.is_some() {
                    use_direct = !use_direct;
                }
                wait_for_wallet_reconnect(app_handle, request_id, &mut backoff, true, &cancelled).await?;
                continue;
            }
        };
        let http_status = response.status();
        crate::commands::license::observe_cloud_auth_rejection(
            app_handle, &token, http_status, "task_status",
        );
        if http_status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(WalletTaskPollError::recoverable(
                "云端登录凭证失效（HTTP 401）；请重新登录后接管原任务，勿重复提交",
            ));
        }
        if wallet_poll_status_is_retryable(http_status) {
            backoff.defer(chat_reconnect::retry_after(&response));
            wait_for_wallet_reconnect(app_handle, request_id, &mut backoff, chat, &cancelled).await?;
            continue;
        }
        let value = match chat_reconnect::until_cancelled(response.json::<Value>(), &cancelled).await {
            None => continue,
            Some(Ok(value)) => value,
            Some(Err(error)) => {
                crate::commands::license::observe_cloud_response_failure(
                    app_handle, http_status, "task_status", &error,
                );
                if http_status.is_success() {
                    let transient = chat && (chat_reconnect::disconnected(&error) || error.is_body());
                    wait_for_wallet_reconnect(app_handle, request_id, &mut backoff, transient, &cancelled).await?;
                    continue;
                }
                json!({ "message": format!("响应无法解析：{error}") })
            }
        };
        if !http_status.is_success() {
            let message = format!("查询后台任务 HTTP {http_status}：{}",
                wallet_task_error(&value, "服务暂不可用"));
            return Err(if chat { WalletTaskPollError::recoverable(message) }
                       else { WalletTaskPollError::terminal(message) });
        }
        let mut task = match serde_json::from_value::<WalletTaskStatus>(value) {
            Ok(task) if wallet_task_is_terminal(&task.status)
                || matches!(task.status.as_str(), "queued" | "running") => task,
            _ => {
                wait_for_wallet_reconnect(app_handle, request_id, &mut backoff, false, &cancelled).await?;
                continue;
            }
        };
        if task.task_id != task_id || (chat && task.request_id.is_none())
            || task.request_id.as_deref().is_some_and(|actual| actual != request_id)
        {
            return Err(WalletTaskPollError::recoverable(
                "后台回执与原任务不匹配，已保留原任务供后续接管",
            ));
        }
        if chat && task.status == "succeeded" && task.result.is_none() {
            wait_for_wallet_reconnect(app_handle, request_id, &mut backoff, false, &cancelled).await?;
            continue;
        }
        // Only the authenticated, ID-matched terminal GET can establish
        // a failed input. Text error messages never authorize a replay.
        if chat && task.status == "failed" && task.result.is_none()
            && task.error.as_ref().is_some_and(|error| error.code == "CHAT_REFERENCE_MISSING")
            && recovery_budget.queries == 0 && !cancelled()
        {
            record_original_task_reconciliation(reconciliation, access_token, request_id, &task_id, 1, "reference_missing");
        }
        if chat && task.status == "failed" && task.stage == "failed" && task.result.is_none()
            && task.error.as_ref().is_some_and(|error| error.code == "AGENT_INPUT_LIMIT")
            && recovery_budget.queries == 0 && !cancelled()
        {
            record_original_task_reconciliation(reconciliation, access_token, request_id, &task_id, 1, "input_limit");
        }
        if task_reconcile::unknown(&task) {
            task=reconcile_original_wallet_task(app_handle,active_client,access_token,request_id,&task_id,
                cancellations,expected_account_key,recovery_budget,reconciliation).await?;
        }
        backoff = chat_reconnect::Backoff::default();
        let _ = app_handle.emit(
            "agent-openai-stream",
            json!({
                "requestId": request_id,
                "kind": "status",
                "taskId": task.task_id,
                "status": &task.status,
                "stage": &task.stage,
                "progress": task.progress,
                "pollCount": poll_count,
            }),
        );
        if !wallet_task_is_terminal(&task.status) {
            continue;
        }
        match task.status.as_str() {
            "succeeded" => {
                if recovery_budget.queries>0 {
                    record_original_task_reconciliation(reconciliation,access_token,request_id,&task_id,recovery_budget.queries,"recovered");
                }
                return task
                    .result
                    .ok_or_else(|| WalletTaskPollError::terminal("后台任务完成但没有返回结果"));
            }
            "failed" | "cancelled" => {
                let error = task.error.unwrap_or(WalletTaskError {
                    code: "TASK_FAILED".to_string(),
                    message: "后台任务未完成".to_string(),
                });
                let failure =
                    WalletTaskPollError::terminal(format!("{}：{}", error.code, error.message));
                return Err(failure);
            }
            _ => {}
        }
    }
}

async fn stream_wallet_task(
    app_handle: &tauri::AppHandle,
    client: &reqwest::Client,
    direct_client: Option<&reqwest::Client>,
    mut use_direct: bool,
    access_token: &str,
    request_id: &str,
    submission: WalletTaskSubmission,
    cancellations: &Arc<Mutex<HashSet<String>>>,
    events: Option<tokio::sync::mpsc::Sender<Value>>,
    expected_account_key: Option<&str>,
    reconciliation: Option<&OriginalTaskReconciliationSlot>,
) -> Result<(Value, bool), WalletTaskPollError> {
    let task_id = submission.task_id.clone();
    let task_url = format!("https://api.unmind.art/v1/ai/tasks/{task_id}");
    let mut cursor = task_events::EventCursor::new(&task_id);
    let cancelled = || openai_request_cancelled(cancellations, request_id);
    let mut backoff = chat_reconnect::Backoff::default();
    let mut recovery_budget = task_reconcile::Budget::default();
    let mut token = access_token.to_owned();
    let events_url = format!("{task_url}/events");
    loop {
        let route = if use_direct { direct_client.unwrap_or(client) } else { client };
        if cancelled() {
            return cancel_wallet_task(route, &task_url, &token, &task_id, request_id).await
                .map(|value| (value, cursor.last_event_id().is_some()));
        }
        let refreshed = wallet_reconnect_token(app_handle, request_id, &cancelled).await;
        if cancelled() {
            continue;
        }
        token = refreshed.map_err(WalletTaskPollError::recoverable)?;
        validate_wallet_token_account_key(&token, expected_account_key)
            .map_err(WalletTaskPollError::recoverable)?;
        if !crate::commands::license::cloud_tokens_same_account(access_token, &token) {
            return Err(WalletTaskPollError::recoverable(
                "当前账号已切换，请切回原账号接管任务",
            ));
        }

        // Timeout only the handshake. Keep the same accepted task and local
        // cursor through proxy changes and any number of real disconnections.
        let handshake = tokio::time::timeout(chat_reconnect::HANDSHAKE,
            task_events::connect(route, &events_url, &token, &cursor));
        match chat_reconnect::until_cancelled(handshake, &cancelled).await {
            None => continue,
            Some(Ok(Ok(response))) => {
                let status = response.status();
                if status == reqwest::StatusCode::UNAUTHORIZED {
                    crate::commands::license::observe_cloud_auth_rejection(
                        app_handle,
                        &token,
                        status,
                        "task_events",
                    );
                    return Err(WalletTaskPollError::recoverable(
                        "登录凭证失效，请重新登录后接管原任务",
                    ));
                }
                // Keep the same Native proof slot and six-query budget when
                // an older backend cannot serve this task's SSE endpoint.
                let fallback=task_reconcile::legacy_fallback(status,task_reconcile::PollingRecovery{
                    budget:&mut recovery_budget,reconciliation,
                },|recovery| {
                    poll_wallet_task_with_recovery(
                        app_handle,
                        client,
                        direct_client,
                        use_direct,
                        access_token,
                        request_id,
                        WalletTaskSubmission{task_id:task_id.clone(),status:submission.status.clone()},
                        cancellations,
                        expected_account_key,
                        recovery.budget,
                        recovery.reconciliation,
                        true,
                    )
                }).await?;
                if let Some(value)=fallback {
                    return Ok((value, cursor.last_event_id().is_some()));
                }
                if status.is_success()
                    && response
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .is_some_and(|value| value.starts_with("text/event-stream"))
                {
                    let before = cursor.last_event_id();
                    let connected_at = Instant::now();
                    let app = app_handle.clone();
                    let event_request_id = request_id.to_string();
                    let forward = events.clone();
                    let end = task_events::consume_response(response, &mut cursor,
                        || openai_request_cancelled(cancellations, request_id), move |event, preview| {
                            let app = app.clone();
                            let event_request_id = event_request_id.clone();
                            let forward = forward.clone();
                            async move {
                                if expected_account_key.is_some_and(|expected|
                                    !crate::commands::license::cached_cloud_account_key_matches(expected)) {
                                    return Err("钱包账户已切换，已停止原 Runtime 的事件转发；原请求仍保留供对账".into());
                                }
                                // Native handles these failures. A generic worker error would
                                // race the terminal code or interrupt original-task recovery.
                                if task_reconcile::unknown_event(&event) || task_events::reference_rejection(&event)
                                    || task_events::partial_response_failure(&event)
                                    || task_events::token_limit_failure(&event).is_some()
                                    || task_events::wallet_credit_failure(&event).is_some() {return Ok(());}
                                if let Some(sender) = forward {
                                    // A stopped Node reader cannot discard the wallet's late final receipt.
                                    let _ = sender.send(event.clone()).await;
                                }
                                if expected_account_key.is_some_and(|expected|
                                    !crate::commands::license::cached_cloud_account_key_matches(expected)) {
                                    return Err("钱包账户已切换，已停止原 Runtime 的事件展示；原请求仍保留供对账".into());
                                }
                                if let Some((kind, text)) = preview {
                                    let _ = app.emit("agent-openai-stream", json!({ "requestId": event_request_id,
                                        "kind": kind, "delta": text, "timestamp": crate::current_time_millis() }));
                                }
                                if event["type"] == "task.status" || event["type"] == "task.accepted" {
                                    let _ = app.emit("agent-openai-stream", json!({ "requestId": event_request_id,
                                        "kind":"status", "status":"running", "stage":event["payload"]["stage"],
                                        "progress":event["payload"]["progress"] }));
                                }
                                Ok(())
                            }
                        }).await;
                    match end {
                        Ok(task_events::StreamEnd::Completed | task_events::StreamEnd::CheckReference) => {
                            // The terminal SSE event carries no authoritative result.
                            // Continue with GET of this exact task, including after outages.
                            let value = poll_wallet_task_with_recovery(
                                app_handle, client, direct_client, use_direct, access_token,
                                request_id, submission, cancellations, expected_account_key,
                                &mut recovery_budget, reconciliation, true,
                            ).await?;
                            return Ok((value, true));
                        }
                        Ok(task_events::StreamEnd::Failed(message)) => {
                            if message.starts_with("UPSTREAM_RESULT_UNKNOWN:") {
                                let task=reconcile_original_wallet_task(app_handle,route,access_token,request_id,&task_id,
                                    cancellations,expected_account_key,&mut recovery_budget,reconciliation).await?;
                                if task.status=="succeeded" {
                                    record_original_task_reconciliation(reconciliation,access_token,request_id,&task_id,recovery_budget.queries,"recovered");
                                    return Ok((task.result.expect("reconciliation requires a complete result"),true));
                                }
                                if !wallet_task_is_terminal(&task.status) {
                                    // Keep the original task identity and the same bounded
                                    // reconciliation budget; do not restart its failed SSE log.
                                    let value=poll_wallet_task_with_recovery(app_handle,client,direct_client,use_direct,
                                        access_token,request_id,WalletTaskSubmission{task_id:task_id.clone(),status:task.status},
                                        cancellations,expected_account_key,&mut recovery_budget,reconciliation,true).await?;
                                    return Ok((value,cursor.last_event_id().is_some()));
                                }
                                let error=task.error.unwrap_or(WalletTaskError{code:"TASK_FAILED".into(),message:"后台任务未完成".into()});
                                return Err(WalletTaskPollError::terminal(format!("{}：{}",error.code,error.message)));
                            }
                            return Err(WalletTaskPollError::terminal(message))
                        }
                        Ok(task_events::StreamEnd::Cancelled) => continue,
                        Ok(task_events::StreamEnd::Disconnected) => {
                            // Healthy subscriptions are periodically drained by the server.
                            // Reset on progress or a stable stream, not an empty proxy reply.
                            if cursor.last_event_id() != before
                                || connected_at.elapsed() >= chat_reconnect::HANDSHAKE
                            {
                                backoff = chat_reconnect::Backoff::default();
                            }
                        }
                        Err(error) => {
                            return Err(WalletTaskPollError::recoverable(format!(
                                "原任务事件校验失败：{error}；已保留任务供后续接管"
                            )))
                        }
                    }
                } else if wallet_poll_status_is_retryable(status) {
                    backoff.defer(chat_reconnect::retry_after(&response));
                } else {
                    return Err(WalletTaskPollError::recoverable(format!(
                        "读取原任务事件 HTTP {status}，请稍后接管原任务"
                    )));
                }
            }
            Some(Ok(Err(error))) if !chat_reconnect::disconnected(&error) => {
                return Err(WalletTaskPollError::recoverable("读取原任务事件失败，请检查连接设置"));
            }
            Some(Err(_)) | Some(Ok(Err(_))) => {
                if direct_client.is_some() {
                    use_direct = !use_direct;
                }
            }
        }
        wait_for_wallet_reconnect(app_handle, request_id, &mut backoff, true, &cancelled).await?;
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOpenAiChatResult {
    request_id: String,
    content: String,
    reasoning: String,
    tool_calls: Vec<OpenAiToolCallResult>,
    finish_reason: Option<String>,
    usage: Option<Value>,
}

#[derive(Default)]
struct OpenAiToolCallAccumulator {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct OpenAiToolCallDelta {
    index: usize,
    id: String,
    name: String,
    arguments_delta: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct OpenAiChoiceDelta {
    content: String,
    reasoning: String,
    tool_calls: Vec<OpenAiToolCallDelta>,
}

fn openai_text_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(values) => values.iter().map(openai_text_value).collect::<String>(),
        Value::Object(record) => [
            "text",
            "content",
            "output_text",
            "value",
            "refusal",
            "summary",
            "reasoning_text",
            "delta",
        ]
        .iter()
        .find_map(|key| {
            record
                .get(*key)
                .map(openai_text_value)
                .filter(|text| !text.is_empty())
        })
        .unwrap_or_default(),
        _ => String::new(),
    }
}

fn openai_reasoning_delta(delta: &Value) -> String {
    [
        "reasoning_content",
        "reasoning_summary",
        "reasoning_text",
        "reasoning",
    ]
    .iter()
    .find_map(|key| {
        delta
            .get(*key)
            .map(openai_text_value)
            .filter(|text| !text.is_empty())
    })
    .unwrap_or_default()
}

fn openai_choice_payload(choice: &Value) -> Option<&Value> {
    choice
        .get("delta")
        .filter(|delta| delta.is_object())
        .or_else(|| choice.get("message"))
}

fn merge_openai_choice_data(
    choice: &Value,
    content: &mut String,
    reasoning: &mut String,
    tool_calls: &mut BTreeMap<usize, OpenAiToolCallAccumulator>,
) -> OpenAiChoiceDelta {
    let mut update = OpenAiChoiceDelta::default();
    let Some(delta) = openai_choice_payload(choice) else {
        return update;
    };
    if let Some(text) = delta
        .get("content")
        .map(openai_text_value)
        .filter(|text| !text.is_empty())
    {
        content.push_str(&text);
        update.content.push_str(&text);
    }
    update.reasoning = openai_reasoning_delta(delta);
    reasoning.push_str(&update.reasoning);
    if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
        for (fallback_index, call) in calls.iter().enumerate() {
            let index = call
                .get("index")
                .and_then(Value::as_u64)
                .map(|value| value as usize)
                .unwrap_or(fallback_index);
            let entry = tool_calls.entry(index).or_default();
            if let Some(id) = call.get("id").and_then(Value::as_str) {
                entry.id.push_str(id);
            }
            let mut arguments_delta = String::new();
            if let Some(function) = call.get("function") {
                if let Some(name) = function.get("name").and_then(Value::as_str) {
                    entry.name.push_str(name);
                }
                if let Some(arguments) = function.get("arguments") {
                    match arguments {
                        Value::String(fragment) => {
                            entry.arguments.push_str(fragment);
                            arguments_delta.push_str(fragment);
                        }
                        // Some compatible gateways return a parsed object instead
                        // of the JSON string. Preserve it rather than turning a
                        // fully populated script/tool call into an empty {} call.
                        Value::Object(_) => {
                            let snapshot = arguments.to_string();
                            entry.arguments = snapshot.clone();
                            arguments_delta = snapshot;
                        }
                        _ => {}
                    }
                }
            }
            update.tool_calls.push(OpenAiToolCallDelta {
                index,
                id: entry.id.clone(),
                name: entry.name.clone(),
                arguments_delta,
            });
        }
    }
    update
}

fn merge_openai_choice(
    choice: &Value,
    content: &mut String,
    reasoning: &mut String,
    tool_calls: &mut BTreeMap<usize, OpenAiToolCallAccumulator>,
    app_handle: &tauri::AppHandle,
    request_id: &str,
) {
    let update = merge_openai_choice_data(choice, content, reasoning, tool_calls);
    if !update.content.is_empty() {
        let _ = app_handle.emit(
            "agent-openai-stream",
            json!({
                "requestId": request_id,
                "kind": "content_delta",
                "delta": update.content,
                "timestamp": crate::current_time_millis(),
            }),
        );
    }
    if !update.reasoning.is_empty() {
        let _ = app_handle.emit(
            "agent-openai-stream",
            json!({
                "requestId": request_id,
                "kind": "reasoning_delta",
                "delta": update.reasoning,
                "timestamp": crate::current_time_millis(),
            }),
        );
    }
    for tool_call in update.tool_calls {
        let _ = app_handle.emit(
            "agent-openai-stream",
            json!({
                "requestId": request_id,
                "kind": "tool_call_delta",
                "toolCall": {
                    "index": tool_call.index,
                    "id": tool_call.id,
                    "name": tool_call.name,
                    "argumentsDelta": tool_call.arguments_delta,
                },
                "timestamp": crate::current_time_millis(),
            }),
        );
    }
}

fn merge_openai_responses_event(
    parsed: &Value,
    content: &mut String,
    reasoning: &mut String,
    tool_calls: &mut BTreeMap<usize, OpenAiToolCallAccumulator>,
    app_handle: &tauri::AppHandle,
    request_id: &str,
) -> bool {
    let event_type = parsed
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match event_type {
        "response.output_text.delta" | "response.output_text.done" => {
            let choice = json!({
                "delta": {
                    "content": parsed.get("delta").or_else(|| parsed.get("text"))
                }
            });
            merge_openai_choice(
                &choice, content, reasoning, tool_calls, app_handle, request_id,
            );
            true
        }
        "response.reasoning_summary_text.delta"
        | "response.reasoning_text.delta"
        | "response.reasoning.delta" => {
            let choice = json!({ "delta": { "reasoning_content": parsed.get("delta") } });
            merge_openai_choice(
                &choice, content, reasoning, tool_calls, app_handle, request_id,
            );
            true
        }
        "response.function_call_arguments.delta" => {
            let index = parsed
                .get("output_index")
                .or_else(|| parsed.get("index"))
                .and_then(Value::as_u64)
                .unwrap_or_default();
            let choice = json!({
                "delta": {
                    "tool_calls": [{
                        "index": index,
                        "id": parsed.get("call_id").or_else(|| parsed.get("item_id")),
                        "function": {
                            "name": parsed.get("name"),
                            "arguments": parsed.get("delta"),
                        }
                    }]
                }
            });
            merge_openai_choice(
                &choice, content, reasoning, tool_calls, app_handle, request_id,
            );
            true
        }
        _ => false,
    }
}

fn openai_responses_root(parsed: &Value) -> &Value {
    parsed.get("response").unwrap_or(parsed)
}

fn openai_responses_explicit_output_text(parsed: &Value) -> String {
    openai_responses_root(parsed)
        .get("output_text")
        .map(openai_text_value)
        .unwrap_or_default()
}

fn openai_response_message_output_text(output: &Value) -> String {
    output
        .get("content")
        .map(|content| match content {
            Value::Array(parts) => parts
                .iter()
                .map(|part| {
                    part.get("text")
                        .or_else(|| part.get("content"))
                        .map(openai_text_value)
                        .unwrap_or_else(|| openai_text_value(part))
                })
                .collect::<String>(),
            value => openai_text_value(value),
        })
        .unwrap_or_default()
}

fn openai_responses_output_message_text(parsed: &Value) -> String {
    openai_responses_root(parsed)
        .get("output")
        .and_then(Value::as_array)
        .map(|outputs| {
            outputs
                .iter()
                .filter(|output| output.get("type").and_then(Value::as_str) == Some("message"))
                .map(openai_response_message_output_text)
                .collect::<String>()
        })
        .unwrap_or_default()
}

fn merge_openai_responses_output(
    parsed: &Value,
    content: &mut String,
    reasoning: &mut String,
    tool_calls: &mut BTreeMap<usize, OpenAiToolCallAccumulator>,
    app_handle: &tauri::AppHandle,
    request_id: &str,
    include_message_text: bool,
) {
    let Some(outputs) = openai_responses_root(parsed)
        .get("output")
        .and_then(Value::as_array)
    else {
        return;
    };
    if include_message_text {
        let text = openai_responses_output_message_text(parsed);
        if !text.is_empty() {
            let choice = json!({ "message": { "content": text } });
            merge_openai_choice(
                &choice, content, reasoning, tool_calls, app_handle, request_id,
            );
        }
    }
    for (index, output) in outputs.iter().enumerate() {
        match output
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
        {
            "message" => {}
            "reasoning" => {
                let text = output
                    .get("summary")
                    .or_else(|| output.get("content"))
                    .map(openai_text_value)
                    .unwrap_or_default();
                if !text.is_empty() {
                    let choice = json!({ "message": { "reasoning_summary": text } });
                    merge_openai_choice(
                        &choice, content, reasoning, tool_calls, app_handle, request_id,
                    );
                }
            }
            "function_call" => {
                let choice = json!({
                    "message": {
                        "tool_calls": [{
                            "index": index,
                            "id": output.get("call_id").or_else(|| output.get("id")),
                            "function": {
                                "name": output.get("name"),
                                "arguments": output.get("arguments"),
                            }
                        }]
                    }
                });
                merge_openai_choice(
                    &choice, content, reasoning, tool_calls, app_handle, request_id,
                );
            }
            _ => {}
        }
    }
}

fn openai_usage_value(parsed: &Value) -> Option<&Value> {
    // Token counters are optional metadata. An upstream scalar must not replace
    // valid streamed counters or invalidate a settled answer.
    parsed
        .get("usage")
        .filter(|usage| usage.is_object())
        .or_else(|| {
            parsed
                .get("response")?
                .get("usage")
                .filter(|usage| usage.is_object())
        })
}

fn json_value_kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

#[derive(Debug, Default)]
struct OpenAiResponseDiagnostics {
    top_level_fields: BTreeSet<String>,
    response_fields: BTreeSet<String>,
    event_types: BTreeSet<String>,
    message_content_types: BTreeSet<String>,
    output_item_types: BTreeSet<String>,
    choices_count: usize,
    output_count: usize,
    output_content_count: usize,
    has_output_text: bool,
}

impl OpenAiResponseDiagnostics {
    fn observe(&mut self, parsed: &Value) {
        if let Some(record) = parsed.as_object() {
            for (key, value) in record.iter().take(48) {
                if self.top_level_fields.len() >= 96 {
                    break;
                }
                self.top_level_fields.insert(format!(
                    "{}:{}",
                    key.chars().take(96).collect::<String>(),
                    json_value_kind(value)
                ));
            }
        }
        if let Some(event_type) = parsed.get("type").and_then(Value::as_str) {
            if self.event_types.len() < 24 {
                self.event_types
                    .insert(event_type.chars().take(96).collect::<String>());
            }
        }
        if let Some(response) = parsed.get("response").and_then(Value::as_object) {
            for (key, value) in response.iter().take(48) {
                if self.response_fields.len() >= 96 {
                    break;
                }
                self.response_fields.insert(format!(
                    "{}:{}",
                    key.chars().take(96).collect::<String>(),
                    json_value_kind(value)
                ));
            }
        }
        let root = openai_responses_root(parsed);
        self.has_output_text |= root
            .get("output_text")
            .is_some_and(|value| !value.is_null());
        if let Some(choices) = parsed.get("choices").and_then(Value::as_array) {
            self.choices_count = self.choices_count.max(choices.len());
            for choice in choices {
                if let Some(content) = choice
                    .get("message")
                    .or_else(|| choice.get("delta"))
                    .and_then(|message| message.get("content"))
                {
                    self.message_content_types
                        .insert(json_value_kind(content).to_string());
                }
            }
        }
        if let Some(outputs) = root.get("output").and_then(Value::as_array) {
            self.output_count = self.output_count.max(outputs.len());
            for output in outputs {
                if let Some(output_type) = output.get("type").and_then(Value::as_str) {
                    if self.output_item_types.len() < 24 {
                        self.output_item_types
                            .insert(output_type.chars().take(96).collect::<String>());
                    }
                }
                if let Some(parts) = output.get("content").and_then(Value::as_array) {
                    self.output_content_count = self.output_content_count.max(parts.len());
                }
            }
        }
    }

    fn protocol(&self) -> &'static str {
        if self.has_output_text
            || self.output_count > 0
            || !self.response_fields.is_empty()
            || self
                .event_types
                .iter()
                .any(|value| value.starts_with("response."))
        {
            "responses"
        } else if self.choices_count > 0 {
            "chat_completions"
        } else {
            "unknown"
        }
    }
}

fn log_empty_chat_provider_response(
    request_id: &str,
    model: &str,
    provider: &str,
    transport: &str,
    content: &str,
    reasoning: &str,
    tool_call_count: usize,
    finish_reason: Option<&str>,
    usage_present: bool,
    diagnostics: &OpenAiResponseDiagnostics,
) {
    eprintln!(
        "Empty successful Chat provider response: requestId={} model={} provider={} finishReason={} contentLength={} reasoningLength={} toolCallCount={} usagePresent={} protocol={} transport={} choicesCount={} outputCount={} outputContentCount={} hasOutputText={} messageContentTypes={:?} outputItemTypes={:?} topLevelFields={:?} responseFields={:?} eventTypes={:?}",
        request_id,
        model,
        provider,
        finish_reason.unwrap_or(""),
        content.len(),
        reasoning.len(),
        tool_call_count,
        usage_present,
        diagnostics.protocol(),
        transport,
        diagnostics.choices_count,
        diagnostics.output_count,
        diagnostics.output_content_count,
        diagnostics.has_output_text,
        diagnostics.message_content_types,
        diagnostics.output_item_types,
        diagnostics.top_level_fields,
        diagnostics.response_fields,
        diagnostics.event_types,
    );
}

fn has_visible_chat_provider_content(content: &str) -> bool {
    content.chars().any(|character| {
        !character.is_whitespace()
            && !matches!(
                character,
                '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{2060}' | '\u{FEFF}'
            )
    })
}

// A refusal is a distinct provider signal. Never turn its raw text into a
// successful assistant reply, a diagnostic, or the next round's context.
fn classify_empty_chat_finish(value: &Value, finish: Option<String>) -> Option<String> {
    if matches!(finish.as_deref(), None | Some("stop" | "completed"))
        && value
            .pointer("/choices/0")
            .and_then(openai_choice_payload)
            .and_then(|message| message.get("refusal"))
            .is_some_and(|refusal| has_visible_chat_provider_content(&openai_text_value(refusal)))
    {
        return Some("refusal".to_owned());
    }
    finish
}

fn parse_openai_response_value(
    parsed: &Value,
    content: &mut String,
    reasoning: &mut String,
    tool_calls: &mut BTreeMap<usize, OpenAiToolCallAccumulator>,
    finish_reason: &mut Option<String>,
    usage: &mut Option<Value>,
    diagnostics: &mut OpenAiResponseDiagnostics,
    app_handle: &tauri::AppHandle,
    request_id: &str,
) {
    diagnostics.observe(parsed);
    if let Some(next_usage) = openai_usage_value(parsed) {
        *usage = Some(next_usage.clone());
        let _ = app_handle.emit(
            "agent-openai-stream",
            json!({
                "requestId": request_id,
                "kind": "usage",
                "usage": next_usage,
                "timestamp": crate::current_time_millis(),
            }),
        );
    }
    if !merge_openai_responses_event(
        parsed, content, reasoning, tool_calls, app_handle, request_id,
    ) {
        let output_text = openai_responses_explicit_output_text(parsed);
        let has_output_text = !output_text.is_empty();
        if has_output_text {
            let choice = json!({ "message": { "content": output_text } });
            merge_openai_choice(
                &choice, content, reasoning, tool_calls, app_handle, request_id,
            );
        }
        let include_output_message_text = !has_output_text && content.is_empty();
        merge_openai_responses_output(
            parsed,
            content,
            reasoning,
            tool_calls,
            app_handle,
            request_id,
            include_output_message_text,
        );
    }
    if let Some(choice) = parsed
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
    {
        merge_openai_choice(
            choice, content, reasoning, tool_calls, app_handle, request_id,
        );
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            *finish_reason = Some(reason.to_string());
        }
    }
    let root = openai_responses_root(parsed);
    if let Some(response_finish_reason) = root
        .get("finish_reason")
        .or_else(|| {
            root.get("incomplete_details")
                .and_then(|details| details.get("reason"))
        })
        .or_else(|| root.get("status"))
        .and_then(Value::as_str)
    {
        *finish_reason = Some(response_finish_reason.to_string());
    }
}

fn emit_chat_stream_error(app_handle: &tauri::AppHandle, request_id: &str, error: &str) {
    let _ = app_handle.emit(
        "agent-openai-stream",
        json!({
            "requestId": request_id,
            "kind": "error",
            "error": error,
            "timestamp": crate::current_time_millis(),
        }),
    );
}

#[tauri::command]
pub async fn agent_openai_chat(
    app_handle: tauri::AppHandle,
    state: State<'_, AgentRuntimeState>,
    mut request: AgentOpenAiChatRequest,
    expected_account_key: Option<String>,
) -> Result<AgentOpenAiChatResult, String> {
    // Capture the authenticated identity before image preparation or an offline
    // wait. The UI can reject a stale selection, never choose the bearer.
    if request.request_id.starts_with("cmf-annotation-") {
        let active = crate::commands::license::cached_cloud_account_key()
            .ok_or("cloud_account_required: 请先登录")?;
        if expected_account_key.as_deref() != Some(active.as_str()) {
            return Err("cloud_account_changed: 账号已切换，请确认后重试。".into());
        }
        request.expected_wallet_account_key = Some(active);
    }
    run_model_provider_request(app_handle, state, request).await
}

async fn run_model_provider_request(
    app_handle: tauri::AppHandle,
    state: State<'_, AgentRuntimeState>,
    request: AgentOpenAiChatRequest,
) -> Result<AgentOpenAiChatResult, String> {
    run_model_provider_request_scoped(app_handle, state, request, None).await
}

async fn run_model_provider_request_scoped(
    app_handle: tauri::AppHandle,
    state: State<'_, AgentRuntimeState>,
    request: AgentOpenAiChatRequest,
    expected_account: Option<&str>,
) -> Result<AgentOpenAiChatResult, String> {
    let request = tauri::async_runtime::spawn_blocking(move || {
        let mut request = request;
        for message in &mut request.messages {
            if let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) {
                for part in parts {
                    prepare_inline_vision_part(part)?;
                }
            }
        }
        validate_chat_request_size(&request)?;
        Ok::<_, String>(request)
    })
    .await
    .map_err(|error| error.to_string())??;
    let preferences = read_settings(&app_handle);
    let (mut request, usage_context) = normalize_wallet_agent_request(request);
    let request_id = request.request_id.clone();
    request.model = resolve_wallet_agent_model_for_request(
        request.model.as_deref(),
        &preferences.api_model,
        is_internal_agent_usage_context(&usage_context),
    );
    let reconciliation=request.original_task_reconciliation.clone();
    let result = agent_wallet_chat(
        app_handle.clone(),
        request,
        state.openai_cancellations.clone(),
        state.wallet_tasks.clone(),
        state.wallet_pollers.clone(),
        expected_account,
    )
    .await;
    if let Err(error) = &result {
        let delegated_retry=reconciliation.as_ref().and_then(|slot|slot.lock().ok())
            .is_some_and(|proof|proof.as_ref().is_some_and(|proof|proof.request_id==request_id
                && ((proof.queries==task_reconcile::LIMIT && proof.outcome=="exhausted")
                    || (proof.queries==1 && matches!(proof.outcome, "reference_missing" | "input_limit")))));
        if !delegated_retry {emit_chat_stream_error(&app_handle, &request_id, error);}
    }
    result
}

fn resolve_wallet_agent_model(requested: Option<&str>, configured: &str) -> Option<String> {
    let requested = requested.map(str::trim).filter(|value| !value.is_empty());
    let model = requested.unwrap_or_else(|| configured.trim());
    let normalized = normalize_api_model(model);
    if normalized.is_empty()
        || matches!(
            normalized.to_ascii_lowercase().as_str(),
            "unmind-agent" | "auto" | "default" | "recommended"
        )
    {
        None
    } else {
        Some(normalized)
    }
}

fn is_automatic_agent_model(model: &str) -> bool {
    matches!(
        model.trim().to_ascii_lowercase().as_str(),
        "unmind-agent" | "auto" | "default" | "recommended"
    )
}

fn is_internal_agent_usage_context(context: &str) -> bool {
    matches!(
        context.trim().to_ascii_lowercase().as_str(),
        "workflow"
            | "canvas_text_agent"
            | "inspiration_analysis"
            | "three_scene_analysis"
            | "prompt_optimization"
            | "system_internal"
    )
}

fn inferred_agent_usage_context(request_id: &str) -> Option<&'static str> {
    let normalized_id = request_id.trim().to_ascii_lowercase();
    for (prefix, context) in [
        ("canvas_text_agent_", "canvas_text_agent"),
        ("inspiration_rank_", "inspiration_analysis"),
        ("three-analysis-", "three_scene_analysis"),
        ("workflow-planner-api-", "workflow"),
        ("prompt-optimize-", "prompt_optimization"),
        ("agent-api-", "system_internal"),
        ("chat-summary-", "system_internal"),
        ("chat-batch-plan-decision-", "system_internal"),
    ] {
        if normalized_id.starts_with(prefix) {
            return Some(context);
        }
    }
    None
}

fn canonical_agent_usage_context(context: &str) -> Option<&'static str> {
    match context.trim().to_ascii_lowercase().as_str() {
        "chat" => Some("chat"),
        "workflow" => Some("workflow"),
        "canvas_text_agent" => Some("canvas_text_agent"),
        "inspiration_analysis" => Some("inspiration_analysis"),
        "three_scene_analysis" => Some("three_scene_analysis"),
        "prompt_optimization" => Some("prompt_optimization"),
        "system_internal" => Some("system_internal"),
        _ => None,
    }
}

fn resolve_agent_usage_context(explicit: Option<&str>, request_id: &str) -> String {
    // A known internal request id is generated by the app at the call site and
    // is the strongest signal. It must not be downgraded to `chat` by a stale
    // or partially upgraded frontend, otherwise canvas/workflow LLM nodes are
    // billed by tokens instead of their fixed node price.
    inferred_agent_usage_context(request_id)
        .or_else(|| explicit.and_then(canonical_agent_usage_context))
        .unwrap_or("chat")
        .to_string()
}

fn normalize_wallet_agent_request(
    mut request: AgentOpenAiChatRequest,
) -> (AgentOpenAiChatRequest, String) {
    // Always forward the resolved, canonical context. Older clients may omit
    // it and request-id inference used to affect only model routing, leaving
    // the wallet service to treat the same request as token-billed chat. Doing
    // this once at the wallet boundary also covers canvas LLM nodes executed
    // from inside a workflow.
    let usage_context =
        resolve_agent_usage_context(request.usage_context.as_deref(), &request.request_id);
    request.usage_context = Some(usage_context.clone());
    (request, usage_context)
}

fn resolve_wallet_agent_model_for_request(
    requested: Option<&str>,
    configured: &str,
    internal_request: bool,
) -> Option<String> {
    if internal_request
        && requested
            .map(str::trim)
            .map(|value| value.is_empty() || is_automatic_agent_model(value))
            .unwrap_or(true)
    {
        return None;
    }
    resolve_wallet_agent_model(requested, configured)
}

fn build_agent_wallet_payload(request: &AgentOpenAiChatRequest) -> Value {
    let mut payload = json!({ "messages": request.messages, "tools": request.tools });
    if let Some(choice) = &request.tool_choice {
        payload["toolChoice"] = choice.clone();
    }
    if let Some(model) = &request.model {
        payload["model"] = json!(model);
    }
    if let Some(context) = request.usage_context.as_deref() {
        payload["usageContext"] = json!(context);
        if context == "chat" {
            if let Some(level) = &request.reasoning_effort {
                payload["reasoningEffort"] = json!(level);
            }
        }
    }
    payload
}

async fn agent_wallet_chat(
    app_handle: tauri::AppHandle,
    request: AgentOpenAiChatRequest,
    cancellations: Arc<Mutex<HashSet<String>>>,
    wallet_tasks: Arc<Mutex<HashMap<String, String>>>,
    wallet_pollers: Arc<Mutex<HashSet<String>>>,
    expected_account: Option<&str>,
) -> Result<AgentOpenAiChatResult, String> {
    let request_id = request.request_id.clone();
    let task_event_sender = request.task_events.clone();
    let reconciliation=request.original_task_reconciliation.clone();
    let expected_account_key = request.expected_wallet_account_key.clone();
    let wants_task_events = request.usage_context.as_deref() == Some("chat");
    let diagnostic_model = request
        .model
        .clone()
        .unwrap_or_else(|| "server-selected".to_string());
    let cancelled = || openai_request_cancelled(&cancellations, &request_id);
    let load_token = || async {
        if wants_task_events {
            wallet_reconnect_token(&app_handle, &request_id, &cancelled).await
        } else {
            crate::commands::license::cloud_access_token(&app_handle).await
        }
    };
    // Own the request ID before the first potentially long offline wait.
    // All exits below release both the poller and the cancellation marker.
    let poller_started = wallet_pollers
        .lock()
        .map(|mut pollers| pollers.insert(request_id.clone()))
        .unwrap_or(false);
    if !poller_started {
        return Err("同一个 Agent 后台任务已在查询中".to_string());
    }
    let value = async {
        let access_token = load_token().await.map_err(WalletTaskPollError::recoverable)?;
        validate_wallet_token_account_key(&access_token, expected_account_key.as_deref())
            .map_err(WalletTaskPollError::recoverable)?;
        if expected_account.is_some_and(|expected| {
            crate::commands::license::cloud_account_subject(&access_token).as_deref() != Some(expected)
        }) {
            return Err(WalletTaskPollError::recoverable("钱包账户已切换，请重新打开 DSH Web。"));
        }
        let (client, direct_client) = crate::build_async_http_clients_with_direct_fallback(
            Some(&app_handle),
            None,
            WALLET_TASK_SUBMISSION_TIMEOUT_SECS,
        ).map_err(WalletTaskPollError::recoverable)?;
        let persisted = wallet_tasks.lock().ok().and_then(|mut tasks| {
            if tasks.is_empty() {
                tasks.extend(read_pending_wallet_tasks(&app_handle));
            }
            tasks.get(&request_id).cloned()
        });
        let payload = build_agent_wallet_payload(&request);
        // Never replace a billable request identity after an unknown result.
        let (submission, use_direct) = if let Some(task_id) = persisted {
            (
                WalletTaskSubmission {
                    task_id,
                    status: "running".to_string(),
                },
                false,
            )
        } else {
            let submission_clients = WalletTaskSubmitClients::for_context(
                &app_handle,
                request.usage_context.as_deref(),
                &client,
                direct_client.as_ref(),
            )
            .map_err(WalletTaskPollError::recoverable)?;
            let token = load_token().await
                .map_err(WalletTaskPollError::recoverable)?;
            // Validate the immutable token actually passed to POST after the final refresh.
            validate_wallet_token_account_key(&token, expected_account_key.as_deref())
                .map_err(WalletTaskPollError::recoverable)?;
            if !crate::commands::license::cloud_tokens_same_account(&access_token, &token) {
                return Err(WalletTaskPollError::recoverable(
                    "钱包账户已切换，请切回原账号继续。",
                ));
            }
            if openai_request_cancelled(&cancellations, &request_id) {
                return Err(WalletTaskPollError::terminal("Agent 请求已取消"));
            }
            submit_wallet_task(
                &app_handle,
                &submission_clients,
                &token,
                &request_id,
                &request_id,
                "agent_chat",
                &payload,
                || openai_request_cancelled(&cancellations, &request_id),
            )
            .await
            .map_err(WalletTaskPollError::recoverable)?
        };
        if let Ok(mut tasks) = wallet_tasks.lock() {
            tasks.insert(request_id.clone(), submission.task_id.clone());
            let _ = write_pending_wallet_tasks(&app_handle, &tasks);
        }
        if wants_task_events {
            stream_wallet_task(
                &app_handle,
                &client,
                direct_client.as_ref(),
                use_direct,
                &access_token,
                &request_id,
                submission,
                &cancellations,
                task_event_sender,
                expected_account_key.as_deref(),
                reconciliation.as_ref(),
            )
            .await
        } else {
            poll_wallet_task_with_recovery(
                &app_handle,
                &client,
                direct_client.as_ref(),
                use_direct,
                &access_token,
                &request_id,
                submission,
                &cancellations,
                expected_account_key.as_deref(),
                &mut task_reconcile::Budget::default(),
                reconciliation.as_ref(),
                false,
            )
            .await
            .map(|value| (value, false))
        }
    }
    .await;
    let remove_persisted_task = wallet_task_mapping_should_be_removed(&value);
    if remove_persisted_task {
        if let Ok(mut tasks) = wallet_tasks.lock() {
            tasks.remove(&request_id);
            let _ = write_pending_wallet_tasks(&app_handle, &tasks);
        }
    }
    if let Ok(mut values) = cancellations.lock() {
        values.remove(&request_id);
    }
    if let Ok(mut pollers) = wallet_pollers.lock() {
        pollers.remove(&request_id);
    }
    let (value, projected) = value.map_err(|error| error.message)?;

    let mut content = String::new();
    let mut reasoning = String::new();
    let mut tool_calls = BTreeMap::<usize, OpenAiToolCallAccumulator>::new();
    let mut finish_reason = None;
    let mut usage = None;
    let mut diagnostics = OpenAiResponseDiagnostics::default();
    if projected {
        diagnostics.observe(&value);
        usage = openai_usage_value(&value).cloned();
        if let Some(choice) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
        {
            // The complete result is authoritative, but its text was already projected from durable deltas.
            merge_openai_choice_data(choice, &mut content, &mut reasoning, &mut tool_calls);
            finish_reason = choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        if let Some(usage) = &usage {
            let _ = app_handle.emit("agent-openai-stream", json!({
            "requestId":request_id,"kind":"usage","usage":usage,"timestamp":crate::current_time_millis() }));
        }
    } else {
        parse_openai_response_value(
            &value,
            &mut content,
            &mut reasoning,
            &mut tool_calls,
            &mut finish_reason,
            &mut usage,
            &mut diagnostics,
            &app_handle,
            &request_id,
        );
    }
    let tool_calls = tool_calls
        .into_values()
        .map(|value| OpenAiToolCallResult {
            id: if value.id.is_empty() {
                format!("call_{}", uuid_like_id())
            } else {
                value.id
            },
            name: value.name,
            arguments: value.arguments,
        })
        .collect::<Vec<_>>();
    if !has_visible_chat_provider_content(&content) && tool_calls.is_empty() {
        finish_reason = classify_empty_chat_finish(&value, finish_reason);
        log_empty_chat_provider_response(
            &request_id,
            &diagnostic_model,
            WALLET_PROVIDER,
            "wallet_task_json",
            &content,
            &reasoning,
            tool_calls.len(),
            finish_reason.as_deref(),
            usage.is_some(),
            &diagnostics,
        );
    }
    let result = AgentOpenAiChatResult {
        request_id: request_id.clone(),
        content,
        reasoning,
        tool_calls,
        finish_reason,
        usage,
    };
    let _ = app_handle.emit(
        "agent-openai-stream",
        json!({
            "requestId": request_id,
            "kind": "completed",
            "timestamp": crate::current_time_millis(),
        }),
    );
    Ok(result)
}

fn uuid_like_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    format!("{:x}", nanos)
}

#[tauri::command]
pub fn agent_cancel_openai(
    app_handle: tauri::AppHandle,
    state: State<'_, AgentRuntimeState>,
    request_id: String,
) -> Result<(), String> {
    state
        .openai_cancellations
        .lock()
        .map_err(|_| "Agent cancellation lock poisoned".to_string())?
        .insert(request_id.clone());
    if let Ok(active) = state.harness_cancellations.lock() {
        if let Some(cancel) = active.get(&request_id) {
            let _ = cancel.send(true);
        }
    }
    let task_id = state
        .wallet_tasks
        .lock()
        .ok()
        .and_then(|tasks| tasks.get(&request_id).cloned());
    if let Some(task_id) = task_id {
        tauri::async_runtime::spawn(async move {
            if let Ok(access_token) =
                crate::commands::license::cloud_access_token(&app_handle).await
            {
                let Ok(client) = crate::build_async_http_client(Some(&app_handle), None, 15) else {
                    return;
                };
                let _ = client
                    .delete(format!("https://api.unmind.art/v1/ai/tasks/{task_id}"))
                    .bearer_auth(access_token)
                    .send()
                    .await;
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub fn agent_ack_wallet_task(
    app_handle: tauri::AppHandle,
    state: State<'_, AgentRuntimeState>,
    request_id: String,
) -> Result<(), String> {
    let mut tasks = state
        .wallet_tasks
        .lock()
        .map_err(|_| "Agent wallet task lock poisoned".to_string())?;
    if tasks.remove(&request_id).is_some() {
        write_pending_wallet_tasks(&app_handle, &tasks)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_list_openai_models(app_handle: tauri::AppHandle) -> Result<Vec<String>, String> {
    let access_token = crate::commands::license::cloud_access_token(&app_handle).await?;
    let (client, direct_client) =
        crate::build_async_http_clients_with_direct_fallback(Some(&app_handle), None, 90)?;
    let response = client
        .get("https://api.unmind.art/v1/ai/models")
        .bearer_auth(&access_token)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(primary_error) if primary_error.is_connect() && direct_client.is_some() => {
            let primary_detail = crate::describe_reqwest_error(&primary_error);
            direct_client
                .as_ref()
                .expect("direct client checked above")
                .get("https://api.unmind.art/v1/ai/models")
                .bearer_auth(&access_token)
                .send()
                .await
                .map_err(|direct_error| {
                    format!(
                        "钱包模型列表请求失败：自动代理线路 {primary_detail}；直连重试 {}",
                        crate::describe_reqwest_error(&direct_error)
                    )
                })?
        }
        Err(error) => {
            return Err(format!(
                "钱包模型列表请求失败：{}",
                crate::describe_reqwest_error(&error)
            ));
        }
    };
    let status = response.status();
    crate::commands::license::observe_cloud_auth_rejection(
        &app_handle,
        &access_token,
        status,
        "chat_models",
    );
    let value = response.json::<Value>().await.map_err(|error| {
        crate::commands::license::observe_cloud_response_failure(
            &app_handle,
            status,
            "chat_models",
            &error,
        );
        format!("读取钱包模型列表失败：{error}")
    })?;
    if !status.is_success() {
        return Err(format!("钱包模型列表 HTTP {status}"));
    }
    Ok(value
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn legacy_settings_reach_wallet_login_at_the_actual_native_provider_entry() {
        use tauri::Manager;

        let fixture_dir =
            std::env::temp_dir().join(format!("drawer-wallet-agent-{}", uuid_like_id()));
        fs::create_dir(&fixture_dir).expect("isolated test fixture");
        let mut context = tauri::generate_context!();
        // Desktop Tauri resolves its data directory using the configured identifier.
        context.config_mut().identifier = fixture_dir.to_str().expect("UTF-8 fixture path").into();
        context.config_mut().app.windows.clear();
        let app = tauri::Builder::<tauri::Wry>::default()
            .any_thread()
            .manage(AgentRuntimeState::default())
            .build(context)
            .expect("windowless test app");
        let handle = app.handle();
        assert_eq!(handle.path().app_data_dir().unwrap(), fixture_dir);
        let path = fixture_dir.join(AGENT_SETTINGS_FILE);
        let config = json!({
            "provider": "codex",
            "apiProvider": "private-upstream",
            "apiGatewayKind": "xais",
            "apiModel": "private-model",
            "apiBaseUrl": "http://127.0.0.1:1/v1",
            "apiKey": "old-private-key",
            "apiHeaders": { "X-Private": "fixture-secret" },
            "codexExecutable": "retired-codex.exe",
            "codexModel": "external-model",
            "systemPrompt": "Keep my prompt.",
            "approvalMode": "auto",
            "retainHistory": false
        });
        for (provider, api_provider, source, expected_model) in [
            (
                "codex",
                "unmind-wallet",
                "user_settings",
                DEFAULT_WALLET_MODEL,
            ),
            (
                "openai-compatible",
                "private-upstream",
                "user_settings",
                DEFAULT_WALLET_MODEL,
            ),
            (
                "openai-compatible",
                "",
                "license_managed",
                DEFAULT_WALLET_MODEL,
            ),
            ("openai-compatible", "", "inherited", DEFAULT_WALLET_MODEL),
            ("unmind-wallet", "", "cloud_wallet", "gpt-5.4-mini"),
            (
                "openai-compatible",
                "unmind-wallet",
                "cloud_wallet",
                "gpt-5.4-mini",
            ),
        ] {
            let mut old = config.clone();
            old["provider"] = json!(provider);
            old["apiProvider"] = json!(api_provider);
            old["apiCredentialSource"] = json!(source);
            if source == "cloud_wallet" {
                old["apiModel"] = json!("5.4-mini");
            }
            let original = serde_json::to_string(&old).unwrap();
            fs::write(&path, &original).unwrap();
            let loaded = serde_json::to_value(agent_load_settings(handle.clone())).unwrap();
            assert_eq!(
                loaded,
                json!({
                    "provider": "openai-compatible",
                    "apiProvider": "unmind-wallet",
                    "apiCredentialSource": "cloud_wallet",
                    "apiModel": expected_model,
                    "systemPrompt": "Keep my prompt.",
                    "approvalMode": "auto",
                    "retainHistory": false
                })
            );
            let request = chat_request_with_content(json!("offline fixture"));
            let (chat, models) = tauri::async_runtime::block_on(async {
                let chat =
                    run_model_provider_request(handle.clone(), handle.state(), request).await;
                let models = agent_list_openai_models(handle.clone()).await;
                (chat, models)
            });
            // Both native paths fail at wallet login before sending any request.
            assert!(chat.unwrap_err().starts_with("license_missing:"));
            assert!(models.unwrap_err().starts_with("license_missing:"));
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
        }

        let preferences = json!({
            "apiModel": "gpt-5.4-mini", "systemPrompt": "Keep my prompt.",
            "approvalMode": "auto", "retainHistory": false
        });
        let mut legacy_input = config;
        legacy_input["apiModel"] = json!("gpt-5.4-mini");
        // Both caller versions save the same four fields and retain the wallet selection on reload.
        for input in [legacy_input, preferences.clone()] {
            let input: AgentSettingsInput = serde_json::from_value(input).unwrap();
            let saved =
                serde_json::to_value(agent_save_settings(handle.clone(), input).unwrap()).unwrap();
            let persisted: Value =
                serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(persisted, preferences);
            assert_eq!(saved["apiProvider"], WALLET_PROVIDER);
            assert!(saved.get("apiKey").is_none());
            let reloaded = serde_json::to_value(agent_load_settings(handle.clone())).unwrap();
            assert_eq!(reloaded, saved);
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(fixture_dir).unwrap();
    }

    #[test]
    fn openai_choice_parser_keeps_content_reasoning_and_tool_deltas_separate() {
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut tool_calls = BTreeMap::new();
        let first = merge_openai_choice_data(
            &json!({
                "delta": {
                    "reasoning_content": "公开摘要 ",
                    "tool_calls": [{
                        "index": 0,
                        "id": "call-1",
                        "function": { "name": "search_", "arguments": "{\"query\":" }
                    }]
                }
            }),
            &mut content,
            &mut reasoning,
            &mut tool_calls,
        );
        let second = merge_openai_choice_data(
            &json!({
                "delta": {
                    "content": "最终正文",
                    "tool_calls": [{
                        "index": 0,
                        "function": { "name": "assets", "arguments": "\"car\"}" }
                    }]
                }
            }),
            &mut content,
            &mut reasoning,
            &mut tool_calls,
        );

        assert_eq!(first.reasoning, "公开摘要 ");
        assert_eq!(second.content, "最终正文");
        assert_eq!(reasoning, "公开摘要 ");
        assert_eq!(content, "最终正文");
        let tool = tool_calls.get(&0).expect("tool call accumulated");
        assert_eq!(tool.id, "call-1");
        assert_eq!(tool.name, "search_assets");
        assert_eq!(tool.arguments, "{\"query\":\"car\"}");
    }

    #[test]
    fn native_tool_arguments_preserve_gateway_objects_and_streamed_scripts() {
        let script = "import rhinoscriptsyntax as rs\nrs.AddBox(points)";
        for tool_name in ["rhino_native_run_python", "rhino_native_set_layer_material"] {
            let mut calls = BTreeMap::new();
            let expected = json!({ "script": script, "enabled": false, "count": 0 });
            let update = merge_openai_choice_data(
                &json!({"message": {"tool_calls": [{"id":"native-call", "function": {"name":tool_name, "arguments":expected}}]}}),
                &mut String::new(),
                &mut String::new(),
                &mut calls,
            );
            assert_eq!(
                serde_json::from_str::<Value>(&calls[&0].arguments).unwrap(),
                expected
            );
            assert_eq!(
                serde_json::from_str::<Value>(&update.tool_calls[0].arguments_delta).unwrap(),
                expected
            );
        }
        let mut calls = BTreeMap::new();
        for fragment in [
            r#"{"script":"import rhino"#,
            r#"scriptsyntax as rs\nrs.AddBox(points)"}"#,
        ] {
            merge_openai_choice_data(
                &json!({"delta": {"tool_calls": [{"index":0, "function": {"arguments":fragment}}]}}),
                &mut String::new(),
                &mut String::new(),
                &mut calls,
            );
        }
        assert_eq!(
            serde_json::from_str::<Value>(&calls[&0].arguments).unwrap()["script"],
            script
        );
    }

    #[test]
    fn explicit_empty_refusal_retains_a_safe_finish_reason() {
        let raw = "private provider detail";
        for choice in [
            json!({"message":{"content":null, "refusal":raw}}),
            json!({"delta":null, "message":{"content":"", "refusal":raw}}),
            json!({"delta":{"refusal":raw}}),
        ] {
            let mut content = String::new();
            let mut calls = BTreeMap::new();
            merge_openai_choice_data(&choice, &mut content, &mut String::new(), &mut calls);
            assert!(content.is_empty() && calls.is_empty());
            let value = json!({"choices":[choice]});
            for finish in [None, Some("stop".into()), Some("completed".into())] {
                assert_eq!(classify_empty_chat_finish(&value, finish).as_deref(), Some("refusal"));
            }
            for finish in ["content_filter", "length", "tool_calls"] {
                assert_eq!(classify_empty_chat_finish(&value, Some(finish.into())).as_deref(), Some(finish));
            }
        }
        for refusal in [Value::Null, json!(" \u{200b} ")] {
            let value = json!({"choices":[{"message":{"refusal":refusal}}]});
            assert_eq!(classify_empty_chat_finish(&value, None), None);
        }
        let mut content = String::new();
        let mut calls = BTreeMap::new();
        let mixed = json!({"delta":null,"message":{"content":"progress","refusal":raw,
            "tool_calls":[{"id":"a","function":{"name":"inspect","arguments":"{}"}}]}});
        merge_openai_choice_data(&mixed, &mut content, &mut String::new(), &mut calls);
        assert_eq!(content, "progress");
        assert_eq!(calls[&0].name, "inspect");
    }

    #[test]
    fn chat_completions_fixtures_extract_message_and_stream_content_variants() {
        let fixtures = [
            json!({
                "choices": [{ "message": { "content": "完整正文" }, "finish_reason": "stop" }]
            }),
            json!({
                "choices": [{
                    "message": {
                        "content": [
                            { "type": "text", "text": "数组" },
                            { "type": "output_text", "text": "正文" }
                        ]
                    }
                }]
            }),
            json!({
                "choices": [{
                    "delta": {
                        "content": [{ "type": "text", "text": "流式正文" }]
                    }
                }]
            }),
            json!({
                "choices": [{
                    "message": {
                        "content": [{ "type": "text", "value": "兼容正文" }]
                    }
                }]
            }),
        ];
        let expected = ["完整正文", "数组正文", "流式正文", "兼容正文"];

        for (fixture, expected_text) in fixtures.iter().zip(expected) {
            let choice = fixture
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|choices| choices.first())
                .expect("chat completion choice");
            let mut content = String::new();
            let mut reasoning = String::new();
            let mut tool_calls = BTreeMap::new();
            merge_openai_choice_data(choice, &mut content, &mut reasoning, &mut tool_calls);
            assert_eq!(content, expected_text);
        }
    }

    #[test]
    fn responses_fixtures_extract_output_parts_output_text_and_delta() {
        let output_fixture = json!({
            "id": "resp-1",
            "status": "completed",
            "output": [{
                "type": "message",
                "content": [
                    { "type": "output_text", "text": "第一段" },
                    { "type": "text", "content": { "text": "第二段" } }
                ]
            }]
        });
        assert_eq!(
            openai_responses_output_message_text(&output_fixture),
            "第一段第二段"
        );

        let top_level_output_text = json!({ "output_text": "顶层正文" });
        assert_eq!(
            openai_responses_explicit_output_text(&top_level_output_text),
            "顶层正文"
        );

        let completed_event = json!({
            "type": "response.completed",
            "response": { "output_text": [{ "text": "嵌套正文" }] }
        });
        assert_eq!(
            openai_responses_explicit_output_text(&completed_event),
            "嵌套正文"
        );

        let delta_event = json!({
            "type": "response.output_text.delta",
            "delta": "增量正文"
        });
        assert_eq!(
            delta_event
                .get("delta")
                .map(openai_text_value)
                .unwrap_or_default(),
            "增量正文"
        );
    }

    #[test]
    fn empty_response_diagnostics_keep_only_shape_metadata() {
        let mut diagnostics = OpenAiResponseDiagnostics::default();
        diagnostics.observe(&json!({
            "choices": [{
                "message": { "content": "SENSITIVE_RESPONSE_TEXT" },
                "finish_reason": "stop"
            }],
            "usage": { "output_tokens": 0 }
        }));

        let rendered = format!("{diagnostics:?}");
        assert_eq!(diagnostics.protocol(), "chat_completions");
        assert!(diagnostics.top_level_fields.contains("choices:array"));
        assert!(diagnostics.message_content_types.contains("string"));
        assert!(!rendered.contains("SENSITIVE_RESPONSE_TEXT"));
    }

    #[test]
    fn openai_reasoning_parser_accepts_common_public_summary_shapes() {
        for (field, value) in [
            ("reasoning_content", json!("A")),
            ("reasoning", json!({ "text": "B" })),
            ("reasoning_summary", json!([{ "text": "C" }])),
            ("reasoning_text", json!({ "content": "D" })),
        ] {
            let mut delta = serde_json::Map::new();
            delta.insert(field.to_string(), value);
            assert!(!openai_reasoning_delta(&Value::Object(delta)).is_empty());
        }
        assert_eq!(
            openai_reasoning_delta(&json!({ "content": "ordinary" })),
            ""
        );
    }

    #[test]
    fn wallet_openai_usage_parser_supports_chat_and_responses_shapes() {
        let chat = json!({ "usage": { "output_tokens": 4 } });
        assert_eq!(
            openai_usage_value(&chat)
                .and_then(|value| value.get("output_tokens"))
                .and_then(Value::as_i64),
            Some(4)
        );
        for invalid in [json!(null), json!("unknown"), json!(5), json!([])] {
            assert!(openai_usage_value(&json!({ "usage": invalid })).is_none());
            let nested =
                json!({ "usage": invalid, "response": { "usage": { "output_tokens": 8 } } });
            assert_eq!(
                openai_usage_value(&nested),
                nested.pointer("/response/usage")
            );
        }
        let responses = json!({ "response": { "usage": { "output_tokens": 8 } } });
        assert_eq!(
            openai_usage_value(&responses),
            responses
                .get("response")
                .and_then(|value| value.get("usage"))
        );
    }

    fn chat_request_with_content(content: Value) -> AgentOpenAiChatRequest {
        AgentOpenAiChatRequest {
            request_id: "request-1".to_string(),
            messages: vec![json!({ "role": "user", "content": content })],
            tools: Vec::new(),
            tool_choice: None,
            model: Some("gpt-5.6-terra".to_string()),
            stream: true,
            reasoning_effort: None,
            usage_context: None,
            task_events: None,
            expected_wallet_account_key: None,
            original_task_reconciliation: None,
        }
    }

    #[test]
    fn runtime_account_key_validates_the_actual_post_and_refreshed_token() {
        use base64::Engine as _;
        let token = |subject: &str| {
            format!(
                "header.{}.signature",
                base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(serde_json::to_vec(&json!({"sub":subject})).unwrap())
            )
        };
        let admitted = hex::encode(Sha256::digest(b"account-a"));
        assert!(validate_wallet_token_account_key(&token("account-a"), Some(&admitted)).is_ok());
        // Admission was checked with A, but the final cloud refresh returned B.
        assert!(validate_wallet_token_account_key(&token("account-b"), Some(&admitted)).is_err());
        assert!(validate_wallet_token_account_key("malformed-token", Some(&admitted)).is_err());
        assert!(validate_wallet_token_account_key(&token("account-a"), Some("account-a")).is_err());
        assert!(validate_wallet_token_account_key("legacy-token", None).is_ok());
    }

    #[test]
    fn renderer_cannot_override_the_native_runtime_account_binding() {
        let request: AgentOpenAiChatRequest = serde_json::from_value(json!({
            "requestId":"runtime-account-test", "messages":[{"role":"user","content":"hello"}],
            "expectedWalletAccountKey":hex::encode(Sha256::digest(b"forged-account")),
        }))
        .unwrap();
        assert!(request.expected_wallet_account_key.is_none());
        assert!(request.task_events.is_none());
    }

    #[test]
    fn six_high_resolution_vision_attachments_remain_a_small_url_only_request() {
        let content = (0..6)
            .flat_map(|index| {
                vec![
                    json!({ "type": "text", "text": format!("图片附件 {}", index + 1) }),
                    json!({
                        "type": "image_url",
                        "image_url": {
                            "url": format!("https://vision.example.test/temporary/image-{index}.jpg"),
                            "detail": "low",
                        }
                    }),
                ]
            })
            .collect::<Vec<_>>();
        let stats = validate_chat_request_size(&chat_request_with_content(Value::Array(content)))
            .expect("URL-only vision request should pass");
        assert_eq!(stats.vision_image_count, 6);
        assert_eq!(stats.inline_image_bytes, 0);
        assert!(stats.request_bytes < 16 * 1024);
    }

    #[test]
    fn workflow_analysis_prepares_large_inline_image_and_preserves_detail() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let image = screenshots::image::DynamicImage::new_rgb8(1100, 1000);
        let mut file = std::io::Cursor::new(Vec::new());
        image
            .write_to(&mut file, screenshots::image::ImageOutputFormat::Bmp)
            .unwrap();
        let bytes = file.into_inner();
        assert!(bytes.len() > MAX_INLINE_VISION_BYTES);
        let url = format!("data:image/bmp;base64,{}", STANDARD.encode(bytes));
        let mut part = json!({"type":"image_url","image_url":{"url":url,"detail":"high"}});
        prepare_inline_vision_part(&mut part).unwrap();
        assert_eq!(part["image_url"]["detail"], "high");
        let (mime, data) =
            crate::decode_data_url(part["image_url"]["url"].as_str().unwrap()).unwrap();
        assert_eq!(mime, "image/jpeg");
        assert!(data.len() <= MAX_INLINE_VISION_BYTES);
        assert_eq!(
            screenshots::image::load_from_memory(&data).unwrap().width(),
            1100
        );
        validate_chat_request_size(&chat_request_with_content(json!([part]))).unwrap();
    }

    #[test]
    fn oversized_inline_vision_image_is_rejected_before_provider_submission() {
        let encoded = "A".repeat((MAX_INLINE_VISION_BYTES + 1) * 4 / 3 + 8);
        let request = chat_request_with_content(json!([{
            "type": "image_url",
            "image_url": { "url": format!("data:image/jpeg;base64,{encoded}") }
        }]));
        assert_eq!(
            validate_chat_request_size(&request).unwrap_err(),
            "单张图片附件超过 2.5 MB，请压缩后重试。"
        );
    }

    #[test]
    fn complete_chat_request_size_is_not_capped_locally() {
        let content = "x".repeat(5 * 1024 * 1024);
        let stats = validate_chat_request_size(&chat_request_with_content(Value::String(content)))
            .expect("large text-only requests should not be blocked locally");
        assert!(stats.request_bytes > 4 * 1024 * 1024);
    }

    #[test]
    fn tiny_inline_vision_fallback_remains_available() {
        let request = chat_request_with_content(json!([{
            "type": "image_url",
            "image_url": { "url": "data:image/png;base64,QUJD" }
        }]));
        let stats = validate_chat_request_size(&request).expect("tiny inline image should pass");
        assert_eq!(stats.vision_image_count, 1);
        assert_eq!(stats.inline_image_bytes, 3);
    }

    #[test]
    fn inspiration_analysis_payload_keeps_the_server_contract_exact() {
        let payload = build_inspiration_analysis_payload(&AgentInspirationAnalysisRequest {
            item_id: "image-1".to_string(),
            image_source: "data:image/jpeg;base64,AA==".to_string(),
            user_tags: Vec::new(),
            user_notes: Vec::new(),
            existing_profile: None,
        });
        let keys = payload
            .as_object()
            .expect("payload object")
            .keys()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(
            keys,
            std::collections::BTreeSet::from([
                "existingProfile",
                "imageSource",
                "itemId",
                "userNotes",
                "userTags",
            ])
        );
        assert!(payload.get("analysisPrompt").is_none());
        assert!(payload.get("analysisVersion").is_none());
        assert!(payload.get("maxOutputTokens").is_none());
    }

    #[test]
    fn api_model_aliases_are_normalized() {
        assert_eq!(normalize_api_model("gpt5.5"), "gpt-5.5");
        assert_eq!(normalize_api_model("5.4-mini"), "gpt-5.4-mini");
        assert_eq!(normalize_api_model("custom-model"), "custom-model");
    }

    #[test]
    fn wallet_agent_model_prefers_request_and_falls_back_safely() {
        assert_eq!(
            resolve_wallet_agent_model(Some(" gpt-5.6-sol "), "configured-model"),
            Some("gpt-5.6-sol".to_string())
        );
        assert_eq!(
            resolve_wallet_agent_model(None, " configured-model "),
            Some("configured-model".to_string())
        );
        assert_eq!(resolve_wallet_agent_model(Some("  "), ""), None);
        assert_eq!(resolve_wallet_agent_model(Some("unmind-agent"), ""), None);
        assert_eq!(
            resolve_wallet_agent_model(Some("default"), "gpt-5.6-sol"),
            None
        );
    }

    #[test]
    fn internal_automatic_model_bypasses_stale_configured_wallet_model() {
        assert_eq!(
            resolve_wallet_agent_model_for_request(None, "old-model", true),
            None
        );
        assert_eq!(
            resolve_wallet_agent_model_for_request(Some("default"), "old-model", true),
            None
        );
        assert_eq!(
            resolve_wallet_agent_model_for_request(None, "configured-model", false),
            Some("configured-model".to_string())
        );
    }

    #[test]
    fn only_known_internal_agent_contexts_bypass_stale_client_model_defaults() {
        assert!(is_internal_agent_usage_context("workflow"));
        assert!(is_internal_agent_usage_context("three_scene_analysis"));
        assert!(is_internal_agent_usage_context("system_internal"));
        assert!(!is_internal_agent_usage_context("chat"));
        assert!(!is_internal_agent_usage_context(""));
    }

    #[test]
    fn legacy_internal_request_ids_keep_old_clients_compatible() {
        assert_eq!(
            resolve_agent_usage_context(None, "canvas_text_agent_123"),
            "canvas_text_agent"
        );
        assert_eq!(
            resolve_agent_usage_context(None, "workflow-planner-api-123"),
            "workflow"
        );
        assert_eq!(
            resolve_agent_usage_context(None, "chat-request-123"),
            "chat"
        );
        assert_eq!(
            resolve_agent_usage_context(Some("chat"), "workflow-planner-api-123"),
            "workflow"
        );
        assert_eq!(
            resolve_agent_usage_context(Some(" CANVAS_TEXT_AGENT "), "request-123"),
            "canvas_text_agent"
        );
        assert_eq!(
            resolve_agent_usage_context(Some("unknown"), "request-123"),
            "chat"
        );
    }

    #[test]
    fn wallet_reasoning_defaults_to_omission_and_is_limited_to_chat() {
        let mut request = chat_request_with_content(json!("hello"));
        request.usage_context = Some("chat".into());
        assert!(build_agent_wallet_payload(&request).get("reasoningEffort").is_none());
        request.reasoning_effort = Some("none".into());
        assert_eq!(build_agent_wallet_payload(&request)["reasoningEffort"], "none");
        request.usage_context = Some("system_internal".into());
        assert!(build_agent_wallet_payload(&request).get("reasoningEffort").is_none());
    }

    #[test]
    fn wallet_requests_always_forward_the_resolved_usage_context() {
        let mut request = chat_request_with_content(json!("hello"));
        request.request_id = "canvas_text_agent_legacy".to_string();
        request.usage_context = None;

        let (normalized, context) = normalize_wallet_agent_request(request);

        assert_eq!(context, "canvas_text_agent");
        assert_eq!(
            normalized.usage_context.as_deref(),
            Some("canvas_text_agent")
        );

        let forwarded = normalized.clone();
        assert_eq!(
            forwarded.usage_context.as_deref(),
            Some("canvas_text_agent")
        );
    }

    #[test]
    fn wallet_task_polling_uses_bounded_exponential_backoff() {
        let mut attempts = chat_reconnect::Backoff::default();
        for cap in [500, 1000, 2000, 4000, 8000, 10000, 10000, 10000] {
            let delay = attempts.next(true, chat_reconnect::INITIAL_DELAY).unwrap();
            assert!((cap / 2..=cap).contains(&delay.as_millis()));
        }
        for _ in 0..5 {
            assert!(attempts.next(false, chat_reconnect::INITIAL_DELAY).is_some());
        }
        assert!(attempts.next(false, chat_reconnect::INITIAL_DELAY).is_none());
    }

    #[test]
    fn wallet_task_polling_stops_for_every_terminal_status() {
        assert!(wallet_task_is_terminal("succeeded"));
        assert!(wallet_task_is_terminal("failed"));
        assert!(wallet_task_is_terminal("cancelled"));
        assert!(!wallet_task_is_terminal("queued"));
        assert!(!wallet_task_is_terminal("running"));
    }

    #[test]
    fn wallet_task_polling_retries_transient_and_server_http_errors() {
        assert!(wallet_poll_status_is_retryable(
            reqwest::StatusCode::REQUEST_TIMEOUT
        ));
        assert!(wallet_poll_status_is_retryable(
            reqwest::StatusCode::TOO_MANY_REQUESTS
        ));
        assert!(wallet_poll_status_is_retryable(
            reqwest::StatusCode::SERVICE_UNAVAILABLE
        ));
        assert!(wallet_poll_status_is_retryable(
            reqwest::StatusCode::GATEWAY_TIMEOUT
        ));
        assert!(wallet_poll_status_is_retryable(
            reqwest::StatusCode::INTERNAL_SERVER_ERROR
        ));
        assert!(!wallet_poll_status_is_retryable(
            reqwest::StatusCode::BAD_REQUEST
        ));
        assert!(!wallet_poll_status_is_retryable(
            reqwest::StatusCode::UNAUTHORIZED
        ));
    }

    #[test]
    fn wallet_submission_timeout_is_ninety_seconds() {
        assert_eq!(WALLET_TASK_SUBMISSION_TIMEOUT_SECS, 90);
    }

    #[test]
    fn recoverable_poll_errors_keep_the_task_available_for_resume() {
        let success: Result<(), WalletTaskPollError> = Ok(());
        let recoverable: Result<(), WalletTaskPollError> =
            Err(WalletTaskPollError::recoverable("temporary"));
        let terminal: Result<(), WalletTaskPollError> =
            Err(WalletTaskPollError::terminal("finished"));
        assert!(!wallet_task_mapping_should_be_removed(&success));
        assert!(!wallet_task_mapping_should_be_removed(&recoverable));
        assert!(wallet_task_mapping_should_be_removed(&terminal));
    }

    #[test]
    fn wallet_submission_only_retries_an_unsent_connect_failure() {
        assert!(wallet_submission_allows_direct_retry(true, true, false));
        assert!(!wallet_submission_allows_direct_retry(true, true, true));
        assert!(!wallet_submission_allows_direct_retry(true, false, false));
        assert!(!wallet_submission_allows_direct_retry(false, true, false));
    }

    #[test]
    fn wallet_submission_only_downgrades_tool_choice_for_the_old_strict_schema() {
        let payload = json!({
            "messages": [{ "role": "user", "content": "分别出图" }],
            "tools": [],
            "toolChoice": {
                "type": "function",
                "function": { "name": "generate_image_variants" }
            }
        });
        let old_server_error = json!({
            "error": "invalid_request",
            "message": "异步任务请求格式无效"
        });

        assert!(wallet_task_submission_allows_legacy_tool_choice_retry(
            "agent_chat",
            &payload,
            reqwest::StatusCode::BAD_REQUEST,
            &old_server_error,
        ));
        assert!(!wallet_task_submission_allows_legacy_tool_choice_retry(
            "agent_chat",
            &payload,
            reqwest::StatusCode::UNAUTHORIZED,
            &old_server_error,
        ));
        assert!(!wallet_task_submission_allows_legacy_tool_choice_retry(
            "inspiration_analysis",
            &payload,
            reqwest::StatusCode::BAD_REQUEST,
            &old_server_error,
        ));
        assert_eq!(
            wallet_task_payload_without_tool_choice(&payload),
            Some(json!({
                "messages": [{ "role": "user", "content": "分别出图" }],
                "tools": []
            }))
        );
    }

    #[test]
    fn wallet_task_polling_observes_request_cancellation() {
        let cancellations = Arc::new(Mutex::new(HashSet::from(["request-1".to_string()])));
        assert!(openai_request_cancelled(&cancellations, "request-1"));
        assert!(!openai_request_cancelled(&cancellations, "request-2"));
    }
}

#[cfg(test)]
mod wallet_text_submit_transport_tests {
    use super::{send_wallet_task_submission, WalletTaskSubmitClients};
    use rcgen::generate_simple_self_signed;
    use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig, ServerConnection, StreamOwned};
    use serde_json::{json, Value};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{Arc, Mutex},
        thread,
        time::{Duration, Instant},
    };

    fn body(context: &str) -> Value {
        json!({ "type": "agent_chat", "requestId": "same-text-task-receipt", "payload": {
            "usageContext": context, "messages": [{ "role": "user", "content": "fixture" }], "tools": []
        } })
    }

    fn read_request(stream: &mut impl Read) -> Vec<u8> {
        let mut request = Vec::new();
        loop {
            let mut buffer = [0; 4096];
            let read = stream.read(&mut buffer).unwrap();
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
            if let Some(end) = request
                .windows(4)
                .position(|bytes| bytes == b"\r\n\r\n")
                .map(|index| index + 4)
            {
                let length = String::from_utf8_lossy(&request[..end])
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                if request.len() >= end + length {
                    break;
                }
            }
        }
        request
    }

    fn tls_origin(
        response: Vec<u8>,
        delay: Duration,
        write_first: bool,
    ) -> (
        String,
        reqwest::Certificate,
        Arc<Mutex<Vec<u8>>>,
        thread::JoinHandle<()>,
    ) {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let certified = generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
        let certificate = reqwest::Certificate::from_der(certified.cert.der()).unwrap();
        let config = Arc::new(
            ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(
                    vec![certified.cert.der().clone()],
                    PrivatePkcs8KeyDer::from(certified.key_pair.serialize_der()).into(),
                )
                .unwrap(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "https://localhost:{}/v1/ai/tasks",
            listener.local_addr().unwrap().port()
        );
        listener.set_nonblocking(true).unwrap();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let capture = captured.clone();
        let server = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(3);
            let tcp = 'accept: loop {
                assert!(
                    Instant::now() < deadline,
                    "origin did not receive a TLS request"
                );
                match listener.accept() {
                    Ok((tcp, _)) => {
                        tcp.set_nonblocking(false).unwrap();
                        let remaining = deadline.saturating_duration_since(Instant::now());
                        tcp.set_read_timeout(Some(remaining.min(Duration::from_secs(2))))
                            .unwrap();
                        // Local proxy discovery can reach an ephemeral test port
                        // before the client with plaintext SOCKS5/HTTP CONNECT.
                        // Leave every TLS record type to rustls so malformed TLS
                        // and actual request failures still fail this fixture.
                        let mut first_byte = [0];
                        let count = tcp.peek(&mut first_byte).unwrap();
                        if count == 0 || matches!(first_byte[0], 20..=23) {
                            break 'accept tcp;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            Instant::now() < deadline,
                            "origin did not receive a request"
                        );
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("fixture accept failed: {error}"),
                }
            };
            let mut stream = StreamOwned::new(ServerConnection::new(config).unwrap(), tcp);
            *capture.lock().unwrap() = read_request(&mut stream);
            if write_first {
                let _ = stream.write_all(&response);
                let _ = stream.flush();
            }
            thread::sleep(delay);
            if !write_first {
                let _ = stream.write_all(&response);
                let _ = stream.flush();
            }
        });
        (url, certificate, captured, server)
    }

    fn direct(certificate: &reqwest::Certificate) -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .add_root_certificate(certificate.clone())
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(1))
            .build()
            .unwrap()
    }

    #[test]
    fn chat_submission_lookup_recovers_only_the_original_receipt_by_get() {
        for recorded_id in ["round-id", "other-round"] {
            let payload = json!({ "taskId": "previous-task", "status": "running",
                "type": "agent_chat", "requestId": recorded_id })
            .to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(), payload
            );
            let (url, certificate, received, server) =
                tls_origin(response.into_bytes(), Duration::ZERO, true);
            let result = tauri::async_runtime::block_on(super::chat_reconnect::recover(
                &direct(&certificate),
                None,
                false,
                &url,
                "fixture-token",
                || async { Ok("fixture-token".to_string()) },
                &json!({"type":"agent_chat","requestId":"round-id"}),
                &|| false,
                |_| {},
                Duration::ZERO,
                false, Duration::ZERO,
            ));
            server.join().unwrap();
            assert!(received
                .lock()
                .unwrap()
                .starts_with(b"GET /v1/ai/tasks/by-request/agent_chat/round-id HTTP/1.1"));
            if recorded_id == "round-id" {
                assert_eq!(result.unwrap().0.task_id, "previous-task");
            } else {
                assert!(matches!(result, Err(error) if error.contains("不匹配")));
            }
        }
    }

    #[test]
    fn chat_submission_lookup_polls_delayed_registration_and_stops_on_cancel_or_denial() {
        let receipt = r#"{"requestId":"round-id","type":"agent_chat","taskId":"original","status":"running"}"#;
        for (statuses, cancelled, expected) in [
            (vec![404, 503, 200], false, "original"),
            (vec![0, 0, 0, 0, 0, 0, 0, 200], false, "original"),
            ([vec![503; 21], vec![200]].concat(), false, "original"),
            (vec![404; 6], false, "暂时无法确认"),
            (vec![404], true, "取消"),
            (vec![403], false, "403"),
        ] {
            let origin = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/tasks", origin.local_addr().unwrap());
            let server = thread::spawn(move || {
                for status in statuses {
                    let (mut stream, _) = origin.accept().unwrap();
                    let request = read_request(&mut stream);
                    assert!(
                        request.starts_with(b"GET /tasks/by-request/agent_chat/round-id HTTP/1.1")
                    );
                    if status == 0 {
                        // Disconnect without returning HTTP headers.
                        continue;
                    }
                    let body = if status == 200 { receipt } else { "" };
                    write!(stream, "HTTP/1.1 {status} fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            });
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let attempts = Mutex::new(Vec::new());
            let result = tauri::async_runtime::block_on(super::chat_reconnect::recover(
                &client,
                None,
                false,
                &url,
                "fixture-token",
                || async { Ok("fixture-token".to_string()) },
                &json!({"type":"agent_chat","requestId":"round-id"}),
                &|| cancelled,
                |n| attempts.lock().unwrap().push(n),
                Duration::ZERO,
                false, Duration::ZERO,
            ));
            if cancelled {
                assert!(attempts.lock().unwrap().is_empty());
            }
            if expected == "暂时无法确认" {
                assert_eq!(*attempts.lock().unwrap(), vec![1, 2, 3, 4, 5, 6]);
            }
            assert!(match result {
                Ok((task, false)) => task.task_id == expected,
                Err(detail) => detail.contains(expected),
                _ => false,
            });
            server.join().unwrap();
        }
    }

    #[test]
    fn chat_reconnect_recovers_the_same_step_after_twenty_missing_receipts() {
        // Real loopback HTTP, no model provider. Simulate a series of POSTs
        // that never register, then acceptance with a lost response body.
        let mut original = body("chat");
        original["protocolVersion"] = json!(2);
        let expected = original.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/ai/tasks", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let mut posts = 0;
            let mut reads = 0;
            let missing = r#"{"error":"not_found","message":"任务不存在或已过期"}"#;
            let found = r#"{"type":"agent_chat","requestId":"same-text-task-receipt","taskId":"one","status":"running"}"#;
            loop {
                let (mut socket, _) = listener.accept().unwrap();
                let wire = String::from_utf8(read_request(&mut socket)).unwrap();
                let (headers, payload) = wire.split_once("\r\n\r\n").unwrap();
                let (status, body) = if headers.starts_with("GET /v1/ai/tasks/by-request/agent_chat/same-text-task-receipt ") {
                    reads += 1;
                    if reads > 22 { (200, found) } else { (404, missing) }
                } else {
                    assert!(headers.starts_with("POST /v1/ai/tasks "));
                    assert_eq!(serde_json::from_str::<Value>(payload).unwrap(), expected);
                    posts += 1;
                    assert_eq!(reads, posts);
                    assert!(posts <= 21, "never submit again after 202");
                    if posts < 21 { (503, "{}") } else { (202, "{") }
                };
                write!(socket, "HTTP/1.1 {status} fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                if status == 200 { return (reads, posts); }
            }
        });
        let client = reqwest::Client::builder().no_proxy().retry(reqwest::retry::never()).build().unwrap();
        let result = tauri::async_runtime::block_on(async {
            tokio::time::timeout(Duration::from_secs(5), super::chat_reconnect::recover(
                &client, None, false, &url, "fixture-token", || async { Ok("fixture-token".into()) },
                &original, &|| false, |_| {}, Duration::ZERO, false, Duration::ZERO,
            )).await.unwrap().unwrap()
        });
        assert_eq!(result.0.task_id, "one");
        assert_eq!(server.join().unwrap(), (23, 21));
    }

    #[test]
    fn chat_reconnect_rejects_account_changes_and_redirected_missing_receipts() {
        let origin = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/tasks", origin.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (mut stream, _) = origin.accept().unwrap();
            assert!(read_request(&mut stream).starts_with(b"GET /tasks/by-request/agent_chat/"));
            write!(stream, "HTTP/1.1 302 Found\r\nLocation: /proxy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            let (mut stream, _) = origin.accept().unwrap();
            assert!(read_request(&mut stream).starts_with(b"GET /proxy "));
            let missing = r#"{"error":"not_found"}"#;
            write!(stream, "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{missing}", missing.len()).unwrap();
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for (token, message) in [("other-token", "账户已切换"), ("fixture-token", "重定向")] {
            let result = tauri::async_runtime::block_on(super::chat_reconnect::recover(
                &client, None, false, &url, "fixture-token",
                || async { Ok(token.to_owned()) }, &body("chat"),
                &|| false, |_| {}, Duration::ZERO, false, Duration::ZERO,
            ));
            assert!(matches!(result, Err(error) if error.contains(message)));
        }
        server.join().unwrap();
    }

    #[test]
    fn chat_reconnect_cancel_interrupts_stalled_handshake_without_restarting_it() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let stopped = AtomicBool::new(false);
        tauri::async_runtime::block_on(async {
            let stalled = async {
                assert!(!stopped.swap(true, Ordering::SeqCst));
                std::future::pending::<()>().await
            };
            let cancelled = || stopped.load(Ordering::SeqCst);
            let wait = super::chat_reconnect::until_cancelled(stalled, &cancelled);
            let result = tokio::time::timeout(Duration::from_secs(2), wait).await;
            assert!(matches!(result, Ok(None)));
        });
    }

    #[test]
    fn chat_reconnect_replays_identical_missing_task_and_recovers_its_lost_receipt() {
        let original = body("chat");
        let expected_body = original.clone();
        let id = original["requestId"].as_str().unwrap();
        let accepted =
            json!({"requestId": id, "type":"agent_chat", "taskId":"one-task", "status":"running"})
                .to_string();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/ai/tasks", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            for (index, phase) in ["GET", "POST", "GET", "POST", "GET"]
                .into_iter()
                .enumerate()
            {
                let (mut socket, _) = listener.accept().unwrap();
                let bytes = read_request(&mut socket);
                let wire = String::from_utf8(bytes).unwrap();
                let (headers, payload) = wire.split_once("\r\n\r\n").unwrap();
                assert!(headers
                    .to_lowercase()
                    .contains("authorization: bearer fixture-token"));
                if phase == "POST" {
                    assert!(headers.starts_with("POST /v1/ai/tasks HTTP"));
                    assert_eq!(
                        serde_json::from_str::<Value>(payload).unwrap(),
                        expected_body
                    );
                    // Lose the response both before registration and after it.
                    continue;
                }
                assert!(headers.starts_with(
                    "GET /v1/ai/tasks/by-request/agent_chat/same-text-task-receipt HTTP"
                ));
                let (status, content) = if index == 4 {
                    (200, accepted.as_str())
                } else {
                    (
                        404,
                        r#"{"error":"not_found","message":"任务不存在或已过期"}"#,
                    )
                };
                write!(socket, "HTTP/1.1 {status} fixture\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{content}", content.len()).unwrap();
            }
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .build()
            .unwrap();
        let attempts = Mutex::new(Vec::new());
        let (task, _) = tauri::async_runtime::block_on(super::chat_reconnect::recover(
            &client,
            None,
            false,
            &url,
            "fixture-token",
            || async { Ok("fixture-token".to_string()) },
            &original,
            &|| false,
            |n| attempts.lock().unwrap().push(n),
            Duration::ZERO,
            false, Duration::ZERO,
        ))
        .unwrap();
        server.join().unwrap();
        assert_eq!(*attempts.lock().unwrap(), vec![1, 2, 3]);
        assert_eq!(task.task_id, "one-task");
    }

    fn stalled_proxy(
        certificate: Option<&reqwest::Certificate>,
    ) -> (reqwest::Client, Arc<Mutex<Vec<u8>>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let capture = captured.clone();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            *capture.lock().unwrap() = read_request(&mut stream);
            thread::sleep(Duration::from_millis(200));
        });
        let mut builder = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(format!("http://{address}")).unwrap())
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_millis(50));
        if let Some(certificate) = certificate {
            builder = builder.add_root_certificate(certificate.clone());
        }
        (builder.build().unwrap(), captured, server)
    }

    fn run(
        clients: &WalletTaskSubmitClients<'_>,
        url: &str,
        body: &Value,
        timeout: Duration,
    ) -> Result<(reqwest::Response, bool), String> {
        tauri::async_runtime::block_on(send_wallet_task_submission(
            clients,
            url,
            "fixture-token",
            body,
            timeout,
        ))
    }

    #[test]
    fn connector_timeout_falls_back_before_one_origin_post_with_the_same_receipt() {
        let accepted = br#"{"taskId":"accepted","status":"queued"}"#;
        let (url, certificate, received, server) = tls_origin(
            [
                format!(
                    "HTTP/1.1 202 Accepted\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    accepted.len()
                )
                .as_bytes(),
                accepted,
            ]
            .concat(),
            Duration::ZERO,
            false,
        );
        let (proxy, proxy_bytes, proxy_server) = stalled_proxy(Some(&certificate));
        let clients = WalletTaskSubmitClients::CanvasTextNoRedirect {
            client: proxy,
            direct_client: Some(direct(&certificate)),
        };
        let expected = body("canvas_text_agent");
        let (response, fallback) = run(&clients, &url, &expected, Duration::from_secs(2)).unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::ACCEPTED);
        assert!(fallback);
        server.join().unwrap();
        proxy_server.join().unwrap();
        assert!(String::from_utf8_lossy(&proxy_bytes.lock().unwrap()).starts_with("CONNECT "));
        let request = received.lock().unwrap();
        let end = request
            .windows(4)
            .position(|bytes| bytes == b"\r\n\r\n")
            .unwrap()
            + 4;
        assert_eq!(
            serde_json::from_slice::<Value>(&request[end..]).unwrap(),
            expected
        );
        assert!(String::from_utf8_lossy(&request).starts_with("POST /v1/ai/tasks "));
    }

    #[test]
    fn ordinary_agent_and_non_canvas_contexts_keep_connect_timeout_rejection() {
        for dedicated in [false, true] {
            let (primary, received, server) = stalled_proxy(None);
            let fallback = reqwest::Client::builder().no_proxy().build().unwrap();
            let clients = if dedicated {
                WalletTaskSubmitClients::CanvasTextNoRedirect {
                    client: primary,
                    direct_client: Some(fallback),
                }
            } else {
                WalletTaskSubmitClients::Standard {
                    client: &primary,
                    direct_client: Some(&fallback),
                }
            };
            let error = run(
                &clients,
                "https://127.0.0.1:1/v1/ai/tasks",
                &body(if dedicated {
                    "chat"
                } else {
                    "canvas_text_agent"
                }),
                Duration::from_secs(1),
            )
            .unwrap_err();
            assert!(error.contains("超时"), "{error}");
            assert!(!error.contains("直连重试"), "{error}");
            server.join().unwrap();
            assert!(String::from_utf8_lossy(&received.lock().unwrap()).starts_with("CONNECT "));
        }
    }

    #[test]
    fn task_submit_factory_does_not_follow_redirects_or_reuse_standard_cache() {
        let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://{}", proxy.local_addr().unwrap());
        drop(proxy);
        let _ = crate::build_async_http_clients_with_direct_fallback(None, Some(&proxy_url), 3)
            .unwrap();
        let (_, direct) = crate::build_wallet_task_submit_http_clients_with_direct_fallback(
            None,
            Some(&proxy_url),
            3,
        )
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/ai/tasks", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_request(&mut stream);
            stream.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:1/v1/ai/tasks\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            request
        });
        let primary = direct.unwrap();
        let clients = WalletTaskSubmitClients::CanvasTextNoRedirect {
            client: primary.clone(),
            direct_client: Some(primary),
        };
        let (response, fallback) = run(
            &clients,
            &url,
            &body("canvas_text_agent"),
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::TEMPORARY_REDIRECT);
        assert!(!fallback);
        assert!(String::from_utf8_lossy(&server.join().unwrap()).starts_with("POST /v1/ai/tasks "));
    }

    #[test]
    fn uploaded_task_eof_and_response_wait_timeout_never_repost() {
        for delay in [Duration::ZERO, Duration::from_secs(1)] {
            let (url, certificate, received, server) = tls_origin(Vec::new(), delay, false);
            let primary = direct(&certificate);
            let clients = WalletTaskSubmitClients::CanvasTextNoRedirect {
                client: primary.clone(),
                direct_client: Some(primary),
            };
            let error = run(
                &clients,
                &url,
                &body("canvas_text_agent"),
                Duration::from_millis(500),
            )
            .unwrap_err();
            assert!(!error.contains("直连重试"), "{error}");
            server.join().unwrap();
            assert!(String::from_utf8_lossy(&received.lock().unwrap())
                .contains("same-text-task-receipt"));
        }
    }

    #[test]
    fn tls_fixture_ignores_foreign_proxy_probes_before_the_actual_request() {
        let (url, certificate, received, server) = tls_origin(Vec::new(), Duration::ZERO, false);
        let port = reqwest::Url::parse(&url).unwrap().port().unwrap();
        let mut probe = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        probe.write_all(&[5, 1, 0]).unwrap();
        drop(probe);
        // A fragmented probe can be rejected from its first non-TLS byte.
        let mut partial_probe = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        partial_probe.write_all(&[5]).unwrap();
        drop(partial_probe);
        let mut http_probe = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        http_probe
            .write_all(b"CONNECT example.invalid:443 HTTP/1.1\r\n\r\n")
            .unwrap();
        drop(http_probe);
        let primary = direct(&certificate);
        let clients = WalletTaskSubmitClients::CanvasTextNoRedirect {
            client: primary.clone(),
            direct_client: Some(primary),
        };
        let error = run(
            &clients,
            &url,
            &body("canvas_text_agent"),
            Duration::from_millis(500),
        )
        .unwrap_err();
        assert!(!error.contains("直连重试"), "{error}");
        server.join().unwrap();
        assert!(String::from_utf8_lossy(&received.lock().unwrap())
            .contains("same-text-task-receipt"));
    }

    #[test]
    fn response_body_timeout_does_not_repost_an_accepted_task() {
        let (url, certificate, received, server) = tls_origin(
            b"HTTP/1.1 202 Accepted\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{}".to_vec(),
            Duration::from_secs(1),
            true,
        );
        let primary = direct(&certificate);
        let clients = WalletTaskSubmitClients::CanvasTextNoRedirect {
            client: primary.clone(),
            direct_client: Some(primary),
        };
        let (response, fallback) = run(
            &clients,
            &url,
            &body("canvas_text_agent"),
            Duration::from_millis(500),
        )
        .unwrap();
        assert!(!fallback);
        assert!(tauri::async_runtime::block_on(response.json::<Value>()).is_err());
        server.join().unwrap();
        assert!(
            String::from_utf8_lossy(&received.lock().unwrap()).contains("same-text-task-receipt")
        );
    }

    #[test]
    fn task_http_rejections_do_not_trigger_a_route_retry() {
        for status in [
            "400 Bad Request",
            "401 Unauthorized",
            "500 Internal Server Error",
        ] {
            let (url, certificate, received, server) = tls_origin(
                format!("HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}")
                    .into_bytes(),
                Duration::ZERO,
                false,
            );
            let primary = direct(&certificate);
            let clients = WalletTaskSubmitClients::CanvasTextNoRedirect {
                client: primary.clone(),
                direct_client: Some(primary),
            };
            let (response, fallback) = run(
                &clients,
                &url,
                &body("canvas_text_agent"),
                Duration::from_secs(1),
            )
            .unwrap();
            assert!(response.status().is_client_error() || response.status().is_server_error());
            assert!(!fallback);
            server.join().unwrap();
            assert!(!received.lock().unwrap().is_empty());
        }
    }
}
