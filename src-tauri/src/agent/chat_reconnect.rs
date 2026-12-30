use super::{
    wallet_poll_status_is_retryable, WalletTaskSubmission, WALLET_TASK_SUBMISSION_TIMEOUT_SECS,
};
use crate::commands::license::CloudTransportFailure;
use rand::Rng;
use reqwest::{Client, StatusCode, Url};
use serde_json::Value;
use std::{future::Future, time::Duration};

const INVALID_REPLY_LIMIT: u32 = 5;
pub(super) const INITIAL_DELAY: Duration = Duration::from_millis(500);
pub(super) const HANDSHAKE: Duration = Duration::from_secs(15);
pub(super) const STOP_GRACE: Duration = Duration::from_secs(1);

// DSH client-connection cadence. Only malformed/unsupported replies are
// bounded. Outages and retryable gateway responses do not end the step.
#[derive(Default)]
pub(super) struct Backoff {
    pub(super) attempt: u32,
    invalid_replies: u32,
    retry_after: Duration,
}

impl Backoff {
    pub(super) fn defer(&mut self, delay: Duration) {
        self.retry_after = self.retry_after.max(delay);
    }

    pub(super) fn next(&mut self, transient: bool, base: Duration) -> Option<Duration> {
        if !transient {
            if self.invalid_replies >= INVALID_REPLY_LIMIT {
                return None;
            }
            self.invalid_replies += 1;
        }
        Some(self.delay(base))
    }

    fn delay(&mut self, base: Duration) -> Duration {
        let cap = base
            .saturating_mul(1 << self.attempt.min(5))
            .min(Duration::from_secs(10));
        self.attempt = self.attempt.saturating_add(1);
        let millis = cap.as_millis() as u64;
        Duration::from_millis(rand::thread_rng().gen_range(millis / 2..=millis))
            .max(std::mem::take(&mut self.retry_after))
    }
}

pub(super) fn retry_after(response: &reqwest::Response) -> Duration {
    let Some(value) = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|header| header.to_str().ok())
    else {
        return Duration::ZERO;
    };
    if let Ok(seconds) = value.parse::<u32>() {
        return Duration::from_secs(seconds.into());
    }
    chrono::DateTime::parse_from_rfc2822(value)
        .ok()
        .and_then(|timestamp| (timestamp.to_utc() - chrono::Utc::now()).to_std().ok())
        .unwrap_or_default()
}

pub(super) fn disconnected(error: &reqwest::Error) -> bool {
    !error.is_redirect()
        && !error.is_decode()
        && CloudTransportFailure::from_reqwest(error, false, false)
            .category
            .is_retryable()
}

// Pin once so the cancellation check never restarts an in-flight HTTP request.
pub(super) async fn until_cancelled<F: Future>(
    work: F,
    cancelled: &impl Fn() -> bool,
) -> Option<F::Output> {
    let mut work = std::pin::pin!(work);
    while !cancelled() {
        if let Ok(result) = tokio::time::timeout(Duration::from_millis(100), &mut work).await {
            return Some(result);
        }
    }
    None
}

enum Lookup {
    Found(WalletTaskSubmission),
    Missing,
    Transient(Duration),
    Uncertain,
}

fn receipt(value: Value) -> Option<WalletTaskSubmission> {
    let task: WalletTaskSubmission = serde_json::from_value(value).ok()?;
    (!task.task_id.trim().is_empty() && !task.status.trim().is_empty()).then_some(task)
}

async fn lookup(
    client: &Client,
    url: &Url,
    token: &str,
    request_id: &str,
) -> Result<Lookup, String> {
    let response = match client
        .get(url.clone())
        .bearer_auth(token)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) if disconnected(&error) => return Ok(Lookup::Transient(Duration::ZERO)),
        Err(_) => return Err("查询原任务连接失败，请检查连接设置".into()),
    };
    // Never let a redirect (for example a proxy login page) grant permission
    // to submit a second POST, even if it happens to return a matching 404.
    if response.url() != url {
        return Err("原任务查询发生重定向，已停止重新提交".into());
    }
    let status = response.status();
    if status == StatusCode::NOT_FOUND {
        // A proxy or an older server can also return a 404 page. Only the
        // authenticated API's explicit missing-task reply authorizes a replay.
        let value = response.json::<Value>().await.unwrap_or_default();
        // The router also uses not_found for a missing route. That response
        // cannot confirm absence of an account-scoped task.
        return Ok(
            if value["error"] == "not_found" && value["message"] == "任务不存在或已过期" {
                Lookup::Missing
            } else {
                Lookup::Uncertain
            },
        );
    }
    if wallet_poll_status_is_retryable(status) {
        return Ok(Lookup::Transient(retry_after(&response)));
    }
    if !status.is_success() {
        return Err(format!("查询原任务返回 HTTP {status}"));
    }
    let value = match response.json::<Value>().await {
        Ok(value) => value,
        Err(error) if disconnected(&error) || error.is_body() => {
            return Ok(Lookup::Transient(Duration::ZERO))
        }
        Err(_) => return Ok(Lookup::Uncertain),
    };
    if value["requestId"].as_str() != Some(request_id) || value["type"] != "agent_chat" {
        return Err("后台回执与原任务不匹配".into());
    }
    Ok(receipt(value).map_or(Lookup::Uncertain, Lookup::Found))
}

