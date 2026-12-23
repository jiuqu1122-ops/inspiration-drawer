//! Exercise the real native actor, pipe framing and OS resource admission. The
//! provider and renderer are controlled peers; no model, desktop or tool runs.
use super::*;
use futures_util::future::{join, ready};
use std::sync::atomic::AtomicUsize;
use tokio::io::{duplex, split, DuplexStream, Lines, ReadHalf, WriteHalf};

const ID: &str = "phase3-native-protocol";
const CONVERSATION: &str = "phase3-conversation";

fn scope(root: &Path) -> Value {
    json!({"version":2,"root":root.join("dsh-runtime-v2"),"accountId":"a".repeat(64),
        "conversationId":CONVERSATION,"runId":ID})
}
fn initial(names: &[&str]) -> AgentOpenAiChatRequest {
    let mut request: AgentOpenAiChatRequest = serde_json::from_value(json!({"requestId":ID,
        "messages":[{"role":"system","content":"Native test authority"},{"role":"user","content":"Inspect then edit the approved canvas"}],
        "tools":names.iter().map(|name|json!({"type":"function","function":{"name":name,"parameters":{"type":"object","properties":{},"additionalProperties":false}}})).collect::<Vec<_>>(),
        "model":"same-approved-model","stream":true,"usageContext":"chat"})).unwrap();
    request.expected_wallet_account_key = Some("a".repeat(64));
    request
}
fn receipt(id: &str, calls: &[(&str, &str)]) -> AgentOpenAiChatResult {
    serde_json::from_value(json!({"requestId":id,"content":if calls.is_empty(){"Verified final response"}else{""},"reasoning":"",
        "toolCalls":calls.iter().map(|(id,name)|json!({"id":id,"name":name,"arguments":"{}"})).collect::<Vec<_>>(),
        "finishReason":if calls.is_empty(){"stop"}else{"tool_calls"}})).unwrap()
}
fn reply(call_id: &str, is_error: bool, unknown: bool) -> ToolReply {
    ToolReply {
        round: 1,
        call_id: call_id.into(),
        output: json!({"mark":call_id,"detail":if is_error{"known adapter failure"}else{"actual renderer receipt"}}),
        is_error,
        outcome: unknown.then(|| "unknown".into()),
        observation_images: Vec::new(),
    }
}
struct Peer {
    input: Lines<BufReader<ReadHalf<DuplexStream>>>,
    output: WriteHalf<DuplexStream>,
}
impl Peer {
    async fn send(&mut self, mut frame: Value) {
        frame["requestId"] = json!(ID);
        self.output
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }
    async fn recv(&mut self, kind: &str) -> Value {
        let line = self
            .input
            .next_line()
            .await
            .unwrap()
            .expect("native pipe response");
        let frame: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(frame["requestId"], ID);
        assert_eq!(frame["type"], kind, "{frame}");
        frame
    }
    async fn model(&mut self, round: u32) -> Value {
        self.send(json!({"type":"provider","round":round,"contextSlots":[0,1]}))
            .await;
        self.recv("result").await
    }
    async fn tool(&mut self, id: &str, name: &str) {
        self.send(json!({"type":"tool","round":1,"callId":id,"name":name,"arguments":"{}"}))
            .await;
    }
}
async fn grant(events: &mut mpsc::UnboundedReceiver<Value>) -> Value {
    loop {
        let event = events.recv().await.expect("native renderer grant");
        match event["type"].as_str() {
            Some("tool") => return event,
            Some("round" | "local_tool") => {}
            _ => panic!("unexpected event before grant: {event}"),
        }
    }
}

