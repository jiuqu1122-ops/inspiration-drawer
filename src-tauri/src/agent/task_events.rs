//! Durable wallet transport. SSE sockets carry committed events; the final task
//! snapshot remains authoritative for the result and permission to execute tools.
use serde_json::Value;
use std::collections::BTreeMap;
use std::future::Future;
use std::time::Duration;

const MAX_EVENT_BYTES: usize = 1024 * 1024;

#[derive(Debug)]
pub(super) struct SseFrame {
    id: String,
    event: String,
    data: String,
}

#[derive(Default)]
pub(super) struct SseParser {
    line: Vec<u8>,
    data: Vec<String>,
    id: String,
    event: String,
    after_cr: bool,
    bytes: usize,
}

impl SseParser {
    pub(super) fn push(&mut self, bytes: &[u8]) -> Result<Vec<SseFrame>, String> {
        let mut frames = Vec::new();
        for byte in bytes {
            if self.after_cr {
                self.after_cr = false;
                if *byte == b'\n' {
                    continue;
                }
            }
            if *byte == b'\r' || *byte == b'\n' {
                self.end_line(&mut frames)?;
                self.after_cr = *byte == b'\r';
            } else {
                self.bytes += 1;
                if self.bytes > MAX_EVENT_BYTES {
                    return Err("Wallet event exceeds the transport size limit".into());
                }
                self.line.push(*byte);
            }
        }
        Ok(frames)
    }