/// Reconcile a lost POST receipt. The server uniquely keys tasks by account,
/// type and requestId; any necessary POST uses the identical body and account.
pub(super) async fn recover<F: Future<Output = Result<String, String>>>(
    primary: &Client,
    direct: Option<&Client>,
    mut use_direct: bool,
    endpoint: &str,
    original_token: &str,
    refresh: impl Fn() -> F,
    body: &Value,
    cancelled: &impl Fn() -> bool,
    progress: impl Fn(u32),
    base_delay: Duration,
    mut accepted: bool,
    retry_after_delay: Duration,
) -> Result<(WalletTaskSubmission, bool), String> {
    let request_id = body["requestId"].as_str().ok_or("缺少原任务请求号")?;
    let mut url = Url::parse(endpoint).map_err(|_| "任务查询地址无效")?;
    url.path_segments_mut()
        .map_err(|_| "任务查询路径无效")?
        .extend(["by-request", "agent_chat", request_id]);
    let mut backoff = Backoff::default();
    let mut token = original_token.to_owned();
    backoff.defer(retry_after_delay);
    let mut transient = true;
    loop {
        if !cancelled() {
            let delay = backoff
                .next(transient, base_delay)
                .ok_or("原任务查询返回了无法识别的回执，暂时无法确认后台是否收到本次请求。")?;
            progress(backoff.attempt);
            until_cancelled(tokio::time::sleep(delay), cancelled).await;
        }
        let route = if use_direct {
            direct.unwrap_or(primary)
        } else {
            primary
        };
        if let Some(refreshed) = until_cancelled(refresh(), cancelled).await {
            token = refreshed?;
            if token != original_token
                && !matches!(
                    (crate::commands::license::cloud_account_subject(original_token),
                     crate::commands::license::cloud_account_subject(&token)),
                    (Some(original), Some(current)) if !original.is_empty() && original == current
                )
            {
                return Err("钱包账户已切换，已停止接管原任务".into());
            }
        }
        let state = if cancelled() {
            // A short final GET can still identify the accepted task for DELETE.
            tokio::time::timeout(STOP_GRACE, lookup(route, &url, &token, request_id))
                .await
                .map_err(|_| "Agent 请求已取消")??
        } else {
            until_cancelled(lookup(route, &url, &token, request_id), cancelled)
                .await
                .ok_or("Agent 请求已取消")??
        };
        if let Lookup::Found(task) = state {
            return Ok((task, use_direct));
        }
        if cancelled() {
            return Err("Agent 请求已取消".into());
        }
        transient = !matches!(state, Lookup::Uncertain);
        if let Lookup::Transient(delay) = state {
            backoff.defer(delay);
        }
        // An HTTP 202 is already evidence of acceptance, even if reading its
        // body failed. Never POST again after that boundary. Otherwise only
        // the API's explicit absence proof authorizes the same idempotent POST.
        if !accepted && matches!(state, Lookup::Missing) {
            let replay = async {
                let response = match route
                    .post(endpoint)
                    .bearer_auth(&token)
                    .json(body)
                    .timeout(Duration::from_secs(WALLET_TASK_SUBMISSION_TIMEOUT_SECS))
                    .send()
                    .await
                {
                    Ok(response) => response,
                    Err(error) if disconnected(&error) => return Ok(None),
                    Err(_) => return Err("原任务无法提交，请检查连接设置。".to_owned()),
                };
                if response.url().as_str() != endpoint {
                    return Err("提交后台任务发生重定向，已停止重新提交".to_owned());
                }
                let code = response.status();
                let delay = retry_after(&response);
                Ok(Some((
                    code,
                    delay,
                    response.json::<Value>().await.unwrap_or_default(),
                )))
            };
            if let Some((code, delay, value)) = until_cancelled(replay, cancelled)
                .await
                .transpose()?
                .flatten()
            {
                if code == StatusCode::ACCEPTED {
                    accepted = true;
                    if let Some(task) = receipt(value) {
                        return Ok((task, use_direct));
                    }
                } else if wallet_poll_status_is_retryable(code) {
                    backoff.defer(delay);
                } else {
                    return Err(format!(
                        "提交后台任务 HTTP {code}：{}",
                        super::wallet_task_error(&value, "请求未获受理")
                    ));
                }
            }
        }
        if direct.is_some() {
            use_direct = !use_direct;
        }
    }
}
