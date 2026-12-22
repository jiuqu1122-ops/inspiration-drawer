use super::*;

fn roots(base: &Path) -> ModelRoots {
    ModelRoots {
        generated: base.join("generated/chat"),
        other_generated: vec![base.join("作品/chat")],
        private_workdir: base.join("harness/working-directories/session-a"),
        private_office: base.join("harness/local-features/office"),
        delivery: None,
        project: Some(base.join("project")),
    }
}

#[test]
fn accepts_only_the_requested_sessions_local_model_roots() {
    let temp = tempfile::tempdir().unwrap();
    let mut roots = roots(temp.path());
    let store = roots.generated.join("chat-a");
    let working = &roots.private_workdir;
    let project = roots.project.as_ref().unwrap();
    for allowed in [
        store.join("rhino/abc/threaded.3dm"),
        store.join("模型.3DM"),
        store.join("输出/零件.3dm"),
        roots.other_generated[0].join("chat-a/rhino/file.3dm"),
        working.join("save-as.3dm"),
        project.join("out/parts.3dm"),
    ] {
        assert!(roots.allows("chat-a", &allowed), "{allowed:?}");
    }
    roots.project = Some(temp.path().to_owned()); // Includes both managed parent directories.
    for denied in [
        roots.generated.join("chat-b/other.3dm"),
        roots.other_generated[0].join("chat-b/other.3dm"),
        roots.generated.join("chat-ab/other.3dm"),
        roots
            .private_workdir
            .with_file_name("session-b")
            .join("other.3dm"),
        store.join("image.png"),
        temp.path().with_file_name("peer").join("other.3dm"),
    ] {
        assert!(!roots.allows("chat-a", &denied), "{denied:?}");
    }
}

#[test]
fn native_model_previews_require_exact_delivery_even_when_cached_or_inside_a_project() {
    use crate::commands::chat_files::native_delivery;
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().join(".results with spaces");
    let mut roots = roots(&base);
    roots.project = Some(base.clone());
    let account = "a".repeat(64);
    let scope = native_delivery::scope(&account, "chat-a").unwrap();
    let cache = base.join("cache");
    let registered = [roots.generated.clone(), roots.other_generated[0].clone()];
    for dir in [
        registered[0].join("office"),
        registered[1].join("office"),
        roots.private_office.clone(),
    ] {
        let file = dir.join(&scope)
            .join("artifact-AA443x/88888888-8844-4444-aacc-eeeeeeeeeeee/预览.3dm");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"3D Geometry File Format   80").unwrap();
        let preview = |roots: &ModelRoots, session: &str| {
            prepare_preview(roots, &cache, session, &file, PreviewView::Render, |dir, _| {
                assert!(dir.join("snapshot.3dm").is_file());
                Ok(resvg::tiny_skia::Pixmap::new(2, 2).unwrap().encode_png().unwrap())
            }).unwrap()
        };
        assert!(preview(&roots, "chat-a").is_none());
        assert!(preview(&roots, "office").is_none());
        let candidate = native_delivery::candidate(
            &file, &account, "chat-a", &registered, &roots.private_office,
        ).unwrap().unwrap();
        roots.delivery = Some(("chat-a".into(), candidate));
        assert!(preview(&roots, "chat-a").unwrap().is_file());
        assert!(!roots.allows("chat-a", &file.with_file_name("other.3dm")));
        assert!(preview(&roots, "chat-b").is_none());
        roots.delivery = None;
        assert!(preview(&roots, "chat-a").is_none());
    }
}

