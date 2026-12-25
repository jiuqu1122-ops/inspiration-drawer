use super::ChatRepository;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};

const OWNER: &str = "chat_unassigned_owner_v1";
const DEVICE_IMPORT: &str = "chat_device_local_storage_import_v1";

fn pending(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM migrations WHERE id=?1 AND status='success')
            OR EXISTS(SELECT 1 FROM chat_conversations WHERE account_key IS NULL OR account_key='')",
        [OWNER], |row| row.get(0),
    )
}

// Persist the first authenticated account and bind the rows in one transaction.
// The marker also covers older installations that only have WebView storage.
fn assign(db: &Connection, account: &str) -> rusqlite::Result<usize> {
    if account.trim().is_empty() {
        return Err(rusqlite::Error::InvalidParameterName("account".into()));
    }
    if !pending(db)? {
        return Ok(0);
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT OR IGNORE INTO migrations(id,version,name,status,started_at,finished_at)
         VALUES (?1,1,?2,'success',?3,?3)",
        params![OWNER, account, crate::current_time_millis()],
    )?;
    let owner: String = tx.query_row(
        "SELECT name FROM migrations WHERE id=?1 AND status='success' AND length(name)>0",
        [OWNER],
        |row| row.get(0),
    )?;
    let changed = tx.execute(
        "UPDATE chat_conversations SET account_key=?1 WHERE account_key IS NULL OR account_key=''",
        [&owner],
    )?;
    tx.commit()?;
    Ok(changed)
}

