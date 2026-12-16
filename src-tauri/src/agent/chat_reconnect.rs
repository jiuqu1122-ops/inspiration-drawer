use super::{
    wallet_poll_status_is_retryable, WalletTaskSubmission, WALLET_TASK_SUBMISSION_TIMEOUT_SECS,
};
use crate::commands::license::CloudTransportFailure;
use rand::Rng;
use reqwest::{Client, StatusCode, Url};
use serde_json::Value;
use std::{future::Future, time::Duration};

const LIMIT: u32 = 5;
pub(super) const INITIAL_DELAY: Duration = Duration::from_millis(500);
pub(super) const HANDSHAKE: Duration = Duration::from_secs(15);
pub(super) const STOP_GRACE: Duration = Duration::from_secs(1);

// DSH client-connection cadence. Losing connectivity never spends the budget
// for an actual gateway response, an invalid receipt or a missing task.
#[derive(Default)]
pub(super) struct Backoff {
    pub(super) attempt: u32,
    responses: u32,
}

impl Backoff {
    pub(super) fn next(&mut self, offline: bool, base: Duration) -> Option<Duration> {
        if !offline {
            if self.responses >= LIMIT {
                return None;
            }
            self.responses += 1;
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
    }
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
    Disconnected,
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
        Err(error) if disconnected(&error) => return Ok(Lookup::Disconnected),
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
        return Ok(if value["error"] == "not_found" {
            Lookup::Missing
        } else {
            Lookup::Uncertain
        });
    }
    if wallet_poll_status_is_retryable(status) {
        return Ok(Lookup::Uncertain);
    }
    if !status.is_success() {
        return Err(format!("查询原任务返回 HTTP {status}"));
    }
    let Ok(value) = response.json::<Value>().await else {
        return Ok(Lookup::Uncertain);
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
) -> Result<(WalletTaskSubmission, bool), String> {
    let request_id = body["requestId"].as_str().ok_or("缺少原任务请求号")?;
    let mut url = Url::parse(endpoint).map_err(|_| "任务查询地址无效")?;
    url.path_segments_mut()
        .map_err(|_| "任务查询路径无效")?
        .extend(["by-request", "agent_chat", request_id]);
    let mut backoff = Backoff::default();
    let mut token = original_token.to_owned();
    let mut probes_remaining = LIMIT;
    let mut offline = false;
    loop {
        // The first probe follows a lost receipt. At the response limit make
        // one final read-only probe in case the last POST actually succeeded.
        if !cancelled() && (probes_remaining > 0 || offline) {
            let delay = backoff.delay(base_delay);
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
        offline = matches!(state, Lookup::Disconnected);
        if !offline && probes_remaining == 0 {
            return Err(if matches!(state, Lookup::Missing) {
                "已尝试重新连接 5 次，后台仍未收到本次请求。网络恢复后可继续。"
            } else {
                "已尝试重新连接 5 次，暂时无法确认后台是否收到本次请求。"
            }
            .into());
        }
        if !offline {
            probes_remaining -= 1;
        }
        if matches!(state, Lookup::Missing) {
            let replay = async {
                let response = route
                    .post(endpoint)
                    .bearer_auth(&token)
                    .json(body)
                    .timeout(Duration::from_secs(WALLET_TASK_SUBMISSION_TIMEOUT_SECS))
                    .send()
                    .await
                    .ok()?;
                let code = response.status();
                Some((code, response.json::<Value>().await.unwrap_or_default()))
            };
            if let Some(Some((code, value))) = until_cancelled(replay, cancelled).await {
                if code == StatusCode::ACCEPTED {
                    if let Some(task) = receipt(value) {
                        return Ok((task, use_direct));
                    }
                } else if !wallet_poll_status_is_retryable(code) {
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
