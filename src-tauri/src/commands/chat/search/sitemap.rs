//! Sitemap discovery for an explicit `site:` target. Locations are search leads only.

use super::{rank, ChatWebSearchItem, Focus, Url};
use crate::public_page_source::{
    identity_content_type, page_url, public_scoped_response, read_prefix,
};
use quick_xml::{escape::unescape, events::Event, name::ResolveResult, NsReader};
use std::{collections::HashSet, future::Future, time::Duration};
use tokio::time::{timeout_at, Instant};

const ROBOTS: &str = "/robots.txt";
const CANONICAL_MAP: &str = "/sitemap.xml";
const XML_ACCEPT: &str = "application/xml, text/xml";
const SITEMAP_NAMESPACE: &[u8] = b"http://www.sitemaps.org/schemas/sitemap/0.9";
const TOTAL_TIME: Duration = Duration::from_secs(8);
const READ_TIME: Duration = Duration::from_secs(3);
const MAX_ROBOTS_BYTES: usize = 64 * 1024;
const MAX_XML_BYTES: usize = 4 * 1024 * 1024;
const MAX_ROOT_MAPS: usize = 24;
const MAX_XML_READS: usize = 3;
const MAX_CHILD_READS: usize = 2;
const MAX_XML_DEPTH: usize = 24;
const MAX_LOCATIONS: usize = 50_000;
const MAX_LOCATION_BYTES: usize = 1_800;
const MAX_RESULTS: usize = 8;

struct Scope {
    origin: Url,
    host: String,
    www: String,
}

impl Scope {
    fn from_host(host: &str) -> Option<Self> {
        let origin = page_url(&format!("https://{host}/"), None).ok()?;
        // Only accept a hostname supplied by `site:`, with no URL components or IP literals.
        if origin.domain()? != host || origin.path() != "/" || origin.query().is_some() {
            return None;
        }
        let host = host.strip_prefix("www.").unwrap_or(host).to_owned();
        let www = format!("www.{host}");
        Some(Self { origin, host, www })
    }

    fn permits(&self, url: &Url) -> bool {
        matches!(url.scheme(), "http" | "https")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && url.domain().is_some_and(|domain| {
                let domain = domain.trim_end_matches('.');
                domain == self.host || domain == self.www
            })
    }

