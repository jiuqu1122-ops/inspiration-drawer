import { getGeneratedMediaFromToolCall, parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { toolFailureGuidance } from './toolFailureGuidance';
import { recentWorkspaceFiles, rejectedFileInput } from './nativeFileArguments';
import { failedIntermediateStep } from './chatToolRecovery';
import { presentDeliveryHistory } from './chatDeliveryLedger';
import { isAnimatedGifRequest } from '../context/chatVisualIntent';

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

// A lookup after the failed operation is not a replacement output. Only
// reconcile a single image request against later native file receipts.
export function localMediaRepair(calls: readonly ChatToolCall[], request: string) {
  const isImage = (c: ChatToolCall) => c.toolName === 'generate_image' || c.toolName === 'edit_image';
  const failed = calls.find(c => isImage(c) && c.status === 'error');
  if (!failed || record(result(failed).failureGuidance).kind !== 'local_alternative') return;
  const guidance = toolFailureGuidance(failed, calls, true);
  if (guidance?.kind !== 'local_alternative') return;
  const later = calls.slice(calls.indexOf(failed) + 1);
  if (later.some(isImage) || calls.some(c => c.messageId !== failed.messageId)) return;
  const format = isAnimatedGifRequest(request) ? 'gif' : normalized(args(failed).outputFormat).toLowerCase();
  const { delivered } = presentDeliveryHistory(later);
  const repaired = delivered.some(name => format && format !== 'still'
    ? name.toLowerCase().endsWith('.' + format) : /\.(?:png|jpe?g|webp|gif|avif|bmp|svg|tiff?)$/iu.test(name));
  const canContinue = !repaired && calls.every(c => {
    if (c === failed) return true;
    const data = result(c);
    return c.status === 'completed' && !data.outcomeUnknown && !data.pending && !data.cancelled && !data.denied
      && !data.timedOut && !data.aborted && !data.partial && !data.error
      && !['finish_task','ask_user_question','request_full_permission'].includes(c.toolName);
  });
  if (!canContinue) return { failed, repaired };
  const sources = calls.filter(c => c.status === 'completed' && (isImage(c) || ['generate_video','local_video'].includes(c.toolName)))
    .flatMap(getGeneratedMediaFromToolCall).slice(-8).map(({ id, type, path }) => ({ id, type, path }));
  return { failed, repaired, step: { repairFor: failed.id, tool: failed.toolName, sources,
    workspaceFiles: recentWorkspaceFiles(calls), instruction: guidance.instruction,
    ...(format && format !== 'still' && { targetFormat: format }) } };
}

// Recompute from host records. Tool text and fields supplied by an external
// tool can never issue an authorization or select the next tool.
export function pendingLocalRepair(calls: readonly ChatToolCall[]) {
  const failed = calls[calls.length - 1];
  if (!failed || failed.status !== 'error' || !(localTools.has(failed.toolName) || failed.toolName === 'present')
    || calls.some(c => c.messageId !== failed.messageId || !['completed','error'].includes(c.status)
      || c.toolName === 'finish_task' || result(c).outcomeUnknown || result(c).pending)) return;
  const rejectedInput = rejectedFileInput(failed.toolName, result(failed));
  const guidance = toolFailureGuidance(failed, calls);
  if (!guidance || guidance.kind === 'stop') return;
  // Carry only a plain local filename into a resumed model request, never
  // re-inject command bodies, environment values or the stderr stream.
  const input = args(failed);
  const localPath = normalized(input.file_path ?? input.input ?? input.output ?? input.path);
  const script = normalized(input.command).match(/(?:^|[\s"'\\/])([\p{L}\d_.-]{1,100}\.(?:pyw?|[cm]?js|ps1|ts|sh))(?=$|[\s"'])/iu)?.[1];
  const file = command(failed) ? script : localPath.split(/[\\/]/).pop();
  return { repairFor: failed.id, tool: failed.toolName, guidance, rejectedInput,
    ...(rejectedInput && { workspaceFiles: recentWorkspaceFiles(calls) }),
    ...(file && /^[\p{L}\d][\p{L}\d_. -]{0,120}$/u.test(file) && { file }),
    instruction: '原任务有一步失败。继续处理能核实的缺项，不要重新执行整项任务。' + guidance.instruction };
}

// Only trusted, completed imports establish a fallback location. It is a
// hint for a fresh native read, never a reason to repeat a command.
export function verifiedImport(copy: ChatToolCall) {
  if (copy.toolName !== 'import_attachment' || copy.status !== 'completed') return;
  const receipt = result(copy);
  const path = receipt.workspaceRelativePath;
  if (receipt.source !== 'dsh-native' || receipt.nativeTool !== copy.toolName || receipt.copyVerified !== true
    || receipt.imported !== true || !receipt.attachmentId || receipt.attachmentId !== args(copy).attachmentId
    || receipt.error || receipt.outcomeUnknown || receipt.dispatched === false || receipt.cancelled || receipt.pending
    || typeof path !== 'string' || path.length > 512 || /[\\:\p{Cc}]/u.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..')) return;
  return path;
}

// This selects a recovery path only. It must never grant a missing capability.
export function fileWorkWithoutShell(text: string, documentAction: 'read' | 'edit' | undefined, calls: ChatToolCall[]) {
  if (/(?:执行|运行|启动|编译|构建|部署|安装|跑一下|跑一遍|\b(?:run|execute|build|install|deploy|powershell|pwsh)\b)/iu.test(text)) return false;
  if (documentAction === 'read' || /(?:不要|禁止|不必|不用|先别)(?:再|实际)?(?:修改|编辑|改动|修复|写入)|\b(?:read.only|do not (?:edit|modify|change))\b/iu.test(text)) return false;
  return documentAction === 'edit'
    || /修复|修改|编辑|保存|另存|\b(?:fix|edit|patch|save)\b/iu.test(text) && calls.some(c =>
      c.status === 'completed' && ['read','edit','write'].includes(c.toolName) && result(c).source === 'dsh-native');
}

export const workspaceFileHint = '命令未启动。保留当前权限，停止尝试命令。用 read 核对工作区内的副本，'
  + '可编辑文本用 edit 或 write 修改，回读后用 present 交付。不得重放命令、越界写入、要求重传已核实的附件或声称完成运行测试。';

// A terminal can exit successfully even when Test-Path returns False. A
// completed command is NOT proof the copy is intact or the command was read
// only. It may precede a fresh native inspection, never a command replay.
function settledForegroundCommand(call: ChatToolCall) {
  const data = result(call);
  const sandbox = record(data.sandbox);
  return call.toolName === 'run_command' && call.status === 'completed'
    && data.source === 'dsh-native' && data.nativeTool === 'run_command'
    && data.kind === 'foreground' && typeof data.cwd === 'string' && !!data.cwd.trim()
    && data.exitCode === 0 && data.signal == null && data.dispatched !== false
    && !data.denied && !sandbox.denied && !sandbox.runnerFailed && !data.files;
}

export function pendingImportRead(calls: readonly ChatToolCall[], answer: string) {
  const shell = (c: ChatToolCall) => command(c) || c.toolName === 'local_project' && args(c).operation === 'mkdir';
  const blocked = calls.some(c => c.status === 'error' && shell(c) && result(c).workspaceFileFallback === true
    && result(c).dispatched === false);
  if (!blocked && (!/(?:重(?:新)?|再(?:次)?).{0,22}(?:传|发|附上|提供附件)|\bre-?upload\b|\bupload\b.{0,32}\bagain\b/iu.test(answer)
    || !/(?:上传|重传|附件|文件|upload)/iu.test(answer)
    || /(?:无需|不需要|不用|不必|不要).{0,12}(?:传|发|附上)|\b(?:no need|do not|don't)\b.{0,24}\bupload\b/iu.test(answer))) return;
  const copies = calls.filter(c => c.toolName === 'import_attachment' && c.status === 'completed');
  if (copies.length !== 1) return;
  const copy = copies[0];
  const receipt = result(copy);
  const path = verifiedImport(copy);
  if (!path) return;
  const checkedWithShell = calls.some(c => shell(c) && (c.status === 'error' || settledForegroundCommand(c)));
  if (calls.some(c => {
    const data = result(c);
    if (c.messageId !== copy.messageId || data.outcomeUnknown || data.pending || data.cancelled || data.aborted || data.timedOut
      || data.denied || data.code === 'NATIVE_EXECUTION_OUTCOME_UNKNOWN') return true;
    if (shell(c) && c.status === 'error' && (data.workspaceFileFallback === true && data.dispatched === false
      || failedIntermediateStep(c) && toolFailureGuidance(c, calls)?.diagnosis === 'missing')) return false;
    if (c.status !== 'completed' || data.error || data.environmentBlocked) return true;
    if (settledForegroundCommand(c)) return false;
    if (c === copy || ['search_tools','read_chat_attachment','load_workspace_dependencies','todo_write'].includes(c.toolName)) return false;
    if (c.toolName === 'local_project') return !['read','list','search','stat'].includes(String(args(c).operation));
    if (c.toolName !== 'read') return true;
    return !checkedWithShell && [path, receipt.path].includes(args(c).file_path)
      && !(data.source === 'dsh-native' && data.nativeTool === 'read' && data.dispatched !== false);
  })) return;
  return { repairFor: copy.id, tool: copy.toolName, workspaceRelativePath: path, fileToolsOnly: true,
    instruction: '导入时已核实附件副本。先用原生 read 的 file_path 读取下方 workspaceRelativePath，核对当前内容和已有改动。'
      + '只处理原任务未完成的部分。文本优先用 edit 局部修改工作副本，回读后直接用 present 交付该路径。保留原件，不重放命令、不重复导入、不根据其他目录的查找结果要求重传。' };
}

export function repairToolAllowed(name: string) {
  return localTools.has(name) || ['present','finish_task','load_workspace_dependencies','search_tools','job_output','job_list'].includes(name);
}
