//! Assistant prose is not a file receipt. A click can only select an existing
//! item in Explorer. Never dispatch its default verb or send bytes to the view.
use super::{generated_path, paths};
use crate::agent::{desktop_harness, AgentRuntimeState};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State, WebviewWindow};

const INVALID: &str = "请使用本地文件路径";
const DENIED: &str = "无法确认该路径属于当前会话";
const MISSING: &str = "无法定位，请检查文件是否已移动或路径是否含有链接";

pub(super) fn below(path: &Path, root: &Path) -> bool {
    let mut parts = path.iter();
    root.iter()
        .all(|part| parts.next().is_some_and(|s| s.eq_ignore_ascii_case(part)))
}

pub(super) fn resolve(
    input: &str,
    work: &Path,
    profile_dirs: Option<(&Path, &Path)>,
) -> Result<PathBuf, String> {
    if input.starts_with(['/', '\\'])
        || input
            .chars()
            .any(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return Err(INVALID.into());
    }
    let (prefix, tail) = input.split_once(['/', '\\']).ok_or(INVALID)?;
    let path = match prefix.to_ascii_uppercase().as_str() {
        "." => work.join(paths::relative(tail).map_err(|_| INVALID)?),
        "%USERPROFILE%" | "%LOCALAPPDATA%" => {
            let (home, local) = profile_dirs.ok_or(INVALID)?;
            let base = if prefix.eq_ignore_ascii_case("%USERPROFILE%") {
                home
            } else {
                local
            };
            base.join(paths::relative(tail).map_err(|_| INVALID)?)
        }
        _ => PathBuf::from(input),
    };
    paths::absolute(&path).map_err(|_| INVALID.into())
}

// Image previews read bytes, so they still require the original workspace scope.
pub(super) fn work_item(
    path: &Path,
    work: &Path,
    private: &Path,
    app_data: &Path,
    unbound_full: bool,
) -> bool {
    if below(path, private) {
        return true;
    }
    if below(path, app_data) || work.parent().is_none() || !below(path, work) {
        return false;
    }
    !unbound_full
        || !path
            .iter()
            .skip(work.iter().count())
            .any(|s| s.eq_ignore_ascii_case("AppData") || s.to_string_lossy().starts_with('.'))
}

// A user clicking a local path only selects it in Explorer. Project changes
// and model permissions must not break those links in historical replies.
// App-owned delivery and session roots are checked separately before this.
fn selectable_item(path: &Path, private: &Path, data: &Path, local: &Path) -> bool {
    below(path, private) || (!below(path, data) && !below(path, local))
}

fn select(path: &Path, reveal: impl FnOnce(&Path) -> Result<(), String>) -> Result<(), String> {
    let _held = paths::pin_for_reveal(path).map_err(|_| MISSING)?;
    // Keep the target and its parents pinned against rename through Explorer
    // dispatch and reject short names which could bypass directory exclusions.
    let canonical =
        paths::absolute(&std::fs::canonicalize(path).map_err(|_| MISSING)?).map_err(|_| MISSING)?;
    if !canonical.as_os_str().eq_ignore_ascii_case(path.as_os_str()) {
        return Err(MISSING.into());
    }
    reveal(&canonical)
}

