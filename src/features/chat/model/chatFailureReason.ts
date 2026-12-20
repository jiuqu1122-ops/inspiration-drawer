import { parseChatToolResult, type ChatToolCall } from './chatTypes';

export function publicFailureDetail(value: unknown) {
  if (typeof value !== 'string') return '';
  // A public diagnostic is one short line, never an execution log or an inline attachment.
  const line = value.trim().split(/[\r\n]/, 1)[0].replace(/^Error:\s*/i, '');
  if (/^(?:AbortError:\s*)?(?:signal is aborted without reason|the operation was aborted)\.?$/i.test(line)) {
    return '已停止等待这一步的结果。';
  }
  return line.replace(/data:[^\s,]+,[^\s]*/gi, '[附件]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|token|password|secret|authorization)\s*["']?\s*[:=]\s*["']?)[^\s,"';&]+/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[已隐藏]@')
    .slice(0, 320);
}

export function presentPathRejected(value: unknown) {
  return typeof value === 'string' && /^(?:请求未完成[：:]\s*)?Office requires a regular file inside the bound project or this conversation[’']s deliverables\.?$/iu.test(value.trim());
}

export function toolFailureReason(call: ChatToolCall) {
  if (call.status === 'declined') return '用户未同意执行这一步。';
  if (call.status === 'cancelled') return '这一步已取消。';
  const raw = parseChatToolResult(call.resultJson);
  const result = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  const error = result?.error;
  if (result?.dispatched === false && result?.kind === 'argument_rejection') {
    if (call.toolName === 'run_command' && result.code === 'INVALID_COMMAND_WORKDIR') return '命令没有启动，指定的工作目录无效。';
    if (call.toolName === 'present' && result.code === 'INVALID_PRESENT_ARGUMENTS') return '文件清单不完整或格式有误，未能确认交付。';
  }
  const nested = error && typeof error === 'object' ? error as Record<string, unknown> : undefined;
  const message = publicFailureDetail(nested?.message || (typeof error === 'string' ? error : undefined) || result?.reason || result?.message
    || (typeof raw === 'string' && !/^[{[]/.test(raw.trim()) ? raw : undefined));
  if (result?.kind === 'plugin_draft_repair') {
    const section = result.section === 'panel' ? '插件界面' : result.section === 'source' ? '插件工具源码' : '插件草稿';
    const line = typeof result.line === 'number' && result.line > 0 ? '第 ' + result.line + ' 行' : '';
    return section + line + '未通过校验。' + message;
  }
  if (result?.timedOut === true) return '执行超时。' + message;
  if (call.toolName === 'desktop_control') {
    if (message.includes('AMBIGUOUS_WINDOW')) return '未能确定目标窗口。';
    if (message.includes('FOREGROUND_REQUIRED')) return '目标窗口不在前台。';
    if (message.includes('FOREGROUND_DENIED')) return 'Windows 未允许切换前台窗口。';
  }
  if (message) return message;
  if (typeof result?.exitCode === 'number' && result.exitCode !== 0) return '命令退出码为 ' + result.exitCode + '。';
  if (typeof nested?.code === 'string') return '工具返回错误码 ' + publicFailureDetail(nested.code);
  return '工具未返回具体原因。';
}
