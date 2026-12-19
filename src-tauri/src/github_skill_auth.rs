//! GitHub OAuth App device flow. Device codes and tokens never cross IPC.
use super::{lock, nonce};
use reqwest::blocking::{Client, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::Read,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

pub(crate) const VERIFICATION_URI: &str = "https://github.com/login/device";
const CODE_URL: &str = "https://github.com/login/device/code";
const TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const USER_URL: &str = "https://api.github.com/user";
// Public identifier for Inspiration Drawer Skills. Device flow needs no client secret.
const DEFAULT_CLIENT_ID: &str = "Ov23lizBn8d8WJuFRF6r";
const INVALID: &str = "GitHub 授权响应无效，请重新连接";
const EXPIRED: &str = "GitHub 设备验证码已失效，请重新连接";
const SCOPE_ERROR: &str =
    "仅允许无额外权限的 GitHub OAuth App，请在 GitHub 撤销该应用的旧授权后重试";
const NETWORK: &str = "无法连接 GitHub 授权服务，请检查网络后重试";
const REAUTHORIZE: &str = "GitHub 授权已失效，请重新连接 GitHub 或直接匿名重试";

fn valid_client_id(id: &str) -> bool {
    id.len() == 20
        && (id.bytes().all(|b| b.is_ascii_hexdigit())
            || (id.starts_with("Ov") && id.bytes().all(|b| b.is_ascii_alphanumeric())))
}

fn managed_id() -> Result<Option<&'static str>, String> {
    let id = option_env!("INSPIRATION_GITHUB_CLIENT_ID")
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or(Some(DEFAULT_CLIENT_ID));
    if id.is_some_and(|v| !valid_client_id(v)) {
        return Err("内置的 GitHub OAuth App Client ID 无效".into());
    }
    Ok(id)
}

fn resolve_id(
    managed: Option<&str>,
    requested: Option<&str>,
    saved: Option<&str>,
) -> Result<String, String> {
    let requested = requested.map(str::trim).filter(|v| !v.is_empty());
    if managed.is_some() && requested.is_some() && requested != managed {
        return Err("此版本只能使用内置 GitHub OAuth App".into());
    }
    managed
        .or(requested)
        .or(saved)
        .filter(|v| valid_client_id(v))
        .map(str::to_owned)
        .ok_or_else(|| "请输入 GitHub OAuth App 的公开 Client ID，请勿输入密钥或令牌".into())
}

