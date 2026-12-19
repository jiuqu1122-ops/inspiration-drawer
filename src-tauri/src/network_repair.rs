//! App-only repair. Never edit the registry, DNS, hosts or a proxy process.
use crate::{
    build_async_http_client_for_route_with_redirects, effective_proxy_route,
    network_proxy_config_path, proxy_route_label, EffectiveProxy, INSPIRATION_SPACE_API_BASE_URL,
};
use std::{
    fs,
    io::Write,
    path::Path,
    sync::{Mutex, MutexGuard},
};

pub(super) fn lock() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

// One atomic change, retaining the original setting locally for undo. Existing
// single-line network_proxy.txt files need no migration.
const DIRECT: &str = "#drawer-direct-v1\n";
#[derive(Default, PartialEq, Eq)]
pub(super) struct Config {
    pub direct: bool,
    pub proxy: String,
}
fn load(path: &Path) -> Result<Config, String> {
    let value = match fs::read_to_string(path) {
        Ok(value) => value,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => return Err("无法读取应用的代理配置，未做更改。".into()),
    };
    Ok(Config {
        direct: value.starts_with(DIRECT),
        proxy: value
            .strip_prefix(DIRECT)
            .unwrap_or(&value)
            .trim()
            .to_string(),
    })
}
pub(super) fn read(app: &tauri::AppHandle) -> Config {
    load(&network_proxy_config_path(app)).unwrap_or_default()
}

fn set_direct(path: &Path, original: &Config, enable: bool) -> Result<(), String> {
    if load(path)? != *original {
        return Err("网络配置已经变化，请重新检测。".into());
    }
    if original.direct == enable {
        return Ok(());
    }
    let error = "无法更新应用网络设置，原设置已保留。";
    let mut tmp =
        tempfile::NamedTempFile::new_in(path.parent().ok_or(error)?).map_err(|_| error)?;
    if enable {
        tmp.write_all(DIRECT.as_bytes()).map_err(|_| error)?;
    }
    tmp.write_all(original.proxy.as_bytes())
        .map_err(|_| error)?;
    tmp.persist(path).map_err(|_| error)?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Probe {
    Healthy,
    InvalidReply,
    Unreachable,
}

async fn probe(route: Option<&EffectiveProxy>, url: &str) -> Probe {
    let Ok(client) = build_async_http_client_for_route_with_redirects(route, 6, false) else {
        return Probe::Unreachable;
    };
    let Ok(mut response) = client.get(url).send().await else {
        return Probe::Unreachable;
    };
    if matches!(response.status().as_u16(), 407 | 502 | 504) {
        return Probe::Unreachable;
    }
    if response.status().as_u16() != 200 {
        return Probe::InvalidReply;
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(data)) if body.len() + data.len() <= 4096 => body.extend_from_slice(&data),
            Ok(None) => break,
            _ => return Probe::InvalidReply,
        }
    }
    match serde_json::from_slice::<serde_json::Value>(&body) {
        Ok(value) if value["status"] == "ok" && value["database"] == "ok" => Probe::Healthy,
        _ => Probe::InvalidReply,
    }
}

fn decision(current: Probe, direct: Option<Probe>) -> (bool, &'static str) {
    match (current, direct) {
        (Probe::Healthy, _) => (false, "当前连接正常，已保留原设置。"),
        (Probe::Unreachable, Some(Probe::Healthy)) => (
            true,
            "代理连接失败，已切换到可用的直连。请重试之前失败的请求。",
        ),
        (Probe::InvalidReply, _) | (_, Some(Probe::InvalidReply)) => (
            false,
            "服务响应异常，请稍后重试或检查网络登录状态。已保留原设置。",
        ),
        (_, Some(_)) => (
            false,
            "代理与直连都无法连接，请检查网络和防火墙。已保留原设置。",
        ),
        (_, None) => (
            false,
            "直连无法访问服务，请检查网络或尝试可用的代理。已保留原设置。",
        ),
    }
}

