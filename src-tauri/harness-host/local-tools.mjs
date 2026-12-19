import { Context } from '@deepseek-ai/cordis';
import FsSandbox from '@deepseek-ai/dsh-fs-sandbox';
import BackgroundPwshExecutor from './features/background-pwsh.mjs';
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local';
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local';
import { createCuaApi } from '@deepseek-ai/dsh-cua/api';
import { NativeClient } from '@deepseek-ai/dsh-cua/native-client';
import { NativeScreenshotResult } from '@deepseek-ai/dsh-cua/protocol';
import { readJsonLines } from './features/json-lines.mjs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WindowsNativeRuntime } from './windows-native-runtime.mjs';
import { runProjectSsh } from './features/project-ssh.mjs';

const runtime = fileURLToPath(new URL('.', import.meta.url));
const ctx = new Context();
const input = readJsonLines(process.stdin);
const cancellation = new AbortController();
const signal = cancellation.signal;

// Keep each read comfortably inside the chat tool result envelope. A version
// and next offset let the caller continue without mixing two revisions.
const filePageBytes = 128_000;

async function project({ root, sandboxMode, args }) {
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandboxMode)) {
    throw new Error('本地执行缺少原生会话权限。');
  }
  const cwd = await realpath(root);
  const { operation, path = '.' } = args;
  await ctx.plugin(SessionProjection);
  await ctx.plugin(SandboxPolicy, { mode: sandboxMode, workspaceRoot: cwd });
  await ctx.plugin(FsSandbox, { cwd });
  const fs = ctx.fs;
  const target = await fs.resolve(path, { signal });
  if (operation === 'ssh' && sandboxMode !== 'danger-full-access') throw new Error('SSH 路线恢复需要会话的完全权限。');
  if (operation === 'run' || operation === 'mkdir' || operation === 'ssh') {
    const creating = operation === 'mkdir';
    if (!creating && (typeof args.command !== 'string' || !args.command.trim())) throw new Error('请输入完整的 PowerShell 命令');
    if (creating && sandboxMode === 'read-only') throw new Error('FS_SANDBOX_DENIED: 只读范围无法创建目录');
    const workdir = creating ? cwd : await realpath(target.targetKey);
    await ctx.plugin(SubprocessLocal);
    await ctx.plugin(SandboxLocal);
    await ctx.plugin(BackgroundPwshExecutor, { cwd });
    const execute = async (command, timeoutMs) => {
      const execution = await ctx.shell.execute(ctx.shell.resolve({ command, workdir, timeoutMs, onExpiry: 'kill', signal }));
      const result = await execution.result();
      // The SDK resolves result() after proc.done. A killed local process
      // with a real exit receipt can be inspected, but its writes may remain.
      // Stopping an SSH client says nothing about the remote command.
      const stopped = operation === 'run' && result.timedOut && !signal.aborted && !result.aborted
        && execution.status === 'killed' && Number.isInteger(result.exitCode) && result.sandbox?.denied === false;
      return {
        exitCode: result.exitCode, timedOut: result.timedOut,
        ...(stopped && { executionConfirmedStopped: true, timeoutMs: result.timeoutMs }),
        stdout: result.stdout?.text, stderr: result.stderr?.text, sandbox: result.sandbox,
      };
    };
    if (operation === 'ssh') {
      if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1 || args.timeoutMs > 600000)) {
        throw new Error('SSH 超时范围为 1 至 600000 毫秒。');
      }
      return runProjectSsh({ options: args.ssh, command: args.command, execute, timeoutMs: args.timeoutMs, signal });
    }
    const command = creating
      ? `[void][System.IO.Directory]::CreateDirectory('${target.targetKey.replaceAll("'", "''")}')`
      : args.command;
    const result = await execute(command, args.timeoutMs);
    if (creating) {
      if (result.exitCode !== 0 || result.timedOut || result.sandbox?.denied || result.sandbox?.runnerFailed) {
        throw new Error(result.stderr || 'DSH 沙盒内未能创建目录。');
      }
      return { path, created: true };
    }
    return result;
  }

  if (operation === 'list') {
    const entries = await fs.listDir(target, signal);
    const offset = args.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效的目录列表起始位置');
    const page = entries.slice(offset, offset + 1000);
    const truncated = offset + page.length < entries.length;
    return { path, entries: page.map(entry => ({ name: entry.name, type: entry.type, bytes: entry.size })),
      truncated, ...(truncated && { nextOffset: offset + page.length }) };
  }
  if (operation === 'read') {
    const info = await fs.stat(target, signal);
    if (info?.type !== 'file') throw new Error('请选择文本或代码文件');
    if (typeof args.version === 'string' && info.version !== args.version) throw new Error('FS_STALE_VERSION: 文件已变化，请从头读取。');
    const offset = args.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > info.size) throw new Error('无效的文件字节偏移');
    const bytes = await fs.readByteRange(target, { offset, length: filePageBytes }, signal);
    const next = await fs.stat(target, signal);
    if (next?.version !== info.version) throw new Error('FS_STALE_VERSION: 读取期间文件已变化，请重试。');
    const truncated = offset + bytes.length < info.size;
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: offset !== 0 }).decode(bytes, { stream: truncated });
    const bomBytes = offset === 0 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    return { path, content, version: info.version, truncated,
      ...(truncated && { nextOffset: offset + Buffer.byteLength(content) + bomBytes }) };
  }
  if (operation === 'replace') {
    const changed = await fs.editText(target, {
      oldString: args.oldText, newString: args.newText, replaceAll: false,
    }, { version: args.version }, signal);
    return { path, operation: 'update', version: changed.version };
  }
  if (operation === 'insert') {
    const info = await fs.stat(target, signal);
    if (info?.type !== 'file' || info.version !== args.version) throw new Error('FS_STALE_VERSION: 文件版本已改变，请重新读取。');
    const bytes = await fs.readByteRange(target, { offset: 0, length: info.size }, signal);
    const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const endings = [...original.matchAll(/\r?\n/g)];
    const count = endings.length + (original && !original.endsWith('\n') ? 1 : 0);
    const line = args.afterLine;
    if (!Number.isSafeInteger(line) || line < 0 || line > count || typeof args.newText !== 'string' || !args.newText.trim()) throw new Error('插入行号或内容无效。');
    const offset = line === 0 ? (original.startsWith('\uFEFF') ? 1 : 0) : endings[line - 1]?.index + endings[line - 1]?.[0].length || original.length;
    const eol = endings[0]?.[0] ?? '\n';
    const text = args.newText.replace(/\r?\n/g, eol).replace(/(?:\r?\n)+$/, '');
    const prefix = line === count && line > endings.length ? eol : '';
    const suffix = offset < original.length || original.endsWith('\n') ? eol : '';
    const content = original.slice(0, offset) + prefix + text + suffix + original.slice(offset);
    const written = await fs.writeText(target, content, { kind: 'replaceIfVersion', version: args.version }, signal);
    return { path, operation: written.operation, version: written.version };
  }
  if (operation === 'write') {
    if (typeof args.content !== 'string') throw new Error('请传入要写入的 UTF-8 文本');
    const intent = typeof args.version === 'string' ? { kind: 'replaceIfVersion', version: args.version } : { kind: 'createIfAbsent' };
    const written = await fs.writeText(target, args.content, intent, signal);
    return { path, operation: written.operation, version: written.version };
  }
  throw new Error('未知的本地项目操作');
}