    fn end_line(&mut self, frames: &mut Vec<SseFrame>) -> Result<(), String> {
        let bytes = std::mem::take(&mut self.line);
        let line = std::str::from_utf8(&bytes)
            .map_err(|_| "Wallet SSE contains invalid UTF-8")?
            .trim_start_matches('\u{feff}');
        if line.is_empty() {
            if !self.data.is_empty() {
                frames.push(SseFrame {
                    id: std::mem::take(&mut self.id),
                    event: std::mem::take(&mut self.event),
                    data: self.data.join("\n"),
                });
            }
            self.data.clear();
            self.id.clear();
            self.event.clear();
            self.bytes = 0;
        } else if !line.starts_with(':') {
            let (field, value) = line.split_once(':').unwrap_or((line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "data" => self.data.push(value.to_string()),
                "id" if !value.contains('\0') => self.id = value.to_string(),
                "event" => self.event = value.to_string(),
                _ => {}
            }
        }
        Ok(())
    }
}

pub(super) struct EventCursor {
    task_id: String,
    sequence: u64,
    attempt_id: Option<String>,
    blocks: BTreeMap<u64, (String, u64)>,
    pub(super) content_streamed: bool,
}

impl EventCursor {
    pub(super) fn new(task_id: &str) -> Self {
        Self {
            task_id: task_id.to_string(),
            sequence: 0,
            attempt_id: None,
            blocks: BTreeMap::new(),
            content_streamed: false,
        }
    }
    pub(super) fn last_event_id(&self) -> Option<String> {
        (self.sequence > 0).then(|| format!("{}:{}", self.task_id, self.sequence))
    }
    fn validate(&self, frame: SseFrame) -> Result<Option<Value>, String> {
        let event: Value =
            serde_json::from_str(&frame.data).map_err(|_| "Invalid wallet event JSON")?;
        if event["v"] != 2 || event["taskId"].as_str() != Some(&self.task_id) {
            return Err("Wallet event belongs to another task or protocol".into());
        }
        let raw = event["sequence"]
            .as_str()
            .ok_or("Wallet event is missing its sequence")?;
        if raw.is_empty()
            || (raw.starts_with('0') && raw != "0")
            || !raw.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err("Invalid wallet event sequence".into());
        }
        let sequence: u64 = raw.parse().map_err(|_| "Wallet event sequence overflow")?;
        if sequence == 0
            || sequence > i64::MAX as u64
            || frame.id != format!("{}:{raw}", self.task_id)
        {
            return Err("Wallet event cursor does not match its envelope".into());
        }
        let kind = event["type"]
            .as_str()
            .ok_or("Wallet event type is missing")?;
        if frame.event != kind {
            return Err("Wallet event type does not match its SSE frame".into());
        }
        if sequence <= self.sequence {
            return Ok(None);
        }
        if sequence != self.sequence + 1 {
            return Err("Wallet event log has a gap; reconnect from the last cursor".into());
        }
        let attempt = event["attemptId"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 128)
            .ok_or("Wallet event attempt ID is missing")?;
        if self
            .attempt_id
            .as_deref()
            .is_some_and(|expected| expected != attempt)
        {
            return Err("Wallet event attempt changed during replay".into());
        }
        if !event["payload"].is_object() {
            return Err("Wallet event payload is not an object".into());
        }
        if kind == "task.completed"
            && (event["payload"]["resultAvailable"] != true
                || event["payload"]["billingStatus"] != "settled")
        {
            return Err("Wallet completion has not committed its result and billing".into());
        }
        if matches!(kind, "text.delta" | "tool_call.delta" | "block.end") {
            let index = event["payload"]["blockIndex"]
                .as_u64()
                .ok_or("Missing content block index")?;
            if !self.blocks.contains_key(&index) {
                return Err("Wallet delta references an unknown block".into());
            }
        }
        Ok(Some(event))
    }
    /// Called after the bounded downstream sender has accepted this event.
    fn commit(&mut self, event: &Value) {
        self.sequence = event["sequence"].as_str().unwrap().parse().unwrap();
        self.attempt_id = event["attemptId"].as_str().map(str::to_string);
        if event["type"] == "block.start" {
            if let (Some(index), Some(kind)) = (
                event["payload"]["blockIndex"].as_u64(),
                event["payload"]["kind"].as_str(),
            ) {
                self.blocks.insert(
                    index,
                    (
                        kind.to_string(),
                        event["payload"]["choiceIndex"].as_u64().unwrap_or(0),
                    ),
                );
            }
        }
        if self
            .preview(event)
            .is_some_and(|(kind, _)| kind == "content_delta")
        {
            self.content_streamed = true;
        }
    }
    pub(super) fn preview(&self, event: &Value) -> Option<(&'static str, String)> {
        if event["type"] != "text.delta" {
            return None;
        }
        let index = event["payload"]["blockIndex"].as_u64()?;
        let (kind, choice) = self.blocks.get(&index)?;
        if *choice != 0 {
            return None;
        }
        let text = event["payload"]["text"].as_str()?.to_string();
        match kind.as_str() {
            "text" => Some(("content_delta", text)),
            "reasoning" => Some(("reasoning_delta", text)),
            _ => None,
        }
    }
    fn downstream_event(&self, event: &Value) -> Value {
        let mut outgoing = event.clone();
        // Keep the sequence and block boundaries intact. The DSH projection
        // treats refusal blocks as ordinary assistant text, but the final
        // receipt excludes this provider-only field, even beside valid text.
        if event["type"] == "text.delta"
            && event["payload"]["text"].is_string()
            && event["payload"]["blockIndex"]
                .as_u64()
                .and_then(|index| self.blocks.get(&index))
                .is_some_and(|(kind, _)| kind == "refusal")
        {
            outgoing["payload"]["text"] = Value::String(String::new());
        }
        outgoing
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum StreamEnd {
    Disconnected,
    Completed,
    CheckReference,
    Failed(String),
    Cancelled,
}

pub(super) async fn connect(
    client: &reqwest::Client,
    endpoint: &str,
    token: &str,
    cursor: &EventCursor,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut request = client
        .get(endpoint)
        .timeout(Duration::from_secs(75))
        .bearer_auth(token)
        .header(reqwest::header::ACCEPT, "text/event-stream");
    if let Some(id) = cursor.last_event_id() {
        request = request.header("Last-Event-ID", id);
    }
    request.send().await
}

pub(super) fn reference_rejection(event: &Value) -> bool {
    event["type"] == "task.failed" && event["payload"]["error"]["code"] == "CHAT_REFERENCE_MISSING"
        && event["payload"]["billingStatus"] == "released" && event["payload"]["upstreamOutcome"] == "failed"
}

const PARTIAL_RESPONSE: &str = "UPSTREAM_PARTIAL_RESPONSE";

pub(super) fn token_limit_failure(event: &Value) -> Option<&'static str> {
    if event["type"] != "task.failed" || event["payload"]["billingStatus"] != "released" {
        return None;
    }
    match event["payload"]["error"]["code"].as_str()? {
        "AGENT_INPUT_LIMIT" => Some("AGENT_INPUT_LIMIT"),
        "AGENT_OUTPUT_LIMIT" => Some("AGENT_OUTPUT_LIMIT"),
        _ => None,
    }
}

pub(super) fn partial_response_failure(event: &Value) -> bool {
    event["type"] == "task.failed" && event["payload"]["error"]["code"] == PARTIAL_RESPONSE
}

// Wallet-owned error codes only. A provider quota, HTTP 402 or untrusted
// error text cannot establish anything about this user's credits.
pub(super) fn wallet_credit_failure(event: &Value) -> Option<&'static str> {
    if event["type"] != "task.failed" { return None; }
    match event["payload"]["error"]["code"].as_str()? {
        "INSUFFICIENT_CREDITS" => Some("INSUFFICIENT_CREDITS"),
        "INSUFFICIENT_CREDITS_PENDING" => Some("INSUFFICIENT_CREDITS_PENDING"),
        _ => None,
    }
}