fn valid_login(login: &str) -> bool {
    (1..=39).contains(&login.len())
        && login
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn valid_token(token: &str, prefix: &str) -> bool {
    token.starts_with(prefix)
        && (40..=1024).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

#[derive(Deserialize, Serialize, PartialEq)]
struct Refresh {
    token: String,
    expires_at: i64,
}

#[derive(Deserialize, Serialize, PartialEq)]
struct Credential {
    client_id: String,
    login: String,
    token: String,
    expires_at: Option<i64>,
    refresh: Option<Refresh>,
}

impl Credential {
    fn invalidate(&mut self) {
        // Retain the public client ID for reconnect, but never use or refresh this grant again.
        self.refresh = None;
        self.expires_at = Some(0);
    }

    fn active(&self, managed: Option<&str>, now: i64) -> bool {
        managed.is_none_or(|id| self.client_id == id)
            && (self.expires_at.is_none_or(|deadline| deadline > now)
                || self.refresh.as_ref().is_some_and(|r| r.expires_at > now))
    }

    fn renewal_due(&self, now: i64) -> Option<&Refresh> {
        self.refresh.as_ref().filter(|r| {
            r.expires_at > now && self.expires_at.is_some_and(|deadline| deadline <= now + 60)
        })
    }
}

fn connection_status(managed: Option<&str>, saved: Option<&Credential>, now: i64) -> Value {
    let id = managed.or_else(|| saved.map(|c| c.client_id.as_str()));
    let active = saved.filter(|c| c.active(managed, now));
    json!({
        "connected": active.is_some(), "configured": id.is_some(),
        "login": active.map(|c| &c.login), "clientId": id, "managed": managed.is_some()
    })
}

pub(crate) fn status() -> Result<Value, String> {
    Ok(connection_status(
        managed_id()?,
        vault::read()?.as_ref(),
        chrono::Utc::now().timestamp(),
    ))
}

pub(crate) fn access_token() -> Result<Option<String>, String> {
    token_from_vault(managed_id()?, vault::read, vault::write, refresh_grant)
}

static ROTATION: Mutex<()> = Mutex::new(());

pub(crate) fn invalidate_access_token(rejected: &str) -> Result<(), String> {
    // A rotation invalidates the previous token before it saves its replacement.
    // Wait for it first, then compare under the same lock as login and logout.
    let _rotation = lock(&ROTATION)?;
    let _session = lock(&SESSION)?;
    invalidate_matching(rejected, vault::read()?, vault::write)
}

fn invalidate_matching(
    rejected: &str,
    saved: Option<Credential>,
    write: impl FnOnce(&Credential) -> Result<(), String>,
) -> Result<(), String> {
    if let Some(mut current) = saved.filter(|saved| saved.token == rejected) {
        current.invalidate();
        write(&current)?;
    }
    Ok(())
}

fn token_from_vault(
    managed: Option<&str>,
    read: impl Fn() -> Result<Option<Credential>, String>,
    write: impl FnOnce(&Credential) -> Result<(), String>,
    refresh: impl FnOnce(&str, &str) -> Result<Option<Credential>, String>,
) -> Result<Option<String>, String> {
    // GitHub invalidates both previous tokens on rotation. Concurrent downloads
    // must re-read the winning pair instead of trying the same refresh token.
    let _rotation = lock(&ROTATION)?;
    let now = chrono::Utc::now().timestamp();
    let Some(mut saved) = read()?.filter(|c| c.active(managed, now)) else {
        return Ok(None);
    };
    let Some(due) = saved.renewal_due(now) else {
        return Ok(Some(saved.token));
    };
    let result = refresh(&saved.client_id, &due.token);

    // A sign-in or disconnect may have completed during the HTTP requests.
    // Serialize only the compare-and-write with those operations.
    let _session = lock(&SESSION)?;
    if read()?.as_ref() != Some(&saved) {
        return Ok(None);
    }
    match result? {
        Some(next) => {
            write(&next)?;
            Ok(Some(next.token))
        }
        None => {
            saved.invalidate();
            write(&saved)?;
            Err(REAUTHORIZE.into())
        }
    }
}

fn client() -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .user_agent("InspirationDrawer-Skills/1")
        .build()
        .map_err(|_| NETWORK.into())
}

fn request(builder: RequestBuilder) -> Result<Value, String> {
    request_checked(builder, false)
}

fn request_checked(builder: RequestBuilder, require_scope_header: bool) -> Result<Value, String> {
    let response = builder
        .header("Accept", "application/json")
        .send()
        .map_err(|_| NETWORK)?;
    let code = response.status().as_u16();
    if code != 200 && (code != 400 || response.url().as_str() == USER_URL) {
        return Err(format!("GitHub 授权失败（HTTP {code}），请稍后重试"));
    }
    check_scopes(response.headers(), require_scope_header)?;
    // Never surface HTTP bodies, tokens, device codes, or remote error descriptions.
    const LIMIT: u64 = 64 * 1024;
    let mut bytes = Vec::new();
    response
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| NETWORK)?;
    if bytes.len() as u64 > LIMIT {
        return Err(INVALID.into());
    }
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if code == 400 && !body["error"].is_string() {
        return Err(INVALID.into());
    }
    Ok(body)
}

fn check_scopes(headers: &reqwest::header::HeaderMap, required: bool) -> Result<(), String> {
    if (required && !headers.contains_key("x-oauth-scopes"))
        || headers
            .get_all("x-oauth-scopes")
            .iter()
            .any(|s| !s.as_bytes().is_empty())
    {
        return Err(SCOPE_ERROR.into());
    }
    Ok(())
}

fn oauth_error(code: &str) -> String {
    match code {
        "expired_token" | "incorrect_device_code" => EXPIRED,
        "access_denied" => "已拒绝 GitHub 授权",
        "incorrect_client_credentials" => "GitHub OAuth App Client ID 无效",
        "device_flow_disabled" => "请在 GitHub OAuth App 设置中开启 Device Flow",
        _ => INVALID,
    }
    .into()
}

struct Device {
    client_id: String,
    device_code: String,
    expires: Instant,
    next_poll: Instant,
    interval: u64,
    polling: bool,
}

impl Device {
    fn reserve_poll(&mut self, now: Instant) -> Option<(String, String)> {
        if self.polling || now < self.next_poll {
            return None;
        }
        self.polling = true;
        Some((self.client_id.clone(), self.device_code.clone()))
    }
}

