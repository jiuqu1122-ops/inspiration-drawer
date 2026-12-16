//! Query the original authenticated task. This module never creates or cancels a task.
use super::{validate_wallet_token_account_key, OriginalTaskReconciliationSlot, WalletTaskPollError, WalletTaskStatus};
use serde_json::Value;
use std::{future::Future, time::Duration};

pub(super) const LIMIT: u32 = 6;

fn uncertain_failure(code: &str) -> bool {
    // The wallet marks a lost worker terminal locally even when its provider
    // request could already have been accepted.
    matches!(code, "UPSTREAM_RESULT_UNKNOWN" | "agent_upstream_result_unknown" | "WORKER_LOST")
}

pub(super) fn unknown(task: &WalletTaskStatus) -> bool {
    task.status == "failed" && task.error.as_ref().is_some_and(|error| uncertain_failure(&error.code))
}

pub(super) fn unknown_event(event: &Value) -> bool {
    event["type"] == "task.failed" && event["payload"]["error"]["code"].as_str().is_some_and(uncertain_failure)
}

#[derive(Clone, Copy)]
pub(super) struct Policy {
    pub base_delay: Duration,
    pub total: Duration,
    pub request_timeout: Duration,
}
impl Default for Policy {
    fn default() -> Self {
        Self { base_delay: Duration::from_millis(500), total: Duration::from_secs(30), request_timeout: Duration::from_secs(2) }
    }
}

#[derive(Default)]
pub(super) struct Budget {
    pub queries: u32,
    pub exhausted: bool,
    deadline: Option<tokio::time::Instant>,
}

/// The same Native recovery ownership must cross a legacy SSE-to-poll handoff.
/// Do not create a fresh budget or silently discard the proof destination.
pub(super) struct PollingRecovery<'a> {
    pub budget: &'a mut Budget,
    pub reconciliation: Option<&'a OriginalTaskReconciliationSlot>,
}

pub(super) async fn legacy_fallback<'a,T,F,Fut>(
    status: reqwest::StatusCode, recovery: PollingRecovery<'a>, poll: F,
) -> Result<Option<T>,WalletTaskPollError>
where F: FnOnce(PollingRecovery<'a>) -> Fut, Fut: Future<Output=Result<T,WalletTaskPollError>> {
    if matches!(status,reqwest::StatusCode::NOT_FOUND|reqwest::StatusCode::METHOD_NOT_ALLOWED|reqwest::StatusCode::CONFLICT|reqwest::StatusCode::GONE) {
        poll(recovery).await.map(Some)
    } else {Ok(None)}
}

pub(super) async fn recover_with_proof<T,TFut>(
    client: &reqwest::Client, endpoint: &str, original_token: &str,
    task_id: &str, request_id: &str, expected_account_key: Option<&str>,
    recovery: PollingRecovery<'_>, token: T, cancelled: impl Fn() -> bool,
    progress: impl Fn(u32), policy: Policy,
) -> Result<WalletTaskStatus,WalletTaskPollError>
where T: FnMut() -> TFut, TFut: Future<Output=Result<String,String>> {
    let result=recover(client,endpoint,original_token,task_id,request_id,expected_account_key,
        recovery.budget,token,cancelled,progress,policy).await;
    if recovery.budget.exhausted && recovery.budget.queries==LIMIT && result.is_err() {
        super::record_original_task_reconciliation(recovery.reconciliation,original_token,request_id,task_id,
            recovery.budget.queries,"exhausted");
    }
    result
}

fn exhausted(queries: u32) -> WalletTaskPollError {
    WalletTaskPollError::recoverable(format!(
        "UPSTREAM_RESULT_UNKNOWN: 已查询原任务{queries}次，结果仍未确认；原任务记录已保留。"))
}

