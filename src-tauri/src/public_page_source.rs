//! Read a single, explicitly supplied page as untrusted text, never as a webview.

use reqwest::{dns, header, redirect::Policy, Client, Response};
use serde::{Deserialize, Serialize};
use std::{
    error::Error,
    future::Future,
    net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs},
    sync::{Arc, OnceLock},
    time::Duration,
};
use tauri::Manager;
use url::{Host, Url};

pub(crate) mod site_icon;

const MAX_URL_BYTES: usize = 8192;
const MAX_HTML_BYTES: usize = 1024 * 1024;
const MAX_REDIRECTS: usize = 3;
const TOTAL_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(7);
const NOT_PUBLIC: &str = "只允许公开网页；目标包含本机、内网或特殊用途地址";
const HTML_TYPES: &str = "text/html, application/xhtml+xml";
const PLUGIN_TEXT_TYPES: &str = "text/html, application/xhtml+xml, text/plain, text/markdown, application/json, text/javascript, application/javascript, text/css";
type PageResult<T> = Result<T, String>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicPageSource {
    url: String,
    status: u16,
    html: String,
    truncated: bool,
    // The opt-in smoke observes the actual response, without another GET or a larger IPC API.
    #[cfg(test)]
    #[serde(skip)]
    mime: String,
    #[cfg(test)]
    #[serde(skip)]
    entity_bytes: usize,
}

fn public_ip(ip: IpAddr) -> bool {
    // Conservative subset of global unicast; exclude IANA special-purpose allocations,
    // even their anycast exceptions. Do not unwrap transition/mapped addresses to IPv4.
    match ip {
        IpAddr::V4(v4) => !matches!(
            v4.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 168, ..]
                | [192, 0, 0 | 2, _]
                | [192, 31, 196, _]
                | [192, 52, 193, _]
                | [192, 88, 99, _]
                | [192, 175, 48, _]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
                | [168, 63, 129, 16] // Azure host virtual IP, not an Internet website
        ),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            (0x2000..=0x3fff).contains(&s[0])
                && !matches!(
                    s,
                    [0x2001, 0..=0x01ff | 0xdb8, ..]
                        | [0x2002 | 0x3ffe, ..]
                        | [0x2620, 0x004f, 0x8000, ..]
                        | [0x3fff, 0..=0x0fff, ..]
                        | [_, _, _, _, 0 | 0x0200, 0x5efe, _, _] // ISATAP
                )
        }
    }
}

