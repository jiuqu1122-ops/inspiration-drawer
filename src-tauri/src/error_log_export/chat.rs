//! Limit both event sources to the signed-in account before applying the cap.
//! Never export message identifiers or unassigned legacy conversations.
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;

// Sort only integer keys. Large files, prompts, tool arguments and attachments
// never enter the export. Older clients marked some failed commands completed.
const EVENTS: &str = r#"
WITH recent AS (
    SELECT m.created_at AS stamp, m.rowid AS turn, NULL AS call
    FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id AND c.account_key=?2
    WHERE m.role='assistant' AND m.status='error' AND m.created_at >= ?1
    UNION ALL
    SELECT coalesce(t.completed_at,t.created_at), m.rowid, t.rowid
    FROM chat_tool_calls t JOIN chat_messages m ON m.id=t.message_id
    JOIN chat_conversations c ON c.id=m.conversation_id AND c.account_key=?2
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
            ELSE substr(CAST(t.result_json AS BLOB),1,65536) END,
       CASE WHEN t.completed_at >= t.created_at THEN t.completed_at - t.created_at END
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
        "desktop_control",
        "search_tools",
        "skill",
        "install_github_skill",
        "list_installed_skills",
        "activate_skill",
        "read_skill_resource",
        "search_skill_resources",
        "load_workspace_dependencies",
        "todo_write",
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
        "edit_image",
        "generate_image_variants",
        "batch_image_operation",
        "generate_video",
        "local_video",
        "enhance_video",
        "interpolate_video",
        "rhino_native_playback",
        "rhino_native_get_context",
        "rhino_native_list_objects",
        "rhino_native_get_selection",
        "rhino_native_snapshot_document_geometry",
        "rhino_native_run_python",
        "rhino_native_run_csharp",
        "rhino_native_run_command",
        "rhino_native_headless_build",
        "rhino_native_get_viewport_image",
        "rhino_live_document_export",
        "rhino_headless_export",
        "rhino_review_viewport",
        "rhino_assess_reference_view",
        "rhino_read_modeling_skill_resource",
        "blender_review_render",
        "mcp__blender__execute_blender_code",
    ];
    NAMES
        .iter()
        .copied()
        .find(|&n| name == n)
        .unwrap_or("other")
}

fn playback_failure(text: &str) -> Option<&'static str> {
    [
        "RHINO_PLAYBACK_UNAVAILABLE",
        "RHINO_PLAYBACK_UNVERIFIED",
        "RHINO_PLAYBACK_ENCODE_FAILED",
    ]
    .into_iter()
    .find(|&code| text.contains(code))
}

// The official client wraps the checkpoint message in an Error and drops the
// router's code. Keep only fixed categories, never paths, sizes or script text.
fn rhino_failure(text: &str) -> Option<&'static str> {
    if let Some(code) = playback_failure(text) {
        return Some(code);
    }
    if text.contains("RHINO_OUTCOME_UNKNOWN:") && text.contains("启动") {
        return [
            ("未能读到新进程的服务端口", "RHINO_STARTUP_SLOT_MISSING"),
            ("新进程未返回有效的文档身份", "RHINO_STARTUP_PROBE_UNAVAILABLE"),
            ("新进程的连接未能连续两次保持一致", "RHINO_STARTUP_UNSTABLE"),
            ("新进程或文档的身份发生冲突", "RHINO_STARTUP_CONFLICT"),
            ("新文档已含有对象", "RHINO_STARTUP_OCCUPIED"),
            ("Python 初始化时无法连接 NuGet", "RHINO_STARTUP_NUGET"),
            ("Rhino 进程在建模服务连接前退出", "RHINO_STARTUP_EXITED"),
            ("Rhino 进程已在运行，但启动界面尚未就绪", "RHINO_STARTUP_WINDOW_PENDING"),
            ("Rhino 已创建窗口，但建模服务未监听", "RHINO_STARTUP_LISTENER_PENDING"),
            ("另一次 Rhino 启动尚未就绪", "RHINO_STARTUP_BUSY"),
            ("Rhino 启动超时或提前退出", "RHINO_STARTUP_TIMEOUT"),
            ("未能确认新实例和空白文档的身份", "RHINO_STARTUP_IDENTITY"),
        ]
        .into_iter()
        .find_map(|(marker, code)| text.contains(marker).then_some(code))
        .or(Some("RHINO_STARTUP_UNCONFIRMED"));
    }
    if text.contains("Rhino 草稿文件为 ") && text.contains(" MiB 上限") {
        return Some("RHINO_CHECKPOINT_TOO_LARGE");
    }
    [
        (
            "只允许检查 get_context、list_objects、get_selection",
            "RHINO_INSPECTION_ONLY",
        ),
        ("未收到有效的 Rhino 视口图片", "RHINO_VIEWPORT_UNVERIFIED"),
        ("Rhino 工具回执的文档身份不匹配", "RHINO_TARGET_MISMATCH"),
        ("Rhino 草稿文件为 0 字节", "RHINO_CHECKPOINT_EMPTY"),
        ("Rhino 保存文件大小无效", "RHINO_CHECKPOINT_SIZE_INVALID"),
        (
            "Rhino 草稿回执中的文件大小缺失或无效",
            "RHINO_CHECKPOINT_SIZE_INVALID",
        ),
        ("Rhino 草稿大小不一致", "RHINO_CHECKPOINT_SIZE_MISMATCH"),
        (
            "Rhino 保存文件 SHA256 不匹配",
            "RHINO_CHECKPOINT_HASH_MISMATCH",
        ),
        ("Rhino 保存", "RHINO_CHECKPOINT_UNCONFIRMED"),
        (
            "RHINO_NATIVE_OUTCOME_UNCONFIRMED:",
            "RHINO_NATIVE_OUTCOME_UNCONFIRMED",
        ),
        ("RHINO_OUTCOME_UNKNOWN:", "RHINO_OUTCOME_UNKNOWN"),
    ]
    .into_iter()
    .find_map(|(marker, code)| text.contains(marker).then_some(code))
}