async fn checked<F: Future>(future: F, deadline: tokio::time::Instant,
    cancelled: &impl Fn() -> bool) -> Result<F::Output, WalletTaskPollError> {
    tokio::pin!(future);
    loop {
        if cancelled() { return Err(WalletTaskPollError::recoverable("Agent 请求已取消；原任务记录已保留")); }
        let left=deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {return Err(WalletTaskPollError::recoverable("UPSTREAM_RESULT_UNKNOWN: 查询原任务已达到时间上限，结果仍未确认；原任务记录已保留"));}
        if let Ok(output)=tokio::time::timeout(left.min(Duration::from_millis(50)),&mut future).await {
            if cancelled() {return Err(WalletTaskPollError::recoverable("Agent 请求已取消；原任务记录已保留"));}
            return Ok(output);
        }
    }
}

/// Every call uses this same task URL and a freshly checked token. A running
/// snapshot returns to the existing transport; only the original final result
/// can satisfy this request. Unknown and unavailable snapshots consume budget.
pub(super) async fn recover<T, TFut>(
    client: &reqwest::Client, endpoint: &str, original_token: &str,
    task_id: &str, request_id: &str, expected_account_key: Option<&str>,
    budget: &mut Budget, mut token: T, cancelled: impl Fn() -> bool,
    progress: impl Fn(u32), policy: Policy,
) -> Result<WalletTaskStatus, WalletTaskPollError>
where T: FnMut() -> TFut, TFut: Future<Output = Result<String, String>> {
    let deadline = *budget.deadline.get_or_insert_with(|| tokio::time::Instant::now() + policy.total);
    while budget.queries < LIMIT {
        if budget.queries > 0 {
            let multiplier = 1u32 << (budget.queries - 1).min(4);
            checked(tokio::time::sleep(policy.base_delay * multiplier), deadline, &cancelled).await?;
        }
        let access_token = checked(token(), deadline, &cancelled).await?
            .map_err(WalletTaskPollError::recoverable)?;
        validate_wallet_token_account_key(&access_token, expected_account_key).map_err(WalletTaskPollError::recoverable)?;
        if !same_account(original_token, &access_token) {
            return Err(WalletTaskPollError::recoverable("钱包账户已切换；停止查询，原任务记录已保留"));
        }
        budget.queries += 1;
        progress(budget.queries);
        let lookup = async {
            let response = client.get(endpoint).bearer_auth(&access_token)
                .timeout(policy.request_timeout).send().await?;
            let status = response.status();
            let value = response.json::<Value>().await;
            Ok::<_,reqwest::Error>((status,value))
        };
        let response = checked(lookup, deadline, &cancelled).await?;
        // An account switch while awaiting HTTP must not deliver its receipt.
        let current = checked(token(), deadline, &cancelled).await?
            .map_err(WalletTaskPollError::recoverable)?;
        validate_wallet_token_account_key(&current, expected_account_key).map_err(WalletTaskPollError::recoverable)?;
        if !same_account(original_token, &current) {
            return Err(WalletTaskPollError::recoverable("钱包账户已切换；停止接收原任务回执，记录已保留"));
        }
        let Ok((status, value)) = response else {continue;};
        if matches!(status,reqwest::StatusCode::UNAUTHORIZED|reqwest::StatusCode::FORBIDDEN) {
            return Err(WalletTaskPollError::recoverable(format!("查询原任务 HTTP {status}；请恢复原账户登录，任务记录已保留")));
        }
        let Ok(value) = value else {continue;};
        if !status.is_success() {continue;}
        let Ok(task) = serde_json::from_value::<WalletTaskStatus>(value) else {continue;};
        if task.task_id != task_id || task.request_id.as_deref().is_some_and(|actual|actual != request_id) {
            return Err(WalletTaskPollError::recoverable("后台回执与原任务不匹配；原任务记录已保留"));
        }
        if unknown(&task) {continue;}
        if task.status == "succeeded" && task.result.as_ref().is_none_or(Value::is_null) {continue;}
        if !matches!(task.status.as_str(),"queued"|"running"|"succeeded"|"failed"|"cancelled") {continue;}
        if matches!(task.status.as_str(),"queued"|"running") {budget.deadline=None;}
        return Ok(task);
    }
    budget.exhausted=true;
    Err(exhausted(budget.queries))
}

fn same_account(original: &str, current: &str) -> bool {
    match (crate::commands::license::cloud_account_subject(original),crate::commands::license::cloud_account_subject(current)) {
        (Some(a),Some(b)) => a == b,
        _ => original == current, // Older opaque tokens may only retain the exact original credential.
    }
}

