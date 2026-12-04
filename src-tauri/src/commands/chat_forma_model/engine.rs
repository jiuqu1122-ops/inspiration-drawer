use super::{snapshot, Cancel};

#[cfg(test)]
#[path = "engine_export_tests.rs"]
mod export_tests;
use futures_util::future::{select, try_join3, Either};
use sha2::{Digest, Sha256};
use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

const ENTRY: &str = "bin/forma.mjs";
// Executable closure of the official forma-3d@0.4.5 npm artifact. No engine
// code is bundled. Never execute a PATH shim or trust a self-reported version.
const RUNTIME_FILES: &[(&str, &str)] = &[
    (
        "package.json",
        "18a92760ea66b4fd5d0f5aa7889757b4aec0dcc19b3f321b066f9af2889ca56c",
    ),
    (
        ENTRY,
        "6bb946db59ffbcf6baf19d6da42eca3223b77cfcce70bc42d49443272e9b9966",
    ),
    (
        "bin/blend-bridge.mjs",
        "f9086b01362499d64c8870d808d9160c8cb267c8a836b02af250331e3b687aa0",
    ),
    (
        "lib/index.mjs",
        "23535d265795f11789caf9d6eb39e67676b98e75c3fad3e40128d74baad32e47",
    ),
    (
        "lib/edge.mjs",
        "12f4df8ef1491ba4ab1266e005a61efcdb0c9f6cf5452b26370789303e9ea2c5",
    ),
    (
        "wasm/forma.wasm",
        "a07b19d11c4f038198c7e8f1292bda5ead1aad09ec716907d068362d560a18a9",
    ),
];

const INSTALL: &str = "请安装官方 npm 包 npm install -g forma-3d@0.4.5，或将 INSPIRATION_FORMA_CLI 设为该版本 bin/forma.mjs 的绝对路径。";

fn verified(entry: &Path) -> bool {
    let Some(root) = entry.parent().and_then(Path::parent) else {
        return false;
    };
    entry.is_absolute()
        && entry == root.join(ENTRY)
        && RUNTIME_FILES.iter().all(|(name, hash)| {
            // npm prefixes may themselves be links (e.g. a version manager).
            let file = root.join(name);
            file.metadata()
                .is_ok_and(|m| m.is_file() && m.len() <= 4 << 20)
                && std::fs::read(file)
                    .is_ok_and(|bytes| hex::encode(Sha256::digest(bytes)) == *hash)
        })
}

fn search_path() -> Vec<PathBuf> {
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .collect()
}

pub(super) fn node(bundled: Option<PathBuf>) -> Result<PathBuf, String> {
    bundled.filter(|path| path.is_file()).or_else(|| search_path().iter()
        .map(|dir| dir.join(if cfg!(windows) { "node.exe" } else { "node" })).find(|p| p.is_file()))
        .ok_or_else(|| "找不到 Node.js。请修复桌面客户端以恢复自带 Harness Node，或安装 Node.js 24 LTS 后重启。".into())
}

fn configured_entry(value: Option<std::ffi::OsString>) -> Result<Option<PathBuf>, String> {
    let Some(value) = value.filter(|v| !v.to_string_lossy().trim().is_empty()) else {
        return Ok(None);
    };
    let entry = PathBuf::from(value);
    if !verified(&entry) {
        return Err(format!("指定的 Forma CLI 未通过 0.4.5 校验。{INSTALL}"));
    }
    Ok(Some(entry))
}