#[test]
fn four_audited_reads_overlap_out_of_order_failure_is_retained_and_writes_are_barriers() {
    tauri::async_runtime::block_on(async {
        let temp = tempfile::tempdir().unwrap();
        let runtime = scope(temp.path());
        let root = PathBuf::from(runtime["root"].as_str().unwrap());
        let registry = Turns::default();
        let mut turn = registry
            .begin_with_runtime(CONVERSATION, ID, Some(runtime))
            .unwrap();
        let (host, worker) = duplex(128 * 1024);
        let (output, mut input) = split(host);
        let (reader, writer) = split(worker);
        let (events_tx, mut events) = mpsc::unbounded_channel();
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        let batch = [
            ("r1", "app_get_context"),
            ("r2", "app_get_ui_snapshot"),
            ("r3", "canvas_get_context"),
            ("r4", "canvas_list_installable_skills"),
            ("write", "canvas_add_text"),
            ("after", "canvas_get_context"),
        ];
        let driver = drive(
            &mut turn,
            initial(&[
                "app_get_context",
                "app_get_ui_snapshot",
                "canvas_get_context",
                "canvas_list_installable_skills",
                "canvas_add_text",
            ]),
            worker_frames(output),
            &mut input,
            move |request| {
                let ordinal = observed.fetch_add(1, Ordering::SeqCst);
                if ordinal == 1 {
                    let results = request
                        .messages
                        .iter()
                        .filter(|message| message["role"] == "tool")
                        .collect::<Vec<_>>();
                    assert_eq!(
                        results
                            .iter()
                            .map(|message| message["tool_call_id"].as_str().unwrap())
                            .collect::<Vec<_>>(),
                        ["r1", "r2", "r3", "r4", "write", "after"]
                    );
                    for message in results {
                        let value: Value =
                            serde_json::from_str(message["content"].as_str().unwrap()).unwrap();
                        assert_eq!(
                            value.get("output").unwrap_or(&value)["mark"],
                            message["tool_call_id"], "actual receipt: {value}"
                        );
                        if message["tool_call_id"] == "r2" {
                            assert_eq!(value["isError"], true);
                        }
                    }
                }
                ready(Ok(receipt(
                    &request.request_id,
                    if ordinal == 0 { &batch } else { &[] },
                )))
            },
            |_| panic!("no model cancellation expected"),
            move |event| {
                events_tx
                    .send(event)
                    .map_err(|_| "test renderer closed".into())
            },
        );
        let worker = async {
            let mut peer = Peer {
                input: BufReader::new(reader).lines(),
                output: writer,
            };
            let start = peer.recv("start").await;
            assert_eq!(start["runtime"]["accountId"], "a".repeat(64));
            assert_eq!(start["toolPolicies"]["maxParallel"], 4);
            assert!(start["toolPolicies"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .all(|tool| tool["name"] != "canvas_add_text"));
            peer.model(1).await;
            for (id, name) in batch.iter().take(4) {
                peer.tool(id, name).await;
            }
            let mut granted = HashSet::new();
            for _ in 0..4 {
                let event = grant(&mut events).await;
                assert_eq!(event["parallel"], true);
                granted.insert(event["callId"].as_str().unwrap().to_owned());
            }
            assert_eq!(
                granted,
                HashSet::from([
                    "r1".to_owned(),
                    "r2".to_owned(),
                    "r3".to_owned(),
                    "r4".to_owned()
                ])
            );
            // The renderer has four grants before it sends even one receipt.
            registry
                .deliver(CONVERSATION, ID, reply("r4", false, false))
                .unwrap();
            assert_eq!(peer.recv("tool_result").await["callId"], "r4");
            peer.tool("write", "canvas_add_text").await;
            assert!(
                timeout(Duration::from_millis(75), events.recv())
                    .await
                    .is_err(),
                "writer must wait for the other shared leases"
            );
            for (id, failed) in [("r2", true), ("r1", false), ("r3", false)] {
                registry
                    .deliver(CONVERSATION, ID, reply(id, failed, false))
                    .unwrap();
                let frame = peer.recv("tool_result").await;
                assert_eq!(frame["callId"], id);
                assert_eq!(frame["isError"], failed);
                assert!(frame.get("outcome").is_none());
            }
            let write = grant(&mut events).await;
            assert_eq!(write["callId"], "write");
            assert!(write.get("parallel").is_none());
            // A different account/conversation still shares this physical barrier.
            let other = resources::ResourceOwner {
                account_id: "b".repeat(64),
                conversation_id: "another-conversation".into(),
                run_id: "another-run".into(),
                call_id: "another-write".into(),
            };
            assert!(resources::acquire(
                root.clone(),
                other,
                "canvas_add_text".into(),
                "{}".into(),
                Duration::ZERO,
                Arc::new(AtomicBool::new(false)),
                false,
            )
            .await
            .unwrap_err()
            .contains("TIMEOUT"));
            peer.tool("after", "canvas_get_context").await;
            assert!(
                timeout(Duration::from_millis(75), events.recv())
                    .await
                    .is_err(),
                "later read must wait for an active mutation"
            );
            registry
                .deliver(CONVERSATION, ID, reply("write", false, false))
                .unwrap();
            assert_eq!(peer.recv("tool_result").await["callId"], "write");
            let after = grant(&mut events).await;
            assert_eq!(after["callId"], "after");
            assert_eq!(after["parallel"], true);
            registry
                .deliver(CONVERSATION, ID, reply("after", false, false))
                .unwrap();
            peer.recv("tool_result").await;
            peer.model(2).await;
            peer.send(json!({"type":"done","round":2})).await;
        };
        let (outcome, ()) = timeout(Duration::from_secs(15), join(driver, worker))
            .await
            .unwrap();
        assert!(outcome.is_ok(), "{outcome:?}");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(
            resources::inspect_quarantine(&root, &"a".repeat(64), CONVERSATION)
                .unwrap()
                .is_empty()
        );
    });
}

#[test]
fn unknown_mutation_skips_unissued_writes_but_allows_a_fresh_inspection() {
    tauri::async_runtime::block_on(async {
        let temp = tempfile::tempdir().unwrap();
        let runtime = scope(temp.path());
        let root = PathBuf::from(runtime["root"].as_str().unwrap());
        let registry = Turns::default();
        let mut turn = registry
            .begin_with_runtime(CONVERSATION, ID, Some(runtime))
            .unwrap();
        let (host, worker) = duplex(64 * 1024);
        let (output, mut input) = split(host);
        let (reader, writer) = split(worker);
        let (tx, mut events) = mpsc::unbounded_channel();
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        let driver = drive(
            &mut turn,
            initial(&["canvas_add_text", "read"]),
            worker_frames(output),
            &mut input,
            move |request| {
                let index = observed.fetch_add(1, Ordering::SeqCst);
                if index == 1 {
                    let tools: Vec<_> = request.messages.iter().filter(|m| m["role"] == "tool").collect();
                    assert_eq!(tools.len(), 2);
                    let actual: Value = serde_json::from_str(tools[0]["content"].as_str().unwrap()).unwrap();
                    assert_eq!(actual["outcome"], "unknown");
                    assert_eq!(actual["output"]["mark"], "uncertain");
                    assert!(tools[1]["content"].as_str().unwrap().contains("prior_unknown"));
                    return ready(Ok(receipt(&request.request_id, &[("inspect", "read")])));
                }
                if index == 2 { return ready(Ok(receipt(&request.request_id, &[]))); }
                ready(Ok(receipt(
                    &request.request_id,
                    &[
                        ("uncertain", "canvas_add_text"),
                        ("never-issued", "canvas_add_text"),
                    ],
                )))
            },
            |_| {},
            move |event| tx.send(event).map_err(|_| "closed".into()),
        );
        let worker = async {
            let mut peer = Peer {
                input: BufReader::new(reader).lines(),
                output: writer,
            };
            peer.recv("start").await;
            peer.model(1).await;
            peer.tool("uncertain", "canvas_add_text").await;
            assert_eq!(grant(&mut events).await["callId"], "uncertain");
            registry
                .deliver(CONVERSATION, ID, reply("uncertain", true, true))
                .unwrap();
            let failed = peer.recv("tool_result").await;
            assert_eq!(failed["outcome"], "unknown");
            // An untrusted/old worker still asks for the next write; Native must refuse it.
            peer.tool("never-issued", "canvas_add_text").await;
            let skipped = peer.recv("tool_result").await;
            assert_eq!(skipped["callId"], "never-issued");
            assert_eq!(skipped["outcome"], "not_dispatched");
            let event = events.recv().await.unwrap();
            assert_eq!(event["type"], "tool_skipped");
            assert_eq!(event["reason"], "prior_unknown");
            peer.model(2).await;
            peer.send(json!({"type":"tool","round":2,"callId":"inspect","name":"read","arguments":"{}"})).await;
            assert_eq!(grant(&mut events).await["callId"], "inspect");
            registry.deliver(CONVERSATION, ID, ToolReply { round: 2, ..reply("inspect", false, false) }).unwrap();
            peer.recv("tool_result").await;
            peer.model(3).await;
            peer.send(json!({"type":"done","round":3})).await;
        };
        let (outcome, ()) = timeout(Duration::from_secs(10), join(driver, worker))
            .await
            .unwrap();
        assert!(outcome.is_ok(), "{outcome:?}");
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let records = resources::inspect_quarantine(&root, &"a".repeat(64), CONVERSATION).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].owner.call_id, "uncertain");
        let probe = resources::ResourceOwner {
            account_id: "a".repeat(64),
            conversation_id: CONVERSATION.into(),
            run_id: "later-run".into(),
            call_id: "retry".into(),
        };
        assert!(resources::acquire(
            root,
            probe,
            "canvas_add_text".into(),
            "{}".into(),
            Duration::ZERO,
            Arc::new(AtomicBool::new(false)),
            false,
        )
        .await
        .unwrap_err()
        .contains("RESOURCE_OUTCOME_UNKNOWN"));
    });
}

