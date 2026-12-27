use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

mod history_ownership;
pub(crate) use history_ownership::assign_upgrade_history;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatConversationRecord {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_user_message: Option<String>,
    pub model: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentRecord {
    pub id: String,
    pub message_id: String,
    #[serde(rename = "type")]
    pub attachment_type: String,
    pub path: String,
    pub thumbnail_path: Option<String>,
    pub mime_type: Option<String>,
    pub metadata_json: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatToolCallRecord {
    pub id: String,
    pub message_id: String,
    pub tool_name: String,
    pub arguments_json: String,
    pub result_json: Option<String>,
    pub status: String,
    pub created_at: i64,
    pub completed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRecord {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_turn_id: Option<String>,
    pub conversation_id: String,
    pub role: String,
    pub content: String,
    pub status: String,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_steps: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub vision_generated_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation_completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(default)]
    pub attachments: Vec<ChatAttachmentRecord>,
    #[serde(default)]
    pub tool_calls: Vec<ChatToolCallRecord>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatMessageMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dsh_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thinking_steps: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    vision_generated_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generation_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generation_completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_completed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    usage: Option<Value>,
}

impl ChatMessageMetadata {
    fn from_message(message: &ChatMessageRecord) -> Self {
        Self {
            dsh_turn_id: message.dsh_turn_id.clone(),
            reasoning: message.reasoning.clone(),
            reasoning_status: message.reasoning_status.clone(),
            thinking_steps: message.thinking_steps.clone(),
            vision_generated_ids: message.vision_generated_ids.clone(),
            generation_started_at: message.generation_started_at,
            generation_completed_at: message.generation_completed_at,
            reasoning_started_at: message.reasoning_started_at,
            reasoning_completed_at: message.reasoning_completed_at,
            usage: message.usage.clone(),
        }
    }

    fn is_empty(&self) -> bool {
        self.dsh_turn_id.is_none()
            && self.reasoning.is_none()
            && self.reasoning_status.is_none()
            && self.thinking_steps.is_none()
            && self.vision_generated_ids.is_empty()
            && self.generation_started_at.is_none()
            && self.generation_completed_at.is_none()
            && self.reasoning_started_at.is_none()
            && self.reasoning_completed_at.is_none()
            && self.usage.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSummaryRecord {
    pub conversation_id: String,
    pub summary: String,
    pub through_message_id: Option<String>,
    pub updated_at: i64,
    #[serde(default, skip_deserializing, skip_serializing_if = "Vec::is_empty")]
    pub interrupted_search_sources: Vec<ArchivedSearchSource>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ArchivedSearchSource {
    title: String,
    url: String,
    content: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatConversationListOptions {
    pub search: Option<String>,
    pub archived: Option<bool>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub scope: Option<String>,
    pub conversation_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageListOptions {
    pub conversation_id: String,
    pub before_created_at: Option<i64>,
    #[serde(default)]
    pub before_id: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessagePage {
    pub messages: Vec<ChatMessageRecord>,
    pub has_more: bool,
    pub next_before_created_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_before_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyChatMigrationPayload {
    pub conversations: Vec<Value>,
    #[serde(default)]
    pub device_wide: bool,
    #[serde(default)]
    pub default_model: Option<String>,
}

pub struct ChatRepository {
    conn: Connection,
    account: Option<String>,
    memory_notifier: Option<tauri::AppHandle>,
}

const WRONG_ACCOUNT: &str = "当前账号无法使用这条对话，请重新打开会话列表。";

pub(crate) fn owns_chat(conn: &Connection, conversation_id: &str) -> Result<bool, String> {
    let Some(account) = crate::commands::license::cached_cloud_account_key() else { return Ok(false) };
    conn.query_row("SELECT EXISTS(SELECT 1 FROM chat_conversations WHERE id=?1 AND account_key=?2)",
        params![conversation_id, account], |row| row.get(0)).map_err(|e| e.to_string())
}

impl ChatRepository {
    pub fn new(conn: Connection) -> Self {
        Self {
            conn,
            #[cfg(not(test))]
            account: crate::commands::license::cached_cloud_account_key(),
            #[cfg(test)]
            account: Some("test-account".into()),
            memory_notifier: None,
        }
    }

    fn owner(&self) -> Result<&str, String> {
        self.account.as_deref().ok_or_else(|| WRONG_ACCOUNT.to_owned())
    }

    pub(crate) fn check_owner(&self, expected: &str) -> Result<(), String> {
        if self.owner()? != expected {
            return Err(WRONG_ACCOUNT.into());
        }
        Ok(())
    }

    pub fn with_memory_notifier(mut self, app: tauri::AppHandle) -> Self {
        self.memory_notifier = Some(app);
        self
    }

    fn notify_design_source_changed(&self, changed: bool) {
        if changed {
            if let Some(app) = &self.memory_notifier {
                crate::commands::design_memory::notify_source_changed(app, "chat-design");
            }
        }
    }

    fn supports_memory_id(id: &str) -> bool {
        !id.trim().is_empty() && id.chars().count() <= 512
    }

    pub fn conversation_count(&self) -> Result<i64, String> {
        self.conn
            .query_row("SELECT COUNT(*) FROM chat_conversations WHERE account_key=?1", [&self.account], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())
    }

    pub fn list_conversations(
        &self,
        options: ChatConversationListOptions,
    ) -> Result<Vec<ChatConversationRecord>, String> {
        // A binding lookup must distinguish archived chats from deleted ones.
        if let Some(id) = options.conversation_id {
            return Ok(self.get_conversation(&id)?.into_iter().collect());
        }
        let limit = options.limit.unwrap_or(80).clamp(1, 200);
        let offset = options.offset.unwrap_or(0).max(0);
        let archived = if options.archived.unwrap_or(false) {
            1
        } else {
            0
        };
        let search = options.search.unwrap_or_default().trim().to_string();
        let pattern = format!("%{}%", search.replace('%', "\\%").replace('_', "\\_"));
        let mut stmt = self
            .conn
            .prepare(
                r#"
            SELECT id, title, model, created_at, updated_at, archived,
                (SELECT substr(content, 1, 2000) FROM chat_messages
                 WHERE conversation_id = chat_conversations.id AND role = 'user'
                 ORDER BY created_at ASC, id ASC LIMIT 1) AS first_user_message
            FROM chat_conversations
            WHERE archived = ?1 AND account_key = ?6
              AND (?7 IS NULL OR ?7 = CASE
                WHEN id GLOB 'canvas-chat-conversation-*' THEN 'canvas'
                WHEN id GLOB 'rhino-chat-conversation-*' OR title GLOB 'Rhino 对话*' THEN 'rhino'
                ELSE 'desktop' END)
              AND (?2 = '' OR title LIKE ?3 ESCAPE '\')
            ORDER BY updated_at DESC, id DESC
            LIMIT ?4 OFFSET ?5
            "#,
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![archived, search, pattern, limit, offset, self.account, options.scope], |row| {
                Ok(ChatConversationRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    first_user_message: row.get(6)?,
                    model: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                    archived: row.get::<_, i64>(5)? != 0,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    pub fn get_conversation(&self, id: &str) -> Result<Option<ChatConversationRecord>, String> {
        self.conn.query_row(
            "SELECT id, title, model, created_at, updated_at, archived FROM chat_conversations WHERE id = ?1 AND account_key = ?2",
            params![id, self.account],
            |row| Ok(ChatConversationRecord {
                id: row.get(0)?,
                title: row.get(1)?,
                model: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
                archived: row.get::<_, i64>(5)? != 0,
                first_user_message: None,
            }),
        ).optional().map_err(|error| error.to_string())
    }

    pub fn upsert_conversation(
        &self,
        conversation: ChatConversationRecord,
    ) -> Result<ChatConversationRecord, String> {
        crate::commands::design_memory::ensure_memory_schema(&self.conn)?;
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let changed = tx.execute(
            r#"
            INSERT INTO chat_conversations (id, title, model, created_at, updated_at, archived, account_key)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                model = excluded.model,
                updated_at = MAX(chat_conversations.updated_at, excluded.updated_at),
                archived = excluded.archived
            WHERE chat_conversations.account_key = excluded.account_key
            "#,
            params![
                conversation.id,
                conversation.title,
                conversation.model,
                conversation.created_at,
                conversation.updated_at,
                if conversation.archived { 1 } else { 0 },
                self.owner()?,
            ],
        )
        .map_err(|error| error.to_string())?;
        if changed != 1 { return Err(WRONG_ACCOUNT.into()); }
        let restored = if Self::supports_memory_id(&conversation.id) {
            crate::commands::design_memory::restore_source_in_transaction(
                &tx,
                "chat-design",
                &conversation.id,
            )?
        } else {
            false
        };
        tx.commit().map_err(|error| error.to_string())?;
        self.notify_design_source_changed(restored);
        Ok(conversation)
    }

    pub fn delete_conversation(&self, id: &str) -> Result<bool, String> {
        crate::commands::design_memory::ensure_memory_schema(&self.conn)?;
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        let changed = tx
            .execute("DELETE FROM chat_conversations WHERE id = ?1 AND account_key=?2", params![id, self.owner()?])
            .map_err(|error| error.to_string())?;
        if changed > 0 && Self::supports_memory_id(id) {
            crate::commands::design_memory::invalidate_source_in_transaction(
                &tx,
                "chat-design",
                id,
            )?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        self.notify_design_source_changed(changed > 0);
        Ok(changed > 0)
    }

    pub fn list_messages(
        &self,
        options: ChatMessageListOptions,
    ) -> Result<ChatMessagePage, String> {
        let limit = options.limit.unwrap_or(50).clamp(1, 100);
        let fetch_limit = limit + 1;
        let before = options.before_created_at.unwrap_or(i64::MAX);
        let mut stmt = self
            .conn
            .prepare(
                r#"
            SELECT id, conversation_id, role, content, status, created_at, metadata_json
            FROM chat_messages
            WHERE conversation_id = ?1
              AND EXISTS(SELECT 1 FROM chat_conversations WHERE id=?1 AND account_key=?5)
              AND (created_at < ?2 OR (?4 IS NOT NULL AND created_at = ?2 AND id < ?4))
            ORDER BY created_at DESC, id DESC
            LIMIT ?3
            "#,
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(
                params![
                    options.conversation_id,
                    before,
                    fetch_limit,
                    options.before_id,
                    self.account
                ],
                |row| {
                    let metadata = row
                        .get::<_, Option<String>>(6)?
                        .and_then(|raw| serde_json::from_str::<ChatMessageMetadata>(&raw).ok())
                        .unwrap_or_default();
                    Ok(ChatMessageRecord {
                        dsh_turn_id: metadata.dsh_turn_id,
                        id: row.get(0)?,
                        conversation_id: row.get(1)?,
                        role: row.get(2)?,
                        content: row.get(3)?,
                        status: row.get(4)?,
                        created_at: row.get(5)?,
                        reasoning: metadata.reasoning,
                        reasoning_status: metadata.reasoning_status,
                        thinking_steps: metadata.thinking_steps,
                        vision_generated_ids: metadata.vision_generated_ids,
                        generation_started_at: metadata.generation_started_at,
                        generation_completed_at: metadata.generation_completed_at,
                        reasoning_started_at: metadata.reasoning_started_at,
                        reasoning_completed_at: metadata.reasoning_completed_at,
                        usage: metadata.usage,
                        attachments: Vec::new(),
                        tool_calls: Vec::new(),
                    })
                },
            )
            .map_err(|error| error.to_string())?;
        let mut messages = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        let has_more = messages.len() as i64 > limit;
        messages.truncate(limit as usize);
        for message in &mut messages {
            message.attachments = self.list_attachments(&message.id)?;
            message.tool_calls = self.list_tool_calls(&message.id)?;
        }
        messages.reverse();
        let next_before_created_at = messages.first().map(|message| message.created_at);
        let next_before_id = messages.first().map(|message| message.id.clone());
        Ok(ChatMessagePage {
            messages,
            has_more,
            next_before_created_at,
            next_before_id,
        })
    }

    pub fn upsert_message(&self, message: ChatMessageRecord) -> Result<ChatMessageRecord, String> {
        let metadata = ChatMessageMetadata::from_message(&message);
        let metadata_json = if metadata.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&metadata).map_err(|error| error.to_string())?)
        };
        let changed = self.conn
            .execute(
                r#"
            INSERT INTO chat_messages (id, conversation_id, role, content, status, created_at, metadata_json)
            SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
            WHERE EXISTS(SELECT 1 FROM chat_conversations WHERE id=?2 AND account_key=?8)
            ON CONFLICT(id) DO UPDATE SET
                content = excluded.content,
                status = excluded.status,
                metadata_json = excluded.metadata_json
            WHERE chat_messages.conversation_id = excluded.conversation_id
            "#,
                params![
                    message.id,
                    message.conversation_id,
                    message.role,
                    message.content,
                    message.status,
                    message.created_at,
                    metadata_json,
                    self.owner()?,
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 { return Err(WRONG_ACCOUNT.into()); }
        self.conn
            .execute(
                "UPDATE chat_conversations SET updated_at = MAX(updated_at, ?2) WHERE id = ?1 AND account_key=?3",
                params![message.conversation_id, message.created_at, self.account],
            )
            .map_err(|error| error.to_string())?;
        Ok(message)
    }

    pub fn replace_assistant_message(&self, message: ChatMessageRecord) -> Result<ChatMessageRecord, String> {
        let tx = self.conn.unchecked_transaction().map_err(|error| error.to_string())?;
        let existing: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages m JOIN chat_conversations c ON m.conversation_id=c.id
             WHERE m.id = ?1 AND m.conversation_id = ?2 AND m.role = 'assistant' AND m.status != 'streaming' AND c.account_key=?3)",
            params![message.id, message.conversation_id, self.owner()?],
            |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        if !existing || message.role != "assistant" || message.status != "streaming" {
            return Err("这条回复暂时无法重新生成".into());
        }
        tx.execute("DELETE FROM chat_tool_calls WHERE message_id = ?1", [&message.id])
            .map_err(|error| error.to_string())?;
        tx.execute("DELETE FROM chat_attachments WHERE message_id = ?1", [&message.id])
            .map_err(|error| error.to_string())?;
        let replaced = self.upsert_message(message)?;
        tx.execute(
            "UPDATE chat_conversations SET updated_at = MAX(updated_at, ?2) WHERE id = ?1",
            params![replaced.conversation_id, replaced.generation_started_at.unwrap_or(replaced.created_at)],
        ).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(replaced)
    }

    pub fn upsert_attachment(
        &self,
        attachment: ChatAttachmentRecord,
    ) -> Result<ChatAttachmentRecord, String> {
        let changed = self.conn.execute(
            r#"
            INSERT INTO chat_attachments (id, message_id, type, path, thumbnail_path, mime_type, metadata_json, created_at)
            SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
            WHERE EXISTS(SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
                         WHERE m.id=?2 AND c.account_key=?9)
            ON CONFLICT(id) DO UPDATE SET
                path = excluded.path,
                thumbnail_path = excluded.thumbnail_path,
                mime_type = excluded.mime_type,
                metadata_json = excluded.metadata_json
            WHERE chat_attachments.message_id = excluded.message_id
            "#,
            params![attachment.id, attachment.message_id, attachment.attachment_type, attachment.path, attachment.thumbnail_path, attachment.mime_type, attachment.metadata_json, attachment.created_at, self.owner()?],
        ).map_err(|error| error.to_string())?;
        if changed != 1 { return Err(WRONG_ACCOUNT.into()); }
        Ok(attachment)
    }

    pub fn find_user_file_attachment(
        &self,
        conversation_id: &str,
        attachment_id: &str,
    ) -> Result<Option<(String, Option<String>)>, String> {
        self.conn
            .query_row(
                "SELECT a.path, a.metadata_json
                 FROM chat_attachments a
                 JOIN chat_messages m ON m.id = a.message_id
                 WHERE m.conversation_id = ?2 AND m.role = 'user' AND a.type = 'file'
                   AND EXISTS(SELECT 1 FROM chat_conversations WHERE id=?2 AND account_key=?3)
                   AND (a.id = ?1 OR (?1 GLOB 'sha256:*' AND
                     json_extract(CASE WHEN json_valid(a.metadata_json) THEN a.metadata_json END, '$.dshFile.attachmentId') = ?1))
                 ORDER BY (a.id = ?1) DESC, m.created_at DESC, a.created_at DESC, a.id DESC
                 LIMIT 1",
                params![attachment_id, conversation_id, self.account],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    pub fn find_user_media_attachment(&self, conversation_id: &str, attachment_id: &str) -> Result<Option<(String,Option<String>)>,String> {
        self.conn.query_row("SELECT a.path,a.metadata_json FROM chat_attachments a JOIN chat_messages m ON m.id=a.message_id
            WHERE m.conversation_id=?2 AND m.role='user' AND a.type IN ('file','video','audio','image')
            AND EXISTS(SELECT 1 FROM chat_conversations WHERE id=?2 AND account_key=?3)
            AND (a.id=?1 OR (?1 GLOB 'sha256:*' AND json_extract(CASE WHEN json_valid(a.metadata_json) THEN a.metadata_json END,'$.dshFile.attachmentId')=?1))
            ORDER BY (a.id=?1) DESC,m.created_at DESC,a.created_at DESC,a.id DESC LIMIT 1",
            params![attachment_id,conversation_id,self.account],|row|Ok((row.get(0)?,row.get(1)?))).optional().map_err(|error|error.to_string())
    }

    pub fn upsert_tool_call(&self, call: ChatToolCallRecord) -> Result<ChatToolCallRecord, String> {
        let changed = self.conn.execute(
            r#"
            INSERT INTO chat_tool_calls (id, message_id, tool_name, arguments_json, result_json, status, created_at, completed_at)
            SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
            WHERE EXISTS(SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
                         WHERE m.id=?2 AND c.account_key=?9)
            ON CONFLICT(id) DO UPDATE SET
                arguments_json = excluded.arguments_json,
                result_json = excluded.result_json,
                status = excluded.status,
                completed_at = excluded.completed_at
            WHERE chat_tool_calls.message_id = excluded.message_id
            "#,
            params![call.id, call.message_id, call.tool_name, call.arguments_json, call.result_json, call.status, call.created_at, call.completed_at, self.owner()?],
        ).map_err(|error| error.to_string())?;
        if changed != 1 { return Err(WRONG_ACCOUNT.into()); }
        Ok(call)
    }

    pub fn get_summary(&self, conversation_id: &str) -> Result<Option<ChatSummaryRecord>, String> {
        let summary = self.conn.query_row(
            "SELECT conversation_id, summary, through_message_id, updated_at FROM chat_summaries WHERE conversation_id = ?1
             AND EXISTS(SELECT 1 FROM chat_conversations WHERE id=?1 AND account_key=?2)",
            params![conversation_id, self.account],
            |row| Ok(ChatSummaryRecord {
                conversation_id: row.get(0)?,
                summary: row.get(1)?,
                through_message_id: row.get(2)?,
                updated_at: row.get(3)?,
                interrupted_search_sources: Vec::new(),
            }),
        ).optional().map_err(|error| error.to_string())?;
        summary.map(|row| self.with_interrupted_search_sources(row)).transpose()
    }

    // Derive this read-only projection on load and save. Existing summaries and paged-out
    // messages work without rewriting chat history or depending on an LLM's paraphrase.
    fn with_interrupted_search_sources(&self, mut summary: ChatSummaryRecord) -> Result<ChatSummaryRecord, String> {
        let Some(boundary) = summary.through_message_id.as_deref() else { return Ok(summary) };
        let mut stmt = self.conn.prepare(
            "SELECT t.result_json FROM chat_messages b
             JOIN chat_messages m ON m.conversation_id=b.conversation_id AND (m.created_at,m.id)<=(b.created_at,b.id)
             JOIN chat_tool_calls t ON t.message_id=m.id
             WHERE b.conversation_id=?1 AND b.id=?2 AND m.role='assistant' AND m.status IN ('cancelled','error')
               AND t.tool_name='web_search' AND t.status='completed' AND t.result_json IS NOT NULL
             ORDER BY m.created_at DESC,m.id DESC,t.created_at DESC,t.id DESC"
        ).map_err(|error| error.to_string())?;
        let rows = stmt.query_map(params![summary.conversation_id, boundary], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        let mut sources = Vec::new();
        'calls: for row in rows {
            let json = row.map_err(|error| error.to_string())?;
            let Ok(result) = serde_json::from_str::<Value>(&json) else { continue };
            let Some(results) = result["results"].as_array() else { continue };
            if !result["error"].is_null() { continue }
            for item in results {
                if item["readStatus"] == "discovery_only" || item["readNote"] == "no_query_overlap" { continue }
                let (Some(url), Some(title), Some(content)) = (item["url"].as_str(), item["title"].as_str(), item["content"].as_str()) else { continue };
                let (url, title, content) = (url.trim(), title.trim(), content.trim());
                if url.len() > 1800 || title.is_empty() || content.is_empty() { continue }
                let Ok(link) = reqwest::Url::parse(url) else { continue };
                if !matches!(link.scheme(), "http" | "https") || link.host_str().is_none() || !link.username().is_empty() || link.password().is_some() { continue }
                let source = ArchivedSearchSource { url: url.to_owned(), title: title.chars().take(240).collect(), content: content.chars().take(480).collect() };
                if !sources.contains(&source) { sources.push(source); }
                if sources.len() == 32 { break 'calls }
            }
        }
        summary.interrupted_search_sources = sources;
        Ok(summary)
    }

    pub fn upsert_summary(&self, summary: ChatSummaryRecord) -> Result<ChatSummaryRecord, String> {
        let changed = self.conn
            .execute(
                r#"
            INSERT INTO chat_summaries (conversation_id, summary, through_message_id, updated_at)
            SELECT ?1, ?2, ?3, ?4
            WHERE EXISTS(SELECT 1 FROM chat_conversations WHERE id=?1 AND account_key=?5)
            ON CONFLICT(conversation_id) DO UPDATE SET
                summary = excluded.summary,
                through_message_id = excluded.through_message_id,
                updated_at = excluded.updated_at
            "#,
                params![
                    summary.conversation_id,
                    summary.summary,
                    summary.through_message_id,
                    summary.updated_at,
                    self.owner()?
                ],
            )
            .map_err(|error| error.to_string())?;
        if changed != 1 { return Err(WRONG_ACCOUNT.into()); }
        self.with_interrupted_search_sources(summary)
    }

    pub fn migrate_legacy(&mut self, payload: LegacyChatMigrationPayload) -> Result<usize, String> {
        self.owner()?;
        if !payload.device_wide && self.conversation_count()? > 0 {
            return Ok(0);
        }
        crate::commands::design_memory::ensure_memory_schema(&self.conn)?;
        let tx = self.conn.transaction().map_err(|error| error.to_string())?;
        if payload.device_wide && !history_ownership::begin_device_import(
            &tx, self.account.as_deref().ok_or_else(|| WRONG_ACCOUNT.to_owned())?,
        ).map_err(|e| e.to_string())? {
            return Ok(0);
        }
        let mut restored = false;
        let mut inserted = 0usize;
        let default_model = payload.default_model.unwrap_or_default();
        for value in payload.conversations {
            let id = value.get("id").and_then(Value::as_str).unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            let title = value
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("旧 Agent 对话");
            let model = if default_model.trim().is_empty() {
                value
                    .get("model")
                    .and_then(Value::as_str)
                    .or_else(|| value.get("provider").and_then(Value::as_str))
                    .unwrap_or("default")
            } else {
                default_model.as_str()
            };
            let created_at = value
                .get("createdAt")
                .and_then(Value::as_i64)
                .unwrap_or_else(crate::current_time_millis);
            let updated_at = value
                .get("updatedAt")
                .and_then(Value::as_i64)
                .unwrap_or(created_at);
            let created = tx.execute(
                "INSERT OR IGNORE INTO chat_conversations (id, title, model, created_at, updated_at, archived, account_key) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
                params![id, title, model, created_at, updated_at, self.account],
            ).map_err(|error| error.to_string())?;
            if created == 0 { continue; }
            if created > 0 && Self::supports_memory_id(id) {
                restored |= crate::commands::design_memory::restore_source_in_transaction(
                    &tx,
                    "chat-design",
                    id,
                )?;
            }
            if let Some(messages) = value.get("messages").and_then(Value::as_array) {
                for (index, message) in messages.iter().enumerate() {
                    let message_id = message
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("legacy-{id}-{index}"));
                    let role = match message
                        .get("role")
                        .and_then(Value::as_str)
                        .unwrap_or("agent")
                    {
                        "agent" => "assistant",
                        other => other,
                    };
                    let content = message.get("content").and_then(Value::as_str).unwrap_or("");
                    let status = message
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    let created = message
                        .get("timestamp")
                        .and_then(Value::as_i64)
                        .unwrap_or(created_at + index as i64);
                    tx.execute(
                        "INSERT OR IGNORE INTO chat_messages (id, conversation_id, role, content, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![message_id, id, role, content, status, created],
                    ).map_err(|error| error.to_string())?;
                }
            }
            inserted += 1;
        }
        tx.commit().map_err(|error| error.to_string())?;
        self.notify_design_source_changed(restored);
        Ok(inserted)
    }

    fn list_attachments(&self, message_id: &str) -> Result<Vec<ChatAttachmentRecord>, String> {
        let mut stmt = self.conn.prepare(
            "SELECT id, message_id, type, path, thumbnail_path, mime_type, metadata_json, created_at FROM chat_attachments WHERE message_id = ?1 ORDER BY created_at ASC"
        ).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![message_id], |row| {
                Ok(ChatAttachmentRecord {
                    id: row.get(0)?,
                    message_id: row.get(1)?,
                    attachment_type: row.get(2)?,
                    path: row.get(3)?,
                    thumbnail_path: row.get(4)?,
                    mime_type: row.get(5)?,
                    metadata_json: row.get(6)?,
                    created_at: row.get(7)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    fn list_tool_calls(&self, message_id: &str) -> Result<Vec<ChatToolCallRecord>, String> {
        let mut stmt = self.conn.prepare(
            "SELECT id, message_id, tool_name, arguments_json, result_json, status, created_at, completed_at FROM chat_tool_calls WHERE message_id = ?1 ORDER BY created_at ASC"
        ).map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(params![message_id], |row| {
                Ok(ChatToolCallRecord {
                    id: row.get(0)?,
                    message_id: row.get(1)?,
                    tool_name: row.get(2)?,
                    arguments_json: row.get(3)?,
                    result_json: row.get(4)?,
                    status: row.get(5)?,
                    created_at: row.get(6)?,
                    completed_at: row.get(7)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_reads_are_recovered_from_existing_receipts_at_the_saved_boundary() {
        let repo = repository();
        repo.upsert_conversation(conversation()).unwrap();
        repo.upsert_conversation(ChatConversationRecord { id: "other".into(), ..conversation() }).unwrap();
        for (id, conversation, state, tool, outcome) in [
            ("a", "conversation-1", "cancelled", "web_search", "completed"),
            ("b", "conversation-1", "error", "web_search", "completed"),
            ("c", "conversation-1", "error", "web_search", "error"),
            ("d", "conversation-1", "error", "create_file", "completed"),
            ("e", "other", "error", "web_search", "completed"),
            ("f", "conversation-1", "completed", "web_search", "completed"),
            ("z", "conversation-1", "error", "web_search", "completed"),
        ] {
            let mut m = message(id, 1);
            m.conversation_id = conversation.into();
            m.status = state.into();
            repo.upsert_message(m).unwrap();
            let results = serde_json::json!({"results":[
                {"title":"doc","url":"https://docs.example","content":id},
                {"title":"index","url":"https://index.example","readStatus":"discovery_only","content":"ignored"},
                {"title":"bad","url":"https://user:pw@example.org/","content":"ignored"}
            ]});
            repo.upsert_tool_call(ChatToolCallRecord { id: format!("read-{id}"), message_id: id.into(),
                tool_name: tool.into(), arguments_json: "{}".into(), result_json: Some(results.to_string()),
                status: outcome.into(), created_at: 1, completed_at: Some(2) }).unwrap();
        }
        let old: ChatSummaryRecord = serde_json::from_value(serde_json::json!({
            "conversationId":"conversation-1","summary":"Previously saved","throughMessageId":"f","updatedAt":3
        })).unwrap();
        let saved = repo.upsert_summary(old).unwrap();
        let loaded = repo.get_summary("conversation-1").unwrap().unwrap();
        assert_eq!(saved.interrupted_search_sources, loaded.interrupted_search_sources);
        let excerpts: Vec<_> = loaded.interrupted_search_sources.iter().map(|s| s.content.as_str()).collect();
        assert_eq!(excerpts, ["b", "a"]);
    }

    fn repository() -> ChatRepository {
        let conn = Connection::open_in_memory().expect("open in-memory database");
        crate::db::schema::ensure_schema(&conn).expect("create schema");
        ChatRepository::new(conn)
    }

    fn conversation() -> ChatConversationRecord {
        ChatConversationRecord {
            id: "conversation-1".to_string(),
            title: "通用聊天".to_string(),
            first_user_message: None,
            model: "gpt-test".to_string(),
            created_at: 1,
            updated_at: 1,
            archived: false,
        }
    }

    fn message(id: &str, created_at: i64) -> ChatMessageRecord {
        ChatMessageRecord {
            dsh_turn_id: None,
            id: id.to_string(),
            conversation_id: "conversation-1".to_string(),
            role: "assistant".to_string(),
            content: format!("message {id}"),
            status: "completed".to_string(),
            created_at,
            reasoning: None,
            reasoning_status: None,
            thinking_steps: None,
            vision_generated_ids: Vec::new(),
            generation_started_at: None,
            generation_completed_at: None,
            reasoning_started_at: None,
            reasoning_completed_at: None,
            usage: None,
            attachments: Vec::new(),
            tool_calls: Vec::new(),
        }
    }

    #[test]
    fn scopes_history_before_paging_and_checks_bindings_by_id_including_archived() {
        let mut repo = repository();
        let canvas = "canvas-chat-conversation-old";
        repo.upsert_conversation(ChatConversationRecord {
            id: canvas.into(), title: "Rhino 对话画布".into(), ..conversation()
        }).unwrap();
        repo.upsert_conversation(ChatConversationRecord {
            id: "legacy".into(), title: "Rhino 对话旧版".into(), ..conversation()
        }).unwrap();
        repo.upsert_conversation(ChatConversationRecord {
            id: "rhino-chat-conversation-new".into(), ..conversation()
        }).unwrap();
        let page = |scope: &str, offset| ChatConversationListOptions {
            scope: Some(scope.into()), limit: Some(200), offset: Some(offset), ..Default::default()
        };
        for i in 1..=500 {
            repo.conn.execute(
                "INSERT INTO chat_conversations (id,title,model,created_at,updated_at,archived,account_key)
                 VALUES (?1,'普通会话','model',2,2,0,'test-account')",
                [format!("desk-{i:03}")],
            ).unwrap();
            if [199, 200, 201, 500].contains(&i) {
                let mut ids = Vec::new();
                for offset in (0..=i).step_by(200) {
                    let rows = repo.list_conversations(page("desktop", offset)).unwrap();
                    ids.extend(rows.into_iter().map(|item| item.id));
                }
                assert_eq!(ids, (1..=i).rev().map(|n| format!("desk-{n:03}")).collect::<Vec<_>>());
                let rows = repo.list_conversations(page("canvas", 0)).unwrap();
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].id, canvas);
                assert_eq!(repo.list_conversations(page("rhino", 0)).unwrap().len(), 2);
            }
        }
        let binding = || ChatConversationListOptions {
            conversation_id: Some(canvas.into()), ..Default::default()
        };
        assert_eq!(repo.list_conversations(binding()).unwrap()[0].id, canvas);
        repo.upsert_conversation(ChatConversationRecord {
            id: canvas.into(), archived: true, ..conversation()
        }).unwrap();
        assert!(repo.list_conversations(page("canvas", 0)).unwrap().is_empty());
        assert!(repo.list_conversations(binding()).unwrap()[0].archived);
        repo.account = Some("other-account".into());
        assert!(repo.list_conversations(binding()).unwrap().is_empty());
        assert!(repo.list_conversations(page("desktop", 0)).unwrap().is_empty());
        repo.account = Some("test-account".into());
        assert!(repo.delete_conversation(canvas).unwrap());
        assert!(repo.list_conversations(binding()).unwrap().is_empty());
    }

    #[test]
    fn account_switch_isolates_history_and_prevents_reparenting() {
        let mut repo = repository();
        repo.account = Some("alice".into());
        let id = "conversation-1";
        let list = |archived| ChatConversationListOptions {
            archived: Some(archived), search: Some("通用聊天".into()), ..Default::default()
        };
        let page = || ChatMessageListOptions {
            conversation_id: id.into(), before_created_at: None, before_id: None, limit: None,
        };
        repo.upsert_conversation(conversation()).unwrap();
        repo.upsert_conversation(ChatConversationRecord {
            id: "old".into(), archived: true, ..conversation()
        }).unwrap();
        repo.upsert_message(ChatMessageRecord {
            role: "user".into(), ..message("question", 1)
        }).unwrap();
        repo.upsert_message(message("answer", 2)).unwrap();
        let upload = ChatAttachmentRecord {
            id: "upload".into(), message_id: "question".into(), attachment_type: "file".into(),
            path: "alice.txt".into(), thumbnail_path: None, metadata_json: None, mime_type: None, created_at: 1,
        };
        let tool = ChatToolCallRecord {
            id: "tool".into(), message_id: "answer".into(), tool_name: "read".into(),
            arguments_json: "{}".into(), result_json: Some("{}".into()), status: "completed".into(),
            created_at: 2, completed_at: Some(3),
        };
        let summary = ChatSummaryRecord {
            conversation_id: id.into(), summary: "alice".into(), through_message_id: None, updated_at: 3,
            interrupted_search_sources: vec![],
        };
        repo.upsert_attachment(upload.clone()).unwrap();
        repo.upsert_tool_call(tool.clone()).unwrap();
        repo.upsert_summary(summary.clone()).unwrap();
        repo.account = Some("bob".into());
        assert!(repo.check_owner("alice").is_err());
        assert!(repo.check_owner("bob").is_ok());
        assert_eq!(repo.conversation_count().unwrap(), 0);
        assert!(repo.list_conversations(list(true)).unwrap().is_empty());
        assert!(repo.list_conversations(list(false)).unwrap().is_empty());
        assert!(repo.get_conversation(id).unwrap().is_none());
        assert!(repo.list_messages(page()).unwrap().messages.is_empty());
        assert!(repo.get_summary(id).unwrap().is_none());
        assert!(repo.find_user_file_attachment(id, "upload").unwrap().is_none());
        assert!(!repo.delete_conversation(id).unwrap());
        assert!(repo.upsert_conversation(conversation()).is_err());
        assert!(repo.upsert_message(message("injected", 5)).is_err());
        assert!(repo.replace_assistant_message(message("answer", 2)).is_err());
        assert!(repo.upsert_attachment(upload.clone()).is_err());
        assert!(repo.upsert_tool_call(tool.clone()).is_err());
        assert!(repo.upsert_summary(summary).is_err());
        repo.upsert_conversation(ChatConversationRecord { id: "bob-chat".into(), ..conversation() }).unwrap();
        let other = ChatMessageRecord { conversation_id: "bob-chat".into(), ..message("bob-msg", 4) };
        repo.upsert_message(other.clone()).unwrap();
        assert!(repo.upsert_message(ChatMessageRecord { id: "answer".into(), ..other }).is_err());
        assert!(repo.upsert_attachment(ChatAttachmentRecord { message_id: "bob-msg".into(), ..upload }).is_err());
        assert!(repo.upsert_tool_call(ChatToolCallRecord { message_id: "bob-msg".into(), ..tool }).is_err());

        repo.account = Some("alice".into());
        assert_eq!(repo.conversation_count().unwrap(), 2);
        assert_eq!(repo.list_conversations(list(true)).unwrap()[0].id, "old");
        assert_eq!(repo.list_conversations(list(false)).unwrap()[0].id, id);
        assert_eq!(repo.get_summary(id).unwrap().unwrap().summary, "alice");
        let restored = repo.list_messages(page()).unwrap().messages;
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].attachments[0].path, "alice.txt");
        assert_eq!(restored[1].tool_calls[0].id, "tool");
        assert!(repo.delete_conversation(id).unwrap());
    }

    #[test]
    fn ordinary_crud_cannot_claim_history_before_authenticated_migration() {
        let mut repo = repository();
        repo.conn.execute("INSERT INTO chat_conversations (id,title,model,created_at,updated_at,archived)
            VALUES ('conversation-1','legacy','old',1,1,0)", []).unwrap();
        for owner in [None, Some("alice"), Some("bob")] {
            repo.account = owner.map(str::to_owned);
            assert_eq!(repo.conversation_count().unwrap(), 0);
            assert!(repo.get_conversation("conversation-1").unwrap().is_none());
            assert!(repo.upsert_conversation(conversation()).is_err());
            assert!(!repo.delete_conversation("conversation-1").unwrap_or(false));
            if owner.is_none() {
                assert!(repo.check_owner("").is_err());
                assert!(repo.upsert_conversation(ChatConversationRecord { id: "new".into(), ..conversation() }).is_err());
            }
        }
        assert_eq!(repo.conn.query_row("SELECT title FROM chat_conversations WHERE account_key IS NULL", [],
            |row| row.get::<_, String>(0)).unwrap(), "legacy");
    }

    #[test]
    fn attachment_page_lookup_is_scoped_to_user_files_in_the_conversation() {
        let repo = repository();
        repo.upsert_conversation(conversation()).unwrap();
        repo.upsert_conversation(ChatConversationRecord {
            id: "conversation-2".into(),
            ..conversation()
        })
        .unwrap();
        repo.upsert_message(ChatMessageRecord {
            role: "user".into(),
            ..message("user-message", 1)
        })
        .unwrap();
        repo.upsert_message(message("assistant-message", 2)).unwrap();

        for (id, message_id, attachment_type) in [
            ("upload", "user-message", "file"),
            ("output", "assistant-message", "file"),
            ("image", "user-message", "image"),
        ] {
            repo.upsert_attachment(ChatAttachmentRecord {
                id: id.into(),
                message_id: message_id.into(),
                attachment_type: attachment_type.into(),
                path: "fixture.txt".into(),
                thumbnail_path: None,
                mime_type: None,
                metadata_json: None,
                created_at: 1,
            })
            .unwrap();
        }

        assert_eq!(
            repo.find_user_file_attachment("conversation-1", "upload").unwrap(),
            Some(("fixture.txt".into(), None))
        );
        for (conversation_id, attachment_id) in [
            ("conversation-2", "upload"),
            ("conversation-1", "output"),
            ("conversation-1", "image"),
            ("conversation-1", "unknown"),
        ] {
            assert!(repo.find_user_file_attachment(conversation_id, attachment_id).unwrap().is_none());
        }
    }

    #[test]
    fn regeneration_replaces_the_assistant_and_its_old_tool_results() {
        let repository = repository();
        repository.upsert_conversation(conversation()).unwrap();
        let mut user = message("question", 1);
        user.role = "user".into();
        repository.upsert_message(user).unwrap();
        repository.upsert_message(message("reply", 2)).unwrap();
        repository.upsert_tool_call(ChatToolCallRecord {
            id: "old-tool".into(), message_id: "reply".into(), tool_name: "generate_image".into(),
            arguments_json: "{}".into(), result_json: Some("{}".into()), status: "completed".into(),
            created_at: 3, completed_at: Some(4),
        }).unwrap();
        let mut replacement = message("reply", 2);
        replacement.status = "streaming".into();
        replacement.generation_started_at = Some(20);
        replacement.content.clear();
        repository.replace_assistant_message(replacement.clone()).unwrap();
        assert!(repository.replace_assistant_message(replacement).is_err());
        let page = repository.list_messages(ChatMessageListOptions {
            conversation_id: "conversation-1".into(), before_created_at: None, before_id: None, limit: Some(10),
        }).unwrap();
        assert_eq!(page.messages.len(), 2);
        assert_eq!(page.messages[0].id, "question");
        assert_eq!(page.messages[1].id, "reply");
        assert_eq!(page.messages[1].created_at, 2);
        let updated_at: i64 = repository.conn.query_row(
            "SELECT updated_at FROM chat_conversations WHERE id = 'conversation-1'", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(updated_at, 20);
        assert!(page.messages[1].content.is_empty());
        assert!(page.messages[1].tool_calls.is_empty());
    }

    #[test]
    fn exposes_opening_user_requirement_without_changing_conversation_identity_or_title() {
        let repository = repository();
        repository.upsert_conversation(conversation()).unwrap();
        repository.upsert_message(message("assistant-first", 1)).unwrap();
        let mut first = message("user-first", 2);
        first.role = "user".into(); first.content = "Make a model. Preserve the holes.".into();
        repository.upsert_message(first).unwrap();
        let mut later = message("user-later", 3);
        later.role = "user".into(); later.content = "Another requirement".into();
        repository.upsert_message(later).unwrap();
        let items = repository.list_conversations(ChatConversationListOptions { limit: Some(10), ..Default::default() }).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "conversation-1");
        assert_eq!(items[0].title, conversation().title);
        assert_eq!(items[0].first_user_message.as_deref(), Some("Make a model. Preserve the holes."));
    }

    #[test]
    fn stores_and_pages_messages_with_attachments_and_tool_calls() {
        let repository = repository();
        repository
            .upsert_conversation(conversation())
            .expect("save conversation");
        repository
            .upsert_message(message("message-1", 10))
            .expect("save first message");
        repository
            .upsert_message(message("message-2", 20))
            .expect("save second message");
        repository
            .upsert_attachment(ChatAttachmentRecord {
                id: "attachment-1".to_string(),
                message_id: "message-2".to_string(),
                attachment_type: "image".to_string(),
                path: "C:/images/example.png".to_string(),
                thumbnail_path: None,
                mime_type: Some("image/png".to_string()),
                metadata_json: None,
                created_at: 21,
            })
            .expect("save attachment");
        repository
            .upsert_tool_call(ChatToolCallRecord {
                id: "tool-1".to_string(),
                message_id: "message-2".to_string(),
                tool_name: "search_assets".to_string(),
                arguments_json: "{\"query\":\"car\"}".to_string(),
                result_json: Some("{\"items\":[]}".to_string()),
                status: "completed".to_string(),
                created_at: 22,
                completed_at: Some(23),
            })
            .expect("save tool call");

        let page = repository
            .list_messages(ChatMessageListOptions {
                conversation_id: "conversation-1".to_string(),
                before_created_at: None,
                before_id: None,
                limit: Some(1),
            })
            .expect("load page");
        assert!(page.has_more);
        assert_eq!(page.messages.len(), 1);
        assert_eq!(page.messages[0].id, "message-2");
        assert_eq!(page.messages[0].attachments.len(), 1);
        assert_eq!(page.messages[0].tool_calls.len(), 1);
        assert_eq!(page.next_before_created_at, Some(20));
    }

    #[test]
    fn keyset_cursor_keeps_same_timestamp_messages_between_pages() {
        let repo = repository();
        repo.upsert_conversation(conversation()).unwrap();
        for id in ["message-a", "message-b", "message-c"] {
            repo.upsert_message(message(id, 100)).unwrap();
        }
        repo.upsert_message(message("message-before", 99)).unwrap();
        let first = repo
            .list_messages(ChatMessageListOptions {
                conversation_id: "conversation-1".into(),
                before_created_at: None,
                before_id: None,
                limit: Some(2),
            })
            .unwrap();
        assert!(first.has_more);
        assert_eq!(
            first
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["message-b", "message-c"]
        );
        assert_eq!(first.next_before_created_at, Some(100));
        assert_eq!(first.next_before_id.as_deref(), Some("message-b"));
        let second = repo
            .list_messages(ChatMessageListOptions {
                conversation_id: "conversation-1".into(),
                before_created_at: first.next_before_created_at,
                before_id: first.next_before_id,
                limit: Some(2),
            })
            .unwrap();
        assert!(!second.has_more);
        assert_eq!(
            second
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["message-before", "message-a"]
        );
        assert_eq!(second.next_before_created_at, Some(99));
        assert_eq!(second.next_before_id.as_deref(), Some("message-before"));
    }

    #[test]
    fn keyset_cursor_exhausts_many_tied_messages_without_skips_duplicates_or_cross_conversation_rows(
    ) {
        let repo = repository();
        repo.upsert_conversation(conversation()).unwrap();
        let mut other = conversation();
        other.id = "other".into();
        repo.upsert_conversation(other).unwrap();
        let expected = (0..207)
            .map(|i| format!("message-{i:03}"))
            .collect::<Vec<_>>();
        for (i, id) in expected.iter().enumerate() {
            repo.upsert_message(message(id, 100 + i as i64 / 103))
                .unwrap();
        }
        let mut foreign = message("foreign", 101);
        foreign.conversation_id = "other".into();
        repo.upsert_message(foreign).unwrap();
        let mut seen = Vec::new();
        let mut before_created_at = None;
        let mut before_id = None;
        for _ in 0..32 {
            let page = repo
                .list_messages(ChatMessageListOptions {
                    conversation_id: "conversation-1".into(),
                    before_created_at,
                    before_id,
                    limit: Some(17),
                })
                .unwrap();
            assert!(page
                .messages
                .windows(2)
                .all(|m| (m[0].created_at, &m[0].id) < (m[1].created_at, &m[1].id)));
            before_created_at = page.next_before_created_at;
            before_id = page.next_before_id;
            seen.extend(page.messages.into_iter().map(|m| m.id));
            if !page.has_more {
                break;
            }
        }
        seen.sort();
        assert_eq!(seen, expected);
        let empty = repo
            .list_messages(ChatMessageListOptions {
                conversation_id: "conversation-1".into(),
                before_created_at,
                before_id,
                limit: Some(17),
            })
            .unwrap();
        assert!(empty.messages.is_empty());
        assert!(!empty.has_more);
        assert_eq!(empty.next_before_created_at, None);
        assert_eq!(empty.next_before_id, None);
        let json = serde_json::to_value(empty).unwrap();
        assert!(json.get("nextBeforeId").is_none());
    }

    #[test]
    fn keyset_cursor_keeps_legacy_timestamp_only_semantics_and_camel_case_contract() {
        let repo = repository();
        repo.upsert_conversation(conversation()).unwrap();
        for id in ["a", "b"] {
            repo.upsert_message(message(id, 100)).unwrap();
        }
        repo.upsert_message(message("older", 99)).unwrap();
        let options: ChatMessageListOptions = serde_json::from_value(serde_json::json!({
            "conversationId": "conversation-1", "beforeCreatedAt": 100, "limit": 5,
        }))
        .unwrap();
        assert_eq!(options.before_id, None);
        let page = repo.list_messages(options).unwrap();
        assert_eq!(
            page.messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["older"]
        );
        let options: ChatMessageListOptions = serde_json::from_value(serde_json::json!({
            "conversationId": "conversation-1", "beforeCreatedAt": 100, "beforeId": "b", "limit": 5,
        }))
        .unwrap();
        let page = repo.list_messages(options).unwrap();
        assert_eq!(
            page.messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["older", "a"]
        );
        let json = serde_json::to_value(page).unwrap();
        assert_eq!(json["nextBeforeCreatedAt"], 99);
        assert_eq!(json["nextBeforeId"], "older");
        let options: ChatMessageListOptions = serde_json::from_value(serde_json::json!({
            "conversationId": "conversation-1", "beforeCreatedAt": 100, "beforeId": null,
        }))
        .unwrap();
        assert_eq!(options.before_id, None);
    }

    #[test]
    fn persists_reasoning_summary_steps_timing_and_usage_without_affecting_old_messages() {
        let repository = repository();
        repository
            .upsert_conversation(conversation())
            .expect("save conversation");
        let mut rich_message = message("message-rich", 30);
        rich_message.reasoning = Some("公开推理摘要".to_string());
        rich_message.reasoning_status = Some("completed".to_string());
        rich_message.thinking_steps = Some(vec![serde_json::json!({
            "id": "step-1",
            "type": "reasoning",
            "title": "分析问题",
            "status": "completed",
            "startedAt": 30,
            "completedAt": 35
        })]);
        rich_message.dsh_turn_id = Some("dsh-turn-fixture".into());
        rich_message.vision_generated_ids = vec!["keyboard".into(), "package".into()];
        rich_message.generation_started_at = Some(30);
        rich_message.generation_completed_at = Some(40);
        rich_message.reasoning_started_at = Some(30);
        rich_message.reasoning_completed_at = Some(35);
        rich_message.usage = Some(serde_json::json!({ "outputTokens": 12 }));
        repository
            .upsert_message(rich_message)
            .expect("save message metadata");
        repository
            .upsert_message(message("message-old", 20))
            .expect("save legacy-compatible message");

        let page = repository
            .list_messages(ChatMessageListOptions {
                conversation_id: "conversation-1".to_string(),
                before_created_at: None,
                before_id: None,
                limit: Some(10),
            })
            .expect("load messages");
        let restored = page
            .messages
            .iter()
            .find(|value| value.id == "message-rich")
            .expect("rich message exists");
        assert_eq!(restored.reasoning.as_deref(), Some("公开推理摘要"));
        assert_eq!(restored.dsh_turn_id.as_deref(), Some("dsh-turn-fixture"));
        assert_eq!(restored.thinking_steps.as_ref().map(Vec::len), Some(1));
        assert_eq!(restored.generation_completed_at, Some(40));
        assert_eq!(
            restored.usage,
            Some(serde_json::json!({ "outputTokens": 12 }))
        );
        let old = page
            .messages
            .iter()
            .find(|value| value.id == "message-old")
            .expect("old message exists");
        assert!(old.reasoning.is_none());
        assert!(old.thinking_steps.is_none());
    }

    #[test]
    fn searches_conversations_and_persists_summaries() {
        let repository = repository();
        repository
            .upsert_conversation(conversation())
            .expect("save conversation");
        let matches = repository
            .list_conversations(ChatConversationListOptions {
                search: Some("通用".to_string()),
                archived: Some(false),
                limit: Some(10),
                offset: Some(0),
                ..Default::default()
            })
            .expect("search conversations");
        assert_eq!(matches.len(), 1);

        repository
            .upsert_summary(ChatSummaryRecord {
                conversation_id: "conversation-1".to_string(),
                summary: "用户偏好简洁回答".to_string(),
                interrupted_search_sources: Vec::new(),
                through_message_id: Some("message-8".to_string()),
                updated_at: 30,
            })
            .expect("save summary");
        let summary = repository
            .get_summary("conversation-1")
            .expect("load summary")
            .expect("summary exists");
        assert_eq!(summary.through_message_id.as_deref(), Some("message-8"));
    }
}

#[cfg(test)]
mod design_memory_lifecycle_tests {
    use super::*;
    use crate::commands::design_memory::ensure_memory_schema;

    fn repository() -> ChatRepository {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        crate::db::schema::ensure_schema(&conn).unwrap();
        ChatRepository::new(conn)
    }

    fn conversation(id: &str) -> ChatConversationRecord {
        ChatConversationRecord {
            id: id.into(),
            title: "synthetic".into(),
            first_user_message: None,
            model: "test".into(),
            created_at: 1,
            updated_at: 1,
            archived: false,
        }
    }

    fn seed_memory(conn: &Connection, id: &str) {
        ensure_memory_schema(conn).unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO design_memory_sources(kind,source_id) VALUES ('chat-design',?1)",
            params![id],
        )
        .unwrap();
        conn.execute("INSERT INTO design_memory_records(id,kind,source_id,scope,title,content,tags_json,evidence,attribution_json,created_at,updated_at) VALUES (?1,'chat-design',?2,'global','synthetic','synthetic memory','[]','synthetic','{}',1,1)", params![format!("memory-{id}"), id]).unwrap();
    }

    fn source(conn: &Connection, id: &str) -> Option<(i64, bool)> {
        conn.query_row("SELECT revision,deleted FROM design_memory_sources WHERE kind='chat-design' AND source_id=?1", params![id], |r| Ok((r.get(0)?,r.get(1)?))).optional().unwrap()
    }

    fn memories(conn: &Connection, id: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM design_memory_records WHERE kind='chat-design' AND source_id=?1",
            params![id],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn design_memory_hard_delete_cascades_originals_and_invalidates_only_its_memory() {
        let repo = repository();
        for id in ["a", "b"] {
            repo.upsert_conversation(conversation(id)).unwrap();
            seed_memory(&repo.conn, id);
        }
        repo.conn.execute_batch("INSERT INTO chat_messages(id,conversation_id,role,content,status,created_at) VALUES ('message','a','user','synthetic','completed',1);
            INSERT INTO chat_attachments(id,message_id,type,path,created_at) VALUES ('attachment','message','image','synthetic',1);
            INSERT INTO chat_tool_calls(id,message_id,tool_name,arguments_json,status,created_at) VALUES ('tool','message','test','{}','completed',1);
            INSERT INTO chat_summaries(conversation_id,summary,updated_at) VALUES ('a','synthetic',1);").unwrap();
        assert!(repo.delete_conversation("a").unwrap());
        assert_eq!(repo.conversation_count().unwrap(), 1);
        for table in [
            "chat_messages",
            "chat_attachments",
            "chat_tool_calls",
            "chat_summaries",
        ] {
            let count: i64 = repo
                .conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 0, "{table} should cascade");
        }
        assert_eq!(source(&repo.conn, "a"), Some((1, true)));
        assert_eq!(memories(&repo.conn, "a"), 0);
        assert_eq!(memories(&repo.conn, "b"), 1);
        assert_eq!(source(&repo.conn, "b"), Some((0, false)));
    }

    #[test]
    fn design_memory_delete_without_prior_memory_blocks_late_jobs_and_noops_do_not_mutate() {
        let repo = repository();
        repo.conn
            .execute(
                "INSERT INTO chat_conversations VALUES ('a','synthetic','test',1,1,0,'test-account')",
                [],
            )
            .unwrap();
        assert!(repo.delete_conversation("a").unwrap());
        assert_eq!(source(&repo.conn, "a"), Some((1, true)));
        assert!(!repo.delete_conversation("a").unwrap());
        assert!(!repo.delete_conversation("missing").unwrap());
        assert_eq!(source(&repo.conn, "a"), Some((1, true)));
        assert_eq!(source(&repo.conn, "missing"), None);
    }

    #[test]
    fn design_memory_original_delete_failure_keeps_memory() {
        let repo = repository();
        repo.upsert_conversation(conversation("a")).unwrap();
        seed_memory(&repo.conn, "a");
        repo.conn.execute_batch("CREATE TRIGGER fail_original BEFORE DELETE ON chat_conversations BEGIN SELECT RAISE(ABORT,'synthetic original failure'); END;").unwrap();
        assert!(repo.delete_conversation("a").is_err());
        assert_eq!(repo.conversation_count().unwrap(), 1);
        assert_eq!(memories(&repo.conn, "a"), 1);
        assert_eq!(source(&repo.conn, "a"), Some((0, false)));
    }

    #[test]
    fn design_memory_invalidation_failure_rolls_hard_delete_and_cascades_back() {
        let repo = repository();
        repo.upsert_conversation(conversation("a")).unwrap();
        seed_memory(&repo.conn, "a");
        repo.conn.execute_batch("INSERT INTO chat_messages(id,conversation_id,role,content,status,created_at) VALUES ('message','a','user','synthetic','completed',1);
            CREATE TRIGGER fail_memory BEFORE DELETE ON design_memory_records BEGIN SELECT RAISE(ABORT,'synthetic memory failure'); END;").unwrap();
        assert!(repo.delete_conversation("a").is_err());
        assert_eq!(repo.conversation_count().unwrap(), 1);
        let count: i64 = repo
            .conn
            .query_row("SELECT COUNT(*) FROM chat_messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(memories(&repo.conn, "a"), 1);
        assert_eq!(source(&repo.conn, "a"), Some((0, false)));
    }

    #[test]
    fn design_memory_failed_commit_rolls_hard_delete_and_invalidation_back() {
        let repo = repository();
        repo.upsert_conversation(conversation("a")).unwrap();
        seed_memory(&repo.conn, "a");
        repo.conn.execute_batch("CREATE TABLE synthetic_parent(id INTEGER PRIMARY KEY);
            CREATE TABLE synthetic_commit_guard(id INTEGER REFERENCES synthetic_parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER fail_commit AFTER DELETE ON chat_conversations BEGIN INSERT INTO synthetic_commit_guard VALUES (1); END;").unwrap();
        assert!(repo.delete_conversation("a").is_err());
        assert_eq!(repo.conversation_count().unwrap(), 1);
        assert_eq!(memories(&repo.conn, "a"), 1);
        assert_eq!(source(&repo.conn, "a"), Some((0, false)));
        assert!(repo.conn.is_autocommit());
    }

    #[test]
    fn design_memory_recreate_allows_new_jobs_but_never_restores_old_memory_or_user_tombstones() {
        let repo = repository();
        repo.upsert_conversation(conversation("a")).unwrap();
        seed_memory(&repo.conn, "a");
        repo.conn.execute("INSERT INTO design_memory_tombstones(id,kind,source_id) VALUES ('user-deleted','chat-design','a')", []).unwrap();
        repo.delete_conversation("a").unwrap();
        repo.upsert_conversation(conversation("a")).unwrap();
        assert_eq!(source(&repo.conn, "a"), Some((2, false)));
        assert_eq!(memories(&repo.conn, "a"), 0);
        let count: i64 = repo
            .conn
            .query_row("SELECT COUNT(*) FROM design_memory_tombstones", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);
        let mut archived = conversation("a");
        archived.archived = true;
        repo.upsert_conversation(archived).unwrap();
        assert_eq!(source(&repo.conn, "a"), Some((2, false)));
    }

    #[test]
    fn design_memory_restore_failure_rolls_conversation_creation_back() {
        let repo = repository();
        repo.upsert_conversation(conversation("a")).unwrap();
        repo.delete_conversation("a").unwrap();
        repo.conn.execute_batch("CREATE TRIGGER fail_restore BEFORE UPDATE OF deleted ON design_memory_sources WHEN NEW.deleted=0 BEGIN SELECT RAISE(ABORT,'synthetic restore failure'); END;").unwrap();
        assert!(repo.upsert_conversation(conversation("a")).is_err());
        assert_eq!(repo.conversation_count().unwrap(), 0);
        assert_eq!(source(&repo.conn, "a"), Some((1, true)));
    }

    #[test]
    fn design_memory_legacy_reimport_restores_source_without_old_memory() {
        let mut repo = repository();
        repo.upsert_conversation(conversation("a")).unwrap();
        seed_memory(&repo.conn, "a");
        repo.delete_conversation("a").unwrap();
        assert_eq!(repo.migrate_legacy(LegacyChatMigrationPayload {
            device_wide: false,
            conversations: vec![serde_json::json!({"id":"a","title":"synthetic","messages":[{"id":"legacy","role":"user","content":"synthetic"}]})],
            default_model: Some("test".into()),
        }).unwrap(), 1);
        assert_eq!(source(&repo.conn, "a"), Some((2, false)));
        assert_eq!(memories(&repo.conn, "a"), 0);
    }

    #[test]
    fn design_memory_failed_legacy_reimport_rolls_source_and_conversation_back() {
        let mut repo = repository();
        repo.upsert_conversation(conversation("a")).unwrap();
        repo.delete_conversation("a").unwrap();
        repo.conn.execute_batch("CREATE TRIGGER fail_legacy BEFORE INSERT ON chat_messages BEGIN SELECT RAISE(ABORT,'synthetic message failure'); END;").unwrap();
        assert!(repo
            .migrate_legacy(LegacyChatMigrationPayload {
                device_wide: false,
                conversations: vec![
                    serde_json::json!({"id":"a","messages":[{"role":"user","content":"synthetic"}]})
                ],
                default_model: Some("test".into()),
            })
            .is_err());
        assert_eq!(repo.conversation_count().unwrap(), 0);
        assert_eq!(source(&repo.conn, "a"), Some((1, true)));
        assert!(repo.conn.is_autocommit());
    }
}
