//! Convert one host-selected Forma revision with Blender's built-in glTF importer.
use std::{
    env,
    ffi::OsStr,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};

const BIN: &str = if cfg!(windows) {
    "blender.exe"
} else {
    "blender"
};
const INSTALL: &str = "请安装带 glTF 导入器的 Blender（支持 Steam 版），或将 BLENDER_BIN 设为 Blender 可执行文件的绝对路径。";

// All paths passed to Python are private, fixed names. The GLB already uses metres.
const CONVERT: &str = r#"import bpy, os
from mathutils import Vector
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = 'METRIC'
if 'gltf' not in dir(bpy.ops.import_scene):
    raise RuntimeError('Missing glTF 2.0 importer; please repair your Blender installation')
if bpy.ops.import_scene.gltf(filepath=os.path.abspath('input.glb')) != {'FINISHED'}:
    raise RuntimeError('glTF import failed')
meshes = [o for o in scene.objects if o.type == 'MESH' and len(o.data.polygons)]
if not meshes:
    raise RuntimeError('The GLB contains no mesh faces')
# Frame small engineering parts in the saved viewport without changing object transforms.
corners = [o.matrix_world @ Vector(p) for o in meshes for p in o.bound_box]
lo = Vector(tuple(min(p[i] for p in corners) for i in range(3)))
hi = Vector(tuple(max(p[i] for p in corners) for i in range(3)))
for area in bpy.context.screen.areas:
    if area.type == 'VIEW_3D':
        space = area.spaces.active
        space.region_3d.view_location = (lo + hi) * 0.5
        space.region_3d.view_distance = max((hi - lo).length * 1.8, 1e-5)
        space.clip_start = min(space.clip_start, space.region_3d.view_distance / 1000)
        space.shading.color_type = 'MATERIAL'
bpy.ops.file.pack_all()
bpy.context.preferences.filepaths.save_version = 0
if bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('result.blend'), compress=False) != {'FINISHED'}:
    raise RuntimeError('Blender could not save the scene')
"#;

fn blender_executable(path: &Path) -> Option<PathBuf> {
    let blender_name = |p: &Path| p.file_name().is_some_and(|n| n.eq_ignore_ascii_case(BIN));
    if !path.is_absolute() || !blender_name(path) {
        return None;
    }
    let path = fs::canonicalize(path).ok()?;
    if !blender_name(&path) || !path.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.metadata().ok()?.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(path)
}

#[cfg(windows)]
fn windows_candidates() -> Vec<PathBuf> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, ptr};
    use winapi::um::winreg::{RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let mut paths = Vec::new();
    // Same Steam uninstall record used by harness-host/features/blender-locator.ps1.
    // Read it natively, including secondary libraries, without starting a shell.
    let name: Vec<_> = "InstallLocation".encode_utf16().chain([0]).collect();
    for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        for subkey in [
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Steam App 365670",
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Steam App 365670",
        ] {
            let key: Vec<_> = subkey.encode_utf16().chain([0]).collect();
            let mut value = [0u16; 4096];
            let mut size = std::mem::size_of_val(&value) as u32;
            let status = unsafe {
                RegGetValueW(
                    root,
                    key.as_ptr(),
                    name.as_ptr(),
                    RRF_RT_REG_SZ,
                    ptr::null_mut(),
                    value.as_mut_ptr().cast(),
                    &mut size,
                )
            };
            if status == 0 && size >= 2 {
                let dir = OsString::from_wide(&value[..size as usize / 2 - 1]);
                paths.push(PathBuf::from(dir).join(BIN));
            }
        }
    }
    let roots = env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .into_iter()
        .chain(env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Programs")));
    for root in roots {
        let Ok(dirs) = fs::read_dir(root.join("Blender Foundation")) else {
            continue;
        };
        let mut versions: Vec<_> = dirs
            .flatten()
            .filter(|d| d.file_name().to_string_lossy().starts_with("Blender "))
            .map(|d| d.path().join(BIN))
            .collect();
        versions.sort_by(|a, b| b.cmp(a));
        paths.extend(versions);
    }
    paths
}

// Preview requests never accept executable paths from model arguments, project files or PATH.
#[cfg(windows)]
pub(crate) fn installed_blender() -> Option<PathBuf> {
    windows_candidates().iter().find_map(|path| blender_executable(path))
}

