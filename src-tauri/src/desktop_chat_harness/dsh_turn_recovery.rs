//! Read-only bridge for previously confirmed receipts. New turns never resolve earlier operations.
use super::{turn_command, turn_runtime};
use serde_json::Value;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;

const MAX_PROOF_BYTES: usize = 8 * 1024 * 1024;

pub(super) async fn bridge(app: &AppHandle, request: Value) -> Result<Value, String> {
    let runtime = turn_runtime(app).ok_or("恢复组件不可用，请更新客户端")?;
    let state = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法定位运行记录")?
        .join("dsh-turn-state");
    std::fs::create_dir_all(&state).map_err(|_| "无法准备恢复目录")?;
    let encoded = serde_json::to_vec(&request).map_err(|_| "无效的恢复请求")?;
    if encoded.len() > MAX_PROOF_BYTES {
        return Err("恢复回执超过大小限制".into());
    }
    let mut command = turn_command(&runtime, &state);
    command
        .arg(runtime.join("runtime-recovery.mjs"))
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|_| "无法启动恢复组件")?;
    let mut input = child.stdin.take().ok_or("无法打开恢复通道")?;
    let exchange = async {
        input
            .write_all(&encoded)
            .await
            .map_err(|_| "无法发送恢复请求")?;
        input.shutdown().await.map_err(|_| "无法关闭恢复输入")?;
        drop(input);
        let output = child
            .wait_with_output()
            .await
            .map_err(|_| "无法读取恢复状态")?;
        if output.stdout.len() > 1024 * 1024 {
            return Err("恢复状态超过显示限制".to_owned());
        }
        let response: Value =
            serde_json::from_slice(&output.stdout).map_err(|_| "恢复组件没有返回有效状态")?;
        if response["ok"] != true {
            let code = response["error"]["code"]
                .as_str()
                .unwrap_or("RUNTIME_RECOVERY_FAILED");
            return Err(format!(
                "恢复检查未完成：{}",
                code.chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .take(80)
                    .collect::<String>()
            ));
        }
        Ok(response["result"].clone())
    };
    tokio::time::timeout(Duration::from_secs(30), exchange)
        .await
        .map_err(|_| "恢复检查超时，请重试".to_owned())?
}
