//! Native capability shared by DSH spawn/fork and the concurrent team scheduler.
//! Only an authenticated child wallet receipt can supply operations. The worker
//! receives their results for the SDK tool loop, never an ambient filesystem grant.
use super::{
    assistant_message, check_receipt, AgentOpenAiChatRequest, AgentOpenAiChatResult, BAD_FRAME,
};
use crate::commands::chat_files::preview::paths;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
};

pub(super) const MAX_STEPS: usize = 5; // Four tool batches and a final answer.
const NAME: &str = "child_workspace";
const BLOCKED: &str =
    "Unavailable project path. Use a regular UTF-8 project file or directory and a relative path.";
const MAX_DRAFT: usize = 24 * 1024;
const MAX_TEXT: u64 = 512 * 1024;

pub(super) fn definition(readable: bool) -> Value {
    let (operations, scope) = if readable {
        (json!(["list","find","read","draft"]), "List project directories, find filenames or literal text recursively (query), or read a UTF-8 file from startLine (1-based).")
    } else {
        (json!(["draft"]), "This task has no bound readable project.")
    };
    json!({"name":NAME,"description":format!("{scope} Use draft with a relative path and content to propose a file. Drafts are isolated in memory and returned to the parent for review. No actual writes or commands."),
        "parameters":{"type":"object","additionalProperties":false,"required":["operation","path"],
        "properties":{"operation":{"type":"string","enum":operations},"path":{"type":"string","description":"Project-relative path. Use . for root."},
        "startLine":{"type":"integer","minimum":1},"query":{"type":"string"},"content":{"type":"string"}}}})
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    operation: String,
    path: String,
    start_line: Option<usize>,
    query: Option<String>,
    content: Option<String>,
}

#[derive(Default)]
pub(super) struct Work {
    pub(super) step: usize,
    history: Vec<Value>,
    ids: HashSet<String>,
    drafts: BTreeMap<String, String>,
    offered: HashSet<String>,
    supplied: BTreeMap<String, String>,
    can_read: bool,
}

impl Work {
    pub(super) fn prepare(
        &mut self,
        request: &mut AgentOpenAiChatRequest,
        parent: &AgentOpenAiChatRequest,
        root: Option<&Path>,
        budget: bool,
    ) -> Result<(), String> {
        self.step += 1;
        if self.step > MAX_STEPS {
            return Err(BAD_FRAME.into());
        }
        self.offered.clear();
        let operations = request
            .tools
            .iter()
            .find(|t| t["function"]["name"] == "local_project")
            .and_then(|t| {
                t["function"]["parameters"]["properties"]["operation"]["enum"].as_array()
            });
        let allowed = request.usage_context.as_deref() == Some("chat") && operations.is_some();
        self.can_read = operations.is_some_and(|ops| {
            ops.iter().any(|op| op == "read") && ops.iter().any(|op| op == "list")
        });
        request.tools.clear();
        request.tool_choice = None;
        request.stream = false;
        request.original_task_reconciliation = None;
        request.task_events = None;
        if allowed && self.step < MAX_STEPS && budget {
            if self.step == 1 && self.can_read && root.is_none() {
                self.supplied = supplied_files(&parent.messages);
            }
            let mut tool =
                definition(self.can_read && (root.is_some() || !self.supplied.is_empty()));
            if !self.supplied.is_empty() {
                tool["description"]=json!(format!("Only inspect in-memory snapshots of files read or written earlier in this turn. Snapshots may be stale. No filesystem access. {}",tool["description"].as_str().unwrap_or_default()));
            }
            request
                .tools
                .push(json!({"type":"function","function":tool}));
            self.offered.insert(NAME.into());
        }
        request.messages.extend_from_slice(&self.history);
        Ok(())
    }

    // The full tool exchange is ephemeral. Only this exact grant, never a later
    // send_message under possibly different permissions, receives its history.
    pub(super) fn accept(
        &mut self,
        result: &AgentOpenAiChatResult,
        root: Option<&Path>,
    ) -> Result<Vec<Value>, String> {
        if result.content.len() > 32 * 1024 {
            return Err("子任务返回正文超过 32 KiB".into());
        }
        check_receipt(result, &self.offered, &mut self.ids)?;
        let mut receipts = Vec::new();
        if result.tool_calls.is_empty() {
            return Ok(receipts);
        }
        if result.tool_calls.len() > 16 {
            return Err("子任务单轮工具数量超限".into());
        }
        self.history.push(assistant_message(result));
        for (index, call) in result.tool_calls.iter().enumerate() {
            let output = if index >= 4 {
                Err("Only four operations per step. This operation was skipped.")
            } else {
                self.execute(&call.arguments, root)
            }
            .unwrap_or_else(|error| json!({"error":error}));
            let text = output.to_string();
            self.history
                .push(json!({"role":"tool","tool_call_id":call.id,"content":text}));
            receipts.push(json!({"id":call.id, "text":text}));
        }
        Ok(receipts)
    }

