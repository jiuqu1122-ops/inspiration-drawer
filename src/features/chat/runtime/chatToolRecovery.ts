import { publicFailureDetail, toolFailureReason } from '../model/chatFailureReason';
import { getChatToolLabel } from '../tools/chatToolLabels';
import { getGeneratedFilesFromToolCall, parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { validateHarnessLocalTool } from '../tools/chatHarnessTools';
import { isReadOnlyDrawerAction } from '../tools/dshDrawerActions';
import { isReadOnlyDshOfficeTool } from '../tools/dshWorkspaceTools';
import { readOnlyRetryTools } from './chatRetryPolicy';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// Only classify already dispatched, host-owned reads. The permission to use
// a tool in a read-only workspace does not imply that it has no outputs.
export function isRecoverableRead(name: string, args: Record<string, unknown>) {
  if (readOnlyRetryTools.has(name) || isReadOnlyDrawerAction(name)) return true;
  if (isReadOnlyDshOfficeTool(name)) return name !== 'present' && name !== 'document_render';
  if (name === 'job_list') return true;
  if (!['local_project', 'local_computer', 'desktop_control'].includes(name)) return false;
  try { return validateHarnessLocalTool(name, args); } catch { return false; }
}

export function readTransportFailure(name: string, args: Record<string, unknown>, error: unknown) {
  const message = typeof error === 'object' && error && 'message' in error ? String(error.message) : String(error);
  const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined;
  if (code !== 'NATIVE_EXECUTION_OUTCOME_UNKNOWN' && !message.startsWith('NATIVE_EXECUTION_OUTCOME_UNKNOWN:')) return;
  if (!isRecoverableRead(name, args)) return;
  const timedOut = /超时|timed?\s*out/iu.test(message);
  return {
    code: timedOut ? 'TOOL_TIMEOUT' : 'TOOL_READ_FAILED',
    error: timedOut ? '读取超时。' : '未收到读取结果。',
    hint: '本次未核实。换用其他来源或读取方式，或根据已读资料继续作答并标明缺口，避免重复相同请求。',
  };
}

// A later verified delivery may use a different source or command. Preserve
// each failure in history and keep unknown writes and incomplete files blocking.
export function failedIntermediateStep(call: ChatToolCall) {
  if (call.status !== 'error') return false;
  const args = parseChatToolResult(call.argumentsJson);
  const result = parseChatToolResult(call.resultJson);
  if (!record(args) || !record(result) || result.aborted || result.cancelled || result.outcomeUnknown || result.dispatched === false || result.environmentBlocked
    || result.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN') return false;
  if (result.code === 'TOOL_TIMEOUT' || result.code === 'TOOL_READ_FAILED') return isRecoverableRead(call.toolName, args);
  if (!Number.isInteger(result.exitCode) || result.exitCode === 0 || result.signal != null) return false;
  if (record(result.sandbox) && (result.sandbox.denied || result.sandbox.runnerFailed)) return false;
  if (call.toolName === 'run_command') return result.source === 'dsh-native' && result.nativeTool === call.toolName
    && result.kind === 'foreground' && typeof result.cwd === 'string' && !result.timedOut;
  return (call.toolName === 'local_project' && args.operation === 'run'
    || call.toolName === 'local_computer' && args.operation === 'run_command') && (!result.timedOut || result.executionConfirmedStopped === true);
}

// A read-only synthesis would discard the execution transcript. Never treat
// an interrupted project as a research request merely because it read sources.
export function hasProjectExecution(calls: readonly ChatToolCall[]) {
  return calls.some(call => {
    if (['run_command', 'create_dsh_plugin', 'test_plugin_panel', 'stage_plugin_panel'].includes(call.toolName)) return true;
    if (call.toolName === 'local_computer') return !isRecoverableRead(call.toolName, parseChatToolResult(call.argumentsJson) as Record<string, unknown>);
    if (call.toolName !== 'local_project') return false;
    const args = parseChatToolResult(call.argumentsJson);
    return record(args) && ['write', 'replace', 'insert', 'run'].includes(String(args.operation));
  });
}

export function projectInterruption(calls: readonly ChatToolCall[], progress: string) {
  if (!hasProjectExecution(calls)) return '';
  // Files retain their original cards. Do not infer a delivery from stdout,
  // a model progress message or a candidate path in an unverified archive.
  const names = new Set(calls.flatMap(getGeneratedFilesFromToolCall).map(f => publicFailureDetail(f.name)).filter(Boolean));
  const recent = calls.slice(-12);
  const failure = [...recent].reverse().find(call => call.status === 'error' && call.toolName !== 'finish_task'
    && !recent.slice(recent.indexOf(call) + 1).some(next => next.status === 'completed'
      && next.toolName === call.toolName && next.argumentsJson === call.argumentsJson));
  const diagnostic = failure && failure !== calls[calls.length - 1]
    ? '近期执行记录中“' + getChatToolLabel(failure.toolName) + '”曾报错。' + toolFailureReason(failure) : '';
  const note = publicFailureDetail(progress);
  return [
    names.size ? '已记录的文件有 ' + [...names].slice(-5).join('、') + '。最终验收未完成。' : '',
    note ? '中断前的进度说明（未核实）\n' + note : '',
    diagnostic,
  ].filter(Boolean).join('\n\n');
}
