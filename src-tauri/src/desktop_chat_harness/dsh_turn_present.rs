//! Unbound full-access commands run in the user's home. The file tools have a
//! separate, conversation-private workspace. Bridge only individual new outputs
//! from this turn, never the entire home directory, command text or a renderer receipt.
use super::{context, turns, Active, ObservationTarget};
use crate::commands::chat_files::preview::paths;
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};
use tauri::{AppHandle, Manager};

const MAX_OUTPUT_BYTES: usize = 128 * 1024;
const MAX_EVIDENCE_BYTES: usize = 12 * MAX_OUTPUT_BYTES;
const MAX_EVIDENCE_RUNS: usize = 128;

#[derive(Clone)]
pub(super) struct Run {
    started: SystemTime,
    finished: SystemTime,
    stdout: Arc<str>,
}

pub(crate) fn run_hash(args: &Value) -> String {
    context::hash_json(args)
}

fn successful_output(receipt: &Value) -> Option<&str> {
    let sandbox = &receipt["sandbox"];
    if receipt["exitCode"] != 0
        || receipt["timedOut"] != false
        || receipt["aborted"] == true
        || receipt["dispatched"] == false
        || receipt["stdoutTruncated"] == true
        || receipt["outcomeUnknown"] == true
        || !receipt["error"].is_null()
        || sandbox["mode"] != "danger-full-access"
        || sandbox["denied"] == true
        || sandbox["runnerFailed"] == true
    {
        return None;
    }
    receipt["stdout"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_OUTPUT_BYTES)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct OutputFile {
    #[serde(alias = "fullName", alias = "fullname")]
    full_name: String,
    #[serde(alias = "length")]
    length: u64,
}

impl OutputFile {
    fn evidence_line(&self) -> Option<String> {
        if self.length == 0 || self.full_name.ends_with(['/', '\\']) {
            return None;
        }
        // Validate before reformatting. Newlines and tabs are invalid in
        // Windows filenames, so the length can never become part of a path.
        let path = paths::absolute(Path::new(&self.full_name)).ok()?;
        Some(format!("{}\t{}", path.display(), self.length))
    }
}

fn property<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let (key, value) = line.split_once(':')?;
    key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
}

// Get-Item | Select-Object FullName,Length | ConvertTo-Json emits one object
// or an array. Decode first; replacing separators in raw JSON corrupts escapes.
fn json_files(text: &str) -> Option<Vec<OutputFile>> {
    match text.as_bytes().first()? {
        b'{' => serde_json::from_str(text).ok().map(|file| vec![file]),
        b'[' => serde_json::from_str(text).ok(),
        _ => None,
    }
}

fn output_evidence(home: &Path, stdout: &str) -> Option<Arc<str>> {
    let root = format!(
        "{}\\",
        home.to_str()?.trim_end_matches('\\').to_ascii_lowercase()
    );
    let mut evidence = String::new();
    let mut keep = |line: &str| {
        let normalized = line.replace('/', "\\").to_ascii_lowercase();
        if normalized.contains(&root) {
            evidence.push_str(&normalized);
            evidence.push('\n');
        }
    };
    let text = stdout.trim().trim_start_matches('\u{feff}').trim();
    if let Some(files) = json_files(text) {
        for file in files {
            if let Some(line) = file.evidence_line() {
                keep(&line);
            }
        }
    } else {
        let mut lines = text.lines().map(str::trim).peekable();
        while let Some(line) = lines.next() {
            // Format-List puts the two properties on consecutive lines.
            // A malformed size must not fall through to the path-only rule.
            let pair = property(line, "FullName")
                .zip(lines.peek().and_then(|next| property(next, "Length")));
            if let Some((name, size)) = pair {
                lines.next();
                let file = OutputFile {
                    full_name: name.to_owned(),
                    length: size.parse().unwrap_or(0),
                };
                if let Some(line) = file.evidence_line() {
                    keep(&line);
                }
                continue;
            }
            keep(line);
        }
    }
    (!evidence.is_empty() && evidence.len() <= MAX_EVIDENCE_BYTES).then(|| Arc::from(evidence))
}

