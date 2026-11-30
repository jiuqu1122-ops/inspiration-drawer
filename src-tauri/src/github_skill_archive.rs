//! Anonymous Git ref discovery and immutable source archives for public repositories.
use super::*;
use serde_json::json;
use std::io::Cursor;

const MAX_ARCHIVE: u64 = 48 * 1024 * 1024;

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
    let mut bytes = Vec::new();
    let mut reader = response.take(limit + 1);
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
    refs: Refs,
}
impl<'a> Archive<'a> {
    pub(super) fn discover(
        github: &'a Github,
        repo: &str,
        cancel: &AtomicBool,
    ) -> Result<Self, String> {
        let bytes = download(
            github,
            format!("https://github.com/{repo}.git/info/refs?service=git-upload-pack"),
            4 * 1024 * 1024,
            cancel,
        )?;
        Ok(Self {
            github,
            refs: Refs::parse(&bytes)?,
        })
    }
}
impl Remote for Archive<'_> {
    fn json(&self, _: &str, _: &AtomicBool) -> Result<Value, String> {
        Err("公开源码模式仅支持读取固定提交".into())
    }
    fn repository(&self, _: &str, _: &AtomicBool) -> Result<Value, String> {
        Ok(json!({"private":false,"default_branch":self.refs.default}))
    }
    fn resolve(&self, _: &str, reference: &str, _: &AtomicBool) -> Result<Value, String> {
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
        valid_commit(commit)?;
        let bytes = download(
            self.github,
            format!("https://codeload.github.com/{repo}/zip/{commit}"),
            MAX_ARCHIVE,
            cancel,
        )?;
        archive_tree(bytes, commit, directory, cancel)
    }
    fn file(
        &self,
        repo: &str,
        commit: &str,
        dir: &str,
        entry: &FileEntry,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, String> {
        self.github.file(repo, commit, dir, entry, cancel)
    }
}

fn archive_tree(
    bytes: Vec<u8>,
    commit: &str,
    directory: &str,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    let mut zip =
        zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("源码 ZIP 无效：{e}"))?;
    if zip.comment() != commit.as_bytes() {
        return Err("源码包提交号与所选版本不符".into());
    }
    if zip.len() > 65_000 {
        return Err("公开源码包文件数量过多".into());
    }
    let root = zip
        .file_names()
        .next()
        .and_then(|n| n.split('/').next())
        .ok_or("源码包为空")?
        .to_owned()
        + "/";
    let mut candidates = HashSet::new();
    for name in zip.file_names() {
        let path = name.strip_prefix(&root).ok_or("源码包根目录不一致")?;
        if path == ".gitmodules" {
            return Err("此仓库包含子模块，需在 API 额度恢复后检查完整文件树".into());
        }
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
    for index in 0..zip.len() {
        check_cancel(cancel)?;
        let file = zip.by_index_raw(index).map_err(|e| e.to_string())?;
        let path = file
            .name()
            .strip_prefix(&root)
            .ok_or("源码路径无效")?
            .trim_end_matches('/')
            .to_owned();
        if path.is_empty() || !candidates.iter().any(|dir| path.starts_with(dir)) {
            continue;
        }
        safe_relative(
            path.strip_prefix(directory)
                .unwrap_or(&path)
                .trim_start_matches('/'),
        )?;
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
        let mut bytes = Vec::new();
        zip.by_index(index)
            .map_err(|e| e.to_string())?
            .take(size + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 != size {
            return Err("源码文件大小不符".into());
        }
        tree.push(json!({"type":"blob","mode":if mode&0o111!=0 {"100755"}else{"100644"},"sha":blob_id(&bytes),"path":path,"size":size}));
    }
    Ok(json!({"tree":tree,"truncated":false}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_incomplete_refs_and_wrong_archive_version() {
        assert!(Refs::parse(b"0002").is_err());
        assert!(Refs::parse(b"0015abcd").is_err());
        let writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let bytes = writer.finish().unwrap().into_inner();
        assert!(archive_tree(bytes, "deadbeef", "", &AtomicBool::new(false))
            .unwrap_err()
            .contains("提交号"));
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