// Discovery returns selectors; every selected-app operation is admitted by
// the host using the application's identity returned on this native connection.
const desktopReads = ['get_capabilities', 'list_apps', 'list_windows', 'observe', 'list_actions', 'screenshot'];
const readMethods = ['getCapabilities', 'listApps', 'getApp', 'listWindows', 'getState', 'listActions'];
const windowIdPattern = /^[1-9][0-9]{0,18}$/;
const elementIdPattern = /^-?\d{1,10}(?:\/-?\d{1,10}){0,15}$/;
const validAppId = id => typeof id === 'string' && id === id.trim() && id.length > 0 && id.length <= 4096 && !/^[\\/]{2}|[\r\n\0]/.test(id);
const axDefaults = { maxElements: 2000, maxDepth: 25 };
const treePageSize = 128_000;
class ReadRefusal extends Error {}

let pendingAccess;
async function authorizeApp(app) {
  const identity = app?.authorization;
  if (app?.running !== true) throw new ReadRefusal('APP_NOT_RUNNING: 请先手动打开指定应用');
  if (!/^[0-9a-f]{64}$/.test(identity?.id) || !identity.name) {
    throw new ReadRefusal('NATIVE_PROTOCOL: 无法验证应用身份');
  }
  const gate = Promise.withResolvers();
  pendingAccess = gate;
  const abort = () => gate.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    process.stdout.write(JSON.stringify({ applicationAccess: {
      id: identity.id, name: identity.name, executablePath: identity.executablePath,
    } }) + '\n');
    if (await gate.promise !== identity.id) throw new ReadRefusal('APP_ACCESS_DENIED: 当前会话未授权访问该应用');
  } finally {
    pendingAccess = undefined;
    signal.removeEventListener('abort', abort);
  }
}

