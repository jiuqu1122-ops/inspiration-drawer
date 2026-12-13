import type { ChatToolCall } from '../model/chatTypes';
import { getChatToolLabel } from '../tools/chatToolLabels';

export type ReceiptFields = Record<string, unknown>;
export const asFields = (value: unknown): ReceiptFields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ReceiptFields : {};
export function readFields(json?: string | null): ReceiptFields {
  try { return json ? asFields(JSON.parse(json)) : {}; } catch { return {}; }
}
export const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
export function shortText(value: string, limit = 72) {
  const line = value.trim().split(/[\r\n]/, 1)[0];
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
export function amount(value: unknown) {
  const n = typeof value === 'number' || text(value) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
export function exitCode(result: ReceiptFields) {
  const code = result.exitCode;
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
}

function desktopLabel(args: ReceiptFields): string {
  const appId = text(args.appId);
  const app = /^(?:msedge(?:\.exe)?|microsoft edge)$/i.test(appId) ? 'Edge' : shortText(appId);
  const target = [app, text(args.windowId)].filter(Boolean).join(' · ');
  const atWindow = (label: string) => target ? `${label} · ${target}` : label;
  switch (args.operation) {
    case 'list_apps': return '列出运行中的应用';
    case 'list_windows': return app ? `列出 ${app} 窗口` : '列出应用窗口';
    case 'focus': return atWindow('切到指定窗口');
    case 'observe': return atWindow('查看窗口内容');
    case 'screenshot': return atWindow('截取窗口画面');
    case 'list_actions': return atWindow('查看控件可用操作');
    case 'click': return atWindow('点击窗口中的位置');
    case 'type': return atWindow('在窗口中输入文字'); // Keep the actual typed text in the disclosure.
    case 'press_key': {
      const keyName = (key: string) => key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1).toLowerCase();
      const keys = [...(Array.isArray(args.modifiers) ? args.modifiers : []), args.key].map(text).filter(Boolean).map(keyName);
      return atWindow(keys.length ? `发送 ${keys.join('+')}` : '向窗口发送按键');
    }
    default: return '操作桌面窗口';
  }
}

function isCommand(call: ChatToolCall, args?: ReceiptFields) {
  const op = (args ?? readFields(call.argumentsJson)).operation;
  return call.toolName === 'local_project.run' || (call.toolName === 'local_project' && (op === 'run' || op === 'ssh'))
    || (call.toolName === 'local_computer' && op === 'run_command');
}

export function readToolAction(call: ChatToolCall): { label: string; command?: string } {
  if (call.toolName === 'desktop_control') return { label: desktopLabel(readFields(call.argumentsJson)) };
  if (call.toolName === 'local_project' || call.toolName === 'local_project.run' || call.toolName === 'local_computer') {
    const args = readFields(call.argumentsJson);
    if (isCommand(call, args)) {
      const command = typeof args.command === 'string' ? args.command : '';
      const preview = oneLine(command);
      if (args.operation === 'ssh') return { command, label: ['SSH', shortText(text(asFields(args.ssh).host))].filter(Boolean).join(' · ') };
      return { command, label: preview ? `运行命令：${preview}` : '运行命令' };
    }
    const verbs: Record<string, string> = {
      list: '列出目录', read: '读取文件', mkdir: '创建目录', write: '写入文件', volumes: '查看磁盘空间',
      replace: '修改文件', insert: '插入内容',
      inspect: '统计文件大小', read_text: '读取文件', create_directory: '创建目录', create_text: '新建文件', copy_file: '复制文件',
    };
    const verb = verbs[text(args.operation)];
    if (typeof verb === 'string') return { label: [verb, oneLine(text(args.path))].filter(Boolean).join(' ') };
  }
  if (call.toolName === 'search_tools' || call.toolName === 'skill' || ['read_image', 'view_image'].includes(call.toolName)) {
    const args = readFields(call.argumentsJson);
    const detail = call.toolName === 'search_tools' ? text(args.query) : call.toolName === 'skill' ? text(args.name)
      : text(call.toolName === 'read_image' ? args.file_path : args.input).split(/[\\/]/).pop() || '';
    return { label: [getChatToolLabel(call.toolName), shortText(detail)].filter(Boolean).join(' · ') };
  }
  if (call.toolName === 'subagent' || call.toolName === 'fork_subagent' || call.toolName === 'send_message') {
    const args = readFields(call.argumentsJson);
    const topic = call.toolName === 'send_message' ? text(args.agent) : text(args.description) || text(args.name);
    return { label: [getChatToolLabel(call.toolName), shortText(topic)].filter(Boolean).join(' · ') };
  }
  if (call.toolName === 'delegate_team') {
    const tasks = readFields(call.argumentsJson).tasks;
    const names = Array.isArray(tasks) ? tasks.slice(0, 6).map(item => shortText(text(asFields(item).name), 32)).filter(Boolean) : [];
    return { label: [getChatToolLabel(call.toolName), names.join('、')].filter(Boolean).join(' · ') };
  }
  if (call.toolName === 'web_search') {
    const args = readFields(call.argumentsJson);
    const queries = Array.isArray(args.queries) ? args.queries : [];
    if (queries.length > 1) return { label: `联网搜索 · ${queries.length} 组` };
    const query = shortText(text(queries[0]?.query ?? args.query), 120);
    return { label: query ? `联网搜索：${query}` : '联网搜索' };
  }
  if (call.toolName === 'local_video') {
    return { label: readFields(call.argumentsJson).operation === 'publish' ? '交付本地视频' : '检查本地渲染环境' };
  }
  if (call.toolName === 'generate_video' && readFields(call.resultJson).kind === 'local_video_fallback') {
    return { label: '转用本地渲染' };
  }
  if (call.toolName === 'read_chat_attachment' && call.status === 'completed') {
    const name = shortText(text(readFields(call.resultJson).fileName));
    if (name) return { label: `读取附件 · ${name}` };
  }
  if (call.toolName === 'create_agent' && call.status === 'completed') {
    const name = shortText(text(readFields(call.resultJson).name));
    if (name) return { label: `智能体：${name}` };
  }
  const label = getChatToolLabel(call.toolName);
  return { label: label === '执行工具' ? `${label} · ${call.toolName}` : label };
}

/** Current action for the parent timeline; contains no status or raw payload. */
export function getToolActivityLabel(call: ChatToolCall): string {
  return readToolAction(call).label;
}

export function receiptNeedsAdjustment(call: ChatToolCall, result = readFields(call.resultJson)): boolean {
  if (call.status !== 'error') return false;
  if (result.outcome === 'needs_adjustment'
    || result.kind === 'rhino_geometry_preflight' || result.kind === 'rhino_native_argument_validation'
    || result.kind === 'rhino_native_runtime_compatibility' || result.deliveryConflict === true) return true;
  // Older saved calls did not carry a structured outcome.
  const message = errorMessage(result).replace(/^Error: /, '');
  if (call.toolName === 'apply_drawer_theme') {
    return /^(?:[浅深]色配色(?:需要七个六位十六进制颜色|的文字或强调色对比度不足)|原生主题方案只能包含|请提供主题名称，并选择|请在可修改的桌面主聊天中应用原生主题。)/.test(message);
  }
  return call.toolName.startsWith('dsh_plugin__')
    && /^读取公开网页失败：不支持的网页内容类型（HTTP 2\d\d）$/.test(message);
}

// A stale result must not override a live, declined, or cancelled status.
export function receiptFailed(call: ChatToolCall, parsed?: ReceiptFields): boolean {
  if (call.status !== 'completed') return call.status === 'error' && !receiptNeedsAdjustment(call, parsed);
  if (call.toolName === 'web_search') return Boolean((parsed ?? readFields(call.resultJson)).error);
  if (isCommand(call)) {
    const result = parsed ?? readFields(call.resultJson);
    return (exitCode(result) ?? 0) !== 0 || result.timedOut === true;
  }
  if (call.toolName === 'batch_image_operation') {
    const result = parsed ?? readFields(call.resultJson);
    return result.ok === false && !result.cancelled && Number(result.failed) > 0 && Number(result.succeeded) === 0;
  }
  return false;
}
export function isToolActivityFailure(call: ChatToolCall): boolean {
  return receiptFailed(call);
}

const errorMessage = (result: ReceiptFields) => text(result.error) || text(asFields(result.error).message) || text(result.message);
