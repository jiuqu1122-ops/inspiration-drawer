import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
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
  return call.toolName === 'local_project' && args.operation === 'run' && (!result.timedOut || result.executionConfirmedStopped === true);
}