pub(crate) fn assign_upgrade_history(app: &tauri::AppHandle, account: &str) -> Result<(), String> {
    // Called under the login lock. Do not construct a repository that re-reads the token.
    let conn = crate::db::connection::open_connection(app)?;
    assign(&conn, account)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

impl ChatRepository {
    pub(crate) fn history_upgrade_pending(&self) -> Result<bool, String> {
        pending(&self.conn).map_err(|e| e.to_string())
    }

    pub(crate) fn assign_legacy_history(&self) -> Result<usize, String> {
        assign(&self.conn, self.owner()?).map_err(|e| e.to_string())
    }
}

// The marker is part of the import transaction, so a failed copy can be retried.
pub(super) fn begin_device_import(tx: &Transaction<'_>, account: &str) -> rusqlite::Result<bool> {
    tx.execute(
        "INSERT OR IGNORE INTO migrations(id,version,name,status,started_at,finished_at)
         SELECT ?1,1,'chat_device_local_storage','success',?2,?2
         WHERE EXISTS(SELECT 1 FROM migrations WHERE id=?3 AND name=?4 AND status='success')",
        params![DEVICE_IMPORT, crate::current_time_millis(), OWNER, account],
    )
    .map(|count| count == 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repositories::chat_repository::LegacyChatMigrationPayload;

    fn fixture() -> ChatRepository {
        let db = Connection::open_in_memory().unwrap();
        crate::db::schema::ensure_schema(&db).unwrap();
        db.execute_batch(
            "INSERT INTO chat_conversations(id,title,model,created_at,updated_at,archived,account_key)
             VALUES ('a','first','m',1,2,0,NULL),('b','archived','m',3,4,1,''),
                    ('c','other','m',5,6,0,'other'),('d','current','m',7,8,0,'first');"
        ).unwrap();
        let mut repo = ChatRepository::new(db);
        repo.account = Some("first".into());
        repo
    }

    #[test]
    fn signed_in_account_gets_all_unassigned_rows_once() {
        let mut repo = fixture();
        repo.account = None;
        assert!(repo.assign_legacy_history().is_err());
        assert!(repo.history_upgrade_pending().unwrap());
        repo.account = Some("first".into());
        assert_eq!(repo.assign_legacy_history().unwrap(), 2);
        assert!(!repo.history_upgrade_pending().unwrap());
        assert_eq!(repo.conversation_count().unwrap(), 3);
        assert!(repo.get_conversation("b").unwrap().unwrap().archived);
        assert_eq!(repo.assign_legacy_history().unwrap(), 0);
        repo.account = Some("other".into());
        assert_eq!(repo.assign_legacy_history().unwrap(), 0);
        assert_eq!(repo.conversation_count().unwrap(), 1);
        assert!(repo.get_conversation("a").unwrap().is_none());
        assert!(repo.get_conversation("c").unwrap().is_some());
    }

    #[test]
    fn failed_upgrade_does_not_record_partial_success() {
        let repo = fixture();
        repo.conn
            .execute_batch(
                "CREATE TRIGGER reject_upgrade BEFORE UPDATE ON chat_conversations
            WHEN OLD.id='b' BEGIN SELECT RAISE(ABORT,'unavailable'); END;",
            )
            .unwrap();
        assert!(repo.assign_legacy_history().is_err());
        assert_eq!(repo.conversation_count().unwrap(), 1);
        assert_eq!(
            repo.conn
                .query_row(
                    "SELECT count(*) FROM migrations WHERE id=?1",
                    [OWNER],
                    |r| r.get::<_, usize>(0)
                )
                .unwrap(),
            0
        );
        repo.conn
            .execute_batch("DROP TRIGGER reject_upgrade")
            .unwrap();
        assert_eq!(repo.assign_legacy_history().unwrap(), 2);
    }

    #[test]
    fn old_device_storage_is_merged_once_for_the_same_owner() {
        let mut repo = fixture();
        let payload = LegacyChatMigrationPayload {
            device_wide: true,
            default_model: None,
            conversations: vec![
                serde_json::json!({"id":"a","title":"duplicate"}),
                serde_json::json!({"id":"c","title":"other account"}),
                serde_json::json!({"id":"e","title":"from device","messages":[{"role":"user","content":"hello"}]}),
            ],
        };
        repo.assign_legacy_history().unwrap();
        repo.account = Some("other".into());
        assert_eq!(repo.migrate_legacy(payload.clone()).unwrap(), 0);
        repo.account = Some("first".into());
        repo.conn
            .execute_batch(
                "CREATE TRIGGER reject_import BEFORE INSERT ON chat_messages
            BEGIN SELECT RAISE(ABORT,'unavailable'); END;",
            )
            .unwrap();
        assert!(repo.migrate_legacy(payload.clone()).is_err());
        assert!(repo.get_conversation("e").unwrap().is_none());
        repo.conn
            .execute_batch("DROP TRIGGER reject_import")
            .unwrap();
        assert_eq!(repo.migrate_legacy(payload.clone()).unwrap(), 1);
        assert_eq!(repo.get_conversation("a").unwrap().unwrap().title, "first");
        assert!(repo.get_conversation("c").unwrap().is_none());
        assert!(repo.delete_conversation("e").unwrap());
        assert_eq!(repo.migrate_legacy(payload).unwrap(), 0);
        assert!(repo.get_conversation("e").unwrap().is_none());
    }

    #[test]
    #[ignore = "requires a self-contained pre-upgrade SQLite snapshot"]
    fn rehearse_history_upgrade_on_copy() {
        let backup = std::path::PathBuf::from(std::env::var_os("CHAT_UPGRADE_SNAPSHOT").unwrap());
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("upgrade.db");
        std::fs::copy(&backup, &path).unwrap();
        let open_started = std::time::Instant::now();
        let db = Connection::open(&path).unwrap();
        db.pragma_update(None, "foreign_keys", "ON").unwrap();
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
        db.pragma_update(None, "synchronous", "NORMAL").unwrap();
        crate::db::schema::ensure_schema(&db).unwrap();
        let opened = open_started.elapsed();
        let first = db.query_row("SELECT account_key FROM chat_conversations WHERE account_key IS NOT NULL AND account_key<>'' ORDER BY account_key LIMIT 1",
            [], |row| row.get::<_,String>(0)).unwrap_or_else(|_|"fixture-first".into());
        let scalar = |sql: &str| db.query_row(sql, [], |r| r.get::<_, usize>(0)).unwrap();
        let total = scalar("SELECT count(*) FROM chat_conversations");
        let old = scalar(
            "SELECT count(*) FROM chat_conversations WHERE account_key IS NULL OR account_key=''",
        );
        assert!(old > 0);
        db.execute_batch(
            "CREATE TEMP TABLE original_messages AS SELECT * FROM chat_messages;
            CREATE TEMP TABLE previous AS SELECT * FROM chat_conversations;",
        )
        .unwrap();
        let started = std::time::Instant::now();
        assert_eq!(assign(&db, &first).unwrap(), old);
        let assigned = started.elapsed();
        println!("Open and schema {opened:?}, assign {assigned:?}");
        assert_eq!(assign(&db, "fixture-second").unwrap(), 0);
        assert_eq!(scalar("SELECT count(*) FROM chat_conversations"), total);
        assert_eq!(scalar("SELECT count(*) FROM (SELECT * FROM original_messages EXCEPT SELECT * FROM chat_messages)"),0);
        assert_eq!(scalar("SELECT count(*) FROM (SELECT * FROM chat_messages EXCEPT SELECT * FROM original_messages)"),0);
        assert_eq!(scalar("SELECT count(*) FROM (SELECT * FROM previous WHERE account_key IS NOT NULL AND account_key<>'' EXCEPT SELECT * FROM chat_conversations)"),0);
        assert_eq!(db.query_row("SELECT count(*) FROM previous p JOIN chat_conversations c ON c.id=p.id
            WHERE (p.account_key IS NULL OR p.account_key='') AND c.account_key=?1 AND p.archived=c.archived AND p.updated_at=c.updated_at",
            [&first], |r| r.get::<_,usize>(0)).unwrap(),old);
        let messages = scalar("SELECT count(*) FROM chat_messages");
        drop(db);
        let again = Connection::open(path).unwrap();
        assert_eq!(assign(&again, "fixture-second").unwrap(), 0);
        assert!(!pending(&again).unwrap());
        println!("Upgrade copy: total={total}, automatic={old}, already owned={}, unchanged messages={messages}",total-old);
    }
}