#[test]
fn content_cache_reuses_repairs_and_refuses_redirected_model_files() {
    let temp = tempfile::tempdir().unwrap();
    let roots = roots(temp.path());
    let cache = temp.path().join("cache");
    let folder = roots.generated.join("chat-a/rhino/work");
    fs::create_dir_all(&folder).unwrap();
    let model = folder.join("script-model.3dm");
    let before = b"3D Geometry File Format   A";
    let after = b"3D Geometry File Format   B";
    fs::write(&model, before).unwrap();
    let decoy = folder.join("script-model.png");
    fs::write(&decoy, b"stale sibling").unwrap();
    let image = resvg::tiny_skia::Pixmap::new(2, 2)
        .unwrap()
        .encode_png()
        .unwrap();
    let render = |dir: &Path, _: bool| {
        assert_eq!(
            fs::read(dir.join("snapshot.3dm")).unwrap(),
            fs::read(&model).unwrap()
        );
        Ok(image.clone())
    };
    let preview = || {
        prepare_preview(&roots, &cache, "chat-a", &model, PreviewView::Sheet, render)
            .unwrap()
            .unwrap()
    };
    let first = preview();
    assert!(
        first.is_absolute() && first.starts_with(&cache) && valid_png(&fs::read(&first).unwrap())
    );
    assert_eq!(
        Some(first.clone()),
        prepare_preview(
            &roots,
            &cache,
            "chat-a",
            &model,
            PreviewView::Sheet,
            |_, _| panic!("cache miss")
        )
        .unwrap()
    );
    let single = |run| {
        prepare_preview(
            &roots,
            &cache,
            "chat-a",
            &model,
            PreviewView::Render,
            |dir, nine| {
                if run {
                    render(dir, nine)
                } else {
                    Err("no complete geometry".into())
                }
            },
        )
    };
    assert!(single(false).is_err(), "a sheet is not a cached render");
    let rendered = single(true).unwrap().unwrap();
    assert_ne!(first, rendered);
    let studio = |view| prepare_preview(&roots, &cache, "chat-a", &model, view, render).unwrap().unwrap();
    let product = studio(PreviewView::Product);
    let exploded = studio(PreviewView::Exploded);
    assert_ne!(product, exploded);
    assert_eq!(product, studio(PreviewView::Product));
    for view in [product, exploded] {
        assert_ne!(view, first);
        assert_ne!(view, rendered);
    }
    assert_eq!(single(false).unwrap().unwrap(), rendered);
    fs::write(&first, b"truncated png").unwrap();
    let repaired = preview();
    assert_ne!(first, repaired);
    assert_eq!(fs::read(&repaired).unwrap(), image);
    assert_eq!(preview(), repaired);
    let time = fs::metadata(&model).unwrap().modified().unwrap();
    fs::write(&model, after).unwrap();
    fs::File::options()
        .write(true)
        .open(&model)
        .unwrap()
        .set_modified(time)
        .unwrap();
    assert_ne!(preview(), repaired);
    assert_eq!(fs::read(&model).unwrap(), after);
    assert_eq!(fs::read(&decoy).unwrap(), b"stale sibling");
    let outside = temp.path().join("outside.3dm");
    fs::write(&outside, before).unwrap();
    let link = folder.join("linked.3dm");
    fs::hard_link(&outside, &link).unwrap();
    for denied in [
        &link,
        &outside,
        &folder.join("..").join("work/script-model.3dm"),
    ] {
        assert_eq!(
            None,
            prepare_preview(
                &roots,
                &cache,
                "chat-a",
                denied,
                PreviewView::Render,
                |_, _| panic!("untrusted")
            )
            .unwrap()
        );
    }
    assert_eq!(
        None,
        prepare_preview(
            &roots,
            &cache,
            "chat-b",
            &model,
            PreviewView::Render,
            |_, _| panic!("cross-session")
        )
        .unwrap()
    );
    let untouched = temp.path().join("outside.png");
    fs::write(&untouched, &image).unwrap();
    fs::remove_file(&repaired).unwrap();
    fs::hard_link(&untouched, &repaired).unwrap();
    fs::write(&model, before).unwrap();
    assert_ne!(preview(), repaired);
    assert_eq!(fs::read(&untouched).unwrap(), image);
}

