//! Read only the supplied local chat database. Chat rows have no wallet owner
//! column. Never join another profile's database or export message identifiers.
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;

// Sort only integer keys. Large files, prompts, tool arguments and attachments
// never enter the export. Older clients marked some failed commands completed.
const EVENTS: &str = r#"
WITH recent AS (
    SELECT m.created_at AS stamp, m.rowid AS turn, NULL AS call
    FROM chat_messages m
    WHERE m.role='assistant' AND m.status='error' AND m.created_at >= ?1
    UNION ALL
    SELECT coalesce(t.completed_at,t.created_at), m.rowid, t.rowid
    FROM chat_tool_calls t JOIN chat_messages m ON m.id=t.message_id
    WHERE m.role='assistant' AND coalesce(t.completed_at,t.created_at) >= ?1
      AND (t.status='error' OR (
        t.status='completed' AND t.tool_name IN
          ('run_command','local_project','local_project.run','local_computer','job_output','import_attachment','present')
        AND CASE WHEN length(CAST(t.result_json AS BLOB)) <= 65536 THEN
          CASE WHEN json_valid(t.result_json) THEN
            CASE t.tool_name
              WHEN 'present' THEN json_type(t.result_json,'$.partial')='true'
              WHEN 'import_attachment' THEN json_type(t.result_json,'$.copyVerified')='false'
              ELSE (json_type(t.result_json,'$.exitCode')='integer' AND json_extract(t.result_json,'$.exitCode')<>0)
                OR json_type(t.result_json,'$.commandFailed')='true'
                OR json_type(t.result_json,'$.timedOut')='true'
                OR (t.tool_name='run_command' AND (
                  instr(json_extract(t.result_json,'$.stderr.text'),'PathNotFound')>0
                  OR instr(json_extract(t.result_json,'$.stderr.text'),'Cannot find path')>0
                  OR instr(json_extract(t.result_json,'$.stderr.text'),'找不到路径')>0
                  OR instr(json_extract(t.result_json,'$.stderr.text'),'找不到指定的路径')>0))
            END
          END
        END))
    ORDER BY 1 DESC, 2 DESC, 3 DESC LIMIT 200
)
SELECT r.stamp, r.turn, r.call IS NOT NULL, substr(t.tool_name,1,80),
       CASE WHEN r.call IS NULL THEN substr(CAST(m.content AS BLOB),1,8192)
            ELSE substr(CAST(t.result_json AS BLOB),1,65536) END
FROM recent r JOIN chat_messages m ON m.rowid=r.turn
LEFT JOIN chat_tool_calls t ON t.rowid=r.call
ORDER BY r.stamp DESC,r.turn DESC,r.call DESC
"#;

fn safe_tool(name: &str) -> &'static str {
    const NAMES: &[&str] = &[
        "run_command",
        "job_output",
        "local_project",
        "local_project.run",
        "local_project.mkdir",
        "local_computer",
        "read_attachment",
        "read_chat_attachment",
        "import_attachment",
        "read",
        "edit",
        "write",
        "present",
        "finish_task",
        "read_image",
        "view_image",
        "read_media",
        "generate_image",
        "rhino_native_run_python",
        "rhino_native_run_csharp",
        "rhino_native_get_viewport_image",
        "rhino_review_viewport",
        "blender_review_render",
        "mcp__blender__execute_blender_code",
    ];
    NAMES
        .iter()
        .copied()
        .find(|&n| name == n)
        .unwrap_or("other")
}