async function readComputer({ operation, appId, windowId, elementId, offset = 0, ...options }, call) {
  let snapshotId, nativeTruncated;
  const cua = createCuaApi(async ({ method, params }) => {
    switch (method) {
      case 'getCapabilities': {
        const { permissions, sessionLocked } = await call(method);
        // alpha.4 rechecks capabilities when getApp creates its scoped facade.
        // A lock or permission change between the initial check and consent must stop here too.
        if (!['get_capabilities', 'list_apps'].includes(operation)) {
          if (sessionLocked !== false) throw new ReadRefusal('SESSION_LOCKED: 无法确认 Windows 会话已解锁');
          if (operation === 'screenshot' ? !permissions?.screenRecording : !permissions?.accessibility) {
            throw new ReadRefusal('PERMISSION_DENIED: Windows 当前不可用');
          }
        }
        return { permissions, sessionLocked, platform: 'windows', methods: readMethods,
          keyboard: [], systemInput: false, appLevelAccessibility: false, browser: false, coordinateSpace: 'screenshot-pixels' };
      }
      case 'listApps':
        return (await call(method)).filter(app => validAppId(app?.id));
      case 'getApp':
        return call(method, params);
      case 'listWindows':
        return (await call(method, params)).filter(w => w && !w.cacheOnly && typeof w.windowId === 'string' && windowIdPattern.test(w.windowId));
      case 'getState':
      case 'listActions': {
        if (params.windowId !== windowId) throw new ReadRefusal('INVALID_ARGUMENT: 缺少明确的目标窗口');
        const result = await call(method, params);
        if (method === 'getState') ({ snapshotId, truncated: nativeTruncated } = result);
        return result;
      }
      default: throw new ReadRefusal('UNSUPPORTED: 只读窗口检查不支持该操作');
    }
  });
  if (operation === 'list_apps') {
    const apps = await cua.listApps();
    return { apps: apps.map(({ id, displayName, isRunning }) => ({ id, name: displayName, isRunning })) };
  }
  const { permissions, sessionLocked } = await cua.getCapabilities();
  if (operation === 'get_capabilities') return { platform: 'windows', sessionLocked, permissions };
  if (sessionLocked !== false) throw new ReadRefusal('SESSION_LOCKED: 无法确认 Windows 会话已解锁');
  if (operation === 'screenshot' ? !permissions.screenRecording : !permissions.accessibility) {
    throw new ReadRefusal('PERMISSION_DENIED: Windows 当前不可用');
  }
  const app = await cua.getApp(appId);
  if (operation === 'list_windows') return { appId, windows: await app.getWindows() };
  const win = await app.getWindow(windowId);
  if (operation === 'screenshot') {
    const capture = NativeScreenshotResult.parse(await call('screenshot', { appHandle: app.appHandle, windowId }));
    if (capture.windowId !== windowId) throw new ReadRefusal('NATIVE_PROTOCOL: 截图属于另一个窗口');
    return { ...capture, source: 'desktop', appId };
  }
  if (operation === 'click') {
    await win.getAccessibilityTree({ maxElements: 1, maxDepth: 1 });
    return { appHandle: app.appHandle, windowId: win.windowId, snapshotId };
  }
  for (const [key, max] of [['maxElements', 10000], ['maxDepth', 100]]) {
    const value = options[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) {
      throw new ReadRefusal('INVALID_ARGUMENT: 无效的辅助功能读取范围');
    }
  }
  const tree = await win.getAccessibilityTree({
    maxElements: options.maxElements ?? axDefaults.maxElements,
    maxDepth: options.maxDepth ?? axDefaults.maxDepth,
    ...(typeof options.details === 'boolean' && { details: options.details }),
    ...(typeof options.includeMenus === 'boolean' && { includeMenus: options.includeMenus }),
  });
  if (operation === 'observe') {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > tree.length) {
      throw new ReadRefusal('INVALID_ARGUMENT: 无效的观察分页位置');
    }
    const end = offset + treePageSize;
    const cut = tree.length <= end ? tree.length : tree.lastIndexOf('\n', end - 1) + 1;
    const next = cut > offset ? cut : end;
    return { appId, windowId: win.windowId, tree: tree.slice(offset, next),
      truncated: nativeTruncated || next < tree.length, ...(next < tree.length && { nextOffset: next }) };
  }
  if (operation !== 'list_actions') throw new ReadRefusal('UNSUPPORTED: 未知的窗口检查');
  const actions = await win.listActions(elementId);
  return { appId, windowId: win.windowId, elementId, actions };
}

