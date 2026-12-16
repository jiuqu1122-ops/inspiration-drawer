//! DSH handles consecutive identical calls. This companion only notices
//! interleaved returns to the same evidence. Like the SDK it is advisory:
//! no authorization, billing, tool dispatch, or completion decisions here.
use super::{context, AgentOpenAiChatResult, HashMap, Value, VecDeque};

#[derive(Default)]
pub(super) struct Progress {
    observations: VecDeque<(String, String)>,
    level: usize,
    pending: Option<&'static str>,
}

impl Progress {
    pub fn observe(
        &mut self,
        result: &AgentOpenAiChatResult,
        messages: &[Value],
        facts: &HashMap<String, context::ToolOutcomeFact>,
    ) {
        for (call, message) in result.tool_calls.iter().zip(messages.iter().skip(1)) {
            let Some(fact) = facts.get(&call.id) else {
                continue;
            };
            self.record(
                &call.name,
                &call.arguments,
                &message["content"],
                fact.is_error,
            );
        }
    }

    fn record(&mut self, name: &str, args: &str, content: &Value, error: bool) {
        if matches!(name, "todo_write" | "team_task_update" | "update_goal") {
            return;
        }
        // Successful execution can change state even without a file receipt.
        // Only stable reads and failures provide evidence of repeated work.
        if !error
            && !matches!(
                name,
                "search_tools"
                    | "inspect_drawer_plugin_host"
                    | "load_workspace_dependencies"
                    | "read"
                    | "read_chat_attachment"
                    | "web_search"
                    | "web_fetch"
                    | "inspect_cad"
                    | "read_media"
                    | "read_image"
                    | "view_image"
            )
        {
            // Commands can be interleaved with identical checks. Do not count
            // them as checks, or discard the bounded window on every probe.
            if name == "run_command" {
                self.push(None);
            } else {
                *self = Self::default();
            }
            return;
        }
        let args =
            serde_json::from_str::<Value>(args).unwrap_or_else(|_| Value::String(args.into()));
        let key = context::hash_json(&serde_json::json!([name, args]));
        let digest = format!("{error}-{}", context::hash_json(content));
        if self
            .observations
            .iter()
            .rev()
            .find(|(id, _)| id == &key)
            .is_some_and(|(_, previous)| *previous != digest)
        {
            // The same probe has produced new evidence. Start fresh.
            *self = Self::default();
        }
        self.push(Some((key, digest)));
    }

    fn push(&mut self, observation: Option<(String, String)>) {
        // Count visits, not consecutive runs (the SDK handles those). Memory
        // is bounded and contains no commands, paths or output text.
        if observation
            .as_ref()
            .is_some_and(|new| self.observations.back() == Some(new))
        {
            return;
        }
        if self.observations.len() == 64 {
            self.observations.pop_front();
        }
        self.observations.push_back(observation.unwrap_or_default());
        let mut visits = HashMap::new();
        for (key, _) in &self.observations {
            if !key.is_empty() {
                *visits.entry(key).or_insert(0usize) += 1;
            }
        }
        // Require two independent recurring inputs. One common dependency
        // lookup among unrelated tasks is insufficient.
        let level = [8, 5, 3]
            .into_iter()
            .find(|n| visits.values().filter(|v| **v >= *n).count() >= 2)
            .unwrap_or(0);
        if level > self.level {
            self.pending = Some(match level {
                3 => "Several interleaved checks have returned identical results repeatedly. Reuse those results. Identify the remaining blocker and test a different hypothesis instead of restarting the checklist.",
                5 => "The same checks still return unchanged evidence. Preserve existing outputs. Present finalized files and identify any review candidates as provisional. Distinguish what passed from what is unverified. Only continue with a materially different check or fix.",
                _ => "Repeated checks are yielding no new information. Finish with the available deliverables, verified progress, exact blocker and remaining validation. Do not claim success for unverified steps or replay uncertain operations.",
            });
        }
        self.level = level;
    }

    pub fn advice(&mut self) -> Option<&'static str> {
        self.pending.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mixed_stable_checks_escalate_but_waits_and_real_edits_reset() {
        let mut progress = Progress::default();
        let mut nudges = Vec::new();
        for n in 1..=10 {
            progress.record("read", r#"{"file_path":"a"}"#, &json!("one"), false);
            progress.record("run_command", "{}", &json!(n), false);
            progress.record("todo_write", "{}", &json!(n), false);
            progress.record("read", r#"{"file_path":"b"}"#, &json!("missing"), true);
            if progress.advice().is_some() {
                nudges.push(n);
            }
            assert!(progress.advice().is_none());
        }
        assert_eq!(nudges, [3, 5, 8]);
        for reset in [
            "wait_agent",
            "job_output",
            "ask_user_question",
            "edit",
            "present",
            "generate_image",
        ] {
            progress.record(reset, "{}", &json!("ok"), false);
            assert!(progress.observations.is_empty());
            for _ in 0..4 {
                progress.record("read", "{}", &json!("one"), false);
                progress.record("web_fetch", "{}", &json!("two"), false);
            }
            assert!(progress.advice().is_some());
        }
    }

    #[test]
    fn changing_evidence_and_single_tool_chains_do_not_trigger_secondary_notices() {
        let mut progress = Progress::default();
        for i in 0..250 {
            progress.record("inspect_drawer_plugin_host", "{}", &json!("same"), false);
            progress.record("read", "{}", &json!(i), false);
            assert!(progress.advice().is_none());
        }
        for _ in 0..100 {
            progress.record("read", "{}", &json!("same"), false);
            assert!(progress.advice().is_none());
        }
    }
}
