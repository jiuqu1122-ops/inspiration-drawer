//! Anonymous Git ref discovery and immutable source archives for public repositories.
#[path = "github_skill_archive_cache.rs"]
mod cache;
use super::*;
use cache::Cache;
use serde_json::json;
use std::{io::Cursor, sync::LazyLock};

const MAX_ARCHIVE: u64 = 48 * 1024 * 1024;
const MAX_REFS: u64 = 4 * 1024 * 1024;
static REFS: LazyLock<Cache<Refs>> =
    LazyLock::new(|| Cache::new(Duration::from_secs(60), MAX_REFS as usize));
static SNAPSHOTS: LazyLock<Cache<Snapshot>> =
    LazyLock::new(|| Cache::new(Duration::from_secs(15 * 60), 64 * 1024 * 1024));

pub(super) fn blob_id(bytes: &[u8]) -> String {
    let mut digest = sha1::Sha1::new();
    digest.update(format!("blob {}\0", bytes.len()));
    digest.update(bytes);
    hex::encode(digest.finalize())
}

fn download(
    github: &Github,
    url: String,
    limit: u64,
    cancel: &AtomicBool,
) -> Result<Vec<u8>, String> {
    check_cancel(cancel)?;
    let remaining = Duration::from_secs(180)
        .checked_sub(github.started.elapsed())
        .ok_or("技能操作超时")?;
    let response = github
        .client
        .get(url)
        .timeout(remaining.min(Duration::from_secs(45)))
        .send()
        .map_err(|e| format!("GitHub 公开源码下载失败：{e}"))?;
    if response.status().as_u16() != 200 {
        return Err(format!("GitHub 公开源码 HTTP {}", response.status()));
    }
    if response.content_length().is_some_and(|n| n > limit) {
        return Err("公开源码响应超过大小限制".into());
    }
    read_bounded(response, limit, cancel)
}

fn read_bounded(reader: impl Read, limit: u64, cancel: &AtomicBool) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let mut reader = reader.take(limit + 1);
    let mut buffer = [0; 32 * 1024];
    loop {
        check_cancel(cancel)?;
        let n = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
    if bytes.len() as u64 > limit {
        return Err("公开源码响应超过大小限制".into());
    }
    Ok(bytes)
}

struct Refs {
    default: String,
    names: HashMap<String, String>,
}
impl Refs {
    fn parse(mut wire: &[u8]) -> Result<Self, String> {
        let mut names = HashMap::new();
        let mut default = None;
        while !wire.is_empty() {
            let size = wire
                .get(..4)
                .and_then(|s| std::str::from_utf8(s).ok())
                .and_then(|s| usize::from_str_radix(s, 16).ok())
                .ok_or("Git 引用格式无效")?;
            if size == 0 {
                wire = &wire[4..];
                continue;
            }
            let line = wire.get(4..size).ok_or("Git 引用数据不完整")?;
            wire = &wire[size..];
            // A repository may also contain refs whose names are not UTF-8.
            let Ok(line) = std::str::from_utf8(line) else {
                continue;
            };
            let (entry, capabilities) = line
                .trim_end_matches('\n')
                .split_once('\0')
                .unwrap_or((line.trim_end_matches('\n'), ""));
            if let Some(head) = capabilities
                .split_ascii_whitespace()
                .find_map(|c| c.strip_prefix("symref=HEAD:refs/heads/"))
            {
                default = Some(head.to_string());
            }
            let Some((oid, name)) = entry.split_once(' ') else {
                continue;
            };
            if valid_commit(oid).is_ok()
                && (name.starts_with("refs/heads/") || name.starts_with("refs/tags/"))
            {
                names.insert(name.to_string(), oid.to_string());
            }
        }
        Ok(Self {
            default: default.ok_or("GitHub 公开仓库缺少默认分支")?,
            names,
        })
    }
    fn resolve(&self, reference: &str) -> Result<String, String> {
        let branch = self.names.get(&format!("refs/heads/{reference}"));
        let tag = self
            .names
            .get(&format!("refs/tags/{reference}^{{}}"))
            .or_else(|| self.names.get(&format!("refs/tags/{reference}")));
        if branch.is_some() && tag.is_some() && branch != tag {
            return Err("同名分支与标签指向不同提交，请填写完整提交号".into());
        }
        if let Some(id) = branch.or(tag) {
            return Ok(id.clone());
        }
        valid_commit(reference).map_err(|_| "GitHub ref 不存在")?;
        Ok(reference.to_ascii_lowercase())
    }
}

