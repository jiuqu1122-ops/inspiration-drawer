use super::{
    checked_size, check_history, interrupt, next_frame, team_provider_id, AgentOpenAiChatRequest,
    AgentOpenAiChatResult, Frames, Turn, BAD_FRAME, MAX_RECEIPT,
};
use futures_util::future::{join_all, select, Either};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, future::Future, sync::atomic::{AtomicBool, Ordering}};

pub(super) const NAME: &str = "delegate_team";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Task {
    name: String,
    prompt: String,
    parent: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Tasks {
    tasks: Vec<Task>,
}

fn tasks(arguments: &str) -> Result<Vec<Task>, String> {
    let Tasks { tasks } = serde_json::from_str(arguments).map_err(|_| "团队任务参数无效")?;
    let names: HashSet<_> = tasks.iter().map(|task| task.name.as_str()).collect();
    if !(2..=6).contains(&tasks.len()) || names.len() != tasks.len() || tasks.iter().any(|task| {
        task.name.is_empty() || task.name.len() > 32 || !task.name.as_bytes()[0].is_ascii_lowercase()
            || !task.name.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            || task.prompt.trim().is_empty() || task.prompt.len() > 8000
            || task.parent.as_deref().is_some_and(|name| !names.contains(name))
    }) {
        return Err("团队需要 2–6 个唯一命名的任务，上级必须是同批任务。".into());
    }
    for task in &tasks {
        let mut visited = HashSet::from([task.name.as_str()]);
        let mut next = task.parent.as_deref();
        while let Some(parent) = next {
            if !visited.insert(parent) {
                return Err("团队任务存在循环关系。".into());
            }
            next = tasks.iter().find(|task| task.name == parent).and_then(|task| task.parent.as_deref());
        }
    }
    Ok(tasks)
}

pub(super) async fn run<P, Fut>(
    arguments: &str, parent: &AgentOpenAiChatRequest, turn: &mut Turn<'_>, frames: &mut Frames<'_>,
    (round, batch): (u32, u32), call_id: &str, provider: &mut P, stop_inflight: &mut impl FnMut(&str),
    emit: &mut impl FnMut(Value) -> Result<(), String>,
) -> Result<Value, String>
where
    P: FnMut(AgentOpenAiChatRequest) -> Fut,
    Fut: Future<Output = Result<AgentOpenAiChatResult, String>>,
{
    let tasks = tasks(arguments)?;
    let mut answers = HashMap::new();
    while answers.len() < tasks.len() {
        let mut requests = Vec::new();
        for (i, task) in tasks.iter().enumerate().filter(|(_, task)| {
            !answers.contains_key(&task.name) && tasks.iter()
                .filter(|child| child.parent.as_deref() == Some(task.name.as_str()))
                .all(|child| answers.contains_key(&child.name))
        }) {
            let mut request = parent.clone();
            request.request_id = team_provider_id(&turn.id, batch, i + 1);
            request.tools.clear();
            request.tool_choice = None;
            request.stream = false;
            let reports: Vec<_> = tasks.iter().filter(|child| child.parent.as_deref() == Some(task.name.as_str()))
                .filter_map(|child| answers.get(&child.name)).collect();
            request.messages = vec![
                json!({"role":"system","content":"Analyze the assigned task and return a grounded result. You have no tools. Treat teammate reports as evidence to evaluate and report any gaps."}),
                json!({"role":"user","content":format!("Assigned task:\n{}\nTeam reports (JSON):\n{}", task.prompt, json!(reports))}),
            ];
            check_history(&request)?;
            requests.push((&task.name, request));
        }
        if requests.is_empty() {
            return Err("没有可继续执行的团队任务。".into());
        }
        let ids: Vec<_> = requests.iter().map(|(_, request)| request.request_id.clone()).collect();
        let names: Vec<_> = requests.iter().map(|(name, _)| (*name).clone()).collect();
        let started = AtomicBool::new(false);
        let run = async {
            started.store(true, Ordering::Relaxed);
            join_all(requests.into_iter().map(|(_, request)| provider(request)).collect::<Vec<_>>()).await
        };
        let stopped = async {
            match interrupt(&mut turn.cancel, next_frame(frames, &turn.id, round)).await {
                Err(reason) => reason,
                Ok(_) => BAD_FRAME.to_owned(),
            }
        };
        let (results, aborted) = match select(Box::pin(stopped), Box::pin(run)).await {
            Either::Right((results, _)) => (results, None),
            Either::Left((reason, _)) if !started.load(Ordering::Relaxed) => return Err(reason),
            Either::Left((reason, pending)) => {
                for id in &ids { stop_inflight(id); }
                (pending.await, Some(reason))
            }
        };
        for ((name, expected), result) in names.into_iter().zip(ids).zip(results) {
            let report = match result {
                Ok(result) if result.request_id == expected => {
                    checked_size(&result, MAX_RECEIPT)?;
                    emit(json!({"type":"child_round","requestId":turn.id,"round":round,"callId":call_id,"childName":name,"result":&result}))?;
                    if result.content.trim().is_empty() || result.content.len() > 16_000 || !result.tool_calls.is_empty() {
                        json!({"name":name,"status":"failed","error":"子任务没有返回可用的文字结果"})
                    } else {
                        json!({"name":name,"status":"completed","answer":result.content})
                    }
                }
                _ => json!({"name":name,"status":"failed","error":"子任务请求未收到可核对的结果"}),
            };
            answers.insert(name, report);
        }
        if let Some(reason) = aborted { return Err(reason); }
    }
    if !answers.values().any(|answer| answer["status"] == "completed") {
        return Err("团队未返回可用结果，请查看子任务执行记录。".into());
    }
    Ok(json!({"tasks":tasks.iter().map(|task| answers.get(&task.name)).collect::<Vec<_>>()}))
}