/// Run with DRAWER_RHINO_MODEL and DRAWER_RHINO_CONVERSATION pointing to a real
/// local delivery. Uses the production command and packaged worker, with an
/// isolated, invisible WebView and no application setup or modeling connection.
#[test]
#[ignore = "requires a local Rhino installation and a generated model"]
fn actual_tauri_command_with_packaged_worker() {
    let model = PathBuf::from(std::env::var_os("DRAWER_RHINO_MODEL").expect("DRAWER_RHINO_MODEL"));
    let conversation =
        std::env::var("DRAWER_RHINO_CONVERSATION").expect("DRAWER_RHINO_CONVERSATION");
    let before = Sha256::digest(fs::read(&model).unwrap());
    let temp = tempfile::tempdir().unwrap();
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    if let Ok(id) = std::env::var("DRAWER_RHINO_TEST_IDENTIFIER") {
        context.config_mut().identifier = id;
    }
    let mut args = serde_json::json!({ "conversationId": conversation, "path": model });
    if let Ok(view) = std::env::var("DRAWER_RHINO_TEST_VIEW") {
        assert!(matches!(view.as_str(), "sheet" | "render" | "product" | "exploded"));
        args["view"] = view.into();
    }
    let page = r#"<!doctype html><body><script>
    onload = async () => {
      let result;
      try {
        const api = window.__TAURI_INTERNALS__, args = ARGUMENTS;
        const preview = a => api.invoke('chat_rhino_model_preview', a);
        if (await preview({...args, conversationId:'foreign-preview-test-session'}) !== null) throw Error('foreign model');
        const path = await preview(args);
        if (!path || await preview(args) !== path) throw Error('missing or unstable cache');
        if (['product', 'exploded'].includes(args.view) && !path.includes('cycles-' + args.view + '-'))
          throw Error('unexpected renderer');
        const image = new Image();
        image.src = api.convertFileSrc(path, 'asset');
        await image.decode();
        result = {path, width:image.naturalWidth, height:image.naturalHeight};
      } catch (e) { result = {error:String(e)}; }
      await fetch('/result', {method:'POST', body:JSON.stringify(result)});
    };
    </script>"#.replace("ARGUMENTS", &args.to_string());
    let (send, recv) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(AgentRuntimeState::default())
        .invoke_handler(tauri::generate_handler![super::chat_rhino_model_preview])
        .register_uri_scheme_protocol("previewtest", move |ctx, request| {
            if request.uri().path() == "/result" {
                send.send(request.body().clone()).unwrap();
                ctx.app_handle().exit(0);
            }
            tauri::http::Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .body(page.as_bytes().to_vec())
                .unwrap()
        })
        .build(context)
        .unwrap();
    let _window = tauri::WebviewWindowBuilder::new(
        &app,
        "main",
        tauri::WebviewUrl::External("http://previewtest.localhost/".parse().unwrap()),
    )
    .visible(false)
    .data_directory(temp.path().to_owned())
    .build()
    .unwrap();
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(180));
        handle.exit(1);
    });
    assert_eq!(app.run_return(|_, _| {}), 0);
    let result: serde_json::Value = serde_json::from_slice(&recv.try_recv().unwrap()).unwrap();
    assert!(result["error"].is_null(), "{result}");
    assert!(result["width"].as_u64().unwrap() > 0 && result["height"].as_u64().unwrap() > 0);
    let output = PathBuf::from(result["path"].as_str().unwrap());
    if std::env::var_os("DRAWER_EXPECT_RHINO9").is_some() {
        assert!(
            output
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("r9-"),
            "expected the Rhino 9-only route"
        );
    }
    assert!(output.is_absolute() && valid_png(&fs::read(&output).unwrap()));
    assert_eq!(Sha256::digest(fs::read(model).unwrap()), before);
    println!("Native IPC + asset protocol: {result}");
}