fn public_dns_name(name: &str) -> bool {
    let name = name.strip_suffix('.').unwrap_or(name);
    let Some((_, tld)) = name.rsplit_once('.') else {
        return false;
    };
    name.len() <= 253
        && !matches!(
            tld,
            "localhost"
                | "local"
                | "localdomain"
                | "lan"
                | "internal"
                | "intranet"
                | "corp"
                | "home"
                | "arpa"
                | "onion"
                | "invalid"
                | "test"
                | "example"
                | "alt"
        )
        && name.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub(crate) fn page_url(raw: &str, base: Option<&Url>) -> PageResult<Url> {
    if raw.is_empty()
        || raw.len() > MAX_URL_BYTES
        || raw
            .bytes()
            .any(|b| b.is_ascii_control() || b == b' ' || b == b'\\')
    {
        return Err("网页 URL 无效或过长".into());
    }
    let absolute = raw
        .split_once("://")
        .filter(|(s, _)| s.eq_ignore_ascii_case("http") || s.eq_ignore_ascii_case("https"));
    if base.is_none() && absolute.is_none() {
        return Err("请输入完整的 http:// 或 https:// 网页 URL".into());
    }
    if let Some(rest) = absolute
        .map(|(_, rest)| rest)
        .or_else(|| raw.strip_prefix("//"))
    {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.is_empty() || authority.contains('@') {
            return Err("网页 URL 不得包含用户凭据或空主机".into());
        }
    }
    let mut url = Url::options()
        .base_url(base)
        .parse(raw)
        .map_err(|_| "网页 URL 无效")?;
    url.set_fragment(None);
    if !matches!(url.scheme(), "http" | "https")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > MAX_URL_BYTES
    {
        return Err("只允许无凭据的 HTTP/HTTPS 网页及其标准端口".into());
    }
    match url.host() {
        Some(Host::Domain(h)) if public_dns_name(h) => (),
        Some(Host::Ipv4(ip)) if public_ip(ip.into()) => (),
        Some(Host::Ipv6(ip)) if public_ip(ip.into()) => (),
        _ => return Err(NOT_PUBLIC.into()),
    }
    if base.is_some_and(|u| u.scheme() == "https") && url.scheme() == "http" {
        return Err("拒绝从 HTTPS 降级到 HTTP 的重定向".into());
    }
    Ok(url)
}

fn checked_addresses(
    addresses: Vec<SocketAddr>,
    local: &[(String, IpAddr)],
) -> PageResult<Vec<SocketAddr>> {
    if addresses.is_empty() {
        return Err("DNS 未返回地址".into());
    }
    if addresses.iter().any(|addr| {
        !public_ip(addr.ip())
            || matches!(addr, SocketAddr::V6(v6) if v6.scope_id() != 0)
            || local.iter().any(|(_, ip)| ip.to_canonical() == addr.ip())
    }) {
        return Err(NOT_PUBLIC.into());
    }
    Ok(addresses)
}

enum PageAddresses {
    Verified(Vec<SocketAddr>),
    NeedsPublicDns(Vec<(String, IpAddr)>),
}

fn synthetic_ipv4_dns(addresses: &[SocketAddr]) -> bool {
    !addresses.is_empty() && addresses.iter().all(|address| {
        matches!(address.ip(), IpAddr::V4(ip) if matches!(ip.octets(), [198, 18 | 19, ..]))
    })
}

fn resolve_page(url: &Url) -> PageResult<PageAddresses> {
    let port = url.port_or_known_default().ok_or("网页端口无效")?;
    let addresses = match url.host().ok_or("网页缺少主机")? {
        Host::Domain(name) => {
            // An absolute DNS query must not be expanded using a LAN search suffix.
            let fqdn = format!("{}.", name.trim_end_matches('.'));
            (fqdn.as_str(), port)
                .to_socket_addrs()
                .map_err(|e| format!("DNS 解析失败：{e}"))?
                .collect()
        }
        Host::Ipv4(ip) => vec![SocketAddr::new(ip.into(), port)],
        Host::Ipv6(ip) => vec![SocketAddr::new(ip.into(), port)],
    };
    let local = local_ip_address::list_afinet_netifas()
        .map_err(|e| format!("无法核验本机网络地址：{e}"))?;
    if url.scheme() == "https" && url.domain().is_some() && synthetic_ipv4_dns(&addresses) {
        return Ok(PageAddresses::NeedsPublicDns(local));
    }
    checked_addresses(addresses, &local).map(PageAddresses::Verified)
}

struct NoFallbackDns;
impl dns::Resolve for NoFallbackDns {
    fn resolve(&self, _: dns::Name) -> dns::Resolving {
        Box::pin(std::future::ready(Err("拒绝未固定的 DNS 查询".into())))
    }
}

const PUBLIC_DNS_HOST: &str = "cloudflare-dns.com";
const PUBLIC_DNS_URL: &str = "https://cloudflare-dns.com/dns-query";
const PUBLIC_DNS_MIME: &str = "application/dns-json";

#[derive(Deserialize)]
struct PublicDnsQuestion {
    name: String,
    #[serde(rename = "type")]
    kind: u16,
}

#[derive(Deserialize)]
struct PublicDnsAnswer {
    #[serde(rename = "type")]
    kind: u16,
    data: String,
}

#[derive(Deserialize)]
struct PublicDnsResponse {
    #[serde(rename = "Status")]
    status: u16,
    #[serde(rename = "TC")]
    truncated: bool,
    #[serde(rename = "Question")]
    questions: Vec<PublicDnsQuestion>,
    #[serde(rename = "Answer", default)]
    answers: Vec<PublicDnsAnswer>,
}

fn public_ipv4_answers(
    bytes: &[u8],
    domain: &str,
    local: &[(String, IpAddr)],
) -> PageResult<Vec<SocketAddr>> {
    let reply: PublicDnsResponse =
        serde_json::from_slice(bytes).map_err(|_| "公开 DNS 返回格式无效")?;
    if reply.status != 0
        || reply.truncated
        || reply.answers.len() > 32
        || !matches!(reply.questions.as_slice(), [q] if q.kind == 1 && q.name.trim_end_matches('.').eq_ignore_ascii_case(domain))
    {
        return Err("公开 DNS 未返回该主机的完整记录".into());
    }
    let addresses = reply
        .answers
        .into_iter()
        .filter(|a| a.kind == 1)
        .map(|a| {
            let ip = a
                .data
                .parse::<Ipv4Addr>()
                .map_err(|_| "公开 DNS 返回无效 IPv4 地址")?;
            Ok(SocketAddr::new(ip.into(), 443))
        })
        .collect::<PageResult<Vec<_>>>()?;
    checked_addresses(addresses, local)
}

async fn recover_public_addresses(
    domain: &str,
    local: &[(String, IpAddr)],
) -> PageResult<Vec<SocketAddr>> {
    // A synthetic address from a local DNS proxy is not a public destination.
    // For HTTPS domains, ask a fixed resolver for the domain's A
    // records and pin the destination to verified public addresses as usual.
    static RESOLVER: OnceLock<PageResult<Client>> = OnceLock::new();
    let client = RESOLVER
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .referer(false)
                .retry(reqwest::retry::never())
                .connect_timeout(Duration::from_secs(2))
                .timeout(Duration::from_secs(3))
                .dns_resolver(Arc::new(NoFallbackDns))
                .resolve_to_addrs(
                    PUBLIC_DNS_HOST,
                    &[([1, 1, 1, 1], 443).into(), ([1, 0, 0, 1], 443).into()],
                )
                .build()
                .map_err(|_| "无法初始化公开 DNS 查询".into())
        })
        .as_ref()
        .map_err(String::clone)?;
    let domain = domain.trim_end_matches('.');
    let mut reply = client
        .get(PUBLIC_DNS_URL)
        .query(&[("name", domain), ("type", "A")])
        .header(header::ACCEPT, PUBLIC_DNS_MIME)
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|_| "公开 DNS 查询失败")?;
    if reply.status() != 200
        || !identity_content_type(reply.headers()).is_ok_and(|m| {
            m.split(';')
                .next()
                .is_some_and(|m| m.trim().eq_ignore_ascii_case(PUBLIC_DNS_MIME))
        })
    {
        return Err("公开 DNS 未返回有效响应".into());
    }
    let (bytes, truncated) = read_prefix(&mut reply, 24 * 1024).await?;
    if truncated {
        return Err("公开 DNS 响应超过大小限制".into());
    }
    public_ipv4_answers(&bytes, domain, local)
}

fn network_error(stage: &str, err: reqwest::Error) -> String {
    // Keep OS/TLS reasons, but not the URL (it may have private query parameters).
    let err = err.without_url();
    let mut message = format!("{stage}：{err}");
    let mut cause = err.source();
    while let Some(e) = cause {
        message.push_str(": ");
        message.push_str(&e.to_string());
        cause = e.source();
    }
    message
}