pub(super) fn locate(local: &Path, data: &Path) -> Result<PathBuf, String> {
    if let Some(entry) = configured_entry(env::var_os("INSPIRATION_FORMA_CLI"))? {
        return Ok(entry);
    }
    let mut prefixes = vec![data.join("tools/forma"), local.join("tools/forma")];
    for key in ["NPM_CONFIG_PREFIX", "APPDATA", "HOME", "USERPROFILE"] {
        if let Some(dir) = env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        {
            match key {
                "APPDATA" => prefixes.push(dir.join("npm")),
                "NPM_CONFIG_PREFIX" => prefixes.push(dir),
                _ => prefixes.extend([dir.join(".local"), dir.join(".npm-global"), dir]),
            }
        }
    }
    for dir in search_path() {
        if dir.ends_with("node_modules/.bin") {
            if let Some(prefix) = dir.parent().and_then(Path::parent) {
                prefixes.push(prefix.to_owned());
            }
        }
        if let Some(parent) = dir.parent() {
            prefixes.push(parent.to_owned());
        }
        prefixes.push(dir);
    }
    for prefix in prefixes {
        for suffix in ["node_modules/forma-3d", "lib/node_modules/forma-3d"] {
            let entry = prefix.join(suffix).join(ENTRY);
            if verified(&entry) {
                return Ok(entry);
            }
        }
    }
    let entry = super::forma_cli_install::ensure_cli(local)
        .map_err(|e| format!("准备 Forma 引擎失败：{e}。{INSTALL}"))?;
    verified(&entry)
        .then_some(entry)
        .ok_or_else(|| format!("Forma 运行文件未通过 0.4.5 校验。{INSTALL}"))
}

async fn capture(pipe: impl AsyncRead + Unpin) -> Result<Vec<u8>, String> {
    const LIMIT: usize = 2 << 20;
    let mut bytes = Vec::new();
    pipe.take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| e.to_string())?;
    if bytes.len() > LIMIT {
        return Err("Forma 输出超出限制".into());
    }
    Ok(bytes)
}

fn allow_fs(cmd: &mut Command, mode: &str, path: &Path) -> Result<(), String> {
    // Node interprets '*' as a wildcard even without a shell.
    if path.to_string_lossy().contains('*') {
        return Err("Forma 安装或存储路径含通配符".into());
    }
    cmd.arg(format!("--allow-fs-{mode}={}", path.display()));
    Ok(())
}