#[tauri::command]
pub async fn chat_reveal_reply_path(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    path: String,
    request_id: Option<String>,
) -> Result<(), String> {
    let permission = desktop_harness::desktop_harness_permission(
        window.clone(),
        app.clone(),
        state.clone(),
        conversation_id.clone(),
        None,
    )?;
    let project = desktop_harness::desktop_harness_project(
        window,
        app.clone(),
        state,
        conversation_id.clone(),
    )?;
    let work = desktop_harness::local_project_root(&app, &conversation_id, permission, project)?;
    let work = paths::absolute(&work).map_err(|_| DENIED)?;
    let data = app.path().app_data_dir().map_err(|_| DENIED)?;
    let local_data = app.path().local_data_dir().map_err(|_| DENIED)?;
    let home = app.path().home_dir().map_err(|_| INVALID)?;
    let item = resolve(&path, &work, Some((&home, &local_data)))?;
    let private = desktop_harness::conversation_execution_directory(&app, &conversation_id);
    let roots = crate::result_storage::chat_roots(&app)?;
    let office = data.join("harness/local-features/office");
    let runtime = data.join("dsh-runtime-v2");
    if below(&item, &office) || roots.iter().any(|root| below(&item, root)) {
        if !roots.iter().any(|root| {
            generated_path(&item.to_string_lossy(), &conversation_id, root, &office).is_ok()
        }) {
            let account = desktop_harness::automation_account_key(&app).await?;
            if !super::super::is_native_delivered_file(&app, &conversation_id, &account, &item)? {
                return Err(DENIED.into());
            }
        }
    } else if below(&item, &runtime) {
        // Screenshots and source files can live in the native session workspace
        // rather than the bound project. The host journal must admit this turn.
        // Never expose the journal itself, sibling sessions or account folders.
        let request = request_id.ok_or(DENIED)?;
        let account = desktop_harness::automation_account_key(&app).await?;
        let workspace = desktop_harness::dsh_turn::preview_workspace(
            &runtime,
            &account,
            &conversation_id,
            &request,
        )
        .map_err(|_| DENIED)?;
        if !below(&item, &paths::absolute(&workspace)?)
            || !crate::commands::license::cached_cloud_account_key_matches(&account)
        {
            return Err(DENIED.into());
        }
    } else if !selectable_item(
        &item,
        &private,
        &data,
        &app.path().app_local_data_dir().map_err(|_| DENIED)?,
    ) {
        return Err("无法从对话中定位应用内部数据".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        select(&item, |target| {
            tauri_plugin_opener::reveal_item_in_dir(target)
                .map_err(|_| "无法在文件管理器中定位".into())
        })
    })
    .await
    .map_err(|_| MISSING)?
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn only_resolve_supported_local_paths() {
        let work = Path::new(r"C:\Users\Me");
        let local = work.join("AppData/Local");
        let resolve_path = |s| resolve(s, work, Some((work, &local)));
        assert_eq!(
            resolve_path(r"%LOCALAPPDATA%\Drawing Studio").unwrap(),
            local.join("Drawing Studio")
        );
        assert_eq!(
            resolve_path("./src/程序.cs").unwrap(),
            work.join("src/程序.cs")
        );
        assert_eq!(
            resolve_path("C:/Users/Me/Desktop/预览.exe").unwrap(),
            work.join("Desktop/预览.exe")
        );
        for path in [
            r"..\data",
            r"\\host\share\a",
            r"\\?\C:\Users\Me\demo.exe",
            r"%PATH%\app",
            r"%LOCALAPPDATA%\..\a",
            "./nul",
            "C:/Users/Me/name:alt",
            "C:/bad./a",
            "file:///C:/tmp",
        ] {
            assert!(resolve_path(path).is_err(), "{path}");
        }
        assert!(resolve("%LOCALAPPDATA%/folder", work, None).is_err());
        assert!(resolve("%USERPROFILE%/folder", work, None).is_err());
    }

    #[test]
    fn user_reveal_is_independent_of_project_and_does_not_expand_image_access() {
        let work = Path::new(r"D:\Design");
        let home = Path::new(r"C:\Users\Me");
        let local = home.join("AppData/Local");
        let data = home.join("AppData/Roaming/Drawer");
        let private = data.join("working-directories/one");
        let app_local = local.join("Drawer");
        for (input, expected) in [
            (
                "%USERPROFILE%/Desktop/参考.txt",
                home.join("Desktop/参考.txt"),
            ),
            (
                "%LOCALAPPDATA%/Studio/cache.bin",
                local.join("Studio/cache.bin"),
            ),
            ("E:/Old Project", PathBuf::from(r"E:\Old Project")),
            (
                "E:/Old Project/result.bin",
                PathBuf::from(r"E:\Old Project\result.bin"),
            ),
        ] {
            let item = resolve(input, work, Some((home, &local))).unwrap();
            assert_eq!(item, expected);
            assert!(selectable_item(&item, &private, &data, &app_local));
            assert!(!work_item(&item, work, &private, &data, false));
        }
        assert!(selectable_item(
            &private.join("x"),
            &private,
            &data,
            &app_local
        ));
        for path in [
            data.join("working-directories/two"),
            data.join("library.db"),
            app_local.join("cache"),
        ] {
            assert!(!selectable_item(&path, &private, &data, &app_local));
        }
    }

    #[test]
    fn enforce_conversation_and_workspace_boundaries() {
        let home = Path::new(r"C:\User");
        let app = home.join("AppData/Roaming/Drawer");
        let private = app.join("work/a");
        let allowed = |p: &str| work_item(&home.join(p), home, &private, &app, true);
        assert!(allowed("Desktop/final.exe"));
        assert!(allowed("AppData/Roaming/Drawer/work/a/generated.txt"));
        for path in [
            "AppData/Roaming/Drawer/work/b/private.txt",
            "AppData/Local/app/config.txt",
            ".ssh/config",
            "C:/UserTwo/Desktop/test.exe",
        ] {
            assert!(!allowed(path), "{path}");
        }
        assert!(!work_item(
            &home.join("Desktop/out.exe"),
            &home.join("Work"),
            &private,
            &app,
            false
        ));
    }

    #[test]
    fn session_workspace_reveal_excludes_the_journal_and_neighboring_accounts() {
        let runtime = Path::new("C:/Users/Me/AppData/Roaming/Drawer/dsh-runtime-v2");
        let workspace = runtime.join("account/conversation/workspace");
        assert!(below(&workspace.join("views/render.png"), &workspace));
        for denied in [
            "other/conversation/workspace/render.png",
            "account/other/workspace/render.png",
            "account/conversation/workspace-other/render.png",
            "account/conversation/native-context.sqlite3",
        ] {
            assert!(!below(&runtime.join(denied), &workspace));
        }
    }

    #[test]
    fn selects_existing_files_and_folders_only() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("项目 文件");
        let path = folder.join("demo.exe");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&path, b"test").unwrap();
        for target in [&path, &folder] {
            let target = paths::absolute(target).unwrap();
            let mut called = false;
            select(&target, |p| {
                called = true;
                assert_eq!(p, target);
                Ok(())
            })
            .unwrap();
            assert!(called);
        }
        let _writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        select(&path, |p| {
            assert_eq!(p, path);
            Ok(())
        })
        .unwrap();
        assert!(select(&folder.join("missing"), |_| panic!()).is_err());
        if std::os::windows::fs::symlink_dir(&folder, root.path().join("alias")).is_ok() {
            assert!(select(&root.path().join("alias/demo.exe"), |_| panic!()).is_err());
            assert!(select(&root.path().join("alias"), |_| panic!()).is_err());
        }
    }
}
