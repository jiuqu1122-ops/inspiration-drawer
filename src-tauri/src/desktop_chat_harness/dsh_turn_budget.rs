//! Read-only, account-bound model capacity. Unknown capacity uses an explicit application
//! policy; transport/authentication failures never become fictitious model capabilities.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    future::Future,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{AppHandle, WebviewWindow};

const APP_CONTEXT_CEILING: u64 = 1_000_000;
pub(super) const FALLBACK_POLICY_TOKENS: usize = 128_000;
const FALLBACK_OUTPUT_TOKENS: u64 = 4_096;
const MAX_OUTPUT_RESERVE: u64 = 32_768;
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
// A transient outage may reuse a server-declared budget for a little longer.
// Neither cache hits nor failed refreshes extend the original expiry.
const VERIFIED_MAX_AGE: Duration = Duration::from_secs(15 * 60);
const CACHE_ITEMS: usize = 64;
const MAX_RESPONSE_BYTES: usize = 16 * 1024;
const METADATA_RETRY_DELAYS: [Duration; 2] = [
    Duration::from_millis(500),
    Duration::from_millis(1500),
];
const SEND_FAILED: &str = "模型容量查询暂时不可用；未提交模型请求";
const READ_FAILED: &str = "模型容量回执读取中断";
fn failure(detail: &str) -> String {
    format!("MODEL_CONTEXT_UNAVAILABLE: {detail}")
}
fn account_changed() -> String {
    "MODEL_CONTEXT_ACCOUNT_CHANGED: 钱包账户已切换，请重新开始本轮任务".into()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    pub(super) account_id: String,
    pub(super) model: String,
    pub(super) canonical_model_id: Option<String>,
    pub(super) max_context_tokens: usize,
    pub(super) effective_output_reserve_tokens: usize,
    pub(super) capacity_source: String,
    pub(super) capacity_revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) declared_context_window_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) supports_vision: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) supported_reasoning_efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) default_reasoning_effort: Option<String>,
}
impl Budget {
    pub(super) fn validate_effort(&self, effort: Option<&str>) -> Result<(), String> {
        if effort.is_some_and(|value| !self.supported_reasoning_efforts.iter().any(|option| option == value)) {
            return Err("所选模型的推理强度已变更，请重新选择。本次未提交模型请求。".into());
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Descriptor {
    canonical_model_id: Option<String>,
    context_window_tokens: Option<u64>,
    max_output_tokens: Option<u64>,
    supports_vision: Option<bool>,
    #[serde(default)]
    supported_reasoning_efforts: Vec<String>,
    default_reasoning_effort: Option<String>,
    source: String,
    revision: String,
}
fn model_name(model: Option<&str>) -> Result<String, String> {
    let model = model
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or("unmind-agent");
    if model.len() > 200 || model.chars().any(char::is_control) {
        return Err(failure("模型标识无效"));
    }
    Ok(model.into())
}
fn valid_revision(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn budget(account: &str, model: &str, descriptor: Option<Descriptor>) -> Result<Budget, String> {
    let canonical = descriptor
        .as_ref()
        .and_then(|value| value.canonical_model_id.clone());
    let declared = descriptor
        .as_ref()
        .and_then(|value| value.context_window_tokens);
    let output = descriptor
        .as_ref()
        .and_then(|value| value.max_output_tokens);
    if descriptor.as_ref().is_some_and(|value| {
        !valid_revision(&value.revision)
            || value.canonical_model_id.as_ref().is_some_and(|id| {
                id.is_empty() || id.len() > 200 || id.chars().any(char::is_control)
            })
            || !matches!(
                value.source.as_str(),
                "canonical-config" | "route-config" | "discovery" | "mixed" | "unknown"
            )
            || (value.source == "unknown") != value.context_window_tokens.is_none()
            || value
                .context_window_tokens
                .is_some_and(|n| n < 2 || n > 1_000_000_000)
            || value.context_window_tokens.is_some() && value.canonical_model_id.is_none()
            || value
                .max_output_tokens
                .is_some_and(|n| n == 0 || n > 1_000_000_000)
    }) {
        return Err(failure("服务端模型容量元数据无效"));
    }
    let effective = declared
        .map(|n| n.min(APP_CONTEXT_CEILING))
        .unwrap_or(FALLBACK_POLICY_TOKENS as u64);
    // Reserve space for the wallet's reply (including reasoning) before selecting
    // history. This is not an output parameter and must not increase the request.
    let preferred = if declared.is_some() || output.is_some() {
        (effective / 4).clamp(FALLBACK_OUTPUT_TOKENS, MAX_OUTPUT_RESERVE)
    } else {
        FALLBACK_OUTPUT_TOKENS
    };
    let reserve = preferred.min(output.unwrap_or(preferred)).min(effective - 1);
    let source = if declared.is_some() {
        descriptor.as_ref().unwrap().source.clone()
    } else {
        "fallback-policy".into()
    };
    let revision = if declared.is_some() {
        descriptor.as_ref().unwrap().revision.clone()
    } else {
        hex::encode(Sha256::digest(format!(
            "runtime-context-fallback-policy-v2:{effective}:{reserve}:{}",
            descriptor
                .as_ref()
                .map(|d| d.revision.as_str())
                .unwrap_or("legacy-endpoint")
        )))
    };
    // Older catalogs expose only the exact model identity. Restrict fallback
    // to known multimodal IDs, never infer support from a vendor prefix.
    let supports_vision = descriptor.as_ref().and_then(|value| value.supports_vision).or_else(|| {
        let id = canonical.as_deref().unwrap_or(model).to_ascii_lowercase().replace([' ', '.', '_'], "-");
        matches!(id.as_str(),
            "gpt-4o" | "gpt-4o-mini" | "gpt-4-1" | "gpt-4-1-mini" | "gpt-5-6-sol" |
            "gpt-5-6-luna" | "gpt-5-6-terra" | "gpt-6-astra" | "gpt-6-1-sol" |
            "gpt-6-2-sol" | "gpt-6-3-astra"
        ).then_some(true)
    });
    let mut supported_reasoning_efforts = Vec::new();
    let mut default_reasoning_effort = None;
    if let Some(config) = descriptor.filter(|value| value.canonical_model_id.is_some()) {
        for level in ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] {
            if config.supported_reasoning_efforts.iter().any(|item| item == level) {
                supported_reasoning_efforts.push(level.to_string());
            }
        }
        default_reasoning_effort = config.default_reasoning_effort.filter(|level| supported_reasoning_efforts.contains(level));
    }
    Ok(Budget {
        account_id: account.into(),
        model: model.into(),
        canonical_model_id: canonical,
        max_context_tokens: effective as usize,
        effective_output_reserve_tokens: reserve as usize,
        capacity_source: source,
        capacity_revision: revision,
        declared_context_window_tokens: declared,
        supports_vision,
        supported_reasoning_efforts,
        default_reasoning_effort,
    })
}
struct Entry {
    // Do not reuse a prior login's capabilities or retain its bearer token.
    credential: [u8; 32],
    created: Instant,
    value: Budget,
}
#[derive(Default)]
struct BudgetCache {
    entries: VecDeque<Entry>,
}
impl BudgetCache {
    fn get(
        &mut self,
        account: &str,
        model: &str,
        token: &str,
        now: Instant,
        on_transient: bool,
    ) -> Option<Budget> {
        self.entries
            .retain(|entry| now.saturating_duration_since(entry.created) < VERIFIED_MAX_AGE);
        let credential: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let at = self.entries.iter().position(|entry| {
            entry.value.account_id == account
                && entry.value.model == model
                && entry.credential == credential
                && if on_transient {
                    entry.value.declared_context_window_tokens.is_some()
                } else {
                    now.saturating_duration_since(entry.created) < CACHE_TTL
                }
        })?;
        let entry = self.entries.remove(at)?;
        let value = entry.value.clone();
        self.entries.push_front(entry);
        Some(value)
    }
    fn invalidate(&mut self, account: &str, model: &str) {
        self.entries
            .retain(|entry| entry.value.account_id != account || entry.value.model != model);
    }
    fn insert(&mut self, value: Budget, token: &str, now: Instant) {
        self.invalidate(&value.account_id, &value.model);
        self.entries.push_front(Entry {
            credential: Sha256::digest(token.as_bytes()).into(),
            created: now,
            value,
        });
        self.entries.truncate(CACHE_ITEMS);
    }
}
static CACHE: OnceLock<Mutex<BudgetCache>> = OnceLock::new();
struct MetadataReply {
    status: u16,
    body: Vec<u8>,
}
enum MetadataFailure {
    Transient(String),
    Final(String),
}
fn transport_failure(error: reqwest::Error, detail: &str) -> MetadataFailure {
    // Use the wallet's classification, but never expose a raw URL or token.
    if error.is_builder() {
        return MetadataFailure::Final(failure("模型容量请求参数无效"));
    }
    let category = crate::commands::license::CloudTransportFailure::from_reqwest(&error, false, false).category;
    if category.is_retryable() && !error.is_redirect() {
        MetadataFailure::Transient(failure(detail))
    } else {
        MetadataFailure::Final(failure(&format!("模型容量查询失败（{}）", category.label())))
    }
}
fn http_failure(status: u16) -> String {
    failure(&format!("容量查询未确认（HTTP {status}）"))
}
async fn fetch_metadata(
    client: &reqwest::Client,
    url: reqwest::Url,
    token: String,
) -> Result<MetadataReply, MetadataFailure> {
    let mut response = client
        .get(url)
        .bearer_auth(token)
        .header("X-Drawer-Model-Capabilities", "1")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| transport_failure(error, SEND_FAILED))?;
    let status = response.status().as_u16();
    if response.content_length().is_some_and(|length| length > MAX_RESPONSE_BYTES as u64) {
        return Err(MetadataFailure::Final(failure("模型容量回执超过大小限制")));
    }
    // Never retry rate limits or disobey server-directed backoff. Only the
    // success and legacy-endpoint cases require reading a response body.
    let retry_after = response.headers().contains_key(reqwest::header::RETRY_AFTER);
    if matches!(status, 408 | 502 | 503 | 504) && !retry_after {
        return Err(MetadataFailure::Transient(failure(&format!(
            "模型容量查询暂时不可用（HTTP {status}）；未提交模型请求"
        ))));
    }
    let mut body = Vec::new();
    if matches!(status, 200 | 404) {
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| {
                // A truncated 404 may be an explicit model rejection. Never
                // replace it with a prior route or disregard a Retry-After.
                if status == 404 || retry_after {
                    MetadataFailure::Final(http_failure(status))
                } else {
                    transport_failure(error, READ_FAILED)
                }
            })?
        {
            if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err(MetadataFailure::Final(failure("模型容量回执超过大小限制")));
            }
            body.extend_from_slice(&chunk);
        }
    }
    Ok(MetadataReply { status, body })
}
fn descriptor(reply: MetadataReply) -> Result<Option<Descriptor>, String> {
    if reply.body.len() > MAX_RESPONSE_BYTES {
        return Err(failure("模型容量回执超过大小限制"));
    }
    if reply.status == 404 {
        let error = serde_json::from_slice::<serde_json::Value>(&reply.body).ok();
        if error
            .as_ref()
            .and_then(|body| body["error"].as_str())
            .is_some_and(|code| code.starts_with("MODEL_"))
        {
            return Err(failure("所选模型不存在或不可用"));
        }
        return Ok(None); // Old servers lack this endpoint; this is explicitly a policy default.
    }
    if reply.status != 200 {
        return Err(http_failure(reply.status));
    }
    serde_json::from_slice(&reply.body)
        .map(Some)
        .map_err(|_| failure("模型容量回执格式无效"))
}

