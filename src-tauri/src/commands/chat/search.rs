//! Desktop web_search. Indexes discover URLs; only an anonymous, bounded read of the
//! destination can supply `content`. No account, model, paid search or browser fallback.
mod discovery;
mod evidence;
mod rank;
#[cfg(test)]
mod recovery_tests;
mod sitemap;
#[cfg(test)]
mod tests;

use crate::public_page_source::{
    identity_content_type, page_url, public_scoped_response, read_prefix,
};
use futures_util::{stream, StreamExt};
use rank::Focus;
use reqwest::{header, Client, Response};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, future::Future, time::Duration};
use url::Url;

const CANDIDATES_PER_INDEX: usize = 16;
const MAX_READS: usize = 6;
const CONCURRENCY: usize = 3;
const PAGE_TIMEOUT: Duration = Duration::from_secs(9);
const PAGE_BYTES: usize = 1024 * 1024;
const ACCEPT: &str = "text/html, application/xhtml+xml, text/plain;q=0.8";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentLink {
    title: String,
    url: String,
}
#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum ReadStatus {
    #[default]
    DiscoveryOnly,
    Read,
}
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatWebSearchItem {
    title: String,
    url: String,
    snippet: String,
    published_at: Option<String>,
    read_status: ReadStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    read_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    document_links: Vec<DocumentLink>,
}
impl ChatWebSearchItem {
    fn lead(mut self, note: &str) -> Self {
        self.read_status = ReadStatus::DiscoveryOnly;
        self.content = None;
        self.read_note = Some(note.into());
        self
    }
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatWebSearchResult {
    query: String,
    provider: String,
    searched_at: String,
    results: Vec<ChatWebSearchItem>,
}
fn is_public_web_url(raw: &str) -> bool {
    page_url(raw, None).is_ok()
}

fn charset_label(value: &str) -> Option<&str> {
    let (_, rest) = value.split_once("charset")?;
    let rest = rest
        .trim_start()
        .strip_prefix('=')?
        .trim_start()
        .trim_start_matches(['\'', '"']);
    Some(
        rest.split([';', ' ', '\t', '\r', '\n', '\'', '"', '/', '>'])
            .next()
            .unwrap_or(""),
    )
}
fn decode(bytes: &[u8], mime: &str, is_html: bool, truncated: bool) -> Option<String> {
    use encoding_rs::Encoding;
    if bytes.starts_with(b"%PDF-") || bytes.starts_with(b"PK\x03\x04") {
        return None;
    }
    let prefix = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_ascii_lowercase();
    let mime = mime.to_ascii_lowercase();
    let declared = charset_label(&mime).or_else(|| {
        is_html
            .then(|| {
                prefix
                    .split("<meta")
                    .skip(1)
                    .filter_map(|s| s.split('>').next())
                    .find_map(charset_label)
            })
            .flatten()
    });
    let (enc, start) = if let Some(bom) = Encoding::for_bom(bytes) {
        bom
    } else {
        (
            match declared {
                Some(s) => Encoding::for_label(s.as_bytes())?,
                None => encoding_rs::UTF_8,
            },
            0,
        )
    };
    for trim in 0..=if truncated { 3 } else { 0 } {
        if let Some(s) = bytes
            .get(start..bytes.len().checked_sub(trim)?)
            .and_then(|b| enc.decode_without_bom_handling_and_without_replacement(b))
        {
            if s.chars().any(|c| c.is_control() && !c.is_whitespace()) {
                return None;
            }
            return Some(s.into_owned());
        }
    }
    None
}

async fn apply_response(
    mut item: ChatWebSearchItem,
    url: Url,
    mut res: Response,
    focus: &Focus,
) -> ChatWebSearchItem {
    if !focus.permits(&url) || url.as_str().len() > 1800 {
        return item.lead("redirect_outside_scope");
    }
    let status = res.status().as_u16();
    if status != 200 {
        return item.lead(&format!("http_{status}"));
    } // incl. 206: unknown range/column context
    let Ok(content_type) = identity_content_type(res.headers()) else {
        return item.lead("unsupported_response");
    };
    let content_type = content_type.to_owned();
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_html = matches!(mime.as_str(), "text/html" | "application/xhtml+xml");
    if (!is_html && mime != "text/plain")
        || evidence::document_url(&url)
        || res
            .headers()
            .get(header::CONTENT_DISPOSITION)
            .is_some_and(|h| {
                h.to_str()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .starts_with("attachment")
            })
    {
        return item.lead("unsupported_document"); // never feed PDF, spreadsheets, images, etc. to an HTML stripper
    }
    let Ok((bytes, truncated)) = read_prefix(&mut res, PAGE_BYTES).await else {
        return item.lead("body_read_failed");
    };
    let Some(mut body) = decode(&bytes, &content_type, is_html, truncated) else {
        return item.lead("unreadable_encoding_or_binary");
    };
    if truncated {
        // A cut at the byte budget could otherwise turn 12,345 into 12. Keep only closed blocks/lines.
        let lower = body.to_ascii_lowercase();
        let end = if is_html {
            ["</p>", "</tr>", "</li>", "</div>", "</article>"]
                .iter()
                .filter_map(|tag| lower.rfind(tag).map(|i| i + tag.len()))
                .max()
        } else {
            body.rfind('\n')
        };
        let Some(end) = end else {
            return item.lead("byte_limit_no_complete_block");
        };
        body.truncate(end);
    }
    let page = if is_html {
        evidence::html(&body, &url, focus)
    } else {
        evidence::text(&body, focus)
    };
    // Only the publisher's fetched title and text can establish excerpt relevance.
    // A search index's title is still useful to display when the page has none.
    let evidence_text = format!(
        "{} {}",
        page.title.as_deref().unwrap_or_default(),
        page.content.as_deref().unwrap_or_default()
    )
    .to_lowercase();
    if let Some(title) = page.title {
        item.title = title.chars().take(240).collect();
    }
    item.url = url.into();
    item.document_links = page.documents;
    if page.content.is_none() {
        return item.lead(&page.note.unwrap_or_else(|| "no_readable_text".into()));
    }
    if !focus.has_topic_overlap(&evidence_text) {
        return item.lead("no_relevant_excerpt");
    }
    item.content = page.content;
    item.read_status = ReadStatus::Read;
    item.read_note = Some(
        if truncated {
            "byte_limited_excerpt"
        } else {
            "selected_excerpt"
        }
        .into(),
    );
    item
}
async fn read_item(item: ChatWebSearchItem, focus: &Focus) -> ChatWebSearchItem {
    match public_scoped_response(&item.url, ACCEPT, |url| focus.permits(url)).await {
        Ok((url, res)) => apply_response(item, url, res, focus).await,
        Err(_) => item.lead("network_or_public_address_check_failed"),
    }
}

async fn read_publisher_links(url: &Url, focus: &Focus) -> Vec<ChatWebSearchItem> {
    let load = async {
        let (actual, mut response) =
            public_scoped_response(url.as_str(), "text/html, application/xhtml+xml", |u| {
                focus.permits(u)
            })
            .await
            .ok()?;
        if response.status() != 200 {
            return None;
        }
        let content_type = identity_content_type(response.headers()).ok()?.to_owned();
        let mime = content_type.split(';').next()?.trim().to_ascii_lowercase();
        if !matches!(mime.as_str(), "text/html" | "application/xhtml+xml") {
            return None;
        }
        let (bytes, truncated) = read_prefix(&mut response, PAGE_BYTES).await.ok()?;
        let body = decode(&bytes, &content_type, true, truncated)?;
        Some(evidence::site_links(&body, &actual, focus))
    };
    tokio::time::timeout(Duration::from_secs(3), load)
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

async fn publisher_navigation(focus: &Focus) -> Vec<ChatWebSearchItem> {
    let [site] = focus.site_hosts() else {
        return Vec::new();
    };
    let Ok(root) = page_url(&format!("https://{site}/"), None) else {
        return Vec::new();
    };
    // A maximum of the home page and one advertised same-site research link.
    let mut links = read_publisher_links(&root, focus).await;
    if links
        .iter()
        .filter(|item| focus.candidate_url(item).is_some())
        .count()
        < 2
    {
        if let Some(next) = links
            .iter()
            .filter_map(|item| page_url(&item.url, None).ok())
            .find(|url| !evidence::document_url(url) && url.path() != "/")
        {
            links.extend(read_publisher_links(&next, focus).await);
        }
    }
    links
}

async fn read_ranked<F, Fut>(
    mut hits: Vec<ChatWebSearchItem>,
    count: usize,
    read: F,
) -> Vec<ChatWebSearchItem>
where
    F: Fn(ChatWebSearchItem) -> Fut,
    Fut: Future<Output = ChatWebSearchItem>,
{
    let count = count.min(hits.len());
    let reads = stream::iter(hits.drain(..count))
        .map(|i| {
            let task = read(i.clone());
            async move {
                tokio::time::timeout(PAGE_TIMEOUT, task)
                    .await
                    .unwrap_or_else(|_| i.lead("timeout"))
            }
        })
        .buffered(CONCURRENCY)
        .collect::<Vec<_>>()
        .await;
    reads
        .into_iter()
        .chain(hits.into_iter().map(|i| {
            if i.read_note.is_some() {
                i
            } else {
                i.lead("not_selected")
            }
        }))
        .collect()
}

fn finish_results(mut results: Vec<ChatWebSearchItem>, limit: usize) -> Vec<ChatWebSearchItem> {
    results.sort_by_key(|i| i.read_status != ReadStatus::Read);
    let mut seen = HashSet::new();
    results.retain(|i| Url::parse(&i.url).is_ok_and(|u| seen.insert(rank::key(&u))));
    results.truncate(limit);
    results
}

async fn collect_evidence<F, Fut, N, Nav>(
    hits: Vec<ChatWebSearchItem>,
    focus: &Focus,
    limit: usize,
    preserve_order: bool,
    read: F,
    navigate: N,
) -> (Vec<ChatWebSearchItem>, bool)
where
    F: Fn(ChatWebSearchItem) -> Fut,
    Fut: Future<Output = ChatWebSearchItem>,
    N: FnOnce() -> Nav,
    Nav: Future<Output = Vec<ChatWebSearchItem>>,
{
    let ranked = if preserve_order { hits } else { rank::candidates(hits, focus) };
    let allow_navigation = focus.urls.is_empty() && focus.site_hosts().len() == 1;
    let count = MAX_READS.min(limit + 2);
    let attempted: HashSet<_> = ranked
        .iter()
        .take(count)
        .filter_map(|item| Url::parse(&item.url).ok().map(|url| rank::key(&url)))
        .collect();
    let mut results = read_ranked(ranked, count, &read).await;
    let mut used_navigation = false;
    if allow_navigation
        && !results
            .iter()
            .any(|item| item.read_status == ReadStatus::Read)
    {
        let mut links = rank::candidates(navigate().await, focus);
        links.retain(|item| {
            Url::parse(&item.url).is_ok_and(|url| !attempted.contains(&rank::key(&url)))
        });
        if !links.is_empty() {
            // Reserve one short parallel batch for new first-party links after the
            // initial leads fail. With no initial candidates, use the normal budget.
            let retry_count = if attempted.is_empty() {
                count
            } else {
                count.min(CONCURRENCY)
            };
            results.extend(read_ranked(links, retry_count, read).await);
            used_navigation = true;
        }
    }
    (finish_results(results, limit), used_navigation)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WalletSearchResponse {
    ranked_by_model: bool,
    results: Vec<WalletSearchHit>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WalletSearchHit {
    url: String,
    title: String,
    snippet: String,
    published_at: Option<String>,
}

async fn wallet_candidates(
    app: &tauri::AppHandle,
    query: &str,
    focus: &Focus,
    expected_account: Option<&str>,
) -> Option<(String, Vec<ChatWebSearchItem>)> {
    let mut body = serde_json::json!({
        "query": query,
        "limit": CANDIDATES_PER_INDEX,
        "clientRequestId": format!("{:032x}", rand::random::<u128>()),
    });
    if let [site] = focus.site_hosts() {
        body["sourceDomain"] = serde_json::json!(site);
    }
    let response: WalletSearchResponse = crate::commands::license::wallet_web_search(
        app,
        "/v1/web/search",
        &body,
        Duration::from_secs(18),
        expected_account,
    )
    .await.ok()?;
    let mut seen = HashSet::new();
    let candidates: Vec<_> = response.results.into_iter().take(CANDIDATES_PER_INDEX)
        .map(|hit| ChatWebSearchItem {
            url: hit.url,
            title: hit.title,
            snippet: hit.snippet,
            published_at: hit.published_at,
            ..Default::default()
        })
        .filter(|item| focus.candidate_url(item).is_some_and(|url| seen.insert(rank::key(&url))))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let provider = if response.ranked_by_model {
        "SearXNG · 钱包搜索模型排序"
    } else {
        "SearXNG"
    };
    Some((provider.into(), candidates))
}

pub(crate) async fn run(
    query: &str,
    limit: Option<usize>,
    proxy: Option<String>,
    source_domain: Option<&str>,
    wallet: Option<&tauri::AppHandle>,
    expected_account: Option<&str>,
) -> Result<ChatWebSearchResult, String> {
    let (query, focus) = rank::search_request(query, source_domain)?;
    let limit = limit.unwrap_or(6).clamp(1, 10);
    let wallet_hits = match wallet {
        Some(app) if focus.urls.is_empty() => wallet_candidates(app, &query, &focus, expected_account).await,
        _ => None,
    };
    let wallet_ranked = wallet_hits.is_some();
    let (mut provider, candidates) = if let Some(hits) = wallet_hits {
        hits
    } else if !focus.urls.is_empty() {
        (
            "指定公开 URL".into(),
            focus
                .urls
                .iter()
                .map(|u| ChatWebSearchItem {
                    title: u.as_str().into(),
                    url: u.as_str().into(),
                    ..Default::default()
                })
                .collect(),
        )
    } else {
        // Only the fixed index endpoints can use the configured network route. Untrusted
        // result URLs always go through public_response's per-hop pinned anonymous client.
        let mut client = Client::builder()
            .user_agent(crate::APP_USER_AGENT)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(discovery::INDEX_TIMEOUT);
        if let Some(proxy) = proxy {
            client = client.proxy(reqwest::Proxy::all(proxy).map_err(|_| "搜索代理配置无效")?);
        }
        let client = client.build().map_err(|_| "无法初始化索引客户端")?;
        if focus.site_hosts().is_empty() {
            discovery::discover(&client, &query, &focus).await?
        } else {
            let (indexed, site_candidates) = futures_util::future::join(
                discovery::discover(&client, &query, &focus),
                tokio::time::timeout(Duration::from_secs(10), sitemap::discover(&focus)),
            )
            .await;
            let site_candidates = site_candidates.unwrap_or_default();
            if site_candidates.is_empty() {
                indexed.unwrap_or_else(|error| (error, Vec::new()))
            } else {
                match indexed {
                    Ok((provider, mut indexed))
                        if indexed
                            .iter()
                            .any(|item| focus.candidate_url(item).is_some()) =>
                    {
                        indexed.extend(site_candidates);
                        (format!("{provider} + 指定站点地图"), indexed)
                    }
                    _ => ("指定站点地图".into(), site_candidates),
                }
            }
        }
    };
    let had_candidates = candidates
        .iter()
        .any(|item| focus.candidate_url(item).is_some());
    let (results, used_navigation) = collect_evidence(
        candidates,
        &focus,
        limit,
        wallet_ranked,
        |item| read_item(item, &focus),
        || publisher_navigation(&focus),
    )
    .await;
    if used_navigation {
        provider = if had_candidates {
            format!("{provider} + 指定站点链接")
        } else {
            "指定站点链接".into()
        };
    }
    if results.is_empty() {
        return Err(if provider.starts_with("公开搜索索引未返回") {
            provider
        } else {
            "检索入口未找到符合查询范围的候选页面；正文尚未开始读取".into()
        });
    }
    Ok(ChatWebSearchResult {
        query,
        provider,
        searched_at: chrono::Utc::now().to_rfc3339(),
        results,
    })
}
