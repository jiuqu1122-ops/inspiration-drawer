import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DESIGN_MEMORY_SETTINGS } from '../../designMemory/types';
import { readChatAttachmentBatch, readChatAttachmentPage, type ChatAttachmentBatch } from '../attachments/chatAttachmentPages';
import type { ChatAttachment, ChatConversation, ChatMessage, PendingChatAttachment } from '../model/chatTypes';
import { createChatSkill, getSelectedChatSkill, loadChatSkills, saveChatSkill, selectChatSkill, setCanvasInstalledChatSkill } from '../skills/chatSkills';
import nativeKnowledgeReceipt from '../skills/testSupport/nativeKnowledgeReceipt.json';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import { CREATE_DSH_PLUGIN } from '../tools/chatPluginDraft';
import { saveWorkspacePreferences, type WorkspacePermission } from './chatWorkspace';
import { reviewChatApproval } from './chatHarnessApproval';
import type { DshTurnRequest } from './dshTurnClient';
import { createDshTestTransport, type DshTestModelResult } from './testSupport/dshTestTransport';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
import { useChatRuntime } from './useChatRuntime';

const ipc = vi.hoisted(() => vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>());
vi.mock('@tauri-apps/api/core', async original => ({
  ...await original<typeof import('@tauri-apps/api/core')>(),
  Channel: (await import('./testSupport/dshTestTransport')).DshTestChannel,
  invoke: ipc,
  isTauri: () => true,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));

const toolName = 'read_chat_attachment';
const pageCommand = 'chat_read_attachment_page';
const opening = '# Fixture field notes — début';
const tail = 'ARCHIVE-END: the final specimen was cobalt.';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const pageBytes = 8_000;
const line = '- 记录 café、façade 和样品 🧪.\n';
const repeats = Math.ceil((42 * pageBytes) / encoder.encode(line).length);
const source = opening + '\n' + line.repeat(repeats) + '\n## Final survey\n' + tail;
const fileBytes = encoder.encode(source);
const md: PendingChatAttachment = {
  id: 'fixture-field-notes',
  type: 'file',
  path: 'C:/private-fixtures/field-notes.md',
  mimeType: 'text/markdown',
  metadataJson: JSON.stringify({
    text: new TextDecoder().decode(fileBytes.subarray(0, 24_000)),
    truncated: true,
  }),
};
const txt: PendingChatAttachment = {
  id: 'fixture-saved-notes',
  type: 'file',
  path: 'C:/private-fixtures/saved-notes.TXT',
  mimeType: 'text/plain',
};
const savedText = 'The archived sample was amber.';
const excel: PendingChatAttachment = {
  id: 'fixture-inventory', type: 'file', path: 'C:/private-fixtures/inventory.xlsx',
};
const secondSheet = '工作表 "库存"\nB3   42   =SUM(B1:B2)\n';
const firstSheet = '工作表 "原料"\n' + line.repeat(repeats / 2);
const excelSections = [{ label: '原料', offset: 0 }, { label: '库存', offset: encoder.encode(firstSheet).length }];
const fixtures = new Map([
  [md.id, { fileName: 'field-notes.md', bytes: fileBytes }],
  [txt.id, { fileName: 'saved-notes.TXT', bytes: encoder.encode('\ufeff' + savedText) }],
  [excel.id, { fileName: 'inventory.xlsx', bytes: encoder.encode(firstSheet + secondSheet), sections: excelSections }],
]);
function nativeFixturePage(attachmentId: string, offset: number) {
  const fixture = fixtures.get(attachmentId);
  if (!fixture || offset < 0 || offset >= fixture.bytes.length || (fixture.bytes[offset] & 0xc0) === 0x80) {
    throw new Error('Invalid fixture UTF-8 offset');
  }
  let end = Math.min(offset + pageBytes, fixture.bytes.length);
  while (end < fixture.bytes.length && (fixture.bytes[end] & 0xc0) === 0x80) end--;
  const text = decoder.decode(fixture.bytes.subarray(offset, end));
  return {
    attachmentId,
    fileName: fixture.fileName,
    offset,
    nextOffset: end === fixture.bytes.length ? null : end,
    totalBytes: fixture.bytes.length,
    text: offset === 0 ? text.replace(/^\ufeff/, '') : text,
    ...(offset === 0 && fixture.sections && { sections: fixture.sections }),
  };
}

const expectedNativeOffsets: number[] = [];
for (let offset: number | null = 0; offset !== null; offset = nativeFixturePage(md.id, offset).nextOffset) {
  expectedNativeOffsets.push(offset);
}

const provider = vi.fn<(request: DshTurnRequest, round: number) => DshTestModelResult>();
const executeTool = vi.fn(async () => { throw new Error('Unexpected external tool executor'); });
const searchWeb = vi.fn<(query: string, limit?: number, domain?: string) => Promise<unknown>>();
const executeCanvas = vi.fn<(name: string, args: Record<string, unknown>, execution?: { userRequest?: string }) => Promise<unknown>>();
const fetchStub = vi.fn(async () => { throw new Error('Unexpected network request'); });
const conversations = new Map<string, ChatConversation>();
const messages = new Map<string, ChatMessage>();
const attachments = new Map<string, ChatAttachment>();
const unexpected: string[] = [];
const knowledgeSearch = vi.fn<(args: Record<string, unknown>) => unknown>();
const knowledgeImport = vi.fn<(args: Record<string, unknown>) => unknown>();
let permission: WorkspacePermission;
let projectRoot: string | null;
const savePluginDraft = vi.fn<(args: Record<string, unknown>) => unknown>();
let root: Root | undefined;
let chat: ReturnType<typeof useChatRuntime>;

const answer = (content: string): DshTestModelResult => ({ content, toolCalls: [] });
const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: JSON.stringify(args) });
const read = (id: string, args: Record<string, unknown>) => call(id, toolName, args);
const offer = (request: DshTurnRequest, name = toolName) => request.tools
  .map(tool => tool.function as { name: string; parameters?: { properties?: Record<string, unknown> } })
  .find(tool => tool.name === name);
const pageInvokes = () => ipc.mock.calls.filter(([command]) => command === pageCommand).map(([, args]) => args);

function receipt<T = unknown>(request: DshTurnRequest, callId: string): T {
  const tool = request.messages.find(message => message.role === 'tool' && message.tool_call_id === callId);
  expect(tool?.content, `provider receipt for ${callId}`).toEqual(expect.any(String));
  return JSON.parse(tool!.content as string);
}

function userContext(request: DshTurnRequest) {
  return request.messages.filter(message => message.role === 'user').flatMap(({ content }) =>
    Array.isArray(content) ? content.map(part => part.text ?? '') : String(content),
  ).join('\n');
}

