use super::*;
use std::{
    env, fs,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    thread,
    time::Instant,
};

const MESH: &[u8] = br#"{"jsonrpc":"2.0","id":1,"method":"drawer/studioMesh"}"#;
const RENDERER: &[u8] = include_bytes!("../../integrations/rhino/studio_render.py");
const MAX_MESH: u64 = 128 * 1024 * 1024;

fn prepare_mesh(dir: &Path, worker: &Path, system: &Path) -> Result<File, String> {
    let result = execute_with_timeout(worker, system, dir, MESH, Duration::from_secs(55))?;
    let source = paths::open_result_file(&dir.join("studio.json"))?;
    let length = source.metadata().map_err(|e| e.to_string())?.len();
    if result["version"] != 1
        || result["bytes"] != length
        || !(1..=MAX_MESH).contains(&length)
        || !matches!(result["partCount"].as_u64(), Some(1..=2048))
        || !matches!(result["triangleCount"].as_u64(), Some(1..=600000))
    {
        return Err("模型网格不完整，已停止生成效果图。".into());
    }
    Ok(source)
}

fn cycles(dir: &Path, exe: &Path, exploded: bool) -> Result<Vec<u8>, String> {
    // Only a bundled Python entry point and the kernel's numeric mesh cross
    // this boundary. Never open a .blend, execute a model-provided script or
    // read materials from external paths.
    let script = dir.join("studio_render.py");
    File::create_new(&script)
        .and_then(|mut f| f.write_all(RENDERER))
        .map_err(|e| e.to_string())?;
    let _pinned = paths::open_result_file(&script)?;
    if fs::read(&script).map_err(|e| e.to_string())? != RENDERER {
        return Err("渲染组件校验失败".into());
    }
    let mut cmd = Command::new(exe);
    cmd.current_dir(dir).env_clear();
    for key in ["SystemRoot", "WINDIR", "ProgramData", "ProgramFiles"] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
    ] {
        cmd.env(key, dir);
    }
    let mut child = cmd
        .args([
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "--python-exit-code",
            "1",
            "--python",
        ])
        .arg(&script)
        .arg("--")
        .arg(dir)
        .arg(if exploded { "exploded" } else { "product" })
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动 Blender 后台渲染。")?;
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err("Blender 未完成效果图。模型文件已保留。".into()),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Blender 渲染超时。模型文件已保留。".into());
            }
        }
    }
    paths::snapshot(&dir.join("studio.png"), 2_475_000)
}

pub(crate) fn render_studio(
    app: &AppHandle,
    dir: &Path,
    use_nine: bool,
    exploded: bool,
) -> Result<Vec<u8>, String> {
    let blender = crate::commands::chat_forma_model::installed_blender()
        .ok_or("没有找到已安装的 Blender，仍可使用本地模型预览。")?;
    let _snapshot = paths::open_result_file(&dir.join("snapshot.3dm"))?;
    let major = if use_nine || installed_system(8).is_none() {
        9
    } else {
        8
    };
    let system = installed_system(major).ok_or("无法读取 3DM 的实际网格。")?;
    let worker = worker_path(app, major)?;
    let _mesh = match prepare_mesh(dir, &worker, &system) {
        Ok(mesh) => mesh,
        Err(error) if major == 9 && !dir.join("studio.json").exists() => {
            let Some(system8) = installed_system(8) else {
                return Err(error);
            };
            let worker8 = worker_path(app, 8)?;
            let inspect = |w: &Path, s: &Path| {
                execute_with_timeout(w, s, dir, INVENTORY, Duration::from_secs(20))
            };
            if !matching_inventories(&inspect(&worker, &system)?, &inspect(&worker8, &system8)?) {
                return Err(error);
            }
            prepare_mesh(dir, &worker8, &system8)?
        }
        Err(error) => return Err(error),
    };
    cycles(dir, &blender, exploded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "Requires installed Blender and an isolated Rhino worker"]
    fn real_cycles_from_immutable_archive() {
        let root = std::path::PathBuf::from(env::var_os("DRAWER_QA_STUDIO_ROOT").unwrap());
        let worker = std::path::PathBuf::from(env::var_os("DRAWER_QA_STUDIO_WORKER").unwrap());
        let system = installed_system(9).unwrap();
        let exe = crate::commands::chat_forma_model::installed_blender().unwrap();
        for (name, exploded) in [("product", false), ("exploded", true)] {
            let dir = root.join(name);
            fs::create_dir(&dir).unwrap();
            fs::copy(root.join("source.3dm"), dir.join("snapshot.3dm")).unwrap();
            let _pin = paths::lock_directories(&dir, false).unwrap();
            let _snapshot = paths::open_result_file(&dir.join("snapshot.3dm")).unwrap();
            let _mesh = prepare_mesh(&dir, &worker, &system).unwrap();
            let png = cycles(&dir, &exe, exploded).unwrap();
            assert!(png.len() > 10000 && resvg::tiny_skia::Pixmap::decode_png(&png).is_ok());
            assert_eq!(
                fs::read(dir.join("snapshot.3dm")).unwrap(),
                fs::read(root.join("source.3dm")).unwrap()
            );
        }
    }
}