async fn anonymous_get_accept(url: Url, accept: &'static str) -> PageResult<Response> {
    let target = url.clone();
    // The only blocking work is address discovery; even if an OS lookup outlives the
    // command deadline it cannot initiate HTTP. The connector never re-resolves a host.
    let addresses = tokio::task::spawn_blocking(move || resolve_page(&target))
        .await
        .map_err(|e| format!("地址核验任务失败：{e}"))??;
    let addresses = match addresses {
        PageAddresses::Verified(addresses) => addresses,
        PageAddresses::NeedsPublicDns(local) => {
            recover_public_addresses(url.domain().ok_or(NOT_PUBLIC)?, &local).await?
        }
    };
    let client = anonymous_client()
        .dns_resolver(Arc::new(NoFallbackDns))
        .resolve_to_addrs(url.host_str().ok_or("网页缺少主机")?, &addresses)
        .build()
        .map_err(|e| network_error("初始化网页读取失败", e))?;
    anonymous_request(&client, url, accept)
        .send().await.map_err(|e| network_error("网页 GET 失败", e))
}

fn anonymous_client() -> reqwest::ClientBuilder {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .referer(false)
        .retry(reqwest::retry::never())
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(TOTAL_TIMEOUT)
        .http1_only()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
}

fn anonymous_request(client: &Client, url: Url, accept: &'static str) -> reqwest::RequestBuilder {
    client
        .get(url)
        .header(header::USER_AGENT, concat!("InspirationDrawer/", env!("CARGO_PKG_VERSION"), " (+https://unmind.art)"))
        .header(header::ACCEPT, accept)
        .header(header::ACCEPT_ENCODING, "identity")
}

async fn anonymous_get(url: Url) -> PageResult<Response> {
    anonymous_get_accept(url, HTML_TYPES).await
}

fn single_header(
    headers: &header::HeaderMap,
    name: header::HeaderName,
) -> PageResult<Option<&str>> {
    let mut values = headers.get_all(&name).iter();
    let value = values.next();
    if values.next().is_some() {
        return Err(format!("拒绝重复的 {name} 响应头"));
    }
    value
        .map(|v| {
            v.to_str()
                .map(str::trim)
                .map_err(|_| format!("无效的 {name} 响应头"))
        })
        .transpose()
}

pub(crate) fn identity_content_type(headers: &header::HeaderMap) -> PageResult<&str> {
    // This crate's reqwest has no content decoders. Negotiate identity and fail closed
    // if ignored: compressed wire bytes must never be counted/returned as decoded HTML.
    if single_header(headers, header::CONTENT_ENCODING)?
        .is_some_and(|v| !v.eq_ignore_ascii_case("identity"))
        || single_header(headers, header::TRANSFER_ENCODING)?
            .is_some_and(|v| !v.eq_ignore_ascii_case("chunked"))
    {
        return Err("服务器返回了未协商的内容或传输编码".into());
    }
    let value = single_header(headers, header::CONTENT_TYPE)?.ok_or("缺少 Content-Type 响应头")?;
    if value.contains(',') {
        return Err("模糊的 Content-Type 响应头".into());
    }
    Ok(value)
}

fn html_mime(headers: &header::HeaderMap) -> PageResult<&str> {
    let value = identity_content_type(headers)?;
    let mime = value.split(';').next().unwrap_or("").trim();
    if value.contains(',')
        || !(mime.eq_ignore_ascii_case("text/html")
            || mime.eq_ignore_ascii_case("application/xhtml+xml"))
    {
        return Err(format!("不支持的网页 MIME：{mime:.80}"));
    }
    Ok(mime)
}

async fn final_response<F, Fut>(input: &str, mut get: F) -> PageResult<(Url, Response)>
where
    F: FnMut(Url) -> Fut,
    Fut: Future<Output = PageResult<Response>>,
{
    let mut url = page_url(input, None)?;
    let mut redirects = 0;
    loop {
        // The transport must validate every hop, including same-host redirects.
        let response = get(url.clone()).await?;
        let status = response.status();
        if status.is_redirection() {
            if !matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Err(format!("拒绝 HTTP {status} 重定向"));
            }
            if redirects >= MAX_REDIRECTS {
                return Err("网页重定向超过 3 次".into());
            }
            let location = single_header(response.headers(), header::LOCATION)?
                .ok_or("重定向缺少 Location")?;
            url = page_url(location, Some(&url))?;
            redirects += 1;
            continue;
        }
        if status.is_informational() {
            return Err(format!("拒绝 HTTP {status}，仅支持普通网页响应"));
        }
        return Ok((url, response));
    }
}

/// Only code-selected HTTPS services may delegate DNS to the user's proxy.
/// Arbitrary input URLs and links found in pages still require pinned public addresses.
pub(crate) async fn fixed_service_response(
    url: &Url,
    host: &'static str,
    accept: &'static str,
    proxy: Option<&str>,
) -> PageResult<(Url, Response)> {
    final_response(url.as_str(), |target| async move {
        if target.scheme() != "https" || target.domain() != Some(host) || target.port().is_some() {
            return Err("请求超出服务来源范围".into());
        }
        if let Some(endpoint) = proxy {
            let route = reqwest::Proxy::https(endpoint).map_err(|_| "代理配置无效")?;
            let client = anonymous_client().proxy(route).build().map_err(|_| "无法初始化服务连接")?;
            match anonymous_request(&client, target.clone(), accept).send().await {
                Ok(response) => return Ok(response),
                Err(error) if error.is_connect() => {} // Same direct fallback as the desktop client.
                Err(error) => return Err(crate::describe_reqwest_error(&error)),
            }
        }
        anonymous_get_accept(target, accept).await
    }).await
}

/// Anonymous, address-pinned hops for search evidence, including public DNS
/// recovery when the OS resolver returns only synthetic IPv4 addresses.
pub(crate) async fn public_scoped_response(
    input: &str,
    accept: &'static str,
    permits: impl Fn(&Url) -> bool,
) -> PageResult<(Url, Response)> {
    final_response(input, |url| {
        let allowed = permits(&url);
        async move {
            if !allowed {
                return Err("目标地址超出搜索范围".into());
            }
            anonymous_get_accept(url, accept).await
        }
    })
    .await
}

