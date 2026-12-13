use crate::{
    public_page_source::{fixed_service_response, page_url, public_scoped_response, read_prefix},
    CollectedWebImage,
};
use kuchikiki::traits::TendrilSink;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, io::Write, path::Path};
use url::Url;

struct Candidate {
    title: String,
    image: String,
    page: String,
}

fn page_images(html: &str, base: &Url, limit: usize) -> Vec<Candidate> {
    let doc = kuchikiki::parse_html().one(html).document_node;
    let title = doc
        .select_first("title")
        .ok()
        .map(|n| n.as_node().text_contents())
        .unwrap_or_default();
    let mut hits = Vec::new();
    let mut seen = HashSet::new();
    for (selector, key) in [
        (
            "meta[property='og:image'],meta[name='twitter:image']",
            "content",
        ),
        ("main picture source[srcset],article picture source[srcset],main img[srcset],article img[srcset]", "srcset"),
        ("img[data-srcset],source[data-srcset]", "data-srcset"),
        ("img[data-src]", "data-src"),
        ("main img[src],article img[src],picture img[src],img[itemprop='image']", "src"),
    ] {
        for node in doc.select(selector).unwrap() {
            let attrs = node.attributes.borrow();
            let Some(raw) = attrs.get(key) else { continue; };
            let candidate = if key.ends_with("srcset") {
                raw.split(',').filter_map(|item| {
                    let mut fields = item.split_whitespace();
                    let link = fields.next()?;
                    let size = fields.next().unwrap_or("1").trim_end_matches(['w', 'x']).parse::<f32>().unwrap_or(1.);
                    Some((link, size))
                }).max_by(|a, b| a.1.total_cmp(&b.1)).map(|entry| entry.0).unwrap_or("")
            } else { raw };
            let Some(url) = page_url(candidate, Some(base)).ok() else {
                continue;
            };
            if !seen.insert(url.to_string()) {
                continue;
            }
            hits.push(Candidate {
                title: attrs
                    .get("alt")
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&title)
                    .trim()
                    .chars()
                    .take(160)
                    .collect(),
                image: url.to_string(),
                page: base.to_string(),
            });
            if hits.len() >= limit {
                return hits;
            }
        }
    }
    hits
}

async fn bounded_body(response: &mut reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    if !response.status().is_success() {
        return Err(format!("图片来源返回 HTTP {}", response.status()));
    }
    let compressed = response
        .headers()
        .get(reqwest::header::CONTENT_ENCODING)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let (bytes, truncated) = read_prefix(response, limit).await?;
    if truncated {
        return Err("来源文件超过大小限制".into());
    }
    match compressed.as_str() {
        "" | "identity" => Ok(bytes),
        "gzip" => {
            let mut data = Vec::new();
            flate2::read::GzDecoder::new(bytes.as_slice())
                .take(limit as u64 + 1)
                .read_to_end(&mut data)
                .map_err(|_| "无法解压来源文件")?;
            if data.len() > limit {
                return Err("来源文件超过大小限制".into());
            }
            Ok(data)
        }
        _ => Err("来源文件使用了不支持的压缩格式".into()),
    }
}

async fn source_page(raw: &str, limit: usize) -> Result<Vec<Candidate>, String> {
    let (url, mut response) =
        public_scoped_response(raw, "text/html,application/xhtml+xml", |_| true).await?;
    let body = bounded_body(&mut response, 2 * 1024 * 1024).await?;
    Ok(page_images(&String::from_utf8_lossy(&body), &url, limit))
}

async fn commons(query: &str, count: usize, proxy: Option<&str>) -> Result<Vec<Candidate>, String> {
    let mut url = Url::parse("https://commons.wikimedia.org/w/api.php").unwrap();
    url.query_pairs_mut().extend_pairs([
        ("action", "query"),
        ("format", "json"),
        ("formatversion", "2"),
        ("generator", "search"),
        ("gsrnamespace", "6"),
        ("gsrsearch", query),
        ("gsrlimit", &(count * 2).min(50).to_string()),
        ("prop", "imageinfo"),
        ("iiprop", "url|mime"),
    ]);
    let (_, mut response) = fixed_service_response(&url, "commons.wikimedia.org", "application/json", proxy).await?;
    let bytes = bounded_body(&mut response, 1024 * 1024).await?;
    let result: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "图库返回了无效响应")?;
    if result.get("error").is_some() {
        return Err("图库检索失败，请稍后重试".into());
    }
    let mut hits = Vec::new();
    for page in result["query"]["pages"].as_array().into_iter().flatten() {
        let info = &page["imageinfo"][0];
        if !matches!(
            info["mime"].as_str(),
            Some("image/jpeg" | "image/png" | "image/webp" | "image/gif")
        ) {
            continue;
        }
        if let (Some(image), Some(source)) = (info["url"].as_str(), info["descriptionurl"].as_str())
        {
            hits.push(Candidate {
                title: page["title"]
                    .as_str()
                    .unwrap_or(query)
                    .trim_start_matches("File:")
                    .to_owned(),
                image: image.to_owned(),
                page: source.to_owned(),
            });
        }
    }
    Ok(hits)
}

pub(crate) const MAX_REFERENCE_BYTES: usize = 24 * 1024 * 1024;

