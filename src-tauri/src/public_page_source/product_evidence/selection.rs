//! Admission is per publisher + product asset tree, not a wildcard CDN or caller-supplied image URL.
use super::super::{page_url, PageResult};
use dom_query::{Document, NodeRef};
use serde_json::Value;
use url::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Publisher { Apple, HermanMiller }

impl Publisher {
    pub(super) fn name(self) -> &'static str {
        match self { Self::Apple => "Apple", Self::HermanMiller => "Herman Miller" }
    }

    pub(super) fn page(url: &Url) -> Option<Self> {
        if url.scheme() != "https" || url.port().is_some() || url.query().is_some()
            || !url.username().is_empty() || url.password().is_some() { return None; }
        let parts: Vec<_> = url.path().trim_start_matches('/').trim_end_matches('/').split('/').collect();
        if !parts.iter().all(|s| !s.is_empty() && s.len() <= 100 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) { return None; }
        match (url.host_str()?, parts.as_slice()) {
            ("www.hermanmiller.com", ["products", _, _, _]) => Some(Self::HermanMiller),
            ("www.apple.com", [slug]) if ["airpods-", "homepod", "iphone-", "ipad-", "apple-watch-", "macbook-", "imac", "mac-mini", "mac-studio", "studio-display"].iter().any(|p| slug.starts_with(p)) => Some(Self::Apple),
            _ => None,
        }
    }

    pub(super) fn asset(self, page: &Url, u: &Url) -> bool {
        if Self::page(page) != Some(self) || u.origin() != page.origin() || !u.username().is_empty() || u.password().is_some()
            || u.path().len() > 800 || !u.path().bytes().all(|b| b.is_ascii_alphanumeric() || b"/-_.".contains(&b))
            || u.path().contains("//") || u.path().contains("..") { return false; }
        let ext = u.path().rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
        if !matches!(ext.as_str(), "jpg" | "jpeg" | "png") { return false; }
        let slug = page.path().trim_end_matches('/').rsplit('/').next().unwrap_or_default();
        match self {
            Self::Apple => {
                // Apple adds a bare numeric build stamp to static images. Do not allow arbitrary query parameters.
                if u.query().is_some_and(|q| q.is_empty() || q.len() > 16 || !q.bytes().all(|b| b.is_ascii_digit())) { return false; }
                let parts: Vec<_> = u.path().trim_start_matches('/').split('/').collect();
                matches!(parts.as_slice(), ["v", family, rev, "images", _, ..] if *family == slug && !rev.is_empty() && rev.len() <= 5 && rev.bytes().all(|b| b.is_ascii_alphabetic()))
            }
            Self::HermanMiller => u.query().is_none() && u.path().starts_with(&format!("/content/dam/hmicom/page_assets/products/{}/", slug.replace('-', "_"))),
        }
    }
}

