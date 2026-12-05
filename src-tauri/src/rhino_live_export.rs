use serde_json::Value;

#[tauri::command]
pub async fn rhino_export_live_document(
    app: tauri::AppHandle, conversation_id: String, instance_id: String, document_id: u32,
) -> Result<Value, String> {
    #[cfg(not(windows))]
    {
        let _ = (app, conversation_id, instance_id, document_id);
        Err("Rhino 活文档交付需要 Windows。".into())
    }
    #[cfg(windows)]
    {
        use crate::commands::chat_files::preview::paths;
        use serde_json::json;
        if document_id == 0 || conversation_id.is_empty() || conversation_id.len() > 128
            || !conversation_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
            return Err("Rhino 文档或会话标识无效。".into());
        }
        let destination = crate::result_storage::chat_root(&app)?.join(conversation_id).join("rhino").join("live");
        let staging = tempfile::Builder::new().prefix("drawer-live-").rand_bytes(16).tempdir()
            .map_err(|e| format!("无法创建 Rhino 暂存目录：{e}"))?;
        let _pin = paths::lock_directories(staging.path(), false)?;
        let slot = staging.path().file_name().and_then(|s| s.to_str()).ok_or("无效的 Rhino 暂存目录")?;
        let reply = crate::rhino_beta::rhino_beta_request(instance_id, "/mcp".into(), json!({
            "jsonrpc":"2.0","id":slot,"method":"drawer/exportLiveDocument",
            "params":{"documentId":document_id,"slot":slot}
        })).await?;
        if let Some(error) = reply.get("error") {
            return Err(format!("无法交付绑定文档的副本：{}", error["message"].as_str().unwrap_or("请更新 Rhino 插件并重启 Rhino。")));
        }
        let result = &reply["result"];
        if reply["id"] != slot || result["documentId"].as_u64() != Some(document_id.into())
            || result["source"] != "rhino" || !result["readback"]["objectCount"].as_u64().is_some_and(|n| n > 0)
            || result["files"].as_array().map(Vec::len) != Some(1) {
            return Err("Rhino 返回了不匹配的文档或文件。".into());
        }
        super::export_storage::publish_files(result.clone(), staging.path(), &destination, false)
    }
}
