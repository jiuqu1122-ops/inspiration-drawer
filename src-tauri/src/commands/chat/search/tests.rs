use super::*;
use discovery::{looks_like_news_query, parse_bing_rss, parse_duckduckgo_lite};
#[test]
fn parses_bing_rss_search_items() {
    let xml = r#"<rss><channel><item><title>Example &amp; title</title><link>https://example.com/a</link><description>A &lt;b&gt;useful&lt;/b&gt; result.</description><pubDate>Tue, 01 Sep 2026 00:00:00 GMT</pubDate></item></channel></rss>"#;
    let results = parse_bing_rss(xml, 6);
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].title, "Example & title");
    assert_eq!(results[0].snippet, "A useful result.");
    assert_eq!(results[0].url, "https://example.com/a");
    assert!(results[0].content.is_none());
}

#[test]
fn parses_duckduckgo_lite_results_and_resolves_target_url() {
    let html = r#"<table><tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fnews%3Fa%3D1&amp;rut=abc" class='result-link'>A股 &amp; 市场收评</a></td></tr><tr><td class='result-snippet'>指数&lt;b&gt;上涨&lt;/b&gt; 0.86%</td></tr></table>"#;
    let results = parse_duckduckgo_lite(html, 6);
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].title, "A股 & 市场收评");
    assert_eq!(results[0].url, "https://example.com/news?a=1");
    assert_eq!(results[0].snippet, "指数 上涨 0.86%");
}

#[test]
fn identifies_news_queries_and_blocks_local_urls() {
    assert!(looks_like_news_query("今天的 AI 新闻"));
    assert!(looks_like_news_query("latest OpenAI updates"));
    assert!(!looks_like_news_query("Rust Vec 文档"));
    assert!(is_public_web_url("https://example.com/news"));
    assert!(!is_public_web_url("http://127.0.0.1:8080/private"));
    assert!(!is_public_web_url("file:///C:/secret.txt"));
}

#[test]
fn follows_only_the_bing_regional_index_for_the_original_search() {
    let original =
        Url::parse("https://www.bing.com/search?q=industrial+design&format=RSS").unwrap();
    let target = discovery::bing_region_redirect(
        &original,
        "https://cn.bing.com/search?format=RSS&q=industrial%20design&form=tracking",
    )
    .unwrap();
    assert_eq!(
        target.as_str(),
        "https://cn.bing.com/search?q=industrial+design&format=RSS"
    );
    for denied in [
        "https://bing.com/search?q=industrial+design&format=RSS",
        "https://cn.bing.com.example.net/search?q=industrial+design&format=RSS",
        "https://127.0.0.1/search?q=industrial+design&format=RSS",
        "http://cn.bing.com/search?q=industrial+design&format=RSS",
        "https://friend@cn.bing.com/search?q=industrial+design&format=RSS",
        "https://cn.bing.com:444/search?q=industrial+design&format=RSS",
        "https://cn.bing.com/news/search?q=industrial+design&format=RSS",
        "https://cn.bing.com/",
        "https://cn.bing.com/search?q=changed&format=RSS",
        "https://cn.bing.com/search?q=industrial+design&q=changed&format=RSS",
        "https://cn.bing.com/search?q=industrial+design&format=RSS&format=html",
        "https://cn.bing.com/search?q=industrial+design",
        "https://cn.bing.com/search?q=industrial+design&format=RSS#section",
    ] {
        assert!(
            discovery::bing_region_redirect(&original, denied).is_none(),
            "{denied}"
        );
    }
    assert!(discovery::bing_region_redirect(&target, target.as_str()).is_none());
    let news =
        Url::parse("https://www.bing.com/news/search?q=%E6%96%B0%E9%97%BB&format=RSS").unwrap();
    assert!(discovery::bing_region_redirect(
        &news,
        "//cn.bing.com/news/search?q=%E6%96%B0%E9%97%BB&format=RSS"
    )
    .is_some());
}

#[test]
fn regional_bing_preserves_query_and_chooses_index_by_script() {
    let english = Url::parse("https://cn.bing.com/search?q=audio+design&format=RSS").unwrap();
    let english = discovery::bing_international_results(english, "audio design").unwrap();
    assert_eq!(
        english.query(),
        Some("q=audio+design&format=RSS&ensearch=1")
    );
    let mixed = Url::parse("https://cn.bing.com/search?q=Bluetooth&format=RSS").unwrap();
    assert!(discovery::bing_international_results(mixed, "Bluetooth 蓝牙耳机").is_none());
    let news = Url::parse("https://cn.bing.com/news/search?q=audio&format=RSS").unwrap();
    assert!(discovery::bing_international_results(news, "audio").is_none());
}