beforeEach(() => {
  conversations.clear();
  messages.clear();
  attachments.clear();
  unexpected.length = 0;
  permission = 'workspace';
  projectRoot = null;
  provider.mockReset().mockReturnValue(answer('Fixture acknowledgement.'));
  knowledgeSearch.mockReset().mockReturnValue({ matches: [] });
  knowledgeImport.mockReset();
  savePluginDraft.mockReset();
  executeTool.mockClear();
  searchWeb.mockReset().mockRejectedValue(new Error('Search offline'));
  executeCanvas.mockReset().mockRejectedValue(new Error('Unexpected canvas action'));
  fetchStub.mockClear();

  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const window = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout, localStorage });
  const document = Object.assign(new EventTarget(), { nodeType: 9, defaultView: window, activeElement: null });
  Object.assign(window, { document });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetchStub);

  const transport = createDshTestTransport({
    forward: provider,
    fallback(command, args) {
      const verification = syntheticVerificationFixture(command, args); if (verification) return verification;
      switch (command) {
        case 'chat_conversation_count': return conversations.size;
        case 'chat_list_conversations': return structuredClone([...conversations.values()]);
        case 'chat_upsert_conversation': {
          const row = structuredClone(args.conversation as ChatConversation);
          conversations.set(row.id, row);
          return row;
        }
        case 'chat_upsert_message': {
          const row = structuredClone(args.message as ChatMessage);
          messages.set(row.id, row);
          return row;
        }
        case 'chat_list_messages':
          return {
            messages: structuredClone([...messages.values()].filter(message => message.conversationId === args.options.conversationId)),
            hasMore: false,
          };
        case 'chat_upsert_attachment': {
          const row = structuredClone(args.attachment as ChatAttachment);
          attachments.set(row.id, row);
          return row;
        }
        case 'chat_upsert_tool_call': return args.call;
        case 'chat_agent_knowledge_search': return knowledgeSearch(args);
        case 'chat_agent_knowledge_import_attachment': return knowledgeImport(args);
        case 'chat_get_summary': return null;
        case 'desktop_harness_project': return projectRoot;
        case 'desktop_harness_project_available': return Boolean(projectRoot);
        case 'desktop_harness_computer_available': return false;
        case 'desktop_harness_system_available': return false;
        case 'desktop_harness_permission': return permission;
        case 'desktop_harness_capability': {
          const { operation, planning, goal } = args.request;
          if (operation === 'planning_workspace_sync') return { planning, goal };
          if (operation === 'skill_bridge_select') return { skills: args.request.skills.map((skill: object) => ({ ...skill, provider: 'drawer-product' })) };
          if (['planning_todo_schema', 'interaction_schema', 'project_skill_catalog'].includes(operation)) return null;
          if (operation === 'mcp_tools' || operation === 'plugin_tools') return [];
          if (operation === 'product_office_catalog') return null;
          if (operation === 'plugin_draft_workspace') return projectRoot ?? 'C:\\fixture-app-data';
          if (operation === 'plugin_draft_prepare') return { prepared: true };
          if (operation === 'plugin_panel_replay') return { passed: true, steps: ['打开面板'] };
          if (operation === 'approval_review' && args.request.toolName === CREATE_DSH_PLUGIN) return {
            conversationId: args.conversationId, messageId: args.request.messageId, callId: args.request.callId,
            outcome: args.request.allowOnce ? 'allowed-once' : 'rejected',
          };
          if (operation === 'plugin_draft_create') return savePluginDraft(args);
          if (operation === 'plugin_install_authored') return { application: 'applied' };
          unexpected.push(operation);
          throw new Error(`Unexpected harness operation: ${operation}`);
        }
        case 'design_memory_get_settings': return DEFAULT_DESIGN_MEMORY_SETTINGS;
        case 'github_skills_request': return [];
        case 'agent_ack_wallet_task': return undefined;
        case pageCommand: {
          const attachment = attachments.get(args.attachmentId);
          const owner = attachment && messages.get(attachment.messageId);
          if (!owner || owner.conversationId !== args.conversationId) throw new Error('Fixture attachment is outside this conversation');
          return nativeFixturePage(args.attachmentId, args.offset);
        }
        default:
          unexpected.push(command);
          throw new Error(`Unexpected native command: ${command}`);
      }
    },
  });
  ipc.mockReset().mockImplementation(transport.invoke);
});

async function mount(canvasId?: string, productProfile: 'chat' | 'canvas' = 'chat',
  resolveAttachmentUrl?: (attachment: ChatAttachment) => Promise<string>) {
  // The probe renders no DOM. Use React's real lifecycle with a minimal event container.
  const container = Object.assign(new EventTarget(), {
    nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: document, namespaceURI: 'http://www.w3.org/1999/xhtml',
  });
  const getActiveCanvasId = () => canvasId;
  const actualCanvasNodes = new Map<string, { id: string; inputs: string[] }>();
  const productExecutor = createInspirationChatToolExecutor({
    getActiveCanvasId,
    executeExistingTool: async (name, args, execution) => {
      if (name === 'app_get_context' && execution?.userRequest === '宿主只读交付核验') {
        return { canvas: { nodeCount: actualCanvasNodes.size, nodes: [...actualCanvasNodes.values()] } };
      }
      const result = await executeCanvas(name, args, execution);
      if (result && typeof result === 'object' && 'nodeId' in result && typeof result.nodeId === 'string') {
        actualCanvasNodes.set(result.nodeId, { id: result.nodeId, inputs: [] });
      }
      return result;
    },
    generateMedia: executeTool,
    listWorkflowDescriptors: () => [],
    searchWeb,
    createFile: executeTool,
  });
  function Probe() {
    chat = useChatRuntime({
      model: 'fixture', approvalMode: 'ask', executeTool: productExecutor,
      drawerActionsEnabled: true, getActiveCanvasId, productProfile, resolveAttachmentUrl,
    });
    return null;
  }
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => { root!.render(createElement(Probe)); });
  expect(chat.loading).toBe(false);
  expect(chat.activeConversationId).toBeTruthy();
}

async function unmount() {
  await act(async () => { root?.unmount(); });
  root = undefined;
}

async function send(...args: Parameters<typeof chat.sendMessage>) {
  await act(async () => { expect(await chat.sendMessage(...args)).toBe(true); });
  const assistant = chat.messages[chat.messages.length - 1];
  expect(assistant).toMatchObject({ role: 'assistant', status: 'completed' });
  return assistant!;
}