fn words(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric()).filter(|s| !s.is_empty()).map(str::to_lowercase).collect()
}
fn model_words(name: &str, publisher: Publisher) -> Vec<String> {
    let mut name = words(name);
    let brand = words(publisher.name());
    if name.starts_with(&brand) { name.drain(..brand.len()); }
    name
}
fn mentions(text: &str, model: &[String]) -> bool {
    let tokens = words(text);
    !model.is_empty() && tokens.windows(model.len()).enumerate().any(|(i, part)| part == model && !tokens.get(i + model.len()).is_some_and(|w|
        matches!(w.as_str(), "pro" | "max" | "ultra" | "plus" | "mini" | "se" | "lite" | "edition") || w.starts_with(|c: char| c.is_ascii_digit())))
}
fn noise(text: &str) -> bool {
    let words = words(text);
    words.iter().any(|w| matches!(w.as_str(), "logo" | "logos" | "favicon" | "icon" | "icons" | "sprite" | "swatch" | "swatches" | "avatar" | "banner" | "badge" | "placeholder" | "pixel" | "tracking" | "tracker" | "ad" | "ads" | "advert" | "advertisement" | "related" | "recommended" | "recommendations" | "accessory" | "accessories" | "case" | "packaging" | "manual" | "drawing" | "diagram" | "mockup" | "generated" | "illustration" | "wallpaper" | "comparison" | "compare"))
}
fn clean_label(text: &str, limit: usize) -> Option<String> {
    if text.len() > 1200 || text.chars().any(|c| matches!(c, '<' | '>' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') || c.is_control() && !c.is_whitespace()) { return None; }
    let s = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (!s.is_empty() && s.chars().count() <= limit).then_some(s)
}

pub(super) fn product_name(input: &str) -> PageResult<String> {
    clean_label(input, 90).filter(|s| !s.contains(['/', '\\', ':', '?', '@', '#']) && words(s).len() <= 16 && s.chars().any(char::is_alphabetic))
        .ok_or_else(|| "请提供品牌官网上的确切产品名称（不是网址、路径或说明）".into())
}

#[derive(Debug)]
pub(super) struct Candidate { pub url: Url, pub method: &'static str, pub alt: Option<String> }
pub(super) struct Selection { pub title: String, pub image: Option<Candidate> }

fn in_product_body(node: &NodeRef<'_>, page: &Url) -> bool {
    for (i, n) in std::iter::once(*node).chain(node.ancestors_it(None)).take(65).enumerate() {
        if i == 64 || matches!(n.node_name().as_deref(), Some("nav" | "aside" | "header" | "footer" | "template" | "noscript" | "dialog"))
            || n.attr("hidden").is_some() || n.attr("aria-hidden").as_deref() == Some("true")
            || matches!(n.attr("role").as_deref(), Some("banner" | "navigation" | "complementary" | "contentinfo"))
            || ["id", "class", "aria-label"].iter().any(|k| n.attr(k).is_some_and(|v| v.len() > 512 || noise(&v))) { return false; }
        if n.node_name().as_deref() == Some("a") && n.attr("href").is_some_and(|link| page_url(&link, Some(page)).as_ref() != Ok(page)) { return false; }
    }
    true
}

fn make_candidate(publisher: Publisher, page: &Url, model: &[String], raw: &str, alt: Option<&str>, method: &'static str) -> Option<Candidate> {
    let url = page_url(raw, Some(page)).ok()?;
    if !publisher.asset(page, &url) || noise(url.path()) { return None; }
    let file = url.path().rsplit('/').next()?;
    let alt = match alt {
        Some(text) => { let label = clean_label(text, 240)?; if noise(&label) || !mentions(&label, model) { return None; } Some(label) }
        // Metadata alone is not a product picture. Require the exact model in the filename too.
        None if mentions(file, model) => None,
        _ => return None,
    };
    Some(Candidate { url, method, alt })
}

/// Trust a Product.image relationship only for a Product bound to THIS page and exact model.
/// Do not recursively harvest arbitrary images (Organization.logo, related products, social cards...).
fn schema_image(doc: &Document, page: &Url, publisher: Publisher, model: &[String]) -> Option<Candidate> {
    for script in doc.select("script[type='application/ld+json']").nodes().iter().take(12) {
        let text = script.text();
        if text.len() > 64 * 1024 { continue; }
        let Ok(root) = serde_json::from_str::<Value>(&text) else { continue; };
        let nodes = root.as_array().or_else(|| root.get("@graph").and_then(Value::as_array)).map(Vec::as_slice).unwrap_or(std::slice::from_ref(&root));
        for p in nodes.iter().take(32) {
            if p["@type"] != "Product" || !p["name"].as_str().is_some_and(|s| model_words(s, publisher) == model) { continue; }
            let anchors: Vec<_> = ["url", "@id"].iter().filter_map(|k| p[*k].as_str()).collect();
            if anchors.is_empty() || anchors.iter().any(|u| page_url(u, Some(page)).as_ref() != Ok(page)) { continue; }
            let image = &p["image"];
            for item in image.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(image)).iter().take(4) {
                let raw = item.as_str().or_else(|| item["contentUrl"].as_str()).or_else(|| item["url"].as_str());
                if let Some(c) = raw.and_then(|u| make_candidate(publisher, page, model, u, item["caption"].as_str(), "product_json_ld")) { return Some(c); }
            }
        }
    }
    None
}

pub(super) fn select(html: &str, page: &Url, publisher: Publisher, name: &str) -> PageResult<Selection> {
    let doc = Document::from(html);
    let model = model_words(name, publisher);
    // A (possibly branded) page title or broad category alone does not establish product identity.
    let headings: Vec<_> = doc.select("h1").nodes().iter().take(8).filter_map(|n| clean_label(&n.text(), 120)).collect();
    let Some(title) = headings.first().filter(|_| !model.is_empty() && headings.iter().all(|s| model_words(s, publisher) == model)) else {
        return Err("官网页面的主产品标题与指定型号不完全一致；不使用其他型号、搜索结果或分类页作证".into());
    };
    // A different canonical signals a landing page, stale redirect, locale alias or ambiguous source.
    if doc.select("head link[rel='canonical']").nodes().iter().any(|n| n.attr("href").is_none_or(|v| page_url(&v, Some(page)).as_ref() != Ok(page))) {
        return Err("页面声明的规范来源不同，不能确认当前产品页".into());
    }
    // Ignore remote <base>. A relative asset must resolve as the publisher intended or not be used.
    if doc.select("head base[href]").length() != 0 { return Ok(Selection { title: title.clone(), image: None }); }
    let mut image = None;
    for n in doc.select("img[src][alt]").nodes().iter().take(256) {
        let Some(c) = make_candidate(publisher, page, &model, &n.attr_or("src", ""), Some(&n.attr_or("alt", "")), "labelled_product_image") else { continue; };
        if in_product_body(n, page) { image = Some(c); break; }
    }
    if image.is_none() { image = schema_image(&doc, page, publisher, &model); }
    if image.is_none() {
        let head = |key: &str| { let sel = doc.select(&format!("head meta[property='og:{key}']")); (sel.length() == 1).then(|| sel.attr("content")).flatten().map(|s| s.to_string()) };
        if head("title").is_some_and(|s| model_words(&s, publisher) == model) {
            if let Some(raw) = head("image") { image = make_candidate(publisher, page, &model, &raw, head("image:alt").as_deref(), "product_open_graph"); }
        }
    }
    Ok(Selection { title: title.clone(), image })
}
