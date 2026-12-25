//! Bounded capability handoff. A timed-out pipe write must finish its JSON line
//! before another request can write; abandoning a partial frame would corrupt all chats.
use futures_util::future::{select, Either};
use serde_json::Value;
use std::{future::Future, sync::Arc, time::Duration};
use tokio::{io::{AsyncWrite, AsyncWriteExt}, sync::{oneshot, watch, Mutex}, time::timeout};

pub(super) async fn write_frame<W: AsyncWrite + Unpin + Send + 'static>(
    input: Arc<Mutex<W>>, frame: Value, limit: Duration,
) -> Result<(), String> {
    write_frame_with_cancel(input,frame,limit,None).await
}

// A successful handoff closes the command IPC but the shell process is now
// owned by the SDK job registry. A normal turn end drops the watch sender
// without setting it. Only an explicit stop cancels work after handoff.
pub(super) async fn cancel_detached_on_stop<W: AsyncWrite + Unpin + Send + 'static>(
    input: std::sync::Weak<Mutex<W>>, mut stopped: watch::Receiver<bool>, target: String,
) {
    if !*stopped.borrow() { let _ = stopped.changed().await; }
    if !*stopped.borrow() { return; }
    if let Some(input) = input.upgrade() {
        let frame = serde_json::json!({"id":format!("cancel-{target}"),"operation":"cancel_office_request","targetId":target});
        let _ = write_frame(input, frame, Duration::from_secs(2)).await;
    }
}

pub(super) async fn write_frame_with_cancel<W: AsyncWrite + Unpin + Send + 'static>(
    input: Arc<Mutex<W>>, frame: Value, limit: Duration, abandoned_cancel: Option<Value>,
) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&frame).map_err(|error| error.to_string())?;
    bytes.push(b'\n');
    let cancel_bytes = abandoned_cancel.map(|frame| {
        let mut bytes = serde_json::to_vec(&frame).expect("JSON Value serializes"); bytes.push(b'\n'); bytes
    });
    let mut input = timeout(limit, input.lock_owned()).await
        .map_err(|_| "Harness 输入繁忙，本次请求尚未发送".to_string())?;
    // The task owns the lock until the entire frame finishes. Its deadline only
    // ends the caller's wait; it cannot splice a cancellation into a partial line.
    let (report,reported) = oneshot::channel();
    let (acknowledge,acknowledged) = oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let written = input.write_all(&bytes).await;
        let complete = written.is_ok();
        let _ = report.send(written);
        // A dropped/expired waiter cannot abandon cancellation responsibility.
        // Keep this request's cancellation immediately after its complete frame.
        if acknowledged.await.is_err() && complete {
            if let Some(bytes) = cancel_bytes { let _ = input.write_all(&bytes).await; }
        }
    });
    timeout(limit, reported).await
        .map_err(|_| super::native_execution_unknown("Harness 请求发送超时"))?
        .map_err(|_| super::native_execution_unknown("Harness 请求发送中断"))?
        .map_err(|error| super::native_execution_unknown(error.to_string()))?;
    let _ = acknowledge.send(());
    Ok(())
}

// Keep waiting for the original receipt. A release is a private, best-effort
// control frame, never an alternate receipt or a reason to replay a command.
pub(super) async fn release_on_steering<W: AsyncWrite + Unpin + Send + 'static, F: Future>(
    waiting: F, steering: Option<watch::Receiver<()>>, input: Arc<Mutex<W>>, target: &str,
) -> F::Output {
    let Some(mut steering) = steering else { return waiting.await; };
    let release = async move {
        if steering.changed().await.is_ok() {
            let frame = serde_json::json!({"id":format!("release-{target}"),
                "operation":"release_office_wait","targetId":target});
            let _ = write_frame(input, frame, Duration::from_secs(2)).await;
        }
    };
    match select(Box::pin(waiting), Box::pin(release)).await {
        Either::Left((receipt, _)) => receipt,
        Either::Right(((), remaining)) => remaining.await,
    }
}