fn locate(override_bin: Option<&OsStr>) -> Result<PathBuf, String> {
    if let Some(value) = override_bin.filter(|v| !v.to_string_lossy().trim().is_empty()) {
        return blender_executable(Path::new(value))
            .ok_or_else(|| format!("BLENDER_BIN 无效。{INSTALL}"));
    }
    let search = env::var_os("PATH").unwrap_or_default();
    let paths = env::split_paths(&search)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(BIN));
    #[cfg(windows)]
    let paths = paths.chain(windows_candidates());
    #[cfg(not(windows))]
    let paths = paths.chain([
        PathBuf::from("/Applications/Blender.app/Contents/MacOS/Blender"),
        PathBuf::from("/usr/local/bin/blender"),
        PathBuf::from("/usr/bin/blender"),
    ]);
    paths
        .filter_map(|p| blender_executable(&p))
        .next()
        .ok_or_else(|| INSTALL.into())
}

// The importer logs each mesh; a verbose successful import should still finish.
async fn log_tail(mut pipe: impl tokio::io::AsyncRead + Unpin) -> Result<Vec<u8>, String> {
    let mut block = [0u8; 2048];
    let mut tail = Vec::with_capacity(block.len());
    loop {
        let n = pipe.read(&mut block).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(tail);
        }
        let discard = (tail.len() + n).saturating_sub(block.len());
        tail.drain(..discard);
        tail.extend_from_slice(&block[..n]);
    }
}

