use super::*;
use std::{cell::RefCell, future::ready};

fn candidate(host: &str, path: &str, title: &str) -> ChatWebSearchItem {
    ChatWebSearchItem {
        title: title.into(),
        url: format!("https://{host}/{path}"),
        ..Default::default()
    }
}

fn excerpt(mut item: ChatWebSearchItem) -> ChatWebSearchItem {
    item.read_status = ReadStatus::Read;
    item.content = Some("Excerpt taken from the publication.".into());
    item
}

#[test]
fn can_discover_a_first_party_publications_section_without_topic_words_on_the_homepage() {
    let (_, focus) =
        rank::search_request("battery materials outlook", Some("example.org")).unwrap();
    let home = Url::parse("https://www.example.org/").unwrap();
    let html = r#"<title>Example publisher</title>
        <nav>
          <a href="https://research.example.org/en/publications/">Publications</a>
          <a href="https://outside.example.net/publications/">Publications</a>
          <a href="/contact/">Contact</a>
        </nav>"#;
    let links = evidence::site_links(html, &home, &focus);
    assert_eq!(links.len(), 1);
    assert_eq!(
        links[0].url,
        "https://research.example.org/en/publications/"
    );
    assert_eq!(links[0].read_note.as_deref(), Some("publisher_section"));
    assert!(rank::candidates(links, &focus).is_empty());
}

#[test]
fn looks_on_the_publisher_site_when_initial_candidates_only_yield_leads() {
    tauri::async_runtime::block_on(async {
        let (_, focus) =
            rank::search_request("battery materials outlook", Some("example.org")).unwrap();
        let unavailable = candidate("example.org", "unavailable", "Battery materials outlook");
        let repeated = candidate(
            "example.org",
            "unavailable?utm_source=example",
            "Battery materials outlook",
        );
        let report = candidate(
            "research.example.org",
            "report",
            "Battery materials outlook",
        );
        let unrelated = candidate(
            "different.example.net",
            "report",
            "Battery materials outlook",
        );
        let requests = RefCell::new(Vec::new());
        let (results, used_navigation) = collect_evidence(
            vec![unavailable.clone()],
            &focus,
            2,
            false,
            |item| {
                requests.borrow_mut().push(item.url.clone());
                ready(if item.url == unavailable.url {
                    item.lead("http_403")
                } else {
                    excerpt(item)
                })
            },
            || ready(vec![repeated, unrelated, report.clone()]),
        )
        .await;
        assert!(used_navigation);
        assert_eq!(requests.into_inner(), [unavailable.url, report.url.clone()]);
        assert_eq!(results[0].url, report.url);
        assert_eq!(results[0].read_status, ReadStatus::Read);
        assert_eq!(results[1].read_status, ReadStatus::DiscoveryOnly);
        assert!(results[1].content.is_none());
    });
}

#[test]
fn keeps_a_healthy_index_result_without_visiting_publisher_navigation() {
    tauri::async_runtime::block_on(async {
        let (_, focus) = rank::search_request("文献 开放获取", Some("example.org")).unwrap();
        let report = candidate("example.org", "article", "文献开放获取");
        let (results, used_navigation) = collect_evidence(
            vec![report.clone()],
            &focus,
            1,
            false,
            |item| ready(excerpt(item)),
            || -> std::future::Ready<Vec<ChatWebSearchItem>> {
                panic!("the verified source should avoid an extra publisher request")
            },
        )
        .await;
        assert!(!used_navigation);
        assert_eq!(results[0].url, report.url);
    });
}

#[test]
fn a_failed_explicit_url_does_not_start_browsing_other_pages() {
    tauri::async_runtime::block_on(async {
        let url = "https://example.org/public-statistics";
        let (_, focus) = rank::search_request(url, Some("example.org")).unwrap();
        let (results, used_navigation) = collect_evidence(
            vec![candidate(
                "example.org",
                "public-statistics",
                "Public statistics",
            )],
            &focus,
            1,
            false,
            |item| ready(item.lead("http_404")),
            || -> std::future::Ready<Vec<ChatWebSearchItem>> {
                panic!("a direct URL must stay scoped to the requested page")
            },
        )
        .await;
        assert!(!used_navigation);
        assert_eq!(results[0].url, url);
        assert_eq!(results[0].read_status, ReadStatus::DiscoveryOnly);
    });
}