fn retain_output(runs: &mut std::collections::VecDeque<Run>, run: Run) {
    let mut bytes = run.stdout.len() + runs.iter().map(|r| r.stdout.len()).sum::<usize>();
    while runs.len() >= MAX_EVIDENCE_RUNS || bytes > MAX_EVIDENCE_BYTES {
        let Some(old) = runs.pop_front() else { return };
        bytes -= old.stdout.len();
    }
    runs.push_back(run);
}

pub(crate) async fn record(app: &AppHandle, session: &str, root: &Path, hash: &str, receipt: &Value) {
    let finished = SystemTime::now();
    let Some(stdout) = successful_output(receipt) else {
        return;
    };
    if app.path().home_dir().ok().as_deref() != Some(root) {
        return;
    }
    let Some(stdout) = output_evidence(root, stdout) else {
        return;
    };
    let (run, runtime) = {
        let registry = turns(app);
        let Ok(mut ledger) = registry.0.lock() else { return };
        let Some(live) = ledger.active.values_mut().find(|t| t.session == session) else { return };
        let Some(runtime) = live.runtime.as_ref() else { return };
        if *live.cancel.borrow() { return; }
        let Some(started) = live.pending.values().find_map(|target| match target {
            Some(ObservationTarget::ProjectRun { args_hash, started }) if args_hash == hash => Some(*started),
            _ => None,
        }) else { return };
        let run = Run { started, finished, stdout };
        retain_output(&mut live.project_outputs, run.clone());
        (run, runtime.clone())
    };
    // Do not hold the turn lock while inspecting files. An unavailable cache
    // must not convert an already completed command into a retryable failure.
    if !run.stdout.lines().any(|line| image_output_path(line).is_some()) { return; }
    let Ok(mut excluded) = crate::result_storage::chat_roots(app) else { return };
    excluded.push(crate::get_user_data_dir(app));
    let home = root.to_owned();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let exports = image_exports(&home, &run, &excluded);
        context::remember_image_exports(&runtime, &exports)
    }).await;
}

fn pending(live: &Active, account: &str, request: &Value) -> Option<Vec<Run>> {
    if *live.cancel.borrow() || live.runtime.as_ref()?["accountId"] != account {
        return None;
    }
    let round = u32::try_from(request["round"].as_u64()?).ok()?;
    let key = (round, request["callId"].as_str()?.to_owned());
    match live.pending.get(&key)? {
        Some(ObservationTarget::Present { args_hash })
            if *args_hash == context::hash_json(&request["args"]) =>
        {
            Some(live.project_outputs.iter().cloned().collect())
        }
        _ => None,
    }
}

fn listed(run: &Run, path: &str, byte_count: Option<u64>) -> bool {
    let ends_in_path = |line: &str| {
        line.trim_end()
            .trim_matches('"')
            .strip_suffix(path)
            .is_some_and(|before| before.is_empty() || before.ends_with(char::is_whitespace))
    };
    run.stdout.lines().any(|line| {
        let line = line.trim();
        if ends_in_path(line) {
            return true;
        }
        // Open CASCADE appends a count immediately after the STEP path. Only a
        // complete successful export line counts, never an error or similar name.
        if let Some(suffix) = line
            .strip_prefix("step file name : ")
            .and_then(|s| s.strip_prefix(path))
            .and_then(|s| s.strip_prefix('('))
        {
            if let Some((count, status)) = suffix.split_once(" ents)") {
                if count.parse::<u64>().is_ok_and(|n| n > 0)
                    && status.split_ascii_whitespace().eq(["write", "done"])
                    && (path.ends_with(".step") || path.ends_with(".stp"))
                {
                    return true;
                }
            }
        }
        // Blender's render log quotes the full filename. A basename, shell
        // argument or similarly named file is not a matching output.
        if let Some(saved) = line
            .strip_prefix("saved: ")
            .or_else(|| line.split_once("| saved: ").map(|(_, saved)| saved))
        {
            let saved = saved.trim();
            if ['\'', '"'].iter().any(|&quote| {
                saved
                    .strip_prefix(quote)
                    .and_then(|s| s.strip_suffix(quote))
                    == Some(path)
            }) {
                return true;
            }
        }
        // Exporters and Get-Item FullName,Length often put the exact byte count last.
        // Check it again against the locked file, in the run that actually wrote it.
        let Some((prefix, size)) = line.rsplit_once(char::is_whitespace) else {
            return false;
        };
        size.bytes().all(|b| b.is_ascii_digit())
            && size
                .parse::<u64>()
                .is_ok_and(|n| n > 0 && byte_count.is_none_or(|len| len == n))
            && ends_in_path(prefix)
    })
}

