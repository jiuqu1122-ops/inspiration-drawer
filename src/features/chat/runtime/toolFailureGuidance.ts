import { getGeneratedMediaFromToolCall, parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { isChatImageCreationTool } from '../tools/canvasImageApproval';
import { pendingImageNote, pendingImageRequests } from '../tools/chatImageOutputOperation';
import { isDshOfficeTool } from '../tools/dshWorkspaceTools';
import { isLocalFileWriter } from './chatDeliveryLedger';
import { failedIntermediateStep, isRecoverableRead } from './chatToolRecovery';
import { rejectedFileInput } from './nativeFileArguments';

type Fields = Record<string, unknown>;
const fields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' ? value : '';
const stream = (value: unknown) => text(fields(value) ? value.text : value).slice(-4096);

// Older bridges threw a plain Error without the structured request list.
// Do not infer a job ID or a successful submission from an arbitrary message.
export const isPendingImageError = (error: unknown) =>
  /^(?:Error:\s*)?(?:(?:IMAGE_TASK_RECOVERY_REQUIRED|AMBIGUOUS_SUBMIT|IMAGE_RESULT_PERSISTENCE_FAILED)\b|原任务结果待确认(?:[。.]|$))/iu
    .test((error instanceof Error ? error.message : text(error)).trim());

// Only fixed strings leave this module. Diagnostics can select a hint or narrow
// recovery, never prove that a command stopped or that a write had no effect.
const commandHints = {
  stopped: '本地进程超时后已停止，可能已产生部分结果。',
  powershell: '检查 PowerShell 参数、引号、转义和管道语法，核实命令在当前终端可用。',
  python: '核对 Python 解释器、报错位置的语法、缩进和参数类型。',
  python_import: '核对当前 Python 解释器、虚拟环境和模块名，优先使用已有依赖。',
  node: '核对 Node.js 版本、脚本语法和模块格式，检查参数类型。',
  node_import: '核对 Node.js 模块路径、项目依赖和导入方式，优先使用已有依赖。',
  missing: '核对工作目录、输入文件名和依赖路径。',
  encoding: '检查输入文件的实际编码和读取方式，保留原件。',
  command: '根据退出诊断检查命令参数、工作目录和环境依赖。',
};
type Guidance = {
  kind: 'fix_input' | 'inspect_output' | 'inspect_read' | 'local_alternative' | 'stop';
  instruction: string;
  diagnosis?: keyof typeof commandHints;
};
const stop = (instruction: string): Guidance => ({ kind: 'stop', instruction });
const doNotReplay = '停止重试此操作。保留现有结果，继续从其他只读证据核实，说明尚未确认的部分，不得换工具重放或声称成功。';
const constrained = '停止此操作，保留已有成果并说明受限原因。继续分析错误和已有证据，在允许的范围内查找独立的只读验证方式。不得绕过授权、付费或保护措施。';

function commandDiagnosis(command: string, detail: string, stopped: boolean): keyof typeof commandHints {
  if (stopped) return 'stopped';
  if (/PathNotFound|Cannot find path|找不到路径|找不到指定的路径/iu.test(detail)) return 'missing';
  if (/ParserError|CommandNotFoundException|ParameterBindingException|FullyQualifiedErrorId|无法将.+识别为.+命令/iu.test(detail)) return 'powershell';
  if (/ModuleNotFoundError|ImportError|No module named/iu.test(detail)) return 'python_import';
  if (/MODULE_NOT_FOUND|ERR_REQUIRE_ESM|Cannot find (?:module|package)/iu.test(detail)) return 'node_import';
  if (/Unicode(?:Decode|Encode)Error|invalid UTF-8|FS_NOT_TEXT/iu.test(detail)) return 'encoding';
  if (/ENOENT|FileNotFoundError|No such file or directory|FS_NOT_FOUND/iu.test(detail)) return 'missing';
  if (/Traceback \(most recent call last\)|IndentationError/iu.test(detail) || /\b(?:py|python[23]?)(?:\.exe)?\b/iu.test(command)) return 'python';
  if (/node:internal|Node\.js|npm (?:ERR!|error)/iu.test(detail) || /\b(?:node|npm|npx|pnpm|yarn)(?:\.exe|\.cmd)?\b/iu.test(command)) return 'node';
  return 'command';
}

const extraReads = new Set(['search_tools', 'search_assets', 'read_github_files', 'get_ui_prototype',
  'get_canvas_selection', 'get_canvas_selected_shapes', 'list_installed_skills', 'read_skill_resource', 'search_skill_resources']);
const fileOperations = new Set(['mkdir', 'write', 'replace', 'insert']);
const fileTools = new Set(['write', 'edit', 'import_attachment', 'document_convert', 'document_recalculate', 'document_render']);
const dedicated = /^(?:rhino_|dsh_plugin__|plugin_manager$|plugin_market$|create_dsh_plugin$|test_plugin_panel$|stage_plugin_panel$|create_forma_model$|local_video$|generate_video$|finish_task$|ask_user_question$|request_full_permission$|present$|job_(?:output|kill)$)/u;
const blocked = /denied|unauthori[sz]ed|forbidden|permission|EACCES|EPERM|protected|sandbox|read.only|not.allowed|requires.approval|cancel(?:ed|led)|用户拒绝|取消|不允许|禁止|只读|仅允许|未获准|拒绝访问|保护|权限|授权|确认后|沙盒|付费|积分不足|不重复|不能重复|不得重复/iu;
const sensitivePath = /(?:^|[\\/\s"'])(?:\.env(?:[.\s"']|$)|\.ssh\b|\.aws\b|\.git[\\/]|id_(?:rsa|ed25519)\b)|\.(?:pem|pfx|key)\b|^\\\\/iu;
const externalOrDestructive = /\b(?:ssh|scp|sftp|curl|wget|Invoke-(?:WebRequest|RestMethod|Command)|Send-MailMessage|git\s+(?:push|reset|clean)|npm\s+publish|gh\s+(?:release|pr)|deploy|publish|Remove-Item|rm|rmdir|del|erase|drop|truncate)\b|https?:\/\//iu;

// Limit advice per turn and target, even if the model changes the tool-call ID
// or superficial arguments. Never put the target itself into the returned hint.
function exhausted(call: ChatToolCall, args: Fields, previous: readonly ChatToolCall[]) {
  const target = (input: Fields) => text(input.file_path ?? input.path ?? input.output ?? input.fileName
    ?? input.attachmentId ?? input.workdir ?? input.url).trim().replace(/\\/g, '/').toLowerCase();
  const key = target(args);
  let count = 0;
  for (const prior of previous) {
    if (prior.id === call.id) break;
    if (prior.messageId !== call.messageId || prior.status !== 'error' || prior.toolName !== call.toolName) continue;
    const input = parseChatToolResult(prior.argumentsJson);
    if (fields(input) && input.operation === args.operation && target(input) === key && ++count >= 2) return true;
  }
  return false;
}

/** Advice only. Existing dispatch, permission, deduplication and verification gates still apply. */
export function toolFailureGuidance(call: ChatToolCall, previous: readonly ChatToolCall[], allowLocalMedia = false): Guidance | undefined {
  const name = call.toolName;
  if (dedicated.test(name) && name !== 'present') return;
  if (call.status === 'declined' || call.status === 'cancelled') return stop('操作已拒绝或取消。不要再次提交，保留已有进度。');
  if (call.status !== 'error') return;
  const args = parseChatToolResult(call.argumentsJson), result = parseChatToolResult(call.resultJson);
  if (name === 'present' && !rejectedFileInput(name, result)) return;
  if (!fields(args) || !fields(result)) return stop(doNotReplay);
  if (isChatImageCreationTool(name) && (pendingImageRequests(result).length
    || [result.code, result.error].some(isPendingImageError))) {
    return { kind: 'inspect_read', instruction: pendingImageNote };
  }
  const error = [result.code, result.error, result.reason, result.outcome].map(text).join(' ');
  const sandbox = fields(result.sandbox) ? result.sandbox : {};
  if (result.outcomeUnknown || result.outcome === 'unknown' || result.pending || result.resultOmitted
    || result.aborted || result.cancelled || result.reusedCompletedReceipt || result.signal != null
    || /prior_unknown|OUTCOME_UNKNOWN|RESULT_UNKNOWN|OUTCOME_UNCONFIRMED|IPC_RESPONSE_LOST|RPC_CONNECTION_LOST|结果未确认|结果未知/iu.test(error)) return stop(doNotReplay);
  if (name.startsWith('mcp__') && result.dispatched === undefined && !result.denied && !result.permissionDenied
    && !result.confirmationRequired && !result.requiresFullPermission && !result.paid && !result.externalWrite && !blocked.test(error)
    && (result.isError === true || /MCP_(?:READ_FAILED|TOOL_ERROR|SERVER_UNAVAILABLE)/u.test(error))) {
    if ((name === 'mcp__keyshot__wait_for_render' || name === 'mcp__keyshot__render_status')
      && /MCP_READ_FAILED/u.test(error) && typeof args.job_id === 'string' && /^[a-f0-9]{8}$/u.test(args.job_id)) {
      return { kind: 'inspect_read', instruction: '进度查询未成功。用 render_status 核对任务 ' + args.job_id
        + '，仍在渲染就继续用同一编号 wait_for_render，完成后核实输出文件。若状态也不可读，检查连接和窗口。不要重启渲染。' };
    }
    return { kind: 'inspect_read', instruction: '先核实故障发生在哪一步。工具列表只能说明服务已注册。请检查应用是否实际响应，主动检索 desktop_control 查看获准的窗口或弹窗，或只读检查相关错误记录。不要重复派发原请求，不得改动系统防护或读取凭据。需要用户协助时说明具体缺的一步。' };
  }
  if (result.environmentBlocked || sandbox.denied || sandbox.runnerFailed || result.protected || result.permissionDenied
    || result.confirmationRequired || result.requiresFullPermission || result.deliveryConflict || result.denied
    || result.externalWrite || result.paid || result.chargedCredits && result.chargedCredits !== '0' || blocked.test(error)) return stop(constrained);

  if (isChatImageCreationTool(name) && result.code === 'IMAGE_REFERENCE_MISSING' && result.dispatched === false) {
    return { kind: 'inspect_read', instruction: '未提交生图。核对本轮图片目录，较早的图片可用 list_chat_images 翻页查找。'
      + '确认目标后用原图的 attachmentId 修正引用，不要用其他图片代替。' };
  }
  if (isChatImageCreationTool(name) && result.code === 'IMAGE_REQUEST_CONFLICT'
    && result.dispatched === false && !exhausted(call, args, previous)) {
    return { kind: 'fix_input', instruction: '尚未提交生图。请按本次操作修正参数，避免超过用户要求的数量。' };
  }
  if (allowLocalMedia && (name === 'generate_image' || name === 'edit_image') && text(args.prompt).trim()
    && Number(args.count ?? 1) === 1 && text(result.error).trim() && !result.partial && !result.succeeded
    && !getGeneratedMediaFromToolCall(call).length && !result.timedOut && !result.jobId && !result.taskId
    && !/timeout|timed out|network error|fetch failed|connection (?:lost|reset)|pending|in progress|超时|断开|处理中|排队中|未确认|请先确认|尚未选定|审核|安全策略|moderation|content policy/iu.test(error)) {
    return { kind: 'local_alternative', instruction: '这次图片操作没有返回成品。请结合原任务状态和用户要求决定下一步。'
      + '可核对原请求、使用已有素材或已授权的本地工具、继续独立步骤。避免重复计费，如实说明未完成项。' };
  }

  if (name === 'skill' && result.code === 'PROJECT_SKILL_NOT_LISTED' && result.dispatched === false) {
    return { kind: 'inspect_read', instruction: '此名称不在项目技能目录中。GitHub 技能有独立目录，可用 list_installed_skills 核对安装状态、ID 和版本。不要重复按项目名称加载。' };
  }
  const command = name === 'run_command' || name === 'local_project' && args.operation === 'run'
    || name === 'local_computer' && args.operation === 'run_command';
  const read = isRecoverableRead(name, args) || extraReads.has(name);
  const file = name === 'present' || fileTools.has(name) || isLocalFileWriter(name) || name === 'local_project' && fileOperations.has(text(args.operation));
  // Unknown tools, remote writes, paid operations and interactive actions have
  // no generic retry contract, even if their payload claims a validation error.
  if (!command && !read && !file) return stop(constrained);
  if ([args.file_path, args.path, args.input, args.output, args.workdir, args.command].some(value => sensitivePath.test(text(value)))
    || command && externalOrDestructive.test(text(args.command))) return stop(constrained);
  if (exhausted(call, args, previous)) return stop('同一目标已多次失败。停止重复尝试，说明已核实的进度和具体阻碍。');

  const notSent = result.dispatched === false || result.notDispatched === true || result.outcome === 'needs_adjustment';
  if (notSent) {
    if (result.timedOut || result.dispatched === true || result.exitCode != null || result.partial || result.files
      || result.scriptExecuted || result.executionConfirmedStopped || result.documentChanged || result.written) return stop(doNotReplay);
    if (rejectedFileInput(name, result)) return { kind: 'fix_input', instruction: name === 'present'
      ? '交付未执行。核对本轮写入回执和文件内容，确保是用户要求的成品，不能拿原件、脚本或辅助工具代替。仅用 present 补交已核实的成品，格式为 {"files":[{"path":"实际成品路径"}]}。不要重新生成或付费。'
      : '命令尚未执行。使用原生工作区时省略 workdir，使用其他目录时核对权限和目录的绝对路径。修正参数后继续原任务，核对操作结果和数据是否已更新。' };
    return { kind: 'fix_input', instruction: '按本轮工具定义核对必填字段、类型、范围和目标。只在授权范围内修正有误的参数，避免原样提交。依据新回执验证结果。' };
  }
  if (read) {
    const detail = /FS_NOT_TEXT|invalid UTF-8/iu.test(error) ? '核实文件格式和编码，使用匹配的只读方式。'
      : /FS_NOT_FOUND|ENOENT|not found|未找到/iu.test(error) ? '先核对目录、文件名或来源标识，不要重跑生成步骤。'
        : '核对来源和读取范围，换用已获准的只读方式或其他可靠来源。';
    return { kind: 'inspect_read', instruction: detail + '验证读到的内容是否符合需求，无法核实的部分请标明。' };
  }
  if (command) {
    if (!failedIntermediateStep(call) || result.executionConfirmedStopped === false) return stop(doNotReplay);
    const detail = stream(result.stderr) + '\n' + stream(result.stdout);
    if (blocked.test(detail)) return stop(constrained);
    const diagnosis = commandDiagnosis(text(args.command), detail, result.timedOut === true);
    return { kind: 'inspect_output', diagnosis, instruction: commandHints[diagnosis]
      + '先只读核对已产生的文件和其他影响。禁止原样重放，涉及外部操作或影响不明时停止。仅修正已确认安全的本地步骤，随后核验退出状态和实际产物。' };
  }
  if (result.timedOut || isDshOfficeTool(name) && (result.source !== 'dsh-native' || result.nativeTool !== name)) return stop(doNotReplay);
  return { kind: 'inspect_output', instruction: '先只读核对目标文件、当前版本和已有内容，保留其他改动。仅在确认缺项且有权限时定向修正，避免覆盖或重复生成。回读验证内容和格式，结果不明时停止。' };
}