// Starting again, cancellation and disconnect invalidate any in-flight response.
// The session lock is never held across network calls.
struct Session {
    id: String,
    device: Option<Device>,
}

static SESSION: Mutex<Session> = Mutex::new(Session {
    id: String::new(),
    device: None,
});

impl Session {
    fn clear(&mut self) {
        self.id.clear();
        self.device = None;
    }

    fn begin(
        &mut self,
        id: &str,
        client_id: String,
        body: &Value,
        now: Instant,
    ) -> Result<Value, String> {
        if self.id != id {
            return Err(EXPIRED.into());
        }
        if let Some(code) = body["error"].as_str() {
            return Err(oauth_error(code));
        }
        let user_code = body["user_code"].as_str().ok_or(INVALID)?;
        let device_code = body["device_code"].as_str().ok_or(INVALID)?;
        let expires = body["expires_in"].as_u64().ok_or(INVALID)?;
        let interval = body["interval"].as_u64().ok_or(INVALID)?;
        if body["verification_uri"] != VERIFICATION_URI
            || !(1..=900).contains(&expires)
            || !(1..=expires).contains(&interval)
            || device_code.len() != 40
            || !device_code.bytes().all(|b| b.is_ascii_alphanumeric())
            || user_code.len() != 9
            || !user_code.bytes().enumerate().all(|(i, b)| {
                if i == 4 {
                    b == b'-'
                } else {
                    b.is_ascii_alphanumeric()
                }
            })
        {
            return Err(INVALID.into());
        }
        self.device = Some(Device {
            client_id,
            device_code: device_code.to_owned(),
            expires: now + Duration::from_secs(expires),
            next_poll: now + Duration::from_secs(interval),
            interval,
            polling: false,
        });
        Ok(
            json!({"sessionId": id, "userCode": user_code, "verificationUri": VERIFICATION_URI,
            "expiresIn": expires, "interval": interval}),
        )
    }

    fn current(
        &mut self,
        id: &str,
        now: Instant,
        cancelled: &AtomicBool,
    ) -> Result<&mut Device, String> {
        if self.id != id {
            return Err(EXPIRED.into());
        }
        if cancelled.load(Ordering::SeqCst) {
            self.clear();
            return Err("已取消 GitHub 连接".into());
        }
        if self.device.as_ref().is_some_and(|d| now >= d.expires) {
            self.device = None;
        }
        self.device.as_mut().ok_or_else(|| EXPIRED.into())
    }

    fn finish(
        &mut self,
        id: &str,
        result: Result<Progress, String>,
        now: Instant,
        cancelled: &AtomicBool,
        save: impl FnOnce(&Credential) -> Result<(), String>,
    ) -> Result<Value, String> {
        // The renderer can cancel the request while GitHub is returning the grant.
        let device = self.current(id, now, cancelled)?;
        match result {
            Ok(Progress::Wait(slower)) => {
                if let Some(interval) = slower {
                    device.interval = (device.interval + 5).max(interval).min(900);
                }
                device.next_poll = now + Duration::from_secs(device.interval);
                device.polling = false;
                Ok(
                    json!({"status": if slower.is_some() {"slow_down"} else {"pending"}, "interval":device.interval}),
                )
            }
            Ok(Progress::Connected(credential)) => {
                let interval = device.interval;
                self.device = None;
                save(&credential)?;
                Ok(json!({"status":"connected","login":credential.login,"interval":interval}))
            }
            Err(error) => {
                self.device = None;
                Err(error)
            }
        }
    }
}

pub(crate) fn start(client_id: Option<String>) -> Result<Value, String> {
    if !cfg!(windows) {
        return Err("当前平台暂不支持安全保存 GitHub 授权，可继续匿名安装".into());
    }
    let id = nonce();
    let client_id = resolve_id(
        managed_id()?,
        client_id.as_deref(),
        vault::read()?.as_ref().map(|c| c.client_id.as_str()),
    )?;
    *lock(&SESSION)? = Session {
        id: id.clone(),
        device: None,
    };
    // Even public_repo grants write access. Request no OAuth scopes.
    let body = request(client()?.post(CODE_URL).form(&[("client_id", &client_id)]))?;
    lock(&SESSION)?.begin(&id, client_id, &body, Instant::now())
}

enum Progress {
    Wait(Option<u64>),
    Connected(Credential),
}

