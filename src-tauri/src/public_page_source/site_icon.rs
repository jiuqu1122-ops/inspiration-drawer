//! Browser shortcuts use an anonymous, public site root. No WebView cookies,
//! referring URL or third-party favicon service. Only re-encoded PNG leaves Rust.
use super::{
    anonymous_get_accept, decode_text_prefix, final_response, html_mime, identity_content_type,
    page_url, read_prefix, require_trusted_main, PageResult, HTML_TYPES,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use reqwest::Response;
use resvg::{tiny_skia, usvg};
use screenshots::image::{self, ImageFormat};
use std::{future::Future, io::Cursor, time::Duration};
use tokio::time::timeout;
use url::Url;

const HEAD_BYTES: usize = 192 * 1024;
const ICON_BYTES: usize = 512 * 1024;
const EDGE: u32 = 96;
const ICON_TYPES: &str =
    "image/png, image/svg+xml, image/x-icon, image/vnd.microsoft.icon, image/*;q=0.8";
const ATTEMPT: Duration = Duration::from_secs(3);

#[tauri::command]
pub(crate) async fn chat_browser_site_icon(
    window: tauri::WebviewWindow,
    origin: String,
) -> PageResult<Option<String>> {
    require_trusted_main(&window)?;
    Ok(find_icon(&origin, anonymous_get_accept).await)
}

async fn find_icon<F, Fut>(origin: &str, mut get: F) -> Option<String>
where
    F: FnMut(Url, &'static str) -> Fut,
    Fut: Future<Output = PageResult<Response>>,
{
    // Defensively discard private browsing state even if a caller supplies a full URL.
    let mut root = page_url(origin, None).ok()?;
    root.set_path("/");
    root.set_query(None);
    let discover = async {
        let (page, mut response) = final_response(root.as_str(), |url| get(url, HTML_TYPES))
            .await
            .ok()?;
        if response.status() != 200 || html_mime(response.headers()).is_err() {
            return Some((page, vec![]));
        }
        let (bytes, cut) = read_prefix(&mut response, HEAD_BYTES).await.ok()?;
        let content_type = identity_content_type(response.headers()).ok()?.to_owned();
        tokio::task::spawn_blocking(move || {
            let (html, _) = decode_text_prefix(&bytes, &content_type, cut);
            let links = declared_icons(&html, &page);
            (page, links)
        })
        .await
        .ok()
    };
    let (page, mut links) = timeout(Duration::from_secs(4), discover)
        .await
        .ok()
        .flatten()
        .unwrap_or((root, Vec::new()));
    let fallback = page_url("/favicon.ico", Some(&page)).ok()?.to_string();
    // Leave a separate attempt for the fallback even if a CDN stalls.
    if !links.contains(&fallback) {
        links.push(fallback);
    }
    for link in links {
        let attempt = async {
            let bytes = if link.starts_with("data:") {
                data_url::DataUrl::process(&link)
                    .ok()?
                    .decode_to_vec()
                    .ok()?
                    .0
            } else {
                // Each hop, including cross-origin redirects, goes back through
                // page_url and the same anonymous, pinned DNS transport.
                let (_, mut response) = final_response(&link, |url| get(url, ICON_TYPES))
                    .await
                    .ok()?;
                let mime = identity_content_type(response.headers())
                    .ok()?
                    .split(';')
                    .next()?
                    .trim()
                    .to_ascii_lowercase();
                if response.status() != 200
                    || !(mime.starts_with("image/") || mime == "application/octet-stream")
                {
                    return None;
                }
                let (bytes, cut) = read_prefix(&mut response, ICON_BYTES).await.ok()?;
                if cut {
                    return None;
                }
                bytes
            };
            tokio::task::spawn_blocking(move || normalize_icon(&bytes))
                .await
                .ok()?
        };
        if let Ok(Some(icon)) = timeout(ATTEMPT, attempt).await {
            return Some(icon);
        }
    }
    None
}

fn declared_icons(html: &str, page: &Url) -> Vec<String> {
    let doc = dom_query::Document::from(html);
    let base = doc
        .select("head base[href]")
        .attr("href")
        .and_then(|v| page_url(v.trim(), Some(page)).ok());
    let mut candidates = Vec::new();
    for node in doc.select("head link[rel][href]").nodes().iter().take(128) {
        let rel = node.attr_or("rel", "").to_ascii_lowercase();
        let touch = rel
            .split_ascii_whitespace()
            .any(|v| matches!(v, "apple-touch-icon" | "apple-touch-icon-precomposed"));
        if !touch && !rel.split_ascii_whitespace().any(|v| v == "icon") {
            continue;
        }
        let href = node.attr_or("href", "");
        let href = href.trim();
        let link = if href.starts_with("data:image/") {
            href.to_owned()
        } else if let Ok(url) = page_url(href, Some(base.as_ref().unwrap_or(page))) {
            url.to_string()
        } else {
            continue;
        };
        let size = node
            .attr_or("sizes", "")
            .to_ascii_lowercase()
            .split_ascii_whitespace()
            .filter_map(|s| {
                if s == "any" {
                    return Some(EDGE);
                }
                let (w, h) = s.split_once('x')?;
                (w == h).then(|| w.parse::<u32>().ok()).flatten()
            })
            .max()
            .unwrap_or(0);
        let scalable = node
            .attr_or("type", "")
            .eq_ignore_ascii_case("image/svg+xml");
        let score = if scalable || touch {
            EDGE
        } else {
            size.min(EDGE)
        };
        candidates.push((score, link));
    }
    candidates.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    let mut links = Vec::new();
    for (_, link) in candidates {
        if !links.contains(&link) {
            links.push(link);
        }
        if links.len() == 2 {
            break;
        }
    }
    links
}

fn normalize_icon(bytes: &[u8]) -> Option<String> {
    if bytes.len() > ICON_BYTES {
        return None;
    }
    let png = match image::guess_format(bytes) {
        Ok(
            format @ (ImageFormat::Ico | ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif),
        ) => {
            let mut limits = image::io::Limits::default();
            limits.max_image_width = Some(1024);
            limits.max_image_height = Some(1024);
            limits.max_alloc = Some(16 * 1024 * 1024);
            let mut reader = image::io::Reader::with_format(Cursor::new(bytes), format);
            reader.limits(limits);
            let icon = reader.decode().ok()?;
            if icon.width().min(icon.height()) < 8 {
                return None;
            }
            let edge = icon.width().max(icon.height()).min(EDGE);
            let pixels = icon
                .resize(edge, edge, image::imageops::FilterType::Triangle)
                .into_rgba8();
            if !pixels.pixels().any(|pixel| pixel[3] != 0) {
                return None;
            }
            let mut square = image::RgbaImage::new(edge, edge);
            image::imageops::overlay(
                &mut square,
                &pixels,
                ((edge - pixels.width()) / 2).into(),
                ((edge - pixels.height()) / 2).into(),
            );
            let mut output = Cursor::new(Vec::new());
            square.write_to(&mut output, ImageFormat::Png).ok()?;
            output.into_inner()
        }
        Err(_) => render_vector(bytes)?,
        _ => return None,
    };
    let data = format!("data:image/png;base64,{}", STANDARD.encode(png));
    (data.len() <= 64 * 1024).then_some(data)
}

fn render_vector(bytes: &[u8]) -> Option<Vec<u8>> {
    // Parse uncompressed XML only, without DTDs, images, expansion via <use>,
    // scripts, filters or nested documents. Never resolve files or load system fonts.
    if bytes.len() > 64 * 1024 {
        return None;
    }
    let doc = usvg::roxmltree::Document::parse_with_options(
        std::str::from_utf8(bytes).ok()?,
        usvg::roxmltree::ParsingOptions {
            allow_dtd: false,
            nodes_limit: 512,
        },
    )
    .ok()?;
    if !doc
        .root_element()
        .has_tag_name(("http://www.w3.org/2000/svg", "svg"))
    {
        return None;
    }
    for node in doc.descendants().filter(|n| n.is_element()) {
        if node.ancestors().take(25).count() > 24
            || matches!(
                node.tag_name().name(),
                "image" | "foreignObject" | "script" | "use" | "pattern" | "filter" | "marker"
            )
            || node.attributes().any(|a| {
                a.name().starts_with("on") || (a.name() == "href" && !a.value().starts_with('#'))
            })
        {
            return None;
        }
    }
    let mut options = usvg::Options::default();
    options.image_href_resolver.resolve_string = Box::new(|_, _| None);
    options.image_href_resolver.resolve_data = Box::new(|_, _, _| None);
    let tree = usvg::Tree::from_xmltree(&doc, &options).ok()?;
    let size = tree.size();
    let edge = EDGE as f32;
    let scale = edge / size.width().max(size.height());
    if !scale.is_finite() {
        return None;
    }
    let transform = tiny_skia::Transform::from_scale(scale, scale).post_translate(
        (edge - size.width() * scale) / 2.,
        (edge - size.height() * scale) / 2.,
    );
    let mut canvas = tiny_skia::Pixmap::new(EDGE, EDGE)?;
    resvg::render(&tree, transform, &mut canvas.as_mut());
    if !canvas.pixels().iter().any(|pixel| pixel.alpha() != 0) {
        return None;
    }
    canvas.encode_png().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::async_runtime::block_on;
    const SITE: &str = "https://example.com";
    const SVG: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><rect width="40" height="20" fill="red"/></svg>"#;

    fn response(mime: &str, bytes: impl Into<Vec<u8>>) -> Response {
        tauri::http::Response::builder()
            .status(200)
            .header("content-type", mime)
            .body(reqwest::Body::from(bytes.into()))
            .unwrap()
            .into()
    }
    fn redirect(to: &str) -> Response {
        tauri::http::Response::builder()
            .status(302)
            .header("location", to)
            .body(reqwest::Body::from(Vec::new()))
            .unwrap()
            .into()
    }
    fn image_bytes(format: ImageFormat, w: u32, h: u32) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(w, h, image::Rgba([45, 115, 125, 255]))
            .write_to(&mut buf, format)
            .unwrap();
        buf.into_inner()
    }
    fn check_png(data: &str) -> image::RgbaImage {
        assert!(data.len() <= 64 * 1024);
        let bytes = STANDARD
            .decode(data.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        let result = image::load_from_memory_with_format(&bytes, ImageFormat::Png)
            .unwrap()
            .into_rgba8();
        assert_eq!(result.width(), result.height());
        assert!(result.width() <= EDGE);
        result
    }
    fn run(input: &str, responses: Vec<Response>) -> (Vec<String>, Option<String>) {
        let mut responses = responses.into_iter();
        let mut requests = Vec::new();
        let data = block_on(find_icon(input, |url, _| {
            requests.push(url.to_string());
            std::future::ready(Ok(responses.next().expect("unexpected GET")))
        }));
        assert!(responses.next().is_none());
        (requests, data)
    }
    #[test]
    fn strips_browsing_state_and_follows_the_declared_public_cdn_icon() {
        let html = r#"<head><base href="//cdn.example.com/assets/">
            <script>let x = '<link rel="icon" href="/ignore">'</script>
            <link rel="shortcut ICON" sizes="16x16" href="/small.png">
            <link href="icons/touch.png?v=2&amp;logo=main" rel="Apple-touch-icon">
        </head>"#;
        let (requests, data) = run(
            "https://example.com/private/file?q=secret#auth",
            vec![
                redirect("/en/home"),
                response("text/html; charset=UTF-8", html),
                response("image/png", image_bytes(ImageFormat::Png, 180, 180)),
            ],
        );
        assert_eq!(
            requests,
            [
                "https://example.com/",
                "https://example.com/en/home",
                "https://cdn.example.com/assets/icons/touch.png?v=2&logo=main"
            ]
        );
        assert_eq!(check_png(&data.unwrap()).width(), EDGE);
    }
    #[test]
    fn no_private_hops_or_downgrades_and_uses_final_site_favicon_ico() {
        let html = r#"<link rel=icon href="http://localhost/icon.png">
            <link rel=icon href="http://cdn.example.com/insecure">
            <link rel=icon href="file:///C:/secret">
            <link rel=icon href="icon.png">"#;
        let (requests, data) = run(
            SITE,
            vec![
                redirect("https://www.example.com/apps/login?key=private"),
                response("text/html", html),
                redirect("https://127.0.0.1/private"),
                response("image/x-icon", image_bytes(ImageFormat::Ico, 32, 32)),
            ],
        );
        assert_eq!(
            requests,
            [
                "https://example.com/",
                "https://www.example.com/apps/login?key=private",
                "https://www.example.com/apps/icon.png",
                "https://www.example.com/favicon.ico"
            ]
        );
        assert_eq!(check_png(&data.unwrap()).width(), 32);
        for input in [
            "http://127.0.0.1",
            "http://[::1]",
            "https://192.168.1.1",
            "http://user:pass@example.com",
            "file:///test",
            "https://example.com:8080",
        ] {
            assert_eq!(run(input, vec![]), (vec![], None));
        }
    }
    #[test]
    fn bounded_images_and_no_repeat_for_bad_declared_favicon() {
        let (_, data) = run(
            SITE,
            vec![
                response(
                    "text/html",
                    r#"<link rel=icon href="/favicon.ico"><link rel=icon href="favicon.ico">"#,
                ),
                response("image/png", vec![0; ICON_BYTES + 1]),
            ],
        );
        assert_eq!(data, None);
        for raw in [
            image_bytes(ImageFormat::Png, 1025, 8),
            image_bytes(ImageFormat::Png, 1, 1),
            b"<html>not an image".to_vec(),
        ] {
            assert!(normalize_icon(&raw).is_none());
        }
        let (_, data) = run(
            SITE,
            vec![response("text/plain", ""), response("text/html", SVG)],
        );
        assert!(data.is_none());
    }
    #[test]
    fn vector_and_inline_icons_are_sanitized_to_png_and_centered() {
        let (_, data) = run(
            SITE,
            vec![response(
                "text/html",
                format!(
                    r#"<link rel="icon" href="data:image/svg+xml;base64,{}">"#,
                    STANDARD.encode(SVG)
                ),
            )],
        );
        let image = check_png(&data.unwrap());
        assert_eq!(image.get_pixel(48, 48)[0], 255);
        assert_eq!(image.get_pixel(48, 0)[3], 0);
        for extra in [
            r#"<image href="file:///C:/secret.png"/>"#,
            "<script/>",
            "<foreignObject/>",
            "<filter/>",
            "<use/>",
        ] {
            assert!(
                normalize_icon(SVG.replace("</svg>", &format!("{extra}</svg>")).as_bytes())
                    .is_none()
            );
        }
    }

    #[test]
    #[ignore = "opt-in smoke against public website roots, no browser profile"]
    fn live_public_shortcut_icon() {
        let available = [
            "https://github.com",
            "https://www.figma.com",
            "https://www.baidu.com",
        ]
        .into_iter()
        .filter_map(|site| block_on(find_icon(site, anonymous_get_accept)))
        .map(|icon| check_png(&icon))
        .count();
        assert!(available > 0);
    }
}
