use super::{
    wallet_poll_status_is_retryable, WalletTaskSubmission, WALLET_TASK_SUBMISSION_TIMEOUT_SECS,
};
use reqwest::{Client, StatusCode, Url};
use serde_json::Value;
use std::time::Duration;

pub(super) const LIMIT: u32 = 5;

enum Lookup {
    Found(WalletTaskSubmission),
    Missing,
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
    let Ok(response) = client
        .get(url.clone())
        .bearer_auth(token)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return Ok(Lookup::Uncertain);
    };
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

async fn wait_backoff(delay: Duration, cancelled: &impl Fn() -> bool) {
    let deadline = tokio::time::Instant::now() + delay;
    while !cancelled() {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            break;
        }
        tokio::time::sleep(left.min(Duration::from_millis(100))).await;
    }
}

/// Reconcile a lost POST receipt. The server uniquely keys tasks by account,
/// type and requestId; any necessary POST uses the identical body and account.
pub(super) async fn recover(
    primary: &Client,
    direct: Option<&Client>,
    mut use_direct: bool,
    endpoint: &str,
    token: &str,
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
    for attempt in 1..=LIMIT {
        if !cancelled() {
            progress(attempt);
            wait_backoff(base_delay * (1 << (attempt - 1)), cancelled).await;
        }
        let route = if use_direct {
            direct.unwrap_or(primary)
        } else {
            primary
        };
        let state = lookup(route, &url, token, request_id).await?;
        if let Lookup::Found(task) = state {
            return Ok((task, use_direct));
        }
        // One last lookup on cancellation can identify an already accepted task
        // for the normal poller to cancel. Never start a new POST after stopping.
        if cancelled() {
            return Err("Agent 请求已取消".into());
        }
        if matches!(state, Lookup::Missing) {
            let response = route
                .post(endpoint)
                .bearer_auth(token)
                .json(body)
                .timeout(Duration::from_secs(WALLET_TASK_SUBMISSION_TIMEOUT_SECS))
                .send()
                .await;
            if let Ok(response) = response {
                let code = response.status();
                if code == StatusCode::ACCEPTED {
                    if let Some(task) = receipt(response.json::<Value>().await.unwrap_or_default())
                    {
                        return Ok((task, use_direct));
                    }
                } else if !wallet_poll_status_is_retryable(code) {
                    let value = response.json::<Value>().await.unwrap_or_default();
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
    let route = if use_direct {
        direct.unwrap_or(primary)
    } else {
        primary
    };
    match lookup(route, &url, token, request_id).await? {
        Lookup::Found(task) => Ok((task, use_direct)),
        _ if cancelled() => Err("Agent 请求已取消".into()),
        Lookup::Missing => {
            Err("已尝试重新连接 5 次，后台仍未收到本次请求。网络恢复后可继续。".into())
        }
        Lookup::Uncertain => Err("已尝试重新连接 5 次，暂时无法确认后台是否收到本次请求。".into()),
    }
}