async fn convert(bin: &Path, stage: &Path, budget: Duration) -> Result<(), String> {
    let mut cmd = Command::new(bin);
    cmd.current_dir(stage)
        .env_clear()
        .env("HOME", stage)
        .env("USERPROFILE", stage)
        .env("APPDATA", stage)
        .env("LOCALAPPDATA", stage)
        .env("TEMP", stage)
        .env("TMP", stage)
        .env("TMPDIR", stage);
    for key in ["SystemRoot", "WINDIR"] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = cmd
        .args([
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "--python-exit-code",
            "1",
            "--python-expr",
            CONVERT,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("启动 Blender 失败：{e}。{INSTALL}"))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let run = futures_util::future::try_join3(log_tail(stdout), log_tail(stderr), async {
        child.wait().await.map_err(|e| e.to_string())
    });
    let result = tokio::time::timeout(budget, run)
        .await
        .map_err(|_| format!("Blender 导出超时（{} ms）", budget.as_millis()))
        .and_then(|r| r);
    let (out, err, status) = match result {
        Ok(done) => done,
        Err(reason) => {
            let _ = child.kill().await;
            return Err(reason);
        }
    };
    if !status.success() {
        let log = if err.is_empty() { &out } else { &err };
        return Err(format!(
            "Blender 导出失败（{status}）：{}",
            String::from_utf8_lossy(log).trim()
        ));
    }
    Ok(())
}

pub(super) async fn export_scene(glb: &Path, output: &Path) -> Result<(), String> {
    let source = glb.to_owned();
    let dir = output
        .parent()
        .filter(|p| p.is_absolute())
        .ok_or("无效的 Blender 导出目录")?
        .to_owned();
    let (bin, stage) = tokio::task::spawn_blocking(move || -> Result<_, String> {
        let bin = locate(env::var_os("BLENDER_BIN").as_deref())?;
        let bytes = super::snapshot(&source, 64 << 20)?;
        super::validate_glb(&bytes, std::iter::empty())?;
        let stage = tempfile::Builder::new()
            .prefix(".forma-blend-")
            .tempdir_in(dir)
            .map_err(|e| e.to_string())?;
        fs::write(stage.path().join("input.glb"), bytes).map_err(|e| e.to_string())?;
        Ok((bin, stage))
    })
    .await
    .map_err(|e| e.to_string())??;
    convert(&bin, stage.path(), Duration::from_secs(120)).await?;
    let blend = stage.path().join("result.blend");
    let mut header = [0; 12];
    if fs::File::open(&blend)
        .and_then(|mut f| f.read_exact(&mut header))
        .is_err()
        || !header.starts_with(b"BLENDER")
    {
        return Err("Blender 未生成有效的 .blend 文件".into());
    }
    fs::rename(blend, output).map_err(|e| format!("保存 Blender 文件失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn program_override_must_resolve_to_a_blender_binary() {
        let temp = tempfile::tempdir().unwrap();
        let shell = temp
            .path()
            .join(if cfg!(windows) { "cmd.exe" } else { "sh" });
        fs::write(&shell, b"").unwrap();
        for bad in [
            shell.as_path(),
            Path::new(BIN),
            &temp.path().join("blender.cmd"),
        ] {
            assert!(locate(Some(bad.as_os_str())).unwrap_err().contains(INSTALL));
        }
    }

    #[test]
    fn verbose_import_keeps_its_final_diagnostic() {
        let mut bytes = vec![b'.'; 150_000];
        bytes.extend_from_slice(b"last line");
        let tail = tauri::async_runtime::block_on(log_tail(&bytes[..])).unwrap();
        assert_eq!(tail, bytes[bytes.len() - 2048..]);
    }

    #[test]
    fn failed_export_leaves_existing_output_and_no_stage() {
        tauri::async_runtime::block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let source = temp.path().join("invalid.glb");
            let out = temp.path().join("previous.blend");
            fs::write(&source, b"invalid glTF").unwrap();
            fs::write(&out, b"previous file").unwrap();
            assert!(export_scene(&source, &out).await.is_err());
            assert_eq!(fs::read(&out).unwrap(), b"previous file");
            assert_eq!(temp.path().read_dir().unwrap().count(), 2);
        });
    }

    #[test]
    #[ignore = "requires installed Blender and FORMA_TEST_GLB pointing to a committed Forma GLB"]
    fn real_blender_reopens_and_matches_the_selected_glb() {
        tauri::async_runtime::block_on(async {
            let source = PathBuf::from(env::var_os("FORMA_TEST_GLB").expect("FORMA_TEST_GLB"));
            let evidence = env::var_os("FORMA_TEST_BLEND_DIR");
            let temp = match &evidence {
                Some(dir) => tempfile::Builder::new()
                    .prefix("blend-qa-")
                    .tempdir_in(dir)
                    .unwrap(),
                None => tempfile::tempdir().unwrap(),
            };
            let bin = locate(env::var_os("BLENDER_BIN").as_deref()).unwrap();
            let out = temp.path().join("模型 rev2.blend");
            export_scene(&source, &out).await.unwrap();
            // Open the .blend first in a new Blender process. Then import the original GLB
            // in a fresh scene and compare world transforms, mesh coordinates and PBR values.
            let inspect = r#"import bpy, hashlib, json, sys
from array import array
def inventory():
    result = {}
    for o in bpy.context.scene.objects:
        if o.type != 'MESH':
            continue
        m = o.data
        coords = array('f', [0]) * (len(m.vertices) * 3)
        m.vertices.foreach_get('co', coords)
        indices = array('i', [0]) * len(m.loops)
        m.loops.foreach_get('vertex_index', indices)
        materials = []
        for slot in o.material_slots:
            mat = slot.material
            bsdf = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
            materials.append([mat.name, list(bsdf.inputs['Base Color'].default_value),
                              bsdf.inputs['Metallic'].default_value, bsdf.inputs['Roughness'].default_value])
        result[o.name] = dict(transform=[list(row) for row in o.matrix_world], dims=list(o.dimensions),
                              mesh=hashlib.sha256(coords.tobytes() + indices.tobytes()).hexdigest(),
                              faces=len(m.polygons), materials=materials)
    return result
saved = inventory()
assert saved and not bpy.data.libraries and all(i.packed_file for i in bpy.data.images if i.source == 'FILE')
bpy.ops.wm.read_factory_settings(use_empty=True)
assert bpy.ops.import_scene.gltf(filepath=sys.argv[-1]) == {'FINISHED'}
assert saved == inventory(), 'The saved scene differs from its source GLB'
print('FORMA_BLEND_READBACK ' + json.dumps(saved, ensure_ascii=True))
"#;
            let mut check = Command::new(&bin);
            #[cfg(windows)]
            check.creation_flags(0x08000000);
            let report = tokio::time::timeout(
                Duration::from_secs(60),
                check
                    .args(["--background", "--factory-startup", "--disable-autoexec"])
                    .arg(&out)
                    .args(["--python-exit-code", "1", "--python-expr", inspect, "--"])
                    .arg(&source)
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(
                report.status.success(),
                "{} {}",
                String::from_utf8_lossy(&report.stdout),
                String::from_utf8_lossy(&report.stderr)
            );
            let log = String::from_utf8_lossy(&report.stdout);
            eprintln!(
                "{}",
                log.lines()
                    .find(|s| s.starts_with("FORMA_BLEND_READBACK "))
                    .unwrap()
            );
            // The same fixed conversion must surface importer failures and reap a timed-out process.
            let bad = tempfile::tempdir_in(temp.path()).unwrap();
            fs::write(bad.path().join("input.glb"), b"not a GLB").unwrap();
            assert!(convert(&bin, bad.path(), Duration::from_secs(45))
                .await
                .unwrap_err()
                .contains("Blender 导出失败"));
            assert!(convert(&bin, bad.path(), Duration::from_millis(1))
                .await
                .unwrap_err()
                .contains("超时"));
            bad.close().unwrap();
            assert_eq!(temp.path().read_dir().unwrap().count(), 1);
            if evidence.is_some() {
                eprintln!("Readback verified: {}", temp.keep().display());
            }
        });
    }
}
