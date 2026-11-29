use serde::Deserialize;
use std::io::Read;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum BrowserOperation {
    Open { url: String, bounds: BrowserBounds },
    Navigate { url: String },
    Bounds { bounds: BrowserBounds },
    Hide,
    Close,
    Back,
    Forward,
    Reload,
}

#[cfg(windows)]
mod native {
    use super::*;
    use serde_json::json;
    use std::{cell::{Cell, RefCell}, rc::Rc};
    use tauri::{
        webview::ScrollBarStyle, AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder,
    };
    use url::Url;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::*, take_pwstr,
        ExecuteScriptCompletedHandler, NavigationCompletedEventHandler, NavigationStartingEventHandler,
        NewWindowRequestedEventHandler, SourceChangedEventHandler,
    };
    use winapi::um::winuser::{
        GetClientRect, IsWindowVisible, SetWindowPos, HWND_TOP, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, SWP_SHOWWINDOW,
    };
    use windows_core::{BOOL, Interface, PWSTR};

    fn allowed(url: &Url) -> bool {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some_and(|host| {
                let host = host.trim_end_matches('.');
                !matches!(host, "tauri.localhost" | "asset.localhost" | "ipc.localhost")
            })
            && url.username().is_empty()
            && url.password().is_none()
    }

    fn address(value: &str) -> Result<Url, String> {
        if value.len() > 4096 {
            return Err("网址过长".into());
        }
        Url::parse(value).ok().filter(allowed).ok_or_else(|| "请输入有效的 HTTP 或 HTTPS 网址".into())
    }

    pub(crate) fn position(view: &WebviewWindow, bounds: BrowserBounds, scale: f64) -> Result<(), String> {
        let BrowserBounds { x, y, width, height } = bounds;
        if ![x, y, width, height].iter().all(|n| n.is_finite() && (0.0..=32_768.0).contains(n))
            || width < 1.0 || height < 1.0
        {
            return Err("浏览器区域尺寸无效".into());
        }
        let pixel = |value: f64| (value * scale).round() as i32;
        let handle = view.hwnd().map_err(|error| error.to_string())?;
        // The guest and the app WebView are siblings in the main HWND. The guest must
        // be above the app WebView while visible, without taking keyboard focus.
        let placed = unsafe {
            SetWindowPos(handle.0 as _, HWND_TOP, pixel(x), pixel(y), pixel(width), pixel(height), SWP_NOACTIVATE | SWP_SHOWWINDOW)
        };
        if placed == 0 { return Err(std::io::Error::last_os_error().to_string()); }
        let mut client = unsafe { std::mem::zeroed() };
        if unsafe { GetClientRect(handle.0 as _, &mut client) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        set_controller_visibility(view, Some((client.right - client.left, client.bottom - client.top)))
    }

    fn set_controller_visibility(view: &WebviewWindow, client_size: Option<(i32, i32)>) -> Result<(), String> {
        // The Win32 child HWND and its initially hidden WebView2 controller have
        // independent visibility states. A shown HWND alone may paint no web content.
        view.with_webview(move |guest| unsafe {
            let controller = guest.controller();
            let result = (|| -> windows_core::Result<()> {
                if let Some((width, height)) = client_size {
                    let mut rect = std::mem::zeroed();
                    controller.Bounds(&mut rect)?;
                    rect.left = 0;
                    rect.top = 0;
                    rect.right = width;
                    rect.bottom = height;
                    controller.SetBounds(rect)?;
                    controller.NotifyParentWindowPositionChanged()?;
                }
                controller.SetIsVisible(client_size.is_some())
            })();
            if let Err(error) = result {
                eprintln!("[workbench-browser] failed to synchronize page bounds: {error}");
            }
        }).map_err(|error| error.to_string())
    }

    pub(crate) fn hide(view: &WebviewWindow) -> Result<(), String> {
        let handle = view.hwnd().map_err(|error| error.to_string())?;
        // Placement shows the child via Win32 without changing Tao's visibility flags.
        let hidden = unsafe {
            SetWindowPos(
                handle.0 as _, std::ptr::null_mut(), 0, 0, 0, 0,
                SWP_HIDEWINDOW | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
            )
        };
        if hidden == 0 { return Err(std::io::Error::last_os_error().to_string()); }
        set_controller_visibility(view, None)
    }

    // Read the top-level address only. Do not inspect the document or its session.
    fn top_level_source(sender: Option<ICoreWebView2>) -> Option<Url> {
        let mut raw = PWSTR::null();
        unsafe { sender?.Source(&mut raw).ok()?; }
        Url::parse(&take_pwstr(raw)).ok().filter(|url| allowed(url) || url.as_str() == "about:blank")
    }

    fn browser_event(app: &AppHandle, tab: &str, url: &Url, loading: bool, committed: bool, error: Option<&str>) {
        let _ = app.emit_to("main", "workbench-browser-navigation", json!({
            "tab": tab, "url": url.as_str(), "loading": loading, "committed": committed, "error": error,
        }));
    }

    fn is_google_sign_in(url: &Url) -> bool {
        url.scheme() == "https"
            && url.host_str().is_some_and(|host| host.trim_end_matches('.') == "accounts.google.com")
            && (url.path() == "/o/oauth2" || url.path().starts_with("/o/oauth2/") || url.path().starts_with("/gsi/"))
    }

    fn navigation_error(status: COREWEBVIEW2_WEB_ERROR_STATUS) -> Option<&'static str> {
        Some(match status {
            COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED => return None,
            COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED => "无法解析这个网址",
            COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT => "连接超时，请重试",
            COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT
            | COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE
            | COREWEBVIEW2_WEB_ERROR_STATUS_DISCONNECTED => "无法连接到网站",
            COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_COMMON_NAME_IS_INCORRECT
            | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_EXPIRED
            | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID
            | COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_REVOKED => "网站证书验证失败",
            _ => "网页加载失败，请重新加载",
        })
    }

    async fn prepare_guest(view: &WebviewWindow, tab: String) -> Result<(), String> {
        let (complete, ready) = tokio::sync::oneshot::channel();
        let app = view.app_handle().clone();
        view.with_webview(move |guest| {
            let result = unsafe {
                (|| {
                    guest.controller().SetZoomFactor(1.0)?;
                    let browser = guest.controller().CoreWebView2()?;
                    let settings = browser.Settings()?;
                    settings.SetIsZoomControlEnabled(false)?;
                    if let Ok(touch) = settings.cast::<ICoreWebView2Settings5>() {
                        touch.SetIsPinchZoomEnabled(false)?;
                    }
                    settings.SetIsWebMessageEnabled(false)?;
                    settings.SetAreHostObjectsAllowed(false)?;
                    settings.SetAreDefaultScriptDialogsEnabled(false)?;
                    settings.SetAreDevToolsEnabled(false)?;

                    let popup = NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()); };
                        let mut raw = PWSTR::null();
                        args.Uri(&mut raw)?;
                        let url = Url::parse(&take_pwstr(raw));
                        let mut initiated = BOOL(0);
                        args.IsUserInitiated(&mut initiated)?;
                        let permit = url.is_ok_and(|url| {
                            (initiated.as_bool() && (allowed(&url) || url.as_str() == "about:blank"))
                                || (allowed(&url) && is_google_sign_in(&url))
                        });
                        // Keep WebView2's native popup and its opener/session relationship.
                        args.SetHandled(!permit)
                    }));
                    browser.add_NewWindowRequested(&popup, &mut 0)?;

                    let pending = Rc::new(RefCell::new(None::<(u64, Url)>));
                    let committed = Rc::new(Cell::new(false));
                    let start_committed = committed.clone();
                    let starting = pending.clone();
                    let start_app = app.clone();
                    let start_tab = tab.clone();
                    let start = NavigationStartingEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()); };
                        let mut raw = PWSTR::null();
                        args.Uri(&mut raw)?;
                        let Ok(url) = Url::parse(&take_pwstr(raw)) else { return Ok(()); };
                        if !allowed(&url) { return Ok(()); }
                        let mut id = 0;
                        args.NavigationId(&mut id)?;
                        start_committed.set(false);
                        browser_event(&start_app, &start_tab, &url, true, false, None);
                        starting.replace(Some((id, url)));
                        Ok(())
                    }));
                    browser.add_NavigationStarting(&start, &mut 0)?;

                    // Same-document navigation (e.g. pushState) can change the address without
                    // another NavigationCompleted. Never promote an in-flight/failed load here.
                    let source_committed = committed.clone();
                    let source_app = app.clone();
                    let source_tab = tab.clone();
                    let source_changed = SourceChangedEventHandler::create(Box::new(move |sender, _| {
                        if source_committed.get() {
                            if let Some(url) = top_level_source(sender) {
                                browser_event(&source_app, &source_tab, &url, false, allowed(&url), None);
                            }
                        }
                        Ok(())
                    }));
                    browser.add_SourceChanged(&source_changed, &mut 0)?;

                    let completed = NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
                        let Some(args) = args else { return Ok(()); };
                        let mut id = 0;
                        args.NavigationId(&mut id)?;
                        if !pending.borrow().as_ref().is_some_and(|(active, _)| *active == id) {
                            return Ok(());
                        }
                        let Some((_, url)) = pending.take() else { return Ok(()); };
                        let mut success = BOOL(0);
                        args.IsSuccess(&mut success)?;
                        let error = if success.as_bool() {
                            None
                        } else {
                            let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                            args.WebErrorStatus(&mut status)?;
                            navigation_error(status)
                        };
                        let actual = top_level_source(sender);
                        let ready = success.as_bool() && actual.as_ref().is_some_and(allowed);
                        committed.set(ready);
                        if ready {
                            if let Some(view) = app.get_webview_window(&format!("workbench-browser-{tab}")) {
                                let _ = view.set_zoom(1.0);
                            }
                        }
                        browser_event(&app, &tab, actual.as_ref().filter(|target| allowed(target)).unwrap_or(&url), false, ready,
                            error.or_else(|| (!ready).then_some("网页导航未完成，请重新加载")));
                        Ok(())
                    }));
                    browser.add_NavigationCompleted(&completed, &mut 0)
                })()
            };
            let _ = complete.send(result.map_err(|error| error.to_string()));
        }).map_err(|error| error.to_string())?;
        ready.await.map_err(|_| "无法初始化独立浏览器".to_string())?
    }

    pub async fn dispatch(window: WebviewWindow, tab: String, operation: BrowserOperation) -> Result<(), String> {
        let app = window.app_handle();
        let label = format!("workbench-browser-{tab}");
        if let BrowserOperation::Open { url, bounds } = operation {
            let url = address(&url)?;
            if app.get_webview_window(&label).is_some() {
                return Err("浏览器标签已经打开".into());
            }
            // A native child window owns its WebView. Attaching a second WebView directly
            // to main would break the WebviewWindow command extractor for desktop features.
            let view = WebviewWindowBuilder::new(app, label, WebviewUrl::External(Url::parse("about:blank").unwrap()))
                .parent_raw(window.hwnd().map_err(|error| error.to_string())?)
                .decorations(false).shadow(false).focused(false).visible(false).skip_taskbar(true)
                .data_directory(app.path().app_data_dir().map_err(|error| error.to_string())?.join("workspace-browser"))
                .scroll_bar_style(ScrollBarStyle::FluentOverlay)
                .devtools(false)
                .disable_drag_drop_handler()
                .initialization_script_for_all_frames(include_str!("workbench_image_drag.js"))
                .on_navigation(|url| url.as_str() == "about:blank" || allowed(url))
                .on_download(|_, _| false)
                .build().map_err(|error| error.to_string())?;
            let result = prepare_guest(&view, tab).await
                .and_then(|_| view.navigate(url).map_err(|error| error.to_string()))
                .and_then(|_| position(&view, bounds, window.scale_factor().map_err(|error| error.to_string())?));
            if result.is_err() { let _ = view.close(); }
            return result;
        }
        let Some(view) = app.get_webview_window(&label) else {
            return if matches!(operation, BrowserOperation::Close | BrowserOperation::Hide) { Ok(()) } else { Err("浏览器标签已关闭".into()) };
        };
        if let BrowserOperation::Bounds { bounds } = operation {
            return position(&view, bounds, window.scale_factor().map_err(|error| error.to_string())?);
        }
        if matches!(operation, BrowserOperation::Hide) {
            return hide(&view);
        }
        let result = match operation {
            BrowserOperation::Navigate { url } => view.navigate(address(&url)?),
            BrowserOperation::Close => view.close(),
            BrowserOperation::Reload => view.reload(),
            operation @ (BrowserOperation::Back | BrowserOperation::Forward) => view.with_webview(move |guest| unsafe {
                if let Ok(browser) = guest.controller().CoreWebView2() {
                    let _ = if matches!(operation, BrowserOperation::Back) { browser.GoBack() } else { browser.GoForward() };
                }
            }),
            BrowserOperation::Open { .. } | BrowserOperation::Bounds { .. } | BrowserOperation::Hide => unreachable!(),
        };
        result.map_err(|error| error.to_string())
    }

    pub async fn read_structure(window: WebviewWindow, tab: String, expected: String) -> Result<String, String> {
        let expected = address(&expected)?;
        let view = window.app_handle().get_webview_window(&format!("workbench-browser-{tab}"))
            .ok_or("浏览器标签已关闭")?;
        let hwnd = view.hwnd().map_err(|error| error.to_string())?.0 as isize;
        let (send, receive) = tokio::sync::oneshot::channel();
        view.with_webview(move |guest| {
            let reply = Rc::new(RefCell::new(Some(send)));
            let capture = (|| -> Result<(), String> {
                if unsafe { IsWindowVisible(hwnd as _) } == 0 { return Err("请先打开并显示目标网页".into()); }
                let browser = unsafe { guest.controller().CoreWebView2() }.map_err(|error| error.to_string())?;
                if top_level_source(Some(browser.clone())).as_ref() != Some(&expected) {
                    return Err("网页已经切换，请重试".into());
                }
                let completion = reply.clone();
                let completed = ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
                    let structure = (|| -> Result<String, String> {
                        status.map_err(|error| error.to_string())?;
                        if result.len() > 64 * 1024 { return Err("页面结构超出读取上限".into()); }
                        let envelope: serde_json::Value = serde_json::from_str(&result).map_err(|error| error.to_string())?;
                        if envelope["url"].as_str().and_then(|url| Url::parse(url).ok()).as_ref() != Some(&expected) {
                            return Err("网页已经切换，请重试".into());
                        }
                        let structure = &envelope["structure"];
                        if !structure["elements"].as_array().is_some_and(|rows| !rows.is_empty()) {
                            return Err("可见区域暂时没有可读取的页面结构".into());
                        }
                        let mut snapshot = structure.clone();
                        snapshot["origin"] = json!(expected.origin().ascii_serialization());
                        serde_json::to_string_pretty(&snapshot).map_err(|error| error.to_string())
                    })();
                    if let Some(send) = completion.borrow_mut().take() { let _ = send.send(structure); }
                    Ok(())
                }));
                let script = webview2_com::CoTaskMemPWSTR::from(include_str!("workbench_page_structure.js"));
                unsafe { browser.ExecuteScript(*script.as_ref().as_pcwstr(), &completed) }.map_err(|error| error.to_string())
            })();
            if let Err(reason) = capture {
                if let Some(send) = reply.borrow_mut().take() { let _ = send.send(Err(reason)); }
            }
        }).map_err(|error| error.to_string())?;
        tokio::time::timeout(std::time::Duration::from_secs(5), receive)
            .await.map_err(|_| "读取网页结构超时")?
            .map_err(|_| "无法读取当前浏览器标签，请确认网页可见并已加载".into())
            .and_then(|result| result)
    }
}