    fn location(&self, value: &str) -> Option<Url> {
        if value.len() > MAX_LOCATION_BYTES {
            return None;
        }
        let url = page_url(value, None).ok()?;
        (self.permits(&url) && url.as_str().len() <= MAX_LOCATION_BYTES).then_some(url)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MapKind {
    Index,
    Urls,
}

impl MapKind {
    fn entry(self) -> &'static [u8] {
        match self {
            Self::Index => b"sitemap",
            Self::Urls => b"url",
        }
    }
}

struct Sitemap {
    kind: MapKind,
    locations: Vec<String>,
}

fn add_text(location: &mut Option<String>, value: &str) {
    if let Some(text) = location {
        if text.len() + value.len() <= MAX_LOCATION_BYTES {
            text.push_str(value);
        } else {
            *location = None;
        }
    }
}

fn parse_sitemap(bytes: &[u8]) -> Option<Sitemap> {
    if bytes.len() > MAX_XML_BYTES {
        return None;
    }
    let mut reader = NsReader::from_str(std::str::from_utf8(bytes).ok()?);
    reader.config_mut().expand_empty_elements = true;
    reader.config_mut().check_comments = true;
    let (mut depth, mut namespaced, mut in_entry) = (0, false, false);
    let (mut map, mut location) = (None::<Sitemap>, None);
    let mut saw_declaration = false;
    loop {
        let (namespace, event) = reader.read_resolved_event().ok()?;
        let standard = match namespace {
            ResolveResult::Unbound => Some(false),
            ResolveResult::Bound(ns) if ns.as_ref() == SITEMAP_NAMESPACE => Some(true),
            ResolveResult::Unknown(_) => return None,
            _ => None,
        };
        match event {
            Event::Start(tag) => {
                // Validate attributes even on elements whose content we ignore.
                for attr in tag.attributes() {
                    attr.ok()?.unescape_value().ok()?;
                }
                depth += 1;
                match depth {
                    1 if map.is_none() => {
                        namespaced = standard?;
                        let kind = match tag.local_name().as_ref() {
                            b"sitemapindex" => MapKind::Index,
                            b"urlset" => MapKind::Urls,
                            _ => return None,
                        };
                        map = Some(Sitemap {
                            kind,
                            locations: Vec::new(),
                        });
                    }
                    1 => return None,
                    2 => {
                        in_entry = standard == Some(namespaced)
                            && tag.local_name().as_ref() == map.as_ref()?.kind.entry();
                    }
                    3 if in_entry
                        && standard == Some(namespaced)
                        && tag.local_name().as_ref() == b"loc" =>
                    {
                        location = Some(String::new());
                    }
                    4 => location = None, // A location must contain URL text only.
                    n if n > MAX_XML_DEPTH => return None,
                    _ => {}
                }
            }
            Event::End(_) => {
                if depth == 3 {
                    if let Some(value) = location.take() {
                        let value = value.trim();
                        let locations = &mut map.as_mut()?.locations;
                        if !value.is_empty() && locations.len() < MAX_LOCATIONS {
                            locations.push(value.to_owned());
                        }
                    }
                }
                depth = depth.checked_sub(1)?;
            }
            Event::Text(text) => {
                let value = text.xml_content().ok()?;
                if depth == 0 && !value.trim().is_empty() {
                    return None;
                }
                add_text(&mut location, &value);
            }
            Event::CData(text) if depth > 0 => add_text(&mut location, &text.xml_content().ok()?),
            Event::GeneralRef(reference) if depth > 0 => {
                let name = reference.decode().ok()?;
                let entity = format!("&{name};");
                add_text(&mut location, &unescape(&entity).ok()?);
            }
            Event::Decl(decl) if map.is_none() && !saw_declaration => {
                let version = decl.version().ok()?;
                if version.as_ref() != b"1.0"
                    || decl.encoding().is_some_and(|encoding| {
                        !encoding.is_ok_and(|e| e.eq_ignore_ascii_case(b"utf-8"))
                    })
                {
                    return None;
                }
                saw_declaration = true;
            }
            Event::Comment(_) => {}
            // Many publishers associate a stylesheet with their sitemap. The
            // raw XML reader ignores the declaration and never loads the URL.
            Event::PI(pi) if map.is_none() && pi.target() == b"xml-stylesheet" => {}
            Event::Eof if depth == 0 => return map,
            // Reject other processing instructions, DTDs, custom entities, and incomplete XML.
            _ => return None,
        }
    }
}

fn robots_locations(body: &[u8], scope: &Scope) -> Vec<Url> {
    // Invalid UTF-8 on one robots line must not prevent valid directives elsewhere.
    let mut seen = HashSet::new();
    body.split(|b| *b == b'\n')
        .filter_map(|line| {
            let line = std::str::from_utf8(line)
                .ok()?
                .trim_start_matches('\u{feff}');
            let line = line.split('#').next()?.trim();
            let (directive, value) = line.split_once(':')?;
            if !directive.trim().eq_ignore_ascii_case("sitemap") {
                return None;
            }
            scope.location(value.trim())
        })
        .filter(|url| seen.insert(rank::key(url)))
        .take(MAX_ROOT_MAPS)
        .collect()
}

fn decoded_path(url: &Url) -> String {
    let mut bytes = Vec::with_capacity(url.path().len());
    let mut remaining = url.path().as_bytes();
    while let [first, rest @ ..] = remaining {
        if *first == b'%' {
            if let [a, b, tail @ ..] = rest {
                if let (Some(high), Some(low)) =
                    ((*a as char).to_digit(16), (*b as char).to_digit(16))
                {
                    bytes.push((high * 16 + low) as u8);
                    remaining = tail;
                    continue;
                }
            }
        }
        bytes.push(*first);
        remaining = rest;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn map_order(urls: &mut [Url], focus: &Focus) {
    urls.sort_by_cached_key(|url| {
        let path = decoded_path(url).to_lowercase();
        (
            std::cmp::Reverse(focus.matches(&path)),
            std::cmp::Reverse(focus.date_hits(&path)),
            path != CANONICAL_MAP,
        )
    });
}

fn candidates(locations: Vec<Url>, focus: &Focus) -> Vec<ChatWebSearchItem> {
    let mut seen = HashSet::new();
    let mut ranked: Vec<_> = locations
        .into_iter()
        .filter_map(|url| {
            let path = decoded_path(&url);
            let lower = path.to_lowercase();
            let hits = focus.matches(&lower);
            if hits == 0 || !focus.has_topic_overlap(&lower) || !seen.insert(rank::key(&url)) {
                return None;
            }
            Some((hits, focus.date_hits(&lower), url, path))
        })
        .collect();
    ranked.sort_by_key(|(hits, dates, _, _)| std::cmp::Reverse((*hits, *dates)));
    ranked
        .into_iter()
        .take(MAX_RESULTS)
        .map(|(_, _, url, path)| ChatWebSearchItem {
            title: path
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .chars()
                .filter(|c| !c.is_control())
                .take(160)
                .collect(),
            url: url.into(),
            read_note: Some("sitemap_location".into()),
            ..Default::default()
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Resource {
    Robots,
    Sitemap,
}

impl Resource {
    fn accepts(self, mime: &str) -> bool {
        let mime = mime
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match self {
            Self::Robots => mime == "text/plain",
            Self::Sitemap => {
                matches!(mime.as_str(), "application/xml" | "text/xml")
                    || (mime.starts_with("application/") && mime.ends_with("+xml"))
            }
        }
    }
}

async fn fetch(url: Url, resource: Resource, scope: &Scope) -> Option<Vec<u8>> {
    let (accept, limit) = match resource {
        Resource::Robots => ("text/plain", MAX_ROBOTS_BYTES),
        Resource::Sitemap => (XML_ACCEPT, MAX_XML_BYTES),
    };
    let (_, mut response) = public_scoped_response(url.as_str(), accept, |url| scope.permits(url))
        .await
        .ok()?;
    if response.status() != reqwest::StatusCode::OK
        || !resource.accepts(identity_content_type(response.headers()).ok()?)
    {
        return None;
    }
    let (bytes, truncated) = read_prefix(&mut response, limit).await.ok()?;
    (!truncated).then_some(bytes)
}

async fn discover_with<F, Fut>(focus: &Focus, scope: &Scope, mut fetch: F) -> Vec<ChatWebSearchItem>
where
    F: FnMut(Url, Resource) -> Fut,
    Fut: Future<Output = Option<Vec<u8>>>,
{
    let deadline = Instant::now() + TOTAL_TIME;
    let read_deadline = || deadline.min(Instant::now() + READ_TIME);
    // Root paths are constants and the validated origin is a base URL.
    let robots = scope.origin.join(ROBOTS).expect("absolute robots path");
    let canonical = scope
        .origin
        .join(CANONICAL_MAP)
        .expect("absolute sitemap path");
    let mut roots = timeout_at(read_deadline(), fetch(robots, Resource::Robots))
        .await
        .ok()
        .flatten()
        .map(|body| robots_locations(&body, scope))
        .unwrap_or_default();
    map_order(&mut roots, focus);
    roots.push(canonical);

    let mut seen_maps = HashSet::new();
    let (mut xml_reads, mut child_reads) = (0, 0);
    let mut best = Vec::new();
    for root in roots {
        if xml_reads >= MAX_XML_READS || Instant::now() >= deadline {
            break;
        }
        if !seen_maps.insert(rank::key(&root)) {
            continue;
        }
        xml_reads += 1;
        let Some(map) = timeout_at(read_deadline(), fetch(root, Resource::Sitemap))
            .await
            .ok()
            .flatten()
            .and_then(|body| parse_sitemap(&body))
        else {
            continue;
        };
        let mut locations: Vec<_> = map
            .locations
            .into_iter()
            .filter_map(|location| scope.location(&location))
            .collect();
        if map.kind == MapKind::Index {
            map_order(&mut locations, focus);
            let mut pages = Vec::new();
            for child in locations {
                if child_reads >= MAX_CHILD_READS
                    || xml_reads >= MAX_XML_READS
                    || Instant::now() >= deadline
                {
                    break;
                }
                if !seen_maps.insert(rank::key(&child)) {
                    continue;
                }
                xml_reads += 1;
                child_reads += 1;
                if let Some(map) = timeout_at(read_deadline(), fetch(child, Resource::Sitemap))
                    .await
                    .ok()
                    .flatten()
                    .and_then(|body| parse_sitemap(&body))
                {
                    if map.kind == MapKind::Urls {
                        pages.extend(
                            map.locations
                                .into_iter()
                                .filter_map(|location| scope.location(&location)),
                        );
                    }
                }
            }
            locations = pages;
        }
        best = candidates(locations, focus);
        if !best.is_empty() {
            break;
        }
    }
    best
}

pub(super) async fn discover(focus: &Focus) -> Vec<ChatWebSearchItem> {
    let Some(scope) = focus
        .site_hosts()
        .iter()
        .find_map(|host| Scope::from_host(host))
    else {
        return Vec::new();
    };
    discover_with(focus, &scope, |url, resource| fetch(url, resource, &scope)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::chat::search::ReadStatus;
    use std::future::ready;

    const HOST: &str = "research.example.org";

    fn scope() -> Scope {
        Scope::from_host(HOST).unwrap()
    }

    fn fixture(kind: &str, child: &str, urls: &[&str]) -> Vec<u8> {
        let entries: String = urls
            .iter()
            .map(|url| format!("<{child}><loc>{url}</loc></{child}>"))
            .collect();
        format!("<{kind}>{entries}</{kind}>").into_bytes()
    }

    fn simulate(
        query: &str,
        responses: &[(&str, Resource, Vec<u8>)],
    ) -> (Vec<ChatWebSearchItem>, Vec<(String, Resource)>) {
        let mut requests = Vec::new();
        let focus = Focus::new(query).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let results = runtime.block_on(discover_with(&focus, &scope(), |url, resource| {
            assert!(scope().permits(&url));
            requests.push((url.path().into(), resource));
            ready(responses.iter().find_map(|(path, kind, bytes)| {
                (*path == url.path() && *kind == resource).then(|| bytes.clone())
            }))
        }));
        (results, requests)
    }

    #[test]
    fn scope_allows_only_the_host_and_its_www_alias() {
        let scope = Scope::from_host("www.example.org").unwrap();
        for target in [
            "https://www.example.org/sitemap.xml",
            "https://example.org/sitemap.xml",
        ] {
            assert!(scope.location(target).is_some(), "{target}");
        }
        for target in [
            "https://example.org.evil.com/sitemap.xml",
            "https://assets.example.org/sitemap.xml",
            "https://elsewhere.com/sitemap.xml",
            "https://example.org@elsewhere.com/sitemap.xml",
            "https://example.org:444/sitemap.xml",
            "/local.xml",
            "http://127.0.0.1/sitemap.xml",
        ] {
            assert!(scope.location(target).is_none(), "{target}");
        }
        for rejected in [
            "localhost",
            "8.8.8.8",
            "example.org?x=1",
            "example.org#x",
            "example.org:443",
            "example.org@elsewhere.com",
            "*.example.org",
        ] {
            assert!(Scope::from_host(rejected).is_none(), "{rejected}");
        }
        assert!(scope.permits(&Url::parse("https://example.org./sitemap.xml").unwrap()));
    }

    #[test]
    fn reads_only_absolute_scoped_robots_directives() {
        let robots = b"\xef\xbb\xbf# robots\r\nSITEMAP : https://research.example.org/a.xml # comment\r\nsitemap: https://research.example.org/a.xml\r\nSitemap: /relative.xml\nsitemap: https://other.example.org/map.xml\nDisallow: /private\n\xff\nSitemap: https://www.research.example.org/b.xml\n";
        let urls = robots_locations(robots, &scope());
        assert_eq!(
            urls.iter().map(Url::path).collect::<Vec<_>>(),
            ["/a.xml", "/b.xml"]
        );
    }

    #[test]
    fn extracts_namespaced_direct_locations_and_ignores_extension_elements() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
            <sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="urn:image">
              <sm:url>
                <image:image><image:loc>https://research.example.org/image.jpg</image:loc></image:image>
                <image:loc>https://research.example.org/extension</image:loc>
                <sm:loc>https://research.example.org/report?a=1&amp;b=2</sm:loc>
                <sm:lastmod>2025-09-09</sm:lastmod>
              </sm:url>
              <sm:url><sm:loc><![CDATA[https://research.example.org/a?b=1&c=2]]></sm:loc></sm:url>
              <sm:url><sm:loc>https://research.example.org/<sm:other/>discard</sm:loc></sm:url>
              <sm:url><sm:loc>https://research.example.org/te&#115;t</sm:loc></sm:url>
            </sm:urlset>"#;
        let map = parse_sitemap(xml).unwrap();
        assert_eq!(map.kind, MapKind::Urls);
        assert_eq!(
            map.locations,
            [
                "https://research.example.org/report?a=1&b=2",
                "https://research.example.org/a?b=1&c=2",
                "https://research.example.org/test",
            ]
        );
    }

    #[test]
    fn rejects_oversized_malformed_or_non_sitemap_xml() {
        for xml in [
            "<html><url><loc>https://research.example.org/x</loc></url></html>",
            "<!DOCTYPE urlset [<!ENTITY external SYSTEM 'https://other.org/data'>]><urlset/>",
            "<urlset><url><loc>&external;</loc></url></urlset>",
            "<urlset><url></urlset>",
            "<urlset/><urlset/>",
            "<urlset xmlns='urn:other'/>",
            "<urlset malformed=attribute/>",
        ] {
            assert!(parse_sitemap(xml.as_bytes()).is_none(), "{xml}");
        }
        assert!(parse_sitemap(&vec![b' '; MAX_XML_BYTES + 1]).is_none());
        assert!(parse_sitemap(
            format!("<urlset>{}</urlset>", "<x>".repeat(MAX_XML_DEPTH)).as_bytes()
        )
        .is_none());
        assert!(parse_sitemap(b"<urlset/>").unwrap().locations.is_empty());
        assert!(!Resource::Sitemap.accepts("text/html; charset=utf-8"));
        assert!(!Resource::Sitemap.accepts("application/gzip"));
        assert!(Resource::Sitemap.accepts("TEXT/XML; charset=utf-8"));
    }

    #[test]
    fn ignores_sitemap_stylesheets_without_using_them() {
        let xml = br#"<?xml version="1.0"?><?xml-stylesheet href="https://other.org/style.xsl"?>
            <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
                <url><loc>https://research.example.org/study</loc></url>
            </urlset>"#;
        assert_eq!(
            parse_sitemap(xml).unwrap().locations,
            ["https://research.example.org/study"]
        );
    }

    #[test]
    fn canonical_fallback_returns_topical_leads_without_claiming_dates_or_evidence() {
        let (items, requests) = simulate(
            "site:research.example.org market outlook forecast 2027",
            &[(
                CANONICAL_MAP,
                Resource::Sitemap,
                fixture(
                    "urlset",
                    "url",
                    &[
                        "https://research.example.org/market-outlook/2025",
                        "https://research.example.org/market-outlook/2027?utm_source=index",
                        "https://research.example.org/market-outlook/2027",
                        "https://outside.org/market-outlook/2027",
                        "https://research.example.org/other?term=market-outlook-2027",
                        "https://research.example.org/broad-market",
                    ],
                ),
            )],
        );
        assert_eq!(
            requests,
            [
                (ROBOTS.into(), Resource::Robots),
                (CANONICAL_MAP.into(), Resource::Sitemap)
            ]
        );
        assert_eq!(items.len(), 2);
        assert!(items[0].url.contains("/2027"));
        assert!(items[1].url.contains("/2025"));
        for item in items {
            assert_eq!(item.read_status, ReadStatus::DiscoveryOnly);
            assert_eq!(item.read_note.as_deref(), Some("sitemap_location"));
            assert!(
                item.published_at.is_none() && item.content.is_none() && item.snippet.is_empty()
            );
        }
    }

    #[test]
    fn prioritizes_matching_and_conventional_children_within_the_read_budget() {
        let robots = b"Sitemap: https://research.example.org/index.xml\nSitemap: https://research.example.org/more.xml";
        let (items, requests) = simulate(
            "site:research.example.org 电池 结构 2027",
            &[
                (ROBOTS, Resource::Robots, robots.to_vec()),
                (
                    "/index.xml",
                    Resource::Sitemap,
                    fixture(
                        "sitemapindex",
                        "sitemap",
                        &[
                            "https://research.example.org/unrelated.xml",
                            "https://research.example.org/sitemap.xml",
                            "https://research.example.org/电池-结构.xml",
                            "https://other.example.org/电池-结构-2027.xml",
                        ],
                    ),
                ),
                (
                    "/%E7%94%B5%E6%B1%A0-%E7%BB%93%E6%9E%84.xml",
                    Resource::Sitemap,
                    fixture(
                        "sitemapindex",
                        "sitemap",
                        &["https://research.example.org/nested.xml"],
                    ),
                ),
                (
                    CANONICAL_MAP,
                    Resource::Sitemap,
                    fixture(
                        "urlset",
                        "url",
                        &[
                            "https://research.example.org/文档/电池-结构",
                            "https://research.example.org/电池-结构-2027",
                        ],
                    ),
                ),
            ],
        );
        assert_eq!(
            requests,
            [
                (ROBOTS.into(), Resource::Robots),
                ("/index.xml".into(), Resource::Sitemap),
                (
                    "/%E7%94%B5%E6%B1%A0-%E7%BB%93%E6%9E%84.xml".into(),
                    Resource::Sitemap
                ),
                (CANONICAL_MAP.into(), Resource::Sitemap),
            ]
        );
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "电池-结构-2027");
    }

    #[test]
    fn continues_past_an_unusable_map_and_caps_output() {
        let robots = b"Sitemap: https://research.example.org/market.xml\nSitemap: https://research.example.org/second.xml\nSitemap: https://research.example.org/third.xml";
        let urls: Vec<_> = (0..20)
            .map(|n| format!("https://research.example.org/market-outlook/{n}"))
            .collect();
        let refs: Vec<_> = urls.iter().map(String::as_str).collect();
        let (items, requests) = simulate(
            "site:research.example.org market outlook",
            &[
                (ROBOTS, Resource::Robots, robots.to_vec()),
                (
                    "/market.xml",
                    Resource::Sitemap,
                    b"<html>challenge</html>".to_vec(),
                ),
                (
                    "/second.xml",
                    Resource::Sitemap,
                    fixture("urlset", "url", &refs),
                ),
            ],
        );
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[2].0, "/second.xml");
        assert_eq!(items.len(), MAX_RESULTS);
    }

    #[test]
    fn unscoped_request_returns_without_network() {
        let focus = Focus::new("market outlook").unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        assert!(runtime.block_on(discover(&focus)).is_empty());
    }
}