pub(super) async fn consume_response<F, Fut>(
    mut response: reqwest::Response,
    cursor: &mut EventCursor,
    cancelled: impl Fn() -> bool,
    mut on_event: F,
) -> Result<StreamEnd, String>
where
    F: FnMut(Value, Option<(&'static str, String)>) -> Fut,
    Fut: Future<Output = Result<(), String>>,
{
    let mut parser = SseParser::default();
    loop {
        if cancelled() {
            return Ok(StreamEnd::Cancelled);
        }
        let chunk = match tokio::time::timeout(Duration::from_millis(250), response.chunk()).await {
            Err(_) => continue,
            Ok(Err(_)) => return Ok(StreamEnd::Disconnected),
            Ok(Ok(None)) => return Ok(StreamEnd::Disconnected),
            Ok(Ok(Some(chunk))) => chunk,
        };
        for frame in parser.push(&chunk)? {
            if cancelled() {
                return Ok(StreamEnd::Cancelled);
            }
            let Some(event) = cursor.validate(frame)? else {
                continue;
            };
            let preview = cursor.preview(&event);
            on_event(cursor.downstream_event(&event), preview).await?;
            cursor.commit(&event);
            if let Some(code) = wallet_credit_failure(&event) {
                return Ok(StreamEnd::Failed(code.to_owned()));
            }
            match event["type"].as_str() {
                Some("task.completed") => {
                    if event["payload"]["resultAvailable"] != true
                        || event["payload"]["billingStatus"] != "settled"
                    {
                        return Err(
                            "Wallet completion has not committed its result and billing".into()
                        );
                    }
                    return Ok(StreamEnd::Completed);
                }
                // Do not retry a partially streamed answer. A released, rejected
                // input still needs a matching authenticated task lookup.
                Some("task.failed") if reference_rejection(&event)
                    || (token_limit_failure(&event) == Some("AGENT_INPUT_LIMIT")
                        && event["payload"]["upstreamOutcome"] == "failed"
                        && cursor.blocks.is_empty()) => return Ok(StreamEnd::CheckReference),
                Some("task.failed" | "task.cancelled") => {
                    let detail = event["payload"]["error"]["message"]
                        .as_str()
                        .unwrap_or("后台任务未完成");
                    let detail = if let Some(code) = token_limit_failure(&event) {
                        code.to_owned()
                    } else if partial_response_failure(&event) {
                        // Match the terminal GET error format. The original task is finished.
                        format!("{PARTIAL_RESPONSE}：{detail}")
                    } else if super::task_reconcile::unknown_event(&event) {
                        format!("UPSTREAM_RESULT_UNKNOWN: {detail}")
                    } else if detail.trim_start().starts_with(PARTIAL_RESPONSE)
                        || detail.trim_start().starts_with("AGENT_INPUT_LIMIT")
                        || detail.trim_start().starts_with("AGENT_OUTPUT_LIMIT")
                        || detail.trim_start().to_ascii_uppercase().starts_with("INSUFFICIENT_CREDITS")
                    {
                        format!("TASK_FAILED: {detail}")
                    } else {detail.to_owned()};
                    return Ok(StreamEnd::Failed(detail));
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_released_wallet_failures_report_token_limits() {
        for code in ["AGENT_INPUT_LIMIT", "AGENT_OUTPUT_LIMIT"] {
            let mut event = json!({"type":"task.failed","payload":{"billingStatus":"released","error":{"code":code}}});
            assert_eq!(token_limit_failure(&event), Some(code));
            event["payload"]["billingStatus"] = json!("pending");
            assert_eq!(token_limit_failure(&event), None);
            event["payload"] = json!({"billingStatus":"released","error":{"code":"TASK_FAILED","message":code}});
            assert_eq!(token_limit_failure(&event), None);
        }
    }
    use serde_json::json;

    fn wire(sequence: u64, kind: &str, payload: Value) -> String {
        format!(
            "id: task:{sequence}\r\nevent: {kind}\r\ndata: {}\r\n\r\n",
            json!({"v":2,"taskId":"task","attemptId":"attempt","sequence":sequence.to_string(),"type":kind,"payload":payload})
        )
    }
    #[test]
    fn explicit_refusal_stream_keeps_sequence_and_visible_answer_separate() {
        let source = wire(1, "block.start", json!({"blockIndex":0, "kind":"refusal"}))
            + &wire(2, "text.delta", json!({"blockIndex":0, "text":"private detail"}))
            + &wire(3, "block.end", json!({"blockIndex":0}))
            + &wire(4, "block.start", json!({"blockIndex":1, "kind":"text"}))
            + &wire(5, "text.delta", json!({"blockIndex":1, "text":"valid answer"}));
        let mut cursor = EventCursor::new("task");
        for frame in SseParser::default().push(source.as_bytes()).unwrap() {
            let event = cursor.validate(frame).unwrap().unwrap();
            let outgoing = cursor.downstream_event(&event);
            if event["sequence"] == "2" {
                assert!(cursor.preview(&event).is_none());
                assert_eq!(event["payload"]["text"], "private detail");
                assert_eq!(outgoing["payload"]["text"], "");
                assert_eq!(outgoing["sequence"], "2");
            } else {
                assert_eq!(outgoing, event);
            }
            cursor.commit(&event);
        }
        assert_eq!(cursor.last_event_id().as_deref(), Some("task:5"));
        assert!(cursor.content_streamed);
    }

    #[test]
    fn every_byte_boundary_preserves_utf8_and_replay_is_deduplicated() {
        let source = wire(1, "block.start", json!({"blockIndex":0,"kind":"text"}))
            + &wire(2, "text.delta", json!({"blockIndex":0,"text":"你好🌱"}));
        for split in 0..source.len() {
            let mut parser = SseParser::default();
            let mut frames = parser.push(&source.as_bytes()[..split]).unwrap();
            frames.extend(parser.push(&source.as_bytes()[split..]).unwrap());
            let mut cursor = EventCursor::new("task");
            let mut text = String::new();
            for frame in frames {
                let event = cursor.validate(frame).unwrap().unwrap();
                if let Some(("content_delta", delta)) = cursor.preview(&event) {
                    text.push_str(&delta);
                }
                cursor.commit(&event);
            }
            assert_eq!(text, "你好🌱");
            assert_eq!(cursor.last_event_id().as_deref(), Some("task:2"));
            let replay = SseParser::default().push(source.as_bytes()).unwrap();
            for frame in replay {
                assert!(cursor.validate(frame).unwrap().is_none());
            }
        }
    }
    #[test]
    fn reasoning_and_refusal_never_become_visible_body_text() {
        let mut cursor = EventCursor::new("task");
        for (index, kind) in ["reasoning", "refusal"].iter().enumerate() {
            let frame = SseParser::default()
                .push(
                    wire(
                        (index * 2 + 1) as u64,
                        "block.start",
                        json!({"blockIndex":index,"kind":kind}),
                    )
                    .as_bytes(),
                )
                .unwrap()
                .pop()
                .unwrap();
            let event = cursor.validate(frame).unwrap().unwrap();
            cursor.commit(&event);
            let frame = SseParser::default()
                .push(
                    wire(
                        (index * 2 + 2) as u64,
                        "text.delta",
                        json!({"blockIndex":index,"text":"private"}),
                    )
                    .as_bytes(),
                )
                .unwrap()
                .pop()
                .unwrap();
            let event = cursor.validate(frame).unwrap().unwrap();
            assert!(!matches!(
                cursor.preview(&event),
                Some(("content_delta", _))
            ));
            cursor.commit(&event);
        }
        assert!(!cursor.content_streamed);
    }
    #[test]
    fn wrong_task_gap_and_oversized_frames_are_rejected() {
        let cursor = EventCursor::new("task");
        let gap = SseParser::default()
            .push(wire(2, "task.status", json!({})).as_bytes())
            .unwrap()
            .pop()
            .unwrap();
        assert!(cursor.validate(gap).is_err());
        let wrong = wire(1, "task.status", json!({}))
            .replace("\"taskId\":\"task\"", "\"taskId\":\"other\"");
        assert!(cursor
            .validate(
                SseParser::default()
                    .push(wrong.as_bytes())
                    .unwrap()
                    .pop()
                    .unwrap()
            )
            .is_err());
        assert!(SseParser::default()
            .push(&vec![b'x'; MAX_EVENT_BYTES + 1])
            .is_err());
    }

    #[test]
    fn completion_requires_a_committed_billing_receipt_before_forwarding() {
        let cursor = EventCursor::new("task");
        for billing in ["pending", "released", "unknown"] {
            let frame = SseParser::default()
                .push(
                    wire(
                        1,
                        "task.completed",
                        json!({"resultAvailable":true,"billingStatus":billing}),
                    )
                    .as_bytes(),
                )
                .unwrap()
                .pop()
                .unwrap();
            assert!(cursor.validate(frame).is_err());
        }
        let frame = SseParser::default()
            .push(
                wire(
                    1,
                    "task.completed",
                    json!({"resultAvailable":false,"billingStatus":"settled"}),
                )
                .as_bytes(),
            )
            .unwrap()
            .pop()
            .unwrap();
        assert!(cursor.validate(frame).is_err());
        assert!(cursor.last_event_id().is_none());
    }

    fn request_head(stream: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut bytes = Vec::new();
        let mut next = [0_u8; 1];
        while !bytes.ends_with(b"\r\n\r\n") {
            assert_eq!(stream.read(&mut next).unwrap(), 1);
            bytes.push(next[0]);
            assert!(bytes.len() < 16_384);
        }
        String::from_utf8(bytes).unwrap()
    }
    fn respond(stream: &mut std::net::TcpStream, body: &str, byte_chunks: bool) {
        use std::io::Write;
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
        if byte_chunks {
            for byte in body.as_bytes() {
                stream.write_all(&[*byte]).unwrap();
            }
        } else {
            stream.write_all(body.as_bytes()).unwrap();
        }
        stream.flush().unwrap();
    }
    #[test]
    fn real_http_reconnect_replays_cursor_without_duplicate_text_or_another_post() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!(
            "http://{}/v1/ai/tasks/task/events",
            listener.local_addr().unwrap()
        );
        let first = wire(1, "block.start", json!({"blockIndex":0,"kind":"text"}))
            + &wire(2, "text.delta", json!({"blockIndex":0,"text":"你"}));
        let replay = first.clone()
            + &wire(3, "text.delta", json!({"blockIndex":0,"text":"好"}))
            + &wire(4, "model.finish", json!({"finishReason":"stop"}))
            + &wire(
                5,
                "task.completed",
                json!({"resultAvailable":true,"billingStatus":"settled"}),
            );
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let initial = request_head(&mut stream).to_ascii_lowercase();
            assert!(initial.starts_with("get /v1/ai/tasks/task/events "));
            assert!(initial.contains("authorization: bearer owner-token\r\n"));
            assert!(!initial.contains("last-event-id:"));
            respond(&mut stream, &(first + "id: task:3\r\ndata: {\"v\":"), true);
            drop(stream);
            let (mut stream, _) = listener.accept().unwrap();
            let resumed = request_head(&mut stream).to_ascii_lowercase();
            assert!(resumed.starts_with("get /v1/ai/tasks/task/events "));
            assert!(resumed.contains("last-event-id: task:2\r\n"));
            respond(&mut stream, &replay, true);
        });
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let client = reqwest::Client::new();
            let mut cursor = EventCursor::new("task");
            let text = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
            let observed = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            for expected in [StreamEnd::Disconnected, StreamEnd::Completed] {
                let response = connect(&client, &endpoint, "owner-token", &cursor)
                    .await
                    .unwrap();
                let text = text.clone();
                let observed = observed.clone();
                let end = consume_response(
                    response,
                    &mut cursor,
                    || false,
                    move |event, preview| {
                        let text = text.clone();
                        let observed = observed.clone();
                        async move {
                            observed
                                .lock()
                                .unwrap()
                                .push(event["sequence"].as_str().unwrap().to_string());
                            if let Some(("content_delta", delta)) = preview {
                                text.lock().unwrap().push_str(&delta);
                            }
                            Ok(())
                        }
                    },
                )
                .await
                .unwrap();
                assert_eq!(end, expected);
            }
            assert_eq!(*text.lock().unwrap(), "你好");
            assert_eq!(*observed.lock().unwrap(), ["1", "2", "3", "4", "5"]);
        });
        server.join().unwrap();
    }

    #[test]
    fn wallet_credits_require_a_structured_terminal_code_not_a_provider_message() {
        let mut event = json!({"type":"task.failed","payload":{"error":{"code":"UPSTREAM_UNAVAILABLE",
            "message":"INSUFFICIENT_CREDITS: HTTP 402"}}});
        assert_eq!(wallet_credit_failure(&event), None);
        for code in ["INSUFFICIENT_CREDITS", "INSUFFICIENT_CREDITS_PENDING"] {
            event["payload"]["error"]["code"] = json!(code);
            assert_eq!(wallet_credit_failure(&event), Some(code));
        }
        event["type"] = json!("task.status");
        assert_eq!(wallet_credit_failure(&event), None);
    }

    #[test]
    fn only_a_released_input_rejection_without_streamed_output_requests_a_lookup() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        for (code, billing, outcome, partial, lookup) in [
            ("AGENT_INPUT_LIMIT", "released", "failed", false, true),
            ("AGENT_INPUT_LIMIT", "released", "failed", true, false),
            ("AGENT_INPUT_LIMIT", "released", "unknown", false, false),
            ("AGENT_INPUT_LIMIT", "settled", "failed", false, false),
            ("AGENT_OUTPUT_LIMIT", "released", "failed", false, false),
        ] {
            let mut body = String::new();
            if partial {
                body += &wire(1, "block.start", json!({"blockIndex":0,"kind":"text"}));
                body += &wire(2, "text.delta", json!({"blockIndex":0,"text":"partial"}));
            }
            body += &wire(if partial { 3 } else { 1 }, "task.failed", json!({
                "error":{"code":code,"message":"limit"}, "billingStatus":billing, "upstreamOutcome":outcome
            }));
            let response = tauri::http::Response::new(body).into();
            let mut cursor = EventCursor::new("task");
            let end = runtime.block_on(consume_response(response, &mut cursor, || false,
                |_, _| async { Ok(()) })).unwrap();
            assert_eq!(matches!(end, StreamEnd::CheckReference), lookup);
            assert_eq!(matches!(end, StreamEnd::Failed(_)), !lookup);
        }
    }

    #[test]
    fn partial_response_is_terminal_on_both_sse_and_get_without_retry_proof() {
        use super::super::{task_reconcile, WalletTaskStatus};
        let error = json!({"code":"UPSTREAM_PARTIAL_RESPONSE","message":"连接中断"});
        let task: WalletTaskStatus = serde_json::from_value(json!({
            "taskId":"task","requestId":"request","status":"failed","error":error
        })).unwrap();
        assert!(!task_reconcile::unknown(&task));
        let failure = task.error.unwrap();
        let body = wire(1, "block.start", json!({"blockIndex":0,"kind":"text"}))
            + &wire(2, "text.delta", json!({"blockIndex":0,"text":"partial"}))
            + &wire(3, "task.failed", json!({"error":error,"billingStatus":"released","upstreamOutcome":"failed"}));
        let response = tauri::http::Response::new(body).into();
        let mut cursor = EventCursor::new("task");
        let end = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap()
            .block_on(consume_response(response, &mut cursor, || false, |event, _| async move {
                assert!(!task_reconcile::unknown_event(&event));
                assert_eq!(partial_response_failure(&event), event["type"] == "task.failed");
                Ok(())
            })).unwrap();
        assert_eq!(end, StreamEnd::Failed(format!("{}：{}", failure.code, failure.message)));
        assert!(cursor.content_streamed);
        assert!(!partial_response_failure(&json!({"type":"task.failed","payload":{"error":{
            "code":"UPSTREAM_UNAVAILABLE","message":"UPSTREAM_PARTIAL_RESPONSE"
        }}})));
    }

    #[test]
    fn reference_recheck_needs_a_released_failure_not_error_text() {
        let mut event = json!({"type":"task.failed", "payload":{"error":{"code":"TASK_FAILED","message":"CHAT_REFERENCE_MISSING"},
            "billingStatus":"released","upstreamOutcome":"failed"}});
        assert!(!reference_rejection(&event));
        event["payload"]["error"]["code"] = json!("CHAT_REFERENCE_MISSING");
        assert!(reference_rejection(&event));
        event["payload"]["billingStatus"] = json!("settled");
        assert!(!reference_rejection(&event));
    }

    #[test]
    fn unknown_failure_is_terminal_and_model_finish_alone_never_authorizes_tools() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/events", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            for (sequence, kind, payload) in [
                (1, "model.finish", json!({"finishReason":"tool_calls"})),
                (
                    2,
                    "task.failed",
                    json!({"error":{"code":"UPSTREAM_RESULT_UNKNOWN","message":"Unknown upstream result"}}),
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                assert!(request_head(&mut stream).starts_with("GET "));
                respond(&mut stream, &wire(sequence, kind, payload), false);
            }
            listener.set_nonblocking(true).unwrap();
            assert!(listener.accept().is_err());
        });
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let client = reqwest::Client::new();
                let mut cursor = EventCursor::new("task");
                let response = connect(&client, &endpoint, "owner-token", &cursor)
                    .await
                    .unwrap();
                assert_eq!(
                    consume_response(response, &mut cursor, || false, |_, _| async { Ok(()) })
                        .await
                        .unwrap(),
                    StreamEnd::Disconnected
                );
                let response = connect(&client, &endpoint, "owner-token", &cursor)
                    .await
                    .unwrap();
                assert_eq!(
                    consume_response(response, &mut cursor, || false, |_, _| async { Ok(()) })
                        .await
                        .unwrap(),
                    StreamEnd::Failed("UPSTREAM_RESULT_UNKNOWN: Unknown upstream result".into())
                );
            });
        server.join().unwrap();
    }
}