pub(super) struct Archive<'a> {
    github: &'a Github,
    refs: Arc<Refs>,
}
impl<'a> Archive<'a> {
    pub(super) fn discover(
        github: &'a Github,
        repo: &str,
        cancel: &AtomicBool,
    ) -> Result<Self, String> {
        let refs = REFS.get_or_load(repo.to_ascii_lowercase(), cancel, || {
            let bytes = download(
                github,
                format!("https://github.com/{repo}.git/info/refs?service=git-upload-pack"),
                MAX_REFS,
                cancel,
            )?;
            Ok((Refs::parse(&bytes)?, bytes.len()))
        })?;
        Ok(Self { github, refs })
    }
}
impl Remote for Archive<'_> {
    fn json(&self, _: &str, _: &AtomicBool) -> Result<Value, String> {
        Err("公开源码模式仅支持读取固定提交".into())
    }
    fn repository(&self, _: &str, cancel: &AtomicBool) -> Result<Value, String> {
        check_cancel(cancel)?;
        Ok(json!({"private":false,"default_branch":self.refs.default}))
    }
    fn resolve(&self, _: &str, reference: &str, cancel: &AtomicBool) -> Result<Value, String> {
        check_cancel(cancel)?;
        Ok(json!({"sha":self.refs.resolve(reference)?}))
    }
    fn tree(
        &self,
        repo: &str,
        resolved: &Value,
        directory: &str,
        cancel: &AtomicBool,
    ) -> Result<Value, String> {
        let commit = resolved["sha"].as_str().ok_or("GitHub 缺少提交号")?;
        let snapshot = fetch_snapshot(self.github, repo, commit, cancel)?;
        snapshot.tree(directory, cancel)
    }
    fn file(
        &self,
        repo: &str,
        commit: &str,
        dir: &str,
        entry: &FileEntry,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, String> {
        fetch_file(self.github, repo, commit, dir, entry, cancel)
    }
}

fn snapshot_key(repo: &str, commit: &str) -> Result<String, String> {
    valid_commit(commit)?;
    Ok(format!("{repo}@{commit}").to_ascii_lowercase())
}

fn fetch_snapshot(
    github: &Github,
    repo: &str,
    commit: &str,
    cancel: &AtomicBool,
) -> Result<Arc<Snapshot>, String> {
    SNAPSHOTS.get_or_load(snapshot_key(repo, commit)?, cancel, || {
        let bytes = download(
            github,
            format!("https://codeload.github.com/{repo}/zip/{commit}"),
            MAX_ARCHIVE,
            cancel,
        )?;
        Snapshot::parse(bytes, commit, cancel)
    })
}

/// No network access. A cache miss is distinct from an invalid cached member.
pub(super) fn cached_file(
    repo: &str,
    commit: &str,
    dir: &str,
    entry: &FileEntry,
    cancel: &AtomicBool,
) -> Result<Option<Vec<u8>>, String> {
    check_cancel(cancel)?;
    let path = file_path(dir, entry)?;
    SNAPSHOTS
        .get(&snapshot_key(repo, commit)?)
        .map(|snapshot| snapshot.file(&path, entry, cancel))
        .transpose()
}