#[test]
fn distinguishes_bing_rss_from_html_and_duckduckgo_verification() {
    assert!(discovery::is_rss_document(
        "<?xml version=\"1.0\"?>\n<!-- header --><rss version=\"2.0\"><channel/></rss>"
    ));
    assert!(!discovery::is_rss_document(
        "<html><body><item>not RSS</item></body></html>"
    ));
    assert!(!discovery::is_rss_document(
        "<!DOCTYPE rss><rss><channel/></rss>"
    ));
    assert!(discovery::is_duckduckgo_challenge(
        "<form id=\"challenge-form\"></form>"
    ));
    assert!(!discovery::is_duckduckgo_challenge(
        "<p>Search result about CAPTCHA challenges.</p>"
    ));
}

#[test]
fn discards_unrelated_and_date_only_candidates_before_reading() {
    let focus = Focus::new("robotic mobility battery design 2027").unwrap();
    let candidate = |title: &str, suffix: &str| ChatWebSearchItem {
        title: title.into(),
        url: format!("https://example.com/{suffix}"),
        ..Default::default()
    };
    let ranked = rank::candidates(
        vec![
            candidate("2027 sports calendar", "sports"),
            candidate("A mobility subsidy", "local"),
            candidate("Robotic mobility battery design", "battery"),
        ],
        &focus,
    );
    assert_eq!(ranked.len(), 1);
    assert_eq!(ranked[0].url, "https://example.com/battery");
    assert!(!focus.has_topic_overlap("unrelated excerpt published in 2027"));
    let scoped = Focus::new("site:docs.python.org Python pathlib documentation").unwrap();
    assert!(!scoped.has_topic_overlap("python documentation docs.python.org"));
    assert!(scoped.has_topic_overlap("pathlib module docs.python.org"));
}

#[test]
fn repairs_old_site_prefixes_and_rejects_stationary_dictionary_hits() {
    for prefix in [
        "site.docs.publisher.org",
        "site：docs.publisher.org",
        "SITE.DOCS.PUBLISHER.ORG",
    ] {
        let (query, focus) =
            rank::search_request(&format!("{prefix} battery outlook 2030"), None).unwrap();
        assert_eq!(query, "site:docs.publisher.org battery outlook 2030");
        assert_eq!(focus.site_hosts(), ["docs.publisher.org"]);
        let scoped = ChatWebSearchItem {
            title: "Battery outlook 2030".into(),
            url: "https://docs.publisher.org/research/battery-outlook".into(),
            ..Default::default()
        };
        let distractor = ChatWebSearchItem {
            title: "site · battery outlook translation 2030".into(),
            url: "https://dictionary.example.net/definition/site".into(),
            ..Default::default()
        };
        assert!(focus.candidate_url(&scoped).is_some());
        assert!(focus.candidate_url(&distractor).is_none());
    }
    let (unchanged, focus) = rank::search_request("what is a construction site", None).unwrap();
    assert_eq!(unchanged, "what is a construction site");
    assert!(focus.site_hosts().is_empty());
}

#[test]
fn structured_source_domain_applies_scope_without_conflicting_or_private_hosts() {
    let (query, focus) =
        rank::search_request("water quality report", Some("SCIENCE.PUBLISHER.ORG.")).unwrap();
    assert_eq!(query, "site:science.publisher.org water quality report");
    assert_eq!(focus.site_hosts(), ["science.publisher.org"]);
    assert!(focus.permits(&Url::parse("https://data.science.publisher.org/a").unwrap()));
    assert!(!focus.permits(&Url::parse("https://science.publisher.org.other.net/a").unwrap()));
    let (query, _) = rank::search_request(
        "site:science.publisher.org report",
        Some("science.publisher.org"),
    )
    .unwrap();
    assert_eq!(query, "site:science.publisher.org report");
    for domain in [
        "127.0.0.1",
        "https://publisher.org",
        "team.internal",
        "publisher.org/admin",
        "user@publisher.org",
    ] {
        assert!(
            rank::search_request("report", Some(domain)).is_err(),
            "{domain}"
        );
    }
    assert!(rank::search_request("site.127.0.0.1 report", None).is_err());
    assert!(rank::search_request("site: report", None).is_err());
    assert!(rank::search_request("site:other.org report", Some("publisher.org")).is_err());
    assert!(rank::search_request("https://other.org/report", Some("publisher.org")).is_err());
}

#[test]
fn concise_query_keeps_scope_while_ranking_keeps_the_requested_years() {
    let original = "2026 2027 2030 2031 battery supply chain regional growth forecast outlook";
    let (query, focus) = rank::search_request(original, Some("reports.publisher.org")).unwrap();
    assert!(query.ends_with(original));
    assert_eq!(
        focus.concise_index_query(2026).as_deref(),
        Some(
            "site:reports.publisher.org 2027 battery supply chain regional growth forecast outlook"
        )
    );
    assert_eq!(focus.date_hits("2027 and 2031"), 2);
    assert!(rank::search_request(original, None)
        .unwrap()
        .1
        .concise_index_query(2026)
        .is_none());
}