// DSH aggregates native request and teardown errors. Retain their codes only:
// native messages can contain application data, screenshots or helper paths.
function nativeCodes(error) {
  const errors = error instanceof AggregateError ? error.errors : [error];
  return [...new Set(errors.slice(0, 8).map(e => e?.code).filter(code =>
    typeof code === 'string' && /^[A-Z][A-Z_]{1,48}$/.test(code)))];
}

function publicReadError(error) {
  if (error instanceof ReadRefusal) return error;
  const codes = nativeCodes(error);
  const detail = codes.includes('NATIVE_CLEANUP')
    ? '桌面助手未确认清理完成，未返回窗口内容。请重新列出目标窗口后再检查。'
    : '无法完成指定的桌面检查；没有返回窗口内容。';
  return Object.assign(new ReadRefusal(`${codes.join(' / ') || 'NATIVE_PROTOCOL'}: ${detail}`), { codes });
}

async function computer({ type, tool, args }) {
  if (type !== 'start' || tool !== 'desktop_control') throw new Error('UNSUPPORTED: 未知的桌面请求');
  const op = args.operation, focus = op === 'focus';
  const read = desktopReads.includes(op);
  if (!read && !['focus', 'click', 'type', 'press_key'].includes(op)) throw new Error('UNSUPPORTED: 未知的电脑操作');
  if (!['get_capabilities', 'list_apps'].includes(op) && !validAppId(args.appId)) throw new Error('INVALID_ARGUMENT: 请先从应用列表选择明确的 appId');
  if (!['get_capabilities', 'list_apps', 'list_windows'].includes(op) && (typeof args.windowId !== 'string' || !windowIdPattern.test(args.windowId))) {
    throw new Error('INVALID_ARGUMENT: 请先列出窗口，再确认具体的 windowId');
  }
  if (op === 'list_actions' && (typeof args.elementId !== 'string' || !elementIdPattern.test(args.elementId))) throw new Error('INVALID_ARGUMENT: 请从同一窗口的观察中选择 elementId');
  await ctx.plugin(SubprocessLocal);
  const cfg = {
    helperPath: join(runtime, 'cua', 'dsh-cua-windows.exe'), cwd: runtime,
    timeoutMs: 60_000, connectTimeoutMs: 60_000, screenshotTimeoutMs: 60_000, axTimeoutMs: 60_000,
    maxRequestBytes: 1024 * 1024, maxResponseBytes: 32 * 1024 * 1024, graceMs: 3000,
    textEventIntervalMs: 0, maxClickHoldMs: 5000,
  };
  const owner = { subprocess: ctx.subprocess };
  const native = new WindowsNativeRuntime(owner, 25, cfg.timeoutMs);
  const client = new NativeClient(owner, cfg, (_, config) => native.connect(config));
  const call = async (method, params = {}) => {
    const result = await client.request(method, params, signal);
    if (method === 'getApp') await authorizeApp(result);
    return result;
  };
  let failure;
  try {
    if (read || op === 'click') {
      const result = await readComputer(args, call).catch(error => { throw publicReadError(error); });
      if (op !== 'click') return result;
      const { appHandle, windowId, snapshotId } = result;
      return await call('click', { appHandle, windowId, snapshotId, x: args.x, y: args.y, clickCount: 1 });
    }
    // Probe on this same connection; legacy helpers only know app-wide activation.
    if (focus && (await call('getCapabilities'))?.activateWindowVersion !== 1) {
      throw new Error('UNSUPPORTED: 当前电脑助手不支持按 windowId 聚焦；请手动切换到目标窗口');
    }
    const { appHandle, running } = await call('getApp', { selector: args.appId });
    if (running !== true || typeof appHandle !== 'string' || !appHandle) throw new Error('请先手动打开指定应用');
    const target = { appHandle, windowId: args.windowId };
    if (focus) {
      const result = await call('activateWindow', target).catch(error => {
        if (error?.code !== 'FOREGROUND_DENIED') throw error;
        throw new ReadRefusal('FOREGROUND_DENIED: Windows 未允许切换前台窗口。请勿重复抢占焦点。可在授权范围内读取后台窗口，输入前请用户手动切换。');
      });
      if (result?.dispatched !== true || result.windowId !== target.windowId) {
        throw new Error('FOCUS_UNCONFIRMED: 无法确认指定窗口已在前台；请重新观察，不要重放操作');
      }
      return result;
    }
    if (args.operation === 'type') return await call('typeText', { ...target, text: args.text });
    if (args.operation === 'press_key') return await call('pressKey', { ...target, key: args.key, modifiers: args.modifiers || [] });
    throw new Error('未知的电脑操作');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Always close the channel before the helper. A rejected dispose must
    // withhold the result without replacing a refusal or timeout with cleanup.
    const cleanup = [];
    for (const resource of [client, native]) {
      try { await resource.dispose(); } catch (error) { cleanup.push(error); }
    }
    if (cleanup.length) {
      const priorCodes = failure instanceof ReadRefusal ? failure.codes ?? [] : nativeCodes(failure);
      const codes = new Set([...priorCodes, 'NATIVE_CLEANUP', ...cleanup.flatMap(nativeCodes)]);
      const prior = failure instanceof ReadRefusal && !failure.codes ? failure.message + ' ' : '';
      const advice = read ? '未返回窗口内容。请重新列出目标窗口后再检查。' : '请核对实际窗口状态，不要自动重放操作。';
      throw new Error(`${prior}${[...codes].join(' / ')}: 桌面助手未确认清理完成。${advice}`);
    }
  }
}

let started = false;
input.on('line', line => {
  let frame;
  try { frame = JSON.parse(line); } catch { cancellation.abort(); return; }
  if (frame.type === 'cancel') { cancellation.abort(); return; }
  if (frame.type === 'application_access') { pendingAccess?.resolve(frame.allowedId); return; }
  if (started) return;
  started = true;
  const operation = frame.type === 'store_attachment'
    ? async () => (await import('./features/chat-file-attachments.mjs')).storeChatFile(ctx, frame, signal)
    : frame.tool === 'local_project' ? project : computer;
  void operation(frame).then(result => ({ result }), error => {
    const detail = String(error.message || error);
    if (error.code === 'SANDBOX_UNAVAILABLE' && process.platform === 'win32') {
      return { error: `DSH 没能启用 Windows 沙盒，命令未执行。请检查当前账户是否对选定工作区和临时目录拥有完全控制权限。\n${detail}` };
    }
    return { error: detail };
  })
    .then(response => process.stdout.write(`${JSON.stringify(response)}\n`))
    .finally(async () => {
      input.close();
      await ctx.fiber.dispose();
      process.stdin.pause();
    });
});
