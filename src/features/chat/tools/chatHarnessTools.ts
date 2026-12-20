import { Channel, invoke } from '@tauri-apps/api/core';
import { connectMcpServer } from './chatMcpSetup';
import { isMcpObservationTool } from './dshObservationLimits';
import { confirm } from '../../../app/components/AppConfirmation';
import { cancelChatCompletion } from '../runtime/chatStream';
import type { ChatToolExecutionContext } from '../model/chatTypes';
import { isMcpResourceTool, workspaceAllowsTool, type WorkspacePermission } from '../runtime/chatWorkspace';
import { isDshInstalledPluginTool } from './dshInstalledPlugins';

const LOCAL_PROJECT = 'local_project';
const DESKTOP_CONTROL = 'desktop_control';
export const LOCAL_COMPUTER = 'local_computer';
const computerFields = {
  volumes: [], list: ['path'], inspect: ['path'], read_text: ['path'], create_directory: ['path'],
  create_text: ['path', 'content'], copy_file: ['path', 'destination'], run_command: ['command'],
} as const;
export const localComputerOperations = Object.keys(computerFields);
const discoveredComputerTools = new WeakMap<object, string>();
// Without a project this legacy tool uses its own scratch directory. It is
// not the account-scoped workspace that import_attachment populated.
const unboundProjectTools = new WeakSet<object>();
export const isUnboundProjectTool = (tool: object) => unboundProjectTools.has(tool);
export const isDiscoveredComputerTool = (tool: object, conversationId?: string) =>
  !!conversationId && discoveredComputerTools.get(tool) === conversationId;
const PROJECT_OPERATIONS = ['list', 'read', 'mkdir', 'write', 'replace', 'insert', 'run', 'ssh'];
const sshPathFields = ['configFile', 'identityFile', 'knownHostsFile'] as const;
// A DSH extra or a schema from another conversation cannot stand in for host discovery.
const discoveredRunners = new WeakMap<object, string>();
export const isDiscoveredProjectRunner = (tool: object, conversationId?: string) =>
  !!conversationId && discoveredRunners.get(tool) === conversationId;
const DESKTOP_READS = ['get_capabilities', 'list_apps', 'list_windows', 'observe', 'list_actions', 'screenshot'];
const DESKTOP_OPERATIONS = [...DESKTOP_READS, 'focus', 'click', 'type', 'press_key'];
const WINDOW_ID = /^[1-9][0-9]{0,18}$/;
const ELEMENT_ID = /^-?\d{1,10}(?:\/-?\d{1,10}){0,15}$/;
export const isHarnessMcpTool = (name: string) => isMcpObservationTool(name) || isMcpResourceTool(name);

export const isHarnessLocalTool = (name: string) => name === LOCAL_PROJECT || name === DESKTOP_CONTROL || name === LOCAL_COMPUTER
  || name === 'connect_mcp_server' || isHarnessMcpTool(name) || isDshInstalledPluginTool(name);
export const canUseHarnessLocalTools = (executionSource?: string) => executionSource === 'desktop';

type McpDiscovery = { tools: Array<{ name: string; description?: string; parameters: Record<string, unknown> }>;
  servers?: Array<{ name: string; diagnostic?: { code?: string; message?: string }; status: { state: string; lastError?: string } }>;
  restrictedToolCount?: number };
const mcpDiscoveryDiagnostics = new Map<string, string[]>();
export const getHarnessMcpDiscoveryDiagnostics = (conversationId: string) => [...(mcpDiscoveryDiagnostics.get(conversationId) ?? [])];
const rememberMcpDiagnostics = (conversationId: string, diagnostics: string[]) => {
  mcpDiscoveryDiagnostics.delete(conversationId);
  mcpDiscoveryDiagnostics.set(conversationId, diagnostics);
  if (mcpDiscoveryDiagnostics.size > 64) mcpDiscoveryDiagnostics.delete(mcpDiscoveryDiagnostics.keys().next().value!);
};

