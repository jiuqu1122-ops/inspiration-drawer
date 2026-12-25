import { parseChatToolResult, type ChatToolCall } from './chatTypes';

// The command receipt can be complete even though its process is still running.
export function chatCommandJob(call: ChatToolCall) {
  if (call.status !== 'completed' || !['run_command', 'job_output', 'job_kill'].includes(call.toolName)) return;
  const result = parseChatToolResult(call.resultJson) as Record<string, unknown> | undefined;
  if (!result || result.source !== 'dsh-native' || result.nativeTool !== call.toolName || result.outcomeUnknown || result.error) return;
  const launch = call.toolName === 'run_command';
  const job = result.job as Record<string, unknown> | undefined;
  const id = launch ? result.jobId : job?.id;
  if (typeof id !== 'string' || !/^[a-z0-9._:-]{1,256}$/i.test(id)) return;
  if (launch) {
    if (result.pending !== true || !['background', 'promoted'].includes(String(result.kind))) return;
  } else if ((parseChatToolResult(call.argumentsJson) as { job_id?: string } | undefined)?.job_id !== id) return;
  const state = launch ? 'running' : result.commandFailed ? 'failed' : job?.status;
  if (state !== 'running' && state !== 'stopping' && state !== 'failed' && state !== 'killed' && state !== 'completed') return;
  return { id, state, pending: state === 'running' || state === 'stopping', released: result.releasedForInput === true };
}
