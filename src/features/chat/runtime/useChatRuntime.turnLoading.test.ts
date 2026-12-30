import { createDshTestTransport, type DshTestModelResult } from './testSupport/dshTestTransport';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGeneratedFilesFromToolCall, type ChatMessage } from '../model/chatTypes';

// The product hook and DSH client dispatch tools and persist replies. Each model round
// is supplied explicitly at the native transport boundary, including the final text.
const harness = vi.hoisted(() => ({
  invoke: vi.fn(), execute: vi.fn(), replies: [] as DshTestModelResult[], permission: 'full',
  requests: [] as Array<Record<string, any>>, messages: new Map<string, ChatMessage>(),
}));
vi.mock('react', () => ({
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    let value = typeof initial === 'function' ? initial() : initial;
    return [value, (next: unknown) => { value = typeof next === 'function' ? next(value) : next; }];
  },
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock('@tauri-apps/api/core', async () => ({
  Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel, invoke: harness.invoke, isTauri: () => true,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../../designMemory/context', async importOriginal => ({
  ...await importOriginal<typeof import('../../designMemory/context')>(),
  recallDesignMemoryForTurn: vi.fn(async () => null),
  validateDesignMemoryMessages: vi.fn(async () => {}),
  designMemoryKindsInMessages: () => [],
  getDesignMemoryTurnReport: () => null,
}));
vi.mock('../../designMemory/sources', () => ({
  rememberExplicitChatDesign: vi.fn(async () => {}),
  designMemoryProjectId: (id: string) => id,
  beginChatDesignSummaryMemory: vi.fn(async () => null),
  completeChatDesignSummaryMemory: vi.fn(async () => {}),
}));
import { useChatRuntime } from './useChatRuntime';
import { setChatAccountScope } from '../storage/chatAccountScope';
import { initialToolNames, priorWork, standaloneGreeting } from './turnToolLoading';
import { summarizeCompletedVisibleToolCalls } from './chatVisibleToolCompletion';

const fixtureFile = { files: [{ id: 'synthetic-file', format: 'pptx', name: 'fixture.pptx', path: 'C:/synthetic/fixture.pptx', slideCount: 1 }] };
const fileReply = () => ({ content: '', toolCalls: [
  { id: 'native-source', name: 'write', arguments: JSON.stringify({ file_path: 'deck.py', content: 'from pptx import Presentation\np = Presentation()\np.save("fixture.pptx")' }) },
  { id: 'native-build', name: 'run_command', arguments: JSON.stringify({ command: 'python deck.py', description: 'Build editable deck' }) },
  { id: 'synthetic-create', name: 'present', arguments: JSON.stringify({ files: [{ path: 'fixture.pptx' }] }) },
] });
const nativeActions = (name: string) => harness.invoke.mock.calls.filter(([command, args]) => command === 'desktop_harness_capability'
  && args.request?.operation === 'product_office_execute' && args.request.name === name);
const textReply = (content: string) => ({ content, toolCalls: [] });
const lastAssistant = () => [...harness.messages.values()].filter(message => message.role === 'assistant').slice(-1)[0]!;
const fileCards = () => lastAssistant().toolCalls.flatMap(getGeneratedFilesFromToolCall);
const setupRuntime = () => useChatRuntime({ model: 'gpt-6.3-astra', approvalMode: 'auto', conversationScope: 'desktop', productProfile: 'chat', executeTool: harness.execute });

it('discards a late new-chat reply and refuses work from the previous account', async () => {
  setChatAccountScope('a');
  try {
    const previous = setupRuntime();
    let finish!: () => void;
    harness.invoke.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const slow = previous.newConversation('private');
    setChatAccountScope('b');
    const next = setupRuntime();
    const mine = await next.newConversation('mine');
    finish();
    await expect(slow).rejects.toThrow('账号已切换');
    expect(next.getConversationState().activeConversationId).toBe(mine.id);
    await expect(previous.sendMessage('late')).resolves.toBe(false);
    expect(harness.requests).toHaveLength(0);
  } finally {
    setChatAccountScope(null);
  }
});

const probeEnabled = !!(globalThis as { process?: { env: Record<string, string> } }).process?.env.DRAWER_TURN_PROBE;
const probePath = '../../../../scripts/tests/chatTurnProbe.mjs';
const loadProbe = () => import(/* @vite-ignore */ probePath);
beforeEach(async () => {
  const sdk = probeEnabled ? await (await loadProbe()).catalogFixture() : undefined;
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now++);
  harness.permission = 'full'; harness.invoke.mockReset(); harness.execute.mockReset(); harness.replies.length = 0;
  harness.requests.length = 0; harness.messages.clear();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) || null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  harness.execute.mockResolvedValue(fixtureFile);
  const transport = createDshTestTransport({
    forward(request) {
      harness.requests.push(request);
      const reply = harness.replies.shift();
      if (!reply) throw new Error('Unexpected extra model call');
      if (reply instanceof Error) throw reply;
      return reply;
    },
    fallback(command, args) {
      const verification = syntheticVerificationFixture(command, args); if (verification) return verification;
      if (command === 'desktop_harness_permission') return harness.permission;
      if (command === 'chat_list_messages') return { messages: [...harness.messages.values()].filter(m => m.conversationId === args.options.conversationId), hasMore: false };
      if (command === 'chat_upsert_message') { const row = structuredClone(args.message); harness.messages.set(row.id, row); return row; }
      if (command === 'chat_upsert_conversation') return args.conversation;
      if (command === 'chat_upsert_tool_call') return args.call;
      if (sdk && command === 'desktop_harness_capability') {
        const revision = { projectRevision: 'native-file-revision' };
        if (args.request.operation === 'project_skill_catalog') return { ...revision, ...sdk.catalog };
        if (args.request.operation === 'project_skill_execute') return sdk.skill;
        if (args.request.operation === 'product_office_catalog') return { ...revision, ...sdk.office, accountId: 'a'.repeat(64) };
      }
      if (command === 'desktop_harness_capability' && args.request.operation === 'project_skill_catalog') return {
        projectRevision: 'native-file-revision', tool: { name: 'skill', description: 'Load a skill', parameters: {} },
        skills: [{ provider: 'dsh-office', name: 'office', description: 'Office documents and presentations' },
          { provider: 'filesystem', name: 'unrelated', description: 'Other tasks' }],
      };
      if (command === 'desktop_harness_capability' && args.request.operation === 'project_skill_execute') return {
        name: 'office', provider: 'dsh-office', content: 'Use the editable document source and verify the result.',
      };
      if (command === 'github_skills_request') return [];
      if (command === 'desktop_harness_capability' && args.request.operation === 'product_office_catalog') return {
        accountId: 'a'.repeat(64), projectRevision: 'native-file-revision', tools: ['write', 'read', 'edit', 'run_command', 'import_attachment', 'load_workspace_dependencies', 'present', 'document_render', 'document_convert'].map(name => ({
          name, provider: 'dsh-native', requiredLevel: ['read', 'load_workspace_dependencies', 'present', 'document_render'].includes(name) ? 'read' : 'write',
          description: `Native ${name}`, parameters: { type: 'object', properties: {} },
        })),
      };
      if (command === 'desktop_harness_capability' && args.request.operation === 'product_office_execute') {
        const { name, args: input } = args.request;
        if (name === 'import_attachment' && input.attachmentId === 'sha256:' + 'a'.repeat(64)) return {
          imported: true, attachmentId: input.attachmentId, path: 'C:/workspace/imports/index.html',
          workspaceRelativePath: 'imports/index.html', workspace: 'C:/workspace', copyVerified: true, bytes: 98000,
        };
        if (name === 'import_attachment' && input.attachmentId === 'saved-photo') return {
          imported: true, attachmentId: input.attachmentId, path: 'C:/workspace/imports/photo.jpg', pageUrl: 'https://example.org/lamp',
        };
        if (name === 'read') return { text: 'local test data' };
        if (name === 'edit') return { path: 'C:/workspace/' + input.file_path,
          before: 'before'.repeat(15000), after: 'after'.repeat(15000) };
        if (name === 'write') return { path: `C:/workspace/${input.file_path}`, operation: 'create', before: null, after: input.content };
        if (name === 'run_command' && input.command === 'fixture-preflight') {
          throw new Error('SANDBOX_PREPARATION_FAILED: sandbox-local: windows-acl SetNamedSecurityInfoW failed (Win32 5): grantWrite. The command did not run.');
        }
        if (name === 'run_command' && input.command === 'fixture-missing') return {
          cwd: 'C:/workspace', kind: 'foreground', exitCode: 1, timedOut: false, aborted: false,
          stdout: { text: '' }, stderr: { text: 'Get-Content: Cannot find path. PathNotFound' },
        };
        if (name === 'run_command') return { cwd: 'C:/workspace', kind: 'foreground', exitCode: 0, timedOut: false, aborted: false,
          stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
        if (name === 'document_convert') return { files: [{ name: 'fixture.pdf', path: 'C:/synthetic/fixture.pdf', bytes: 160 }] };
        if (name === 'present') return { files: input.files.map((file: { path: string }) => ({ name: file.path.split('/').pop(), path: `C:/synthetic/${file.path}`, bytes: 128,
          embeddedImageCount: file.path.endsWith('v2.docx') ? 1 : 0 })) };
      }
      return null;
    },
  });
  harness.invoke.mockImplementation(transport.invoke);
});
afterEach(() => {
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  const commands = harness.invoke.mock.calls.map(([cmd]) => cmd);
  expect(commands).not.toContain('desktop_harness_chat'); expect(commands).not.toContain('agent_openai_chat');
});

const turns = () => harness.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_dsh_turn').map(([, args]) => args);
const lookup = (query: string) => ({ content: '', toolCalls: [{ id: 'lookup', name: 'search_tools', arguments: JSON.stringify({ query }) }] });
const convert = { content: '', toolCalls: [{ id: 'convert', name: 'document_convert',
  arguments: JSON.stringify({ input: 'C:/synthetic/fixture.pptx', format: 'pdf' }) }] };

async function measure() {
  // Opt-in local integration only. No model endpoint, real account or user records.
  if (probeEnabled) {
    const { measureTurns } = await loadProbe();
    await measureTurns(turns(), harness.requests);
  }
}

describe('turn loading', () => {
  it('finds an archived project after reopening a paged conversation without replaying its summarized body or tools', async () => {
    const runtime = setupRuntime();
    const { id: conversationId } = await runtime.newConversation();
    await runtime.newConversation();
    const page = { id: 'recent-row', role: 'user', status: 'completed', content: '小结', createdAt: 99, attachments: [], toolCalls: [], conversationId };
    const old = { ...page, id: 'old-reply', createdAt: 3, role: 'assistant', content: 'old message not for replay', toolCalls: [
      { id: 'delivered', messageId: 'old-reply', toolName: 'present', argumentsJson: '{}', status: 'completed', createdAt: 4,
        resultJson: JSON.stringify({ source: 'dsh-native', nativeTool: 'present', files: [
          { path: 'D:/snapshots/atrium.blend', name: 'atrium.blend' }, { path: 'D:/snapshots/other.png', name: 'other.png' },
        ] }) },
    ] };
    const previous = harness.invoke.getMockImplementation()!;
    harness.invoke.mockImplementation(async (command, args) => {
      if (command === 'chat_get_summary' && args.conversationId === conversationId) {
        return { conversationId, throughMessageId: old.id, summary: '旧项目已交付。', updatedAt: 8 };
      }
      if (command === 'chat_list_messages' && args.options.conversationId === conversationId) return args.options.beforeCreatedAt
        ? { messages: [old], hasMore: false }
        : { messages: [page, ...[...harness.messages.values()].filter(row => row.conversationId === conversationId)],
          hasMore: true, nextBeforeCreatedAt: 99, nextBeforeId: page.id };
      return previous(command, args);
    });
    await runtime.selectConversation(conversationId);
    harness.replies.push(textReply('先核对旧版。'), textReply('好的。'));
    await runtime.sendMessage('修改之前的 atrium.blend');
    const messages = JSON.stringify(turns()[0].request.messages);
    expect(messages).toContain('D:/snapshots/atrium.blend');
    expect(messages).toContain('旧项目已交付。');
    // Historical receipts may mention file names for continuity. Only the
    // requested file gets its original path, with no raw tool replay.
    expect(messages).not.toMatch(/snapshots\/other\.png|old message not for replay|tool_calls/);
    expect(runtime.messagesForConversation(conversationId).find(message => message.id === old.id)).toBeUndefined();
    await runtime.sendMessage('你好');
    expect(JSON.stringify(turns()[1].request.messages)).not.toContain('D:/snapshots/atrium.blend');
  });

  it('supplies related project files to a follow-up as optional history, without running an action on the user’s behalf', async () => {
    const runtime = setupRuntime();
    const files = ['room.blend', 'scene.png', 'walkthrough.mp4', 'camera.fbx'].map(path => ({ path }));
    harness.replies.push({ content: '', toolCalls: [{ id: 'batch', name: 'present', arguments: JSON.stringify({ files }) }] },
      textReply('已交付。'), textReply('正在确认修改范围。'));
    await runtime.sendMessage('交付项目文件');
    expect(fileCards().map(file => file.name)).toEqual(files.map(file => file.path));
    await runtime.sendMessage('把沙发换掉');
    const messages = turns()[1].request.messages.filter((item: { content: unknown }) => String(item.content).includes('按回复从近到远分组'));
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe('user');
    for (const file of files) expect(messages[0].content).toContain('C:/synthetic/' + file.path);
    expect(nativeActions('present')).toHaveLength(1);
    expect(nativeActions('run_command')).toHaveLength(0);
  });
  it.each(['text', 'finish_task'])('recovers an already edited copy after a failed save-as instead of substituting a short rewrite (%s)', async end => {
    const runtime = setupRuntime();
    harness.permission = 'workspace';
    const attachmentId = 'sha256:' + 'a'.repeat(64);
    const action = (id: string, name: string, args: object) => ({ content: '', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    const source = { file_path: 'imports/index.html' };
    const summary = '我没有保留原文件中完整的业务逻辑，简化成了演示版。';
    harness.replies.push(action('copy','import_attachment',{ attachmentId }),
      action('open','read',source), action('patch','edit',{ ...source, old_string: 'before', new_string: 'after' }),
      action('check','read',source), action('bad-copy','run_command',{ command: 'fixture-missing', description: 'Copy the revised file' }),
      action('rewrite','write',{ file_path: 'short.html', content: '<html>demo</html>' }),
      end === 'text' ? textReply(summary) : action('stop','finish_task',{ summary }),
      action('check-again','read',source),
      action('deliver','present',{ files: [{ path: source.file_path }] }),
      action('finish','finish_task',{ summary: '已交付修改后的文件，仅静态核对。' }));
    await runtime.sendMessage('优化这个文件', [{ id: 'source', type: 'file', path: 'C:/uploads/sample.html',
      mimeType: 'text/html', metadataJson: JSON.stringify({ dshFile: { attachmentId } }) }]);
    expect(nativeActions('import_attachment')).toHaveLength(1);
    expect(nativeActions('edit')).toHaveLength(1);
    expect(nativeActions('run_command')).toHaveLength(1);
    expect(nativeActions('write')).toHaveLength(0);
    expect(nativeActions('read')).toHaveLength(3);
    expect(lastAssistant().toolCalls.find(c => c.toolName === 'present')).toMatchObject({ status: 'completed' });
    expect(nativeActions('present')).toHaveLength(1);
    expect(lastAssistant()).toMatchObject({ status: 'completed', content: expect.stringContaining('已交付') });
    expect(JSON.stringify(harness.requests)).not.toContain('before'.repeat(500));
    if (end === 'text') {
      expect(turns()[1].request.tools.map((t: {function:{name:string}}) => t.function.name).sort()).toEqual(['finish_task','present','read']);
    }
  });
  it('keeps an admitted loss of functionality incomplete even when a new file exists', async () => {
    const runtime = setupRuntime();
    const attachmentId = 'sha256:' + 'a'.repeat(64);
    harness.replies.push({ content: '', toolCalls: [{ id: 'saved', name: 'write',
      arguments: JSON.stringify({ file_path: 'short.html', content: '<html>demo</html>' }) }] },
      textReply('没有保留原有功能，只是一个演示版。'));
    await runtime.sendMessage('优化这个文件', [{ id: 'source', type: 'file', path: 'C:/uploads/sample.html',
      mimeType: 'text/html', metadataJson: JSON.stringify({ dshFile: { attachmentId } }) }]);
    expect(lastAssistant()).toMatchObject({ status: 'error', content: expect.stringContaining('原文件修改未完成') });
    expect(turns()).toHaveLength(1);
  });
  it.each(['missing', 'preflight', 'probe'])('resumes an attachment edit after model admission failed, then recovers from a %s command', async kind => {
    const confirmFullPermission = vi.fn(async () => false);
    const runtime = useChatRuntime({ model: 'gpt-6-luna', approvalMode: 'auto', conversationScope: 'desktop',
      productProfile: 'chat', executeTool: harness.execute, confirmFullPermission });
    harness.permission = 'workspace';
    const attachmentId = 'sha256:' + 'a'.repeat(64);
    const action = (id: string, name: string, args: object) => ({ content: '', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    const failure = 'MODEL_CONTEXT_UNAVAILABLE: 模型容量查询暂时不可用；未提交模型请求';
    harness.replies.push(Object.assign(new Error(failure), { content: '', toolCalls: [] }));
    await runtime.sendMessage('帮我优化一下', [{ id: 'source', type: 'file', path: 'C:/uploads/sample.html',
      mimeType: 'text/html', metadataJson: JSON.stringify({ dshFile: { attachmentId } }) }]);
    expect(lastAssistant()).toMatchObject({ status: 'error', content: expect.stringContaining('MODEL_CONTEXT_UNAVAILABLE') });
    expect(nativeActions('import_attachment')).toHaveLength(0);
    const command = kind === 'probe' ? 'Test-Path -LiteralPath ./imports/index.html' : 'fixture-' + kind;
    harness.replies.push(action('copy','import_attachment',{}),
      action('shell','run_command',{ command, description: 'Check copy' }),
      textReply('导入的副本在命令行工作区中无法按回执路径读取。请重新上传 HTML 文件。'),
      action('check','read',{ file_path: 'imports/index.html' }),
      action('save','write',{ file_path: 'updated.html', content: '<html>修改后</html>' }),
      action('verify','read',{ file_path: 'updated.html' }),
      action('deliver','present',{ files: [{ path: 'updated.html' }] }),
      action('finish','finish_task',{ summary: '已交付 updated.html，未运行脚本。' }));
    await runtime.sendMessage('继续');
    expect(turns()[1].initialTools).toEqual(expect.arrayContaining(['import_attachment','read','edit','write','present']));
    expect(nativeActions('import_attachment')).toHaveLength(1);
    expect(nativeActions('run_command')).toHaveLength(1);
    expect(confirmFullPermission).not.toHaveBeenCalled();
    expect(turns()).toHaveLength(3);
    expect(turns()[2].request.tools.map((t: {function:{name:string}}) => t.function.name)).not.toContain('run_command');
    expect(nativeActions('write')).toHaveLength(1);
    expect(nativeActions('present')).toHaveLength(1);
    expect(lastAssistant()).toMatchObject({ status: 'completed', content: expect.stringContaining('updated.html') });
  });

  it.each(['preflight','missing'])('continues an attachment edit in workspace after a %s failure without escalating or replaying', async kind => {
    const confirmFullPermission = vi.fn(async () => false);
    const runtime = useChatRuntime({ model: 'gpt-6.3-astra', approvalMode: 'auto', conversationScope: 'desktop',
      productProfile: 'chat', executeTool: harness.execute, confirmFullPermission });
    harness.permission = 'workspace';
    const attachmentId = 'sha256:' + 'a'.repeat(64);
    const action = (id: string, name: string, args: object) => ({ content: '', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });
    const source = { file_path: 'imports/index.html' };
    harness.replies.push(action('copy','import_attachment',{ attachmentId }), action('check','read',source),
      action('shell','run_command',{ command: 'fixture-' + kind, description: 'Inspect imported file' }),
      ...(kind === 'preflight' ? [action('again','run_command',{ command: 'fixture-preflight', description: 'Retry' })]
        : [textReply('找不到副本，请重新上传附件。')]),
      action('verify','read',source),
      action('save','write',{ file_path: 'updated.html', content: '<html>修改后</html>' }),
      action('check-output','read',{ file_path: 'updated.html' }),
      action('deliver','present',{ files: [{ path: 'updated.html' }] }),
      action('finish','finish_task',{ summary: '已交付 updated.html，未运行脚本。' }));
    await runtime.sendMessage('请优化这份附件并交付修改后的副本', [{ id: 'source', type: 'file', path: 'C:/uploads/example.html',
      mimeType: 'text/html', metadataJson: JSON.stringify({ dshFile: { attachmentId } }) }]);
    expect(confirmFullPermission).not.toHaveBeenCalled();
    expect(nativeActions('run_command')).toHaveLength(1);
    expect(nativeActions('import_attachment')).toHaveLength(1);
    expect(nativeActions('write')).toHaveLength(1);
    expect(nativeActions('present')).toHaveLength(1);
    expect(fileCards().map(file => file.name)).toContain('updated.html');
    expect(lastAssistant()).toMatchObject({ status: 'completed', content: expect.stringContaining('updated.html') });
    if (kind === 'missing') {
      const retry = turns()[turns().length - 1];
      expect(turns()).toHaveLength(2);
      expect(retry.request.tools.map((tool: {function:{name:string}}) => tool.function.name)).not.toContain('run_command');
    }
  });

  it('preloads attachment tools and reuses the scoped user file for a later implicit edit without a project', async () => {
    const runtime = setupRuntime();
    harness.permission = 'workspace';
    const attachmentId = 'sha256:' + 'a'.repeat(64);
    const filename = '73aa1ed0-d1ce-4771-90ca-f55f978bbcb2_index.html';
    harness.replies.push(textReply('已检查源码。'), {
      content: '', toolCalls: [{ id: 'copy-source', name: 'import_attachment', arguments: '{}' }],
    }, textReply('已导入工作副本。'));
    await runtime.sendMessage('查看源码', [{ id: 'source-file', type: 'file', path: 'C:/uploads/' + filename,
      mimeType: 'text/html', metadataJson: JSON.stringify({ fileName: 'index.html', dshFile: { attachmentId } }) }]);
    await runtime.sendMessage('这个动画结束时长度会变，请修复一下这个问题');
    const [first, second] = turns();
    for (const turn of [first, second]) {
      expect(turn.initialTools).toEqual(expect.arrayContaining(['read_chat_attachment', 'import_attachment']));
      expect(JSON.stringify(turn.request.messages)).toContain(attachmentId);
      expect(JSON.stringify(turn.request.messages)).toContain('index.html');
    }
    expect(second.initialTools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'run_command', 'present']));
    const imports = harness.invoke.mock.calls.filter(([cmd, input]) =>
      cmd === 'desktop_harness_capability' && input.request.operation === 'product_office_execute' && input.request.name === 'import_attachment');
    expect(imports.map(([, input]) => input.request.args)).toEqual([{ attachmentId }]);
    expect(JSON.stringify(harness.requests[harness.requests.length - 1])).toContain('imports/index.html');
  });

  it.each(['workspace', 'full'])('reminds a %s edit to verify a confirmed native copy before requesting another upload', async permission => {
    const runtime = setupRuntime();
    harness.permission = permission;
    const attachmentId = 'sha256:' + 'a'.repeat(64);
    harness.replies.push({
      content: '', toolCalls: [{ id: 'copy-source', name: 'import_attachment', arguments: JSON.stringify({ attachmentId }) }],
    }, textReply('本地工作目录里没找到，请重新上传附件。'), {
      content: '', toolCalls: [{ id: 'read-copy', name: 'read', arguments: '{"file_path":"imports/index.html"}' }],
    }, textReply('已从工作区读取副本。'));
    await runtime.sendMessage('帮我修复这个附件', [{ id: 'source', type: 'file', path: 'C:/uploads/example.html',
      mimeType: 'text/html', metadataJson: JSON.stringify({ dshFile: { attachmentId } }) }]);
    const steps = harness.invoke.mock.calls.filter(([cmd, input]) =>
      cmd === 'desktop_harness_capability' && input.request.operation === 'product_office_execute');
    expect(steps.map(([, input]) => input.request.name)).toEqual(['import_attachment', 'read']);
    expect(JSON.stringify(harness.requests[2])).toContain('imports/index.html');
  });

  it('uses one conversation and one source for creation, export and a later greeting', async () => {
    const runtime = setupRuntime();
    harness.replies.push(textReply('Hello!'), fileReply(), textReply('已交付。'));
    await runtime.sendMessage('hi');
    expect(harness.requests).toHaveLength(1);
    await runtime.sendMessage('做评审 PPT');
    const [first, second] = turns();
    expect(first.initialTools).toEqual(['search_tools']);
    expect(first.contextManifest.initial.sources.filter((row: any) => row.included).some((row: any) => ['skill', 'project'].includes(row.layer))).toBe(false);
    expect(second.initialTools).toEqual(expect.arrayContaining(['skill', 'write', 'present', 'document_render']));
    expect(second.initialTools.some((name: string) => /rhino|photoshop|blender|video/.test(name))).toBe(false);
    expect(second.contextManifest.initial.sources.some((s: any) => s.included && s.source.id === 'dsh-skill:dsh-office:office')).toBe(true);
    expect(lastAssistant().status).toBe('completed');
    const source = fileCards().find(file => file.format === 'pptx')!;
    harness.replies.push(convert, textReply('已导出。'), textReply('Hello!'), textReply('ok'));
    await runtime.sendMessage('把刚才的 PPT 导出 PDF');
    expect(lastAssistant().status).toBe('completed');
    expect(fileCards().map(file => file.format)).toEqual(['pdf']);
    expect(nativeActions('document_convert')).toHaveLength(1);
    expect(nativeActions('document_convert')[0][1].request.args.input).toBe(source.path);
    expect(nativeActions('run_command')).toHaveLength(1);
    expect(nativeActions('write')).toHaveLength(1);
    const third = turns()[2];
    expect(third.initialTools).toContain('document_convert');
    expect(harness.invoke.mock.calls.filter(([cmd, args]) => cmd === 'desktop_harness_capability' && args.request?.operation === 'project_skill_execute')).toHaveLength(1);
    expect(third.initialTools).not.toContain('write');
    expect(third.request.messages.some((m: any) => m.role === 'user' && String(m.content).includes(source.path))).toBe(true);
    await runtime.sendMessage('你好');
    await runtime.sendMessage('讲个笑话');
    const frames = turns();
    expect(new Set(frames.map(t => t.conversationId)).size).toBe(1);
    expect(new Set(frames.map(t => t.request.model))).toEqual(new Set(['gpt-6.3-astra']));
    expect(frames[3].initialTools).toEqual(['search_tools']);
    expect(frames[3].request.messages.some((m: any) => JSON.stringify(m).includes('把刚才的 PPT 导出 PDF'))).toBe(true);
    expect(frames[4].initialTools).toEqual(['search_tools']);
    expect(frames[4].request.messages.some((m: any) => JSON.stringify(m).includes(source.path))).toBe(true);
    expect(harness.requests).toHaveLength(7);
    expect(harness.replies).toHaveLength(0);
    await measure();
  }, 30000);

  it('keeps discovery for free text and exposes previously deferred tools on demand', async () => {
    const runtime = setupRuntime();
    harness.replies.push(lookup('read'), { content: '', toolCalls: [{
      id: 'read-found', name: 'read', arguments: JSON.stringify({ file_path: 'notes.txt' }),
    }] }, textReply('ok'));
    await runtime.sendMessage('能帮忙处理一下吗');
    expect(turns()[0].initialTools).toEqual(['search_tools']);
    expect(harness.requests).toHaveLength(3);
    expect(nativeActions('read')).toHaveLength(1);
    expect(lastAssistant().toolCalls.some(t => t.toolName === 'read' && t.status === 'completed')).toBe(true);
    const found = harness.requests[1].messages.find((m: any) => m.tool_call_id === 'lookup');
    expect(JSON.parse(found.content).tools.map((t: any) => t.name)).toEqual(['read']);
    harness.replies.push(textReply('ok'));
    await runtime.sendMessage('继续');
    expect(turns()[1].initialTools).toContain('read');
    expect(turns()[1].request.tools.length).toBe(turns()[0].request.tools.length);
    await measure();
  }, 30000);

  it('rechecks permissions on the next turn and keeps unavailable actions out of search', async () => {
    const runtime = setupRuntime();
    harness.replies.push(fileReply(), textReply('已交付。'), fileReply(), textReply('已交付。'), lookup('write'), textReply('ok'));
    await runtime.sendMessage('做评审 PPT');
    await runtime.sendMessage('改蓝色');
    expect(turns()[1].initialTools).toContain('write');
    expect(priorWork([...harness.messages.values()], turns()[1].conversationId, '导出 PDF').target).toBe('pdf');
    harness.permission = 'read_only';
    await runtime.sendMessage('查询 write 能力');
    expect(turns().length).toBe(3);
    const next = turns()[2];
    expect(next.initialTools).toContain('search_tools');
    expect(next.request.tools.some((t: any) => t.function.name === 'write')).toBe(false);
    const output = harness.requests[harness.requests.length - 1].messages.find((m: any) => m.tool_call_id === 'lookup');
    expect(JSON.parse(output.content).tools.some((t: any) => t.name === 'write')).toBe(false);
    expect(nativeActions('write')).toHaveLength(2);
  });

  it('never drops an attachment, even when the text on its own would be a greeting', async () => {
    const runtime = setupRuntime();
    harness.replies.push(textReply('ok'));
    await runtime.sendMessage('hi', [{ id: 'attachment', type: 'file', path: 'input.txt', mimeType: 'text/plain' }]);
    expect(turns()[0].initialTools).toContain('search_tools');
    expect(turns()[0].request.messages.some((m: any) => JSON.stringify(m).includes('input.txt'))).toBe(true);
  });

  it('uses discovery alone for a standalone free-text request', async () => {
    harness.replies.push(textReply('ok'));
    await setupRuntime().sendMessage('讲个笑话');
    expect(harness.requests).toHaveLength(1);
    expect(turns()[0].initialTools).toEqual(['search_tools']);
    await measure();
  }, 30000);
});

describe('context and authorization boundaries', () => {
  const user: ChatMessage = { id: 'u', role: 'user', conversationId: 'session', status: 'completed',
    content: '你好', attachments: [], createdAt: 1, toolCalls: [] };
  const assistant = (toolName: string, data: object): ChatMessage => ({ ...user, id: 'a', role: 'assistant', content: '',
    toolCalls: [{ id: 'tool', toolName, argumentsJson: '{}', createdAt: 2, messageId: 'a', status: 'completed', resultJson: JSON.stringify(data) }] });

  it('can discover every allowed tool from a minimal initial request without exposing private definitions', async () => {
    const { searchChatTools } = await import('../tools/chatToolSearch');
    const runtime = setupRuntime();
    harness.replies.push(textReply('ok'));
    await runtime.sendMessage('还有哪些办法？');
    const [{ request, initialTools }] = turns();
    expect(initialTools).toContain('search_tools');
    const recovered = new Set(initialTools);
    let offset: number | null = 0;
    while (offset !== null) {
      const page = searchChatTools(request.tools, { query: '*', offset });
      for (const row of page.tools) recovered.add(row.name);
      offset = page.nextOffset;
    }
    expect(recovered).toEqual(new Set(request.tools.map((t: any) => t.function.name)));
  });

  it('does not mistake followups, references, pending approvals or background work for greetings', () => {
    for (const content of ['继续', '改蓝色', '导出 PDF', '你好，帮我查一下', '@item hi', '> 引用\nhi', 'hi?']) {
      expect(standaloneGreeting({ ...user, content }, [])).toBe(false);
    }
    const todo = assistant('todo_write', { todos: [{ content: 'check', status: 'in_progress' }] });
    expect(standaloneGreeting(user, [todo])).toBe(false);
    const job = assistant('run_command', { pending: true, jobId: 'job' });
    expect(standaloneGreeting(user, [job])).toBe(false);
    expect(standaloneGreeting(user, [job, assistant('job_output', { pending: false, job: { id: 'job' } })])).toBe(true);
    for (const status of ['pending', 'running', 'awaiting-approval'] as const) {
      const step = assistant('write', {});
      step.toolCalls[0].status = status;
      expect(standaloneGreeting(user, [step])).toBe(false);
    }
  });

  it('recognizes single-format conversions with qualifiers without weakening combined requests', () => {
    const file = { name: 'slides.pptx', path: 'C:/synthetic/slides.pptx' };
    const row = assistant('present', { source: 'dsh-native', nativeTool: 'present', files: [file] });
    for (const text of ['把刚才的 PPT 导出 PDF 吧', '请将这份演示稿转成一份 PDF', '把刚才的 PPT 导出为 PDF，谢谢！',
      '麻烦您，把 PPT 另存为一个 PDF 文件。', 'Please convert the previous PPT to a PDF, thanks!']) {
      expect(priorWork([row], 'session', text), text).toMatchObject({ target: 'pdf', file });
    }
    for (const text of ['请修改演示稿再导出一份 PDF', '导出 PDF 和 CSV，谢谢', '不要导出 PDF', '把刚才的 Excel 转为 PDF']) {
      expect(priorWork([row], 'session', text).target).toBeUndefined();
    }
  });

  it('requires an unambiguous native source and a new target receipt across document formats', () => {
    const files = [{ name: 'data.xlsx', path: 'C:/synthetic/data.xlsx' }];
    const result = { source: 'dsh-native', nativeTool: 'present', files };
    const row = assistant('present', result);
    expect(priorWork([row], 'session', '导出 CSV')).toMatchObject({ target: 'csv', file: { path: files[0].path } });
    expect(priorWork([row], 'elsewhere', '导出 CSV').file).toBeUndefined();
    expect(priorWork([assistant('present', { files })], 'session', '导出 CSV').file).toBeUndefined();
    const second = { name: 'data2.xlsx', path: 'C:/synthetic/data2.xlsx' };
    expect(priorWork([assistant('present', { ...result, files: [...files, second] })], 'session', '导出 CSV').file).toBeUndefined();
    expect(priorWork([row], 'session', '修改表格再导出 PDF').target).toBeUndefined();
    expect(summarizeCompletedVisibleToolCalls([], '导出 CSV', true, {
      convertingExisting: true, requiredFileFormats: ['csv'] })?.incomplete).toBe(true);
  });

  it('continues a single working file as a read hint, never as a new file delivery', () => {
    const saved = { path: 'C:/project/prototype.html', hostProjectRevision: 'revision', source: 'dsh-native', nativeTool: 'write' };
    const first = assistant('write', saved);
    const hint = priorWork([first], 'session', '继续优化');
    expect(hint.working).toEqual({ path: saved.path, revision: 'revision' });
    expect(hint.file).toBeUndefined();
    const project = assistant('local_project', { path: 'src/main.ts', version: 'v2', operation: 'update', hostProjectRevision: 'revision' });
    expect(priorWork([project], 'session', '再优化一下').working).toEqual({ path: 'src/main.ts', version: 'v2', revision: 'revision' });
    const second = assistant('write', { ...saved, path: 'C:/project/other.html' });
    const many = { ...first, toolCalls: [...first.toolCalls, ...second.toolCalls] };
    for (const row of [many, assistant('write', { ...saved, nativeTool: 'read' }), assistant('write', { ...saved, outcomeUnknown: true }),
      assistant('write', { ...saved, hostProjectRevision: undefined }), assistant('write', { ...saved, path: '../other.txt' })]) {
      expect(priorWork([row], 'session', '继续优化').working).toBeUndefined();
    }
    expect(priorWork([first], 'other', '继续优化').working).toBeUndefined();
    expect(priorWork([first], 'session', '用户想继续优化的话也可以吗？').working).toBeUndefined();
  });

  it('does not silently pick an earlier deliverable after a topic switch', () => {
    const files = [{ name: 'page.html', path: 'C:/project/page.html' }];
    const saved = assistant('create_ui_prototype', { files });
    expect(priorWork([saved], 'session', '继续优化').file?.path).toBe(files[0].path);
    const text = { ...assistant('read', {}), id: 'other', content: '好的。', toolCalls: [] };
    expect(priorWork([saved, { ...user, content: '请给我写一封邮件' }, text], 'session', '继续优化').file).toBeUndefined();
    expect(priorWork([saved], 'session', '换个话题，继续优化').file).toBeUndefined();
  });

  it('keeps exact registered names, drops stale permissions, and does not replay suggestions', () => {
    const found = assistant('search_tools', { tools: [{ name: 't1' }, { name: 'removed' }], availableTools: ['suggestion'] });
    const prior = priorWork([found], 'session', '继续');
    const names = initialToolNames({ prior, text: '继续，使用 mcp__custom__tool', office: false, project: false,
      attachments: false, rhino: false, blender: false, model: false },
      new Set(['search_tools', 't1', 'suggestion', 'mcp__custom__tool']));
    expect(new Set(names)).toEqual(new Set(['t1', 'mcp__custom__tool', 'search_tools']));
  });

  it('preserves long history, earlier receipts and source across intervening dialogue', async () => {
    const runtime = setupRuntime();
    harness.replies.push(fileReply(), textReply('文件已交付。'));
    await runtime.sendMessage('做评审 PPT');
    const source = fileCards()[0];
    for (let i = 0; i < 15; i++) {
      harness.replies.push(textReply('草稿 ' + i));
      await runtime.sendMessage('项目记录 ' + i + ' ' + '说明'.repeat(80));
    }
    harness.replies.push(textReply('你好！'), convert, textReply('已交付。'));
    await runtime.sendMessage('hi');
    await runtime.sendMessage('请把刚才的 PPT 导出为一份 PDF，谢谢！');
    const last = turns().slice(-1)[0];
    expect(last.initialTools).toContain('document_convert');
    expect(last.request.messages.some((m: any) => JSON.stringify(m).includes(source.path))).toBe(true);
    expect(last.request.messages.some((m: any) => JSON.stringify(m).includes('项目记录 0 '))).toBe(true);
    expect(last.request.messages.some((m: any) => m.role === 'tool')).toBe(true);
    expect(lastAssistant().status).toBe('completed');
    expect(nativeActions('run_command')).toHaveLength(1);
    expect(nativeActions('document_convert')).toHaveLength(1);
  });
});