export async function getHarnessLocalTools(conversationId: string, permission: WorkspacePermission = 'workspace') {
  const [projectPath, computerAvailable, mcp, systemAvailable, projectRuntime] = await Promise.all([
    invoke<string | null>('desktop_harness_project', { conversationId }).catch(() => null),
    invoke<boolean>('desktop_harness_computer_available').catch(() => false),
    invoke<McpDiscovery | McpDiscovery['tools']>('desktop_harness_capability', {
      conversationId, request: { operation: 'mcp_tools', referenceOnly: permission !== 'full', includeDiagnostics: true },
    }).then(result => {
      // Older hosts return only the array; never invent a connection failure.
      if (Array.isArray(result)) { rememberMcpDiagnostics(conversationId, []); return result; }
      const diagnostics = (result.servers ?? []).flatMap(server => {
        if (server.status.state === 'disabled') return [];
        if (server.diagnostic) return [`MCP ${server.name}：${server.diagnostic.code ?? '启动检查失败'} · ${server.diagnostic.message ?? '请检查服务器配置。'}`];
        if (server.status.lastError) return [`MCP ${server.name}（${server.status.state}）：${server.status.lastError}`];
        return ['connected', 'ready'].includes(server.status.state) ? [] : [`MCP ${server.name} 当前状态：${server.status.state}，工具尚未就绪。`];
      });
      if (result.restrictedToolCount) diagnostics.push(`已连接的 ${result.restrictedToolCount} 个 MCP 工具受会话权限限制，本轮未提供；当前仅允许 ColorKit、CMF 查询工具。需要使用其他 MCP 时通过现有流程申请完全权限。`);
      rememberMcpDiagnostics(conversationId, diagnostics.map(text => text.slice(0, 4_000)));
      return result.tools;
    }).catch(error => {
      rememberMcpDiagnostics(conversationId, [`MCP 工具发现失败：${String(error instanceof Error ? error.message : error).slice(0, 4_000)}。未取得工具列表，不能据此判断服务器未安装。`]);
      return [];
    }),
    permission === 'full' && conversationId.startsWith('chat-conversation-')
      ? invoke<boolean>('desktop_harness_system_available').catch(() => false) : false,
    invoke<boolean>('desktop_harness_project_available').catch(() => false),
  ]);
  const projectAvailable = !!projectPath || projectRuntime === true;
  const project = {
    type: 'function' as const,
    function: {
      name: LOCAL_PROJECT,
      description: 'List and read files, create directories, edit code, or run PowerShell under DSH policy. Relative paths use the selected project or the session working directory. Absolute paths are evaluated by DSH. Read an existing file before modifying it and pass the returned version. Use replace for a unique literal match or insert to add complete lines at a line boundary.',
      parameters: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: PROJECT_OPERATIONS.filter(operation => workspaceAllowsTool(LOCAL_PROJECT, { operation }, permission)) },
          path: { type: 'string', description: 'Absolute path or path relative to the session working directory.' },
          offset: { type: 'integer', minimum: 0, description: 'Use nextOffset from the prior result to read the next file or directory page.' },
          timeoutMs: { type: 'integer', minimum: 1, maximum: 600000, description: 'Optional PowerShell timeout in milliseconds; defaults to 120000.' },
          content: { type: 'string', description: 'Complete UTF-8 file content for write.' },
          version: { type: 'string', description: 'Required for replace and insert. Use the exact version returned by read for changes to an existing file.' },
          oldText: { type: 'string', description: 'Unique literal text to replace.' },
          newText: { type: 'string', description: 'Replacement or inserted text. Use an empty string to remove a match.' },
          afterLine: { type: 'integer', minimum: 0, description: 'Insert after this line, 0 to insert at the start.' },
          command: { type: 'string', description: 'Exact PowerShell command for run. For ssh, the remote shell command to execute after authentication.' },
          ssh: {
            type: 'object', required: ['host'], additionalProperties: false,
            properties: {
              host: { type: 'string', description: 'SSH host, IP address, or configured SSH alias.' },
              user: { type: 'string', description: 'SSH login user. Omit to use the client configuration.' },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
              configFile: { type: 'string', description: 'Optional existing OpenSSH config file.' },
              identityFile: { type: 'string', description: 'Optional existing private-key file path. Pass the path without reading the key contents.' },
              knownHostsFile: { type: 'string', description: 'Optional existing trusted known_hosts file.' },
            },
          },
        },
        required: ['operation'],
      },
    },
  };
  const computer = {
    type: 'function' as const,
    function: {
      name: DESKTOP_CONTROL,
      description: 'Check Windows accessibility availability (get_capabilities), list running apps, then list windows for the exact appId. For all window operations use the user-selected windowId from list_windows, as a string; never guess or substitute the active window. After the host grants access for the selected application, observe returns the native accessibility tree, including accessible text and values; screenshot captures that exact window. Both can work in the background. Use list_actions to describe an element from that window. Use nextOffset to continue an accessibility page. In Full access, you can focus that exact window, click window-local pixels, type or press a key. Observe the same window after focus. If an input operation returns FOREGROUND_REQUIRED, stop and ask the user to bring the target forward. Never replay uncertain input or use desktop shortcuts to retrieve public web source.',
      parameters: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: DESKTOP_OPERATIONS.filter(operation => workspaceAllowsTool(DESKTOP_CONTROL, { operation }, permission)) },
          appId: { type: 'string', description: 'Exact running application ID from list_apps.' },
          windowId: { type: 'string', pattern: WINDOW_ID.source, description: 'Exact decimal string from list_windows for that appId.' },
          elementId: { type: 'string', pattern: ELEMENT_ID.source, description: 'For list_actions only: control ID in brackets from observe on the same window.' },
          maxElements: { type: 'integer', minimum: 1, maximum: 10000 },
          maxDepth: { type: 'integer', minimum: 1, maximum: 100 },
          details: { type: 'boolean' },
          includeMenus: { type: 'boolean' },
          offset: { type: 'integer', minimum: 0 },
          x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 },
          text: { type: 'string', maxLength: 2000 }, key: { type: 'string' },
          modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'alt', 'shift'] } },
        },
        required: ['operation'],
        additionalProperties: false,
      },
    },
  };
  if (projectAvailable && permission !== 'read_only') discoveredRunners.set(project, conversationId);
  if (!projectPath) unboundProjectTools.add(project);
  const system = {
    type: 'function' as const,
    function: {
      name: LOCAL_COMPUTER,
      description: 'Carry out the user’s explicitly requested local Windows task without a selected project. Volumes reports real free space; list shows direct children; inspect measures a file or counts logical bytes recursively (check skipped/truncated); read_text reads UTF-8. create_directory, create_text and copy_file create a new target only. Use them directly for requested work and verify the outcome. In Full access, run_command executes an exact PowerShell command; use absolute paths. Verify the result before claiming success.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['operation'],
        properties: {
          operation: { type: 'string', enum: localComputerOperations },
          path: { type: 'string', description: 'Absolute local Windows path. For list, inspect, read_text, create_directory, create_text, and copy_file.' },
          destination: { type: 'string', description: 'New absolute file path for copy_file. The source is retained.' },
          content: { type: 'string', description: 'Complete UTF-8 content for a new file (create_text).' },
          command: { type: 'string', maxLength: 4000, description: 'Exact PowerShell command (run_command only).' },
          timeoutMs: { type: 'integer', minimum: 1, maximum: 600000, description: 'Optional timeout in milliseconds for run_command.' },
        },
      },
    },
  };
  if (systemAvailable === true) discoveredComputerTools.set(system, conversationId);
  const mcpTools = Array.isArray(mcp) ? mcp.filter(tool => isHarnessMcpTool(tool.name)
    && workspaceAllowsTool(tool.name, undefined, permission)).map(tool => ({
    type: 'function' as const, function: { name: tool.name, description: tool.description || tool.name, parameters: tool.parameters },
  })) : [];
  return [...(projectAvailable ? [project] : []), ...(computerAvailable ? [computer] : []), ...mcpTools, ...(systemAvailable === true ? [system] : [])];
}