#[test]
fn an_unknown_parallel_read_does_not_discard_an_already_running_siblings_success() {
    tauri::async_runtime::block_on(async {
        let temp = tempfile::tempdir().unwrap();
        let runtime = scope(temp.path());
        let root = PathBuf::from(runtime["root"].as_str().unwrap());
        let registry = Turns::default();
        let mut turn = registry
            .begin_with_runtime(CONVERSATION, ID, Some(runtime))
            .unwrap();
        let (host, worker) = duplex(64 * 1024);
        let (output, mut input) = split(host);
        let (reader, writer) = split(worker);
        let (tx, mut events) = mpsc::unbounded_channel();
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        let driver = drive(
            &mut turn,
            initial(&["app_get_context", "canvas_add_text"]),
            worker_frames(output),
            &mut input,
            move |request| {
                observed.fetch_add(1, Ordering::SeqCst);
                ready(Ok(receipt(
                    &request.request_id,
                    &[
                        ("read-unknown", "app_get_context"),
                        ("read-success", "app_get_context"),
                        ("suppressed-write", "canvas_add_text"),
                    ],
                )))
            },
            |_| {},
            move |event| tx.send(event).map_err(|_| "closed".into()),
        );
        let worker = async {
            let mut peer = Peer {
                input: BufReader::new(reader).lines(),
                output: writer,
            };
            peer.recv("start").await;
            peer.model(1).await;
            for id in ["read-unknown", "read-success"] {
                peer.tool(id, "app_get_context").await;
            }
            for _ in 0..2 {
                assert_eq!(grant(&mut events).await["parallel"], true);
            }
            registry
                .deliver(CONVERSATION, ID, reply("read-unknown", true, true))
                .unwrap();
            registry
                .deliver(CONVERSATION, ID, reply("read-success", false, false))
                .unwrap();
            let first = peer.recv("tool_result").await;
            let second = peer.recv("tool_result").await;
            assert_eq!(first["callId"], "read-unknown");
            assert_eq!(first["outcome"], "unknown");
            assert_eq!(second["callId"], "read-success");
            assert_eq!(second["isError"], false);
            assert_eq!(second["output"]["mark"], "read-success");
            peer.tool("suppressed-write", "canvas_add_text").await;
            assert_eq!(peer.recv("tool_result").await["outcome"], "not_dispatched");
        };
        let (outcome, ()) = timeout(Duration::from_secs(10), join(driver, worker))
            .await
            .unwrap();
        assert!(outcome.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let records = resources::inspect_quarantine(&root, &"a".repeat(64), CONVERSATION).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].owner.call_id, "read-unknown");
    });
}

