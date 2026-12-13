import { parseChatToolResult, type ChatMessage, type ChatToolCall } from '../model/chatTypes';
import { chatRuntimeDeliveryCandidates, isSpecializedFile } from '../verification/chatRuntimeHostVerification';
import { summarizeCompletedVisibleToolCalls } from './chatVisibleToolCompletion';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const normalized = (s: string) => s.replace(/\\/g, '/').replace(/^\.\/|^\/(?=[a-z]:\/)/i, '').toLowerCase();
const continuation = /^(?:请)?(?:继续(?:吧|做|执行)?|接着做|continue|resume)[!！。\s.]*$/i;
const projectTools = new Set(['local_project', 'write', 'edit', 'read', 'run_command', 'search_tools', 'load_workspace_dependencies', 'present']);

function requiresAttachment(text: string) {
  return /下载|附件|download|attach/i.test(text)
    || summarizeCompletedVisibleToolCalls([], text, true, { finalText: '已交付。' })?.incomplete;
}

// Presentation only. Keep the failed tool row, incomplete status and all verification
// guards. Neither a command's arguments nor an exit code alone prove a local path.
export function workspaceAttachmentNotice(calls: ChatToolCall[], request: string, history: ChatMessage[], answer: string) {
  if (!calls.some(c => c.toolName === 'present' && c.status === 'error') || !answer || requiresAttachment(request)) return;
  if (continuation.test(request.trim())) {
    const original = [...history].reverse().find(m => m.role === 'user' && !continuation.test(m.content.trim()));
    if (original && requiresAttachment(original.content)) return;
  }
  const prose = answer.replace(/(?:聊天)?附件(?:交付|添加|上传)?(?:失败|未成功|未完成)/g, '');
  if (/附件|下载|附上|已交付|sandbox:|https?:\/\/|attach|download|delivered/i.test(prose)) return;

  const targets = new Set<string>();
  const evidence: string[] = [];
  for (const call of calls) {
    if (!projectTools.has(call.toolName) || !['completed', 'error'].includes(call.status)) return;
    const result = parseChatToolResult(call.resultJson);
    if (!record(result) || result.outcomeUnknown || result.timedOut || result.aborted) return;
    const args = parseChatToolResult(call.argumentsJson);
    if (call.toolName === 'present') {
      if (call.status !== 'error' || result.source !== 'dsh-native' || result.nativeTool !== 'present'
        || !result.error || !record(args) || !Array.isArray(args.files) || !args.files.length) return;
      for (const f of args.files) {
        if (!record(f) || typeof f.path !== 'string' || !f.path.trim() || f.path.length > 4096 || isSpecializedFile(f.path)) return;
        const path = normalized(f.path);
        if (path.split('/').includes('..')) return;
        targets.add(path);
      }
    } else if (call.status === 'completed' && !result.error && result.dispatched !== false && result.exitCode === 0 && !result.signal
      && !(record(result.sandbox) && (result.sandbox.denied || result.sandbox.runnerFailed))) {
      if (call.toolName === 'local_project' && record(args) && args.operation === 'run' && typeof result.stdout === 'string') {
        evidence.push(normalized(result.stdout));
      } else if (call.toolName === 'run_command' && result.source === 'dsh-native' && result.nativeTool === 'run_command'
        && result.kind === 'foreground' && record(result.stdout) && typeof result.stdout.text === 'string') {
        evidence.push(normalized(result.stdout.text));
      }
    }
  }
  for (const file of chatRuntimeDeliveryCandidates(calls)) {
    if (!file.agentFile) return;
    evidence.push(normalized(file.reference));
  }
  const observed = (path: string) => {
    if (!path || path.length > 4096) return false;
    const literal = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp('(?:^|[\\s"/])' + literal + '(?=$|[\\s"])');
    return evidence.some(line => match.test(line));
  };
  if (![...targets].every(observed)) return;
  // A local result may also link to its project folder. Keep only evidenced
  // file links and their parent directories, leaving other labels as text.
  const links = /\[([^\]\n]+)\]\(([^)\n]+)\)/g;
  const verified = [...answer.matchAll(links)].map(m => normalized(m[2]))
    .filter(path => [...targets].some(t => path === t || path.endsWith('/' + t)) && observed(path));
  if (!verified.length && links.test(answer)) return;
  const visible = answer.replace(links, (full, label, link) => {
    const path = normalized(link);
    return verified.some(file => file === path || file.startsWith(path + '/')) ? full : label;
  });
  return '**聊天附件未添加成功。** 以下是本机处理结果。\n\n' + visible;
}