#[test]
fn concise_query_only_replaces_bare_years_in_original_wording() {
    for (original, expected) in [
        (
            "SITE:reports.publisher.org 高效电池回收与区域供应链报告 2024 2027 2030",
            "SITE:reports.publisher.org 高效电池回收与区域供应链报告 2027",
        ),
        (
            "地域の太陽光発電について 2025　2020  2023\t導入コストの推移 site:reports.publisher.org",
            "地域の太陽光発電について 2025\t導入コストの推移 site:reports.publisher.org",
        ),
    ] {
        let (_, focus) = rank::search_request(original, None).unwrap();
        assert_eq!(focus.concise_index_query(2026).as_deref(), Some(expected));
    }
}

#[test]
fn concise_query_skips_queries_with_search_syntax_or_no_plain_year_list() {
    for original in [
        "site:publisher.org 高效电池回收与区域供应链报告",
        "site:publisher.org 地域の太陽光発電について導入コストの推移",
        "site:publisher.org regional battery material recovery market size growth forecast",
        "site:publisher.org regional battery forecast 2025 2026",
        "site:publisher.org battery forecast 2025 annual 2026 regional 2027",
        "site:publisher.org 电池回收 2025年 2026年 2027年",
        "site:publisher.org 2025 2026 2027",
        r#"site:publisher.org "battery market 2025 2026 2027" regional forecast"#,
        r#"site:publisher.org 2025 2026 2027 "battery market" regional forecast"#,
        "site:publisher.org 2025 2026 2027 filetype:pdf battery research outlook",
        "site:publisher.org 2025 2026 2027 battery forecast -recycling",
        "site:publisher.org 2025 2026 2027 battery OR solar forecast",
        "site:publisher.org 2025 2026 2027 (battery solar) forecast",
        "site:publisher.org/reports battery forecast 2025 2026 2027",
        "site:publisher.org site:other.org battery forecast 2025 2026 2027",
    ] {
        let (query, focus) = rank::search_request(original, None).unwrap();
        assert_eq!(query, original);
        assert!(focus.concise_index_query(2026).is_none(), "{original}");
    }
}

#[test]
fn publisher_navigation_only_discovers_same_scope_public_links() {
    let (_, focus) =
        rank::search_request("battery forecast trends 2030", Some("publisher.org")).unwrap();
    let home = Url::parse("https://www.publisher.org/").unwrap();
    let body = r#"<title>Publisher research</title><nav>
        <a href="/reports/battery-forecast-2030">Battery forecast 2030</a>
        <a href="https://research.publisher.org/trends/battery">Battery trends</a>
        <a href="https://outside.example.net/battery">Battery trends</a>
        <a href="http://127.0.0.1/battery">Battery</a>
        <div hidden><a href="/secret/battery">Battery forecast</a></div>
        </nav>"#;
    let links = evidence::site_links(body, &home, &focus);
    assert_eq!(
        links
            .iter()
            .map(|link| link.url.as_str())
            .collect::<Vec<_>>(),
        [
            "https://www.publisher.org/reports/battery-forecast-2030",
            "https://research.publisher.org/trends/battery",
        ]
    );
    assert!(links
        .iter()
        .all(|link| link.content.is_none() && link.read_status == ReadStatus::DiscoveryOnly));
    assert!(evidence::site_links(
        "<title>Access denied</title><a href=/battery>Battery</a>",
        &home,
        &focus
    )
    .is_empty());
}

#[test]
#[ignore = "contacts public indexes and destination pages; no model or paid API"]
fn live_search_smoke() {
    tauri::async_runtime::block_on(async {
        let queries =
            std::env::var("DRAWER_SEARCH_SMOKE_QUERIES").expect("set DRAWER_SEARCH_SMOKE_QUERIES");
        let proxy = std::env::var("DRAWER_SEARCH_SMOKE_PROXY").ok().or_else(|| {
            (std::env::var_os("DRAWER_SEARCH_SMOKE_SYSTEM_PROXY").is_some())
                .then(|| crate::effective_proxy(None, None))
                .flatten()
        });
        let mut failed = false;
        for input in queries.lines().filter(|line| !line.trim().is_empty()) {
            let (source_domain, query) = input
                .split_once('\t')
                .map_or((None, input), |(domain, query)| (Some(domain), query));
            match run(query, Some(6), proxy.clone(), source_domain, None, None).await {
                Ok(result) => {
                    let read = result
                        .results
                        .iter()
                        .filter(|item| item.read_status == ReadStatus::Read)
                        .count();
                    println!(
                        "QUERY {} | {} | {} results | {read} read",
                        result.query,
                        result.provider,
                        result.results.len()
                    );
                    for item in result.results {
                        println!(
                            "  {:?} {} [{}]",
                            item.read_status,
                            Url::parse(&item.url)
                                .map(|mut url| {
                                    url.set_query(None);
                                    url.to_string()
                                })
                                .unwrap_or_else(|_| "[invalid URL]".into()),
                            item.read_note.unwrap_or_default()
                        );
                    }
                }
                Err(error) => {
                    eprintln!("QUERY {} {query} | {error}", source_domain.unwrap_or(""));
                    failed = true;
                }
            }
        }
        assert!(!failed);
    });
}
