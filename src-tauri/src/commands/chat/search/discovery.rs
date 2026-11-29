use super::{is_public_web_url, ChatWebSearchItem, Focus};
use reqwest::{header, Client, Response, StatusCode};
use std::time::Duration;
use url::Url;

pub(super) const INDEX_TIMEOUT: Duration = Duration::from_secs(12);

fn xml_tag(block: &str, tag: &str) -> Option<String> {
    let start_token = format!("<{tag}>");
    let end_token = format!("</{tag}>");
    let start = block.find(&start_token)? + start_token.len();
    let end = block[start..].find(&end_token)? + start;
    Some(block[start..end].trim().to_string())
}

fn decode_search_text(value: &str) -> String {
    let decoded = value
        .replace("<![CDATA[", "")
        .replace("]]>", "")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    let mut plain = String::with_capacity(decoded.len());
    let mut inside_tag = false;
    for character in decoded.chars() {
        match character {
            '<' => inside_tag = true,
            '>' => {
                inside_tag = false;
                plain.push(' ');
            }
            _ if !inside_tag => plain.push(character),
            _ => {}
        }
    }
    plain.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn parse_bing_rss(body: &str, limit: usize) -> Vec<ChatWebSearchItem> {
    body.split("<item>")
        .skip(1)
        .filter_map(|block| {
            let item = block.split("</item>").next()?;
            let title = decode_search_text(&xml_tag(item, "title")?);
            let url = decode_search_text(&xml_tag(item, "link")?);
            if title.is_empty() || !is_public_web_url(&url) {
                return None;
            }
            Some(ChatWebSearchItem {
                title,
                url,
                snippet: xml_tag(item, "description")
                    .map(|value| decode_search_text(&value))
                    .unwrap_or_default(),
                published_at: xml_tag(item, "pubDate")
                    .map(|value| decode_search_text(&value))
                    .filter(|value| !value.is_empty()),
                ..Default::default()
            })
        })
        .take(limit)
        .collect()
}

fn html_attribute(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    for quote in ['"', '\''] {
        let needle = format!("{name}={quote}");
        if let Some(start) = lower.find(&needle).map(|index| index + needle.len()) {
            let end = tag[start..].find(quote)? + start;
            return Some(tag[start..end].to_string());
        }
    }
    None
}

fn duckduckgo_result_url(value: &str) -> Option<String> {
    let decoded = value.replace("&amp;", "&");
    let absolute = if decoded.starts_with("//") {
        format!("https:{decoded}")
    } else {
        decoded
    };
    let url = Url::parse(&absolute).ok()?;
    if url
        .host_str()
        .is_some_and(|host| host == "duckduckgo.com" || host.ends_with(".duckduckgo.com"))
    {
        let target = url
            .query_pairs()
            .find_map(|(name, value)| (name == "uddg").then(|| value.into_owned()))?;
        return is_public_web_url(&target).then_some(target);
    }
    is_public_web_url(&absolute).then_some(absolute)
}

fn next_result_link_class(lower: &str, start: usize) -> Option<usize> {
    ["class='result-link'", "class=\"result-link\""]
        .iter()
        .filter_map(|needle| lower[start..].find(needle).map(|offset| start + offset))
        .min()
}

fn result_snippet(block: &str) -> String {
    let lower = block.to_ascii_lowercase();
    let Some(class_start) = ["class='result-snippet'", "class=\"result-snippet\""]
        .iter()
        .filter_map(|needle| lower.find(needle))
        .min()
    else {
        return String::new();
    };
    let Some(content_start) = lower[class_start..]
        .find('>')
        .map(|offset| class_start + offset + 1)
    else {
        return String::new();
    };
    let content_end = lower[content_start..]
        .find("</td>")
        .map(|offset| content_start + offset)
        .unwrap_or(block.len());
    decode_search_text(&block[content_start..content_end])
}

pub(super) fn parse_duckduckgo_lite(body: &str, limit: usize) -> Vec<ChatWebSearchItem> {
    let lower = body.to_ascii_lowercase();
    let mut cursor = 0;
    let mut results = Vec::new();
    while results.len() < limit {
        let Some(class_start) = next_result_link_class(&lower, cursor) else {
            break;
        };
        let Some(anchor_start) = lower[..class_start].rfind("<a") else {
            cursor = class_start + 1;
            continue;
        };
        let Some(open_end) = lower[class_start..]
            .find('>')
            .map(|offset| class_start + offset)
        else {
            break;
        };
        let Some(anchor_end) = lower[open_end + 1..]
            .find("</a>")
            .map(|offset| open_end + 1 + offset)
        else {
            break;
        };
        let next_start = next_result_link_class(&lower, anchor_end + 4).unwrap_or(body.len());
        cursor = next_start;

        let Some(href) = html_attribute(&body[anchor_start..=open_end], "href") else {
            continue;
        };
        let Some(url) = duckduckgo_result_url(&href) else {
            continue;
        };
        let title = decode_search_text(&body[open_end + 1..anchor_end]);
        if title.is_empty() {
            continue;
        }
        results.push(ChatWebSearchItem {
            title,
            url,
            snippet: result_snippet(&body[anchor_end + 4..next_start]),
            published_at: None,
            ..Default::default()
        });
    }
    results
}

pub(super) fn looks_like_news_query(query: &str) -> bool {
    let lower = query.to_ascii_lowercase();
    [
        "新闻", "消息", "头条", "快讯", "发布", "进展", "动态", "事件", "发生", "今日", "今天",
        "昨天", "最近", "最新", "实时", "news", "latest", "today", "breaking",
    ]
    .iter()
    .any(|keyword| lower.contains(keyword))
}

// The approved Bing endpoint can move a request to its regional counterpart.
// Policy::none remains active for all network requests, including the second hop.
pub(super) fn bing_region_redirect(original: &Url, location: &str) -> Option<Url> {
    let mut target = original.join(location).ok()?;
    if original.scheme() != "https"
        || original.host_str() != Some("www.bing.com")
        || original.port().is_some()
        || !original.username().is_empty()
        || original.password().is_some()
        || !matches!(original.path(), "/search" | "/news/search")
        || target.scheme() != "https"
        || target.host_str() != Some("cn.bing.com")
        || target.port().is_some()
        || !target.username().is_empty()
        || target.password().is_some()
        || target.fragment().is_some()
        || target.path() != original.path()
    {
        return None;
    }

    for key in ["q", "format"] {
        let mut expected = original.query_pairs().filter(|(name, _)| name == key);
        let (_, value) = expected.next()?;
        if key == "format" && value != "RSS" {
            return None;
        }
        let mut received = target.query_pairs().filter(|(name, _)| name == key);
        if received.next()?.1 != value || received.next().is_some() || expected.next().is_some() {
            return None;
        }
    }
    // Send the original search parameters only. Regional tracking parameters
    // received in Location do not become inputs to a new request.
    target.set_query(original.query());
    Some(target)
}

pub(super) fn bing_international_results(mut target: Url, query: &str) -> Option<Url> {
    // Keep the regional default for Chinese and other non-ASCII scripts.
    if target.path() == "/search"
        && query.chars().any(|c| c.is_ascii_alphabetic())
        && !query.chars().any(|c| c.is_alphabetic() && !c.is_ascii())
    {
        target.query_pairs_mut().append_pair("ensearch", "1");
        return Some(target);
    }
    None
}

pub(super) fn is_rss_document(body: &str) -> bool {
    use quick_xml::{events::Event, Reader};
    let mut reader = Reader::from_str(body);
    reader.config_mut().trim_text(true);
    loop {
        match reader.read_event() {
            Ok(Event::Decl(_) | Event::Comment(_)) => {}
            Ok(Event::Start(root)) => return root.name().as_ref() == b"rss",
            _ => return false,
        }
    }
}

pub(super) fn is_duckduckgo_challenge(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    lower.contains("anomaly-modal")
        || lower.contains("id=\"challenge-form\"")
        || lower.contains("id='challenge-form'")
}

async fn request_index(client: &Client, url: Url, accept: &str) -> Result<Response, String> {
    client
        .get(url)
        .header(header::ACCEPT, accept)
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|_| "网络错误".into())
}