// Dependency injection keeps account-switch/refresh/cache semantics testable without loading
// a real license, contacting production, or making any priced request.
async fn resolve_with<T, TF, R, RF, A, L, U>(
    model: String,
    refresh: bool,
    cache: &Mutex<BudgetCache>,
    mut token: TF,
    mut request: RF,
    account: A,
    live: L,
    mut unauthorized: U,
) -> Result<Budget, String>
where
    T: Future<Output = Result<String, String>>,
    TF: FnMut() -> T,
    R: Future<Output = Result<MetadataReply, MetadataFailure>>,
    RF: FnMut(String) -> R,
    A: Fn(&str) -> Result<String, String>,
    L: Fn(&str) -> bool,
    U: FnMut(&str),
{
    let mut sent_token = token().await?;
    let owner = account(&sent_token)?;
    if !live(&owner) {
        return Err(account_changed());
    }
    let lock_cache = || cache.lock().map_err(|_| failure("容量缓存暂时不可用"));
    if !refresh {
        let cached = lock_cache()?.get(&owner, &model, &sent_token, Instant::now(), false);
        if let Some(cached) = cached {
            let current = token().await?;
            if account(&current)? != owner || !live(&owner) {
                return Err(account_changed());
            }
            if current == sent_token {
                return Ok(cached);
            }
            sent_token = current;
        }
    }
    // These two independent allowances apply only to the read-only metadata
    // GET. A credential refresh cannot reset the transient retry allowance.
    let mut delays = METADATA_RETRY_DELAYS.into_iter();
    let mut refreshed = false;
    loop {
        if account(&sent_token)? != owner || !live(&owner) {
            return Err(account_changed());
        }
        let reply = match request(sent_token.clone()).await {
            Ok(reply) => reply,
            Err(MetadataFailure::Transient(reason)) => {
                // Forced refresh always makes a real request first. Only a
                // transient failure may fall back, never a rejected credential.
                let current = token().await?;
                if account(&current)? != owner || !live(&owner) {
                    return Err(account_changed());
                }
                if !refreshed && current == sent_token {
                    if let Some(cached) = lock_cache()?.get(&owner, &model, &current, Instant::now(), true) {
                        return Ok(cached);
                    }
                }
                let Some(delay) = delays.next() else { return Err(reason) };
                tokio::time::sleep(delay).await;
                sent_token = token().await?;
                continue;
            }
            Err(MetadataFailure::Final(reason)) => {
                lock_cache()?.invalidate(&owner, &model);
                return Err(reason);
            }
        };
        if reply.status == 401 {
            lock_cache()?.invalidate(&owner, &model);
            unauthorized(&sent_token);
            if !refreshed {
                refreshed = true;
                sent_token = token().await?;
                continue;
            }
            return Err(failure("钱包认证未通过，请重新登录"));
        }
        let result = match descriptor(reply).and_then(|value| budget(&owner, &model, value)) {
            Ok(result) => result,
            Err(reason) => {
                // A retired model, refused request, or malformed response
                // invalidates any previously verified route for this model.
                lock_cache()?.invalidate(&owner, &model);
                return Err(reason);
            }
        };
        if account(&token().await?)? != owner || !live(&owner) {
            return Err(account_changed());
        }
        lock_cache()?.insert(result.clone(), &sent_token, Instant::now());
        return Ok(result);
    }
}