#[test]
fn cancellation_after_dispatch_preserves_quarantine_without_inventing_a_completion() {
    tauri::async_runtime::block_on(async {
        let temp = tempfile::tempdir().unwrap();
        let runtime = scope(temp.path());
        let root = PathBuf::from(runtime["root"].as_str().unwrap());
        let registry = Turns::default();
        let mut turn = registry
            .begin_with_runtime(CONVERSATION, ID, Some(runtime))
            .unwrap();
        let (host, worker) = duplex(64 * 1024);
        let (output, mut input) = split(host);
        let (reader, writer) = split(worker);
        let (tx, mut events) = mpsc::unbounded_channel();
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        let driver = drive(
            &mut turn,
            initial(&["canvas_add_text"]),
            worker_frames(output),
            &mut input,
            move |request| {
                observed.fetch_add(1, Ordering::SeqCst);
                ready(Ok(receipt(
                    &request.request_id,
                    &[("dispatched-write", "canvas_add_text")],
                )))
            },
            |_| {},
            move |event| tx.send(event).map_err(|_| "closed".into()),
        );
        let worker = async {
            let mut peer = Peer {
                input: BufReader::new(reader).lines(),
                output: writer,
            };
            peer.recv("start").await;
            peer.model(1).await;
            peer.tool("dispatched-write", "canvas_add_text").await;
            assert_eq!(grant(&mut events).await["callId"], "dispatched-write");
            registry.stop(CONVERSATION, ID).unwrap();
        };
        let (outcome, ()) = timeout(Duration::from_secs(10), join(driver, worker))
            .await
            .unwrap();
        assert!(outcome.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let records = resources::inspect_quarantine(&root, &"a".repeat(64), CONVERSATION).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].owner.call_id, "dispatched-write");
    });
}