/// Resolve against the trusted root before touching disk. Windows path casing
/// may differ in model arguments, so reconstruct the prefix from the binding.
pub(super) fn scoped_path(root: &Path, input: &str) -> Option<PathBuf> {
    let root = paths::absolute(root).ok()?;
    let path = if Path::new(input).is_absolute() {
        let absolute = paths::absolute(Path::new(input)).ok()?;
        let mut tail = absolute.components();
        for part in root.components() {
            if !tail
                .next()?
                .as_os_str()
                .eq_ignore_ascii_case(part.as_os_str())
            {
                return None;
            }
        }
        root.join(tail.as_path())
    } else {
        let relative = input
            .strip_prefix("./")
            .or_else(|| input.strip_prefix(".\\"))
            .unwrap_or(input);
        root.join(paths::relative(relative).ok()?)
    };
    let relative = path.strip_prefix(&root).ok()?;
    if relative.as_os_str().is_empty()
        || relative.iter().any(|s| {
            let name = s.to_string_lossy().to_ascii_lowercase();
            name.starts_with('.')
                || name == "appdata"
                || name.starts_with("ntuser.")
                || matches!(name.as_str(), "desktop.ini" | "thumbs.db" | "user.dat")
        })
    {
        return None;
    }
    Some(path)
}

pub(super) fn pin_regular(path: PathBuf, excluded: &[PathBuf]) -> Option<(PathBuf, Vec<File>)> {
    // Lock from the drive through the file until the sidecar finishes copying.
    // Require the long spelling too, so 8.3 aliases cannot bypass exclusions.
    let mut held = paths::lock_directories(path.parent()?, false).ok()?;
    let file = paths::open_result_file(&path).ok()?;
    let canonical = paths::absolute(&fs::canonicalize(&path).ok()?).ok()?;
    if !canonical.to_str()?.eq_ignore_ascii_case(path.to_str()?)
        || excluded.iter().any(|root| path_under(&canonical, root))
    {
        return None;
    }
    let metadata = file.metadata().ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM
        if metadata.file_attributes() & 0x6 != 0 {
            return None;
        }
    }
    if !metadata.is_file() {
        return None;
    }
    held.push(file);
    Some((path, held))
}

fn pin(
    home: &Path,
    input: &str,
    runs: &[Run],
    excluded: &[PathBuf],
) -> Option<(PathBuf, Vec<File>)> {
    let path = scoped_path(home, input)?;
    let requested = path.to_str()?.to_ascii_lowercase();
    if !runs.iter().any(|run| listed(run, &requested, None)) {
        return None;
    }
    let pinned = pin_regular(path, excluded)?;
    let metadata = pinned.1.last()?.metadata().ok()?;
    let modified = metadata.modified().ok()?;
    (metadata.len() > 0 && runs.iter().any(|run| {
        run.started <= modified && modified <= run.finished
            && listed(run, &requested, Some(metadata.len()))
    })).then_some(pinned)
}