pub(super) async fn wait_reply<F, Fut>(
    reply: oneshot::Receiver<Value>, mut cancelled: Option<watch::Receiver<bool>>,
    budget: Duration, drain: Duration, cancel: F,
) -> Result<Value, String>
where F: FnOnce() -> Fut, Fut: Future<Output = ()> {
    let mut reply = reply;
    // Borrow the receiver so a deadline does not discard a late terminal
    // receipt while cancellation is being delivered and drained.
    let response = Box::pin(timeout(budget, &mut reply));
    let stopped = Box::pin(async {
        if let Some(cancelled) = &mut cancelled {
            if !*cancelled.borrow() { let _ = cancelled.changed().await; }
        } else { std::future::pending::<()>().await; }
    });
    let response = match select(response, stopped).await {
        // Prefer an already confirmed terminal receipt when completion and stop coincide.
        Either::Left((result, _)) => match result {
            Ok(result) => result.map_err(|_| super::native_execution_unknown("Harness 扩展进程已退出")),
            Err(_) => {
                let cancellation = Box::pin(async { cancel().await; std::future::pending::<()>().await; });
                match timeout(drain, select(Box::pin(&mut reply), cancellation)).await {
                    Ok(Either::Left((Ok(receipt), _))) => Ok(receipt),
                    _ => Err(super::native_execution_unknown("Harness 扩展响应超时")),
                }
            }
        },
        Either::Right(((), remaining)) => {
            // The cancellation send and receipt drain share one complete deadline.
            let cancellation = Box::pin(async { cancel().await; std::future::pending::<()>().await; });
            match timeout(drain, select(remaining, cancellation)).await {
                Ok(Either::Left((Ok(Ok(reply)), _))) => Ok(reply),
                _ => Err(super::native_execution_unknown("原生文件操作已请求停止，请核对原操作结果")),
            }
        }
    };
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::future::join;
    use serde_json::json;
    use tokio::io::AsyncReadExt;
    #[test]
    fn steering_releases_only_the_target_wait_and_preserves_its_reply() {
        tauri::async_runtime::block_on(async {
            let (sender, receiver) = watch::channel(());
            let (write, mut read) = tokio::io::duplex(512);
            let input = Arc::new(Mutex::new(write));
            let (ack, reply) = oneshot::channel();
            let waiting = release_on_steering(reply, Some(receiver), input, "request-8");
            let peer = async move {
                sender.send_replace(());
                let mut frame = String::new();
                read.read_to_string(&mut frame).await.unwrap();
                assert_eq!(serde_json::from_str::<Value>(&frame).unwrap(),
                    json!({"id":"release-request-8","operation":"release_office_wait","targetId":"request-8"}));
                ack.send("original-receipt").unwrap();
            };
            let (result, ()) = timeout(Duration::from_secs(3), join(waiting, peer)).await.unwrap();
            assert_eq!(result.unwrap(), "original-receipt");
        });
    }
    #[test]
    fn detached_commands_stop_only_on_an_explicit_owner_stop() {
        tauri::async_runtime::block_on(async {
            for stop in [false, true] {
                let (sender, receiver) = watch::channel(false);
                let (write, mut read) = tokio::io::duplex(512);
                let input = Arc::new(Mutex::new(write));
                if stop { sender.send_replace(true); }
                drop(sender);
                cancel_detached_on_stop(Arc::downgrade(&input), receiver, "own-request".into()).await;
                drop(input);
                let mut frame = String::new();
                read.read_to_string(&mut frame).await.unwrap();
                if stop {
                    assert_eq!(serde_json::from_str::<Value>(&frame).unwrap(),
                        json!({"id":"cancel-own-request","operation":"cancel_office_request","targetId":"own-request"}));
                } else { assert!(frame.is_empty()); }
            }
        });
    }
    #[test]
    fn deadline_cancellation_keeps_the_original_terminal_receiver_alive() {
        tauri::async_runtime::block_on(async {
            let (send, recv) = oneshot::channel();
            let expected = json!({"result":{"outcome":"completed","toolOutcome":"completed"}});
            let receipt = expected.clone();
            let value = wait_reply(recv,None,Duration::from_millis(10),Duration::from_millis(100),||async {
                let _ = send.send(receipt);
            }).await.unwrap();
            assert_eq!(value,expected);
            let (_send, recv) = oneshot::channel();
            let value = wait_reply(recv,None,Duration::from_millis(10),Duration::from_millis(10),std::future::pending).await;
            assert!(value.unwrap_err().starts_with("NATIVE_EXECUTION_OUTCOME_UNKNOWN:"));
        });
    }
    #[test]
    fn stop_drains_real_terminal_receipts_and_bounds_a_blocked_cancel() {
        tauri::async_runtime::block_on(async {
            for receipt in [json!({"result":{"saved":true}}),json!({"error":"confirmed failure"})] {
                let (send,recv) = oneshot::channel();
                let (stop,cancelled) = watch::channel(true);
                let expected = receipt.clone();
                let result = wait_reply(recv,Some(cancelled),Duration::from_secs(1),Duration::from_millis(100), || async move {
                    let _ = send.send(receipt);
                }).await;
                assert_eq!(result.unwrap(),expected); drop(stop);
            }
            let (send,recv) = oneshot::channel(); let (_stop,cancelled) = watch::channel(true);
            let result = wait_reply(recv,Some(cancelled),Duration::from_secs(1),Duration::from_millis(20), || std::future::pending()).await;
            assert!(result.unwrap_err().starts_with("NATIVE_EXECUTION_OUTCOME_UNKNOWN:")); drop(send);
            let (send,recv) = oneshot::channel(); let (_stop,cancelled) = watch::channel(true);
            send.send(json!({"result":"already terminal"})).unwrap();
            let value = wait_reply(recv,Some(cancelled),Duration::from_secs(1),Duration::from_millis(20), || async {panic!("terminal receipt must win")}).await.unwrap();
            assert_eq!(value["result"],"already terminal");
        });
    }
    #[test]
    fn a_stalled_writer_returns_without_splicing_or_replaying_the_frame() {
        tauri::async_runtime::block_on(async {
            let (input,mut output) = tokio::io::duplex(8);
            let input = Arc::new(Mutex::new(input));
            let frame = json!({"id":"original","payload":"x".repeat(1000)});
            let result = write_frame(input.clone(),frame.clone(),Duration::from_millis(20)).await;
            assert!(result.unwrap_err().starts_with("NATIVE_EXECUTION_OUTCOME_UNKNOWN:"));
            assert!(write_frame(input.clone(),json!({"id":"must-not-send"}),Duration::from_millis(20)).await.unwrap_err().contains("尚未发送"));
            let mut bytes = vec![0u8;serde_json::to_vec(&frame).unwrap().len()+1];
            timeout(Duration::from_secs(1),output.read_exact(&mut bytes)).await.unwrap().unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&bytes[..bytes.len()-1]).unwrap(),frame);
            let (sent,next) = join(write_frame(input,json!({"id":"next"}),Duration::from_millis(100)),async {
                let mut next = vec![0;14]; output.read_exact(&mut next).await.unwrap(); next
            }).await;
            sent.unwrap();
            assert_eq!(next,b"{\"id\":\"next\"}\n");
        });
    }

    #[test]
    fn abandoned_office_handoff_sends_exact_cancellation_after_its_complete_frame() {
        tauri::async_runtime::block_on(async {
            let (input,mut output) = tokio::io::duplex(8);
            let input = Arc::new(Mutex::new(input));
            let frame = json!({"id":"office-1","operation":"product_office_execute","payload":"x".repeat(500)});
            let cancel = json!({"id":"cancel-office-1","operation":"cancel_office_request","targetId":"office-1"});
            let result = write_frame_with_cancel(input.clone(),frame.clone(),Duration::from_millis(20),Some(cancel.clone())).await;
            assert!(result.unwrap_err().starts_with("NATIVE_EXECUTION_OUTCOME_UNKNOWN:"));
            let mut expected = serde_json::to_vec(&frame).unwrap(); expected.push(b'\n');
            expected.extend(serde_json::to_vec(&cancel).unwrap()); expected.push(b'\n');
            let mut bytes = vec![0;expected.len()];
            timeout(Duration::from_secs(1),output.read_exact(&mut bytes)).await.unwrap().unwrap();
            assert_eq!(bytes,expected);
            // The next conversation receives neither a replay nor its own cancellation.
            let (sent,bytes) = join(write_frame(input,json!({"id":"other"}),Duration::from_millis(100)),async {
                let mut bytes = vec![0;15]; output.read_exact(&mut bytes).await.unwrap(); bytes
            }).await;
            sent.unwrap(); assert_eq!(bytes,b"{\"id\":\"other\"}\n");
        });
    }
}