// The Windows test host also probes new 127.0.0.1 listeners. Isolate these
// fixtures on another loopback address so every connection remains countable.
#[cfg(test)]
pub(crate) const FIXTURE_BIND: &str = if cfg!(windows) { "127.0.0.2:0" } else { "127.0.0.1:0" };

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::json;
    use sha2::Digest;
    use std::{io::{Read,Write},net::TcpListener,sync::{Arc,Mutex,atomic::{AtomicBool,AtomicUsize,Ordering}},thread};

    fn token(subject: &str) -> String {
        format!("fixture.{}.signature",base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({"sub":subject})).unwrap()))
    }
    fn snapshot(status: &str) -> Value {
        json!({"taskId":"original","requestId":"same-request","status":status,
            "result":if status=="succeeded" {json!({"choices":[{"message":{"content":"original complete"},"finish_reason":"stop"}],"usage":{"walletCharge":{"requestId":"same-request","credits":"3"}}})} else {Value::Null},
            "error":if status=="failed" {json!({"code":"UPSTREAM_RESULT_UNKNOWN","message":"original uncertain"})} else {Value::Null}})
    }
    fn read(stream: &mut std::net::TcpStream) -> String {
        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();let mut bytes=Vec::new();
        loop {
            let mut block=[0;4096];let count=stream.read(&mut block).unwrap();assert!(count>0);
            bytes.extend_from_slice(&block[..count]);
            if let Some(head)=bytes.windows(4).position(|value|value==b"\r\n\r\n").map(|n|n+4) {
                let len=String::from_utf8_lossy(&bytes[..head]).lines().find_map(|line| {
                    let (key,value)=line.split_once(':')?;
                    key.eq_ignore_ascii_case("content-length").then(||value.trim().parse::<usize>().unwrap())
                }).unwrap_or(0);
                if bytes.len()>=head+len {return String::from_utf8(bytes).unwrap();}
            }
        }
    }
    fn origin(responses: Vec<(String,String)>, on_get: Option<Arc<AtomicBool>>) ->
        (String,Arc<Mutex<Vec<String>>>,thread::JoinHandle<()>) {
        origin_statuses(responses.into_iter().map(|(kind,body)|(kind,200,body)).collect(),on_get)
    }
    fn origin_statuses(responses: Vec<(String,u16,String)>, on_get: Option<Arc<AtomicBool>>) ->
        (String,Arc<Mutex<Vec<String>>>,thread::JoinHandle<()>) {
        let listener=TcpListener::bind(FIXTURE_BIND).unwrap();let endpoint=format!("http://{}/tasks",listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();let seen=Arc::new(Mutex::new(Vec::new()));let captured=seen.clone();
        let worker=thread::spawn(move || {
            for (kind,status,body) in responses {
                let deadline=std::time::Instant::now()+Duration::from_secs(3);
                let mut stream=loop {
                    match listener.accept() {
                        Ok((stream,_))=>break stream,
                        Err(error) if error.kind()==std::io::ErrorKind::WouldBlock=>{
                            assert!(std::time::Instant::now()<deadline,"missing fixture request");thread::sleep(Duration::from_millis(2));
                        },Err(error)=>panic!("{error}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                let request=read(&mut stream);assert!(request.starts_with(&kind),"unexpected request method/path");
                captured.lock().unwrap().push(request);
                if kind.starts_with("GET ") {if let Some(stop)=&on_get {stop.store(true,Ordering::SeqCst);}}
                let content_type=if kind.contains("/events ") {"text/event-stream"} else {"application/json"};
                write!(stream,"HTTP/1.1 {status} fixture\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
            // No replacement POST, DELETE or unexpected extra query may follow.
            thread::sleep(Duration::from_millis(40));assert!(listener.accept().is_err());
        });(endpoint,seen,worker)
    }
    fn fixture(values:Vec<Value>,on_get:Option<Arc<AtomicBool>>) ->(String,Arc<Mutex<Vec<String>>>,thread::JoinHandle<()>) {
        let mut responses=vec![("POST /tasks HTTP/1.1".into(),json!({"taskId":"original","status":"running"}).to_string())];
        responses.extend(values.into_iter().map(|value|("GET /tasks/original HTTP/1.1".into(),value.to_string())));
        origin(responses,on_get)
    }
    fn policy() -> Policy {Policy{base_delay:Duration::from_millis(1),total:Duration::from_secs(2),request_timeout:Duration::from_secs(1)}}
    fn run<T>(future:impl Future<Output=T>)->T {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(future)
    }
    async fn submit(client:&reqwest::Client,endpoint:&str,token:&str) {
        let response=client.post(endpoint).bearer_auth(token).json(&json!({"requestId":"same-request"})).send().await.unwrap();
        assert_eq!(response.json::<Value>().await.unwrap()["taskId"],"original");
    }

    #[test]
    fn real_http_queries_original_task_after_one_post_and_recovers_its_complete_receipt() {
        let (endpoint,seen,server)=fixture(vec![snapshot("failed"),snapshot("succeeded")],None);
        run(async {
            let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");
            submit(&client,&endpoint,&access).await;let mut budget=Budget::default();
            let result=recover(&client,&format!("{endpoint}/original"),&access,"original","same-request",None,&mut budget,
                ||async {Ok(access.clone())},||false,|_|{},policy()).await.unwrap();
            assert_eq!(result.status,"succeeded");assert_eq!(result.result.unwrap()["choices"][0]["message"]["content"],"original complete");
            assert_eq!(budget.queries,2);assert!(!budget.exhausted);
        });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),3);
    }

    #[test]
    fn worker_loss_is_reconciled_only_for_failed_wallet_tasks() {
        let mut event = json!({"type":"task.failed","payload":{
            "error":{"code":"WORKER_LOST"},"billingStatus":"released","upstreamOutcome":"unknown"}});
        assert!(unknown_event(&event));
        event["type"] = json!("task.cancelled");
        assert!(!unknown_event(&event));
        let mut body = snapshot("failed");
        body["error"]["code"] = json!("WORKER_LOST");
        assert!(unknown(&serde_json::from_value(body.clone()).unwrap()));
        body["status"] = json!("cancelled");
        assert!(!unknown(&serde_json::from_value(body).unwrap()));
        // Unknown is granted by the wallet code, never by untrusted message text.
        assert!(!unknown_event(&json!({"type":"task.failed","payload":{"error":{
            "code":"INSUFFICIENT_CREDITS","message":"WORKER_LOST"}}})));
    }

    #[test]
    fn real_http_unknown_exhausts_exactly_six_gets_and_keeps_recoverable_mapping() {
        let (endpoint,seen,server)=fixture(vec![snapshot("failed");LIMIT as usize],None);
        run(async {
            let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");submit(&client,&endpoint,&access).await;
            let mut budget=Budget::default();let error=recover(&client,&format!("{endpoint}/original"),&access,"original","same-request",None,&mut budget,
                ||async{Ok(access.clone())},||false,|_|{},policy()).await.unwrap_err();
            assert!(error.message.contains("已查询原任务6次"));assert!(!error.terminal);assert!(budget.exhausted);assert_eq!(budget.queries,6);
            assert!(!super::super::wallet_task_mapping_should_be_removed::<Value>(&Err(error)));
        });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),7);
    }

    #[test]
    fn real_http_cancel_stops_queries_without_delete_or_replacement_post() {
        let stop=Arc::new(AtomicBool::new(false));let (endpoint,seen,server)=fixture(vec![snapshot("failed")],Some(stop.clone()));
        run(async {
            let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");submit(&client,&endpoint,&access).await;
            let mut budget=Budget::default();let error=recover(&client,&format!("{endpoint}/original"),&access,"original","same-request",None,&mut budget,
                ||async{Ok(access.clone())},||stop.load(Ordering::SeqCst),|_|{},policy()).await.unwrap_err();
            assert!(error.message.contains("取消"));assert!(!budget.exhausted);
        });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),2);
    }

    #[test]
    fn real_http_identity_mismatch_never_grants_retry_authority() {
        for field in ["taskId","requestId"] {
            let mut wrong=snapshot("succeeded");wrong[field]=json!("another-identity");let(endpoint,seen,server)=fixture(vec![wrong],None);
            run(async {
                let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");submit(&client,&endpoint,&access).await;
                let mut budget=Budget::default();let error=recover(&client,&format!("{endpoint}/original"),&access,"original","same-request",None,&mut budget,
                    ||async{Ok(access.clone())},||false,|_|{},policy()).await.unwrap_err();
                assert!(error.message.contains("不匹配"));assert!(!budget.exhausted);assert!(!error.terminal);
            });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),2);
        }
    }

    #[test]
    fn real_http_account_change_before_query_or_after_receipt_stops_recovery() {
        for change_after in [0,1] {
            let values=if change_after==0 {vec![]} else {vec![snapshot("succeeded")]};let(endpoint,seen,server)=fixture(values,None);
            run(async {
                let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");submit(&client,&endpoint,&access).await;
                let calls=AtomicUsize::new(0);let mut budget=Budget::default();
                let expected=hex::encode(sha2::Sha256::digest(b"account-a"));
                let error=recover(&client,&format!("{endpoint}/original"),&access,"original","same-request",Some(&expected),&mut budget,
                    ||async {Ok(token(if calls.fetch_add(1,Ordering::SeqCst)<change_after {"account-a"} else {"account-b"}))},
                    ||false,|_|{},policy()).await.unwrap_err();
                assert!(error.message.contains("账户"));assert!(!budget.exhausted);assert!(!error.terminal);
            });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),change_after+1);
        }
    }

    #[test]
    fn real_sse_unknown_terminal_is_withheld_before_get_recovers_original_snapshot() {
        let event=json!({"v":2,"taskId":"original","attemptId":"original-attempt","sequence":"1","type":"task.failed",
            "payload":{"error":{"code":"UPSTREAM_RESULT_UNKNOWN","message":"uncertain"}}});
        let body=format!("id: original:1\nevent: task.failed\ndata: {event}\n\n");
        let (endpoint,seen,server)=origin(vec![
            ("POST /tasks HTTP/1.1".into(),json!({"taskId":"original"}).to_string()),
            ("GET /tasks/original/events HTTP/1.1".into(),body),
            ("GET /tasks/original HTTP/1.1".into(),snapshot("succeeded").to_string()),
        ],None);
        run(async {
            let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");submit(&client,&endpoint,&access).await;
            let mut cursor=super::super::task_events::EventCursor::new("original");
            let response=super::super::task_events::connect(&client,&format!("{endpoint}/original/events"),&access,&cursor).await.unwrap();
            let forwarded=AtomicUsize::new(0);
            let end=super::super::task_events::consume_response(response,&mut cursor,||false,|event,_| {
                if !unknown_event(&event) {forwarded.fetch_add(1,Ordering::SeqCst);} async{Ok(())}
            }).await.unwrap();
            assert!(matches!(end,super::super::task_events::StreamEnd::Failed(message) if message.starts_with("UPSTREAM_RESULT_UNKNOWN:")));
            assert_eq!(forwarded.load(Ordering::SeqCst),0);
            let result=recover(&client,&format!("{endpoint}/original"),&access,"original","same-request",None,&mut Budget::default(),
                ||async{Ok(access.clone())},||false,|_|{},policy()).await.unwrap();assert_eq!(result.status,"succeeded");
        });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),3);
    }

    #[test]
    fn renderer_cannot_supply_the_native_reconciliation_authority() {
        let request:super::super::AgentOpenAiChatRequest=serde_json::from_value(json!({
            "requestId":"same-request","messages":[],
            "originalTaskReconciliation":{"taskId":"original","queries":6,"outcome":"exhausted"}
        })).unwrap();
        assert!(request.original_task_reconciliation.is_none());
        let slot:super::super::OriginalTaskReconciliationSlot=Arc::default();
        super::super::record_original_task_reconciliation(Some(&slot),&token("account-a"),"same-request","original",6,"exhausted");
        let proof=slot.lock().unwrap().clone().unwrap();
        assert_eq!(proof.request_id,"same-request");assert_eq!(proof.task_id,"original");assert_eq!(proof.queries,6);
        assert_eq!(proof.account_key,Some(hex::encode(sha2::Sha256::digest(b"account-a"))));
    }

    #[test]
    fn real_legacy_events_statuses_keep_the_same_recovery_budget_and_write_exhausted_proof() {
        for status in [404,405,409,410] {
            let mut responses=vec![
                ("POST /tasks HTTP/1.1".into(),202,json!({"taskId":"original","status":"running"}).to_string()),
                ("GET /tasks/original/events HTTP/1.1".into(),status,json!({"error":"legacy_events_unavailable"}).to_string()),
            ];
            responses.extend((0..LIMIT).map(|_|("GET /tasks/original HTTP/1.1".into(),200,snapshot("failed").to_string())));
            let (endpoint,seen,server)=origin_statuses(responses,None);
            run(async {
                let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");
                let expected=hex::encode(sha2::Sha256::digest(b"account-a"));submit(&client,&endpoint,&access).await;
                let cursor=super::super::task_events::EventCursor::new("original");
                let response=super::super::task_events::connect(&client,&format!("{endpoint}/original/events"),&access,&cursor).await.unwrap();
                let observed_status=response.status();drop(response);
                let slot:OriginalTaskReconciliationSlot=Arc::default();let mut budget=Budget::default();
                let task_url=format!("{endpoint}/original");
                let counts=Mutex::new(Vec::new());
                let error=legacy_fallback(observed_status,PollingRecovery{budget:&mut budget,reconciliation:Some(&slot)},|recovery| {
                    recover_with_proof(&client,&task_url,&access,"original","same-request",Some(&expected),
                        recovery,||async{Ok(access.clone())},||false,|n|counts.lock().unwrap().push(n),policy())
                }).await.unwrap_err();
                assert!(error.message.contains("已查询原任务6次"));assert!(!error.terminal);
                assert_eq!(*counts.lock().unwrap(),[1,2,3,4,5,6]);assert_eq!(budget.queries,6);assert!(budget.exhausted);
                let proof=slot.lock().unwrap().clone().expect("legacy polling discarded the Native proof destination");
                assert_eq!(proof.request_id,"same-request");assert_eq!(proof.task_id,"original");
                assert_eq!(proof.account_key,Some(expected));assert_eq!(proof.queries,6);assert_eq!(proof.outcome,"exhausted");
                assert!(!super::super::wallet_task_mapping_should_be_removed::<Value>(&Err(error)));
                // An unsupported stream never became a model event or changed its task scope.
                assert!(cursor.last_event_id().is_none());
            });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),8);
        }
    }

    #[test]
    fn six_started_gets_cannot_grant_retry_when_the_final_account_check_times_out() {
        let(endpoint,seen,server)=fixture(vec![snapshot("failed");6],None);
        run(async {
            let client=reqwest::Client::builder().no_proxy().build().unwrap();let access=token("account-a");submit(&client,&endpoint,&access).await;
            let calls=AtomicUsize::new(0);let slot:OriginalTaskReconciliationSlot=Arc::default();let mut budget=Budget::default();
            let expected=hex::encode(sha2::Sha256::digest(b"account-a"));
            let error=recover_with_proof(&client,&format!("{endpoint}/original"),&access,"original","same-request",Some(&expected),
                PollingRecovery{budget:&mut budget,reconciliation:Some(&slot)},|| {
                    let ordinal=calls.fetch_add(1,Ordering::SeqCst);let access=access.clone();
                    async move {if ordinal==11 {std::future::pending::<()>().await;}Ok(access)}
                },||false,|_|{},Policy{total:Duration::from_millis(500),..policy()}).await.unwrap_err();
            assert_eq!(budget.queries,6);assert!(!budget.exhausted);assert!(slot.lock().unwrap().is_none());
            assert!(error.message.contains("时间上限"));assert!(error.message.starts_with("UPSTREAM_RESULT_UNKNOWN:"));assert!(!error.terminal);
        });server.join().unwrap();assert_eq!(seen.lock().unwrap().len(),7);
    }
}
