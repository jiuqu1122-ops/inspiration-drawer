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

fn historical_receipt(app: &tauri::AppHandle, session: &str, path: &Path) -> Result<bool, String> {
    let connection = crate::db::connection::open_connection(app)?;
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_messages m JOIN chat_tool_calls t ON t.message_id=m.id
           JOIN json_each(CASE WHEN json_valid(t.result_json) THEN t.result_json ELSE '{}' END, '$.files') f
           WHERE m.conversation_id=?1 AND m.role='assistant' AND t.status='completed'
             AND t.tool_name IN ('create_file','create_ui_prototype','create_layered_psd')
             AND f.type='object' AND replace(json_extract(f.value,'$.path'), '/', char(92))=?2)",
        rusqlite::params![session, path.to_string_lossy().replace('/', r"\")], |row| row.get(0)
    ).map_err(|e| e.to_string())
}

fn copy_for_session(
    roots: &[PathBuf],
    office: &Path,
    session: &str,
    source_path: &Path,
    destination: &Path,
    has_receipt: impl FnOnce() -> Result<bool, String>,
) -> Result<(), String> {
    let source = fs::canonicalize(source_path).map_err(|e| format!("生成文件不存在：{e}"))?;
    let existing: Vec<_> = roots
        .iter()
        .filter_map(|root| {
            #[cfg(windows)]
            let _parents = super::preview::paths::lock_directories(root, false).ok()?;
            fs::canonicalize(root).ok()
        })
        .collect();
    let office = fs::canonicalize(office).unwrap_or_else(|_| office.to_owned());
    if !owned_source(&source, &existing, &office, session) {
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
    let mut input = super::preview::paths::open_result_file(&source)?;
    let target = crate::commands::chat_forma_model::save_as::save_path(roots, destination)?;
    if fs::canonicalize(&target).ok().as_ref() == Some(&source) {
        return Ok(());
    }
    let mut output = tempfile::NamedTempFile::new_in(target.parent().ok_or("另存位置无效")?)
        .map_err(|e| e.to_string())?;
    io::copy(&mut input, output.as_file_mut())
        .and_then(|_| output.as_file().sync_all())
        .map_err(|e| format!("另存文件失败：{e}"))?;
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
    tauri::async_runtime::spawn_blocking(move || {
        let roots = crate::result_storage::chat_roots(&app_handle)?;
        let office = crate::get_user_data_dir(&app_handle).join("harness/local-features/office");
        copy_for_session(
            &roots,
            &office,
            &conversation_id,
            &source_path,
            &destination_path,
            || historical_receipt(&app_handle, &conversation_id, &source_path),
        )?;
        Ok(destination_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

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