afterEach(async () => {
  try {
    await unmount();
    expect(unexpected).toEqual([]);
    expect(executeTool).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('DSH plugin drafts in Chat', () => {
  const args = {
    name: 'drawer-test-format',
    description: 'A text formatter.',
    source: 'export function apply(ctx) {}',
  };
  const request = '我想把这套文本格式化工具挂到灵感抽屉的插件栏里。';

  it.each([['C:/fixture-workspace', false], [null, true]] as const)('saves the local archive with project %s and install=%s', async (root, install) => {
    projectRoot = root;
    const expectedRoot = root ?? 'C:\\fixture-app-data';
    permission = 'workspace';
    await mount();
    const inferredHost = '能把刚才那套文本格式化工具接进我平常用的应用里，当成一个扩展吗？';
    const confirmHost = '对，就装进灵感抽屉。';
    if (root === null) {
      provider.mockImplementationOnce(first => {
        const system = first.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
        expect(system).toContain('宿主确认');
        expect(system).not.toContain('灵感抽屉是当前的宿主软件');
        expect(userContext(first)).toContain(inferredHost);
        return answer('你是想把它做成灵感抽屉里的插件吗？');
      });
      await send(inferredHost);
      expect(chat.pendingToolApproval).toBeFalsy();
      expect(savePluginDraft).not.toHaveBeenCalled();
    }
    provider.mockImplementationOnce(first => {
      expect(offer(first, CREATE_DSH_PLUGIN)).toBeDefined();
      if (root === null) {
        expect(userContext(first)).toContain(inferredHost);
        expect(userContext(first)).toContain(confirmHost);
      } else expect(userContext(first)).toContain(request);
      return { content: '', toolCalls: [call('draft', CREATE_DSH_PLUGIN, args)] };
    });
    const archiveId = '46adb4d92dd037631ed0';
    const file = { id: `plugin-draft-${archiveId}`, name: 'drawer-test-format-0.1.0.tgz',
      path: `${expectedRoot}/dsh-plugins/${archiveId}/drawer-test-format-0.1.0.tgz`, format: 'tgz', size: 500 };
    savePluginDraft.mockReturnValue({ saved: true, name: args.name, version: '0.1.0', installSpec: `file:${file.path}`, files: [file] });
    let pending!: Promise<boolean>;
    await act(async () => { pending = chat.sendMessage(root === null ? confirmHost : request);
      await vi.waitFor(() => expect(ipc.mock.calls.some(([cmd, fields]) => cmd === 'chat_upsert_tool_call'
        && (fields?.call as { status?: string })?.status === 'awaiting-approval')).toBe(true)); });
    const approval = chat.pendingToolApproval!;
    expect(approval, JSON.stringify(chat.messages.slice(-1))).toMatchObject({
      toolName: CREATE_DSH_PLUGIN, status: 'awaiting-approval',
      resultJson: JSON.stringify({ proposal: { pluginDraftRoot: expectedRoot } }),
    });
    expect(savePluginDraft).not.toHaveBeenCalled();
    await act(async () => {
      const approved = await reviewChatApproval(chat.activeConversationId, approval, true);
      await chat.resolveToolApproval(approval.id, approved, install);
      expect(await pending).toBe(true);
    });
    expect(savePluginDraft).toHaveBeenCalledExactlyOnceWith({
      conversationId: chat.activeConversationId,
      request: { operation: 'plugin_draft_create', messageId: approval.messageId, callId: approval.id, expectedRoot, draft: args },
    });
    expect(chat.messages[chat.messages.length - 1]).toMatchObject({
      status: 'completed', content: expect.stringContaining(install ? '已安装并启用' : '文件卡的「安装插件」'),
      toolCalls: [expect.objectContaining({ toolName: CREATE_DSH_PLUGIN, status: 'completed', resultJson: expect.stringContaining(file.name) })],
    });
  });

  it.each([false, true])('validates and saves a full-access draft without a synthetic approval, install=%s', async install => {
    permission = 'full';
    await mount();
    const file = { id: 'plugin-draft-46adb4d92dd037631ed0', name: 'drawer-test-format-0.1.0.tgz',
      path: 'C:/fixture-app-data/dsh-plugins/46adb4d92dd037631ed0/drawer-test-format-0.1.0.tgz', format: 'tgz', size: 500 };
    savePluginDraft.mockReturnValue({ saved: true, name: args.name, version: '0.1.0', installSpec: 'file:' + file.path, files: [file] });
    provider.mockReturnValueOnce({ content: '', toolCalls: [call('draft', CREATE_DSH_PLUGIN, args)] });
    const answer = await send('帮我给灵感抽屉做一个文本格式化插件' + (install ? '并安装。' : '，先不要安装。'));
    expect(chat.pendingToolApproval).toBeFalsy();
    expect(savePluginDraft).toHaveBeenCalledOnce();
    const steps = ipc.mock.calls.filter(([cmd]) => cmd === 'desktop_harness_capability')
      .map(([, fields]) => fields as { conversationId: string; request: { operation: string } })
      .filter(({ request }) => /^(plugin_draft_|plugin_install_authored|approval_review)/u.test(request.operation));
    expect(steps.map(({ request }) => request.operation)).toEqual([
      'plugin_draft_workspace', 'plugin_draft_prepare', 'plugin_draft_create', ...(install ? ['plugin_install_authored'] : []),
    ]);
    expect(steps.every(step => step.conversationId === chat.activeConversationId)).toBe(true);
    expect(answer.content).toContain(install ? '已安装并启用' : '已保存插件包');
  });

  it('replays the immediately preceding panel on 继续优化 and saves a new patch without reinstalling', async () => {
    permission = 'full';
    await mount();
    const draft = { name: args.name, description: args.description,
      panel: { title: '格式化', source: 'function Panel({ React }) { return React.createElement("div"); }' } };
    for (const [id, version] of [['46adb4d92dd037631ed0', '0.1.0'], ['abcde4d92dd037631ed1', '0.1.1']]) {
      const name = args.name + '-' + version + '.tgz';
      const path = 'C:/fixture-app-data/dsh-plugins/' + id + '/' + name;
      savePluginDraft.mockReturnValueOnce({ saved: true, name: args.name, version, panelTitle: draft.panel.title,
        installSpec: 'file:' + path, files: [{ id: 'plugin-draft-' + id, name, path, format: 'tgz', size: 500 }] });
    }
    provider.mockReturnValueOnce({ content: '', toolCalls: [call('draft', CREATE_DSH_PLUGIN, draft)] });
    expect((await send('帮我给灵感抽屉做一个文本格式化插件并安装。')).content).toContain('已安装并启用');
    provider.mockImplementationOnce(first => {
      expect(offer(first, 'test_plugin_panel')).toBeDefined();
      expect(offer(first, CREATE_DSH_PLUGIN)).toBeDefined();
      expect(first.messages.filter(message => message.role === 'system').map(message => message.content).join('\n'))
        .toContain('panel.source="@tested-panel"');
      return { content: '', toolCalls: [call('baseline', 'test_plugin_panel', { name: draft.name })] };
    })
      .mockReturnValueOnce({ content: '', toolCalls: [call('revise', 'test_plugin_panel',
        { name: draft.name, edits: [{ find: 'div', replace: 'section' }] })] })
      .mockReturnValueOnce({ content: '', toolCalls: [call('new-version', CREATE_DSH_PLUGIN,
        { ...draft, panel: { ...draft.panel, source: '@tested-panel' } })] });
    const result = await send('继续优化');
    expect(chat.pendingToolApproval).toBeFalsy();
    expect(result.content).toContain('0.1.1');
    expect(result.content).not.toContain('已安装并启用');
    expect(savePluginDraft).toHaveBeenCalledTimes(2);
    expect(savePluginDraft.mock.calls[1][0]).toMatchObject({ request: { draft: {
      ...draft, panel: { ...draft.panel, source: draft.panel.source.replace('div', 'section'), revisionOf: '0.1.0' },
    } } });
    const operations = ipc.mock.calls.filter(([cmd]) => cmd === 'desktop_harness_capability')
      .map(([, fields]) => (fields?.request as { operation: string }).operation);
    expect(operations.filter(operation => operation === 'plugin_install_authored')).toHaveLength(1);
    expect(operations.filter(operation => operation === 'plugin_panel_replay')).toHaveLength(2);
  });

  it.each(['readonly', 'canvas'] as const)('keeps the draft tool unavailable for %s', async scope => {
    projectRoot = 'C:/fixture-workspace';
    if (scope === 'readonly') permission = 'read_only';
    await mount(scope === 'canvas' ? 'fixture-canvas' : undefined, scope === 'canvas' ? 'canvas' : 'chat');
    provider.mockImplementationOnce(first => {
      expect(offer(first, CREATE_DSH_PLUGIN)).toBeUndefined();
      return answer('Acknowledgement.');
    });
    await send(request);
    expect(savePluginDraft).not.toHaveBeenCalled();
  });

  it.each(['怎么把现有工具挂进插件栏？', '我想把这个工具塞进 Rhino 里从面板启动。'])(
    'keeps the user’s intended scope in context for %s', async text => {
      await mount();
      provider.mockImplementationOnce(first => {
        const prompt = first.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
        expect(prompt).toContain('用户指定的平台');
        expect(prompt).toContain('咨询或计划不能授权写入或付费');
        expect(prompt).not.toContain('灵感抽屉插件可用 create_dsh_plugin');
        expect(userContext(first)).toContain(text);
        return answer('按你指定的目标说明。');
      });
      await send(text);
      expect(chat.pendingToolApproval).toBeFalsy();
      expect(savePluginDraft).not.toHaveBeenCalled();
    },
  );

  it('does not save when the user switches the workspace before approving', async () => {
    projectRoot = 'C:/original-workspace';
    await mount();
    provider.mockReturnValueOnce({ content: '', toolCalls: [call('draft', CREATE_DSH_PLUGIN, args)] });
    let pending!: Promise<boolean>;
    await act(async () => { pending = chat.sendMessage(request);
      await vi.waitFor(() => expect(ipc.mock.calls.some(([cmd, fields]) => cmd === 'chat_upsert_tool_call'
        && (fields?.call as { status?: string })?.status === 'awaiting-approval')).toBe(true)); });
    expect(chat.pendingToolApproval?.toolName).toBe(CREATE_DSH_PLUGIN);
    projectRoot = 'C:/different-workspace';
    await act(async () => {
      await chat.resolveToolApproval(chat.pendingToolApproval!.id, true);
      expect(await pending).toBe(true);
    });
    expect(savePluginDraft).not.toHaveBeenCalled();
    expect(chat.messages[chat.messages.length - 1]).toMatchObject({ status: 'error', content: expect.stringContaining('工作区已切换') });
  });
});

describe('desktop chat text attachment paging', () => {
  it.each(['retry', 'failed retry', 'follow-up'])('recovers an old extensionless JPEG for a %s and keeps the corrected user attachment in memory', async mode => {
    const key = 'reference-images/fixture-legacy.jpg';
    const resolveImage = vi.fn(async () => key);
    await mount(undefined, 'chat', resolveImage);
    const fileVersion = { totalBytes: 1906953, modifiedAt: [13, 123] };
    const dshFile = { name: '1796401719965', bytes: fileVersion.totalBytes, attachmentId: 'sha256:' + 'd'.repeat(64) };
    const legacy: PendingChatAttachment = { id: 'legacy-image', type: 'file', mimeType: 'application/octet-stream',
      path: 'C:/fixtures/' + dshFile.name, metadataJson: JSON.stringify({ fileVersion, dshFile }) };
    if (mode === 'failed retry') provider.mockImplementationOnce(() => { throw new Error('TASK_TIMEOUT：后台任务执行超时'); });
    await act(async () => { await chat.sendMessage('请看这张图片。', [legacy]); });
    const previous = chat.messages[chat.messages.length - 1];
    expect(previous.status).toBe(mode === 'failed retry' ? 'error' : 'completed');
    expect(resolveImage).not.toHaveBeenCalled();
    const originalInvoke = ipc.getMockImplementation()!;
    ipc.mockImplementation(async (command, args) => {
      if (command !== 'chat_file_attachment_metadata') return originalInvoke(command, args);
      expect(args).toEqual({ path: legacy.path, detectImage: true, expectedVersion: fileVersion });
      return { fileVersion, fileImage: { fileVersion, mimeType: 'image/jpeg', attachmentId: dshFile.attachmentId } };
    });
    if (mode !== 'follow-up') await act(async () => { expect(await chat.retryLast(previous.id)).toBe(true); });
    else await send('再看一下刚才的图片。');
    expect(JSON.stringify(provider.mock.lastCall![0].messages)).toContain(key);
    const restored = [...chat.messages].reverse().find(item => item.role === 'user' && item.attachments.length);
    expect(restored?.attachments[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    if (mode === 'retry') expect(restored?.attachments[0].id).not.toBe(legacy.id);
    else expect(restored?.attachments[0].id).toBe(legacy.id);
    await send('继续');
    expect(JSON.stringify(provider.mock.lastCall![0].messages)).toContain(key);
    expect(ipc.mock.calls.filter(([name]) => name === 'chat_file_attachment_metadata')).toHaveLength(1);
    expect(attachments.get(legacy.id)?.type).toBe('file');
  });
  it('uses the current attachment text to answer after a rejected tool batch without replaying it', async () => {
    await mount();
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('actual-read', { attachmentId: txt.id })] })
      .mockReturnValueOnce({ content: '', toolCalls: [call('bad', 'unregistered_reader', {})] })
      .mockImplementationOnce(request => {
        expect(request.tools).toEqual([]);
        expect(userContext(request)).toContain(savedText);
        expect(userContext(request)).not.toContain(txt.path);
        return answer('记录中把样品描述为 amber，原句明确给出了颜色。');
      });
    const response = await send('检查本版样品描述有无矛盾', [txt]);
    expect(response.content).toContain('原句明确给出了颜色');
    expect(response.content).toContain('已顺序读到末尾');
    expect(response.content).toContain('本次未进行联网搜索');
    expect(response.toolCalls.find(c => c.toolName === 'unregistered_reader')?.status).toBe('error');
    expect(pageInvokes()).toHaveLength(1);
    expect(provider).toHaveBeenCalledTimes(3);
  });

  it('shows the verified passage and scope if the text-only analysis also produces a pseudo-call', async () => {
    await mount();
    const pseudo = 'call:default_api:web_search{queries:[{query:"amber"}]}';
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('actual-read', { attachmentId: txt.id })] })
      .mockReturnValueOnce(answer(pseudo))
      .mockImplementationOnce(request => {
        expect(request.tools.map(t => (t.function as { name: string }).name)).toEqual(['web_search']);
        return answer(pseudo);
      })
      .mockImplementationOnce(request => {
        expect(request.tools).toEqual([]);
        return answer(pseudo);
      });
    const response = await send('只根据这个附件给建议，不要联网。', [txt]);
    expect(response.content).toContain(savedText);
    expect(response.content).toContain('尚未生成完整分析');
    expect(response.content).not.toContain('default_api');
    expect(provider).toHaveBeenCalledTimes(4);
    expect(searchWeb).not.toHaveBeenCalled();
    expect(pageInvokes()).toHaveLength(1);
  });

  it('recovers a textual search request using only the registered search tool and its real results', async () => {
    await mount();
    const publicText = 'The reference describes amber as yellow-orange.';
    searchWeb.mockResolvedValueOnce({ results: [{ title: 'Colour reference', url: 'https://example.com/colour', content: publicText }] });
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('actual-read', { attachmentId: txt.id })] })
      .mockReturnValueOnce(answer('call:default_api:web_search{queries:[{query:"do not replay this"}]}'))
      .mockImplementationOnce(request => {
        expect(request.tools.map(t => (t.function as { name: string }).name)).toEqual(['web_search']);
        expect(userContext(request)).toContain(savedText);
        return { content: '', toolCalls: [call('structured', 'web_search', { query: 'amber colour reference' })] };
      })
      .mockImplementationOnce(request => {
        expect(receipt(request, 'structured')).toMatchObject({ results: [expect.objectContaining({ content: publicText })] });
        return answer('样品记录与检索到的颜色说明相符。');
      });
    const response = await send('检查附件样品，并查阅公开资料。', [txt]);
    expect(searchWeb.mock.calls.map(args => args[0])).toEqual(['amber colour reference']);
    expect(response.content).toContain('样品记录与检索到的颜色说明相符');
    expect(response.content).toContain('取得了 1 个网页的正文摘录');
    expect(pageInvokes()).toHaveLength(1);
  });

  it.each([
    ['TASK_TIMEOUT：后台任务执行超时', true],
    ['UPSTREAM_UNAVAILABLE：HTTP 403', false],
    ['后台任务查询超时，任务可能仍在服务器运行；再次请求会继续接管原任务', false],
  ] as const)('settles a search-only turn from its receipt after %s', async (failure, synthesize) => {
    await mount();
    const content = 'The sample absorbs blue light.';
    searchWeb.mockResolvedValueOnce({ results: [{ title: 'Sample report', url: 'https://example.com/report', content }] });
    provider.mockReturnValueOnce({ content: '', toolCalls: [call('lookup', 'web_search', { query: 'sample spectrum' })] })
      .mockImplementationOnce(() => { throw new Error(failure); })
      .mockImplementationOnce(request => {
        expect(request.tools).toEqual([]);
        expect(userContext(request)).toContain(content);
        return answer('报告记录了蓝光吸收。');
      });
    await act(async () => { await chat.sendMessage('查阅公开资料，说明样品的吸收光谱。'); });
    const response = chat.messages[chat.messages.length - 1];
    expect(response.status).toBe(synthesize ? 'completed' : 'error');
    expect(response.content).toContain(synthesize ? '报告记录了蓝光吸收' : content);
    if (!synthesize) expect(response.content).toContain('尚未生成完整分析');
    expect(response.toolCalls).toMatchObject([{ toolName: 'web_search', status: 'completed' }]);
    expect(searchWeb).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledTimes(synthesize ? 3 : 2);
  });

  it.each(['UPSTREAM_RESULT_UNKNOWN：渠道结果未确认', 'UPSTREAM_RESULT_UNKNOWN: channel result unconfirmed'])(
    'preserves the original unknown request and its actual search receipt after %s', async failure => {
      await mount();
      const content = 'The sample absorbs blue light.';
      searchWeb.mockResolvedValueOnce({ results: [{ title: 'Sample report', url: 'https://example.com/report', content }] });
      const extraRendererRequest = vi.fn(() => { throw new Error('Renderer must not synthesize after an unknown result'); });
      provider.mockReturnValueOnce({ content: '', toolCalls: [call('lookup', 'web_search', { query: 'sample spectrum' })] })
        .mockImplementationOnce(() => { throw new Error(failure); })
        .mockImplementationOnce(extraRendererRequest);
      await act(async () => { await chat.sendMessage('查阅公开资料，说明样品的吸收光谱。'); });
      const response = chat.messages[chat.messages.length - 1];
      expect(response.status).toBe('error');
      expect(response.content).toContain('UPSTREAM_RESULT_UNKNOWN');
      expect(response.content).toContain('原请求已保留');
      expect(response.content).toContain('此前已完成请求的费用见下方');
      expect(response.content).not.toMatch(/报告记录了蓝光吸收|尚未生成完整分析/);
      expect(response.dshTurnId).toBe(provider.mock.calls[0][0].requestId);
      expect(response.toolCalls).toMatchObject([{ toolName: 'web_search', status: 'completed' }]);
      expect(JSON.parse(response.toolCalls[0].resultJson!)).toMatchObject({ results: [expect.objectContaining({ content })] });
      expect(searchWeb).toHaveBeenCalledTimes(1);
      expect(provider).toHaveBeenCalledTimes(2);
      expect(extraRendererRequest).not.toHaveBeenCalled();
      const nativeTurns = ipc.mock.calls.filter(([command]) => command === 'desktop_dsh_turn');
      expect(nativeTurns).toHaveLength(1);
    },
  );

  it('keeps the excerpt and final error when text-only synthesis also fails', async () => {
    await mount();
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('read', { attachmentId: txt.id })] })
      .mockImplementationOnce(() => { throw new Error('TASK_TIMEOUT：后台任务执行超时'); })
      .mockImplementationOnce(request => {
        expect(request.tools).toEqual([]);
        throw new Error('UPSTREAM_UNAVAILABLE：HTTP 503');
      });
    await act(async () => { await chat.sendMessage('Summarize the attached sample notes.', [txt]); });
    const response = chat.messages[chat.messages.length - 1];
    expect(response.status).toBe('error');
    expect(response.content).toContain(savedText);
    expect(response.content).toContain('HTTP 503');
    expect(provider).toHaveBeenCalledTimes(3);
    expect(pageInvokes()).toHaveLength(1);
  });

  it('keeps a settled write when the following wallet round times out', async () => {
    permission = 'full';
    await mount('summary-canvas');
    executeCanvas.mockResolvedValueOnce({ created: true, nodeId: 'one-note' });
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('read', { attachmentId: txt.id })] })
      .mockReturnValueOnce({ content: '', toolCalls: [call('note', 'canvas_add_text', { content: savedText })] })
      .mockImplementationOnce(() => { throw new Error('TASK_TIMEOUT：后台任务执行超时'); });
    await act(async () => { await chat.sendMessage('Read the attachment and add the note to my canvas.', [txt]); });
    const response = chat.messages[chat.messages.length - 1];
    expect(response.status).toBe('error');
    expect(response.toolCalls).toMatchObject([
      { toolName: 'read_chat_attachment', status: 'completed' },
      { toolName: 'canvas_add_text', status: 'completed' },
    ]);
    expect(pageInvokes()).toHaveLength(1);
    expect(executeCanvas).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledTimes(3);
  });

  it('reports an attempted search with no results and still analyzes the document', async () => {
    await mount();
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('actual-read', { attachmentId: txt.id })] })
      .mockReturnValueOnce({ content: '', toolCalls: [call('lookup', 'web_search', { queries: [{ query: 'amber' }] })] })
      .mockReturnValueOnce(answer('联网搜索失败。'))
      .mockImplementationOnce(request => {
        expect(request.tools).toEqual([]);
        expect(userContext(request)).toContain(savedText);
        return answer('附件明确记录样品为 amber。');
      });
    const response = await send('分析附件，再联网核对。', [txt]);
    expect(response.content).toContain('附件明确记录样品为 amber');
    expect(response.content).toContain('已调用联网搜索，未取得');
    expect(searchWeb).toHaveBeenCalledTimes(1);
  });

  it('offers attachment batches and the Markdown excerpt in read-only mode', async () => {
    permission = 'read_only';
    await mount('read-only-canvas');
    const conversationId = chat.activeConversationId;
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('batch-1', { attachmentId: md.id })] });

    await send('Read the opening of the attached notes.', [md]);
    const [initial, followUp] = provider.mock.calls.map(([request]) => request);
    const schema = offer(initial);
    expect(schema?.parameters).toMatchObject({ required: ['attachmentId'], additionalProperties: false });
    expect(Object.keys(schema?.parameters?.properties ?? {})).toEqual(['attachmentId', 'encoding', 'archiveEntry', 'cursor']);
    expect(offer(initial, 'canvas_add_text')).toBeUndefined();
    const context = userContext(initial);
    expect(context).toContain(opening);
    expect(context).toContain('field-notes.md');
    expect(context).toContain(md.id);
    expect(context).toMatch(/节选|截断|excerpt|truncat/i);
    expect(initial.messages.some(message => JSON.stringify(message.content).includes(toolName))).toBe(true);
    expect(context).not.toContain(tail);
    expect(context).not.toContain(md.path);
    expect(receipt(followUp, 'batch-1')).toMatchObject({
      attachmentId: md.id, coverage: 'sequential', nativePagesRead: 6, firstNativePage: 1, lastNativePage: 6,
      text: expect.stringContaining(opening), nextCursor: expect.any(String),
    });
    expect(pageInvokes()).toEqual(expectedNativeOffsets.slice(0, 6).map(offset => ({ conversationId, attachmentId: md.id, offset })));
    expect(executeCanvas).not.toHaveBeenCalled();
  });

  it('reads 43 multilingual native pages exactly once, then sends the summary to the bound canvas', async () => {
    permission = 'full';
    await mount('summary-canvas');
    const conversationId = chat.activeConversationId;
    const userText = 'Read all the attached field notes and place a summary on my canvas.';
    const guessed = [71994, 95992, 103991, 119987, 127986, 135985];
    expect(expectedNativeOffsets).toHaveLength(43);
    expect(expectedNativeOffsets.some((offset, index) => index > 0 && offset - expectedNativeOffsets[index - 1] < pageBytes)).toBe(true);
    const batches: ChatAttachmentBatch[] = [];
    const readBatch = (batch: number) => ({ content: '', toolCalls: [read(`batch-${batch}`, { attachmentId: md.id })] });
    executeCanvas.mockResolvedValue({ created: true, nodeId: 'summary-node' });

    provider.mockImplementation((request, round) => {
      if (round === 1) return { content: '', toolCalls: guessed.map(offset => read(`bad-${offset}`, { attachmentId: md.id, offset })) };
      if (round === 2) {
        expect(pageInvokes()).toEqual([]);
        for (const offset of guessed) expect(receipt(request, `bad-${offset}`)).toMatchObject({
          isError: true, output: { error: expect.stringContaining('attachmentId') },
        });
        return readBatch(1);
      }
      if (executeCanvas.mock.calls.length) {
        expect(receipt(request, 'store-summary')).toEqual({ created: true, nodeId: 'summary-node' });
        return answer('The field notes summary was added to the canvas.');
      }
      const batch = receipt<ChatAttachmentBatch>(request, `batch-${round - 2}`);
      const previous = batches[batches.length - 1]?.lastNativePage ?? 0;
      expect(batch).toMatchObject({ coverage: 'sequential', firstNativePage: previous + 1 });
      expect(batch.lastNativePage).toBe(previous + batch.nativePagesRead);
      expect(batch.nativePagesRead).toBeLessThanOrEqual(6);
      expect(batch).not.toHaveProperty('nextOffset');
      batches.push(batch);
      if (batch.nextCursor !== null) return readBatch(round - 1);

      const text = batches.map(page => page.text).join('');
      expect(text).toBe(source);
      const content = `Survey summary. ${text.slice(text.lastIndexOf('\n') + 1)}`;
      return { content: '', toolCalls: [call('store-summary', 'canvas_add_text', { content })] };
    });

    const assistant = await send(userText, [md]);
    expect(provider.mock.calls.length).toBeLessThan(16);
    expect(batches).toHaveLength(8);
    expect(batches[batches.length - 1]).toMatchObject({ lastNativePage: 43, nativePagesRead: 1, nextCursor: null });
    expect(pageInvokes()).toEqual(expectedNativeOffsets.map(offset => ({ conversationId, attachmentId: md.id, offset })));
    expect(executeCanvas).toHaveBeenCalledExactlyOnceWith('canvas_add_text', { content: `Survey summary. ${tail}` }, { userRequest: userText });
    expect(assistant.content).toBe('The field notes summary was added to the canvas.');
  });

  it.each([
    { permission: 'workspace', planning: false },
    { permission: 'full', planning: false },
    { permission: 'full', planning: true },
  ] as const)('exposes a saved TXT attachment after reopening with $permission permission and planning=$planning', async mode => {
    permission = mode.permission;
    await mount();
    const conversationId = chat.activeConversationId;
    saveWorkspacePreferences(conversationId, { mode: 'standard', planning: mode.planning, goal: '' });
    await send('Keep these notes for my next question.', [txt]);
    await unmount();
    await mount();
    expect(chat.activeConversationId).toBe(conversationId);

    provider.mockClear()
      .mockReturnValueOnce({ content: '', toolCalls: [read('saved-page', { attachmentId: txt.id })] })
      .mockImplementationOnce(request => answer(receipt<ChatAttachmentBatch>(request, 'saved-page').text));
    const assistant = await send('What did the saved notes say?');
    const [[initial], [followUp]] = provider.mock.calls;
    expect(offer(initial)).toBeDefined();
    expect(userContext(initial)).toContain('saved-notes.TXT');
    expect(userContext(initial)).toContain(txt.id);
    expect(receipt(followUp, 'saved-page')).toEqual({
      attachmentId: txt.id, fileName: 'saved-notes.TXT', coverage: 'sequential', nativePagesRead: 1,
      firstNativePage: 1, lastNativePage: 1, nextCursor: null, text: savedText,
    });
    expect(pageInvokes()).toEqual([{ conversationId, attachmentId: txt.id, offset: 0 }]);
    expect(assistant.content).toBe(savedText);
  });

  it('offers paging for desktop supplements and scoped Rhino attachments without reading them eagerly', async () => {
    await mount();
    await send('Hello.');
    await send('Keep this for later.', [{ id: 'fixture-pdf', type: 'file', path: 'C:/private-fixtures/report.pdf' }]);
    await send('Keep these notes.', [md], undefined, undefined, undefined, 'rhino');
    expect(provider).toHaveBeenCalledTimes(3);
    const [empty, pdf, rhino] = provider.mock.calls.map(([request]) => offer(request));
    expect(empty).toBeDefined(); // A document can arrive as a supplement after the tools are offered.
    expect(pdf).toBeDefined();
    expect(userContext(provider.mock.calls[1][0])).toContain('fixture-pdf');
    expect(rhino).toBeDefined();
    expect(userContext(provider.mock.calls[2][0])).toContain(md.id);
    expect(pageInvokes()).toEqual([]);
  });

  it('recovers a missing ID for the single current document, including calls with only encoding', async () => {
    await mount();
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('first', { encoding: 'text' })] });
    await send('请查看这份文件。', [txt]);
    expect(pageInvokes()).toEqual([{ conversationId: chat.activeConversationId, attachmentId: txt.id, offset: 0 }]);
    expect(receipt(provider.mock.calls[1][0], 'first')).toMatchObject({ attachmentId: txt.id, text: savedText });
  });

  it('returns actionable feedback instead of choosing among files, and accepts a corrected ID', async () => {
    await mount();
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('missing', {})] })
      .mockReturnValueOnce({ content: '', toolCalls: [read('fixed', { attachment_id: txt.id, cursor: null })] });
    await send('核对这两份文件。', [txt, md]);
    expect(receipt(provider.mock.calls[1][0], 'missing')).toMatchObject({
      isError: true, output: { error: expect.stringContaining('多个附件') },
    });
    expect(pageInvokes()).toEqual([{ conversationId: chat.activeConversationId, attachmentId: txt.id, offset: 0 }]);
  });

  it('rejects extra path and conversationId arguments before IPC and preserves native scope denial', async () => {
    await mount();
    const otherConversationId = chat.activeConversationId;
    await send('Keep these notes.', [txt]);
    await act(async () => { await chat.newConversation(); });
    const conversationId = chat.activeConversationId;

    provider.mockClear()
      .mockReturnValueOnce({ content: '', toolCalls: [
        read('extra-path', { attachmentId: md.id, path: txt.path }),
        read('extra-conversation', { attachmentId: md.id, conversationId: otherConversationId }),
      ] })
      .mockReturnValueOnce({ content: '', toolCalls: [read('foreign-id', { attachmentId: txt.id })] });
    await send('Check the attached notes.', [md]);
    expect(provider).toHaveBeenCalledTimes(3);
    const [[initial], [rejected], [denied]] = provider.mock.calls;
    expect(offer(initial)).toBeDefined();
    expect(userContext(initial)).not.toContain(txt.id);
    for (const id of ['extra-path', 'extra-conversation']) {
      expect(receipt(rejected, id)).toMatchObject({ isError: true, output: { error: expect.any(String) } });
    }
    expect(pageInvokes()).toEqual([{ conversationId, attachmentId: txt.id, offset: 0 }]);
    expect(receipt(denied, 'foreign-id')).toMatchObject({
      isError: true, output: { error: expect.stringContaining('outside this conversation') },
    });
    expect(JSON.stringify(denied.messages)).not.toContain(savedText);
  });

  it('preserves a section cursor when the next call omits the single document ID', async () => {
    await mount();
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('index', {})] })
      .mockImplementationOnce(request => {
        const batch = receipt<ChatAttachmentBatch>(request, 'index');
        const cursor = batch.sections?.find(section => section.label === '库存')?.cursor;
        return { content: '', toolCalls: [read('sheet', { cursor })] };
      });
    await send('阅读库存表。', [excel]);
    expect(receipt(provider.mock.calls[2][0], 'sheet')).toMatchObject({
      attachmentId: excel.id, coverage: 'from_section', sectionLabel: '库存', text: secondSheet,
    });
  });

  it('locates an Excel sheet directly without advancing sequential coverage or sharing its cursor', async () => {
    await mount();
    let sequential!: ChatAttachmentBatch;
    provider
      .mockReturnValueOnce({ content: '', toolCalls: [read('index', { attachmentId: excel.id })] })
      .mockImplementationOnce(request => {
        sequential = receipt<ChatAttachmentBatch>(request, 'index');
        const cursor = sequential.sections?.find(section => section.label === '库存')?.cursor;
        expect(cursor).toEqual(expect.any(String));
        return { content: '', toolCalls: [
          read('foreign-cursor', { attachmentId: md.id, cursor }),
          read('sheet', { attachmentId: excel.id, cursor }),
        ] };
      })
      .mockImplementationOnce(request => {
        expect(receipt(request, 'foreign-cursor')).toMatchObject({ isError: true });
        expect(receipt(request, 'sheet')).toMatchObject({
          coverage: 'from_section', sectionLabel: '库存', firstNativePage: 1, lastNativePage: 1,
          text: secondSheet, nextCursor: null,
        });
        return { content: '', toolCalls: [read('continue', { attachmentId: excel.id })] };
      })
      .mockImplementationOnce(request => {
        expect(receipt(request, 'continue')).toMatchObject({ coverage: 'sequential', firstNativePage: 7 });
        return { content: '', toolCalls: [read('used-cursor', { attachmentId: excel.id, cursor: sequential.nextCursor })] };
      })
      .mockImplementationOnce(request => {
        expect(receipt(request, 'used-cursor')).toMatchObject({ isError: true });
        return answer('The inventory sheet has a formula at B3.');
      });
    await send('Find the formula in the inventory sheet.', [excel, md]);
    const offsets = pageInvokes().map(args => args?.offset);
    expect(offsets[6]).toBe(excelSections[1].offset);
    expect(offsets[7]).toBe(encoder.encode(sequential.text).length);
    expect(pageInvokes()).toHaveLength(13);
  });

  it('retains strict byte offsets for legacy internal readers', async () => {
    await mount();
    await send('Keep these notes.', [md]);
    const offset = expectedNativeOffsets[1];
    const conversationId = chat.activeConversationId;
    await expect(readChatAttachmentPage(conversationId, { attachmentId: md.id, offset }, chat.messages))
      .resolves.toEqual(nativeFixturePage(md.id, offset));
    const badOffset = fileBytes.findIndex((byte, index) => index > offset && (byte & 0xc0) === 0x80);
    for (const invalid of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '8000']) {
      await expect(readChatAttachmentPage(conversationId, { attachmentId: md.id, offset: invalid }, chat.messages))
        .rejects.toThrow('offset');
    }
    await expect(readChatAttachmentPage(conversationId, { attachmentId: md.id, offset: badOffset }, chat.messages))
      .rejects.toThrow('Invalid fixture UTF-8 offset');
    expect(pageInvokes().map(args => args?.offset)).toEqual([offset, badOffset]);
  });

  it('retries a failed batch from the same position and rejects its cursor in another turn', async () => {
    await mount();
    await send('Keep these notes.', [md]);
    const native = ipc.getMockImplementation()!;
    ipc.mockImplementationOnce(native).mockImplementationOnce(async (command, args) => {
      const page = await native(command, args) as ReturnType<typeof nativeFixturePage>;
      return { ...page, text: page.text.slice(1) };
    });
    const { signal } = new AbortController();
    const read = (cursor?: string, turn = signal) => readChatAttachmentBatch(
      chat.activeConversationId, { attachmentId: md.id, cursor }, chat.messages, turn,
    );
    await expect(read()).rejects.toThrow('范围不连续');
    const [first, second] = await Promise.all([read(), read()]);
    expect(first).toMatchObject({ firstNativePage: 1, lastNativePage: 6 });
    expect(second).toMatchObject({ firstNativePage: 7, lastNativePage: 12 });
    const offsets = [...expectedNativeOffsets.slice(0, 2), ...expectedNativeOffsets.slice(0, 12)];
    expect(pageInvokes().map(args => args?.offset)).toEqual(offsets);
    await expect(read(second.nextCursor!, new AbortController().signal)).rejects.toThrow('游标');
    expect(pageInvokes()).toHaveLength(offsets.length);
  });
});

