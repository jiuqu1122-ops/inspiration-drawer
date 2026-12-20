import { normalizePresentArgs } from '../../../../src-tauri/harness-host/features/present-arguments.mjs';
import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';

type Fields = Record<string, unknown>;
const fields = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

// The raw tool request is bound to a host-side observation hash. Do not
// rewrite it in transit. Record canonical paths for the delivery ledger only.
export function preparePresent(call: ChatToolCall, args: Fields) {
  try {
    call.argumentsJson = JSON.stringify(normalizePresentArgs(args));
  } catch (error) {
    return { source: 'dsh-preflight', nativeTool: 'present', kind: 'argument_rejection',
      dispatched: false, outcome: 'needs_adjustment', code: 'INVALID_PRESENT_ARGUMENTS',
      error: error instanceof Error ? error.message : '交付参数有误，请按文件回执补全路径。' };
  }
}

export function rejectedFileInput(tool: string, receipt: unknown) {
  if (!fields(receipt) || receipt.nativeTool !== tool || receipt.dispatched !== false
    || receipt.kind !== 'argument_rejection' || receipt.outcome !== 'needs_adjustment'
    || receipt.outcomeUnknown || receipt.pending || receipt.aborted || receipt.timedOut || receipt.cancelled
    || receipt.denied || receipt.environmentBlocked || receipt.exitCode != null || receipt.files) return false;
  return (tool === 'run_command' && receipt.source === 'dsh-native' && receipt.code === 'INVALID_COMMAND_WORKDIR')
    || (tool === 'present' && receipt.source === 'dsh-preflight' && receipt.code === 'INVALID_PRESENT_ARGUMENTS');
}

// These are hints, never authorization, evidence of delivery or automatic
// replacements for an omitted path. The original tool call stays in history.
export function recentWorkspaceFiles(calls: readonly ChatToolCall[]) {
  const paths = new Set<string>();
  for (const call of [...calls].reverse()) {
    if (call.status !== 'completed' || !['write', 'edit', 'import_attachment'].includes(call.toolName)) continue;
    const receipt = parseChatToolResult(call.resultJson);
    if (!fields(receipt) || receipt.source !== 'dsh-native' || receipt.nativeTool !== call.toolName
      || receipt.error || receipt.outcomeUnknown || receipt.dispatched === false || receipt.cancelled) continue;
    const args = parseChatToolResult(call.argumentsJson);
    const path = call.toolName === 'import_attachment' ? receipt.workspaceRelativePath
      : typeof receipt.path === 'string' && fields(args) ? args.file_path : undefined;
    if (typeof path !== 'string' || !path.trim() || path.length > 500 || /[\p{Cc}<>|"*?]/u.test(path)) continue;
    paths.add(path);
    if (paths.size === 8) break;
  }
  return [...paths];
}

// A skipped optional shell step cannot invalidate a verified native edit.
// Require a write and an actual delivery of the same file, not an unrelated
// attachment card or a model's claim that the command was successful.
export function deliveredWorkspaceEdit(calls: readonly ChatToolCall[], deliveredAt: number) {
  const delivery = calls[deliveredAt];
  if (!delivery || delivery.status !== 'completed' || delivery.toolName !== 'present') return false;
  const output = parseChatToolResult(delivery.resultJson);
  const input = parseChatToolResult(delivery.argumentsJson);
  if (!fields(output) || output.source !== 'dsh-native' || output.nativeTool !== 'present'
    || output.error || output.partial || output.cancelled || output.outcomeUnknown || output.dispatched === false
    || !fields(input) || !Array.isArray(input.files) || !Array.isArray(output.files)
    || !output.files.length || input.files.length !== output.files.length) return false;
  const key = (path: unknown) => typeof path === 'string' ? path.replace(/\\/g, '/').replace(/^\.\//, '') : '';
  const sources = new Set(output.files.map(file => fields(file) ? key(file.sourcePath) : '').filter(Boolean));
  const files = sources.size ? sources : new Set(input.files.map(file => fields(file) ? key(file.path) : '').filter(Boolean));
  return calls.slice(0, deliveredAt).some(call => {
    if (!['write','edit'].includes(call.toolName) || call.messageId !== delivery.messageId || call.status !== 'completed') return false;
    const args = parseChatToolResult(call.argumentsJson);
    const receipt = parseChatToolResult(call.resultJson);
    return fields(receipt) && receipt.source === 'dsh-native' && receipt.nativeTool === call.toolName
      && !!key(receipt.path) && !receipt.error && !receipt.cancelled && !receipt.outcomeUnknown && receipt.dispatched !== false
      && (files.has(key(receipt.path)) || fields(args) && files.has(key(args.file_path)));
  });
}

// A corrected request must still deliver the known inputs and cover the
// original count. A later, unrelated one-file delivery cannot erase a batch.
export function replacedFileInput(call: ChatToolCall, later: readonly ChatToolCall[]) {
  if (call.status !== 'error' || !rejectedFileInput(call.toolName, parseChatToolResult(call.resultJson))) return false;
  const args = parseChatToolResult(call.argumentsJson);
  if (!fields(args)) return false;
  if (call.toolName === 'run_command') return later.some(next => {
    if (next.status !== 'completed' || next.toolName !== 'run_command') return false;
    const corrected = parseChatToolResult(next.argumentsJson);
    const receipt = parseChatToolResult(next.resultJson);
    return fields(corrected) && typeof args.command === 'string' && args.command === corrected.command
      && fields(receipt) && receipt.source === 'dsh-native' && receipt.nativeTool === 'run_command'
      && receipt.exitCode === 0 && !receipt.timedOut && !receipt.aborted && !receipt.outcomeUnknown;
  });
  const inputs = Array.isArray(args.files) ? args.files : [args.files ?? args];
  const paths = new Set<string>();
  for (const next of later) {
    if (next.toolName !== 'present' || next.status !== 'completed') continue;
    const receipt = parseChatToolResult(next.resultJson);
    if (!fields(receipt) || receipt.source !== 'dsh-native' || receipt.nativeTool !== 'present'
      || !Array.isArray(receipt.files) || !receipt.files.length || receipt.error || receipt.partial
      || receipt.outcomeUnknown || receipt.dispatched === false || receipt.cancelled) continue;
    const accepted = parseChatToolResult(next.argumentsJson);
    if (!fields(accepted) || !Array.isArray(accepted.files) || accepted.files.length !== receipt.files.length) continue;
    for (const file of accepted.files) if (fields(file) && typeof file.path === 'string') paths.add(file.path);
  }
  return paths.size >= Math.max(1, inputs.length) && inputs.every(file => {
    const path = fields(file) ? file.path ?? file.file_path ?? file.filePath : file;
    return typeof path !== 'string' || !path.trim() || paths.has(path);
  });
}