async fn query_index(
    client: &Client,
    endpoint: &str,
    query: &str,
    rss: bool,
    focus: &Focus,
) -> Result<Vec<ChatWebSearchItem>, String> {
    let mut url = Url::parse(endpoint).map_err(|_| "索引地址无效")?;
    url.query_pairs_mut().append_pair("q", query);
    let accept = if rss {
        url.query_pairs_mut().append_pair("format", "RSS");
        "application/rss+xml, application/xml, text/xml"
    } else {
        "text/html"
    };
    let mut response = request_index(client, url.clone(), accept).await?;
    let mut regional = None;
    if rss
        && matches!(
            response.status(),
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::SEE_OTHER
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::PERMANENT_REDIRECT
        )
    {
        let locations = response.headers().get_all(header::LOCATION);
        let mut locations = locations.iter();
        let location = locations.next().and_then(|value| value.to_str().ok());
        let target = location
            .filter(|_| locations.next().is_none())
            .and_then(|location| bing_region_redirect(&url, location))
            .ok_or_else(|| format!("未获准的索引跳转（HTTP {}）", response.status().as_u16()))?;
        response = request_index(client, target.clone(), accept).await?;
        regional = Some(target);
    }
    let items = parse_index_response(response, rss).await?;
    if items.iter().any(|item| focus.candidate_url(item).is_some()) {
        return Ok(items);
    }
    if let Some(alternate) = regional.and_then(|target| bing_international_results(target, query)) {
        // No topical result from the regional RSS. Try its international index
        // once within the original deadline, without following another redirect.
        let lookup = async {
            let response = request_index(client, alternate, accept).await?;
            parse_index_response(response, true).await
        };
        if let Ok(Ok(alternate_items)) = tokio::time::timeout(Duration::from_secs(4), lookup).await
        {
            if !alternate_items.is_empty() {
                return Ok(alternate_items);
            }
        }
    }
    if items.is_empty() {
        Err("无可用命中".into())
    } else {
        Ok(items)
    }
}

