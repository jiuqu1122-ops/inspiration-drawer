//! User-initiated, local diagnostic report. No conversation export or raw log copying.
mod chat;
mod renderer;

use chrono::{DateTime, Duration, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use std::{io::Write, path::Path};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
pub struct ExportReceipt {
    count: usize,
    partial: bool,
}

fn chat_events(path: &Path, since: i64, account: Option<&str>) -> Result<Vec<Value>, String> {
    let Some(account) = account.filter(|key| !key.is_empty()) else {
        return Ok(Vec::new());
    };
    if !path.try_exists().map_err(|_| "database")? {
        return Ok(Vec::new());
    }
    // Do not initialize the database, migrate the schema, or inspect another profile.
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "database")?;
    conn.busy_timeout(std::time::Duration::from_millis(800))
        .map_err(|_| "database")?;
    chat::collect(&conn, since, account)
}

fn report(
    db: &Path,
    account: Option<&str>,
    logs: Option<&Path>,
    product: &str,
    version: &str,
    now: DateTime<Utc>,
) -> (Value, ExportReceipt) {
    let start = now - Duration::days(7);
    let mut unavailable = Vec::new();
    let mut events = chat_events(db, start.timestamp_millis(), account).unwrap_or_else(|_| {
        unavailable.push("chat");
        Vec::new()
    });
    match logs.and_then(|dir| renderer::collect(dir, start.timestamp_millis()).ok()) {
        Some(items) => events.extend(items),
        None => unavailable.push("renderer"),
    }
    events.sort_by_cached_key(|event| {
        std::cmp::Reverse(
            event["time"]
                .as_str()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok()),
        )
    });
    let receipt = ExportReceipt {
        count: events.len(),
        partial: !unavailable.is_empty(),
    };
    let body = json!({
        "format": "inspiration-error-log-v1",
        "app": product, "version": version,
        "platform": std::env::consts::OS, "architecture": std::env::consts::ARCH,
        "exportedAt": now, "since": start,
        "localUtcOffset": chrono::Local::now().offset().to_string(),
        "unavailable": unavailable, "count": receipt.count, "events": events
    });
    (body, receipt)
}

