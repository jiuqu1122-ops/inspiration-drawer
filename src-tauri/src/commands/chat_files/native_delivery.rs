//! Native delivery ownership is both account scoped and backed by an actual
//! completed tool receipt. A registered result directory alone grants no access.
use super::preview::{is_office_name, paths};
use rusqlite::Connection;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub(super) fn scope(account: &str, conversation: &str) -> Result<String, String> {
    if account.len() != 64 || !account.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err("无法确认文件所属的钱包账户".into());
    }
    let conversation = hex::encode(Sha256::digest(conversation.as_bytes()));
    let bytes = serde_json::to_vec(&json!(["drawer-native-authoring",account,conversation]))
        .map_err(|_| "无法校验原生文件作用域")?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

pub(super) fn candidate(
    source: &Path, account: &str, conversation: &str, roots: &[PathBuf], office: &Path,
) -> Result<Option<PathBuf>, String> {
    let source = paths::absolute(source)?;
    let scope = scope(account,conversation)?;
    let directories = std::iter::once(office.join(&scope))
        .chain(roots.iter().map(|root| root.join("office").join(&scope)));
    for directory in directories {
        let directory = paths::absolute(&directory)?;
        if let Ok(relative) = source.strip_prefix(directory) {
            let parts: Vec<_> = relative.iter().filter_map(|part| part.to_str()).collect();
            if parts.len() == 3 && is_office_name(&parts) { return Ok(Some(source)); }
        }
    }
    Ok(None)
}

pub(super) fn receipt(connection: &Connection, conversation: &str, source: &Path) -> Result<bool,String> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_messages m JOIN chat_tool_calls t ON t.message_id=m.id
         JOIN json_each(CASE WHEN json_valid(t.result_json) THEN t.result_json ELSE '{}' END,'$.files') f
         WHERE m.conversation_id=?1 AND m.role='assistant' AND t.status='completed'
         AND json_type(CASE WHEN json_valid(t.result_json) THEN t.result_json ELSE '{}' END,'$.files')='array'
         AND t.tool_name IN ('present','document_convert','document_recalculate','document_render','office_convert','office_recalculate','office_render')
         AND json_extract(CASE WHEN json_valid(t.result_json) THEN t.result_json ELSE '{}' END,'$.source')='dsh-native'
         AND json_extract(CASE WHEN json_valid(t.result_json) THEN t.result_json ELSE '{}' END,'$.nativeTool')=CASE t.tool_name
             WHEN 'office_convert' THEN 'document_convert' WHEN 'office_recalculate' THEN 'document_recalculate'
             WHEN 'office_render' THEN 'document_render' ELSE t.tool_name END
         AND f.type='object' AND replace(json_extract(f.value,'$.path'),'/',char(92))=?2)",
        rusqlite::params![conversation, source.to_string_lossy().replace('/',r"\")], |row|row.get(0),
    ).map_err(|error|error.to_string())
}

pub(super) fn authorized(
    app: &tauri::AppHandle, source: &Path, account: &str, conversation: &str,
    roots: &[PathBuf], office: &Path,
) -> Result<Option<PathBuf>,String> {
    let Some(path) = candidate(source,account,conversation,roots,office)? else { return Ok(None); };
    let connection = super::open_owned_chat(app, conversation, account)?;
    if !receipt(&connection,conversation,&path)? { return Err("没有此会话的原生文件交付回执".into()); }
    Ok(Some(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn native_scope_matches_node_and_cannot_cross_account_conversation_or_directory() {
        let account = "a".repeat(64);
        let root = tempfile::tempdir().unwrap();
        let roots = [root.path().join("registered")];
        let office = root.path().join("private-office");
        let scope = scope(&account,"chat-a").unwrap();
        // Fixed vector produced by Node's actual JSON.stringify + createHash implementation.
        assert_eq!(scope,"1ff67a819faed15702946374b0f66c2640f20016ed280f9bb519f2d8756c88ac");
        let tail = "artifact-Ab3tY0/0ec8e906-aeba-4e1f-9cf3-81ea095d3342/result.step";
        let path = roots[0].join("office").join(&scope).join(tail);
        assert_eq!(candidate(&path,&account,"chat-a",&roots,&office).unwrap(),Some(path.clone()));
        assert!(candidate(&path,&"b".repeat(64),"chat-a",&roots,&office).unwrap().is_none());
        assert!(candidate(&path,&account,"chat-b",&roots,&office).unwrap().is_none());
        assert!(candidate(&roots[0].join("office").join(&scope).join("engine/private.txt"),&account,"chat-a",&roots,&office).unwrap().is_none());
        assert!(candidate(&root.path().join("other").join(&scope).join(tail),&account,"chat-a",&roots,&office).unwrap().is_none());
        let private = office.join(scope).join(tail);
        assert_eq!(candidate(&private,&account,"chat-a",&roots,&office).unwrap(),Some(private));
        assert!(super::scope("invalid","chat-a").is_err());
    }
    #[test]
    fn receipt_requires_the_completed_native_tool_current_conversation_and_exact_file() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE chat_messages(id TEXT,conversation_id TEXT,role TEXT);
            CREATE TABLE chat_tool_calls(message_id TEXT,tool_name TEXT,status TEXT,result_json TEXT);
            INSERT INTO chat_messages VALUES('reply','chat-a','assistant');").unwrap();
        let path = Path::new("E:/delivery/record.bin");
        for (tool,status,source,native_tool,valid) in [
            ("present","completed","dsh-native","present",true),
            ("document_convert","completed","dsh-native","document_convert",true),
            ("office_render","completed","dsh-native","document_render",true),
            ("present","error","dsh-native","present",false),
            ("present","completed","model","present",false),
            ("present","completed","dsh-native","write",false),
            ("plugin_call","completed","dsh-native","present",false),
        ] {
            db.execute("DELETE FROM chat_tool_calls",[]).unwrap();
            let result = json!({"source":source,"nativeTool":native_tool,"files":[{"path":path}]}).to_string();
            db.execute("INSERT INTO chat_tool_calls VALUES('reply',?1,?2,?3)",rusqlite::params![tool,status,result]).unwrap();
            assert_eq!(receipt(&db,"chat-a",path).unwrap(),valid);
            assert!(!receipt(&db,"chat-b",path).unwrap());
            assert!(!receipt(&db,"chat-a",Path::new("E:/delivery/other.bin")).unwrap());
        }
        db.execute("DELETE FROM chat_tool_calls",[]).unwrap();
        for result in ["broken JSON".to_owned(),json!({"source":"dsh-native","nativeTool":"present","files":{"fake":{"path":path}}}).to_string()] {
            db.execute("INSERT INTO chat_tool_calls VALUES('reply','present','completed',?1)",[result]).unwrap();
        }
        assert!(!receipt(&db,"chat-a",path).unwrap());
        db.execute("INSERT INTO chat_tool_calls VALUES('reply','present','completed',?1)",[
            json!({"source":"dsh-native","nativeTool":"present","files":[{"path":path}]}).to_string()
        ]).unwrap();
        assert!(receipt(&db,"chat-a",path).unwrap());
    }
}
