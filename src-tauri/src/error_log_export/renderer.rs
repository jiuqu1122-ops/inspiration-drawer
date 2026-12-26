//! Export only recognized failures, never the diagnostic context or an entire log entry.
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, Read};
use std::path::Path;

// Match renderer_diagnostics::record and its three-file rotation.
const MAX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LINE: usize = 16 * 1024;
const MAX_EVENTS: usize = 100;
const FILES: [&str; 3] = [
    "renderer-diagnostics.jsonl",
    "renderer-diagnostics.1.jsonl",
    "renderer-diagnostics.2.jsonl",
];

#[derive(Deserialize)]
struct Entry<'a> {
    time: &'a str,
    event: &'a str,
    #[serde(default)]
    details: Value,
}

fn failure(entry: Entry<'_>, since: i64, now: i64) -> Option<(DateTime<Utc>, Value)> {
    let d = &entry.details;
    let status = d["httpStatus"].as_u64().filter(|n| (100..=599).contains(n));
    let code = match entry.event {
        "frontend_error" => "frontend_error",
        "react_render_error" => "react_render_error",
        "unhandled_rejection" => "unhandled_rejection",
        "renderer_startup_silent" => "renderer_startup_silent",
        "heartbeat_gap" => "heartbeat_gap",
        "webview_process_failed" => "webview_process_failed",
        "process_failed_hook_error" => "process_failed_hook_error",
        "window_missing" | "main_reopen_window_missing" => "window_missing",
        "window_action_completed" if d["ok"] == false => "window_action_failed",
        "main_reopen_completed" | "main_reopen_cursor_input" | "main_reopen_drawer_layout"
            if d["ok"] == false =>
        {
            "main_reopen_failed"
        }
        "cloud_transport_failure" => "cloud_transport_failure",
        "cloud_auth_rejected" => "cloud_auth_rejected",
        "cloud_response_failure" => "cloud_response_failure",
        "cloud_http_response" if matches!(status, Some(400..=599)) => "cloud_http_error",
        "generated_image_delivery" => "generated_image_delivery",
        "reference_upload_completed" if d["failed"].as_u64()? > 0 => "reference_upload_failed",
        _ => return None,
    };
    let time = DateTime::parse_from_rfc3339(entry.time)
        .ok()?
        .with_timezone(&Utc);
    if !(since..=now).contains(&time.timestamp_millis()) {
        return None;
    }
    let mut out = json!({
        "time": time.to_rfc3339_opts(SecondsFormat::Millis, true),
        "source": "renderer",
        "code": code,
    });
    match entry.event {
        "frontend_error" | "react_render_error" | "unhandled_rejection" => {
            if let Some(name) = d["errorName"].as_str().filter(|name| {
                matches!(
                    *name,
                    "Error"
                        | "TypeError"
                        | "RangeError"
                        | "ReferenceError"
                        | "SyntaxError"
                        | "URIError"
                        | "EvalError"
                        | "AggregateError"
                        | "AbortError"
                        | "SecurityError"
                        | "InvalidStateError"
                        | "OtherError"
                )
            }) {
                out["errorName"] = json!(name);
            }
            for key in ["line", "column"] {
                if let Some(n) = d[key].as_u64().and_then(|n| u32::try_from(n).ok()) {
                    out[key] = json!(n);
                }
            }
        }
        "generated_image_delivery" => {
            if let Some(stage @ ("download" | "validate" | "save")) = d["stage"].as_str() {
                out["stage"] = json!(stage);
            }
            if let Some(reason) = d["reason"].as_str().filter(|reason| {
                matches!(
                    *reason,
                    "http"
                        | "timeout"
                        | "connection"
                        | "transport"
                        | "incomplete"
                        | "invalid_image"
                        | "disk_full"
                        | "permission"
                        | "file_locked"
                        | "path_too_long"
                        | "filesystem"
                        | "other"
                )
            }) {
                out["reason"] = json!(reason);
            }
            if let Some(n) = status {
                out["httpStatus"] = json!(n);
            }
            if let Some(ms) = d["durationMs"].as_u64().and_then(|n| u32::try_from(n).ok()) {
                out["durationMs"] = json!(ms);
            }
            if let Some(fallback) = d["fallback"].as_bool() {
                out["fallback"] = json!(fallback);
            }
        }
        "cloud_http_response" | "cloud_auth_rejected" | "cloud_response_failure" => {
            if let Some(n) = status {
                out["httpStatus"] = json!(n);
            }
        }
        "webview_process_failed" => {
            for key in ["kind", "reason", "exitCode"] {
                if let Some(n) = d[key].as_i64().and_then(|n| i32::try_from(n).ok()) {
                    out[key] = json!(n);
                }
            }
        }
        _ => {}
    }
    Some((time, out))
}

fn plain_metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Ok(None);
        }
    }
    Ok((!meta.is_symlink()).then_some(meta))
}