pub(super) async fn resolve(
    app: &AppHandle,
    conversation: &str,
    model: Option<&str>,
    refresh: bool,
) -> Result<Budget, String> {
    if conversation.trim().is_empty()
        || conversation.len() > 160
        || conversation.chars().any(char::is_control)
    {
        return Err(failure("无效的会话"));
    }
    let selected = model_name(model)?;
    // Keep the configured route. Disable hidden redirects and protocol
    // retries so the only additional requests are authorized above.
    let route = crate::effective_proxy_route(Some(app), None);
    let client = crate::build_async_http_client_for_route_with_redirects(route.as_ref(), 15, false)?;
    let mut url = reqwest::Url::parse("https://api.unmind.art/v1/ai/models/context")
        .map_err(|_| failure("模型容量地址无效"))?;
    url.query_pairs_mut().append_pair("model", &selected);
    resolve_with(
        selected,
        refresh,
        CACHE.get_or_init(|| Mutex::new(BudgetCache::default())),
        || crate::commands::license::cloud_access_token(app),
        |token| fetch_metadata(&client, url.clone(), token),
        |token| {
            crate::commands::license::cloud_account_subject(token)
                .filter(|subject| !subject.is_empty() && !subject.chars().any(char::is_control))
                .map(|subject| hex::encode(Sha256::digest(subject.as_bytes())))
                .ok_or_else(|| failure("无法验证钱包账户"))
        },
        crate::commands::license::cached_cloud_account_key_matches,
        |token| {
            crate::commands::license::observe_cloud_auth_rejection(
                app,
                token,
                reqwest::StatusCode::UNAUTHORIZED,
                "runtime-context-budget",
            )
        },
    )
    .await
}