pub(crate) async fn read_prefix(
    response: &mut Response,
    limit: usize,
) -> PageResult<(Vec<u8>, bool)> {
    let mut bytes = Vec::new();
    let mut truncated = false;
    // Ignore Content-Length for sizing/limits. Exactly MAX is not truncated unless
    // another body byte arrives; drop the rest of an oversized/never-ending stream.
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| network_error("读取网页正文失败", e))?
    {
        let keep = chunk.len().min(limit - bytes.len());
        bytes.extend_from_slice(&chunk[..keep]);
        if keep < chunk.len() {
            truncated = true;
            break;
        }
    }
    Ok((bytes, truncated))
}

async fn read_page<F, Fut>(input: &str, get: F) -> PageResult<PublicPageSource>
where
    F: FnMut(Url) -> Fut,
    Fut: Future<Output = PageResult<Response>>,
{
    let (url, mut response) = final_response(input, get).await?;
    let status = response.status();
    let _mime = html_mime(response.headers()).map_err(|e| format!("HTTP {status}：{e}"))?;
    #[cfg(test)]
    let mime = _mime.to_owned();

    let (bytes, truncated) = read_prefix(&mut response, MAX_HTML_BYTES).await?;
    #[cfg(test)]
    let entity_bytes = bytes.len();
    let (html, truncated) = decode_text_prefix(&bytes, identity_content_type(response.headers())?, truncated);
    Ok(PublicPageSource {
        url: url.into(),
        status: status.as_u16(),
        html,
        truncated,
        #[cfg(test)]
        mime,
        #[cfg(test)]
        entity_bytes,
    })
}

fn decode_text_prefix(bytes: &[u8], content_type: &str, mut truncated: bool) -> (String, bool) {
    use encoding_rs::Encoding;
    // Prefer the byte-order mark, then the HTTP charset. Inspect only the
    // start of HTML for a legacy charset when no transport label was given.
    let label = |value: &str| {
        let (_, tail) = value.split_once("charset")?;
        let tail = tail.trim_start().strip_prefix('=')?.trim_start().trim_start_matches(['\'', '"']);
        let name = tail.split([';', ' ', '\t', '\r', '\n', '\'', '"', '/', '>']).next()?;
        Encoding::for_label_no_replacement(name.as_bytes())
    };
    let encoding = label(&content_type.to_ascii_lowercase()).or_else(|| {
        if plugin_page_kind(content_type) != Some("html") {
            return None;
        }
        String::from_utf8_lossy(&bytes[..bytes.len().min(4096)])
            .to_ascii_lowercase()
            .split("<meta").skip(1)
            .filter_map(|tag| tag.split_once('>'))
            .find_map(|(attributes, _)| label(attributes))
    }).unwrap_or(encoding_rs::UTF_8);
    let mut text = encoding.decode(bytes).0.into_owned();
    if text.len() > MAX_HTML_BYTES {
        text.truncate(text.floor_char_boundary(MAX_HTML_BYTES));
        truncated = true;
    }
    (text, truncated)
}

fn plugin_page_kind(content_type: &str) -> Option<&'static str> {
    let mime = content_type.split(';').next()?.trim().to_ascii_lowercase();
    match mime.as_str() {
        "text/html" | "application/xhtml+xml" => Some("html"),
        "text/plain" | "text/markdown" | "application/json" | "text/javascript"
        | "application/javascript" | "text/css" => Some("text"),
        _ => None,
    }
}

pub(crate) async fn fetch_public_plugin_page(url: &str) -> PageResult<serde_json::Value> {
    within_deadline(TOTAL_TIMEOUT, async {
        let (url, mut response) = final_response(url, |url| anonymous_get_accept(url, PLUGIN_TEXT_TYPES)).await?;
        let status = response.status().as_u16();
        let kind = plugin_page_kind(identity_content_type(response.headers())?)
            .ok_or_else(|| format!("不支持的网页内容类型（HTTP {status}）"))?;
        let (bytes, truncated) = read_prefix(&mut response, MAX_HTML_BYTES).await?;
        let (content, truncated) = decode_text_prefix(&bytes, identity_content_type(response.headers())?, truncated);
        Ok(serde_json::json!({
            "url": url.as_str(), "statusCode": status,
            "body": { "kind": kind, "content": content }, "truncated": truncated,
        }))
    }).await
}