pub(super) fn collect(directory: &Path, since_ms: i64) -> io::Result<Vec<Value>> {
    if !plain_metadata(directory)?.is_some_and(|m| m.is_dir()) {
        return Ok(Vec::new());
    }
    let now = Utc::now().timestamp_millis();
    let since = since_ms.max(now - 7 * 86_400_000);
    let mut recent: Vec<(DateTime<Utc>, Value)> = Vec::new();
    let mut buf = Vec::new();
    for file in FILES {
        let path = directory.join(file);
        if !plain_metadata(&path)?.is_some_and(|m| m.is_file()) {
            continue;
        }
        let handle = match fs::File::open(path) {
            Ok(handle) => handle,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue, // rotated
            Err(e) => return Err(e),
        };
        buf.clear();
        handle.take(MAX_BYTES).read_to_end(&mut buf)?;
        for line in buf.split(|&byte| byte == b'\n') {
            if line.is_empty() || line.len() > MAX_LINE {
                continue;
            }
            let Ok(entry) = serde_json::from_slice::<Entry<'_>>(line) else {
                continue;
            };
            if let Some(item) = failure(entry, since, now) {
                let i = recent.partition_point(|other| other.0 >= item.0);
                if i < MAX_EVENTS {
                    recent.insert(i, item);
                    recent.truncate(MAX_EVENTS);
                }
            }
        }
    }
    Ok(recent.into_iter().map(|(_, event)| event).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exports_only_typed_image_delivery_diagnostics() {
        let dir = tempfile::tempdir().unwrap();
        let time = Utc::now() - chrono::Duration::minutes(1);
        let stamp = time.to_rfc3339_opts(SecondsFormat::Millis, true);
        let record = |details: Value| {
            json!({
                "event":"generated_image_delivery", "time":stamp,
                "context":{"account":"private"}, "windowLabel":"private",
                "details":details,
            })
            .to_string()
        };
        let lines = [
            record(json!({
                "stage":"download","reason":"http","httpStatus":503,"durationMs":2300,"fallback":true,
                "error":"private","url":"https://private.example/?token=private","account":"private",
                "name":"private","path":"C:/private","code":"private","source":"private"
            })),
            record(
                json!({"stage":"validate","reason":"invalid_image","durationMs":0,"fallback":false}),
            ),
            record(
                json!({"stage":"save","reason":"disk_full","httpStatus":null,"durationMs":10,"fallback":true}),
            ),
            record(json!({
                "stage":"save C:/private","reason":"http private","httpStatus":"503",
                "durationMs":"private","fallback":"true","message":"private"
            })),
            record(
                json!({"stage":{},"reason":["timeout"],"httpStatus":600,"durationMs":-1,"fallback":1}),
            ),
        ];
        fs::write(dir.path().join(FILES[0]), lines.join("\n")).unwrap();
        let events = collect(dir.path(), time.timestamp_millis()).unwrap();
        let base = json!({"source":"renderer","time":stamp,"code":"generated_image_delivery"});
        assert_eq!(
            events,
            vec![
                json!({"source":"renderer","time":stamp,"code":"generated_image_delivery",
                    "stage":"download","reason":"http","httpStatus":503,"durationMs":2300,"fallback":true}),
                json!({"source":"renderer","time":stamp,"code":"generated_image_delivery",
                    "stage":"validate","reason":"invalid_image","durationMs":0,"fallback":false}),
                json!({"source":"renderer","time":stamp,"code":"generated_image_delivery",
                    "stage":"save","reason":"disk_full","durationMs":10,"fallback":true}),
                base.clone(),
                base,
            ]
        );
    }

    #[test]
    fn skips_noise_and_corruption_and_exports_only_allowed_fields() {
        let dir = tempfile::tempdir().unwrap();
        assert!(collect(&dir.path().join("missing"), 0).unwrap().is_empty());
        let time = Utc::now() - chrono::Duration::minutes(1);
        let stamp = time
            .with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())
            .to_rfc3339();
        let mut lines = vec![b'{', 0xff, b'\n'];
        for (event, details) in [
            ("heartbeat", json!({"errorName":"Error"})),
            ("cloud_http_response", json!({"httpStatus":200})),
            ("window_action_completed", json!({"ok":true})),
            (
                "frontend_error",
                json!({"errorName":"TypeError","line":42,"column":3,"stack":"secret"}),
            ),
            (
                "unhandled_rejection",
                json!({"errorName":"private","line":-2,"column":"file:///secret"}),
            ),
            (
                "cloud_http_response",
                json!({"httpStatus":503,"route":"secret"}),
            ),
        ] {
            let entry = json!({"event":event, "time":stamp, "hostPid":999, "context":{"id":"secret"}, "details":details});
            lines.extend_from_slice(entry.to_string().as_bytes());
            lines.push(b'\n');
        }
        fs::write(dir.path().join(FILES[1]), lines).unwrap();
        let time_str = time.to_rfc3339_opts(SecondsFormat::Millis, true);
        assert_eq!(
            collect(dir.path(), time.timestamp_millis()).unwrap(),
            vec![
                json!({"source":"renderer","time":time_str,"code":"frontend_error","errorName":"TypeError","line":42,"column":3}),
                json!({"source":"renderer","time":time_str,"code":"unhandled_rejection"}),
                json!({"source":"renderer","time":time_str,"code":"cloud_http_error","httpStatus":503}),
            ]
        );
        assert!(collect(dir.path(), time.timestamp_millis() + 1)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn keeps_newest_across_rotations_and_limits_line_size() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let record = |age, padding: &str| {
            json!({
                "event":"react_render_error", "time":now - chrono::Duration::seconds(age),
                "details":{"line":age,"extra":padding}
            })
            .to_string()
        };
        fs::write(
            dir.path().join(FILES[0]),
            (3..=110)
                .map(|n| record(n, ""))
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        fs::write(
            dir.path().join(FILES[2]),
            [record(1, &"x".repeat(MAX_LINE)), record(2, "")].join("\n"),
        )
        .unwrap();
        let events = collect(dir.path(), 0).unwrap();
        assert_eq!(events.len(), MAX_EVENTS);
        assert_eq!(events[0]["line"], 2);
        assert_eq!(events.last().unwrap()["line"], 101);
    }
}