    pub(super) fn drafts(&self) -> Option<Value> {
        (!self.drafts.is_empty()).then(|| json!(self.drafts))
    }

    fn execute(&mut self, arguments: &str, root: Option<&Path>) -> Result<Value, &'static str> {
        let args: Args =
            serde_json::from_str(arguments).map_err(|_| "Invalid child workspace arguments.")?;
        if !self.can_read && args.operation != "draft" {
            return Err(BLOCKED);
        }
        let key = args.path.replace('\\', "/");
        if matches!(args.operation.as_str(), "list" | "find") {
            let start = if key == "." {
                PathBuf::new()
            } else {
                relative(&key)?
            };
            let query = if args.operation == "find" {
                Some(
                    args.query
                        .filter(|s| !s.is_empty() && s.len() <= 128)
                        .ok_or("Specify a short literal query.")?,
                )
            } else {
                None
            };
            if let Some(root) = root {
                return entries(root, start, query.as_deref());
            }
            if self.supplied.is_empty() {
                return Err(BLOCKED);
            }
            let matches: Vec<_> = self
                .supplied
                .iter()
                .filter(|(path, text)| {
                    Path::new(path.as_str()).starts_with(&start)
                        && query
                            .as_ref()
                            .is_none_or(|q| path.contains(q) || text.contains(q))
                })
                .map(|(path, _)| path)
                .collect();
            return Ok(json!({"source":"earlier parent snapshots","paths":matches}));
        }
        let path = relative(&key)?;
        match args.operation.as_str() {
            "draft" => {
                let content = args
                    .content
                    .ok_or("Provide content for the proposed file.")?;
                if content.is_empty() || content.contains('\0') || content.len() > MAX_DRAFT {
                    return Err("Provide a nonempty text draft up to 24 KiB.");
                }
                let mut drafts = self.drafts.clone();
                drafts.insert(key.clone(), content);
                if drafts.len() > 8 || json!(drafts).to_string().len() > MAX_DRAFT {
                    return Err("Drafts may total 24 KiB over up to eight paths.");
                }
                self.drafts = drafts;
                Ok(json!({"draft":key,"written":false,"status":"proposed for parent review"}))
            }
            "read" => {
                let text = match root {
                    Some(root) => read(root, &path)?,
                    None => self.supplied.get(&key).ok_or(BLOCKED)?.clone(),
                };
                let start = args.start_line.unwrap_or(1).clamp(1, MAX_TEXT as usize);
                let mut lines = text.lines().skip(start - 1).peekable();
                let mut content = String::new();
                let mut line = start;
                while let Some(next) = lines.peek() {
                    if content.len() + next.len() + 1 > 8192 || line - start >= 160 {
                        break;
                    }
                    content.push_str(lines.next().unwrap());
                    content.push('\n');
                    line += 1;
                }
                if lines.peek().is_some() && line == start {
                    return Err("This line exceeds 8 KiB. Use find or choose another startLine.");
                }
                Ok(
                    json!({"path":key,"startLine":start,"content":content,"nextLine":lines.peek().is_some().then_some(line)}),
                )
            }
            _ => Err("Unsupported operation. No command or file modification was performed."),
        }
    }
}