fn parse_token(
    client_id: String,
    body: &Value,
    now: i64,
    user: impl FnOnce(&str) -> Result<Value, String>,
) -> Result<Progress, String> {
    match body["error"].as_str() {
        Some("authorization_pending") => return Ok(Progress::Wait(None)),
        Some("slow_down") => {
            return Ok(Progress::Wait(Some(body["interval"].as_u64().unwrap_or(0))))
        }
        Some(code) => return Err(oauth_error(code)),
        None => {}
    }
    if body.get("scope").is_none() {
        return Err(SCOPE_ERROR.into());
    }
    parse_grant(client_id, body, now, |token, _| user(token)).map(Progress::Connected)
}

fn expiry(seconds: &Value, now: i64) -> Result<i64, String> {
    let seconds = seconds.as_i64().filter(|n| *n > 0).ok_or(INVALID)?;
    now.checked_add(seconds).ok_or_else(|| INVALID.into())
}

fn parse_grant(
    client_id: String,
    body: &Value,
    now: i64,
    user: impl FnOnce(&str, bool) -> Result<Value, String>,
) -> Result<Credential, String> {
    let token = body["access_token"].as_str().ok_or(INVALID)?;
    // GitHub App user tokens (ghu_) can have private permissions even with an empty scope.
    if body.get("scope").is_some_and(|scope| scope != "") || !valid_token(token, "gho_") {
        return Err(SCOPE_ERROR.into());
    }
    if !body["token_type"]
        .as_str()
        .is_some_and(|v| v.eq_ignore_ascii_case("bearer"))
    {
        return Err(INVALID.into());
    }
    let expires_at = body
        .get("expires_in")
        .map(|value| expiry(value, now))
        .transpose()?;
    let refresh = match (
        body.get("refresh_token"),
        body.get("refresh_token_expires_in"),
    ) {
        (None, None) => None,
        (Some(token), Some(seconds)) if expires_at.is_some() => {
            let token = token
                .as_str()
                .filter(|v| valid_token(v, "ghr_"))
                .ok_or(INVALID)?;
            Some(Refresh {
                token: token.to_owned(),
                expires_at: expiry(seconds, now)?,
            })
        }
        _ => return Err(INVALID.into()),
    };
    // Refresh cannot change the original scopes. If GitHub omits scope on
    // rotation, require an explicit empty X-OAuth-Scopes from /user.
    let profile = user(token, body.get("scope").is_none())?;
    let login = profile["login"]
        .as_str()
        .filter(|v| valid_login(v))
        .ok_or(INVALID)?;
    Ok(Credential {
        client_id,
        login: login.to_owned(),
        token: token.to_owned(),
        expires_at,
        refresh,
    })
}

fn refresh_grant(client_id: &str, refresh_token: &str) -> Result<Option<Credential>, String> {
    let http = client()?;
    // Device grants use the public client ID alone. Do not request scopes on rotation.
    let body = request(http.post(TOKEN_URL).form(&[
        ("client_id", client_id),
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
    ]))?;
    if let Some(error) = body["error"].as_str() {
        return match error {
            "bad_refresh_token" | "expired_token" | "invalid_grant" => Ok(None),
            _ => Err(oauth_error(error)),
        };
    }
    let next = parse_grant(
        client_id.to_owned(),
        &body,
        chrono::Utc::now().timestamp(),
        |token, required| request_checked(http.get(USER_URL).bearer_auth(token), required),
    )?;
    if next
        .refresh
        .as_ref()
        .is_none_or(|r| r.token == refresh_token)
    {
        return Err(INVALID.into());
    }
    Ok(Some(next))
}

fn exchange(client_id: String, device_code: String) -> Result<Progress, String> {
    let http = client()?;
    let body = request(http.post(TOKEN_URL).form(&[
        ("client_id", client_id.as_str()),
        ("device_code", device_code.as_str()),
        ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
    ]))?;
    parse_token(client_id, &body, chrono::Utc::now().timestamp(), |token| {
        request(http.get(USER_URL).bearer_auth(token))
    })
}

pub(crate) fn poll(session_id: &str, cancelled: &AtomicBool) -> Result<Value, String> {
    let (client_id, device_code) = {
        let mut session = lock(&SESSION)?;
        let now = Instant::now();
        let device = session.current(session_id, now, cancelled)?;
        match device.reserve_poll(now) {
            Some(pair) => pair,
            None => return Ok(json!({"status":"pending", "interval":device.interval})),
        }
    };
    let result = exchange(client_id, device_code);
    lock(&SESSION)?.finish(session_id, result, Instant::now(), cancelled, vault::write)
}