#[tauri::command]
pub async fn desktop_runtime_context_budget(
    window: WebviewWindow,
    app: AppHandle,
    conversation_id: String,
    model: Option<String>,
    refresh: Option<bool>,
) -> Result<Budget, String> {
    crate::agent::desktop_harness::validate_session(&window, &conversation_id)?;
    resolve(&app, &conversation_id, model.as_deref(), refresh.unwrap_or(false)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        cell::{Cell, RefCell},
        rc::Rc,
    };
    fn known(window: u64) -> Descriptor {
        Descriptor {
            canonical_model_id: Some("selected-chat".into()),
            context_window_tokens: Some(window),
            max_output_tokens: Some(32768),
            supports_vision: None,
            supported_reasoning_efforts: vec![],
            default_reasoning_effort: None,
            source: "discovery".into(),
            revision: "a".repeat(64),
        }
    }
    fn reply(value: Descriptor) -> MetadataReply {
        MetadataReply{status:200,body:serde_json::to_vec(&json!({"canonicalModelId":value.canonical_model_id,"contextWindowTokens":value.context_window_tokens,"maxOutputTokens":value.max_output_tokens,"source":value.source,"revision":value.revision})).unwrap()}
    }

    // Run the real HTTP client against a loopback-only endpoint. An empty
    // response closes the connection before headers reach the client.
    async fn local_query(responses: Vec<String>) -> Result<Budget, String> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = reqwest::Url::parse(&format!(
            "http://{}/v1/ai/models/context?model=auto", listener.local_addr().unwrap()
        )).unwrap();
        let expected = responses.len();
        let server = tokio::spawn(async move {
            for response in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    assert!(request.len() < 8192);
                    request.push(stream.read_u8().await.unwrap());
                }
                let headers = String::from_utf8(request).unwrap().to_ascii_lowercase();
                assert!(headers.starts_with("get /v1/ai/models/context?model=auto http/1.1\r\n"));
                assert!(headers.contains("\r\nx-drawer-model-capabilities: 1\r\n"));
                assert!(headers.contains("\r\nauthorization: bearer fixture\r\n"));
                stream.write_all(response.as_bytes()).await.unwrap();
                stream.shutdown().await.unwrap();
            }
        });
        let client = crate::build_async_http_client_for_route_with_redirects(None, 3, false).unwrap();
        let cache = Mutex::new(BudgetCache::default());
        let attempts = Cell::new(0);
        let result = resolve_with(
            "auto".into(), true, &cache, || async { Ok("fixture".into()) },
            |token| {
                attempts.set(attempts.get() + 1);
                fetch_metadata(&client, url.clone(), token)
            },
            |token| Ok(token.into()), |_| true, |_| {},
        ).await;
        assert_eq!(attempts.get(), expected);
        tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
        assert_eq!(cache.lock().unwrap().entries.len(), usize::from(result.is_ok()));
        result
    }

    #[test]
    fn transient_metadata_gets_back_off_without_guessing_capacity_or_overriding_retry_after() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let payload = String::from_utf8(reply(known(256000)).body).unwrap();
            let success = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{payload}", payload.len());
            for first in [String::new(), "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n".into(),
                "HTTP/1.1 200 OK\r\nContent-Length: 200\r\n\r\n{".into()] {
                let resolved = local_query(vec![first, success.clone()]).await.unwrap();
                assert_eq!(resolved.max_context_tokens, 256000);
                assert_eq!(resolved.capacity_source, "discovery");
            }
            let unauthorized = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n".into();
            let failed = local_query(vec![String::new(), unauthorized, String::new(), String::new()]).await.unwrap_err();
            assert_eq!(failed, failure(SEND_FAILED));
            let unavailable = "HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n".to_string();
            let failed = local_query(vec![unavailable; 3]).await.unwrap_err();
            assert_eq!(failed, failure("模型容量查询暂时不可用（HTTP 503）；未提交模型请求"));
            for response in ["HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.1 503 Unavailable\r\nRetry-After: 10\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.1 200 OK\r\nRetry-After: 10\r\nContent-Length: 100\r\n\r\n{",
                "HTTP/1.1 404 Not Found\r\nContent-Length: 100\r\n\r\n{",
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}",
                "HTTP/1.1 200 OK\r\nContent-Length: 16385\r\n\r\n"] {
                let error = local_query(vec![response.into()]).await.unwrap_err();
                assert!(!error.contains("模型容量查询暂时不可用") && !error.contains(READ_FAILED));
            }
        });
    }

    #[test]
    fn forced_refresh_prefers_new_capacity_and_only_reuses_confirmed_metadata_on_transient_errors() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let cache = Mutex::new(BudgetCache::default());
            let old = budget("a", "auto", Some(known(128000))).unwrap();
            cache.lock().unwrap().insert(old, "a", Instant::now());
            let requests = Cell::new(0);
            for refresh in [true, true, false] {
                let result = resolve_with(
                    "auto".into(), refresh, &cache, || async { Ok("a".into()) },
                    |_| {
                        requests.set(requests.get() + 1);
                        std::future::ready(match requests.get() {
                            1 => Ok(reply(known(256000))),
                            2 => Err(MetadataFailure::Transient(failure(READ_FAILED))),
                            _ => panic!("a verified cache hit must not send another request"),
                        })
                    },
                    |token| Ok(token.into()), |_| true, |_| {},
                ).await.unwrap();
                assert_eq!(result.max_context_tokens, 256000);
                assert_eq!(result.capacity_source, "discovery");
                assert_eq!(result.capacity_revision, "a".repeat(64));
            }
            assert_eq!(requests.get(), 2);
        });
    }

    #[test]
    fn no_fallback_after_logout_auth_or_model_rejection() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            for status in [401, 403, 404, 429, 503] {
                let cache = Mutex::new(BudgetCache::default());
                cache.lock().unwrap().insert(
                    budget("a", "auto", Some(known(256000))).unwrap(), "a", Instant::now(),
                );
                let attempts = Cell::new(0);
                let result = resolve_with(
                    "auto".into(), true, &cache, || async { Ok("a".into()) },
                    |_| {
                        attempts.set(attempts.get() + 1);
                        async { Ok(MetadataReply {
                            status, body: br#"{"error":"MODEL_NOT_FOUND"}"#.to_vec(),
                        }) }
                    },
                    |token| Ok(token.into()), |_| true, |_| {},
                ).await;
                assert!(result.is_err());
                assert_eq!(attempts.get(), if status == 401 { 2 } else { 1 });
                assert!(cache.lock().unwrap().entries.is_empty());
            }
            let cache = Mutex::new(BudgetCache::default());
            cache.lock().unwrap().insert(
                budget("a", "auto", Some(known(256000))).unwrap(), "a", Instant::now(),
            );
            let logged_in = Cell::new(true);
            let result = resolve_with(
                "auto".into(), true, &cache, || async { Ok("a".into()) },
                |_| {
                    logged_in.set(false);
                    async { Err(MetadataFailure::Transient(failure(SEND_FAILED))) }
                },
                |token| Ok(token.into()), |_| logged_in.get(), |_| {},
            ).await;
            assert_eq!(result.unwrap_err(), account_changed());
        });
    }

    #[test]
    fn retry_cannot_cross_accounts_or_use_stale_cached_capacity() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let cache = Mutex::new(BudgetCache::default());
            cache.lock().unwrap().insert(budget("a", "auto", Some(known(128000))).unwrap(), "a", Instant::now());
            let requests = Cell::new(0);
            let result = resolve_with(
                "auto".into(), true, &cache,
                || std::future::ready(Ok(if requests.get() == 0 { "a" } else { "b" }.into())),
                |_| {
                    requests.set(requests.get() + 1);
                    async { Err(MetadataFailure::Transient(failure(SEND_FAILED))) }
                },
                |token| Ok(token.into()), |_| true, |_| {},
            ).await;
            assert_eq!(result.unwrap_err(), account_changed());
            assert_eq!(requests.get(), 1);
        });
    }
    #[test]
    fn reasoning_requires_negotiated_levels_and_preserves_explicit_none() {
        let old = budget("a", "ultra", None).unwrap();
        assert!(old.validate_effort(None).is_ok());
        assert!(old.validate_effort(Some("ultra")).is_err());
        let mut current = known(128000);
        current.supported_reasoning_efforts = vec!["ultra".into(), "none".into(), "unknown".into()];
        current.default_reasoning_effort = Some("none".into());
        let admitted = budget("a", "model", Some(current)).unwrap();
        assert_eq!(admitted.supported_reasoning_efforts, vec!["none", "ultra"]);
        assert_eq!(admitted.default_reasoning_effort.as_deref(), Some("none"));
        assert!(admitted.validate_effort(Some("none")).is_ok());
        assert!(admitted.validate_effort(Some("high")).is_err());
    }
    #[test]
    fn legacy_vision_compatibility_uses_exact_identity_and_honors_explicit_denial() {
        assert_eq!(budget("a", "GPT 6-3-Astra", None).unwrap().supports_vision, Some(true));
        assert_eq!(budget("a", "gpt-6.3-astra-text", None).unwrap().supports_vision, None);
        let mut route = known(128000);
        route.canonical_model_id = Some("gpt-6.3-astra".into());
        route.supports_vision = Some(false);
        assert_eq!(budget("a", "auto", Some(route)).unwrap().supports_vision, Some(false));
        let mut route = known(128000);
        route.supports_vision = Some(true);
        assert_eq!(budget("a", "unknown", Some(route)).unwrap().supports_vision, Some(true));
    }
    #[test]
    fn real_windows_are_dynamic_and_declared_capacity_is_distinct_from_the_application_ceiling() {
        for window in [128000, 256000, 1_048_576, 2_000_000] {
            let b = budget("owner", "auto", Some(known(window))).unwrap();
            assert_eq!(b.declared_context_window_tokens, Some(window));
            assert_eq!(b.max_context_tokens, window.min(1_000_000) as usize);
            assert_eq!(b.model, "auto");
            assert_eq!(b.effective_output_reserve_tokens, (window / 4).min(32_768) as usize);
        }
        let mut capacity = known(128000);
        capacity.max_output_tokens = Some(2048);
        assert_eq!(
            budget("a", "model", Some(capacity))
                .unwrap()
                .effective_output_reserve_tokens,
            2048
        );
    }
    #[test]
    fn output_reserve_respects_small_windows_and_partial_metadata() {
        for (window, output, expected) in [
            (Some(2), None, 1),
            (Some(8_192), None, 4_096),
            (Some(32_000), Some(16_384), 8_000),
            (Some(200_000), Some(8_192), 8_192),
            (Some(200_000), None, 32_768),
            (None, Some(64_000), 32_000),
            (None, Some(1_024), 1_024),
        ] {
            let mut descriptor = known(window.unwrap_or(128_000));
            descriptor.context_window_tokens = window;
            descriptor.max_output_tokens = output;
            if window.is_none() {
                descriptor.source = "unknown".into();
            }
            let admitted = budget("a", "model", Some(descriptor)).unwrap();
            assert_eq!(admitted.effective_output_reserve_tokens, expected);
        }
    }
    #[test]
    fn unknown_and_legacy_endpoint_use_an_explicit_128k_policy_without_claiming_canonical_identity()
    {
        for capacity in [
            None,
            Some(Descriptor {
                canonical_model_id: None,
                context_window_tokens: None,
                max_output_tokens: None,
                supports_vision: None,
                supported_reasoning_efforts: vec![],
                default_reasoning_effort: None,
                source: "unknown".into(),
                revision: "a".repeat(64),
            }),
        ] {
            let result = budget("a", "default", capacity).unwrap();
            assert_eq!(result.max_context_tokens, 128000);
            assert_eq!(result.effective_output_reserve_tokens, 4096);
            assert_eq!(result.capacity_source, "fallback-policy");
            assert!(result.canonical_model_id.is_none());
            assert!(result.declared_context_window_tokens.is_none());
        }
        assert!(descriptor(MetadataReply {
            status: 404,
            body: br#"{"error":"Not Found"}"#.to_vec()
        })
        .unwrap()
        .is_none());
        assert!(descriptor(MetadataReply {
            status: 404,
            body: br#"{"error":"MODEL_NOT_FOUND"}"#.to_vec()
        })
        .is_err());
        for status in [401, 403, 408, 429, 500, 503] {
            assert!(descriptor(MetadataReply {
                status,
                body: Vec::new()
            })
            .is_err());
        }
    }
    #[test]
    fn cache_is_scoped_to_account_and_original_selected_model_and_expires_without_sliding() {
        let mut cache = BudgetCache::default();
        let now = Instant::now();
        cache.insert(budget("a", "auto", Some(known(256000))).unwrap(), "session", now);
        for on_transient in [false, true] {
            assert!(cache.get("b", "auto", "session", now, on_transient).is_none());
            assert!(cache.get("a", "selected-chat", "session", now, on_transient).is_none());
            assert!(cache.get("a", "auto", "new-login", now, on_transient).is_none());
        }
        assert!(cache
            .get("a", "auto", "session", now + CACHE_TTL - Duration::from_secs(1), false)
            .is_some());
        assert!(cache.get("a", "auto", "session", now + CACHE_TTL, false).is_none());
        assert!(cache.get("a", "auto", "session", now + CACHE_TTL, true).is_some());
        assert!(cache.get("a", "auto", "session", now + VERIFIED_MAX_AGE, true).is_none());
        cache.insert(budget("a", "legacy", None).unwrap(), "session", now);
        assert!(cache.get("a", "legacy", "session", now, true).is_none());
        for n in 0..70 {
            cache.insert(budget("a", &format!("model-{n}"), None).unwrap(), "session", now);
        }
        assert_eq!(cache.entries.len(), 64);
        assert!(cache.get("a", "model-0", "session", now, false).is_none());
    }
    #[test]
    fn account_changes_refresh_failures_and_network_errors_never_cache_a_fallback_budget() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let cache = Mutex::new(BudgetCache::default());
            let calls = Cell::new(0);
            let result = resolve_with(
                "auto".into(),
                false,
                &cache,
                || {
                    let n = calls.get();
                    calls.set(n + 1);
                    async move { Ok(if n == 0 { "a" } else { "b" }.into()) }
                },
                |_| async { Ok(reply(known(256000))) },
                |token| Ok(token.into()),
                |_| true,
                |_| {},
            )
            .await;
            assert!(result
                .unwrap_err()
                .starts_with("MODEL_CONTEXT_ACCOUNT_CHANGED"));
            assert!(cache.lock().unwrap().entries.is_empty());
            let result = resolve_with(
                "auto".into(),
                false,
                &cache,
                || async { Ok("a".into()) },
                |_| async { Err(MetadataFailure::Final(failure("network failed"))) },
                |token| Ok(token.into()),
                |_| true,
                |_| {},
            )
            .await;
            assert!(result.is_err());
            assert!(cache.lock().unwrap().entries.is_empty());
        });
    }
    #[test]
    fn a_readonly_401_refresh_retries_only_with_the_same_account_and_never_rewrites_auto_to_canonical(
    ) {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let cache = Mutex::new(BudgetCache::default());
            let tokens = RefCell::new(VecDeque::from(["a-old", "a-new", "a-new"]));
            let requests = RefCell::new(Vec::new());
            let rejected = Cell::new(0);
            let result = resolve_with(
                "auto".into(),
                false,
                &cache,
                || {
                    let t = tokens.borrow_mut().pop_front().unwrap();
                    async move { Ok(t.into()) }
                },
                |token| {
                    requests.borrow_mut().push(token.clone());
                    async move {
                        Ok(if token == "a-old" {
                            MetadataReply {
                                status: 401,
                                body: Vec::new(),
                            }
                        } else {
                            reply(known(256000))
                        })
                    }
                },
                |_| Ok("account-a".into()),
                |_| true,
                |_| rejected.set(rejected.get() + 1),
            )
            .await
            .unwrap();
            assert_eq!(requests.borrow().as_slice(), ["a-old", "a-new"]);
            assert_eq!(rejected.get(), 1);
            assert_eq!(result.model, "auto");
            assert_eq!(result.max_context_tokens, 256000);
            let switched = Rc::new(Cell::new(0));
            let count = switched.clone();
            let requests = Cell::new(0);
            let result = resolve_with(
                "other".into(),
                false,
                &cache,
                move || {
                    let n = count.get();
                    count.set(n + 1);
                    async move { Ok(if n == 0 { "a" } else { "b" }.into()) }
                },
                |_| {
                    requests.set(requests.get() + 1);
                    async {
                        Ok(MetadataReply {
                            status: 401,
                            body: Vec::new(),
                        })
                    }
                },
                |token| Ok(token.into()),
                |_| true,
                |_| {},
            )
            .await;
            assert!(result
                .unwrap_err()
                .starts_with("MODEL_CONTEXT_ACCOUNT_CHANGED"));
            assert_eq!(requests.get(), 1);
        });
    }
}
