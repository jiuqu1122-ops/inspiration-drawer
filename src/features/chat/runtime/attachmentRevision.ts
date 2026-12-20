import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { verifiedImport } from './localTaskRepair';
import { deliveredWorkspaceEdit } from './nativeFileArguments';

const fields = (raw?: string | null) => {
  const value = parseChatToolResult(raw);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
const key = (path: unknown) => typeof path === 'string' ? path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() : '';
const extension = (path: string) => path.match(/\.[a-z0-9]{1,12}$/i)?.[0];
const reduction = /精简|压缩|简化|缩短|摘要|提取|拆分|删减|重写|重做|从零|演示版|示例|样例|另做|另写|只保留|\b(?:minify|compress|simplify|summari[sz]e|rewrite|split|demo|extract|shorten)\b/iu;
const clauses = /[，。！？；,\n!?;]+/u;

function requestsReduction(text: string) {
  return text.split(clauses).some(part => reduction.test(part)
    && !/(?:不|别|禁止|避免|严禁|切勿|勿|拒绝|\b(?:not|never|without|don't)\b)/iu.test(part));
}

export const revisionHint = '导入的是独立工作副本，原始上传文件不受影响。先 read 定位，再用 edit 局部修改副本，保留未要求改变的内容、功能、资源与数据。'
  + '回读修改点并与原件比对关键部分，按需验证行为。直接将已修改副本的 workspaceRelativePath 交给 present，它会另存独立交付件。'
  + '无需另跑复制命令。复制失败时回到已修改的副本，禁止用缩减示例代替成品。文件存在或读了开头不代表功能通过验证。';

// Select an existing draft only from host receipts for this message. Never
// infer a path from shell output or from similarly named files.
export function editedImport(calls: readonly ChatToolCall[]) {
  const copies = calls.filter(c => c.toolName === 'import_attachment' && c.status === 'completed');
  if (copies.length !== 1) return;
  const copy = copies[0];
  const path = verifiedImport(copy);
  if (!path) return;
  const imported = fields(copy.resultJson);
  const paths = new Set([key(path), key(imported.path)].filter(Boolean));
  let edit: ChatToolCall | undefined;
  let readBack = false;
  let failedCommand = false;
  for (const call of calls.slice(calls.indexOf(copy) + 1)) {
    const data = fields(call.resultJson);
    if (call.messageId !== copy.messageId || data.outcomeUnknown || data.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN'
      || data.pending || data.aborted || data.timedOut
      || data.cancelled || data.denied || ['cancelled','declined','awaiting-approval'].includes(call.status)) return;
    if (call.toolName === 'present' && call.status === 'completed') {
      if (!edit || !failedCommand || readBack && deliveredWorkspaceEdit([edit, call], 1)) return;
      continue;
    }
    if (data.source !== 'dsh-native' || data.nativeTool !== call.toolName) continue;
    // PowerShell can print the expected destination and exit zero after
    // Copy-Item reported a non-terminating error on stderr.
    const stderr = data.stderr as { text?: unknown } | undefined;
    if (edit && call.toolName === 'run_command' && (call.status === 'error'
      || data.kind === 'foreground' && typeof stderr?.text === 'string'
        && /PathNotFound|Cannot find path|找不到路径|找不到指定的路径/iu.test(stderr.text))) {
      failedCommand = true;
      readBack = false;
    }
    if (!['read','write','edit'].includes(call.toolName) || !paths.has(key(fields(call.argumentsJson).file_path))) continue;
    if (call.status !== 'completed' || data.error || data.dispatched === false) return;
    if (call.toolName === 'write') return;
    if (call.toolName === 'edit') {
      if (!paths.has(key(data.path))) return;
      edit = call;
      readBack = failedCommand = false;
    } else if (edit) readBack = true;
  }
  if (edit) return { path, edit, bytes: imported.bytes, failedCommand, readBack };
}

// A size drop alone proves nothing. Only interrupt a fallback rewrite when
// a real edit of this copy has already succeeded and a command then failed.
export function fallbackRewrite(calls: readonly ChatToolCall[], request: string, args: Record<string, unknown>) {
  if (requestsReduction(request) || typeof args.content !== 'string') return;
  const draft = editedImport(calls);
  if (!draft?.failedCommand || typeof draft.bytes !== 'number' || draft.bytes < 8192) return;
  const ext = extension(key(draft.path));
  if (!ext || ext !== extension(key(args.file_path))) return;
  const bytes = new TextEncoder().encode(args.content).length;
  if (bytes * 3 >= draft.bytes) return;
  return {
    source: 'dsh-preflight', nativeTool: 'write', kind: 'revision_check', dispatched: false,
    workspaceRelativePath: draft.path, originalBytes: draft.bytes, proposedBytes: bytes,
    error: '已修改的工作副本仍有记录。新内容比导入文件小三分之二以上，可能遗漏原有内容，本次未写入。'
      + '请用 read 重新核对工作副本，确认改动和原有功能后直接 present 该路径。不要重放命令或重写简化版。',
  };
}

export function pendingRevisionDelivery(calls: readonly ChatToolCall[], answer: string, request: string) {
  if (calls.some(c => c.toolName === 'present' && c.status === 'completed')) return;
  const draft = editedImport(calls);
  if (!draft || (!draft.failedCommand && !reportedRevisionLoss(answer, request))) return;
  if (calls.some(c => {
    const data = fields(c.resultJson);
    if (c.status === 'completed') return false;
    if (c.status !== 'error' || data.outcomeUnknown || data.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN') return true;
    if (c.toolName === 'write' && data.kind === 'revision_check' && data.dispatched === false) return false;
    return c.toolName !== 'run_command' || data.source !== 'dsh-native'
      || !(data.workspaceFileFallback === true && data.dispatched === false
        || data.kind === 'foreground' && Number.isInteger(data.exitCode) && !data.signal && !data.environmentBlocked);
  })) return;
  return { repairFor: draft.edit.id, tool: 'edit', workspaceRelativePath: draft.path, deliveryOnly: true,
    instruction: '保留已有改动。原生 edit 已写入导入的工作副本。请用 read 检查该副本的修改点、原有关键内容和末尾。'
      + '只有确认符合原要求时才直接 present 同一路径，报告实际核验范围。不要重跑命令、重写或交付缩减版。' };
}

export function revisionCheckResolved(call: ChatToolCall, calls: ChatToolCall[], delivery: number) {
  if (call.toolName !== 'write' || call.status !== 'error' || delivery <= calls.indexOf(call)) return false;
  const data = fields(call.resultJson);
  if (data.source !== 'dsh-preflight' || data.kind !== 'revision_check' || data.dispatched !== false) return false;
  const draft = editedImport(calls.slice(0, delivery));
  return !!draft?.readBack && draft.path === data.workspaceRelativePath
    && deliveredWorkspaceEdit([draft.edit, calls[delivery]], 1);
}

// Keep the full receipt in local history. The model only needs the identity
// of its edit and where to inspect the resulting bytes, not two entire files.
export function editObservation(result: Record<string, unknown>, path: string) {
  const { before, after, ...rest } = result;
  const hint = '工作副本已修改。用 read 核对修改处、原有关键内容及文件末尾，确认后直接 present 该副本，无需复制。';
  if (typeof before === 'string' && typeof after === 'string' && before.length + after.length > 16384) {
    return { ...rest, workspaceRelativePath: path, beforeLength: before.length, afterLength: after.length, contentOmitted: true, hint };
  }
  return { ...result, workspaceRelativePath: path, hint };
}

export function reportedRevisionLoss(answer: string, request: string) {
  if (requestsReduction(request)) return false;
  const loss = /(?:未能?|没有|没能|无法)(?:完整|正确|全部)?保留.{0,36}(?:功能|流程|脚本|逻辑|数据|内容|结构|交互)|(?:关键|核心|原有|原版|原文件|原件|原来).{0,16}(?:功能|数据|内容|逻辑|流程).{0,10}(?:缺失|丢失|(?:未能?|没有|没能)(?:完整|正确|全部)?保留)|\blost (?:the )?(?:original|core) (?:functionality|data)\b/iu;
  const demo = /(?:只(?:有|是|剩)|交付的是|改成|简化[成为]|替换[成为]).{0,10}(?:演示版|示例版|简化版|占位版)|\bonly a (?:simplified )?demo\b/iu;
  const text = answer.replace(/\*\*/g, '');
  return text.split(clauses).some(part => loss.test(part) && !/(?:没有|并无|并未|不会|未发生|避免)(?:任何|出现)?(?:缺失|丢失)/u.test(part) || demo.test(part)
    && !/(?:没有|并未|并非|不是|不会|避免|原先|之前|此前|最初|原来|\bnot\b)/iu.test(part))
    || /只保留.{0,20}演示.{0,24}(?:不符合|未达到).{0,8}要求/u.test(text);
}