#[cfg(windows)]
pub(crate) use native::position as position_workbench_guest;
#[cfg(windows)]
pub(crate) use native::hide as hide_workbench_guest;

#[tauri::command]
pub async fn workbench_browser_tab(window: WebviewWindow, tab: String, request: BrowserOperation) -> Result<(), String> {
    if !valid_tab(&window, &tab) {
        return Err("无效的浏览器标签".into());
    }
    #[cfg(windows)]
    return native::dispatch(window, tab, request).await;
    #[cfg(not(windows))]
    Err("此平台暂不可用".into())
}

fn valid_tab(window: &WebviewWindow, tab: &str) -> bool {
    window.label() == "main" && tab.len() == 36 && tab.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

#[tauri::command]
pub async fn workbench_browser_page_structure(window: WebviewWindow, tab: String, url: String) -> Result<String, String> {
    if !valid_tab(&window, &tab) { return Err("无效的浏览器标签".into()); }
    #[cfg(windows)]
    return native::read_structure(window, tab, url).await;
    #[cfg(not(windows))]
    Err("此平台暂不可用".into())
}

#[tauri::command]
pub async fn workbench_pick_preview_file(window: WebviewWindow, app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    if window.label() != "main" { return Err("无效的文件预览窗口".into()); }
    let (chosen, selection) = tokio::sync::oneshot::channel();
    app.dialog().file().set_title("打开网页或代码文件").add_filter("网页与代码", &[
        "html", "htm", "svg", "js", "ts", "tsx", "jsx", "css", "json", "md", "txt", "py", "rs", "ps1", "yaml", "yml", "xml", "sql",
    ]).pick_file(move |path| { let _ = chosen.send(path); });
    let Some(path) = selection.await.map_err(|_| "未能选择文件")? else { return Ok(None) };
    let path = path.into_path().map_err(|error| error.to_string())?;
    let mut source = Vec::new();
    let file = std::fs::File::open(&path).map_err(|error| error.to_string())?;
    if !file.metadata().map_err(|error| error.to_string())?.is_file() { return Err("请选择文本文件".into()); }
    const LIMIT: u64 = 512 * 1024;
    file.take(LIMIT + 1).read_to_end(&mut source).map_err(|error| error.to_string())?;
    let truncated = source.len() > LIMIT as usize;
    source.truncate(LIMIT as usize);
    let content = match std::str::from_utf8(&source) {
        Ok(content) => content,
        Err(error) if truncated && error.error_len().is_none() => std::str::from_utf8(&source[..error.valid_up_to()]).map_err(|_| "仅支持 UTF-8 文本")?,
        Err(_) => return Err("仅支持 UTF-8 网页或代码文件".into()),
    };
    Ok(Some(serde_json::json!({ "path": path, "content": content.trim_start_matches('\u{feff}'), "truncated": truncated })))
}
