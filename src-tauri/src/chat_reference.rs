//! A chat upload may still have a valid ownership record when storage loses the
//! object. Retain only the identity of the prepared image, never a path taken
//! from a provider message. No raw bytes, bearer tokens or URLs are journaled.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_KEYS: usize = 128;
const MAX_AGE: Duration = Duration::from_secs(3600);
const MAX_TRANSFER: usize = 12 * 1024 * 1024;
const MAX_IMAGE: usize = 5 * 1024 * 1024 / 2;
static SOURCES: Mutex<VecDeque<Source>> = Mutex::new(VecDeque::new());

#[derive(Clone)]
pub(crate) struct Source {
    account: String,
    key: String,
    digest: [u8; 32],
    path: PathBuf,
    mime: String,
    size: usize,
    created: Instant,
}

impl Source {
    pub(crate) fn prepared(cache: &Path, path: &Path, mime: &str, bytes: &[u8]) -> Option<Self> {
        if bytes.is_empty()
            || bytes.len() > MAX_IMAGE
            || !matches!(mime, "image/jpeg" | "image/png" | "image/webp")
            || path.parent()? != cache
        {
            return None;
        }
        let digest: [u8; 32] = Sha256::digest(bytes).into();
        let expected = format!(
            "vision-{}.{}",
            hex::encode(&digest[..12]),
            crate::image_mime_extension(mime)
        );
        if path.file_name()?.to_str()? != expected {
            return None;
        }
        Some(Self {
            account: String::new(),
            key: String::new(),
            digest,
            path: path.to_owned(),
            mime: mime.to_owned(),
            size: bytes.len(),
            created: Instant::now(),
        })
    }

    pub(crate) fn remember(mut self, account: String, key: &str) {
        self.account = account;
        self.key = key.to_owned();
        if let Ok(mut sources) = SOURCES.lock() {
            sources.retain(|s| s.created.elapsed() < MAX_AGE && s.key != key);
            if sources.len() >= MAX_KEYS {
                sources.pop_front();
            }
            sources.push_back(self);
        }
    }

    fn read_verified(&self) -> Option<String> {
        let file = std::fs::File::open(&self.path).ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() != self.size as u64 {
            return None;
        }
        let mut bytes = Vec::with_capacity(self.size);
        file.take(self.size as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() != self.size || Sha256::digest(&bytes)[..] != self.digest {
            return None;
        }
        Some(format!(
            "data:{};base64,{}",
            self.mime,
            STANDARD.encode(bytes)
        ))
    }
}

fn parts(messages: &[Value]) -> impl Iterator<Item = &str> {
    messages
        .iter()
        .filter(|m| m["role"] == "user")
        .filter_map(|m| m["content"].as_array())
        .flatten()
        .filter(|part| part["type"] == "image_url")
        .filter_map(|part| part["image_url"]["url"].as_str())
        .filter(|url| url.starts_with("reference-images/"))
}

pub(crate) fn keys(messages: &[Value]) -> HashSet<String> {
    parts(messages).map(str::to_owned).collect()
}

pub(crate) async fn recover(
    account: &str,
    keys: HashSet<String>,
) -> Option<HashMap<String, String>> {
    if keys.is_empty() || keys.len() > 9 {
        return None;
    }
    let sources = {
        let sources = SOURCES.lock().ok()?;
        keys.iter()
            .map(|key| {
                sources
                    .iter()
                    .find(|s| {
                        s.account == account && s.key == *key && s.created.elapsed() < MAX_AGE
                    })
                    .cloned()
            })
            .collect::<Option<Vec<_>>>()?
    };
    // A missing or changed cache file must never silently drop an input.
    if sources.iter().map(|s| s.size).sum::<usize>() > MAX_TRANSFER {
        return None;
    }
    tauri::async_runtime::spawn_blocking(move || {
        sources
            .into_iter()
            .map(|s| Some((s.key.clone(), s.read_verified()?)))
            .collect::<Option<HashMap<_, _>>>()
    })
    .await
    .ok()?
}

// Replace only admitted image parts, after context selection. Never rewrite
// receipts, tool arguments or the worker's immutable history.
pub(crate) fn apply(
    messages: &mut [Value],
    images: &HashMap<String, String>,
) -> Result<usize, String> {
    let mut total = 0;
    let mut count = 0;
    for part in messages
        .iter_mut()
        .filter(|m| m["role"] == "user")
        .filter_map(|m| m["content"].as_array_mut())
        .flatten()
        .filter(|p| p["type"] == "image_url")
    {
        if let Some(image) = part["image_url"]["url"]
            .as_str()
            .and_then(|key| images.get(key))
        {
            total += image.len();
            if total > MAX_TRANSFER * 4 / 3 + 512 {
                return Err("本地参考图总大小超出恢复限制，已暂停。".into());
            }
            part["image_url"]["url"] = Value::String(image.clone());
            count += 1;
        }
    }
    Ok(count)
}