fn classify(text: &str, tool: Option<&str>) -> &'static str {
    for (marker, code) in [
        ("模型容量查询暂时不可用", "MODEL_CONTEXT_NETWORK"),
        ("模型容量回执读取中断", "MODEL_CONTEXT_NETWORK"),
        ("MODEL_CONTEXT_UNAVAILABLE", "MODEL_CONTEXT_UNAVAILABLE"),
        (
            "MODEL_CONTEXT_ACCOUNT_CHANGED",
            "MODEL_CONTEXT_ACCOUNT_CHANGED",
        ),
        ("UPSTREAM_RESULT_UNKNOWN", "UPSTREAM_RESULT_UNKNOWN"),
        (
            "NATIVE_EXECUTION_OUTCOME_UNKNOWN",
            "NATIVE_EXECUTION_OUTCOME_UNKNOWN",
        ),
        ("RHINO_TARGET_LOST", "RHINO_TARGET_LOST"),
        ("SetNamedSecurityInfoW", "SANDBOX_ACL_FAILED"),
        ("本地沙盒准备失败", "SANDBOX_PREPARATION_FAILED"),
        ("SANDBOX_PREPARATION_FAILED", "SANDBOX_PREPARATION_FAILED"),
        ("PathNotFound", "PATH_NOT_FOUND"),
        ("Cannot find path", "PATH_NOT_FOUND"),
        ("找不到路径", "PATH_NOT_FOUND"),
        ("找不到指定的路径", "PATH_NOT_FOUND"),
        ("ENOENT", "PATH_NOT_FOUND"),
        ("EACCES", "ACCESS_DENIED"),
        ("Access is denied", "ACCESS_DENIED"),
        ("Invalid deliverable file list", "INVALID_DELIVERABLE_LIST"),
        ("交付验证失败", "DELIVERY_VERIFICATION_FAILED"),
        ("原文件修改未完成", "REVISION_INCOMPLETE"),
        ("积分不足", "INSUFFICIENT_CREDITS"),
        ("超时", "TIMEOUT"),
    ] {
        if text.contains(marker) {
            return code;
        }
    }
    match tool {
        Some("import_attachment") => "ATTACHMENT_IMPORT_FAILED",
        Some("present") => "FILE_DELIVERY_FAILED",
        Some("run_command" | "job_output" | "local_project.run") => "COMMAND_FAILED",
        Some(_) => "TOOL_FAILED",
        None => "CHAT_FAILED",
    }
}

fn tool_event(out: &mut Value, tool: &str, raw: &[u8]) {
    let data = serde_json::from_slice::<Value>(raw).unwrap_or_default();
    let detail = data["error"]
        .as_str()
        .or_else(|| data["error"]["message"].as_str())
        .or_else(|| data["message"].as_str())
        .or_else(|| data["stderr"]["text"].as_str())
        .or_else(|| data.as_str())
        .unwrap_or("");
    let kind = if data["timedOut"] == true {
        "TIMEOUT"
    } else if data["outcomeUnknown"] == true {
        "NATIVE_EXECUTION_OUTCOME_UNKNOWN"
    } else if data["kind"] == "revision_check" {
        "REVISION_CHECK"
    } else if detail.contains("SetNamedSecurityInfoW") {
        "SANDBOX_ACL_FAILED"
    } else if data["workspaceFileFallback"] == true {
        "SANDBOX_PREPARATION_FAILED"
    } else {
        classify(detail, Some(tool))
    };
    out["code"] = json!(kind);
    out["tool"] = json!(tool);
    for key in [
        "dispatched",
        "copyVerified",
        "partial",
        "workspaceFileFallback",
        "timedOut",
    ] {
        if let Some(value) = data[key].as_bool() {
            out[key] = json!(value);
        }
    }
    if let Some(exit) = data["exitCode"]
        .as_i64()
        .filter(|n| (-2147483648..=4294967295).contains(n))
    {
        out["exitCode"] = json!(exit);
    }
    for key in ["bytes", "originalBytes", "proposedBytes"] {
        if let Some(n) = data[key].as_u64().filter(|n| *n <= 536_870_912) {
            out[key] = json!(n);
        }
    }
    if detail.contains("Win32 5)") {
        out["win32"] = json!(5);
    }
}

pub(super) fn collect(conn: &Connection, since_ms: i64) -> Result<Vec<Value>, String> {
    read(conn, since_ms).map_err(|_| "无法读取本机聊天错误记录".to_owned())
}