/// Reuse the cached ZIP or fetch only the preview's immutable commit.
pub(super) fn fetch_file(
    github: &Github,
    repo: &str,
    commit: &str,
    dir: &str,
    entry: &FileEntry,
    cancel: &AtomicBool,
) -> Result<Vec<u8>, String> {
    check_cancel(cancel)?;
    let path = file_path(dir, entry)?;
    fetch_snapshot(github, repo, commit, cancel)?.file(&path, entry, cancel)
}

fn file_path(dir: &str, entry: &FileEntry) -> Result<String, String> {
    safe_relative(&entry.path)?;
    valid_commit(&entry.blob)?;
    if entry.size > MAX_FILE {
        return Err("下载文件超限".into());
    }
    if dir.is_empty() {
        Ok(entry.path.clone())
    } else {
        safe_relative(dir)?;
        Ok(format!("{dir}/{}", entry.path))
    }
}

// Cloning a ZipArchive clones the cursor and shares the central directory.
// Keep the compressed data shared too, so each reader has an independent offset.
type SharedZip = zip::ZipArchive<Cursor<Arc<[u8]>>>;
struct Snapshot {
    zip: SharedZip,
    root: String,
}

impl Snapshot {
    fn parse(bytes: Vec<u8>, commit: &str, cancel: &AtomicBool) -> Result<(Self, usize), String> {
        check_cancel(cancel)?;
        let compressed = bytes.len();
        let zip = SharedZip::new(Cursor::new(Arc::from(bytes)))
            .map_err(|e| format!("源码 ZIP 无效：{e}"))?;
        if !zip.comment().eq_ignore_ascii_case(commit.as_bytes()) {
            return Err("源码包提交号与所选版本不符".into());
        }
        if zip.len() > 65_000 {
            return Err("公开源码包文件数量过多".into());
        }
        let root = zip
            .file_names()
            .next()
            .and_then(|n| n.split('/').next())
            .ok_or("源码包为空")?;
        safe_relative(root)?;
        let root = format!("{root}/");
        for name in zip.file_names() {
            check_cancel(cancel)?;
            let path = name.strip_prefix(&root).ok_or("源码包根目录不一致")?;
            if path == ".gitmodules" {
                return Err("此仓库包含子模块，需通过 GitHub API 检查完整文件树".into());
            }
            if !path.is_empty()
                && (path.contains(['\\', '\0'])
                    || path
                        .strip_suffix('/')
                        .unwrap_or(path)
                        .split('/')
                        .any(|p| matches!(p, "" | "." | "..")))
            {
                return Err("源码路径无效".into());
            }
        }
        // Charge for the compressed bytes and an allowance for the shared index.
        let weight = compressed + zip.len() * 256;
        Ok((Self { zip, root }, weight))
    }