fn path_under(path: &Path, root: &Path) -> bool {
    let Ok(root) = paths::absolute(root) else {
        return true;
    };
    let Some(path) = path.to_str() else {
        return true;
    };
    Path::new(&path.to_lowercase()).starts_with(root.to_string_lossy().to_lowercase())
}

/// For an unbound, full-access run, reuse the exact same stdout, timestamp,
/// profile exclusions and filesystem locks as delivery. Keep all locks through SDK readback.
pub(super) fn pin_home_output(
    app: &AppHandle,
    input: &str,
    runs: &[Run],
) -> Option<(PathBuf, Vec<File>)> {
    let home = app.path().home_dir().ok()?;
    let mut excluded = crate::result_storage::chat_roots(app).ok()?;
    excluded.push(crate::get_user_data_dir(app));
    pin(&home, input, runs, &excluded)
}

// Only inspect explicit image output lines. pin() still requires a successful
// native command, its exact output path, and a write during that same command.
fn image_output_path(line: &str) -> Option<&str> {
    let line = line.strip_prefix("saved: ")
        .or_else(|| line.split_once("| saved: ").map(|(_, path)| path))
        .unwrap_or(line).trim();
    let path = match line.rsplit_once(char::is_whitespace) {
        Some((prefix, size)) if size.parse::<u64>().is_ok() => prefix.trim_end(),
        _ => line,
    }.trim_matches(['"', '\'']);
    // Match the same whitespace-delimited prefix accepted by listed(), e.g.
    // a renderer writing "Output C:\...\preview.png" to stdout.
    let start = path.as_bytes().windows(3).enumerate().find_map(|(i, part)| {
        (part[0].is_ascii_alphabetic() && &part[1..] == b":\\"
            && (i == 0 || path.as_bytes()[i-1].is_ascii_whitespace())).then_some(i)
    })?;
    let path = &path[start..];
    let file = Path::new(path);
    (file.is_absolute() && matches!(file.extension()?.to_str()?, "png" | "jpg" | "jpeg" | "webp" | "gif"))
        .then_some(path)
}

fn image_path_hash(path: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    Some(hex::encode(Sha256::digest(path.to_str()?.to_ascii_lowercase())))
}

pub(super) fn image_digest(mut file: &File) -> Option<String> {
    use sha2::{Digest, Sha256};
    let len = file.metadata().ok()?.len();
    if !(1..=16 * 1024 * 1024).contains(&len) { return None; }
    let mut hash = Sha256::new();
    let read = std::io::copy(&mut file, &mut hash).ok()?;
    (read == len).then(|| hex::encode(hash.finalize()))
}

fn image_exports(home: &Path, run: &Run, excluded: &[PathBuf]) -> Vec<(String, String)> {
    // Bound the extra IO for a command that lists an entire directory.
    let mut remaining = 64 * 1024 * 1024u64;
    run.stdout.lines().filter_map(image_output_path).take(64).filter_map(|input| {
        let (path, held) = pin(home, input, std::slice::from_ref(run), excluded)?;
        let file = held.last()?;
        let size = file.metadata().ok()?.len();
        if size > remaining || size > 16 * 1024 * 1024 { return None; }
        remaining -= size;
        Some((image_path_hash(&path)?, image_digest(file)?))
    }).collect()
}

fn previous_home_image(
    home: &Path, input: &str, excluded: &[PathBuf], runtime: &Value,
) -> Option<(PathBuf, Vec<File>)> {
    let path = scoped_path(home, input)?;
    let expected = context::image_export_digest(runtime, &image_path_hash(&path)?)?;
    let pinned = pin_regular(path, excluded)?;
    (image_digest(pinned.1.last()?)? == expected).then_some(pinned)
}

pub(super) fn pin_home_image(
    app: &AppHandle, input: &str, runs: &[Run], runtime: &Value,
) -> Option<(PathBuf, Vec<File>)> {
    let home = app.path().home_dir().ok()?;
    let mut excluded = crate::result_storage::chat_roots(app).ok()?;
    excluded.push(crate::get_user_data_dir(app));
    pin(&home, input, runs, &excluded)
        .or_else(|| previous_home_image(&home, input, &excluded, runtime))
}