fn read(conn: &Connection, since_ms: i64) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare(EVENTS)?;
    let mut rows = stmt.query([since_ms])?;
    let mut events = Vec::new();
    let mut turns = HashMap::new();
    while let Some(row) = rows.next()? {
        let Some(time) = DateTime::<Utc>::from_timestamp_millis(row.get(0)?) else {
            continue;
        };
        let key: i64 = row.get(1)?;
        let next = turns.len() + 1;
        let turn = *turns.entry(key).or_insert(next);
        let is_tool: bool = row.get(2)?;
        let raw = row.get_ref(4)?.as_blob().unwrap_or_default();
        let mut out = json!({
            "time": time.to_rfc3339_opts(SecondsFormat::Millis, true),
            "source": if is_tool { "tool" } else { "chat" }, "turn": turn,
        });
        if is_tool {
            tool_event(
                &mut out,
                safe_tool(row.get_ref(3)?.as_str().unwrap_or_default()),
                raw,
            );
        } else {
            out["code"] = json!(classify(&String::from_utf8_lossy(raw), None));
        }
        events.push(out);
    }
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE chat_messages(id TEXT PRIMARY KEY, role TEXT,status TEXT,created_at INTEGER,content TEXT);
            CREATE TABLE chat_tool_calls(message_id TEXT,tool_name TEXT,status TEXT,created_at INTEGER,completed_at INTEGER,result_json TEXT);
            INSERT INTO chat_messages VALUES ('private-id','assistant','error',100,'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询暂时不可用 private'),
                ('user','user','error',120,'private'),('old','assistant','error',99,'private'),
                ('ok','assistant','completed',101,'private');").unwrap();
        db
    }

    #[test]
    fn filters_sensitive_content_and_groups_only_within_this_export() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_tool_calls VALUES
          ('private-id','run_command','error',99,103,'{"error":"SetNamedSecurityInfoW failed (Win32 5): private","dispatched":false,"exitCode":"private"}'),
          ('private-id','private-plugin','error',102,NULL,'{"bytes":"private","path":"private"}'),
          ('user','present','error',105,NULL,'{}'),('ok','run_command','cancelled',110,NULL,'{}');
          PRAGMA query_only=ON;"#).unwrap();
        let events = collect(&db, 100).unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(
            events[0],
            json!({"time":"1970-01-01T00:00:00.103Z","turn":1,"source":"tool",
            "tool":"run_command","code":"SANDBOX_ACL_FAILED","win32":5,"dispatched":false})
        );
        assert_eq!(events[1]["tool"], "other");
        assert_eq!(events[2]["code"], "MODEL_CONTEXT_NETWORK");
        assert_eq!(events[2]["turn"], 1);
        assert!(!json!(events).to_string().contains("private"));
    }

    #[test]
    fn detects_failed_receipts_but_skips_success_and_malformed_completed_calls() {
        let db = database();
        db.execute_batch(
            r#"INSERT INTO chat_tool_calls VALUES
          ('ok','run_command','completed',101,NULL,'{"exitCode":1}'),
          ('ok','run_command','completed',102,NULL,'{"exitCode":0}'),
          ('ok','import_attachment','completed',103,NULL,'{"copyVerified":false}'),
          ('ok','present','completed',104,NULL,'{"partial":true}'),
          ('ok','present','completed',105,NULL,'invalid'),
          ('ok','read','error',106,NULL,zeroblob(1000000));"#,
        )
        .unwrap();
        let events = collect(&db, 101).unwrap();
        assert_eq!(events.len(), 4);
        assert_eq!(events[0]["code"], "TOOL_FAILED");
        assert_eq!(events[1]["code"], "FILE_DELIVERY_FAILED");
        assert_eq!(events[2]["copyVerified"], false);
        assert_eq!(events[3]["exitCode"], 1);
    }

    #[test]
    fn captures_powershell_path_failure_even_when_exit_is_zero() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_tool_calls VALUES
            ('ok','run_command','completed',105,NULL,'{"exitCode":0,"stdout":{"text":"ok"},"stderr":{"text":"Copy-Item: Cannot find path private"}}');"#).unwrap();
        let events = collect(&db, 101).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["code"], "PATH_NOT_FOUND");
        assert_eq!(events[0]["exitCode"], 0);
        assert!(!json!(events).to_string().contains("private"));
    }

    #[test]
    fn limits_latest_combined_records() {
        let db = database();
        db.execute_batch(
            "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<250)
          INSERT INTO chat_tool_calls SELECT 'ok','present','error',n,NULL,NULL FROM seq;",
        )
        .unwrap();
        let events = collect(&db, 0).unwrap();
        assert_eq!(events.len(), 200);
        assert_eq!(events[0]["time"], "1970-01-01T00:00:00.250Z");
    }
}