    fn file(
        self: &Arc<Self>,
        path: &str,
        entry: &FileEntry,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, String> {
        let index = self
            .zip
            .index_for_name(&format!("{}{path}", self.root))
            .ok_or("源码包中缺少所选文件")?;
        let bytes = self.read(index, entry.size, cancel)?;
        if blob_id(&bytes) != entry.blob {
            return Err("下载文件内容与固定提交的文件清单不符".into());
        }
        Ok(bytes)
    }

    fn read(
        self: &Arc<Self>,
        index: usize,
        size: u64,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, String> {
        check_cancel(cancel)?;
        let mut zip = self.zip.clone();
        let file = zip.by_index(index).map_err(|e| {
            SNAPSHOTS.invalidate(self);
            e.to_string()
        })?;
        if !file.is_file() || !matches!(file.unix_mode().unwrap_or(0) & 0o170000, 0 | 0o100000) {
            return Err(format!("包内特殊文件不支持：{}", file.name()));
        }
        if file.size() != size || size > MAX_FILE {
            return Err("源码文件大小不符或超限".into());
        }
        let error = match read_bounded(file, size, cancel) {
            Ok(bytes) if bytes.len() as u64 == size => return Ok(bytes),
            Ok(_) => "源码文件大小不符".into(),
            Err(error) => error,
        };
        check_cancel(cancel)?;
        // A corrupt compressed member / CRC must not poison later requests.
        SNAPSHOTS.invalidate(self);
        Err(error)
    }

    fn tree(self: &Arc<Self>, directory: &str, cancel: &AtomicBool) -> Result<Value, String> {
        if !directory.is_empty() {
            safe_relative(directory)?;
        }
        let mut zip = self.zip.clone();
        let mut candidates = HashSet::new();
        for name in zip.file_names() {
            check_cancel(cancel)?;
            let path = &name[self.root.len()..];
            if let Some(dir) = path
                .strip_suffix("SKILL.md")
                .filter(|d| d.is_empty() || d.ends_with('/'))
            {
                if directory.is_empty() || dir.trim_end_matches('/') == directory {
                    candidates.insert(dir.to_owned());
                    if candidates.len() > 40 {
                        return Err("候选技能超过 40 个，请指定技能目录".into());
                    }
                }
            }
        }
        let mut tree = vec![];
        let mut total = 0u64;
        for (index, name) in self.zip.file_names().enumerate() {
            check_cancel(cancel)?;
            let path = name[self.root.len()..].trim_end_matches('/');
            if path.is_empty() || !candidates.iter().any(|dir| path.starts_with(dir)) {
                continue;
            }
            safe_relative(
                path.strip_prefix(directory)
                    .unwrap_or(path)
                    .trim_start_matches('/'),
            )?;
            let file = zip.by_index_raw(index).map_err(|e| {
                SNAPSHOTS.invalidate(self);
                e.to_string()
            })?;
            let mode = file.unix_mode().unwrap_or(0);
            if file.is_symlink() || !matches!(mode & 0o170000, 0 | 0o040000 | 0o100000) {
                return Err(format!("包内特殊文件不支持：{path}"));
            }
            if file.is_dir() {
                tree.push(json!({"type":"tree","path":path}));
                continue;
            }
            let size = file.size();
            total = total.checked_add(size).ok_or("源码大小溢出")?;
            if size > MAX_FILE || total > MAX_TOTAL * 2 {
                return Err("技能包超过预览大小限制".into());
            }
            drop(file);
            let bytes = self.read(index, size, cancel)?;
            tree.push(json!({
                "type": "blob",
                "mode": if mode & 0o111 != 0 { "100755" } else { "100644" },
                "sha": blob_id(&bytes),
                "path": path,
                "size": size,
            }));
        }
        Ok(json!({"tree":tree,"truncated":false}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

    fn fixture(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer.set_comment(COMMIT);
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, bytes) in files {
            writer
                .start_file(format!("repo-test/{name}"), options)
                .unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn offline_github() -> Github {
        let mut github = Github::new().unwrap();
        // Misconfigured downloads must never leave the machine in this test.
        github.client = reqwest::blocking::Client::builder()
            .proxy(reqwest::Proxy::all("http://127.0.0.1:0").unwrap())
            .timeout(Duration::from_millis(100))
            .build()
            .unwrap();
        github
    }

    #[test]
    fn two_skills_share_an_archive_across_preview_and_install_clients() {
        let repo = "Archive-Fixture/Two-Skills";
        let cancel = AtomicBool::new(false);
        let line = format!("{COMMIT} refs/heads/main\0symref=HEAD:refs/heads/main\n");
        let wire = format!("{:04x}{line}0000", line.len() + 4);
        REFS.get_or_load(repo.to_ascii_lowercase(), &cancel, || {
            Ok((Refs::parse(wire.as_bytes())?, wire.len()))
        })
        .unwrap();
        let bytes = fixture(&[
            ("one/SKILL.md", b"---\nname: First\n---\nInstructions"),
            (
                "two/SKILL.md",
                b"---\nname: Second\n---\nOther instructions",
            ),
            ("two/data/image.bin", b"\x00\xff\n"),
        ]);
        let key = snapshot_key(repo, COMMIT).unwrap();
        let snapshot = SNAPSHOTS
            .get_or_load(key, &cancel, || Snapshot::parse(bytes, COMMIT, &cancel))
            .unwrap();
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path().to_owned());
        let github = offline_github();
        let archive = Archive::discover(&github, repo, &cancel).unwrap();
        let source = Source {
            url: format!("https://github.com/{repo}"),
            reference: None,
            directory: None,
        };
        let view = store.inspect(&archive, source.clone(), &cancel).unwrap();
        assert_eq!(view.candidates.len(), 2);
        assert_eq!(view.commit, COMMIT);
        let pack = view.candidates.iter().find(|p| p.name == "Second").unwrap();
        let entry = pack
            .files
            .iter()
            .find(|f| f.path == "data/image.bin")
            .unwrap();
        let read =
            |repo: &str, commit: &str| cached_file(repo, commit, "two", entry, &cancel).unwrap();
        assert_eq!(
            read("archive-fixture/two-skills", &COMMIT.to_uppercase()).unwrap(),
            b"\x00\xff\n"
        );
        assert!(read("unrelated/repo", COMMIT).is_none());
        assert!(read(repo, &"a".repeat(40)).is_none());
        assert!(store.list().unwrap().is_empty());
        let installed = store
            .install(
                &offline_github(),
                &view.preview_id,
                &pack.id,
                "install",
                &cancel,
                |_| true,
            )
            .unwrap();
        let file = store
            .version_dir(&installed.package.id, COMMIT)
            .unwrap()
            .join("files/data/image.bin");
        assert_eq!(fs::read(file).unwrap(), b"\x00\xff\n");
        let only_one = Source {
            directory: Some("one".into()),
            ..source
        };
        let view = store.inspect(&archive, only_one, &cancel).unwrap();
        assert_eq!(view.candidates.len(), 1);
        assert_eq!(view.candidates[0].name, "First");
        assert!(Arc::ptr_eq(
            &snapshot,
            &fetch_snapshot(&github, repo, COMMIT, &cancel).unwrap()
        ));
    }

    #[test]
    fn corrupt_payload_is_evicted_and_cache_hits_still_validate_file_metadata() {
        let repo = "archive-fixture/corrupt";
        let cancel = AtomicBool::new(false);
        let key = snapshot_key(repo, COMMIT).unwrap();
        let payload = b"fixture instructions";
        let entry = FileEntry {
            path: "SKILL.md".into(),
            size: payload.len() as u64,
            blob: blob_id(payload),
            sha256: None,
        };
        let mut bytes = fixture(&[("SKILL.md", payload)]);
        let offset = bytes
            .windows(payload.len())
            .position(|s| s == payload)
            .unwrap();
        bytes[offset] ^= 1;
        SNAPSHOTS
            .get_or_load(key.clone(), &cancel, || {
                Snapshot::parse(bytes, COMMIT, &cancel)
            })
            .unwrap();
        let read = |entry: &FileEntry| cached_file(repo, COMMIT, "", entry, &cancel);
        assert!(read(&entry).is_err());
        assert!(read(&entry).unwrap().is_none());
        SNAPSHOTS
            .get_or_load(key, &cancel, || {
                Snapshot::parse(fixture(&[("SKILL.md", payload)]), COMMIT, &cancel)
            })
            .unwrap();
        assert!(read(&FileEntry {
            blob: "a".repeat(40),
            ..entry.clone()
        })
        .is_err());
        assert!(read(&FileEntry {
            size: entry.size + 1,
            ..entry.clone()
        })
        .is_err());
        assert!(read(&FileEntry {
            path: "../SKILL.md".into(),
            ..entry.clone()
        })
        .is_err());
        assert!(cached_file(repo, COMMIT, "..", &entry, &cancel).is_err());
        assert_eq!(read(&entry).unwrap().unwrap(), payload);
        cancel.store(true, Ordering::SeqCst);
        assert!(read(&entry).unwrap_err().contains("取消"));
    }

    #[test]
    fn rejects_incomplete_refs_and_wrong_archive_version() {
        assert!(Refs::parse(b"0002").is_err());
        assert!(Refs::parse(b"0015abcd").is_err());
        let cancel = AtomicBool::new(false);
        let bytes = fixture(&[("SKILL.md", b"hello")]);
        assert!(
            matches!(Snapshot::parse(bytes, &"a".repeat(40), &cancel), Err(e) if e.contains("提交号"))
        );
        assert!(Snapshot::parse(vec![1, 2, 3], COMMIT, &cancel).is_err());
        for path in [".gitmodules", "../secret", "skill/../../secret"] {
            assert!(Snapshot::parse(fixture(&[(path, b"bad")]), COMMIT, &cancel).is_err());
        }
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer.set_comment(COMMIT);
        writer
            .add_symlink("repo/SKILL.md", "target", SimpleFileOptions::default())
            .unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        let snapshot = Arc::new(Snapshot::parse(bytes, COMMIT, &cancel).unwrap().0);
        assert!(snapshot.tree("", &cancel).unwrap_err().contains("特殊文件"));
        assert!(snapshot
            .read(0, 6, &cancel)
            .unwrap_err()
            .contains("特殊文件"));
    }
    #[test]
    #[ignore = "one public GitHub archive then offline installs, isolated temporary store"]
    fn live_skills_product_design_archive() -> Result<(), String> {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path().to_owned());
        let repo = "972173242qqcom-sudo/product-design-sop-skills";
        let commit = "a76dbecab04daa028e09c8b0c0eb57ab7efe2e64";
        let cancel = AtomicBool::new(false);
        let github = Github::new()?;
        let archive = Archive::discover(&github, repo, &cancel)?;
        let source = Source {
            url: format!("https://github.com/{repo}"),
            reference: Some(commit.to_owned()),
            directory: None,
        };
        let preview = store.inspect(&archive, source.clone(), &cancel)?;
        assert_eq!(preview.candidates.len(), 10);
        let offline = offline_github();
        let mut files = 0;
        for pack in preview.candidates {
            let view = offline.inspect(
                &store,
                Source {
                    directory: Some(pack.directory.clone()),
                    ..source.clone()
                },
                &cancel,
            )?;
            assert_eq!(view.commit, commit);
            let installed = store.install(
                &offline,
                &view.preview_id,
                &pack.id,
                "install",
                &cancel,
                |_| true,
            )?;
            assert!(installed
                .package
                .files
                .iter()
                .all(|file| file.sha256.is_some()));
            files += installed.package.files.len();
            let text = store.read(&pack.id, commit, "SKILL.md", 0, 40_000)?;
            assert!(text["content"]
                .as_str()
                .is_some_and(|text| !text.is_empty()));
        }
        assert_eq!(store.list()?.len(), 10);
        assert_eq!(files, 43);
        Ok(())
    }

    #[test]
    #[ignore = "live public GitHub archive, preview only"]
    fn public_archive_preview() {
        let temp = tempfile::tempdir().unwrap();
        let github = Github::new().unwrap();
        let repo = "theneoai/awesome-skills";
        let cancel = AtomicBool::new(false);
        let archive = Archive::discover(&github, repo, &cancel).unwrap();
        let store = Store::new(temp.path().to_owned());
        let source = Source {
            url: format!("https://github.com/{repo}"),
            reference: Some("main".into()),
            directory: Some("skills/tool/design/blender-expert".into()),
        };
        let inspection = store.inspect(&archive, source, &cancel).unwrap();
        let pack = &inspection.candidates[0];
        println!(
            "{} {} {} files",
            pack.directory,
            pack.commit,
            pack.files.len()
        );
        assert!(pack.files.iter().any(|f| f.path == "SKILL.md"));
        assert!(store.list().unwrap().is_empty());
    }
}