pub(crate) fn bind(
    app: &AppHandle,
    account: &str,
    session: &str,
    request: &mut Value,
) -> Vec<File> {
    let runs = {
        let registry = turns(app);
        let Ok(ledger) = registry.0.lock() else {
            return Vec::new();
        };
        let Some(live) = ledger.active.values().find(|t| t.session == session) else {
            return Vec::new();
        };
        let Some(runs) = pending(live, account, request) else {
            return Vec::new();
        };
        runs
    };
    let mut held = Vec::new();
    if runs.is_empty() {
        return held;
    }
    let Ok(home) = app.path().home_dir() else {
        return held;
    };
    let Ok(mut excluded) = crate::result_storage::chat_roots(app) else {
        return held;
    };
    excluded.push(crate::get_user_data_dir(app));
    let Some(files) = request["args"]["files"]
        .as_array()
        .filter(|files| files.len() <= 8)
    else {
        return held;
    };
    let mut sources = Vec::new();
    for input in files.iter().filter_map(|f| f["path"].as_str()) {
        if let Some((source, guards)) = pin(&home, input, &runs, &excluded) {
            held.extend(guards);
            sources.push(json!({"input": input, "source": source}));
        }
    }
    if !sources.is_empty() {
        request["trustedPresentInputs"] = json!(sources);
    }
    held
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::agent::desktop_harness::dsh_turn::{observation_target, Turns};

    #[test]
    fn present_grant_tracks_current_call_account_and_arguments() {
        let turns = Turns::default();
        let session = "chat-conversation-local-project";
        let id = "dsh-turn-present";
        let account = "f".repeat(64);
        let _turn = turns
            .begin_with_runtime(session, id, Some(json!({"accountId":account})))
            .unwrap();
        let mut ledger = turns.0.lock().unwrap();
        let live = ledger.active.get_mut(id).unwrap();
        let mut req =
            json!({"round":3, "callId":"p", "args":{"files":[{"path":"Project/bin/App.exe"}]}});
        let key = (3, "p".to_owned());
        assert!(pending(live, &account, &req).is_none());
        live.pending
            .insert(key, observation_target("present", &req["args"].to_string()));
        assert!(pending(live, &account, &req).is_some());
        assert!(pending(live, &"e".repeat(64), &req).is_none());
        req["args"]["files"][0]["path"] = json!("Project/bin/Other.exe");
        assert!(pending(live, &account, &req).is_none());
    }

    #[test]
    fn only_a_real_successful_full_access_run_is_eligible() {
        let receipt = json!({"exitCode":0,"timedOut":false,"sandbox":{"mode":"danger-full-access","denied":false},"stdout":"exact"});
        assert_eq!(successful_output(&receipt), Some("exact"));
        for (field, bad) in [
            ("exitCode", json!(1)),
            ("timedOut", json!(true)),
            ("aborted", json!(true)),
            ("dispatched", json!(false)),
            ("stdoutTruncated", json!(true)),
            ("outcomeUnknown", json!(true)),
            ("sandbox", json!({"mode":"workspace-write"})),
            (
                "sandbox",
                json!({"mode":"danger-full-access","denied":true}),
            ),
        ] {
            let mut wrong = receipt.clone();
            wrong[field] = bad;
            assert!(successful_output(&wrong).is_none());
        }
    }

    #[test]
    fn home_images_need_a_matching_export_account_conversation_and_unchanged_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let home = paths::absolute(&dir.path().canonicalize().unwrap()).unwrap();
        let file = home.join("预览 IMAGE.png");
        fs::write(&file, b"first").unwrap();
        let modified = file.metadata().unwrap().modified().unwrap();
        let line = format!("OUTPUT {}\n{}", file.display(), home.join("missing.png").display());
        let run = Run { started: modified, finished: modified, stdout: output_evidence(&home, &line).unwrap() };
        let exports = image_exports(&home, &run, &[]);
        assert_eq!(exports.len(), 1);
        assert!(image_exports(&home, &run, std::slice::from_ref(&home)).is_empty());
        let mut old = run.clone();
        old.started += std::time::Duration::from_secs(1);
        assert!(image_exports(&home, &old, &[]).is_empty());

        let runtime = json!({"version":2,"root":home.join("dsh-runtime-v2"),"accountId":"a".repeat(64),
            "conversationId":"chat-1","runId":"one"});
        let messages = vec![json!({"role":"user","content":"preview"})];
        let hash = context::hash_messages(&messages);
        let manifest = json!({"version":1,"hashAlgorithm":"typed-json-v1","initial":{"version":1,
            "revision":"b".repeat(64),"budget":{},"sources":[],"compression":{}},
            "initialMessagesHash":hash,"protectedMessagesHash":hash,"protection":"unchanged"});
        let input = file.to_str().unwrap();
        context::record_manifest(&runtime, "one", &manifest, &messages).unwrap();
        context::remember_image_exports(&runtime, &exports).unwrap();
        let mut later = runtime.clone();
        later["runId"] = json!("two");
        context::record_manifest(&later, "two", &manifest, &messages).unwrap();
        assert!(previous_home_image(&home, input, &[], &later).is_some());
        assert!(previous_home_image(&home, "预览 IMAGE.png", &[], &later).is_some());
        assert!(previous_home_image(&home, input, std::slice::from_ref(&home), &later).is_none());
        for (field, value) in [("accountId", json!("b".repeat(64))), ("conversationId", json!("chat-2"))] {
            let mut other = later.clone();
            other[field] = value;
            assert!(previous_home_image(&home, input, &[], &other).is_none());
        }
        // Even the same name and size are insufficient for an external file.
        fs::write(&file, b"other").unwrap();
        assert!(previous_home_image(&home, input, &[], &later).is_none());
    }

    #[test]
    fn unbound_home_step_is_available_by_exact_path_only_for_its_export() {
        let dir = tempfile::tempdir().unwrap();
        let home = paths::absolute(&dir.path().canonicalize().unwrap()).unwrap();
        let name = "artistic_twist_cup.step";
        let output = home.join(name);
        fs::write(&output, b"fixture").unwrap();
        let modified = output.metadata().unwrap().modified().unwrap();
        let path = output.to_str().unwrap();
        let export = |suffix: &str| {
            Run {
            started: modified,
            finished: modified,
            stdout: output_evidence(&home, &format!(
                "** WorkSession : Sending all data\n Step File Name : {path}{suffix}\n{{'out': 'ignored'}}"
            )).unwrap(),
        }
        };
        let mut run = export("(7840 ents)  Write  Done");
        for input in [path, name, "./artistic_twist_cup.step"] {
            let (actual, held) = pin(&home, input, std::slice::from_ref(&run), &[]).unwrap();
            assert_eq!(actual, output);
            assert!(!held.is_empty());
            assert_eq!(fs::read(&actual).unwrap(), b"fixture");
        }
        for invalid in [
            ".bak(7840 ents) Write Done",
            "(7840 ents) Write Failed",
            "(0 ents) Write Done",
        ] {
            assert!(pin(&home, name, &[export(invalid)], &[]).is_none());
        }
        assert!(pin(&home, name, &[], &[]).is_none());
        assert!(pin(
            &home,
            name,
            std::slice::from_ref(&run),
            std::slice::from_ref(&home)
        )
        .is_none());
        run.started = modified + std::time::Duration::from_secs(1);
        run.finished = run.started;
        assert!(pin(&home, path, &[run], &[]).is_none());
    }

    #[test]
    fn unbound_home_command_evidence_only_tracks_shell_operations() {
        for (name, op) in [("local_project", "run"), ("local_computer", "run_command")] {
            let args = json!({"operation":op,"command":"example"});
            let target = observation_target(name, &args.to_string());
            assert!(
                matches!(target, Some(ObservationTarget::ProjectRun {args_hash, ..}) if args_hash == run_hash(&args))
            );
        }
        for (name, op) in [
            ("local_project", "run_command"),
            ("local_computer", "run"),
            ("local_project", "read"),
        ] {
            let args = json!({"operation":op});
            assert!(observation_target(name, &args.to_string()).is_none());
        }
    }

    #[test]
    fn power_shell_evidence_binds_each_size_to_a_real_current_output() {
        let dir = tempfile::tempdir().unwrap();
        let home = paths::absolute(&dir.path().canonicalize().unwrap()).unwrap();
        let folder = home.join("Product 预览");
        fs::create_dir(&folder).unwrap();
        let file = folder.join("Body.3dm");
        fs::write(&file, b"payload").unwrap();
        let modified = file.metadata().unwrap().modified().unwrap();
        let path = file.to_str().unwrap();
        let requested = path.to_ascii_uppercase().replace('\\', "/");
        let eligible = |output: &str| {
            let Some(stdout) = output_evidence(&home, output) else {
                return false;
            };
            let run = Run {
                started: modified,
                finished: modified,
                stdout,
            };
            pin(&home, &requested, &[run], &[]).is_some()
        };
        let other = folder.join("other.mp4");
        assert!(eligible(
            &json!({"FullName": path, "Length": 7}).to_string()
        ));
        assert!(eligible(
            &serde_json::to_string_pretty(&json!([
                {"FullName": other, "Length": 9},
                {"FullName": requested, "Length": 7}
            ]))
            .unwrap()
        ));
        assert!(eligible(&format!("FullName : {path}\r\nLength   : 7\r\n")));
        assert!(!eligible(&format!("FullName : {path}\r\nLength   : 8\r\n")));
        assert!(!eligible(&format!(
            "FullName : {path}\r\nLength   : unknown\r\n"
        )));
        for bad in [
            json!([{"FullName": path, "Length": 9}, {"FullName": other, "Length": 7}]),
            json!({"FullName": path}),
            json!({"FullName": path, "Length": "7"}),
            json!({"FullName": path, "Length": 0}),
            json!({"FullName": format!("{path}\n{path}"), "Length": 7}),
            json!({"FullName": "Body.3dm", "Length": 7}),
            json!({"FullName": format!("{path}.bak"), "Length": 7}),
        ] {
            assert!(!eligible(&bad.to_string()));
        }
    }

    #[test]
    fn long_review_keeps_the_export_and_bounds_both_evidence_budgets() {
        let home = Path::new(r"C:\Users\Example");
        let file = r"c:\users\example\out\movie.mp4";
        let at = SystemTime::now();
        let run = |stdout| Run {
            started: at,
            finished: at,
            stdout,
        };
        let mut runs = std::collections::VecDeque::new();
        let add = |runs: &mut _, text: &str| {
            if let Some(stdout) = output_evidence(home, text) {
                retain_output(runs, run(stdout));
            }
        };
        add(&mut runs, &format!("render done\n{file} 100"));
        for _ in 0..150 {
            add(&mut runs, "check ok");
        }
        assert_eq!(runs.len(), 1);
        for i in 0..32 {
            add(&mut runs, &format!(r"C:\Users\Example\out\frame{i}.png"));
        }
        assert!(listed(&runs[0], file, Some(100)));
        for _ in 0..MAX_EVIDENCE_RUNS {
            add(&mut runs, file);
        }
        assert_eq!(runs.len(), MAX_EVIDENCE_RUNS);
        let full: Arc<str> = Arc::from("x".repeat(MAX_OUTPUT_BYTES));
        for _ in 0..15 {
            retain_output(&mut runs, run(full.clone()));
        }
        assert_eq!(
            runs.iter().map(|r| r.stdout.len()).sum::<usize>(),
            MAX_EVIDENCE_BYTES
        );
    }

    #[test]
    fn export_with_size_requires_an_exact_path_and_byte_count_from_the_writing_run() {
        let dir = tempfile::tempdir().unwrap();
        let home = paths::absolute(&dir.path().canonicalize().unwrap()).unwrap();
        let folder = home.join("Render Output");
        fs::create_dir(&folder).unwrap();
        for (name, prefix) in [("body.blend", "Release "), ("views.png", "")] {
            let file = folder.join(name);
            fs::write(&file, b"payload").unwrap();
            let modified = file.metadata().unwrap().modified().unwrap();
            let path = file.to_str().unwrap();
            let receipt = |suffix: &str| Run {
                started: modified,
                finished: modified,
                stdout: Arc::from(format!("{prefix}{path}{suffix}\r\n").to_ascii_lowercase()),
            };
            assert!(pin(&home, path, &[receipt("     7")], &[]).is_some());
            let render = |output: String| Run {
                stdout: Arc::from(output.to_ascii_lowercase()),
                ..receipt("")
            };
            for output in [
                format!("00:14 render | Saved: '{path}'"),
                format!("Saved: \"{path}\""),
            ] {
                assert!(pin(&home, path, &[render(output)], &[]).is_some());
            }
            for output in [
                format!("Saved: '{name}'"),
                format!("Saved: '{path}.bak'"),
                format!("Saved: '{path}' extra"),
                format!("command --output '{path}'"),
            ] {
                assert!(pin(&home, path, &[render(output)], &[]).is_none());
            }
            for suffix in [" 75", " 7 bytes", ".old 7", " 7 extra", " -7"] {
                assert!(pin(&home, path, &[receipt(suffix)], &[]).is_none());
            }
            let mut later = receipt(" 7");
            later.started = modified + std::time::Duration::from_secs(1);
            later.finished = later.started;
            assert!(pin(&home, path, &[receipt(" 99"), later], &[]).is_none());
        }
    }

    #[test]
    fn published_exe_requires_the_exact_fresh_output_and_protects_private_roots() {
        let dir = tempfile::tempdir().unwrap();
        let home = paths::absolute(&dir.path().canonicalize().unwrap()).unwrap();
        let relative = "StickyNotesDesk/publish/StickyNotesDesk.exe";
        let exe = home.join(paths::relative(relative).unwrap());
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"MZ-test-only").unwrap();
        let modified = exe.metadata().unwrap().modified().unwrap();
        let mut run = Run {
            started: modified,
            finished: modified,
            stdout: Arc::from(
                format!("StickyNotesDesk.exe 12 {}\r\n", exe.display()).to_ascii_lowercase(),
            ),
        };
        let test = |input: &str, run: &Run, excluded: &[PathBuf]| {
            pin(&home, input, std::slice::from_ref(run), excluded).map(|(p, _)| p)
        };
        assert_eq!(test(relative, &run, &[]), Some(exe.clone()));
        assert_eq!(test(exe.to_str().unwrap(), &run, &[]), Some(exe.clone()));
        assert!(test(relative, &run, &[home.join("stickynotesdesk")]).is_none());
        assert!(test("../StickyNotesDesk.exe", &run, &[]).is_none());
        run.started = modified + std::time::Duration::from_secs(1);
        assert!(test(relative, &run, &[]).is_none());
        run.started = modified;
        run.stdout = Arc::from(format!("{}.bak", exe.display()).to_ascii_lowercase());
        assert!(test(relative, &run, &[]).is_none());
        for path in [
            "AppData/Roaming/file.exe",
            ".secrets/x",
            "Project/.env",
            "NTUSER.DAT",
            ".env",
            "desktop.ini",
        ] {
            let f = home.join(path);
            fs::create_dir_all(f.parent().unwrap()).unwrap();
            fs::write(&f, b"private").unwrap();
            run.started = f.metadata().unwrap().modified().unwrap();
            run.finished = run.started;
            run.stdout = Arc::from(f.to_string_lossy().to_ascii_lowercase());
            assert!(test(path, &run, &[]).is_none());
        }
    }
}