export async function executeHarnessLocalTool(name: string, args: Record<string, unknown>, context: ChatToolExecutionContext) {
  const requestId = context.toolCallId;
  if (!requestId) throw new Error('本地工具缺少执行标识');
  context.signal?.throwIfAborted();
  if (name === 'connect_mcp_server') return connectMcpServer(context.conversationId ?? '', context.userText ?? '', args);
  const mcpRequest = (operation: 'mcp_call' | 'mcp_cancel') => invoke('desktop_harness_capability', {
    conversationId: context.conversationId, request: { operation, name, args, callId: requestId },
  });
  const isMcp = isHarnessMcpTool(name);
  const stop = () => { void (isMcp ? mcpRequest('mcp_cancel') : cancelChatCompletion(requestId)).catch(() => {}); };
  context.signal?.addEventListener('abort', stop, { once: true });
  const prompt = new AbortController();
  const closePrompt = () => prompt.abort();
  context.signal?.addEventListener('abort', closePrompt, { once: true });
  try {
    if (isMcp) return await mcpRequest('mcp_call');
    const onAppAccess = name === DESKTOP_CONTROL ? new Channel<{ challenge: string; closed?: boolean; name?: string; path?: string }>() : undefined;
    if (onAppAccess) onAppAccess.onmessage = event => {
      if (event.closed) { closePrompt(); return; }
      if (!event.name || prompt.signal.aborted) return;
      void confirm(`允许本会话访问「${event.name}」的窗口内容和截图？完全权限下也可以操作其窗口。${event.path ? '\n' + event.path : ''}`,
        { title: '应用访问', okLabel: '允许本会话', cancelLabel: '拒绝', signal: prompt.signal }).then(allowed => {
        if (!prompt.signal.aborted) return invoke('desktop_harness_answer_app_access', { challenge: event.challenge, allowed });
      }).catch(() => {});
    };
    return await invoke('desktop_harness_local_tool', { conversationId: context.conversationId, requestId, tool: name, args, ...(onAppAccess && { onAppAccess }) });
  } catch (error) {
    if (name === DESKTOP_CONTROL && String(error).includes('FOREGROUND_REQUIRED')) {
      if (args.operation === 'observe' || args.operation === 'list_actions') throw new Error('FOREGROUND_REQUIRED：当前 Windows 助手未返回指定窗口的内容。');
      throw new Error('FOREGROUND_REQUIRED：目标窗口不在前台，本次输入已被阻止。不要重复发送快捷键；查看公开网页源码无需操作系统浏览器。');
    }
    throw error;
  } finally {
    closePrompt();
    context.signal?.removeEventListener('abort', closePrompt);
    context.signal?.removeEventListener('abort', stop);
  }
}