fn classify(text: &str, tool: Option<&str>) -> &'static str {
    // Only export fixed categories. Filenames, temporary URLs and model
    // arguments are private even in a failed image review.
    let image_markers: &[(&str, &str)] = match tool {
        None => &[
            ("未能取得原图的完整核验结果", "IMAGE_ORIGINAL_VERIFICATION_INCOMPLETE"),
            ("未找到图片原文件", "IMAGE_ORIGINAL_MISSING"),
            ("无法读取图片原文件", "IMAGE_ORIGINAL_UNREADABLE"),
            ("图片路径或内容在核验期间发生变化", "IMAGE_ORIGINAL_CHANGED"),
            ("原图解码失败", "IMAGE_DECODE_FAILED"),
            ("原图超出本机解码核验上限", "IMAGE_DECODE_LIMIT"),
            ("本机核验器暂不支持该图片格式", "IMAGE_DECODER_UNSUPPORTED"),
        ],
        Some("read_image" | "view_image") => &[
            ("原图尚未下载到本机", "IMAGE_ORIGINAL_NOT_LOCAL"),
            ("未能核对该生成图的原始回执", "IMAGE_RECEIPT_UNVERIFIED"),
            ("多个生成结果匹配", "IMAGE_REFERENCE_AMBIGUOUS"),
            ("生成图片的名称重复", "IMAGE_REFERENCE_AMBIGUOUS"),
            ("未找到可读取的图片", "IMAGE_SOURCE_UNAVAILABLE"),
            ("本轮生成图片已移动或无法读取", "IMAGE_ORIGINAL_UNREADABLE"),
            ("本轮生成图片已更改或超出图片读取容量", "IMAGE_ORIGINAL_PIN_FAILED"),
            ("本轮视觉读取还可用", "IMAGE_REVIEW_BUDGET"),
            ("请提供 16 MiB 以内", "IMAGE_REVIEW_SIZE"),
            ("本次会话未启用图片检查", "IMAGE_REVIEW_DISABLED"),
            ("请提供当前对话工作区或已授权项目中的单张图片路径", "IMAGE_REVIEW_INPUT_INVALID"),
        ],
        Some("generate_image" | "generate_image_variants" | "edit_image" | "batch_image_operation") => &[
            ("指定的图片不在本轮可用的对话图片中", "IMAGE_REFERENCE_MISSING"),
            ("尚未选定唯一的历史图片", "IMAGE_REFERENCE_AMBIGUOUS"),
            ("与指定的图片 ID 冲突", "IMAGE_REFERENCE_CONFLICT"),
            ("独立方案生图至少需要两个", "IMAGE_VARIANTS_INVALID"),
            ("图片生成没有返回可用结果", "IMAGE_RESULT_MISSING"),
        ],
        _ => &[],
    };
    if let Some((_, code)) = image_markers.iter().find(|(marker, _)| text.contains(marker)) {
        return code;
    }
    // Startup can fail before the first tool call exists.
    if tool.is_none() && text.contains("RHINO_") {
        if let Some(code) = rhino_failure(text) {
            return code;
        }
    }
    // Match the app's own partial delivery report without retaining the
    // missing item names (they can contain opaque storage identifiers).
    if tool.is_none()
        && ((text.contains("未交付：") && text.contains("已完成结果保留"))
            || (text.contains("**附件核对** 已确认 ") && text.contains("请以实际文件卡为准。")))
    {
        return "FILE_DELIVERY_PARTIAL";
    }
    for (marker, code) in [
        ("模型容量查询暂时不可用", "MODEL_CONTEXT_NETWORK"),
        ("AGENT_INPUT_LIMIT", "AGENT_INPUT_LIMIT"),
        ("本次输入超过模型可用的上下文长度", "AGENT_INPUT_LIMIT"),
        ("AGENT_OUTPUT_LIMIT", "AGENT_OUTPUT_LIMIT"),
        ("模型用完输出额度", "AGENT_OUTPUT_LIMIT"),
        ("模型达到了单轮输出长度上限", "AGENT_OUTPUT_LIMIT"),
        ("项目未提供这个 Skill", "PROJECT_SKILL_MISSING"),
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
        ("AMBIGUOUS_WINDOW", "AMBIGUOUS_WINDOW"),
        ("FOREGROUND_REQUIRED", "FOREGROUND_REQUIRED"),
        ("FOREGROUND_DENIED", "FOREGROUND_DENIED"),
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
        ("没有有效的视频轨道", "VIDEO_TRACK_INVALID"),
        ("没找到渲染出的 MP4", "VIDEO_OUTPUT_MISSING"),
        ("先运行并确认本轮渲染命令成功", "VIDEO_RENDER_NOT_CONFIRMED"),
        ("没有收到可播放的本地视频回执", "VIDEO_RECEIPT_MISSING"),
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
        Some("local_video") => "LOCAL_VIDEO_FAILED",
        Some("generate_video") => "VIDEO_GENERATION_FAILED",
        Some("present") => "FILE_DELIVERY_FAILED",
        Some("run_command" | "job_output" | "local_project.run") => "COMMAND_FAILED",
        Some(_) => "TOOL_FAILED",
        None => "CHAT_FAILED",
    }
}

