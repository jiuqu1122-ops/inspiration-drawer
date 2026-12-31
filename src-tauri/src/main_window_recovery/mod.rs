//! Recover only a confirmed main WebView2 exit. The host, task ledger and
//! account stay alive. Never run startup, generation, or submission commands.
mod gate;

use crate::renderer_diagnostics::{self as diagnostics, MainExit};
use gate::{Decision, Gate};
use serde_json::json;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        LazyLock, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow, WebviewWindowBuilder};

static GATE: LazyLock<Mutex<Gate>> = LazyLock::new(Mutex::default);
static EXITING: AtomicBool = AtomicBool::new(false);
static UPDATING: AtomicBool = AtomicBool::new(false);

pub(super) fn shutdown() {
    EXITING.store(true, Ordering::Release);
}

pub(super) fn updating(active: bool) {
    UPDATING.store(active, Ordering::Release);
}

fn stopped() -> bool {
    EXITING.load(Ordering::Acquire) || UPDATING.load(Ordering::Acquire)
}

pub(super) fn defer_reveal() -> bool {
    GATE.lock().is_ok_and(|mut gate| gate.defer_reveal())
}

pub(super) fn on_exit(app: &AppHandle, cause: diagnostics::MainExitReason) {
    if stopped() {
        return;
    }
    // Record against the turns that own this renderer, even if the previous
    // recovery thread is still finishing. No WebView or disk/network calls.
    crate::agent::desktop_harness::dsh_turn::renderer_exited(app, cause);
    let decision = match GATE.lock() {
        Ok(mut gate) => gate.begin(Instant::now()),
        Err(_) => return,
    };
    if decision == Decision::Busy {
        return;
    }
    // Do not touch WebView2 inside the COM failure callback, and never build
    // a replacement window on a synchronous Tauri event handler.
    let app = app.clone();
    thread::spawn(move || {
        let result = recover(&app, decision);
        let reveal = GATE.lock().is_ok_and(|mut gate| gate.finish());
        if stopped() || result == Err("shutdown") {
            return;
        }
        diagnostics::record(
            &app,
            "main",
            "main_recovery_finished",
            json!({
                "ok": result.is_ok(), "stage": result.err(),
            }),
        );
        if result.is_err() && diagnostics::main_exit(&app).is_some() {
            if reveal
                || app.get_webview_window("main").is_none()
                || crate::window_is_visible(&app, "main")
            {
                crate::request_manual_main_reload(&app);
            }
        } else if reveal {
            crate::request_force_rescue(&app, "recovery_reopen");
        }
    });
}

fn recover(app: &AppHandle, decision: Decision) -> Result<(), &'static str> {
    if stopped() || diagnostics::main_exit(app).is_none() {
        return Ok(());
    }
    thread::sleep(Duration::from_millis(300));
    if stopped()
        || std::env::current_exe()
            .is_ok_and(|exe| crate::install_guard::installation_in_progress(&exe))
    {
        return Err("shutdown");
    }
    if decision == Decision::Cooldown {
        return Err("cooldown");
    }
    let Some(exit) = diagnostics::main_exit(app) else {
        return Ok(());
    };
    let main = app.get_webview_window("main").ok_or("missing")?;
    diagnostics::record(
        app,
        "main",
        "main_recovery_started",
        json!({"rebuild": exit == MainExit::Browser}),
    );
    let mut rebuilt = exit == MainExit::Browser;
    if rebuilt {
        rebuild(app, main)?;
    } else {
        main.reload().map_err(|_| "reload")?;
    }
    // RendererReady (not a stale heartbeat) clears the failure in diagnostics.
    let deadline = Instant::now() + Duration::from_secs(25);
    while let Some(current) = diagnostics::main_exit(app) {
        if stopped() || Instant::now() >= deadline {
            return Err("ready");
        }
        if current == MainExit::Browser && !rebuilt {
            rebuild(app, app.get_webview_window("main").ok_or("missing")?)?;
            rebuilt = true;
        }
        thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

fn rebuild(app: &AppHandle, main: WebviewWindow) -> Result<(), &'static str> {
    // A browser exit invalidates the control itself. Reload cannot revive it.
    // Preserve the normal position but never restore the minimized HWND's
    // sentinel coordinates. Always use the trusted packaged entry point.
    let visible = main.is_visible().unwrap_or(false);
    let minimized = main.is_minimized().unwrap_or(false);
    let maximized = main.is_maximized().unwrap_or(false);
    let focused = main.is_focused().unwrap_or(false);
    let position = main.outer_position().ok();
    let size = main.inner_size().ok();
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|c| c.label == "main")
        .ok_or("config")?;
    let builder = WebviewWindowBuilder::from_config(app, config)
        .map_err(|_| "config")?
        .visible(false)
        .focused(false);
    if stopped() || diagnostics::main_exit(app) != Some(MainExit::Browser) {
        return Err("changed");
    }
    main.destroy().map_err(|_| "destroy")?;
    // destroy() is asynchronous. Wait for Tauri to unregister the old label.
    let deadline = Instant::now() + Duration::from_secs(5);
    while app.get_webview_window("main").is_some() {
        if stopped() || Instant::now() >= deadline {
            return Err("unregister");
        }
        thread::sleep(Duration::from_millis(30));
    }
    if stopped() {
        return Err("shutdown");
    }
    let replacement = builder.build().map_err(|_| "rebuild")?;
    diagnostics::attach_main(&replacement);
    crate::configure_main_window(&replacement);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(error) = crate::native_drop::rebind_main(handle) {
            eprintln!("native drop rebind failed: {error}");
        }
    });
    if !minimized {
        if let Some(position) = position {
            let _ = replacement.set_position(position);
        }
        if let Some(size) = size.filter(|size| !maximized && size.width > 0 && size.height > 0) {
            let _ = replacement.set_size(size);
        }
    }
    if maximized {
        let _ = replacement.maximize();
    }
    if visible && !stopped() {
        replacement.show().map_err(|_| "show")?;
        if minimized {
            let _ = replacement.minimize();
        } else if focused {
            let _ = replacement.set_focus();
        }
    }
    Ok(())
}