export function validateHarnessLocalTool(name: string, args: Record<string, unknown>) {
  if (isHarnessMcpTool(name) || name === 'connect_mcp_server') return false;
  const op = typeof args.operation === 'string' ? args.operation : '';
  if (name === LOCAL_COMPUTER) {
    if (!localComputerOperations.includes(op)) throw new Error('不支持的本机操作');
    const fields: readonly string[] = computerFields[op as keyof typeof computerFields];
    const allowed = ['operation', ...fields];
    if (op === 'run_command') allowed.push('timeoutMs');
    if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error(op + ' 仅接受以下参数：' + allowed.join(', '));
    for (const key of fields) {
      const value = args[key];
      if (typeof value !== 'string' || (key !== 'content' && !value.trim())) throw new Error(op + ' 需要有效的 ' + key + ' 字符串。');
    }
    if (typeof args.command === 'string' && args.command.length > 4000) throw new Error('command 最多支持 4000 个字符。');
    if ('timeoutMs' in args && (!Number.isSafeInteger(args.timeoutMs) || Number(args.timeoutMs) < 1 || Number(args.timeoutMs) > 600000)) {
      throw new Error('timeoutMs 必须是 1 至 600000 之间的整数（毫秒）。');
    }
    return ['volumes', 'list', 'inspect', 'read_text'].includes(op);
  }
  if (name === LOCAL_PROJECT) {
    if (!PROJECT_OPERATIONS.includes(op)) throw new Error('不支持的项目操作');
    if ((op === 'run' || op === 'ssh') && (Object.keys(args).some(key => !['operation', 'command', 'path', 'timeoutMs', ...(op === 'ssh' ? ['ssh'] : [])].includes(key))
      || typeof args.command !== 'string' || !args.command.trim()
      || (args.path !== undefined && typeof args.path !== 'string')
      || (args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || Number(args.timeoutMs) < 1 || Number(args.timeoutMs) > 600000)))) {
      throw new Error('请输入完整的 PowerShell 命令，以及有效的工作目录或超时。');
    }
    if (op === 'ssh') {
      const ssh = args.ssh as Record<string, unknown> | undefined;
      if (!ssh || typeof ssh !== 'object' || Array.isArray(ssh)
        || Object.keys(ssh).some(key => !['host', 'user', 'port', ...sshPathFields].includes(key))
        || typeof ssh.host !== 'string' || !ssh.host.trim() || ssh.host.length > 253
        || (ssh.user !== undefined && (typeof ssh.user !== 'string' || !ssh.user.trim() || ssh.user.length > 128))
        || (ssh.port !== undefined && (!Number.isInteger(ssh.port) || Number(ssh.port) < 1 || Number(ssh.port) > 65535))
        || sshPathFields.some(key => ssh[key] !== undefined
          && (typeof ssh[key] !== 'string' || !ssh[key].trim() || ssh[key].length > 4096))
        || String(args.command).length > 8000) throw new Error('SSH 需要有效的主机、远程命令和连接参数。');
    }
    if (op !== 'run' && op !== 'ssh' && ('command' in args || 'timeoutMs' in args || 'ssh' in args)) {
      throw new Error('仅运行和 SSH 操作可包含命令和超时。');
    }
    if ('offset' in args && (!['list', 'read'].includes(op) || !Number.isSafeInteger(args.offset) || Number(args.offset) < 0)) {
      throw new Error('无效的分页位置。');
    }
    if (op === 'replace' || op === 'insert') {
      const location = op === 'replace' ? 'oldText' : 'afterLine';
      if (Object.keys(args).some(key => !['operation', 'path', 'version', 'newText', location].includes(key))
        || typeof args.path !== 'string' || !args.path.trim() || typeof args.version !== 'string' || !args.version
        || typeof args.newText !== 'string'
        || (op === 'replace' ? typeof args.oldText !== 'string' || !args.oldText : !Number.isSafeInteger(args.afterLine) || Number(args.afterLine) < 0)) {
        throw new Error('局部编辑需要文件路径、读取版本和有效的替换内容或行号。');
      }
    }
    return ['list', 'read'].includes(op);
  }
  if (!DESKTOP_OPERATIONS.includes(op)) throw new Error('不支持的电脑操作');
  if (op === 'get_capabilities' || op === 'list_apps') return true;
  if (typeof args.appId !== 'string' || !args.appId || args.appId !== args.appId.trim() || args.appId.length > 4096 || /^[\\/]{2}|[\r\n\0]/.test(args.appId)) throw new Error('请先获取应用列表');
  if (op !== 'list_windows' && (typeof args.windowId !== 'string' || !WINDOW_ID.test(args.windowId))) throw new Error('请从窗口列表明确选择目标窗口');
  if (op === 'list_actions' && (typeof args.elementId !== 'string' || !ELEMENT_ID.test(args.elementId))) throw new Error('请从同一窗口的观察结果选择控件');
  if (op === 'click' && (![args.x, args.y].every(value => typeof value === 'number' && Number.isInteger(value) && value >= 0))) throw new Error('点击坐标须为当前窗口内的像素整数');
  return DESKTOP_READS.includes(op);
}