// Collection and workspace import must agree on format, dimensions and content identity.
pub(crate) fn reference_filename(bytes: &[u8]) -> Result<String, String> {
    use screenshots::image::{guess_format, io::Reader, ImageFormat};
    let format = guess_format(bytes).map_err(|_| "链接没有返回可识别的图片")?;
    let ext = match format {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpg",
        ImageFormat::WebP => "webp",
        ImageFormat::Gif => "gif",
        _ => return Err("不支持的图片格式".into()),
    };
    let (width, height) = Reader::with_format(std::io::Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(|_| "图片文件损坏")?;
    if width < 32 || height < 32 {
        return Err("图片尺寸过小".into());
    }
    Ok(format!("{}.{}", hex::encode(Sha256::digest(bytes)), ext))
}

async fn save_image(hit: Candidate, dir: &Path, proxy: Option<&str>) -> Result<CollectedWebImage, String> {
    let url = page_url(&hit.image, None)?;
    let accept = "image/png,image/jpeg,image/webp,image/gif";
    let (url, mut response) = if url.host_str() == Some("upload.wikimedia.org") {
        fixed_service_response(&url, "upload.wikimedia.org", accept, proxy).await?
    } else {
        public_scoped_response(url.as_str(), accept, |_| true).await?
    };
    let bytes = bounded_body(&mut response, MAX_REFERENCE_BYTES).await?;
    let path = dir.join(reference_filename(&bytes)?);
    if !path.is_file() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        temp.write_all(&bytes).map_err(|e| e.to_string())?;
        if let Err(e) = temp.persist_noclobber(&path) {
            if e.error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(e.error.to_string());
            }
        }
    }
    Ok(CollectedWebImage {
        title: hit.title,
        image_url: url.to_string(),
        page_url: hit.page,
        path: crate::display_local_path(&path),
    })
}

#[tauri::command]
pub(crate) async fn collect_chat_reference_images(
    app_handle: tauri::AppHandle,
    query: String,
    count: usize,
    source_urls: Vec<String>,
) -> Result<Vec<CollectedWebImage>, String> {
    if query.trim().is_empty()
        || query.chars().count() > 500
        || !(1..=30).contains(&count)
        || source_urls.len() > 12
    {
        return Err("请提供关键词、1–30 张图片数量及最多 12 个来源页".into());
    }
    let dir = crate::read_web_image_cache_dir(&app_handle).join("chat-references");
    let proxy = crate::effective_proxy(Some(&app_handle), None);
    let mut hits = Vec::new();
    let mut reason = String::from("没有找到可下载的公开图片");
    if source_urls.is_empty() {
        hits = commons(query.trim(), count, proxy.as_deref()).await?;
    } else {
        let mut groups = Vec::new();
        for page in source_urls {
            match source_page(&page, (count + 3).min(12)).await {
                Ok(found) => groups.push(found.into_iter()),
                Err(error) => reason = error,
            }
        }
        // Take the lead image from each source before collecting alternate views.
        loop {
            let n = hits.len();
            hits.extend(groups.iter_mut().filter_map(Iterator::next));
            if hits.len() == n { break; }
        }
    }
    let mut saved = Vec::new();
    let mut urls = HashSet::new();
    let mut paths = HashSet::new();
    for hit in hits {
        if !urls.insert(hit.image.clone()) {
            continue;
        }
        match save_image(hit, &dir, proxy.as_deref()).await {
            Ok(item) if paths.insert(item.path.clone()) => saved.push(item),
            Ok(_) => (),
            Err(error) => reason = error,
        }
        if saved.len() == count {
            break;
        }
    }
    if saved.is_empty() {
        Err(reason)
    } else {
        Ok(saved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires a public source URL in DSH_TEST_IMAGE_SOURCE"]
    fn downloads_an_image_from_a_requested_public_page() {
        let input = std::env::var("DSH_TEST_IMAGE_SOURCE").unwrap();
        tauri::async_runtime::block_on(async {
            let directory = tempfile::tempdir().unwrap();
            let proxy = crate::effective_proxy(None, None);
            let mut errors = Vec::new();
            for hit in source_page(&input, 4).await.unwrap() {
                let page = hit.page.clone();
                match save_image(hit, directory.path(), proxy.as_deref()).await {
                    Ok(image) => {
                        assert_eq!(image.page_url, page);
                        let path = Path::new(&image.path);
                        let bytes = std::fs::read(path).unwrap();
                        assert_eq!(path.file_name().unwrap().to_str().unwrap(), reference_filename(&bytes).unwrap());
                        return;
                    }
                    Err(error) => errors.push(error),
                }
            }
            panic!("No source image saved: {errors:?}");
        });
    }

    #[test]
    #[ignore = "requires access to Wikimedia Commons"]
    fn downloads_a_real_commons_image() {
        tauri::async_runtime::block_on(async {
            let directory = tempfile::tempdir().unwrap();
            let mut errors = Vec::new();
            let proxy = crate::effective_proxy(None, None);
            for hit in commons("desk lamp", 3, proxy.as_deref()).await.unwrap() {
                match save_image(hit, directory.path(), proxy.as_deref()).await {
                    Ok(image) => {
                        assert!(image.page_url.starts_with("https://commons.wikimedia.org/"));
                        assert!(std::fs::metadata(image.path).unwrap().len() > 0);
                        return;
                    }
                    Err(error) => errors.push(error),
                }
            }
            panic!("No image saved: {errors:?}");
        });
    }

    #[test]
    fn resolves_and_deduplicates_public_product_images() {
        let page = Url::parse("https://example.org/product/123").unwrap();
        let hits = page_images(
            r#"<title>Lamp</title><meta property="og:image" content="/lamp.jpg"><main><img src="/lamp.jpg"><img src="/side.png" alt="Side"></main>"#,
            &page,
            2,
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].image, "https://example.org/lamp.jpg");
        assert_eq!(hits[1].page, page.as_str());
        assert_eq!(hits[1].title, "Side");
    }
}
