use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tauri_plugin_fs::FsExt;

fn components(path: &Path) -> Vec<&str> {
    path.iter().filter_map(|part| part.to_str()).collect()
}

fn owned_source(path: &Path, roots: &[PathBuf], office: &Path, session: &str) -> bool {
    let scope = hex::encode(Sha256::digest(session.as_bytes()));
    let office_file = |parts: &[&str]| {
        matches!(parts, [owner, tail @ ..]
        if *owner == scope && super::preview::is_office_name(tail))
    };
    if let Ok(parts) = path.strip_prefix(office) {
        return office_file(&components(parts));
    }
    // Nested registered roots belong to the most specific delivery directory.
    let Some(relative) = roots
        .iter()
        .filter_map(|root| path.strip_prefix(root).ok())
        .min_by_key(|p| p.components().count())
    else {
        return false;
    };
    let generated_name = |file: &str| {
        super::preview::is_generated_name(
            file.strip_prefix("file-")
                .or_else(|| file.strip_prefix("prototype-"))
                .unwrap_or(file),
        )
    };
    match components(relative).as_slice() {
        ["session-files", owner, file] => *owner == scope && generated_name(file),
        ["office", tail @ ..] => office_file(tail),
        ["forma", owner, model, rev, "scene.glb" | "preview.png" | "scene.forma"] => {
            *owner == scope && model.starts_with("model-") && rev.starts_with("rev-")
        }
        [owner, file] => *owner == session && generated_name(file),
        // Official MCP exports go directly under the bound workspace. Only
        // the published, random 3DM filename is a delivery, never working.3dm.
        [owner, "rhino-official", workspace, file] => {
            let valid_component = |value: &str| {
                !value.is_empty()
                    && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            };
            *owner == session
                && relative.components().count() == 4
                && valid_component(owner)
                && workspace.len() <= 128
                && valid_component(workspace)
                && file.strip_suffix(".3dm").is_some_and(|stem| {
                    stem.len() == 32
                        && stem.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
        }
        [owner, "rhino", _, tail @ ..] if *owner == session => {
            matches!(tail, [_] | [_, _])
                && path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("3dm"))
                && path
                    .file_name()
                    .is_some_and(|name| !name.eq_ignore_ascii_case("working.3dm"))
        }
        _ => false,
    }
}

fn historical_receipt(connection: &rusqlite::Connection, session: &str, path: &Path) -> Result<bool, String> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_messages m JOIN chat_tool_calls t ON t.message_id=m.id
           JOIN json_each(CASE WHEN json_valid(t.result_json) THEN t.result_json ELSE '{}' END, '$.files') f
           WHERE m.conversation_id=?1 AND m.role='assistant' AND t.status='completed'
             AND t.tool_name IN ('create_file','create_ui_prototype','create_layered_psd')
             AND f.type='object' AND replace(json_extract(f.value,'$.path'), '/', char(92))=?2)",
        rusqlite::params![session, path.to_string_lossy().replace('/', r"\")], |row| row.get(0)
    ).map_err(|e| e.to_string())
}

fn local_spelling(path: PathBuf) -> Result<PathBuf,String> {
    #[cfg(windows)]
    { super::preview::paths::absolute(&path) }
    #[cfg(not(windows))]
    { Ok(path) }
}

#[cfg(test)]
fn copy_for_session(
    roots: &[PathBuf],
    office: &Path,
    session: &str,
    source_path: &Path,
    destination: &Path,
    has_receipt: impl FnOnce() -> Result<bool, String>,
) -> Result<(), String> {
    copy_for_session_with_native(roots,office,session,source_path,destination,has_receipt,None,||true)
}