pub(crate) async fn read_public_github_files(request: &serde_json::Value, proxy: Option<&str>) -> PageResult<serde_json::Value> {
    use futures_util::{stream, StreamExt};
    use serde_json::json;
    let names = request["files"].as_array().filter(|rows| (1..=8).contains(&rows.len()))
        .ok_or("每次可读取 1 到 8 个公开仓库文件。")?;
    let mut files = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for row in names {
        let repository = row["repository"].as_str().ok_or("请提供 GitHub 的 owner/repository。")?;
        let (owner, repo) = repository.split_once('/').ok_or("请提供 GitHub 的 owner/repository。")?;
        let identifier = |value: &str| !value.is_empty() && value.len() <= 100 && value != "." && value != ".."
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'));
        let reference = row["ref"].as_str().unwrap_or("HEAD");
        if !identifier(owner) || !identifier(repo) || !identifier(reference) {
            return Err("仓库名和版本必须是有效的 GitHub 标识。复杂分支名可使用提交 SHA。".into());
        }
        let path = row["path"].as_str().filter(|path| path.len() <= 512).ok_or("请提供仓库内的相对文件路径。")?;
        if path.split('/').any(|segment| segment.is_empty() || segment == "." || segment == ".."
            || segment.chars().any(|ch| ch.is_control() || matches!(ch, '\\' | '%' | ':' | '?' | '#'))) {
            return Err("仓库文件路径无效。".into());
        }
        let mut url = Url::parse("https://raw.githubusercontent.com/").map_err(|_| "无效的 GitHub 地址")?;
        url.path_segments_mut().map_err(|_| "无效的 GitHub 地址")?.pop_if_empty().extend([owner, repo, reference]).extend(path.split('/'));
        if seen.insert(url.clone()) { files.push((repository.to_owned(), reference.to_owned(), path.to_owned(), url)); }
    }
    let result: Vec<_> = stream::iter(files).map(|(repository, reference, path, url)| async move {
        let fetch = within_deadline(TOTAL_TIMEOUT, async {
            let (source, mut response) = fixed_service_response(&url, "raw.githubusercontent.com", PLUGIN_TEXT_TYPES, proxy).await?;
            let status = response.status().as_u16();
            if !response.status().is_success() {
                let message = if status == 404 { "文件或版本未公开，或路径不存在。" } else { "GitHub 暂未返回此文件。" };
                return Ok(json!({ "url": source.as_str(), "status": status, "message": message }));
            }
            if plugin_page_kind(identity_content_type(response.headers())?) != Some("text") {
                return Ok(json!({ "url": source.as_str(), "status": status, "message": "该文件需要原件下载。" }));
            }
            let (bytes, mut truncated) = read_prefix(&mut response, 24_000).await?;
            let content = std::str::from_utf8(&bytes).or_else(|error| {
                if error.error_len().is_none() && truncated { std::str::from_utf8(&bytes[..error.valid_up_to()]) } else { Err(error) }
            }).map_err(|_| "该文件不是 UTF-8 文本。")?;
            truncated |= bytes.len() != content.len();
            Ok(json!({ "url": source.as_str(), "status": status, "content": content.trim_start_matches('\u{feff}'), "truncated": truncated }))
        }).await;
        let mut file = fetch.unwrap_or_else(|error| json!({ "url": url.as_str(), "message": error }));
        file["repository"] = json!(repository);
        file["ref"] = json!(reference);
        file["path"] = json!(path);
        file
    }).buffered(4).collect().await;
    Ok(json!({ "files": result }))
}

async fn within_deadline<T>(
    budget: Duration,
    work: impl Future<Output = PageResult<T>>,
) -> PageResult<T> {
    tokio::time::timeout(budget, work).await.map_err(|_| {
        format!(
            "读取网页超时（总时限 {} 秒，包含地址核验、连接和正文）",
            budget.as_secs()
        )
    })?
}

async fn read_public_page_source(url: &str) -> PageResult<PublicPageSource> {
    within_deadline(TOTAL_TIMEOUT, read_page(url, anonymous_get)).await
}

fn trusted_main(label: &str, origin: &Url, dev_url: Option<&Url>) -> bool {
    if label != "main" || !origin.username().is_empty() || origin.password().is_some() {
        return false;
    }
    match (origin.scheme(), origin.host_str(), origin.port()) {
        ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None) => {
            true
        }
        ("http" | "https", Some("localhost" | "127.0.0.1" | "[::1]"), _) => {
            dev_url.is_some_and(|dev| dev.origin() == origin.origin())
        }
        _ => false,
    }
}

