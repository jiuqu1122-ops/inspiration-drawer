import type { ChatMessage } from '../model/chatTypes';

// Known Native startup diagnostics, including the strings persisted by 10.1.22
// before separate diagnostic codes were available. More specific probes take
// precedence over the general startup failure in the same Native receipt.
const reasons = {
  RHINO_STARTUP_NOT_INSTALLED: '未安装所选版本的 Rhino',
  RHINO_STARTUP_EXITED: 'Rhino 进程在建模服务连接前退出',
  RHINO_STARTUP_WINDOW_PENDING: 'Rhino 进程已在运行，但启动界面尚未就绪',
  RHINO_STARTUP_LISTENER_PENDING: 'Rhino 已创建窗口，但建模服务未监听',
  RHINO_STARTUP_BUSY: '另一次 Rhino 启动尚未就绪',
  RHINO_STARTUP_SLOT_MISSING: '未能读到新进程的服务端口',
  RHINO_STARTUP_PROBE_UNAVAILABLE: '新进程未返回有效的文档身份',
  RHINO_STARTUP_UNSTABLE: '新进程的连接未能连续两次保持一致',
  RHINO_STARTUP_CONFLICT: '新进程或文档的身份发生冲突',
  RHINO_STARTUP_OCCUPIED: '新文档已含有对象',
  RHINO_STARTUP_NUGET: 'Python 初始化时无法连接 NuGet',
  RHINO_STARTUP_TIMEOUT: 'Rhino 启动超时或提前退出',
  RHINO_STARTUP_IDENTITY: '未能确认新实例和空白文档的身份',
  RHINO_STARTUP_UNCONFIRMED: '未能确认 Rhino 独立草稿是否已启动',
};
export type RhinoStartupCode = keyof typeof reasons;
const codes = Object.keys(reasons) as RhinoStartupCode[];

export function rhinoStartupReason(code: RhinoStartupCode): string {
  return reasons[code];
}

// Only pass Native diagnostics or a persisted host connection failure here.
// A startup code is diagnostic evidence, never permission to launch again.
export function rhinoStartupCode(error: unknown): RhinoStartupCode | undefined {
  const record = typeof error === 'object' && error ? error as { code?: unknown; message?: unknown } : {};
  const code = codes.find(key => key === record.code);
  const detail = typeof error === 'string' ? error : record.message;
  if (typeof detail !== 'string') return code;
  const text = detail.replace(/^(?:请求未完成[：:]\s*)?(?:Error:\s*)?/, '');
  const direct = codes.find(key => text === key || text.startsWith(key + ':'));
  if (!code && !direct && record.code !== 'RHINO_OUTCOME_UNKNOWN' && !text.startsWith('RHINO_OUTCOME_UNKNOWN:')) return;
  return codes.find(key => key === code || key === direct || text.includes(reasons[key]));
}

export function failedRhinoLaunch(message: ChatMessage) {
  if (message.role !== 'assistant' || message.status !== 'error' || message.toolCalls.length || message.dshTurnId) return;
  const connection = message.thinkingSteps?.find(step =>
    step.id === message.id + ':thinking:rhino-connection' && step.type === 'context' && step.status === 'error');
  if (connection) return rhinoStartupCode(connection.detail) ?? rhinoStartupCode(message.content);
}

/** A status turn can follow a failed launch. A tool call, a
 * successful connection or an unrelated answer ends that chain of evidence. */
export function recentRhinoStartup(history: readonly ChatMessage[], conversationId: string) {
  for (let i = history.length - 1; i >= 0; i -= 2) {
    const reply = history[i], question = history[i - 1];
    if (reply.conversationId !== conversationId || reply.role !== 'assistant' || reply.toolCalls.length || reply.dshTurnId
      || question?.conversationId !== conversationId || question.role !== 'user') return;
    const launch = failedRhinoLaunch(reply);
    if (launch) return launch;
    if (reply.thinkingSteps?.some(step => step.id === reply.id + ':thinking:rhino-connection')) return;
    const review = reply.thinkingSteps?.find(step =>
      step.id === reply.id + ':thinking:rhino-startup' && step.type === 'context');
    if (review) return rhinoStartupCode(review.detail);
    if (!reply.thinkingSteps?.some(step => step.id === reply.id + ':thinking:rhino-document' && step.type === 'context')) return;
  }
}
