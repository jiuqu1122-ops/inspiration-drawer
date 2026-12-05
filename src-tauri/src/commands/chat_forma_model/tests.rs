use super::*;

#[test]
fn only_geometry_and_one_explicit_unit_reach_the_cli() {
    let original = " # units comment\nunits('cm')\ndef block(w) = box(w,w,w)\np = block(2)";
    assert_eq!(normalize_code(original.into()).unwrap(), original);
    assert!(normalize_code("p = sphere(2)".into())
        .unwrap()
        .starts_with("units(\"mm\")\n"));
    for code in [
        "x=load ('fixture.obj')",
        "def load(path)=box(1,1,1)\nx=load('fixture')",
        "run('cmd')",
        "export('outside.glb')",
        "units('mm');units('cm');p=box(1,1,1)",
        "units('parsecs')\np=sphere(2)",
        "x = process.exit(0)",
    ] {
        assert!(normalize_code(code.into()).is_err(), "{code}");
    }
    assert!(normalize_code("x = text3d(\"load(2)\") # load('x')".into()).is_ok());
}

#[test]
fn models_are_scoped_to_exact_session_and_generated_ids() {
    let root = Path::new("generated");
    assert_ne!(
        model_dir(root, "A", "x").unwrap(),
        model_dir(root, "a", "x").unwrap()
    );
    assert_ne!(
        model_dir(root, "a/b", "x").unwrap(),
        model_dir(root, "a_b", "x").unwrap()
    );
    for id in ["../evil", "c:drive", "under/sub", "X", "bad.", ""] {
        assert!(model_dir(root, "session", id).is_err());
    }
}

#[test]
fn competing_edits_and_stop_cannot_replace_an_immutable_revision() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("model");
    let make = |base, title: &str| {
        Draft::prepare(
            &dir,
            "x".into(),
            base,
            Some(title.into()),
            "p=box(2,3,4)".into(),
        )
        .unwrap()
    };
    let first = make(None, "first").publish(&Cancel(None)).unwrap();
    let a = make(Some(1), "winner");
    let b = make(Some(1), "other");
    assert_eq!(a.publish(&Cancel(None)).unwrap().revision, 2);
    assert_eq!(b.publish(&Cancel(None)).unwrap_err(), CONFLICT);
    let stopped = make(Some(2), "cancelled");
    let (tx, rx) = watch::channel(false);
    tx.send_replace(true);
    assert_eq!(stopped.publish(&Cancel(Some(rx))).unwrap_err(), STOPPED);
    assert_eq!(latest(&dir).unwrap(), 2);
    assert_eq!(
        read_text(&first.source_path, CODE_LIMIT).unwrap(),
        first.code
    );
    assert_eq!(fs::read_dir(dir).unwrap().count(), 2);
}

#[test]
fn reads_history_and_inherits_title_across_output_roots() {
    let temp = tempfile::tempdir().unwrap();
    let dirs: Vec<_> = ["one", "two", "default"].iter().map(|name| temp.path().join(name)).collect();
    let index = temp.path().join("head");
    for (i, dir) in dirs.iter().enumerate() {
        let base = current_revision(&dirs, &index).unwrap();
        let title = (i == 0).then(|| "saved title".into());
        let expected = base.as_ref().map(|(_, n)| *n);
        let draft = Draft::prepare_at(dir, "x".into(), expected, base, title, format!("p=box(1,2,{})",i+1)).unwrap();
        let model = draft.publish(&Cancel(None)).unwrap();
        fs::write(&index, model.revision.to_string()).unwrap();
        assert_eq!(model.revision as usize, i+1);
        assert_eq!(model.title, "saved title");
    }
    assert_eq!(locate_revision(&dirs,Some(1)).unwrap().unwrap().0,dirs[0]);
    assert_eq!(locate_revision(&dirs,Some(2)).unwrap().unwrap().0,dirs[1]);
    assert!(current_revision(&dirs[..2],&index).is_err());
}

#[test]
#[ignore = "requires Node 24 and an external Forma CLI or access to the pinned npm archive"]
fn external_cli_builds_reads_and_edits_two_part_scene() {
    tauri::async_runtime::block_on(async {
        let install = tempfile::tempdir().unwrap();
        let local = install.path().to_owned();
        let cli = tokio::task::spawn_blocking(move || engine::locate(&local, &local))
            .await
            .unwrap()
            .unwrap();
        eprintln!("Forma CLI: {}", cli.display());
        let node = engine::node(Some(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/chat-harness/runtime/node.exe"),
        ))
        .unwrap();
        let root = tempfile::tempdir().unwrap();
        let dir = model_dir(root.path(), "session", "test").unwrap();
        let input = "units(\"mm\")\nbase = box(40,20,4)\ncap = cyl(4,8) | move(0,0,6)";
        for (expected, code) in [
            (None, input.to_owned()),
            (Some(1), input.replace("40,20", "60,20")),
        ] {
            let draft = Draft::prepare(
                &dir,
                "test".into(),
                expected,
                expected.is_none().then(|| "模型 A".into()),
                code.clone(),
            )
            .unwrap();
            engine::export(&node, &cli, draft.stage.path(), &Cancel(None))
                .await
                .unwrap();
            let result = draft.publish(&Cancel(None)).unwrap();
            let saved = read(&dir, "test".into(), None).unwrap();
            assert_eq!(
                (saved.revision, &saved.title, &saved.code),
                (result.revision, &result.title, &code)
            );
            assert!(
                saved.model_path.is_absolute()
                    && saved.preview_path.is_absolute()
                    && saved.source_path.is_absolute()
            );
            let bytes = fs::read(&saved.model_path).unwrap();
            let doc = gltf::Gltf::from_slice(&bytes).unwrap();
            assert_eq!(doc.default_scene().unwrap().nodes().count(), 2);
            let pos = doc
                .meshes()
                .find(|m| m.name() == Some("base"))
                .unwrap()
                .primitives()
                .next()
                .unwrap()
                .bounding_box();
            let width_m = if expected.is_some() { 0.060 } else { 0.040 };
            assert!((pos.max[0] - pos.min[0] - width_m).abs() < 1e-6);
            assert!(validate_glb(&bytes[..bytes.len() - 1], std::iter::empty()).is_err());
            assert!(validate_glb(&bytes, ["missing"].into_iter()).is_err());
            let png = fs::read(&saved.preview_path).unwrap();
            assert!(validate_png(&png[..png.len() - 1]).is_err());
        }
        let original = read(&dir, "test".into(), Some(1)).unwrap();
        assert_eq!(original.code, input);
        assert!(Draft::prepare(&dir, "test".into(), Some(1), None, input.into()).is_err());
        let bad = Draft::prepare(&dir, "test".into(), Some(2), None, "p=box(".into()).unwrap();
        assert!(engine::export(&node, &cli, bad.stage.path(), &Cancel(None))
            .await
            .is_err());
        drop(bad);
        assert_eq!(latest(&dir).unwrap(), 2);
        assert!(read(
            &model_dir(root.path(), "other", "test").unwrap(),
            "test".into(),
            None
        )
        .is_err());
    });
}
