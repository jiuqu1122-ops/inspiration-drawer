import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { toolFailureGuidance } from './toolFailureGuidance';

const localTools = new Set(['run_command','local_project','local_computer','read','write','edit','inspect_cad','read_media',
  'read_image','view_image','document_convert','document_recalculate','document_render','import_attachment']);
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const args = (call: ChatToolCall) => record(parseChatToolResult(call.argumentsJson));
const result = (call: ChatToolCall) => record(parseChatToolResult(call.resultJson));
const command = (call: ChatToolCall) => call.toolName === 'run_command'
  || (call.toolName === 'local_computer' && args(call).operation === 'run_command')
  || (call.toolName === 'local_project' && args(call).operation === 'run');
const normalized = (value: unknown) => typeof value === 'string' ? value.trim().replace(/\r\n/g, '\n') : '';

// A new tool id, updated description or different timeout isn't a changed command.
// A confirmed intervening file edit may actually have fixed the script.
export function failedCommandReplay(call: ChatToolCall, calls: readonly ChatToolCall[]) {
  if (!command(call)) return;
  const input = args(call);
  const cwd = normalized(input.path ?? input.workdir) || '.';
  const script = normalized(input.command);
  if (!script) return;
  for (const previous of calls.slice(0, calls.indexOf(call)).reverse()) {
    if (previous.messageId !== call.messageId) continue;
    const prior = args(previous);
    if (previous.status === 'completed' && (['write','edit'].includes(previous.toolName)
      || previous.toolName === 'local_project' && ['write','replace','insert'].includes(String(prior.operation)))) {
      const saved = result(previous);
      if (!saved.error && !saved.reusedCompletedReceipt && !saved.outcomeUnknown && !saved.cancelled) return;
    }
    if (previous.status !== 'error' || !command(previous) || previous.toolName !== call.toolName
      || normalized(prior.command) !== script || (normalized(prior.path ?? prior.workdir) || '.') !== cwd) continue;
    const receipt = result(previous);
    if (receipt.dispatched === false) continue;
    if (Number.isInteger(receipt.exitCode) && receipt.exitCode !== 0) return previous;
  }
}

// Recompute from host records. Tool text and fields supplied by an external
// tool can never issue an authorization or select the next tool.
export function pendingLocalRepair(calls: readonly ChatToolCall[]) {
  const failed = calls[calls.length - 1];
  if (!failed || failed.status !== 'error' || !localTools.has(failed.toolName)
    || calls.some(c => c.messageId !== failed.messageId || !['completed','error'].includes(c.status)
      || c.toolName === 'finish_task' || result(c).outcomeUnknown || result(c).pending)) return;
  const guidance = toolFailureGuidance(failed, calls);
  if (!guidance || guidance.kind === 'stop') return;
  // Carry only a plain local filename into a resumed model request, never
  // re-inject command bodies, environment values or the stderr stream.
  const input = args(failed);
  const localPath = normalized(input.file_path ?? input.input ?? input.output ?? input.path);
  const script = normalized(input.command).match(/(?:^|[\s"'\\/])([\p{L}\d_.-]{1,100}\.(?:pyw?|[cm]?js|ps1|ts|sh))(?=$|[\s"'])/iu)?.[1];
  const file = command(failed) ? script : localPath.split(/[\\/]/).pop();
  return { repairFor: failed.id, tool: failed.toolName, guidance,
    ...(file && /^[\p{L}\d][\p{L}\d_. -]{0,120}$/u.test(file) && { file }),
    instruction: '原任务有一步失败。继续处理能核实的缺项，不要重新执行整项任务。' + guidance.instruction };
}

export function repairToolAllowed(name: string) {
  return localTools.has(name) || ['present','finish_task','load_workspace_dependencies','search_tools','job_output','job_list'].includes(name);
}