async fn parse_index_response(
    mut response: Response,
    rss: bool,
) -> Result<Vec<ChatWebSearchItem>, String> {
    use super::{read_prefix, CANDIDATES_PER_INDEX};
    let status = response.status();
    if !rss && status == StatusCode::ACCEPTED {
        let challenge = read_prefix(&mut response, 32 * 1024)
            .await
            .ok()
            .is_some_and(|(bytes, _)| is_duckduckgo_challenge(&String::from_utf8_lossy(&bytes)));
        return Err(if challenge {
            "需要人机验证（HTTP 202）"
        } else {
            "索引暂未返回结果（HTTP 202）"
        }
        .into());
    }
    if status != StatusCode::OK {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    let (bytes, _) = read_prefix(&mut response, 512 * 1024)
        .await
        .map_err(|_| "读取索引失败")?;
    let body = String::from_utf8(bytes).map_err(|_| "索引编码不可读")?;
    let items = if rss {
        if !is_rss_document(&body) {
            return Err("索引未返回 RSS".into());
        }
        parse_bing_rss(&body, CANDIDATES_PER_INDEX)
    } else {
        parse_duckduckgo_lite(&body, CANDIDATES_PER_INDEX)
    };
    if !rss && items.is_empty() {
        return Err(if !rss && is_duckduckgo_challenge(&body) {
            "需要人机验证"
        } else {
            "无可用命中"
        }
        .into());
    }
    Ok(items)
}

/// Each index has one bounded request chain. A verified Bing regional redirect is
/// supported without adding alternate identities, routes, or paid APIs.
pub(super) async fn discover(
    client: &Client,
    query: &str,
    focus: &Focus,
) -> Result<(String, Vec<ChatWebSearchItem>), String> {
    use chrono::Datelike;
    let concise = focus.concise_index_query(chrono::Local::now().year() as u16);
    let mut indexes = vec![
        ("DuckDuckGo Lite", "https://lite.duckduckgo.com/lite/"),
        ("Bing Web RSS", "https://www.bing.com/search"),
    ];
    if looks_like_news_query(query) {
        indexes.push(("Bing News RSS", "https://www.bing.com/news/search"));
    }
    let batches = futures_util::future::join_all(indexes.into_iter().map(|(name, endpoint)| {
        let concise = concise.as_deref();
        async move {
            let response = tokio::time::timeout(INDEX_TIMEOUT, async {
                let rss = name.starts_with("Bing");
                let first = concise.unwrap_or(query);
                let primary = query_index(client, endpoint, first, rss, focus).await;
                // A valid RSS feed that ignored our scope can be queried with the
                // original wording. Other provider errors remain terminal.
                if name == "Bing Web RSS"
                    && first != query
                    && primary.as_ref().is_ok_and(|items| {
                        !items.iter().any(|item| focus.candidate_url(item).is_some())
                    })
                {
                    if let Ok(Ok(items)) = tokio::time::timeout(
                        Duration::from_secs(4),
                        query_index(client, endpoint, query, rss, focus),
                    )
                    .await
                    {
                        return Ok(items);
                    }
                }
                primary
            })
            .await
            .unwrap_or_else(|_| Err("等待索引超时".into()));
            (name, response)
        }
    }))
    .await;
    let mut successes = Vec::new();
    let mut failures = Vec::new();
    let mut hits = Vec::new();
    for (provider, batch) in batches {
        match batch {
            Ok(batch) => {
                successes.push(provider);
                hits.extend(
                    batch
                        .into_iter()
                        .filter(|h| h.url.len() <= 1800)
                        .map(|mut hit| {
                            hit.title = hit.title.chars().take(240).collect();
                            hit.snippet = hit.snippet.chars().take(500).collect();
                            hit.published_at =
                                hit.published_at.map(|s| s.chars().take(80).collect());
                            hit
                        }),
                );
            }
            Err(e) => failures.push(format!("{provider}: {e}")),
        }
    }
    if hits.is_empty() {
        Err(format!(
            "公开搜索索引未返回可用来源（{}）；没有读取到正文",
            failures.join("；")
        ))
    } else {
        Ok((successes.join(" + "), hits))
    }
}
