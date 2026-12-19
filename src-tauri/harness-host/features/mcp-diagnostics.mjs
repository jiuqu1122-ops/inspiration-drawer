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

export async function callMcp(tool, args, signal) {
  signal.throwIfAborted();
  try {
    const result = await tool.execute(args, { signal });
    const refusal = blenderGenerationRefusal(tool.name, result);
    if (refusal) {
      throw Object.assign(new Error(refusal + '不要重发生成请求。新建工程可检索 blender_environment 定位本机 Blender。修改现有场景前须先核对连接。'), { code: 'MCP_TOOL_ERROR' });
    }
    return await projectMcpResult(tool.name, result, signal);
  }
  catch (error) {
    if (tool.name?.startsWith('mcp__keyshot__') && machineCode(error) === 'MCP_TOOL_ERROR'
      && /Pont KeyShot introuvable/i.test(message(error))) {
      throw Object.assign(new Error('MCP_TOOL_ERROR: 未找到 KeyShot 连接。请打开 KeyShot，在窗口 → 脚本控制台 → Scripts 中运行 MCP start，再检查连接。'), { code: 'MCP_TOOL_ERROR' });
    }
    throw mcpError(error, { dispatched: true, signal });
  }
}

export function mcpErrorPayload(error) {
  return { error: message(error), ...(machineCode(error) && { code: machineCode(error) }),
    ...(['unknown', 'not_dispatched'].includes(error?.outcome) && { outcome: error.outcome }) };
}
