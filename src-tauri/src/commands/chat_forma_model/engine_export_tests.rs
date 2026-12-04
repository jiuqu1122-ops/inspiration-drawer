use super::*;
use std::{fs, io::Read};

const ASSEMBLY: &str = r#"units("cm")
body = box(1,2,3)
_bolt = box(0.4,0.6,0.8)
inst(_bolt, at=[(5,0,0),(10,0,0)], name="bolt")
"#;

#[test]
fn save_as_accepts_only_engine_formats() {
    let stage = tempfile::tempdir().unwrap();
    tauri::async_runtime::block_on(async {
        for format in ["stp", "STEP", "glb", "png", "blend", "", "../outside.obj"] {
            let error = export_scene(
                Path::new("unused"),
                Path::new("unused"),
                stage.path(),
                format,
            )
            .await
            .unwrap_err();
            assert!(error.contains("不支持"), "{error}");
        }
    });
    assert_eq!(fs::read_dir(stage.path()).unwrap().count(), 0);
}

fn verify_step(text: &str) {
    assert!(text.starts_with("ISO-10303-21;") && text.trim_end().ends_with("END-ISO-10303-21;"));
    assert!(text.contains("SI_UNIT(.CENTI.,.METRE.)"));
    let mut ids = Vec::new();
    for name in ["body", "bolt_0", "bolt_1"] {
        let solid = text
            .lines()
            .find(|line| line.contains(&format!("=MANIFOLD_SOLID_BREP('{name}',")))
            .unwrap();
        ids.push(solid.split_once('=').unwrap().0);
    }
    assert!(text.contains(&format!(
        "ADVANCED_BREP_SHAPE_REPRESENTATION('forma_scene',({}),",
        ids.join(",")
    )));
    assert_eq!(text.matches("=CLOSED_SHELL(").count(), 3);
}

fn verify_stl(bytes: &[u8]) {
    let triangles = u32::from_le_bytes(bytes[80..84].try_into().unwrap());
    assert_eq!(triangles, 36);
    assert_eq!(bytes.len(), 84 + 50 * triangles as usize);
    // Each separated box owns twelve triangles. Check the coordinates of every
    // vertex so a repeated prototype at the origin cannot satisfy the count.
    let mut counts = [0; 3];
    for triangle in bytes[84..].chunks_exact(50) {
        let xs: Vec<_> = triangle[12..48]
            .chunks_exact(12)
            .map(|vertex| f32::from_le_bytes(vertex[..4].try_into().unwrap()))
            .collect();
        let cluster = [(-0.5, 0.5), (4.799, 5.201), (9.799, 10.201)]
            .iter()
            .position(|(min, max)| xs.iter().all(|x| x >= min && x <= max))
            .unwrap();
        counts[cluster] += 1;
    }
    assert_eq!(counts, [12, 12, 12]);
}

fn verify_obj(text: &str) {
    let groups: Vec<_> = text.split("\no ").skip(1).collect();
    assert_eq!(groups.len(), 3);
    for (group, (name, x)) in groups.iter().zip([
        ("body", "-0.500000"),
        ("bolt_0", "4.800000"),
        ("bolt_1", "9.800000"),
    ]) {
        assert_eq!(group.lines().next(), Some(name));
        assert!(group.contains(&format!("\nv {x} ")));
        assert_eq!(
            group.lines().filter(|line| line.starts_with("v ")).count(),
            8
        );
        assert_eq!(
            group.lines().filter(|line| line.starts_with("f ")).count(),
            6
        );
    }
}

fn verify_3mf(path: &Path) {
    let mut zip = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    let mut model = String::new();
    zip.by_name("3D/3dmodel.model")
        .unwrap()
        .read_to_string(&mut model)
        .unwrap();
    assert!(model.contains("<model unit=\"centimeter\""));
    assert_eq!(model.matches("<object ").count(), 3);
    for (id, name) in [(1, "body"), (2, "bolt_0"), (3, "bolt_1")] {
        assert!(model.contains(&format!("<object id=\"{id}\" name=\"{name}\"")));
        assert!(model.contains(&format!("<item objectid=\"{id}\"")));
    }
    assert_eq!(model.matches("<triangle ").count(), 36);
}

#[test]
#[ignore = "requires external pinned Forma CLI and Node 24"]
fn real_cli_exports_scene_in_five_formats() {
    let stage = tempfile::tempdir().unwrap();
    let root = stage.path();
    let cli = locate(root, root).unwrap();
    let node = node(Some(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/chat-harness/runtime/node.exe"),
    ))
    .unwrap();
    fs::write(root.join("scene.forma"), ASSEMBLY).unwrap();
    tauri::async_runtime::block_on(async {
        for ext in ["step", "stl", "obj", "3mf", "svg"] {
            export_scene(&node, &cli, root, ext).await.unwrap();
        }
        verify_step(&fs::read_to_string(root.join("export.step")).unwrap());
        verify_stl(&fs::read(root.join("export.stl")).unwrap());
        verify_obj(&fs::read_to_string(root.join("export.obj")).unwrap());
        verify_3mf(&root.join("export.3mf"));
        let svg = fs::read_to_string(root.join("export.svg")).unwrap();
        for label in [
            "FRONT (X-Z)",
            "RIGHT (Y-Z)",
            "TOP (X-Y)",
            "ISOMETRIC 3/4",
            "SIZE: 10.700 x 2.000 x 3.000 cm",
            "MESH: V=24 F=18",
        ] {
            assert!(svg.contains(label), "{label}");
        }
        assert!(svg.trim_end().ends_with("</svg>"));

        // A prototype alone has no visible geometry. Keep the last valid stage
        // output if a retry fails, and leave no partial files for the caller.
        fs::write(
            root.join("scene.forma"),
            "units(\"mm\")\n_only = box(1,1,1)",
        )
        .unwrap();
        assert!(export_scene(&node, &cli, root, "svg").await.is_err());
        assert_eq!(fs::read_to_string(root.join("export.svg")).unwrap(), svg);
        assert_eq!(
            fs::read_dir(root)
                .unwrap()
                .filter(|entry| entry
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".export-"))
                .count(),
            0
        );
    });
}