fn copy_for_session_with_native(
    roots: &[PathBuf], office: &Path, session: &str, source_path: &Path, destination: &Path,
    has_receipt: impl FnOnce() -> Result<bool,String>, native_source: Option<&Path>,
    account_current: impl Fn() -> bool,
) -> Result<(),String> {
    #[cfg(windows)]
    let held = super::preview::paths::lock_directories(source_path.parent().ok_or("生成文件路径无效")?,false)?;
    #[cfg(not(windows))]
    let held: Vec<std::fs::File> = Vec::new();
    let source = local_spelling(fs::canonicalize(source_path).map_err(|e| format!("生成文件不存在：{e}"))?)?;
    let existing: Vec<_> = roots
        .iter()
        .filter_map(|root| {
            #[cfg(windows)]
            let _parents = super::preview::paths::lock_directories(root, false).ok()?;
            fs::canonicalize(root).ok().and_then(|root|local_spelling(root).ok())
        })
        .collect();
    let office = local_spelling(fs::canonicalize(office).unwrap_or_else(|_| office.to_owned()))?;
    let native = native_source.and_then(|expected| fs::canonicalize(expected).ok())
        .and_then(|expected| local_spelling(expected).ok()).is_some_and(|expected| expected == source);
    if !native && !owned_source(&source, &existing, &office, session) {
        // Pre-scope releases truncated or sanitized some session directory names.
        // Recover only a directly stored file also named in this session's completed receipt.
        let legacy = [
            super::sanitize_component(session, "conversation", 80),
            crate::commands::chat_prototypes::safe_name(session, "conversation"),
        ];
        let same_folder = source.parent().is_some_and(|dir| {
            existing
                .iter()
                .any(|root| legacy.iter().any(|name| root.join(name) == dir))
        });
        if !same_folder || !has_receipt()? {
            return Err("只能另存当前对话生成的文件。".into());
        }
    }
    // Open the original spelling as well: canonicalizing must never turn a
    // symlink into an otherwise authorized legacy target and bypass link checks.
    let mut input = super::preview::paths::open_result_file(source_path)?;
    // The ordinary source file is now pinned without write/delete sharing.
    // Release ancestor directory locks before an explicitly selected Save As
    // target is published in a shared ancestor (Windows otherwise denies rename).
    drop(held);
    if !account_current() { return Err("钱包账户已切换，文件另存已停止".into()); }
    let target = crate::commands::chat_forma_model::save_as::save_path(roots, destination)?;
    if fs::canonicalize(&target).ok().and_then(|path|local_spelling(path).ok()).as_ref() == Some(&source) {
        return Ok(());
    }
    let mut output = tempfile::NamedTempFile::new_in(target.parent().ok_or("另存位置无效")?)
        .map_err(|e| e.to_string())?;
    io::copy(&mut input, output.as_file_mut())
        .and_then(|_| output.as_file().sync_all())
        .map_err(|e| format!("另存文件失败：{e}"))?;
    if !account_current() { return Err("钱包账户已切换，文件另存已停止".into()); }
    output
        .persist(target)
        .map_err(|e| format!("另存文件失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn chat_copy_generated_file(
    window: tauri::WebviewWindow,
    app_handle: tauri::AppHandle,
    conversation_id: String,
    source_path: PathBuf,
    destination_path: PathBuf,
) -> Result<PathBuf, String> {
    crate::agent::desktop_harness::validate_session(&window, &conversation_id)?;
    if !window.fs_scope().is_allowed(&destination_path) {
        return Err("请通过另存为对话框选择保存位置。".into());
    }
    // Offline copies still require a matching cached owner. Native receipts
    // additionally require a currently authenticated account.
    let admitted_account = crate::commands::license::cached_cloud_account_key()
        .ok_or("请登录文件所属账号后另存。")?;
    let account = crate::agent::desktop_harness::automation_account_key(&app_handle).await.ok();
    let owner = admitted_account.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = super::open_owned_chat(&app_handle, &conversation_id, &owner)?;
        let roots = crate::result_storage::chat_roots(&app_handle)?;
        let office = crate::get_user_data_dir(&app_handle).join("harness/local-features/office");
        let native = account.as_ref().map(|account|super::native_delivery::authorized(
            &app_handle,&source_path,account,&conversation_id,&roots,&office)).transpose()?.flatten();
        copy_for_session_with_native(
            &roots,
            &office,
            &conversation_id,
            &source_path,
            &destination_path,
            || historical_receipt(&conn, &conversation_id, &source_path),
            native.as_deref(),
            || crate::commands::license::cached_cloud_account_key_matches(&owner),
        )?;
        Ok(destination_path)
    })
    .await
    .map_err(|e| e.to_string())?;
    if !crate::commands::license::cached_cloud_account_key_matches(&admitted_account) {
        return Err("钱包账户已切换，请在原账户核对另存结果".into());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn account_bound_native_snapshots_copy_exactly_but_wrong_scope_links_and_account_changes_fail() {
        use std::cell::Cell;
        let temp = tempfile::tempdir().unwrap();
        let roots = [temp.path().join("results")];
        let office = temp.path().join("private-office");
        let account = "a".repeat(64);
        let scope = super::super::native_delivery::scope(&account,"chat-a").unwrap();
        let source = roots[0].join("office").join(scope).join("artifact-Ab3tY0/0ec8e906-aeba-4e1f-9cf3-81ea095d3342/result.vendor");
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source,b"actual binary \0bytes").unwrap();
        let owned = super::super::native_delivery::candidate(&source,&account,"chat-a",&roots,&office).unwrap().unwrap();
        let target = temp.path().join("selected.bin");
        copy_for_session_with_native(&roots,&office,"chat-a",&source,&target,||Ok(false),Some(&owned),||true).unwrap();
        assert_eq!(fs::read(&target).unwrap(),fs::read(&source).unwrap());
        let alias = source.with_file_name("RESULT.VENDOR");
        copy_for_session_with_native(&roots,&office,"chat-a",&alias,&target,||Ok(false),Some(&alias),||true).unwrap();
        assert!(copy_for_session_with_native(&roots,&office,"chat-a",&source,&target,||Ok(false),None,||true).is_err());
        fs::write(&target,b"existing selected destination").unwrap();
        let checks = Cell::new(0);
        assert!(copy_for_session_with_native(&roots,&office,"chat-a",&source,&target,||Ok(false),Some(&owned),||{
            let value = checks.get(); checks.set(value+1); value == 0
        }).is_err());
        assert_eq!(fs::read(&target).unwrap(),b"existing selected destination");
        copy_for_session_with_native(&roots,&office,"chat-a",&source,&source,||Ok(false),Some(&owned),||true).unwrap();
        fs::hard_link(&source,temp.path().join("linked.bin")).unwrap();
        assert!(copy_for_session_with_native(&roots,&office,"chat-a",&source,&target,||Ok(false),Some(&owned),||true).is_err());
    }

    #[test]
    fn official_rhino_copy_accepts_only_the_sessions_published_archive() {
        let temp = tempfile::tempdir().unwrap();
        let roots = [temp.path().join("chat")];
        let office = temp.path().join("office");
        let destination = temp.path().join("selected.3dm");
        let owner = "chat-1";
        let folder = roots[0].join(owner).join("rhino-official");
        let id = "0123456789abcdef0123456789abcdef";
        let source = folder.join(format!("draft_A-1/{id}.3dm"));
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source, b"published model").unwrap();
        copy_for_session(&roots, &office, owner, &source, &destination, || Ok(false)).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"published model");
        assert!(copy_for_session(&roots, &office, "chat-2", &source, &destination, || Ok(true)).is_err());
        for path in [
            format!("{id}.3dm"),
            format!("draft/extra/{id}.3dm"),
            format!("draft.invalid/{id}.3dm"),
            format!("draft/{id}.png"),
            format!("draft/{id}.3dm.exe"),
            format!("draft/{id}0.3dm"),
            "draft/0123456789abcdef0123456789abcdeg.3dm".into(),
            "draft/working.3dm".into(),
        ] {
            let invalid = folder.join(path);
            fs::create_dir_all(invalid.parent().unwrap()).unwrap();
            fs::write(&invalid, b"not a published model").unwrap();
            assert!(copy_for_session(&roots, &office, owner, &invalid, &destination, || Ok(true)).is_err());
        }
        assert_eq!(fs::read(destination).unwrap(), b"published model");
    }

    #[test]
    fn current_and_historical_files_copy_only_with_matching_session() {
        let temp = tempfile::tempdir().unwrap();
        let roots = [temp.path().join("new/chat"), temp.path().join("old/chat")];
        let office = temp.path().join("legacy-office");
        let dest = temp.path().join("out");
        let owner = "test-owner";
        let scope = hex::encode(Sha256::digest(owner.as_bytes()));
        let name = "1234567890123-1234abcd-plan.svg";
        let office_file = "artifact-Ab3tY0/0ec8e906-aeba-4e1f-9cf3-81ea095d3342/plan.pdf";
        for file in [
            roots[0].join(owner).join(name),
            roots[1].join(owner).join(name),
            roots[0].join("office").join(&scope).join(office_file),
            office.join(&scope).join(office_file),
            roots[1]
                .join(owner)
                .join("rhino/workspace/bundle/model.3dm"),
        ] {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, b"synthetic result").unwrap();
            assert!(
                copy_for_session(&roots, &office, "another-owner", &file, &dest, || Ok(false))
                    .is_err()
            );
            copy_for_session(&roots, &office, owner, &file, &dest, || Ok(false)).unwrap();
            assert_eq!(fs::read(&dest).unwrap(), b"synthetic result");
        }
        let long = "long-".repeat(25);
        let old = roots[1]
            .join(super::super::sanitize_component(&long, "conversation", 80))
            .join(name);
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        fs::write(&old, b"legacy").unwrap();
        assert!(copy_for_session(&roots, &office, &long, &old, &dest, || Ok(false)).is_err());
        copy_for_session(&roots, &office, &long, &old, &dest, || Ok(true)).unwrap();
        assert_eq!(fs::read(dest).unwrap(), b"legacy");
        assert_ne!(
            super::super::conversation_directory(&long),
            super::super::conversation_directory(&long.to_uppercase())
        );
    }
}