// Use only fixed categories and typed flags. Even a verified geometry snapshot
// says nothing about changes to layers, materials or other side effects.
fn rhino_receipt(out: &mut Value, tool: &str, data: &Value) -> Option<&'static str> {
    let proof = &data["geometryVerification"];
    for key in ["scriptExecuted", "documentChanged"] {
        if let Some(flag) = data[key].as_bool() {
            out[key] = json!(flag);
        }
    }
    for key in ["writeFailed", "documentWriteWasDispatched", "documentChanged"] {
        if let Some(flag) = proof[key].as_bool() {
            out[key] = json!(flag);
        }
    }
    match data["kind"].as_str() {
        Some("dsh_rhino_guard") => return Some("RHINO_GUARD_REJECTED"),
        Some("rhino_native_script_preflight") => return Some("RHINO_SCRIPT_PREFLIGHT_REJECTED"),
        _ => {}
    }
    if !matches!(tool, "rhino_native_run_python" | "rhino_native_run_csharp" | "rhino_native_run_command")
        || !data.is_object()
    {
        return None;
    }
    if data["partialWriteEvidence"].is_object() {
        out["hasPartialWriteEvidence"] = json!(true);
    }
    if proof["version"] == 1 && proof["structuralOnly"] == true
        && proof["writeFailed"] == true && proof["documentWriteWasDispatched"] == true
        && data["partialWriteEvidence"].is_null() && data["resultOmitted"] != true
        && data["officialTargetMismatch"] != true && data["cancelled"] != true
    {
        if proof["status"] == "no_geometry_change" && proof["documentChanged"] == false {
            return Some("RHINO_SCRIPT_GEOMETRY_UNCHANGED");
        }
        if proof["documentChanged"] == true {
            return Some("RHINO_SCRIPT_GEOMETRY_CHANGED");
        }
    }
    Some("RHINO_SCRIPT_GEOMETRY_UNVERIFIED")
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
    let diagnostic = match tool {
        name if name.starts_with("rhino_") => {
            if data["kind"] == "rhino_native_argument_validation" && data["dispatched"] == false {
                Some(
                    if detail.contains(".layer · ") || detail.contains("Rhino 参数错误 layer · ")
                    {
                        "RHINO_LAYER_INVALID"
                    } else {
                        "RHINO_ARGUMENT_INVALID"
                    },
                )
            } else {
                rhino_failure(detail)
                    .or_else(|| data["code"].as_str().and_then(rhino_failure))
                    .or_else(|| {
                        (data["outcomeUnknown"] == true)
                            .then_some("RHINO_NATIVE_OUTCOME_UNCONFIRMED")
                    })
            }
        }
        "todo_write" | "finish_task" => match data["kind"].as_str() {
            Some("awaiting_file_delivery") => Some("FILE_DELIVERY_PENDING"),
            Some("runtime_verification") => Some("DELIVERY_VERIFICATION_FAILED"),
            Some("awaiting_rhino_model_repair") => Some("RHINO_REPAIR_PENDING"),
            _ => None,
        },
        "local_video" => {
            playback_failure(detail).or_else(|| data["code"].as_str().and_then(playback_failure))
        }
        "generate_video" if data["kind"] == "local_video_fallback" => Some("LOCAL_VIDEO_FALLBACK"),
        _ => None,
    };
    let kind = if let Some(code) = diagnostic {
        code
    } else if data["timedOut"] == true {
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
    let kind = if tool.starts_with("rhino_") {
        let fallback = rhino_receipt(out, tool, &data);
        if kind == "TOOL_FAILED" { fallback.unwrap_or(kind) } else { kind }
    } else {
        kind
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

pub(super) fn collect(conn: &Connection, since_ms: i64, account: &str) -> Result<Vec<Value>, String> {
    read(conn, since_ms, account).map_err(|_| "无法读取本机聊天错误记录".to_owned())
}

fn read(conn: &Connection, since_ms: i64, account: &str) -> rusqlite::Result<Vec<Value>> {
    // Older libraries have no metadata column. Only read bounded, numeric
    // usage fields on failed turns already selected by the account filter.
    let mut usage = conn.prepare(
        "SELECT json_extract(metadata_json,'$.usage.inputTokens'),
                json_extract(metadata_json,'$.usage.outputTokens'),
                coalesce(json_extract(metadata_json,'$.usage.raw.completion_tokens_details.reasoning_tokens'),
                         json_extract(metadata_json,'$.usage.raw.output_tokens_details.reasoning_tokens'))
         FROM chat_messages WHERE rowid=?1 AND
           CASE WHEN length(CAST(metadata_json AS BLOB)) <= 524288 THEN json_valid(metadata_json) END"
    ).ok();
    let mut stmt = conn.prepare(EVENTS)?;
    let mut rows = stmt.query(rusqlite::params![since_ms, account])?;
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
            if let Ok(duration_ms) = row.get::<_, i64>(5) {
                out["durationMs"] = json!(duration_ms);
            }
            tool_event(
                &mut out,
                safe_tool(row.get_ref(3)?.as_str().unwrap_or_default()),
                raw,
            );
        } else {
            out["code"] = json!(classify(&String::from_utf8_lossy(raw), None));
            if let Some(stmt) = &mut usage {
                let _ = stmt.query_row([key], |numbers| {
                    for (index, name) in ["inputTokens", "outputTokens", "reasoningTokens"].iter().enumerate() {
                        if let Ok(value) = numbers.get::<_, u32>(index) {
                            out[*name] = json!(value);
                        }
                    }
                    Ok(())
                });
            }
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
        db.execute_batch("CREATE TABLE chat_conversations(id TEXT PRIMARY KEY, account_key TEXT);
            INSERT INTO chat_conversations VALUES ('room','account-a');
            CREATE TABLE chat_messages(id TEXT PRIMARY KEY, role TEXT,status TEXT,created_at INTEGER,content TEXT,conversation_id TEXT);
            CREATE TABLE chat_tool_calls(message_id TEXT,tool_name TEXT,status TEXT,created_at INTEGER,completed_at INTEGER,result_json TEXT);
            INSERT INTO chat_messages VALUES ('private-id','assistant','error',100,'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询暂时不可用 private','room'),
                ('user','user','error',120,'private','room'),('old','assistant','error',99,'private','room'),
                ('ok','assistant','completed',101,'private','room');").unwrap();
        db
    }

    #[test]
    fn exports_only_numeric_usage_and_identifies_budget_failures() {
        let db = database();
        db.execute_batch(r#"ALTER TABLE chat_messages ADD COLUMN metadata_json TEXT;
            UPDATE chat_messages SET content='模型达到了单轮输出长度上限，回复不完整',
                metadata_json='{"usage":{"inputTokens":10900,"outputTokens":8192,"raw":{"completion_tokens_details":{"reasoning_tokens":8192},"requestId":"sensitive"}}}';"#).unwrap();
        let events = read(&db, 100, "account-a").unwrap();
        assert_eq!(events[0]["code"], "AGENT_OUTPUT_LIMIT");
        assert_eq!(events[0]["inputTokens"], 10900);
        assert_eq!(events[0]["outputTokens"], 8192);
        assert_eq!(events[0]["reasoningTokens"], 8192);
        assert!(!json!(events).to_string().contains("sensitive"));
        assert_eq!(classify("本次输入超过模型可用的上下文长度", None), "AGENT_INPUT_LIMIT");
    }

    #[test]
    fn filters_conversations_before_limiting_chat_and_tool_errors() {
        let db = database();
        db.execute_batch("INSERT INTO chat_conversations VALUES ('other','account-b'),('old-room',NULL);
            INSERT INTO chat_messages VALUES ('other-msg','assistant','error',120,'secret','other'),
                ('unassigned','assistant','error',121,'secret','old-room');
            INSERT INTO chat_tool_calls VALUES ('ok','present','error',110,NULL,NULL),
                ('unassigned','present','error',122,NULL,NULL);
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<205)
            INSERT INTO chat_tool_calls SELECT 'other-msg','present','error',200+n,NULL,NULL FROM seq;").unwrap();
        let events = collect(&db, 100, "account-a").unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["source"], "tool");
        assert_eq!(events[1]["code"], "MODEL_CONTEXT_NETWORK");
        assert_eq!(collect(&db, 100, "account-b").unwrap().len(), 200);
        assert!(collect(&db, 100, "account-c").unwrap().is_empty());
    }

    #[test]
    fn filters_sensitive_content_and_groups_only_within_this_export() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_tool_calls VALUES
          ('private-id','run_command','error',99,103,'{"error":"SetNamedSecurityInfoW failed (Win32 5): private","dispatched":false,"exitCode":"private"}'),
          ('private-id','private-plugin','error',102,NULL,'{"bytes":"private","path":"private"}'),
          ('user','present','error',105,NULL,'{}'),('ok','run_command','cancelled',110,NULL,'{}');
          PRAGMA query_only=ON;"#).unwrap();
        let events = collect(&db, 100, "account-a").unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(
            events[0],
            json!({"time":"1970-01-01T00:00:00.103Z","turn":1,"source":"tool",
            "tool":"run_command","code":"SANDBOX_ACL_FAILED","win32":5,"dispatched":false,"durationMs":4})
        );
        assert_eq!(events[1]["tool"], "other");
        assert_eq!(events[2]["code"], "MODEL_CONTEXT_NETWORK");
        assert_eq!(events[2]["turn"], 1);
        assert!(!json!(events).to_string().contains("private"));
    }

    #[test]
    fn reports_incomplete_image_verification_without_exporting_message_or_asset_details() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_messages VALUES
            ('private-image','assistant','error',102,
            '已通过原图核验 1 张，另有 1 张未通过核验。未能取得原图的完整核验结果。请核对原图，本次未自动重新生成。C:/private https://private.example/?token=private','room');"#).unwrap();
        assert_eq!(
            collect(&db, 101, "account-a").unwrap(),
            vec![json!({"source":"chat","time":"1970-01-01T00:00:00.102Z","turn":1,
                "code":"IMAGE_ORIGINAL_VERIFICATION_INCOMPLETE"})]
        );
    }

    #[test]
    fn image_diagnostics_distinguish_lookup_review_and_transfer_without_private_values() {
        for (name, detail, expected) in [
            ("read_image", "原图尚未下载到本机", "IMAGE_ORIGINAL_NOT_LOCAL"),
            ("view_image", "未找到可读取的图片", "IMAGE_SOURCE_UNAVAILABLE"),
            ("read_image", "本轮视觉读取还可用", "IMAGE_REVIEW_BUDGET"),
            ("generate_image_variants", "指定的图片不在本轮可用的对话图片中", "IMAGE_REFERENCE_MISSING"),
            ("generate_image_variants", "独立方案生图至少需要两个", "IMAGE_VARIANTS_INVALID"),
        ] {
            let mut event = json!({});
            let receipt = json!({"error":format!("{detail} https://private.example/file?secret"),"attachmentId":"private-id"});
            tool_event(&mut event, name, receipt.to_string().as_bytes());
            assert_eq!(event, json!({"tool":name,"code":expected}));
        }
    }

    #[test]
    fn reports_known_image_tools_and_only_valid_call_durations() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_tool_calls VALUES
          ('ok','edit_image','error',150,1250,'{"error":"超时 private"}'),
          ('ok','generate_image_variants','error',140,NULL,'{}'),
          ('ok','batch_image_operation','error',140,130,'{}');"#).unwrap();
        let events = collect(&db, 101, "account-a").unwrap();
        assert_eq!(events[0]["tool"], "edit_image");
        assert_eq!(events[0]["code"], "TIMEOUT");
        assert_eq!(events[0]["durationMs"], 1100);
        assert_eq!(events[1]["tool"], "generate_image_variants");
        assert_eq!(events[2]["tool"], "batch_image_operation");
        assert!(events[1..].iter().all(|event| event.get("durationMs").is_none()));
        assert!(!json!(events).to_string().contains("private"));
    }

    #[test]
    fn classifies_rhino_failures_without_exporting_details() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_messages VALUES
            ('spawn','assistant','error',103,'请求未完成：RHINO_OUTCOME_UNKNOWN: Rhino 启动超时或提前退出，private','room');
            INSERT INTO chat_tool_calls VALUES
            ('ok','rhino_native_run_python','error',104,NULL,'{"kind":"rhino_native_argument_validation","stage":"input_validation","dispatched":false,"error":"Rhino 参数错误 parts.0.layer · 名称仅支持文字、数字、空格、圆括号和简单分隔符\nRhino 参数错误 parts.2.layer · private","inputSchema":{"private":true}}'),
            ('ok','rhino_native_run_python','error',105,NULL,'{"error":"Error: RHINO_NATIVE_OUTCOME_UNCONFIRMED: Rhino 保存文件大小无效"}'),
            ('ok','rhino_native_run_python','error',106,NULL,'{"error":"Error: RHINO_NATIVE_OUTCOME_UNCONFIRMED: private","outcomeUnknown":true}'),
            ('ok','write','error',107,NULL,'{"error":"RHINO_NATIVE_OUTCOME_UNCONFIRMED: private"}');"#).unwrap();
        let events = collect(&db, 103, "account-a").unwrap();
        assert_eq!(events.len(), 5);
        assert_eq!(events[0]["code"], "TOOL_FAILED");
        assert_eq!(events[1]["code"], "RHINO_NATIVE_OUTCOME_UNCONFIRMED");
        assert_eq!(events[2]["code"], "RHINO_CHECKPOINT_SIZE_INVALID");
        assert_eq!(events[3]["code"], "RHINO_LAYER_INVALID");
        assert_eq!(events[3]["dispatched"], false);
        assert_eq!(events[4]["code"], "RHINO_STARTUP_TIMEOUT");
        assert!(!json!(events).to_string().contains("private"));
    }

    #[test]
    fn exports_rhino_rejection_and_snapshot_flags_without_payloads() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_tool_calls VALUES
            ('ok','rhino_assess_reference_view','error',101,NULL,'{"kind":"dsh_rhino_guard","error":"private","reviewGuardRevision":"private","dispatched":false}'),
            ('ok','rhino_native_run_csharp','error',102,NULL,'{"kind":"rhino_native_script_preflight","scriptExecuted":false,"dispatched":false,"documentChanged":false,"error":"private","issues":[{"api":"private","instruction":"private"}]}'),
            ('ok','rhino_native_run_python','error',103,NULL,'{"error":"private","script":"private","geometryVerification":{"version":1,"structuralOnly":true,"status":"no_geometry_change","writeFailed":true,"documentWriteWasDispatched":true,"documentChanged":false,"documentId":987654,"unchangedDraftTarget":{"path":"D:/private","account":"private"}}}'),
            ('ok','rhino_native_run_python','error',104,NULL,'{"error":"private","geometryVerification":{"status":"inspection_failed","error":"private","documentChanged":"private","writeFailed":true}}'),
            ('ok','rhino_native_run_python','error',105,NULL,'{"error":"private","scriptExecuted":"private","documentChanged":"private"}');"#).unwrap();
        let events = collect(&db, 101, "account-a").unwrap();
        assert_eq!(events.len(), 5);
        assert_eq!(events[0]["code"], "RHINO_SCRIPT_GEOMETRY_UNVERIFIED");
        assert!(events[0].get("documentChanged").is_none());
        assert_eq!(events[1]["code"], "RHINO_SCRIPT_GEOMETRY_UNVERIFIED");
        assert_eq!(events[1]["writeFailed"], true);
        assert_eq!(events[2]["code"], "RHINO_SCRIPT_GEOMETRY_UNCHANGED");
        assert_eq!(events[2]["documentWriteWasDispatched"], true);
        assert_eq!(events[2]["documentChanged"], false);
        assert_eq!(events[3]["code"], "RHINO_SCRIPT_PREFLIGHT_REJECTED");
        assert_eq!(events[3]["scriptExecuted"], false);
        assert_eq!(events[4]["code"], "RHINO_GUARD_REJECTED");
        assert_eq!(events[4]["dispatched"], false);
        let report = json!(events).to_string();
        assert!(!report.contains("private") && !report.contains("987654"));
    }

    #[test]
    fn rhino_receipt_fallback_respects_specific_errors_and_partial_writes() {
        let mut data = json!({"kind":"dsh_rhino_guard", "error":"Rhino 草稿文件为 0 字节"});
        let event = |tool, data: &Value| {
            let mut out = json!({});
            tool_event(&mut out, tool, data.to_string().as_bytes());
            out
        };
        let python = "rhino_native_run_python";
        assert_eq!(event(python, &data)["code"], "RHINO_CHECKPOINT_EMPTY");
        assert_eq!(event("write", &data)["code"], "TOOL_FAILED");
        data = json!({"error":"private", "geometryVerification":{
            "version":1,"structuralOnly":true,"status":"no_geometry_change",
            "writeFailed":true,"documentWriteWasDispatched":true,"documentChanged":false
        }});
        data["partialWriteEvidence"] = json!({"id":"private"});
        let partial = event(python, &data);
        assert_eq!(partial["code"], "RHINO_SCRIPT_GEOMETRY_UNVERIFIED");
        assert_eq!(partial["hasPartialWriteEvidence"], true);
        assert!(!partial.to_string().contains("private"));
        data["outcomeUnknown"] = json!(true);
        assert_eq!(event(python, &data)["code"], "RHINO_NATIVE_OUTCOME_UNCONFIRMED");
    }

    #[test]
    fn exports_only_anonymous_rhino_launch_stage_for_known_timeout_diagnostics() {
        let db = database();
        for (index, (detail, code)) in [
            ("Rhino 进程在建模服务连接前退出", "RHINO_STARTUP_EXITED"),
            ("Rhino 进程已在运行，但启动界面尚未就绪", "RHINO_STARTUP_WINDOW_PENDING"),
            ("Rhino 已创建窗口，但建模服务未监听", "RHINO_STARTUP_LISTENER_PENDING"),
            ("另一次 Rhino 启动尚未就绪", "RHINO_STARTUP_BUSY"),
        ].into_iter().enumerate() {
            let text = format!("请求未完成：RHINO_OUTCOME_UNKNOWN: {detail}。本轮未派发建模，当前对话不会重复启动。private/path");
            db.execute(
                "INSERT INTO chat_messages VALUES (?1,'assistant','error',?2,?3,'room')",
                rusqlite::params![format!("private-{index}"), 500 + index as i64, text],
            ).unwrap();
            let events = read(&db, 500 + index as i64, "account-a").unwrap();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["code"], code);
            assert!(!events[0].to_string().contains("private"));
        }
    }

    #[test]
    fn classifies_partial_delivery_alongside_the_answer() {
        assert_eq!(classify("复核完成。\n\n**附件核对** 已确认 2 个文件，请以实际文件卡为准。未确认交付：「old.zip」。", None), "FILE_DELIVERY_PARTIAL");
    }

    #[test]
    fn separates_startup_phases_without_exposing_probe_details() {
        for (detail, code) in [
            ("未能读到新进程的服务端口", "RHINO_STARTUP_SLOT_MISSING"),
            ("新进程未返回有效的文档身份", "RHINO_STARTUP_PROBE_UNAVAILABLE"),
            ("新进程的连接未能连续两次保持一致", "RHINO_STARTUP_UNSTABLE"),
            ("新进程或文档的身份发生冲突", "RHINO_STARTUP_CONFLICT"),
            ("新文档已含有对象", "RHINO_STARTUP_OCCUPIED"),
            ("", "RHINO_STARTUP_IDENTITY"),
        ] {
            let failure = format!("RHINO_OUTCOME_UNKNOWN: Rhino 已返回启动回执，但未能确认新实例和空白文档的身份。{detail} private/path");
            assert_eq!(classify(&failure, None), code);
        }
        assert_eq!(classify("RHINO_OUTCOME_UNKNOWN: Rhino 已启动，但 Python 初始化时无法连接 NuGet", None), "RHINO_STARTUP_NUGET");
        assert_eq!(classify("RHINO_OUTCOME_UNKNOWN: 未能确认 Rhino 独立草稿是否已启动。", None), "RHINO_STARTUP_UNCONFIRMED");
    }

    #[test]
    fn distinguishes_partial_delivery_from_viewport_and_playback_failures() {
        let db = database();
        db.execute_batch(r#"INSERT INTO chat_messages VALUES
          ('clip','assistant','error',110,'**部分生成完成** 已保留 1 个可下载文件。未交付：private.mp4。已完成结果保留；没有自动重新发起付费任务。','room');
          INSERT INTO chat_tool_calls VALUES
          ('clip','todo_write','error',111,NULL,'{"kind":"awaiting_file_delivery","inputs":["private.mp4"],"dispatched":false}'),
          ('clip','rhino_native_get_viewport_image','error',112,NULL,'{"error":"RHINO_OUTCOME_UNKNOWN: 原操作或保存结果尚未确认。private"}'),
          ('clip','rhino_native_get_viewport_image','error',113,NULL,'{"error":"本次请求未发送。private。只允许检查 get_context、list_objects、get_selection。","dispatched":false}'),
          ('clip','rhino_native_playback','error',114,NULL,'{"code":"RHINO_PLAYBACK_UNAVAILABLE","error":"private"}'),
          ('clip','rhino_native_playback','error',115,NULL,'{"error":"Error: RHINO_PLAYBACK_UNVERIFIED: private"}'),
          ('clip','local_video','error',116,NULL,'{"code":"RHINO_PLAYBACK_ENCODE_FAILED","error":"private"}'),
          ('clip','rhino_native_private','error',117,NULL,'{"error":"RHINO_PLAYBACK_UNVERIFIED: private"}');"#).unwrap();
        let events = collect(&db, 110, "account-a").unwrap();
        assert_eq!(events.len(), 8);
        for (event, (tool, code)) in events.iter().zip([
            ("other", "TOOL_FAILED"),
            ("local_video", "RHINO_PLAYBACK_ENCODE_FAILED"),
            ("rhino_native_playback", "RHINO_PLAYBACK_UNVERIFIED"),
            ("rhino_native_playback", "RHINO_PLAYBACK_UNAVAILABLE"),
            ("rhino_native_get_viewport_image", "RHINO_INSPECTION_ONLY"),
            ("rhino_native_get_viewport_image", "RHINO_OUTCOME_UNKNOWN"),
            ("todo_write", "FILE_DELIVERY_PENDING"),
        ]) {
            assert_eq!(event["tool"], tool);
            assert_eq!(event["code"], code);
        }
        assert_eq!(events[7]["code"], "FILE_DELIVERY_PARTIAL");
        assert!(!json!(events).to_string().contains("private"));
    }

    #[test]
    fn exports_only_known_media_and_inspection_tool_names() {
        for tool in [
            "rhino_native_get_context",
            "rhino_native_list_objects",
            "rhino_native_get_selection",
            "load_workspace_dependencies",
            "desktop_control",
            "search_tools",
            "generate_video",
            "local_video",
        ] {
            assert_eq!(safe_tool(tool), tool);
        }
        for (tool, data, code) in [
            (
                "desktop_control",
                json!({"error":"FOREGROUND_REQUIRED：private"}),
                "FOREGROUND_REQUIRED",
            ),
            (
                "local_video",
                json!({"error":"先运行并确认本轮渲染命令成功，再提交实际 MP4 文件的相对路径。"}),
                "VIDEO_RENDER_NOT_CONFIRMED",
            ),
            (
                "generate_video",
                json!({"kind":"local_video_fallback"}),
                "LOCAL_VIDEO_FALLBACK",
            ),
            (
                "local_video",
                json!({"error":"这个 MP4 没有有效的视频轨道，请检查渲染和编码是否完成。"}),
                "VIDEO_TRACK_INVALID",
            ),
            (
                "finish_task",
                json!({"kind":"runtime_verification"}),
                "DELIVERY_VERIFICATION_FAILED",
            ),
        ] {
            let mut event = json!({});
            tool_event(&mut event, tool, data.to_string().as_bytes());
            assert_eq!(event, json!({"tool": tool, "code": code}));
        }
    }

    #[test]
    fn distinguishes_rhino_checkpoint_failures() {
        for (reason, expected) in [
            (
                "Rhino 草稿文件为 0 字节，请检查磁盘剩余空间。",
                "RHINO_CHECKPOINT_EMPTY",
            ),
            (
                "Rhino 草稿文件为 134217729 字节，超过 128 MiB 上限。",
                "RHINO_CHECKPOINT_TOO_LARGE",
            ),
            (
                "Rhino 草稿回执中的文件大小缺失或无效，磁盘文件为 3 字节。",
                "RHINO_CHECKPOINT_SIZE_INVALID",
            ),
            (
                "Rhino 草稿大小不一致，回执为 4 字节，磁盘文件为 3 字节。",
                "RHINO_CHECKPOINT_SIZE_MISMATCH",
            ),
            (
                "Rhino 保存文件 SHA256 不匹配",
                "RHINO_CHECKPOINT_HASH_MISMATCH",
            ),
            (
                "Rhino 保存路径不是本会话工作件",
                "RHINO_CHECKPOINT_UNCONFIRMED",
            ),
        ] {
            let raw = json!({
                "error": format!("Error: RHINO_NATIVE_OUTCOME_UNCONFIRMED: {reason}"),
                "outcomeUnknown": true, "code": "NATIVE_EXECUTION_OUTCOME_UNKNOWN",
                "path": "D:/private/file.3dm"
            });
            let mut event = json!({});
            tool_event(
                &mut event,
                "rhino_native_run_python",
                raw.to_string().as_bytes(),
            );
            assert_eq!(
                event,
                json!({"tool":"rhino_native_run_python","code": expected})
            );
        }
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
        let events = collect(&db, 101, "account-a").unwrap();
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
        let events = collect(&db, 101, "account-a").unwrap();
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
        let events = collect(&db, 0, "account-a").unwrap();
        assert_eq!(events.len(), 200);
        assert_eq!(events[0]["time"], "1970-01-01T00:00:00.250Z");
    }
}