pub(crate) fn cancel(session_id: &str) -> Result<Value, String> {
    let mut session = lock(&SESSION)?;
    if session.id == session_id {
        session.clear();
    }
    Ok(Value::Null)
}

pub(crate) fn disconnect() -> Result<Value, String> {
    let mut session = lock(&SESSION)?;
    session.clear();
    vault::delete()?;
    Ok(Value::Null)
}

#[cfg(windows)]
mod vault {
    use super::{valid_client_id, valid_login, valid_token, Credential};
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_NOT_FOUND},
        Security::Credentials::{
            CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW,
            CRED_MAX_CREDENTIAL_BLOB_SIZE, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        },
    };

    const TARGET: *const u16 = windows_sys::core::w!("InspirationDrawer/GitHubSkills/OAuth/v1");
    const ERROR: &str = "无法访问 Windows 凭据管理器中的 GitHub 授权，请检查系统设置";

    pub(super) fn read() -> Result<Option<Credential>, String> {
        let mut ptr = std::ptr::null_mut();
        // CredReadW returns one allocation containing both the struct and its blob.
        // Deserialize into owned fields while it is live, then release it exactly once.
        unsafe {
            if CredReadW(TARGET, CRED_TYPE_GENERIC, 0, &mut ptr) == 0 {
                return if GetLastError() == ERROR_NOT_FOUND {
                    Ok(None)
                } else {
                    Err(ERROR.into())
                };
            }
            let record = ptr.as_ref().ok_or(ERROR)?;
            let credential = if !record.CredentialBlob.is_null()
                && (1..=CRED_MAX_CREDENTIAL_BLOB_SIZE).contains(&record.CredentialBlobSize)
            {
                let bytes = std::slice::from_raw_parts(
                    record.CredentialBlob,
                    record.CredentialBlobSize as usize,
                );
                serde_json::from_slice::<Credential>(bytes).ok()
            } else {
                None
            };
            CredFree(ptr.cast());
            Ok(credential.filter(|c| {
                valid_client_id(&c.client_id)
                    && valid_login(&c.login)
                    && valid_token(&c.token, "gho_")
                    && c.refresh
                        .as_ref()
                        .is_none_or(|r| valid_token(&r.token, "ghr_") && c.expires_at.is_some())
            }))
        }
    }

    pub(super) fn write(credential: &Credential) -> Result<(), String> {
        let mut blob = serde_json::to_vec(credential).map_err(|_| ERROR)?;
        if blob.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
            return Err(ERROR.into());
        }
        let record = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: TARGET.cast_mut(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            CredentialBlob: blob.as_mut_ptr(),
            CredentialBlobSize: blob.len() as u32,
            ..Default::default()
        };
        // CredWriteW copies the input before returning. The blob and target stay live.
        let ok = unsafe { CredWriteW(&record, 0) };
        blob.fill(0);
        if ok == 0 {
            return Err(ERROR.into());
        }
        Ok(())
    }

    pub(super) fn delete() -> Result<(), String> {
        // The same fixed, NUL-terminated generic target is used for every operation.
        unsafe {
            if CredDeleteW(TARGET, CRED_TYPE_GENERIC, 0) == 0 && GetLastError() != ERROR_NOT_FOUND {
                return Err(ERROR.into());
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod vault {
    use super::Credential;
    pub(super) fn read() -> Result<Option<Credential>, String> {
        Ok(None)
    }
    pub(super) fn write(_: &Credential) -> Result<(), String> {
        Err("无可用的安全凭据存储".into())
    }
    pub(super) fn delete() -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "Ov23li0123456789abcd";
    const OTHER: &str = "abcdef1234567890abcd";

    #[test]
    fn desktop_has_a_registered_public_client_without_manual_input() {
        let managed = managed_id().unwrap();
        let id = resolve_id(managed, None, None).unwrap();
        assert!(valid_client_id(&id));
        let status = connection_status(managed, None, 0);
        assert_eq!(status["managed"], true);
        assert_eq!(status["connected"], false);
    }

    #[test]
    #[ignore = "requests a GitHub device code without browser, login, polling or credential storage"]
    fn live_skills_device_start() -> Result<(), String> {
        let client_id = resolve_id(managed_id()?, None, None)?;
        let body = request(client()?.post(CODE_URL).form(&[("client_id", &client_id)]))?;
        let mut session = Session {
            id: "test".to_owned(),
            device: None,
        };
        let prompt = session.begin("test", client_id, &body, Instant::now())?;
        assert_eq!(prompt["verificationUri"], VERIFICATION_URI);
        assert!(prompt.get("deviceCode").is_none());
        session.clear();
        Ok(())
    }
    static RUNNING: AtomicBool = AtomicBool::new(false);

    fn device_reply() -> Value {
        json!({
            "verification_uri": VERIFICATION_URI, "device_code": "a".repeat(40),
            "expires_in": 900, "interval": 5, "user_code": "ABCD-1234"
        })
    }

    fn token_reply() -> Value {
        json!({
            "access_token": format!("gho_{}", "a".repeat(36)),
            "scope": "", "token_type": "bearer", "expires_in": 600,
            "refresh_token": format!("ghr_{}", "b".repeat(76)),
            "refresh_token_expires_in": 1600
        })
    }

    fn connected() -> Result<Progress, String> {
        parse_token(APP.into(), &token_reply(), 100, |_| {
            Ok(json!({"login": "octocat"}))
        })
    }

    fn session(now: Instant) -> Session {
        let mut session = Session {
            id: "local".into(),
            device: None,
        };
        let reply = session
            .begin("local", APP.into(), &device_reply(), now)
            .unwrap();
        assert_eq!(
            reply,
            json!({
                "sessionId": "local", "userCode": "ABCD-1234", "verificationUri": VERIFICATION_URI,
                "expiresIn": 900, "interval": 5
            })
        );
        session
    }

    #[test]
    fn accepts_only_public_oauth_app_ids_and_pins_the_managed_id() {
        assert_eq!(
            resolve_id(None, Some(&format!(" {APP} ")), None).unwrap(),
            APP
        );
        assert_eq!(resolve_id(None, None, Some(OTHER)).unwrap(), OTHER);
        assert_eq!(resolve_id(Some(APP), None, Some(OTHER)).unwrap(), APP);
        assert!(resolve_id(Some(APP), Some(OTHER), None).is_err());
        for id in [
            "",
            "Iv23li0123456789abcd",
            &"a".repeat(40),
            "ghp_unexpected_secret",
        ] {
            assert!(resolve_id(None, Some(id), None).is_err());
        }
    }

    #[test]
    fn rejects_changed_verification_target_and_bad_device_response() {
        let now = Instant::now();
        for (key, value) in [
            (
                "verification_uri",
                json!("https://github.com/login/device?evil"),
            ),
            ("device_code", json!("short")),
            ("user_code", json!("ABCD-1\n34")),
            ("expires_in", json!(u64::MAX)),
            ("interval", json!(0)),
        ] {
            let mut body = device_reply();
            body[key] = value;
            let mut session = Session {
                id: "local".into(),
                device: None,
            };
            assert!(session.begin("local", APP.into(), &body, now).is_err());
            assert!(session.device.is_none());
        }
    }

    #[test]
    fn extra_scopes_and_github_app_tokens_never_reach_the_user_api() {
        for (key, value) in [
            ("scope", json!("public_repo")),
            ("scope", json!("repo,user")),
            ("scope", Value::Null),
            ("token_type", json!("invalid")),
            ("access_token", json!(format!("ghu_{}", "a".repeat(36)))),
            ("access_token", json!(format!("gho_{}\r", "a".repeat(36)))),
            ("expires_in", json!(-1)),
            ("refresh_token", json!(format!("gho_{}", "a".repeat(36)))),
            ("refresh_token_expires_in", json!(0)),
        ] {
            let mut body = token_reply();
            body[key] = value;
            assert!(parse_token(APP.into(), &body, 0, |_| panic!("profile requested")).is_err());
        }
        let reply = json!({"error":"unknown_private_text", "error_description":"sensitive"});
        let err = parse_token(APP.into(), &reply, 0, |_| unreachable!())
            .err()
            .unwrap();
        assert_eq!(err, INVALID);
    }

    #[test]
    fn one_poll_at_a_time_with_github_slow_down_and_expiry() {
        let start = Instant::now();
        let at = |n| start + Duration::from_secs(n);
        let mut s = session(start);
        for (time, reply, status, expected) in [
            (5, json!({"error":"authorization_pending"}), "pending", 5),
            (
                10,
                json!({"error":"slow_down", "interval":12}),
                "slow_down",
                12,
            ),
            (22, json!({"error":"slow_down"}), "slow_down", 17),
        ] {
            let device = s.current("local", at(time), &RUNNING).unwrap();
            assert!(device.reserve_poll(at(time - 1)).is_none());
            assert!(device.reserve_poll(at(time)).is_some());
            assert!(device.reserve_poll(at(time)).is_none());
            let result = parse_token(APP.into(), &reply, 0, |_| unreachable!());
            assert_eq!(
                s.finish("local", result, at(time), &RUNNING, |_| unreachable!())
                    .unwrap(),
                json!({"status":status,"interval":expected})
            );
        }
        assert!(s.current("local", at(900), &RUNNING).is_err());
        assert!(s.device.is_none());
    }

    #[test]
    fn stale_denied_and_cancelled_requests_cannot_write_credentials() {
        let now = Instant::now();
        let mut s = session(now);
        assert!(s
            .finish("stale", connected(), now, &RUNNING, |_| unreachable!())
            .is_err());
        assert!(s.device.is_some());
        let denied = parse_token(
            APP.into(),
            &json!({"error":"access_denied"}),
            0,
            |_| unreachable!(),
        );
        assert!(s
            .finish("local", denied, now, &RUNNING, |_| unreachable!())
            .is_err());
        assert!(s.device.is_none());
        let mut s = session(now);
        s.clear();
        assert!(s
            .finish("local", connected(), now, &RUNNING, |_| unreachable!())
            .is_err());
        assert!(s.begin("local", APP.into(), &device_reply(), now).is_err());
    }

    #[test]
    fn request_cancellation_stops_polling_and_discards_in_flight_grants() {
        let now = Instant::now();
        let cancelled = AtomicBool::new(true);
        let mut early = session(now);
        assert!(early.current("local", now, &cancelled).is_err());
        assert!(early.device.is_none());

        let mut late = session(now);
        let due = now + Duration::from_secs(5);
        cancelled.store(false, Ordering::SeqCst);
        assert!(late
            .current("local", due, &cancelled)
            .unwrap()
            .reserve_poll(due)
            .is_some());
        cancelled.store(true, Ordering::SeqCst);
        let error = late
            .finish("local", connected(), due, &cancelled, |_| unreachable!())
            .unwrap_err();
        assert!(error.contains("取消"));
        assert!(late.device.is_none());

        let mut replacement = session(now);
        assert!(replacement.current("previous", due, &cancelled).is_err());
        assert!(replacement.device.is_some());
    }

    #[test]
    fn connection_requires_a_successful_save_and_exposes_only_public_metadata() {
        let now = Instant::now();
        assert!(session(now)
            .finish("local", connected(), now, &RUNNING, |_| Err("vault".into()))
            .is_err());
        let result = session(now).finish("local", connected(), now, &RUNNING, |saved| {
            assert_eq!(connection_status(None, Some(saved), 699), json!({
                "connected":true,"configured":true,"managed":false,"clientId":APP,"login":"octocat"
            }));
            assert_eq!(connection_status(None, Some(saved), 700)["connected"], true);
            assert_eq!(connection_status(None, Some(saved), 1700), json!({
                "connected":false,"configured":true,"managed":false,"clientId":APP,"login":null
            }));
            assert_eq!(connection_status(Some(OTHER), Some(saved), 699)["connected"], false);
            assert!(saved.renewal_due(639).is_none());
            assert!(saved.renewal_due(640).is_some());
            assert!(saved.renewal_due(1700).is_none());
            Ok(())
        }).unwrap();
        assert_eq!(
            result,
            json!({"status":"connected","interval":5,"login":"octocat"})
        );
    }

    fn rotating_pair(now: i64) -> Credential {
        parse_grant(APP.into(), &token_reply(), now, |_, _| {
            Ok(json!({"login":"octocat"}))
        })
        .unwrap()
    }

    #[test]
    fn repository_401_only_invalidates_the_exact_rejected_grant() {
        let now = chrono::Utc::now().timestamp();
        let rejected = rotating_pair(now).token;
        invalidate_matching(&rejected, None, |_| unreachable!()).unwrap();
        let mut new_login = rotating_pair(now);
        new_login.token = format!("gho_{}", "c".repeat(36));
        invalidate_matching(&rejected, Some(new_login), |_| unreachable!()).unwrap();

        let mut wrote = false;
        invalidate_matching(&rejected, Some(rotating_pair(now)), |saved| {
            wrote = true;
            assert_eq!(
                connection_status(None, Some(saved), now),
                json!({
                    "connected":false,"configured":true,"managed":false,"clientId":APP,"login":null
                })
            );
            assert!(!saved.active(None, now));
            assert!(saved.refresh.is_none());
            Ok(())
        })
        .unwrap();
        assert!(wrote);
        assert!(REAUTHORIZE.contains("直接匿名重试"));
    }

    #[test]
    fn omitted_scope_on_refresh_requires_explicit_empty_scopes_on_user() {
        use reqwest::header::{HeaderMap, HeaderValue};
        let mut body = token_reply();
        body.as_object_mut().unwrap().remove("scope");
        assert!(parse_token(APP.into(), &body, 0, |_| unreachable!()).is_err());
        let parse = |headers: &HeaderMap| {
            parse_grant(APP.into(), &body, 0, |_, required| {
                check_scopes(headers, required)?;
                Ok(json!({"login":"octocat"}))
            })
        };
        let mut headers = HeaderMap::new();
        assert!(parse(&headers).is_err());
        headers.append("x-oauth-scopes", HeaderValue::from_static(""));
        assert!(parse(&headers).is_ok());
        headers.append("x-oauth-scopes", HeaderValue::from_static("public_repo"));
        assert!(parse(&headers).is_err());
        body["scope"] = json!("repo");
        assert!(parse_grant(APP.into(), &body, 0, |_, _| unreachable!()).is_err());
    }

    #[test]
    fn concurrent_expired_access_rotates_once_and_saves_the_new_pair() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let now = chrono::Utc::now().timestamp();
        let store = Mutex::new(serde_json::to_value(rotating_pair(now - 700)).unwrap());
        let calls = AtomicUsize::new(0);
        let download = || {
            token_from_vault(
                None,
                || {
                    Ok(Some(
                        serde_json::from_value(store.lock().unwrap().clone()).unwrap(),
                    ))
                },
                |c| {
                    *store.lock().unwrap() = serde_json::to_value(c).unwrap();
                    Ok(())
                },
                |id, token| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(id, APP);
                    assert_eq!(token, token_reply()["refresh_token"]);
                    let mut next = rotating_pair(now);
                    next.token = format!("gho_{}", "c".repeat(36));
                    next.refresh.as_mut().unwrap().token = format!("ghr_{}", "d".repeat(76));
                    Ok(Some(next))
                },
            )
            .unwrap()
            .unwrap()
        };
        std::thread::scope(|scope| {
            let a = scope.spawn(download);
            let b = scope.spawn(download);
            assert_eq!(a.join().unwrap(), b.join().unwrap());
        });
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            store.lock().unwrap()["refresh"]["token"],
            format!("ghr_{}", "d".repeat(76))
        );
    }

    #[test]
    fn disconnect_or_new_login_wins_over_late_rotation() {
        use std::cell::Cell;
        let now = chrono::Utc::now().timestamp();
        for replaced in [true, false] {
            let changed = Cell::new(false);
            let token = token_from_vault(
                None,
                || {
                    if changed.get() {
                        Ok(replaced.then(|| rotating_pair(now)))
                    } else {
                        Ok(Some(rotating_pair(now - 700)))
                    }
                },
                |_| panic!("stale refresh overwrote newer state"),
                |_, _| {
                    changed.set(true);
                    Ok(Some(rotating_pair(now)))
                },
            )
            .unwrap();
            assert!(token.is_none());
        }
    }

    #[test]
    fn rejected_rotation_stops_retrying_but_network_failure_preserves_credentials() {
        let now = chrono::Utc::now().timestamp();
        let read = || Ok(Some(rotating_pair(now - 700)));
        let error = token_from_vault(None, read, |_| unreachable!(), |_, _| Err(NETWORK.into()));
        assert_eq!(error.unwrap_err(), NETWORK);
        let error = token_from_vault(
            None,
            read,
            |saved| {
                assert!(saved.refresh.is_none());
                assert_eq!(
                    connection_status(None, Some(saved), now),
                    json!({
                        "connected":false,"configured":true,"managed":false,"clientId":APP,"login":null
                    })
                );
                Ok(())
            },
            |_, _| Ok(None),
        );
        assert_eq!(error.unwrap_err(), REAUTHORIZE);
    }
}