// With Full permissions but no bound project, the parent's cwd is the home
// directory. Never grant that directory. Reuse only text already present in
// this run's native tool exchanges, never the old conversation or raw history.
fn supplied_files(messages: &[Value]) -> BTreeMap<String, String> {
    let mut files = BTreeMap::new();
    let mut remaining = MAX_TEXT as usize;
    for (i, row) in messages.iter().enumerate() {
        if row["role"] != "assistant" {
            continue;
        }
        for (j, call) in row["tool_calls"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            if call["function"]["name"] != "local_project" {
                continue;
            }
            let Some(reply) = messages
                .get(i + j + 1)
                .filter(|reply| reply["role"] == "tool" && reply["tool_call_id"] == call["id"])
            else {
                continue;
            };
            let Ok(args) =
                serde_json::from_str::<Value>(call["function"]["arguments"].as_str().unwrap_or(""))
            else {
                continue;
            };
            let Ok(output) = serde_json::from_str::<Value>(reply["content"].as_str().unwrap_or(""))
            else {
                continue;
            };
            let Some(path) = args["path"].as_str().filter(|path| {
                relative(path).is_ok() && output["path"] == *path && output["version"].is_string()
            }) else {
                continue;
            };
            let key = path.replace('\\', "/");
            files.remove(&key);
            let text = match args["operation"].as_str() {
                Some("read")
                    if args["offset"].as_u64().unwrap_or(0) == 0
                        && output["truncated"] == false =>
                {
                    output["content"].as_str()
                }
                Some("write") => args["content"].as_str(),
                _ => None,
            };
            if let Some(text) = text.filter(|s| s.len() <= remaining && files.len() < 24) {
                remaining -= text.len();
                files.insert(key, text.to_owned());
            }
        }
    }
    files
}

fn relative(input: &str) -> Result<PathBuf, &'static str> {
    let path = paths::relative(input).map_err(|_| BLOCKED)?;
    for part in path.iter() {
        let s = part.to_string_lossy().to_ascii_lowercase();
        if s.starts_with('.')
            || s.contains('~')
            || s.contains("credential")
            || s.contains("secret")
            || matches!(
                s.as_str(),
                "appdata"
                    | "node_modules"
                    | "target"
                    | "dsh-runtime-v2"
                    | "id_rsa"
                    | "id_ed25519"
                    | "desktop.ini"
            )
            || [
                ".pem",
                ".key",
                ".pfx",
                ".kdbx",
                ".keystore",
                ".env",
                ".p12",
                ".sqlite3",
                ".db",
            ]
            .iter()
            .any(|ext| s.ends_with(ext))
        {
            return Err(BLOCKED);
        }
    }
    Ok(path)
}

fn read(root: &Path, path: &Path) -> Result<String, &'static str> {
    let bytes = paths::snapshot(&root.join(path), MAX_TEXT).map_err(|_| BLOCKED)?;
    if bytes.contains(&0) {
        return Err(BLOCKED);
    }
    String::from_utf8(bytes).map_err(|_| BLOCKED)
}