fn require_trusted_main(window: &tauri::WebviewWindow) -> PageResult<()> {
    // The generated local-only ACL authenticates the invoking frame. In addition, reject
    // other windows and a main webview whose top-level document navigated away.
    let origin = window.url().map_err(|_| "无法核验调用窗口来源")?;
    let dev_url = if cfg!(debug_assertions) {
        window.config().build.dev_url.as_ref()
    } else {
        None
    };
    if !trusted_main(window.label(), &origin, dev_url) {
        return Err("仅允许本地主聊天窗口读取公开网页".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn chat_read_public_page_source(
    window: tauri::WebviewWindow,
    url: String,
) -> PageResult<PublicPageSource> {
    require_trusted_main(&window)?;
    read_public_page_source(&url).await
}

#[cfg(test)]
mod tests {
    #[test]
    fn public_github_reader_rejects_path_traversal_before_network() {
        let request = serde_json::json!({ "files": [{ "repository": "owner/repo", "path": "src/../README.md" }] });
        assert_eq!(tauri::async_runtime::block_on(super::read_public_github_files(&request, None)).unwrap_err(), "仓库文件路径无效。");
    }

    #[test]
    fn fixed_services_check_the_origin_before_contacting_a_proxy() {
        for (input, expected) in [
            ("http://example.org/", "请求超出服务来源范围"),
            ("https://example.org:8443/", "只允许无凭据的 HTTP/HTTPS 网页及其标准端口"),
            ("https://example.org.other.com/", "请求超出服务来源范围"),
            ("https://user@example.org/", "网页 URL 不得包含用户凭据或空主机"),
        ] {
            let url = url::Url::parse(input).unwrap();
            let result = tauri::async_runtime::block_on(super::fixed_service_response(
                &url, "example.org", "text/plain", Some("invalid://proxy"),
            ));
            assert_eq!(result.unwrap_err(), expected);
        }
    }

    #[test]
    #[ignore = "requires live access to GitHub raw files"]
    fn public_github_reader_fetches_requested_project_manifests() {
        let files: Vec<_> = ["inspiration-drawer", "inspiration-wallet-server", "unmind-website"].into_iter()
            .map(|repo| serde_json::json!({ "repository": format!("jiuqu1122-ops/{repo}"), "path": "package.json" }))
            .collect();
        let result = tauri::async_runtime::block_on(super::read_public_github_files(&serde_json::json!({ "files": files }), crate::effective_proxy(None, None).as_deref())).unwrap();
        let received = result["files"].as_array().unwrap();
        assert_eq!(received.len(), 3);
        for file in received {
            assert_eq!(file["status"], 200, "{}", file["repository"]);
            assert!(!file["truncated"].as_bool().unwrap_or(true));
            assert!(serde_json::from_str::<serde_json::Value>(file["content"].as_str().unwrap()).unwrap().is_object());
        }
    }
    #[test]
    fn scoped_reader_rejects_unapproved_hosts_before_requesting_them() {
        let result = tauri::async_runtime::block_on(super::public_scoped_response(
            "https://unrelated.example.com/",
            "text/html",
            |url| url.host_str() == Some("publisher.example.com"),
        ));
        assert_eq!(result.unwrap_err(), "目标地址超出搜索范围");
    }

    #[test]
    fn public_dns_recovery_keeps_remote_address_checks() {
        use super::*;
        let address = |address: &str| address.parse::<SocketAddr>().unwrap();
        assert!(synthetic_ipv4_dns(&[
            address("198.18.0.25:443"),
            address("198.19.1.2:443")
        ]));
        assert!(!synthetic_ipv4_dns(&[]));
        assert!(!synthetic_ipv4_dns(&[
            address("198.18.0.25:443"),
            address("10.0.0.5:443")
        ]));
        assert!(!synthetic_ipv4_dns(&[address("127.0.0.1:443")]));
        let reply = |host: &str, ip: &str, truncated: bool| {
            serde_json::to_vec(&serde_json::json!({
                "Status":0,"TC":truncated,"Question":[{"name":host,"type":1}],
                "Answer":[{"type":5,"data":"cdn.example.com."},{"type":1,"data":ip}]
            }))
            .unwrap()
        };
        let approved = reply("docs.example.com.", "93.184.216.34", false);
        assert_eq!(
            public_ipv4_answers(&approved, "docs.example.com", &[]).unwrap(),
            [address("93.184.216.34:443")]
        );
        assert!(public_ipv4_answers(&approved, "elsewhere.example.com", &[]).is_err());
        assert!(public_ipv4_answers(
            &approved,
            "docs.example.com",
            &[("local".into(), "93.184.216.34".parse().unwrap())]
        )
        .is_err());
        assert!(public_ipv4_answers(
            &reply("docs.example.com", "93.184.216.34", true),
            "docs.example.com",
            &[]
        )
        .is_err());
        for ip in [
            "198.18.1.2",
            "10.0.0.8",
            "127.0.0.1",
            "169.254.169.254",
            "invalid",
        ] {
            assert!(public_ipv4_answers(
                &reply("docs.example.com", ip, false),
                "docs.example.com",
                &[]
            )
            .is_err());
        }
    }
    use super::*;

    #[test]
    fn web_fetch_honors_http_and_html_encoding_labels_and_utf8_budget() {
        let html = "<meta charset=gb2312><p>灯具</p>";
        let (bytes, _, errors) = encoding_rs::GBK.encode(html);
        assert!(!errors);
        assert_eq!(decode_text_prefix(&bytes, "text/html", false), (html.to_owned(), false));
        assert_eq!(decode_text_prefix(&bytes, "text/plain; Charset=\"gbk\"", false).0, html);
        assert_eq!(decode_text_prefix(html.as_bytes(), "text/html; charset=UTF-8", false).0, html);
        assert_eq!(decode_text_prefix(b"\xef\xbb\xbfhello", "text/plain; charset=gbk", false).0, "hello");
        let (text, truncated) = decode_text_prefix(&vec![0xa9; MAX_HTML_BYTES], "text/plain; charset=windows-1252", false);
        assert!(truncated);
        assert!(text.len() <= MAX_HTML_BYTES);
    }

    #[test]
    fn plugin_reader_treats_javascript_and_css_as_plain_text() {
        assert_eq!(plugin_page_kind("text/javascript; charset=utf-8"), Some("text"));
        assert_eq!(plugin_page_kind("Application/JavaScript"), Some("text"));
        assert_eq!(plugin_page_kind("text/css"), Some("text"));
        assert_eq!(plugin_page_kind("text/html"), Some("html"));
        assert_eq!(plugin_page_kind("application/gzip"), None);
        assert_eq!(plugin_page_kind("application/octet-stream"), None);
    }
    use std::{future::ready, net::SocketAddrV6};
    use tauri::async_runtime::block_on;

    const START: &str = "https://example.com/path/start";

    // In-memory HTTP responses. Nothing in these fixtures resolves a name or opens a socket.
    fn response(status: u16, headers: &[(&str, &str)], body: Vec<u8>) -> Response {
        let mut builder = tauri::http::Response::builder().status(status);
        for &(k, v) in headers {
            builder = builder.header(k, v);
        }
        builder.body(reqwest::Body::from(body)).unwrap().into()
    }
    fn html(body: Vec<u8>) -> Response {
        response(200, &[("Content-Type", "text/html")], body)
    }
    fn redirect(status: u16, location: &str) -> Response {
        response(status, &[("Location", location)], vec![])
    }
    fn run_fixture(responses: Vec<Response>) -> (Vec<Url>, PageResult<PublicPageSource>) {
        let mut responses = responses.into_iter();
        let mut requests = Vec::new();
        let result = block_on(read_page(START, |url| {
            requests.push(url);
            ready(Ok(responses.next().expect("unexpected extra GET")))
        }));
        (requests, result)
    }

    #[test]
    fn only_the_trusted_main_document_can_enter() {
        let dev = Url::parse("http://localhost:1420").unwrap();
        for (label, origin, in_dev, allowed) in [
            ("main", "tauri://localhost/index.html", false, true),
            ("main", "http://tauri.localhost/", false, true),
            ("canvas", "http://tauri.localhost/", false, false),
            ("guest", "tauri://localhost/", false, false),
            ("main", "https://example.com/", true, false),
            ("main", "http://tauri.localhost.example.com/", true, false),
            ("main", "http://user@tauri.localhost/", true, false),
            ("main", "http://tauri.localhost:8080/", true, false),
            ("main", "about:srcdoc", true, false),
            ("main", "http://localhost:1420/chat", true, true),
            ("main", "http://localhost:1420/chat", false, false),
            ("main", "http://localhost:1421/chat", true, false),
        ] {
            assert_eq!(
                trusted_main(label, &Url::parse(origin).unwrap(), in_dev.then_some(&dev)),
                allowed,
                "{label} {origin}"
            );
        }
    }

    #[test]
    fn requires_one_explicit_public_http_url() {
        let url = page_url("HTTPS://EXAMPLE.com:443/a?q=x%20y#fragment", None).unwrap();
        assert_eq!(url.as_str(), "https://example.com/a?q=x%20y");
        assert!(page_url("http://中国.cn.:80/路径", None).is_ok());
        for raw in [
            "",
            "example.com",
            "//example.com",
            "https:example.com",
            "https:///example.com",
            "file:///a",
            "ftp://example.com/a",
            "javascript:void(0)",
            "data:text/html,hi",
            "https://user:pass@example.com/",
            "https://@example.com/",
            "https://example.com:22/",
            "https://example.com/\r\nx",
            "https://example.com\\a",
            "http://printer",
            "http://localhost.",
            "http://x.LoCalHoSt./",
            "http://x.local./",
            "http://metadata.google.internal/",
            "http://x.home.arpa/",
            "http://a..com/",
            "https://example.com../",
            "http://0x7f000001/",
            "http://2130706433/",
            "http://127.1/",
            "http://%31%32%37.0.0.1/",
            "http://[::ffff:127.0.0.1]/",
            "http://[fe80::1%25eth0]/",
        ] {
            assert!(page_url(raw, None).is_err(), "accepted {raw}");
        }
        assert!(page_url(
            &format!("https://example.com/{}", "a".repeat(MAX_URL_BYTES)),
            None
        )
        .is_err());
    }

    #[test]
    fn excludes_nonpublic_and_transition_address_ranges() {
        for raw in [
            "0.1.2.3",
            "10.0.0.1",
            "100.64.0.0",
            "100.127.255.255",
            "127.255.0.1",
            "169.254.169.254",
            "168.63.129.16",
            "172.16.0.0",
            "172.31.255.255",
            "192.168.1.1",
            "192.0.0.170",
            "192.0.2.1",
            "192.88.99.2",
            "198.19.255.255",
            "198.51.100.8",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:8.8.8.8",
            "::127.0.0.1",
            "64:ff9b::a00:1",
            "64:ff9b:1::1",
            "100::1",
            "2001::1",
            "2001:20::1",
            "2001:db8::1",
            "2002:7f00:1::1",
            "3ffe::1",
            "3fff:fff::1",
            "fc00::1",
            "fd00::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "2606:4700::5efe:7f00:1",
        ] {
            assert!(!public_ip(raw.parse().unwrap()), "{raw}");
        }
        for raw in [
            "1.1.1.1",
            "8.8.8.8",
            "100.63.255.255",
            "100.128.0.0",
            "172.32.0.1",
            "198.20.0.1",
            "2001:4860:4860::8888",
            "2606:4700:4700::1111",
        ] {
            assert!(public_ip(raw.parse().unwrap()), "{raw}");
        }
    }

    #[test]
    fn rejects_entire_mixed_empty_scoped_or_self_dns_answer() {
        let a: SocketAddr = "1.1.1.1:443".parse().unwrap();
        let b: SocketAddr = "[2606:4700:4700::1111]:443".parse().unwrap();
        let bad = "127.0.0.1:443".parse().unwrap();
        assert_eq!(checked_addresses(vec![a, b], &[]).unwrap(), vec![a, b]);
        for set in [vec![], vec![a, bad], vec![bad, b]] {
            assert!(checked_addresses(set, &[]).is_err());
        }
        assert!(checked_addresses(vec![b, a], &[("adapter".into(), a.ip())]).is_err());
        let scoped = SocketAddr::V6(SocketAddrV6::new(
            "2606:4700::1".parse().unwrap(),
            443,
            0,
            1,
        ));
        assert!(checked_addresses(vec![scoped], &[]).is_err());
        use reqwest::dns::Resolve;
        assert!(block_on(NoFallbackDns.resolve("example.com".parse().unwrap())).is_err());
    }

    #[test]
    fn follows_at_most_three_validated_locations_and_reads_no_subresources() {
        let source = "<html><head><script src='https://other.example/a.js'></script></head><body><img src='/pic'></body></html>";
        let (requests, result) = run_fixture(vec![
            redirect(301, "../one"),
            redirect(307, "//www.example.com/two"),
            redirect(303, "/three#section"),
            response(
                404,
                &[
                    ("Content-Type", "Application/XHTML+XML; charset=utf-8"),
                    ("Set-Cookie", "ignored=x"),
                ],
                source.as_bytes().to_vec(),
            ),
        ]);
        assert_eq!(
            requests.iter().map(Url::as_str).collect::<Vec<_>>(),
            [
                START,
                "https://example.com/one",
                "https://www.example.com/two",
                "https://www.example.com/three"
            ]
        );
        let page = result.unwrap();
        assert_eq!(
            serde_json::to_value(page).unwrap(),
            serde_json::json!({"url":"https://www.example.com/three", "status":404, "html":source, "truncated":false})
        );
        let (requests, err) = run_fixture((0..4).map(|_| redirect(308, "/cycle")).collect());
        assert_eq!(requests.len(), 4);
        assert!(err.unwrap_err().contains("3"));
    }

    #[test]
    fn rejects_redirect_before_next_get() {
        for res in [
            redirect(302, "http://example.com/"),
            redirect(302, "//127.0.0.1/"),
            redirect(302, "https://[::1]/"),
            redirect(302, "https://a.local/"),
            redirect(302, "//u:p@example.com/"),
            redirect(302, "file:///x"),
            redirect(302, "//example.com:3000/"),
            redirect(305, START),
            response(302, &[], vec![]),
            response(302, &[("Location", "/a"), ("Location", "/b")], vec![]),
        ] {
            let (requests, result) = run_fixture(vec![res]);
            assert_eq!(requests.len(), 1);
            assert!(result.is_err());
        }
    }

    #[test]
    fn even_same_host_redirect_must_pass_address_checks_again() {
        let mut count = 0;
        let result = block_on(read_page(START, |_| {
            count += 1;
            let ip = if count == 1 {
                "1.1.1.1:443"
            } else {
                "10.0.0.1:443"
            };
            ready(checked_addresses(vec![ip.parse().unwrap()], &[]).map(|_| redirect(302, "/next")))
        }));
        assert_eq!(count, 2);
        assert_eq!(result.unwrap_err(), NOT_PUBLIC);
    }

    #[test]
    fn requires_unambiguous_html_mime_and_negotiated_encoding() {
        for headers in [
            vec![],
            vec![("Content-Type", "text/plain")],
            vec![("Content-Type", "application/json")],
            vec![("Content-Type", "text/html-other")],
            vec![("Content-Type", "text/html, text/plain")],
            vec![("Content-Type", "text/html"), ("Content-Type", "image/png")],
            vec![("Content-Type", "text/html"), ("Content-Encoding", "gzip")],
            vec![
                ("Content-Type", "text/html"),
                ("Content-Encoding", "identity"),
                ("Content-Encoding", "br"),
            ],
            vec![
                ("Content-Type", "text/html"),
                ("Transfer-Encoding", "gzip, chunked"),
            ],
        ] {
            assert!(
                run_fixture(vec![response(200, &headers, b"<html>".to_vec())])
                    .1
                    .is_err()
            );
        }
        assert!(run_fixture(vec![response(
            200,
            &[
                ("Content-Type", "TEXT/HTML; charset=UTF-8"),
                ("Content-Encoding", "identity"),
                ("Transfer-Encoding", "chunked")
            ],
            vec![]
        )])
        .1
        .is_ok());
    }

    #[test]
    fn caps_actual_body_and_returned_utf8_without_trusting_content_length() {
        for len in [
            0,
            MAX_HTML_BYTES - 1,
            MAX_HTML_BYTES,
            MAX_HTML_BYTES + 1,
            2 * MAX_HTML_BYTES,
        ] {
            let page = run_fixture(vec![response(
                200,
                &[("Content-Type", "text/html"), ("Content-Length", "1")],
                vec![b'a'; len],
            )])
            .1
            .unwrap();
            assert_eq!(page.html.len(), len.min(MAX_HTML_BYTES));
            assert_eq!(page.truncated, len > MAX_HTML_BYTES);
        }
        let mut split = vec![b'x'; MAX_HTML_BYTES - 1];
        split.extend_from_slice("中".as_bytes());
        let page = run_fixture(vec![html(split)]).1.unwrap();
        assert!(page.truncated);
        assert_eq!(page.html.len(), MAX_HTML_BYTES - 1);
        let page = run_fixture(vec![html(vec![0xff; MAX_HTML_BYTES])])
            .1
            .unwrap();
        assert!(page.truncated);
        assert!(page.html.len() <= MAX_HTML_BYTES);
    }

    #[test]
    fn total_deadline_also_covers_a_stalled_hop() {
        let err = block_on(within_deadline(
            Duration::from_millis(10),
            read_page(START, |_| std::future::pending()),
        ))
        .unwrap_err();
        assert!(err.contains("超时"));
    }

    #[test]
    #[ignore = "opt-in: reads a public example page and runs the desktop web_fetch formatter in a temporary profile"]
    fn web_fetch_live_html() -> PageResult<()> {
        use std::{path::PathBuf, process::Stdio};
        use tokio::io::AsyncWriteExt;

        let page = block_on(fetch_public_plugin_page("https://www.iana.org/help/example-domains"))?;
        assert_eq!(page["statusCode"], 200);
        assert_eq!(page["body"]["kind"], "html");
        let runtime = std::env::var_os("DRAWER_WEB_FETCH_RUNTIME").map(PathBuf::from);
        let node = runtime.as_ref().map(|root| root.join("node.exe")).unwrap_or_else(|| "node".into());
        let host = runtime.unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("harness-host"));
        let profile = tempfile::tempdir().unwrap();
        let mut command = tokio::process::Command::new(node);
        command.arg("--expose-internals").arg(host.join("capabilities.mjs")).arg(profile.path())
            .env_remove("NODE_OPTIONS").env("DSH_HOME", profile.path()).current_dir(profile.path())
            .kill_on_drop(true).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let request = serde_json::json!({"id":"1","operation":"web_fetch","page":page});
        let output = block_on(async {
            tokio::time::timeout(Duration::from_secs(25), async {
                let mut child = command.spawn()?;
                let mut input = child.stdin.take().unwrap();
                input.write_all(format!("{request}\n").as_bytes()).await?;
                drop(input);
                child.wait_with_output().await
            }).await.expect("web_fetch host did not exit").expect("web_fetch host failed")
        });
        assert!(output.status.success());
        let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(reply["id"], "1");
        let result = &reply["result"];
        assert_eq!(result["url"], page["url"]);
        assert_eq!(result["statusCode"], 200);
        assert_eq!(result["truncated"], false);
        let text = result["text"].as_str().unwrap();
        assert!(text.contains("Example Domains") && text.contains("]("));
        assert!(!text.contains("<html") && !text.contains("<style"));
        println!("web_fetch | HTTP 200 | {} formatted bytes | heading and link verified", text.len());
        Ok(())
    }

    #[test]
    #[ignore = "opt-in: makes one real anonymous page read; never part of the offline suite"]
    fn manual_cmfpin_smoke() -> PageResult<()> {
        let page = block_on(read_public_page_source("https://cmfpin.com/"))?;
        let text = page.html.to_ascii_lowercase();
        let tags: Vec<_> = ["<html", "<head", "<title", "<body"]
            .into_iter()
            .filter(|tag| text.contains(tag))
            .collect();
        println!(
            "HTTP {} | MIME {} | retained entity bytes {} | tags {:?} | truncated {}",
            page.status, page.mime, page.entity_bytes, tags, page.truncated
        );
        Ok(())
    }
}
