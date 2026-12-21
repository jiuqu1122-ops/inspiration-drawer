import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { projectMcpResult } from './mcp-images.mjs';

const machineCode = error => {
  const seen = new Set();
  for (let item = error; item && !seen.has(item); item = item.cause) {
    seen.add(item);
    if (typeof item.code === 'string' && /^MCP_[A-Z_]+$/u.test(item.code)) return item.code;
  }
};
const message = error => String(error?.message ?? error ?? 'MCP 操作失败').slice(0, 4_000);
const failure = (code, text) => ({ ok: false, stage: 'preflight', code, message: text, durationMs: 0 });
const environmentValue = (env, name) => Object.entries(env ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
const templated = text => /\$\{|\{\{/u.test(text);

// Inspect paths only: never run an arbitrary configured command to ask its version,
// and never include argv, environment values, headers or credentials in diagnostics.
export async function preflightMcp(entry, { cwd = process.cwd(), env = process.env, platform = process.platform } = {}) {
  if (entry?.transport !== 'stdio') return;
  let directory = cwd;
  if (entry.cwd && !templated(entry.cwd)) {
    directory = resolve(cwd, entry.cwd);
    try { if (!(await stat(directory)).isDirectory()) return failure('MCP_CWD_INVALID', '工作目录不是文件夹，请检查本地 MCP 的工作目录。'); }
    catch { return failure('MCP_CWD_NOT_FOUND', '工作目录不存在或不可访问，请检查本地 MCP 的工作目录。'); }
  } else if (entry.cwd) return; // Credential templates are resolved only by the SDK.
  const command = entry.command;
  if (typeof command !== 'string' || !command.trim()) return failure('MCP_COMMAND_NOT_FOUND', '未设置本地 MCP 启动命令。');
  if (templated(command)) return;
  const path = environmentValue(entry.env, 'PATH') ?? environmentValue(env, 'PATH') ?? '';
  if (templated(path)) return;
  const extensions = platform === 'win32' && !extname(command)
    ? ['', ...(environmentValue(entry.env, 'PATHEXT') ?? environmentValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';')]
    : [''];
  const candidates = isAbsolute(command) || /[\\/]/u.test(command)
    ? [resolve(directory, command)]
    : [...(platform === 'win32' ? [directory] : []), ...path.split(platform === 'win32' ? ';' : delimiter).filter(Boolean)]
      .map(part => join(resolve(directory, part.replace(/^"|"$/gu, '')), command));
  for (const candidate of candidates) for (const extension of extensions) {
    try {
      const target = candidate + extension;
      if (!(await stat(target)).isFile()) continue;
      if (platform !== 'win32') await access(target, constants.X_OK);
      return;
    } catch { /* Next PATH candidate. */ }
  }
  return failure('MCP_COMMAND_NOT_FOUND', '找不到本地 MCP 启动程序，请检查启动命令及 PATH；尚未执行服务器工具。');
}

const interrupted = result => result?.ok === false && result.message === 'probe aborted';
const changing = error => /(?:manager|server).*(?:disposed|changing|stopped)|(?:disposed|changing).*manager/iu.test(message(error));

// Only a read-only connect/list probe can be repeated. A product tool is never
// retried here, regardless of whether its connection later becomes available.
export async function probeMcp({ getManager, settled = async () => {}, entry, name, pause = () => delay(250) }) {
  const preflight = await preflightMcp(entry);
  if (preflight) return preflight;
  for (let attempt = 1; attempt <= 2; attempt++) {
    await settled();
    let result;
    try { result = await getManager().probe(name); }
    catch (error) {
      if (attempt === 1 && changing(error)) { await pause(); continue; }
      return { ok: false, stage: 'connect', code: machineCode(error) ?? 'MCP_PROBE_FAILED', message: message(error), attempts: attempt };
    }
    if (attempt === 1 && interrupted(result) && result.closeConfirmed !== false && !result.cleanupError) { await pause(); continue; }
    return { ...result, attempts: attempt };
  }
}

export async function mcpStatus(manager) {
  const rows = manager.list();
  const entries = manager.config.servers.get();
  return Promise.all(rows.map(async row => {
    const diagnostic = await preflightMcp(entries[row.name]);
    return { ...row, ...(diagnostic ? { diagnostic } : {}) };
  }));
}

export function mcpError(error, { dispatched = false, signal } = {}) {
  const code = machineCode(error) ?? (signal?.aborted ? 'MCP_CANCELLED' : 'MCP_CALL_FAILED');
  const knownUnsent = ['MCP_SERVER_UNAVAILABLE', 'MCP_UNSUPPORTED_TASK_EXECUTION'].includes(code);
  const unknown = dispatched && !knownUnsent && code !== 'MCP_TOOL_ERROR';
  const detail = message(error);
  return Object.assign(new Error(`${unknown ? 'NATIVE_EXECUTION_OUTCOME_UNKNOWN: ' : ''}${code}: ${detail}`), {
    code, ...(unknown ? { outcome: 'unknown' } : knownUnsent ? { outcome: 'not_dispatched' } : {}),
  });
}

// Blender's generate_3d sometimes returns a refusal as *successful* MCP data.
// Require both representations of the same known refusal. Never infer failure
// from arbitrary tool text, a transport exception or a result containing a job.
function blenderGenerationRefusal(name, result) {
  if (name !== 'mcp__blender__generate_3d') return;
  const text = result?.structuredContent?.result;
  if (typeof text !== 'string' || Object.keys(result.structuredContent).length !== 1
    || !Array.isArray(result.content) || result.content.length !== 1
    || result.content[0]?.type !== 'text' || result.content[0].text !== text) return;
  if (text === 'Error: give exactly one of prompt or image.') {
    return 'Blender MCP 拒绝了生成请求。prompt 和 image 必须且只能提供一个。';
  }
  if (text === "Error generating model: Could not connect to Blender at localhost:9876. Make sure Blender is open and the addon's server is started (3D Viewport sidebar → MCP for Blender → Connect to MCP server).") {
    return 'Blender MCP 无法连接 localhost:9876。请检查 Blender 和插件服务的实际连接状态。';
  }
}

// keyshotmcp appends the same "Pont KeyShot introuvable" launch instructions
// to stale registration and socket errors. Prefer the original failure. Only
// an MCP_TOOL_ERROR confirms that the server actually answered the tool.
export function keyshotDiagnostic(error, code) {
  // Include one token of lookahead, so truncating the public diagnostic at
  // 4,000 characters cannot expose a credential split across that boundary.
  const detail = String(error?.message ?? error ?? '').slice(0, 4_064);
  if (code === 'MCP_TIMEOUT' || code === 'MCP_TIMED_OUT') {
    return 'KeyShot MCP 请求超时，未收到可靠回执。请先在 KeyShot 中核对执行结果，避免重复操作。';
  }
  if (code === 'MCP_SERVER_UNAVAILABLE') return 'KeyShot MCP 服务不可用，本次请求尚未派发。请检查 MCP 服务连接。';
  if (code === 'MCP_CONNECTION_CLOSED') return 'KeyShot MCP 连接已中断，未收到可靠回执。请先在 KeyShot 中核对执行结果。';
  if (code === 'MCP_TOOL_ERROR') {
    const files = /\bKEYSHOT_FILES_([A-Z]+)\b/u.exec(detail)?.[1];
    if (files) {
      const reason = {
        REGISTRATION: '文件连接登记无效。请检查当前用户和 MCP Files 脚本版本。',
        ACCESS: '无法读写当前用户的文件连接目录，请检查目录权限。',
        STALE: '文件连接会话已失效或发生变化，请核对当前 KeyShot 实例并运行 MCP Files。',
        SIZE: '文件请求超过 64 MiB，未发送。请缩小请求范围。',
        INVALID: '文件请求无法编码，未发送。请检查参数。',
        BUSY: '文件连接正忙，本次请求未发送。',
        EXPIRED: '请求到期前 KeyShot 未取走文件，请求已撤回。请检查脚本和弹窗。',
        TIMEOUT: '文件通信超时，无法确认执行结果。请先核对当前场景，避免重复执行。',
        LOST: '文件桥接连接中断，无法确认执行结果。请核对当前实例和场景。',
        PROTOCOL: '文件回执无效或过大，无法确认执行结果。请先核对场景。',
        REJECTED: /\(jeton\)/u.test(detail) ? '文件会话身份验证失败，请核对当前实例。'
          : /\(occupe\)/u.test(detail) ? '文件桥接正在处理其他任务。'
            : /\(commande_inconnue\)/u.test(detail) ? '文件桥接不支持此命令，请检查可用命令。'
              : '文件桥接返回命令错误，请核对参数和脚本日志。',
      }[files];
      return 'KeyShot ' + (reason ?? '文件连接异常，请检查 MCP Files 脚本。');
    }
    const accept = /\bKEYSHOT_BRIDGE_ACCEPT_ERROR:\s*(1\d{4})\b/u.exec(detail);
    if (accept) {
      const reason = accept[1] === '10013' ? '访问被拒绝，尚未确定限制来源' : '接收连接失败';
      return 'KeyShot 桥接在 accept() 阶段返回 WinError ' + accept[1] + '，' + reason + '。请核对本次桥接记录和目标应用状态。';
    }
    if (/\b(?:WinError\s+10061|ECONNREFUSED|connection refused)\b/iu.test(detail)) {
      const reason = /\bWinError\s+10061\b/iu.test(detail) ? '（WinError 10061）' : '';
      return 'KeyShot MCP 服务已响应，但桥接端口拒绝连接' + reason + '。请在 KeyShot 脚本控制台检查桥接是否仍在运行，并核对当前实例的端口。';
    }
    if (/\b(?:WinError\s+10060|ETIMEDOUT|timed out)\b|\(delai\)|KeyShot n'a pas répondu/iu.test(detail)) {
      return 'KeyShot MCP 服务已响应，但与 KeyShot 桥接通信超时。请检查 KeyShot 是否忙碌或有弹窗等待处理，先核对执行结果，避免重复操作。';
    }
    if (/\(client_deja_connecte\)/u.test(detail)) return 'KeyShot 桥接已被另一个客户端占用，请检查当前连接的客户端。';
    if (/\(occupe\)/u.test(detail)) return 'KeyShot 桥接已响应，正在处理其他任务。请等待当前任务完成。';
    if (/\(jeton\)/u.test(detail)) return 'KeyShot 桥接身份验证失败，请检查连接是否指向当前 KeyShot 实例。';
    if (/Connexion au pont KeyShot perdue/iu.test(detail)) return 'KeyShot MCP 服务已响应，但桥接连接中断。请先在 KeyShot 中核对执行结果。';
    if (/la fiche du pont est périmée/iu.test(detail)) return '已登记的 KeyShot 实例已失效，请检查当前 KeyShot 实例的桥接状态。';
    if (/Le pont KeyShot ne répond pas sur le port/iu.test(detail)) return 'KeyShot MCP 服务已响应，但无法连接已登记的桥接端口。请核对当前实例的桥接状态和端口。';
    if (/Pont KeyShot introuvable/iu.test(detail)) {
      return '未找到 KeyShot 连接登记。请先检查 KeyShot 脚本控制台，若桥接尚未启动，请运行 MCP Files。旧版可运行 MCP start 或 MCP start - Drawer。';
    }
  }
  // Preserve useful tool-specific feedback, but never echo the bridge's
  // 32-byte hexadecimal credential or an exception containing credentials.
  if (/token|jeton|authorization|bearer|api[_ -]?key|password|[a-f0-9]{64}/iu.test(detail)) {
    return 'KeyShot MCP 调用失败。错误详情可能包含凭据，已隐藏。';
  }
}

// FastMCP wraps en_texte(JSON) as a single text item, with an optional
// structured copy. Never return the payload, paths or exception to settings.
export function bridgeReply(result) {
  const items = result?.content;
  const text = items?.[0]?.text;
  if (result?.isError || !Array.isArray(items) || items.length !== 1 || items[0]?.type !== 'text'
      || typeof text !== 'string' || text.length > 256_000
      || (result.structuredContent !== undefined && result.structuredContent?.result !== text)) return;
  let data;
  try { data = JSON.parse(text); } catch { return; }
  if (data && typeof data === 'object' && !Array.isArray(data) && !data.error && data.success !== false && data.ok !== false) return data;
}

const waitTool = 'mcp__keyshot__wait_for_render';
const renderStatusTool = 'mcp__keyshot__render_status';

function keyshotRead(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  const job = typeof args.job_id === 'string' && /^[a-f0-9]{8}$/u.test(args.job_id);
  if (name === waitTool) {
    return job && keys.every(key => key === 'job_id' || key === 'timeout_s')
      && (args.timeout_s === undefined || (Number.isSafeInteger(args.timeout_s) && args.timeout_s >= 0));
  }
  if (name === renderStatusTool) return keys.length === 0 || (keys.length === 1 && (job || args.job_id === null));
  return ['mcp__keyshot__keyshot_status', 'mcp__keyshot__get_scene_info'].includes(name) && keys.length === 0;
}

// 1.1.1 implements wait_for_render entirely as render_status reads. Keep
// individual requests well below the MCP deadline. Leave headroom under
// the enclosing 15-minute tool deadline to pass progress back to the model.
async function waitForKeyshot(tool, args, signal, stillPreset) {
  const seconds = Math.min(args.timeout_s ?? 600, 720);
  const deadline = performance.now() + seconds * 1000;
  do {
    signal.throwIfAborted();
    if (!await stillPreset()) {
      throw Object.assign(new Error('KeyShot 配置已变化，已停止查询原任务。'), { code: 'MCP_SERVER_UNAVAILABLE' });
    }
    signal.throwIfAborted();
    const start = performance.now();
    const slice = Math.max(0, Math.min(15, Math.ceil((deadline - start) / 1000)));
    const result = await tool.execute({ job_id: args.job_id, timeout_s: slice }, { signal });
    signal.throwIfAborted();
    const job = bridgeReply(result);
    if (job?.job_id !== args.job_id || !['en_cours', 'termine', 'expire'].includes(job.etat)) {
      throw Object.assign(new Error('KeyShot 渲染状态回执无效，请核对原任务。'), { code: 'MCP_TOOL_ERROR' });
    }
    if (job.etat !== 'en_cours') return result;
    if (performance.now() >= deadline || slice === 0) {
      const text = JSON.stringify({ ...job, attente_depassee: true,
        nextAction: '渲染仍在进行。继续用同一个 job_id 调用 wait_for_render，直到完成或用户停止。不要重新调用 render_image。' });
      return { content: [{ type: 'text', text }], structuredContent: { result: text } };
    }
    // The bridge normally waits the full slice. Avoid a tight loop on early replies.
    const pause = 1000 - (performance.now() - start);
    if (pause > 0) await delay(pause, undefined, { signal });
  } while (true);
}

export async function callMcp(tool, args, signal, { presetKeyshot = false, stillPreset = () => presetKeyshot } = {}) {
  signal.throwIfAborted();
  const query = presetKeyshot && keyshotRead(tool.name, args);
  try {
    const result = query && tool.name === waitTool
      ? await waitForKeyshot(tool, args, signal, stillPreset)
      : await tool.execute(args, { signal });
    const refusal = blenderGenerationRefusal(tool.name, result);
    if (refusal) {
      throw Object.assign(new Error(refusal + '不要重发生成请求。新建工程可检索 blender_environment 定位本机 Blender。修改现有场景前须先核对连接。'), { code: 'MCP_TOOL_ERROR' });
    }
    return await projectMcpResult(tool.name, result, signal);
  }
  catch (error) {
    if (tool.name?.startsWith('mcp__keyshot__')) {
      const code = machineCode(error);
      const detail = keyshotDiagnostic(error, code);
      if (query && !signal.aborted && ['MCP_TIMEOUT', 'MCP_TIMED_OUT', 'MCP_CONNECTION_CLOSED', 'MCP_TOOL_ERROR'].includes(code)) {
        const tracking = tool.name === waitTool || tool.name === renderStatusTool;
        const diagnostic = tracking
          ? (code === 'MCP_TOOL_ERROR' && detail ? detail : '渲染进度查询未收到回复。')
            + ' 本次只查询进度，不代表渲染失败。用 render_status 核对原任务'
            + (args.job_id ? ' ' + args.job_id : '') + '，若仍在进行就继续等待。不要再次提交 render_image。'
          : code === 'MCP_TOOL_ERROR' ? detail ?? 'KeyShot 查询没有返回有效数据。'
          : 'KeyShot 只读查询未收到回复。';
        throw mcpError(Object.assign(new Error(code + ' · ' + diagnostic), { code: 'MCP_READ_FAILED' }));
      }
      // A reply from the MCP wrapper does not settle an interrupted mutation.
      if (presetKeyshot && code === 'MCP_TOOL_ERROR' && detail && /通信超时|桥接连接中断|文件回执无效/u.test(detail)) {
        throw mcpError(Object.assign(new Error(detail), { code: 'MCP_CONNECTION_CLOSED' }), { dispatched: true, signal });
      }
      if (detail) throw mcpError(Object.assign(new Error(detail), { code }), { dispatched: true, signal });
    }
    throw mcpError(error, { dispatched: true, signal });
  }
}

export function mcpErrorPayload(error) {
  return { error: message(error), ...(machineCode(error) && { code: machineCode(error) }),
    ...(['unknown', 'not_dispatched'].includes(error?.outcome) && { outcome: error.outcome }) };
}