describe('reusable DSH Chat agent delivery', () => {
  it.each([undefined, 'research-canvas'])('saves a follow-up agent and loads it from the library with canvas %s', async canvasId => {
    permission = 'full';
    await mount(canvasId);
    provider.mockReturnValueOnce(answer('建议创建样品核验助手，先核对材料记录，再输出缺失的证据。'));
    await send('根据附件梳理一下适合做成怎样的智能体。', [txt]);

    const args = { name: '样品核验助手', description: '核验样品材料记录', triggers: ['样品核验'],
      instructions: '先核对样品的材料记录，然后按表格列出缺失的证据。' };
    provider.mockImplementationOnce(request => {
      expect(offer(request, 'create_agent')).toBeDefined();
      expect(Boolean(offer(request, 'canvas_create_text_agent'))).toBe(Boolean(canvasId));
      return { content: '', toolCalls: [call('create-agent', 'create_agent', args)] };
    }).mockImplementationOnce(request => {
      expect(receipt(request, 'create-agent')).toMatchObject({ created: true, name: args.name, installationId: expect.any(String) });
      return answer('样品核验助手已保存在聊天的智能体列表。');
    });
    const result = await send('那帮我创建一下这个智能体');
    expect(result.toolCalls).toEqual([expect.objectContaining({ toolName: 'create_agent', status: 'completed' })]);
    const [saved] = loadChatSkills();
    expect(saved).toMatchObject({ name: args.name, instructions: expect.stringContaining(args.instructions) });
    expect(executeCanvas).not.toHaveBeenCalled();
    expect(getSelectedChatSkill(chat.activeConversationId)).toBeUndefined();

    selectChatSkill(chat.activeConversationId, saved.id);
    await unmount();
    await mount(canvasId);
    expect(getSelectedChatSkill(chat.activeConversationId)?.id).toBe(saved.id);
    provider.mockImplementationOnce(request => {
      expect(JSON.stringify(request.messages)).toContain(args.instructions);
      return answer('请发来需要核验的样品材料记录。');
    });
    await send('开始核验一个新样品。');
    expect(ipc.mock.calls).toContainEqual(['desktop_harness_capability', expect.objectContaining({
      request: expect.objectContaining({ operation: 'skill_bridge_select' }),
    })]);
  });

  it('retries an explicit creation whose previous attempt only read files, without exposing other writes', async () => {
    permission = 'full';
    await mount('fixture-canvas');
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('only-reading', { attachmentId: txt.id })] })
      .mockReturnValueOnce(answer('这轮没有保存。'));
    const previous = await send('创建一个核验记录的智能体。', [txt]);
    expect(previous.toolCalls.map(tool => tool.toolName)).toEqual([toolName]);

    const args = { name: '记录核验员', description: '逐条核对资料', triggers: ['核验'], instructions: '使用文件证据核对每条记录。' };
    provider.mockImplementationOnce(request => {
      expect(offer(request, 'create_agent')).toBeDefined();
      expect(offer(request, 'generate_image')).toBeUndefined();
      expect(offer(request, 'canvas_create_text_agent')).toBeUndefined();
      return { content: '', toolCalls: [call('retried-create', 'create_agent', args)] };
    }).mockImplementationOnce(request => {
      expect(receipt(request, 'retried-create')).toMatchObject({ created: true, name: args.name });
      return answer('记录核验员已保存。');
    });
    await act(async () => { expect(await chat.retryLast(previous.id)).toBe(true); });
    expect(loadChatSkills().map(skill => skill.name)).toEqual([args.name]);
    expect(chat.messages.some(message => message.id === previous.id)).toBe(true);
  });

  it('retries a failed save in place using the original draft and attachments', async () => {
    await mount();
    await send('梳理附件适合做成怎样的智能体。', [txt]);
    const draft = { name: '记录审查助手', description: '查附件记录', triggers: ['审查'],
      instructions: '从知识库核对记录。', knowledgeAttachmentIds: [txt.id], activate: false };
    const file = { ...nativeKnowledgeReceipt, name: 'saved-notes.TXT' };
    knowledgeImport.mockReturnValueOnce({}).mockReturnValueOnce(file);
    provider.mockReturnValueOnce({ content: '', toolCalls: [read('read-original', { attachmentId: txt.id })] })
      .mockReturnValueOnce({ content: '', toolCalls: [call('failed-create', 'create_agent', draft)] })
      .mockImplementationOnce(request => {
        expect(receipt(request, 'failed-create')).toMatchObject({ isError: true, output: { error: expect.stringContaining('附件回执') } });
        return { content: '', toolCalls: [call('end-incomplete', 'finish_task', { summary: '智能体保存失败。' })] };
      });
    let pending!: Promise<boolean>;
    await act(async () => { pending = chat.sendMessage('那帮我创建一下这个智能体。', []);
      await vi.waitFor(() => expect(ipc.mock.calls.some(([cmd, fields]) => cmd === 'chat_upsert_tool_call'
        && (fields?.call as { status?: string })?.status === 'awaiting-approval')).toBe(true)); });
    expect(chat.pendingToolApproval?.toolName).toBe('create_agent');
    await act(async () => {
      await chat.resolveToolApproval(chat.pendingToolApproval!.id, true);
      expect(await pending).toBe(true);
    });
    const previous = chat.messages[chat.messages.length - 1];
    const messageIds = chat.messages.map(message => message.id);
    expect(previous).toMatchObject({ status: 'error' });
    expect(previous.toolCalls).toContainEqual(expect.objectContaining({ toolName: 'create_agent', status: 'error' }));
    expect(loadChatSkills()).toEqual([]);

    provider.mockImplementationOnce(request => {
      expect(offer(request, 'create_agent')).toBeDefined();
      for (const name of ['generate_image', 'canvas_create_text_agent', 'create_file']) expect(offer(request, name)).toBeUndefined();
      expect(userContext(request)).toContain(draft.name);
      return { content: '', toolCalls: [call('retry-create', 'create_agent', { ...draft, name: '另一个名字' })] };
    }).mockImplementationOnce(request => {
      expect(receipt(request, 'retry-create')).toMatchObject({ created: true, name: draft.name, knowledgeFiles: [file.name] });
      return answer('原智能体与附件已保存。');
    });
    await act(async () => { pending = chat.retryLast(previous.id);
      await vi.waitFor(() => expect(ipc.mock.calls.some(([cmd, fields]) => cmd === 'chat_upsert_tool_call'
        && (fields?.call as { status?: string })?.status === 'awaiting-approval')).toBe(true)); });
    expect(chat.pendingToolApproval).toMatchObject({ toolName: 'create_agent', argumentsJson: JSON.stringify(draft) });
    expect(knowledgeImport).toHaveBeenCalledTimes(1);
    await act(async () => {
      await chat.resolveToolApproval(chat.pendingToolApproval!.id, true);
      expect(await pending).toBe(true);
    });
    expect(knowledgeImport.mock.calls).toEqual(Array(2).fill([{ conversationId: chat.activeConversationId, attachmentId: txt.id }]));
    expect(loadChatSkills()).toEqual([expect.objectContaining({ name: draft.name, knowledgeFiles: [file] })]);
    expect(chat.messages.map(message => message.id)).toEqual(messageIds);
    expect(chat.messages.find(message => message.id === previous.id)).toMatchObject({ status: 'completed', content: '原智能体与附件已保存。' });
  });

  it.each([false, true])('copies conversation files from a native receipt with approval required: %s', async confirmFiles => {
    await mount();
    const args = { name: '资料核验助手', description: '查资料', triggers: ['核验'], instructions: '核对文件里的原文。', knowledgeAttachmentIds: [txt.id] };
    const file = { ...nativeKnowledgeReceipt, name: 'saved-notes.TXT' };
    knowledgeImport.mockReturnValueOnce(file);
    provider.mockImplementationOnce(request => {
      expect(offer(request, 'create_agent')?.parameters?.properties).toHaveProperty('knowledgeAttachmentIds');
      return { content: '', toolCalls: [call('create-with-files', 'create_agent', args)] };
    }).mockImplementationOnce(request => {
      expect(receipt(request, 'create-with-files')).toMatchObject({ created: true, knowledgeFiles: [file.name] });
      return answer('已保存资料核验助手和附件。');
    });
    if (confirmFiles) {
      let pending!: Promise<boolean>;
      await act(async () => {
        pending = chat.sendMessage('创建一个审查记录的智能体。', [txt]);
        await vi.waitFor(() => expect(ipc.mock.calls.some(([command, fields]) => command === 'chat_upsert_tool_call'
          && (fields?.call as { status?: string })?.status === 'awaiting-approval')).toBe(true));
      });
      expect(knowledgeImport).not.toHaveBeenCalled();
      expect(chat.pendingToolApproval).toMatchObject({ toolName: 'create_agent', status: 'awaiting-approval' });
      await act(async () => {
        await chat.resolveToolApproval(chat.pendingToolApproval!.id, true);
        expect(await pending).toBe(true);
      });
    } else {
      await send('创建一个审查记录的智能体，并把附件加入知识库。', [txt]);
    }
    expect(knowledgeImport).toHaveBeenCalledExactlyOnceWith({ conversationId: chat.activeConversationId, attachmentId: txt.id });
    expect(loadChatSkills()[0].knowledgeFiles).toEqual([file]);
  });
});