fn save(path: &Path, body: &Value) -> std::io::Result<()> {
    if !path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("json"))
    {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(&mut tmp, body)?;
    tmp.write_all(b"\n")?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

#[tauri::command]
pub async fn export_error_log(
    app_handle: AppHandle,
    window: WebviewWindow,
) -> Result<Option<ExportReceipt>, String> {
    if window.label() != "main" {
        return Err("仅主窗口可导出错误日志。".into());
    }
    let account = crate::commands::license::cached_cloud_account_key();
    tauri::async_runtime::spawn_blocking(move || {
        let name = format!(
            "灵感错误日志-{}.json",
            chrono::Local::now().format("%Y%m%d-%H%M%S")
        );
        // The caller never supplies a filesystem path or report content.
        let Some(destination) = app_handle
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(name)
            .add_filter("错误日志", &["json"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let mut path = destination.into_path().map_err(|_| "保存位置无效。")?;
        if path.extension().is_none() {
            path.set_extension("json");
            // An appended suffix may not have been covered by the overwrite prompt.
            if path.exists() {
                return Err("文件已存在，请更换文件名。".into());
            }
        }
        let db = crate::db::connection::database_path(&app_handle);
        let logs = app_handle
            .path()
            .app_local_data_dir()
            .ok()
            .map(|dir| dir.join("logs"));
        let info = app_handle.package_info();
        let (body, receipt) = report(
            &db,
            account.as_deref(),
            logs.as_deref(),
            &info.name,
            &info.version.to_string(),
            Utc::now(),
        );
        if crate::commands::license::cached_cloud_account_key() != account {
            return Err("账号已切换，请重新导出错误日志。".into());
        }
        save(&path, &body).map_err(|_| "无法保存错误日志，请选择可写位置和 .json 文件名。")?;
        Ok(Some(receipt))
    })
    .await
    .map_err(|_| "错误日志导出中断。")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn saved_report_joins_only_diagnostics_and_keeps_local_data_private() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.db");
        let file = dir.path().join("诊断报告 [1].json");
        let now = Utc::now();
        let stamp = now.timestamp_millis();
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch("CREATE TABLE chat_conversations (id TEXT PRIMARY KEY, account_key TEXT);
            INSERT INTO chat_conversations VALUES ('private-chat','private-owner');
            CREATE TABLE chat_messages (id TEXT, role TEXT, status TEXT, created_at INTEGER, content TEXT, conversation_id TEXT);
            CREATE TABLE chat_tool_calls(message_id TEXT,tool_name TEXT,status TEXT,created_at INTEGER,completed_at INTEGER,result_json TEXT);
            CREATE TABLE chat_attachments(message_id TEXT, path TEXT);
            INSERT INTO chat_attachments VALUES('private-msg','D:/private/upload.html');").unwrap();
        conn.execute(
            "INSERT INTO chat_messages VALUES ('private-msg','assistant','error',?1,
            'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询暂时不可用 private-key','private-chat')",
            [stamp - 1],
        )
        .unwrap();
        conn.execute("INSERT INTO chat_tool_calls VALUES ('private-msg','run_command','error',?1,NULL,?2)",
            rusqlite::params![stamp - 2, r#"{"exitCode":1,"stderr":{"text":"Copy-Item: Cannot find path D:/private/file.html"}}"#]).unwrap();
        drop(conn);
        let before = fs::read(&db).unwrap();
        let log = dir.path().join("renderer-diagnostics.jsonl");
        fs::write(&log, json!({"time":now,"event":"frontend_error",
            "details":{"errorName":"TypeError","line":17,"raw":"private-secret"},"windowLabel":"private-window"}).to_string()).unwrap();
        for account in [None, Some(""), Some("other-owner")] {
            let (body, receipt) = report(&db, account, Some(dir.path()), "Harness", "test", now);
            assert_eq!(receipt.count, 1);
            assert_eq!(body["events"][0]["code"], "frontend_error");
        }
        let (body, receipt) = report(&db, Some("private-owner"), Some(dir.path()), "Harness", "test", now);
        assert_eq!(receipt.count, 3);
        assert!(!receipt.partial);
        save(&file, &body).unwrap();
        let bytes = fs::read_to_string(file).unwrap();
        assert!(!bytes.contains("private"));
        assert!(!bytes.contains("D:/"));
        let report: Value = serde_json::from_str(&bytes).unwrap();
        assert_eq!(report["events"][0]["code"], "frontend_error");
        assert_eq!(report["events"][1]["code"], "MODEL_CONTEXT_NETWORK");
        assert_eq!(report["events"][2]["code"], "PATH_NOT_FOUND");
        assert_eq!(report["events"][2]["turn"], report["events"][1]["turn"]);
        assert_eq!(fs::read(db).unwrap(), before);
    }

    #[test]
    fn empty_export_does_not_create_or_modify_database() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.db");
        let path = dir.path().join("错误日志 [1].json");
        let (body, receipt) = report(&db, Some("owner"), Some(dir.path()), "Harness", "test", Utc::now());
        assert_eq!(receipt.count, 0);
        assert!(!receipt.partial);
        save(&path, &body).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(path).unwrap()).unwrap(),
            body
        );
        assert!(!db.exists());
        assert!(save(&db, &body).is_err());
        assert!(!db.exists());
    }

    #[test]
    fn unreadable_sources_are_flagged_without_exporting_their_contents_or_errors() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("private.db");
        fs::write(&db, b"private secret").unwrap();
        let (body, receipt) = report(&db, Some("owner"), None, "Harness", "test", Utc::now());
        assert!(receipt.partial);
        assert_eq!(body["unavailable"], json!(["chat", "renderer"]));
        assert!(!body.to_string().contains("private"));
        assert_eq!(fs::read(db).unwrap(), b"private secret");
    }
}