fn entries(root: &Path, start: PathBuf, query: Option<&str>) -> Result<Value, &'static str> {
    let mut queue = VecDeque::from([start]);
    let mut found = Vec::new();
    let mut scanned = 0;
    let mut size = 0;
    let mut reads = 0;
    let mut partial = false;
    'walk: while let Some(rel) = queue.pop_front() {
        let dir = root.join(&rel);
        let Ok(_held) = paths::lock_directories(&dir, false) else {
            if scanned == 0 {
                return Err(BLOCKED);
            }
            continue;
        };
        for entry in fs::read_dir(dir).map_err(|_| BLOCKED)?.flatten() {
            scanned += 1;
            if scanned > 512 || found.len() >= 80 || size >= 8192 {
                partial = true;
                break 'walk;
            }
            let Some(key) = rel
                .join(entry.file_name())
                .to_str()
                .map(|s| s.replace('\\', "/"))
            else {
                continue;
            };
            let Ok(path) = relative(&key) else {
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if !kind.is_file() && !kind.is_dir() {
                continue;
            }
            let mut row = json!({"path":key,"directory":kind.is_dir()});
            if let Some(q) = query {
                if kind.is_dir() {
                    queue.push_back(path.clone());
                }
                if !key.to_lowercase().contains(&q.to_lowercase()) {
                    if kind.is_dir() {
                        continue;
                    }
                    if reads >= 64 {
                        partial = true;
                        continue;
                    }
                    reads += 1;
                    let Ok(text) = read(root, &path) else {
                        continue;
                    };
                    let Some((n, line)) = text.lines().enumerate().find(|(_, s)| s.contains(q))
                    else {
                        continue;
                    };
                    row["line"] = json!(n + 1);
                    row["preview"] = json!(line.chars().take(200).collect::<String>());
                }
            }
            size += row.to_string().len();
            found.push(row);
        }
    }
    Ok(json!({"entries":found,"partial":partial}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parent(ops: Value) -> AgentOpenAiChatRequest {
        serde_json::from_value(json!({"requestId":"run-parent","model":"wallet-model","messages":[{"role":"user","content":"project task"}],
            "tools":[{"type":"function","function":{"name":"local_project","parameters":{"properties":{"operation":{"enum":ops}}}}},
            {"type":"function","function":{"name":"subagent"}}],"stream":false,"usageContext":"chat"})).unwrap()
    }
    fn result(call: &str, name: &str, args: Value) -> AgentOpenAiChatResult {
        serde_json::from_value(json!({"requestId":"run-parent.dsh-r-child-1","content":"","reasoning":"","finishReason":"tool_calls",
            "toolCalls":[{"name":name,"id":call,"arguments":args.to_string()}]})).unwrap()
    }
    #[test]
    fn no_permission_expansion_repeated_ids_or_nested_delegation() {
        let parent = parent(json!(["list"]));
        let mut work = Work::default();
        let mut request = parent.clone();
        work.prepare(&mut request, &parent, Some(Path::new("project")), true)
            .unwrap();
        assert_eq!(request.tools.len(), 1);
        assert_eq!(
            request.tools[0]["function"]["parameters"]["properties"]["operation"]["enum"],
            json!(["draft"])
        );
        let read = result(
            "bad",
            "child_workspace",
            json!({"operation":"read","path":"file.rs"}),
        );
        assert!(work.accept(&read, None).unwrap()[0]["text"]
            .as_str()
            .unwrap()
            .contains("Unavailable"));
        assert!(work.accept(&read, None).is_err());
        for name in [
            "subagent",
            "run_command",
            "local_project",
            "send_message",
            "delegate_team",
        ] {
            assert!(work
                .accept(&result("other", name, json!({})), None)
                .is_err());
        }
        let mut request = parent.clone();
        work.prepare(&mut request, &parent, None, false).unwrap();
        assert!(request.tools.is_empty());
        assert!(work
            .accept(
                &result(
                    "draft",
                    "child_workspace",
                    json!({"operation":"draft","path":"x","content":"x"})
                ),
                None
            )
            .is_err());
        assert!(work.drafts().is_none());
    }
    #[test]
    fn full_unbound_scope_only_offers_this_runs_native_text_snapshots() {
        let mut parent = parent(json!(["list", "read", "write", "run"]));
        let path = "src/example.py";
        parent.messages.push(json!({"role":"assistant","tool_calls":[{"id":"p","function":{"name":"local_project",
            "arguments":json!({"operation":"write","path":path,"content":"snapshot only"}).to_string()}}]}));
        parent.messages.push(json!({"role":"tool","tool_call_id":"p","content":json!({"path":path,"operation":"create","version":"v1"}).to_string()}));
        let mut work = Work::default();
        let mut request = parent.clone();
        work.prepare(&mut request, &parent, None, true).unwrap();
        let read = |key: &str| json!({"operation":"read","path":key}).to_string();
        assert_eq!(
            work.execute(&read(path), None).unwrap()["content"],
            "snapshot only\n"
        );
        assert!(work.execute(&read("unseen.txt"), None).is_err());
        assert!(work.execute(&read("../src/example.py"), None).is_err());
        assert_eq!(
            work.execute(
                &json!({"operation":"find","path":".","query":"snapshot"}).to_string(),
                None
            )
            .unwrap()["paths"],
            json!([path])
        );
        parent.messages[2]["tool_call_id"] = json!("other");
        assert!(supplied_files(&parent.messages).is_empty());
    }
    #[cfg(windows)]
    #[test]
    fn child_workspace_rejects_links_hidden_paths_secrets_and_excessive_drafts() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        let mut work = Work {
            can_read: true,
            ..Default::default()
        };
        fs::write(root.join("test.txt"), "valid").unwrap();
        fs::write(root.join(".env"), "hidden").unwrap();
        fs::hard_link(root.join(".env"), root.join("link.txt")).unwrap();
        let read = |key: &str| json!({"operation":"read","path":key}).to_string();
        assert_eq!(
            work.execute(&read("test.txt"), Some(root)).unwrap()["content"],
            "valid\n"
        );
        for path in [
            "..",
            ".env",
            "C:\\Windows\\x",
            "\\\\host\\share",
            "a:b",
            "link.txt",
            "secrets.txt",
            "x/.ssh/key",
            "AppData/foo.txt",
        ] {
            assert!(work.execute(&read(path), Some(root)).is_err());
        }
        assert!(work
            .execute(
                &json!({"operation":"draft","path":"test.txt","content":"x".repeat(24*1024+1)})
                    .to_string(),
                Some(root)
            )
            .is_err());
        assert_eq!(fs::read_to_string(root.join("test.txt")).unwrap(), "valid");
        assert!(work.drafts().is_none());
    }
}