#[derive(serde::Serialize)]
pub(super) struct Status {
    direct: bool,
    route: &'static str,
    message: String,
}
fn status(app: &tauri::AppHandle, message: String) -> Result<Status, String> {
    Ok(Status {
        direct: load(&network_proxy_config_path(app))?.direct,
        route: proxy_route_label(effective_proxy_route(Some(app), None).as_ref()),
        message,
    })
}

#[tauri::command]
pub(super) fn network_repair_status(app_handle: tauri::AppHandle) -> Result<Status, String> {
    status(&app_handle, String::new())
}

#[tauri::command]
pub(super) async fn repair_network(app_handle: tauri::AppHandle) -> Result<Status, String> {
    let path = network_proxy_config_path(&app_handle);
    let (config, route) = {
        let _guard = lock();
        (load(&path)?, effective_proxy_route(Some(&app_handle), None))
    };
    let url = format!("{INSPIRATION_SPACE_API_BASE_URL}/health");
    let current = probe(route.as_ref(), &url).await;
    let direct = if current == Probe::Unreachable && route.is_some() {
        Some(probe(None, &url).await)
    } else {
        None
    };
    let (change, message) = decision(current, direct);
    let _guard = lock();
    if load(&path)? != config || effective_proxy_route(Some(&app_handle), None) != route {
        return Err("网络设置已变化，请重新检测。".into());
    }
    if change {
        set_direct(&path, &config, true)?;
    }
    status(
        &app_handle,
        format!("{} · {message}", proxy_route_label(route.as_ref())),
    )
}

#[tauri::command]
pub(super) fn restore_network(app_handle: tauri::AppHandle) -> Result<Status, String> {
    let _guard = lock();
    let path = network_proxy_config_path(&app_handle);
    set_direct(&path, &load(&path)?, false)?;
    status(&app_handle, "已恢复修复前的代理设置。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_change_a_broken_proxy_if_direct_works() {
        use Probe::*;
        for route in [Healthy, InvalidReply, Unreachable] {
            for direct in [None, Some(Healthy), Some(InvalidReply), Some(Unreachable)] {
                assert_eq!(
                    decision(route, direct).0,
                    route == Unreachable && direct == Some(Healthy)
                );
            }
        }
    }
    #[test]
    fn undo_respects_system_and_manual_settings_and_does_not_clobber_edits() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("network_proxy.txt");
        for proxy in ["", "http://127.0.0.1:1234"] {
            fs::write(&file, proxy).unwrap();
            let original = load(&file).unwrap();
            set_direct(&file, &original, true).unwrap();
            assert!(load(&file).unwrap().direct);
            assert!(set_direct(&file, &original, true).is_err());
            set_direct(&file, &load(&file).unwrap(), false).unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), proxy);
        }
    }

    #[test]
    fn health_probe_rejects_login_pages_redirects_and_unhealthy_service() {
        use std::io::Read;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        for (code, body, expected) in [
            (200, r#"{"status":"ok","database":"ok"}"#, Probe::Healthy),
            (200, "<html>Login</html>", Probe::InvalidReply),
            (503, "{}", Probe::InvalidReply),
            (302, "", Probe::InvalidReply),
            (407, "", Probe::Unreachable),
            (502, "", Probe::Unreachable),
            (504, "", Probe::Unreachable),
        ] {
            let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = server.local_addr().unwrap();
            let peer = std::thread::spawn(move || {
                let (mut stream, _) = server.accept().unwrap();
                let mut data = [0; 2048];
                let size = stream.read(&mut data).unwrap();
                let req = String::from_utf8_lossy(&data[..size]).to_lowercase();
                assert!(req.starts_with("get /health "));
                assert!(!req.contains("authorization") && !req.contains("cookie"));
                write!(
                    stream,
                    "HTTP/1.1 {code} test\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            });
            assert_eq!(
                runtime.block_on(probe(None, &format!("http://{addr}/health"))),
                expected
            );
            peer.join().unwrap();
        }
    }
}