describe('DSH Chat agent knowledge', () => {
  const file = { ...nativeKnowledgeReceipt, name: 'Atlas手册.pdf' };
  const unrelated = { ...file, id: '33333333333343338333333333333333', name: '其他手册.txt' };
  const tool = 'search_agent_knowledge';
  const excerpt = 'Atlas max torque is 18 N·m.';
  const focus = { fileId: file.id, fileName: file.name, excerpt, lineStart: 46, lineEnd: 47 };

  it.each(['chat', 'canvas'] as const)('searches only the active %s agent and keeps raw excerpts out of history', async profile => {
    const canvas = profile === 'canvas' ? 'design-canvas' : undefined;
    await mount(canvas, profile);
    const agent = createChatSkill('维修助手', '', 'Answer from evidence.', []);
    saveChatSkill({ ...agent, knowledgeFiles: [file] });
    saveChatSkill({ ...createChatSkill('其他助手', '', 'Private instructions.', []), knowledgeFiles: [unrelated] });
    if (canvas) setCanvasInstalledChatSkill(canvas, agent.id);
    else selectChatSkill(chat.activeConversationId, agent.id);
    knowledgeSearch.mockReturnValue({ matches: [focus, { ...focus, fileId: unrelated.id, excerpt: 'Private other agent excerpt' }] });

    provider.mockImplementationOnce(request => {
      expect(offer(request, tool)?.parameters).toMatchObject({ properties: { query: { type: 'string' } } });
      expect(userContext(request)).toContain(excerpt);
      expect(userContext(request)).toContain(file.name);
      expect(userContext(request)).not.toContain('Private other agent excerpt');
      return { content: '', toolCalls: [call('verify-knowledge', tool, { query: 'Atlas max torque' })] };
    }).mockImplementationOnce(request => {
      expect(receipt(request, 'verify-knowledge')).toMatchObject({ matches: [focus] });
      return answer('来源为 Atlas手册.pdf 的提取文本第 46–47 行。');
    });
    const result = await send('Atlas 允许的扭矩是多少？');
    expect(knowledgeSearch.mock.calls.map(([args]) => args)).toEqual([
      { fileIds: [file.id], query: 'Atlas 允许的扭矩是多少？', limit: 3 },
      { fileIds: [file.id], query: 'Atlas max torque', limit: 5 },
    ]);
    expect(result.toolCalls[0].resultJson).toContain(file.name);
    expect(result.toolCalls[0].resultJson).not.toContain(excerpt);
    if (!canvas) {
      selectChatSkill(chat.activeConversationId, null);
      provider.mockImplementationOnce(request => {
        expect(offer(request, tool)).toBeUndefined();
        expect(JSON.stringify(request.messages)).not.toContain(excerpt);
        return answer('现在使用通用聊天。');
      });
      await send('再说一遍。');
      expect(knowledgeSearch).toHaveBeenCalledTimes(2);
    }
  });

  it('does not let tool arguments widen the search to other files', async () => {
    await mount();
    const agent = createChatSkill('设备助手', '', 'Check the equipment records.', []);
    saveChatSkill({ ...agent, knowledgeFiles: [file] });
    selectChatSkill(chat.activeConversationId, agent.id);
    provider.mockReturnValueOnce({ content: '', toolCalls: [call('invalid-knowledge', tool, { query: 'Atlas', fileIds: [unrelated.id] })] });
    const result = await send('请核对 Atlas 的资料。');
    expect(result.toolCalls[0]).toMatchObject({ toolName: tool, status: 'error' });
    expect(knowledgeSearch).toHaveBeenCalledOnce();
    expect(knowledgeSearch).toHaveBeenCalledWith(expect.objectContaining({ fileIds: [file.id] }));
  });
});