async fn run_scene(
    node: &Path,
    entry: &Path,
    stage: &Path,
    verb: &str,
    outputs: &[(&str, &str)],
    cancel: &Cancel,
) -> Result<Vec<String>, String> {
    let pkg = entry.parent().and_then(Path::parent).ok_or(INSTALL)?;
    let mut cmd = Command::new(node);
    cmd.env_clear()
        .current_dir(stage)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(root) = env::var_os("SystemRoot") {
        cmd.env("SystemRoot", root);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.arg("--permission");
    allow_fs(&mut cmd, "read", pkg)?;
    allow_fs(&mut cmd, "read", &stage.join("scene.forma"))?;
    for &(_, name) in outputs {
        allow_fs(&mut cmd, "write", &stage.join(name))?;
    }
    cmd.arg(entry).args([
        verb,
        "--dialect",
        "pipe",
        "--strict",
        "--scene",
        "--unit",
        "mm",
        "--json",
    ]);
    for &(flag, name) in outputs {
        cmd.args([flag, name]);
        if flag == "--render" {
            cmd.args(["--size", "512"]);
        }
    }
    cmd.arg("scene.forma");
    let (out, err, status) = execute(cmd, cancel, Duration::from_secs(45)).await?;
    let report: serde_json::Value = serde_json::from_slice(&out).unwrap_or_default();
    if !status.success() || report["ok"] != true {
        let stderr = String::from_utf8_lossy(&err);
        if stderr.contains("bad option: --permission") {
            return Err(
                "当前 Node 不支持文件权限隔离，请修复客户端自带的 Node，或安装 Node.js 24 LTS。"
                    .into(),
            );
        }
        let detail = report["error"]
            .as_str()
            .or(report["text"].as_str())
            .unwrap_or(stderr.trim());
        return Err(format!(
            "Forma 严格几何校验未通过（{status}）：{}",
            detail.chars().take(1200).collect::<String>()
        ));
    }
    let parts = report["parts"].as_object().ok_or("Forma 缺少零件报告")?;
    // Instance-only assemblies legitimately have an empty named-parts map.
    if parts.values().any(|p| {
        p["watertight"] != true
            || p["consistent_winding"] != true
            || p["non_manifold_edges"] != 0
            || p["nan_verts"] != 0
            || p["degenerate_faces"] != 0
            || !p["volume"].as_f64().is_some_and(|v| v > 0.0)
    }) {
        return Err("Forma 未生成有效的封闭实体".into());
    }
    Ok(parts
        .keys()
        .filter(|name| !name.starts_with('_'))
        .cloned()
        .collect())
}

pub(super) async fn export(
    node: &Path,
    entry: &Path,
    stage: &Path,
    cancel: &Cancel,
) -> Result<(), String> {
    let names = run_scene(
        node,
        entry,
        stage,
        "eval",
        &[("--out", "scene.glb"), ("--render", "preview.png")],
        cancel,
    )
    .await?;
    let glb = snapshot(&stage.join("scene.glb"), 64 << 20)?;
    super::validate_glb(&glb, names.iter().map(String::as_str))?;
    let png = snapshot(&stage.join("preview.png"), 4 << 20)?;
    super::validate_png(&png)
}

/// The caller stages validated Forma-Pipe source and resolves the pinned CLI with locate().
pub(super) async fn export_scene(
    node: &Path,
    cli: &Path,
    stage: &Path,
    format: &str,
) -> Result<(), String> {
    let verb = match format {
        "step" | "stl" | "obj" | "3mf" => "eval",
        "svg" => "draw",
        _ => return Err("不支持的 Forma 场景导出格式".into()),
    };
    // The CLI can write output before reporting a strict-mode error. Publish only on success.
    let pending = tempfile::Builder::new()
        .prefix(".export-")
        .suffix(&format!(".{format}"))
        .tempfile_in(stage)
        .map_err(|e| e.to_string())?
        .into_temp_path();
    let name = pending
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("Forma 临时文件名无效")?;
    run_scene(node, cli, stage, verb, &[("--out", name)], &Cancel(None)).await?;
    if pending.metadata().map_err(|e| e.to_string())?.len() == 0 {
        return Err("Forma 导出结果为空".into());
    }
    pending
        .persist(stage.join(format!("export.{format}")))
        .map_err(|e| e.error.to_string())
}

async fn execute(
    mut cmd: Command,
    cancel: &Cancel,
    budget: Duration,
) -> Result<(Vec<u8>, Vec<u8>, std::process::ExitStatus), String> {
    cancel.check()?;
    let mut child = cmd.spawn().map_err(|e| format!("无法启动 Forma：{e}"))?;
    let stdout = child.stdout.take().ok_or("无法读取 Forma 输出")?;
    let stderr = child.stderr.take().ok_or("无法读取 Forma 诊断")?;
    let result = {
        let run = try_join3(capture(stdout), capture(stderr), async {
            child.wait().await.map_err(|e| e.to_string())
        });
        match select(
            Box::pin(cancel.stopped()),
            Box::pin(tokio::time::timeout(budget, run)),
        )
        .await
        {
            Either::Left(_) => Err("建模已取消".to_owned()),
            Either::Right((result, _)) => result
                .map_err(|_| format!("Forma 建模超时（{} ms）", budget.as_millis()))
                .and_then(|r| r),
        }
    };
    let (out, err, status) = match result {
        Ok(value) => value,
        Err(reason) => {
            let _ = child.kill().await;
            return Err(reason);
        }
    };
    cancel.check()?;
    Ok((out, err, status))
}

#[cfg(test)]
#[test]
fn blank_cli_override_uses_discovery_and_invalid_override_reports_install_hint() {
    for blank in [None, Some(""), Some(" \t\r\n　")] {
        assert_eq!(configured_entry(blank.map(Into::into)).unwrap(), None);
    }
    assert!(configured_entry(Some("missing/bin/forma.mjs".into()))
        .unwrap_err()
        .contains(INSTALL));
}

#[cfg(all(test, windows))]
#[test]
fn timeout_and_inflight_cancellation_reap_the_child() {
    tauri::async_runtime::block_on(async {
        let sleeper = PathBuf::from(env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        for stop in [false, true] {
            let (tx, rx) = tokio::sync::watch::channel(false);
            let cancel = Cancel(Some(rx));
            let mut cmd = Command::new(&sleeper);
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 60",
            ])
            .kill_on_drop(true)
            .creation_flags(0x08000000)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
            let delay = Duration::from_millis(50);
            let signal = async {
                if stop {
                    tokio::time::sleep(delay).await;
                    tx.send_replace(true);
                }
            };
            let (result, _) = futures_util::future::join(
                execute(
                    cmd,
                    &cancel,
                    if stop { Duration::from_secs(5) } else { delay },
                ),
                signal,
            )
            .await;
            assert!(result
                .unwrap_err()
                .contains(if stop { "取消" } else { "超时" }));
        }
    });
}
