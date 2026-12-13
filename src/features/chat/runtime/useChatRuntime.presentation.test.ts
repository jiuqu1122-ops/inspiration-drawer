import { createDshTestTransport, type DshTestModelResult } from './testSupport/dshTestTransport';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
import { makePrototypeFixture } from '../prototypes/prototypeFixture';
import { registerRhinoNativeTools } from '../../rhino/rhinoProtocol';
import { compareDocumentGeometrySnapshots, type DocumentGeometrySnapshot } from '../../rhino/rhinoDocumentGeometry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGeneratedFilesFromToolCall, type ChatMessage } from '../model/chatTypes';

// The product hook and DSH client dispatch tools and persist replies. Each model round
// is supplied explicitly at the native transport boundary, including the final text.
const harness = vi.hoisted(() => ({
  invoke: vi.fn(), execute: vi.fn(), replies: [] as DshTestModelResult[],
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

const fixtureFile = { files: [{ id: 'synthetic-file', format: 'pptx', name: 'fixture.pptx', path: 'C:/synthetic/fixture.pptx', slideCount: 1 }] };
const fileReply = () => ({ content: '', toolCalls: [
  { id: 'native-source', name: 'write', arguments: JSON.stringify({ file_path: 'deck.py', content: 'from pptx import Presentation\np = Presentation()\np.save("fixture.pptx")' }) },
  { id: 'native-build', name: 'run_command', arguments: JSON.stringify({ command: 'python deck.py', description: 'Build editable deck' }) },
  { id: 'synthetic-create', name: 'present', arguments: JSON.stringify({ files: [{ path: 'fixture.pptx' }] }) },
] });
const nativeActions = (name: string) => harness.invoke.mock.calls.filter(([command, args]) => command === 'desktop_harness_capability'
  && args.request?.operation === 'product_office_execute' && args.request.name === name);
const textReply = (content: string) => ({ content, toolCalls: [] });
const deckFinal = () => textReply('演示文件已创建。');
const coverFinal = () => textReply('封面图片已生成。');
const lastAssistant = () => [...harness.messages.values()].filter(message => message.role === 'assistant').slice(-1)[0]!;
const fileCards = () => lastAssistant().toolCalls.flatMap(getGeneratedFilesFromToolCall);
const executed = () => harness.execute.mock.calls.map(([name]) => name);
const toolNames = (round: number) => harness.requests[round].tools.map((t: { function: { name: string } }) => t.function.name);
const toolOutput = (round: number, id: string) => JSON.parse(harness.requests[round].messages.find(
  (m: Record<string, unknown>) => m.role === 'tool' && m.tool_call_id === id,
).content);
const setupRuntime = () => useChatRuntime({ model: 'default', approvalMode: 'auto', productProfile: 'chat', executeTool: harness.execute });

beforeEach(() => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now++);
  harness.invoke.mockReset(); harness.execute.mockReset(); harness.replies.length = 0;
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
      return reply;
    },
    fallback(command, args) {
      const verification = syntheticVerificationFixture(command, args); if (verification) return verification;
      if (command === 'desktop_harness_permission') return 'full';
      if (command === 'chat_list_messages') return { messages: [...harness.messages.values()].filter(m => m.conversationId === args.options.conversationId), hasMore: false };
      if (command === 'chat_upsert_message') { const row = structuredClone(args.message); harness.messages.set(row.id, row); return row; }
      if (command === 'chat_upsert_conversation') return args.conversation;
      if (command === 'chat_upsert_tool_call') return args.call;
      if (command === 'github_skills_request') return [];
      if (command === 'desktop_harness_capability' && args.request.operation === 'product_office_catalog') return {
        accountId: 'a'.repeat(64), projectRevision: 'native-file-revision', tools: ['write', 'read', 'edit', 'run_command', 'import_attachment', 'load_workspace_dependencies', 'present', 'document_render'].map(name => ({
          name, provider: 'dsh-native', requiredLevel: ['read', 'load_workspace_dependencies', 'present', 'document_render'].includes(name) ? 'read' : 'write',
          description: `Native ${name}`, parameters: { type: 'object', properties: {} },
        })),
      };
      if (command === 'desktop_harness_capability' && args.request.operation === 'product_office_execute') {
        const { name, args: input } = args.request;
        if (name === 'import_attachment' && input.attachmentId === 'saved-photo') return {
          imported: true, attachmentId: input.attachmentId, path: 'C:/workspace/imports/photo.jpg', pageUrl: 'https://example.org/lamp',
        };
        if (name === 'write') return { path: `C:/workspace/${input.file_path}`, operation: 'create', before: null, after: input.content };
        if (name === 'run_command') return { cwd: 'C:/workspace', kind: 'foreground', exitCode: 0, timedOut: false, aborted: false,
          stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
        if (name === 'present') return { files: input.files.map((file: { path: string }) => ({ name: file.path, path: `C:/synthetic/${file.path}`, bytes: 128,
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

describe('model-selected image intent through the real runtime', () => {
  it.each([
    'It needs to feel more refined and balanced.',
    'Only analyze this; do not create images yet.',
  ])('exposes image capabilities but does not invent tool calls: %s', async text => {
    const runtime = setupRuntime();
    harness.replies.push(textReply('Here is a text response from the model.'));
    await runtime.sendMessage(text);
    const request = harness.requests[0];
    const names = request.tools.map((tool: any) => tool.function.name);
    expect(names).toEqual(expect.arrayContaining(['generate_image', 'generate_image_variants', 'edit_image']));
    expect(request.toolChoice).toBeUndefined();
    expect(request.messages).toContainEqual({ role: 'user', content: text });
    expect(harness.execute).not.toHaveBeenCalled();
    expect(lastAssistant().status).toBe('completed');
  });
  it.each([
    '\u751f\u6210\u4e00\u6bb5\u7528\u4e8e Midjourney \u7684\u4ea7\u54c1\u751f\u56fe\u63d0\u793a\u8bcd',
    'Write an image-generation prompt for a product render',
  ])('rejects a model-selected image operation for a prompt-only request: %s', async text => {
    const runtime = setupRuntime();
    harness.replies.push({ content: '', toolCalls: [{ id: 'unrequested-render', name: 'generate_image', arguments: '{"prompt":"fixture render"}' }] },
      textReply('Here is the requested prompt as text.'));
    await runtime.sendMessage(text);
    const request = harness.requests[0];
    const names = request.tools.map((tool: any) => tool.function.name);
    expect(names).toContain('generate_image');
    expect(toolOutput(1, 'unrequested-render')).toMatchObject({ isError: true });
    expect(lastAssistant()).toMatchObject({ status: 'completed', content: 'Here is the requested prompt as text.',
      toolCalls: [{ toolName: 'generate_image', status: 'error' }] });
    expect(harness.execute).not.toHaveBeenCalled();
  });
});

describe('PPT delivery through the real runtime (synthetic IPC)', () => {
  it('stores real task updates from model tool replies and keeps the round-by-round reasoning summaries', async () => {
    // Stub the Tauri envelope and provider only; both schema and receipts come from the shipping planning handler.
    const entry = new URL('../../../../src-tauri/harness-host/features/planning.mjs', import.meta.url);
    const { handlePlanning } = await import(/* @vite-ignore */ entry.href);
    const otherCommands = harness.invoke.getMockImplementation()!;
    harness.invoke.mockImplementation(async (command, payload) => {
      if (command !== 'desktop_harness_capability' || !payload.request.operation.startsWith('planning_')) return otherCommands(command, payload);
      return handlePlanning({ ...payload.request, conversationId: payload.conversationId }, { directory: '/drawer-planning-test' });
    });
    const runtime = setupRuntime();
    const planReply = (id: string, status: string, reasoning: string) => ({
      content: '', reasoning,
      toolCalls: [{ id, name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: '编写 HTML 初稿', status }] }) }],
    });
    harness.replies.push(
      planReply('plan-start', 'in_progress', '先准备页面结构。'),
      planReply('plan-update', 'completed', '页面草稿已准备。'),
      textReply('我已整理好页面方案。'),
    );
    await runtime.sendMessage('为设计方案制作一个 HTML 文件。');
    expect(harness.requests).toHaveLength(3);
    expect(harness.requests[0].tools.some((tool: any) => tool.function.name === 'todo_write')).toBe(true);
    const assistant = lastAssistant();
    expect(assistant.status).toBe('completed');
    expect(assistant.toolCalls.map(call => JSON.parse(call.resultJson!).todos[0].status)).toEqual(['in_progress', 'completed']);
    const reasoning = [assistant.reasoning, ...(assistant.thinkingSteps ?? []).map(step => step.detail)].join('\n');
    expect(reasoning).toContain('先准备页面结构。'); expect(reasoning).toContain('页面草稿已准备。');
    expect(harness.execute).not.toHaveBeenCalled();
  });

  const designBrief = '我想根据这几张参考图确定产品设计方向，最后输出的结果也是做成ppt来展示给我。';
  const referencePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kfxkAAAAASUVORK5CYII=';
  const desktopRuntime = () => useChatRuntime({ productProfile: 'chat', model: 'default', approvalMode: 'auto',
    executeTool: harness.execute, resolveAttachmentUrl: async () => referencePng });

  it.each([
    '帮我设计三页 PPT，用于产品评审。',
    '把这组图排个版。',
    '把产品图和参数放在一页给客户看。',
  ])('preserves the design brief without imposing the old layout checklist: %s', async brief => {
    const runtime = desktopRuntime();
    harness.replies.push(textReply('有指定的品牌模板吗？'));
    await runtime.sendMessage(brief);
    const system = harness.requests[0].messages.filter((row: any) => row.role === 'system')
      .map((row: any) => row.content).join('\n');
    expect(harness.requests[0].messages).toContainEqual({ role: 'user', content: brief });
    expect(system).not.toMatch(/直接在成品中落实对齐|组间留白大于组内间距|后期加字时只留干净空间/);
  });

  it('keeps an implicit audience and viewing distance in scope when the model chooses the deliverable', async () => {
    const runtime = desktopRuntime();
    const brief = '明天在礼堂给采购看三种外壳，大屏上每次看一种。';
    const proposal = '可以做成可逐页翻看的文件，每页保留同一个视角，方便比较。';
    const followUp = '就这么做。最后一排也得看得清。';
    harness.replies.push(textReply(proposal), fileReply(), deckFinal());
    await runtime.sendMessage(brief);
    await runtime.sendMessage(followUp);

    const decision = harness.requests[1];
    expect(decision.messages).toEqual(expect.arrayContaining([
      { role: 'user', content: brief },
      expect.objectContaining({ role: 'assistant', content: proposal }),
      { role: 'user', content: followUp },
    ]));
    expect(JSON.stringify(decision.messages)).not.toContain('根据成品给谁看、在哪里看');
    expect(decision.toolChoice).toBeUndefined();
    expect(executed()).toEqual([]); expect(nativeActions('present')).toHaveLength(1);
    expect(fileCards().map(card => card.format)).toEqual(['pptx']);
  });

  it.each([
    ['工作流颜色太多了，只点评界面，先不用改。', '工作流状态用图标或文字'],
    ['看看这张中文海报的排版哪里太挤了，只给建议。', '检查行首标点'],
  ])('leaves design review to the selected model without requiring file delivery: %s', async (brief, guidance) => {
    const runtime = desktopRuntime();
    harness.replies.push(textReply('可以调整层级和间距。'));
    await runtime.sendMessage(brief);
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0].messages).toContainEqual({ role: 'user', content: brief });
    expect(harness.requests[0].messages).not.toContainEqual({ role: 'system', content: expect.stringContaining(guidance) });
    expect(executed()).toEqual([]);
    expect(lastAssistant().status).toBe('completed');
    expect(JSON.stringify(harness.requests[0].messages)).not.toContain('先做逐页分镜');
  });

  it('resumes the original design brief after a text-only final and delivers the file in the same reply', async () => {
    const runtime = desktopRuntime();
    harness.replies.push(textReply('我已整理好设计方向。'), {
      content: '', toolCalls: [{ id: 'find-writer', name: 'search_tools', arguments: '{"query":"present"}' }],
    }, fileReply(), deckFinal());
    const references = [1, 2, 3].map(index => ({ id: 'ref-' + index, path: 'ref-' + index + '.png', type: 'image', mimeType: 'image/png' }));
    await runtime.sendMessage(designBrief, references);
    expect(harness.requests).toHaveLength(4);
    for (const request of harness.requests.slice(0, 2)) {
      const system = request.messages.filter((row: any) => row.role === 'system').map((row: any) => row.content).join('\n');
      expect(system).not.toContain('自主确定整套视觉方向');
      expect(system).toContain('可编辑的 PPTX 文件和实际页面渲染');
      expect(system).toContain('用 present 提交已核验文件');
      expect(request.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'document_render' }) }));
      expect(system).not.toMatch(/内部自动路由的演示文稿设计 skill|内容节拍建议|designPreset=material-atlas/);
    }
    expect(harness.requests[1].messages.findLast((row: any) => row.role === 'user').content.filter((part: any) => part.type === 'image_url')).toHaveLength(3);
    expect(harness.requests[1].messages.filter((row: any) => row.role === 'user'))
      .toEqual(harness.requests[0].messages.filter((row: any) => row.role === 'user'));
    expect(lastAssistant().toolCalls.map(call => call.toolName)).toEqual(['search_tools', 'write', 'run_command', 'present']);
    expect(lastAssistant().status).toBe('completed');
    expect(fileCards().map(card => card.name)).toEqual(['fixture.pptx']);
    expect(executed()).toEqual([]); expect(nativeActions('present')).toHaveLength(1);
  });

  it('can put a collected reference image on a slide in the same turn', async () => {
    const runtime = desktopRuntime();
    harness.execute.mockResolvedValueOnce({ saved: 1, images: [{ id: 'saved-photo', path: 'C:/fixture/photo.jpg',
      name: 'Lamp', pageUrl: 'https://example.org/lamp', sourceUrl: 'https://example.org/lamp.jpg' }] }).mockResolvedValueOnce(fixtureFile);
    const write = fileReply();
    const args = JSON.parse(write.toolCalls[0].arguments);
    args.content = args.content.replace('p.save', 'p.slides.add_slide(p.slide_layouts[6]).shapes.add_picture("C:/workspace/imports/photo.jpg", 0, 0)\np.save');
    write.toolCalls[0].arguments = JSON.stringify(args);
    harness.replies.push({ content: '', toolCalls: [{ id: 'collect', name: 'collect_web_images', arguments: '{"query":"台灯","count":1}' }] },
      { content: '', toolCalls: [{ id: 'import', name: 'import_attachment', arguments: '{"attachmentId":"saved-photo"}' }] },
      write, deckFinal());
    await runtime.sendMessage('做一份产品调研 PPT');
    expect(toolNames(0)).toEqual(expect.arrayContaining(['collect_web_images', 'import_attachment']));
    const tools = harness.requests[0].tools.map((t: any) => t.function.description).join('\n');
    expect(tools).toContain('实图');
    expect(tools).toContain('注明出处');
    expect(toolOutput(2, 'import')).toMatchObject({ imported: true, path: 'C:/workspace/imports/photo.jpg' });
    expect(nativeActions('write')[0][1].request.args.content).toContain('add_picture("C:/workspace/imports/photo.jpg"');
    expect(executed()).toEqual(['collect_web_images']); expect(nativeActions('present')).toHaveLength(1);
    expect(lastAssistant().attachments[0].id).toBe('saved-photo');
    expect(fileCards()[0].format).toBe('pptx');
  });

  it('keeps both network tools available without turning quoted phrases into a network switch', async () => {
    const runtime = desktopRuntime();
    harness.replies.push(fileReply(), deckFinal());
    await runtime.sendMessage('取消禁止联网，做一份产品调研 PPT');
    expect(toolNames(0)).toEqual(expect.arrayContaining(['web_search', 'collect_web_images']));
    expect(executed()).toEqual([]);
  });

  it.each(['当前会话中没有 create_file。', '已整理好资料，以下是产品调研要点。'])('uses existing research after a text-only ending: %s', async answer => {
    const runtime = desktopRuntime();
    harness.execute.mockImplementation(async name => name === 'web_search'
      ? { results: [{ title: 'Fixture product', url: 'https://example.org/product', content: 'Verified fixture source' }] }
      : fixtureFile);
    const search = { id: 'research', name: 'web_search', arguments: JSON.stringify({ query: 'fixture product' }) };
    harness.replies.push({ content: '', toolCalls: [search] }, textReply(answer),
      fileReply(), deckFinal());
    await runtime.sendMessage('搜索资料后做一份产品调研 PPT');
    expect(executed()).toEqual(['web_search']); expect(nativeActions('present')).toHaveLength(1);
    expect(harness.requests[2].messages.some((row: any) => row.role === 'user' && String(row.content).includes('https://example.org/product'))).toBe(true);
    expect(fileCards()).toHaveLength(1);
  });

  it('stops after a single recovery when the model still gives only prose', async () => {
    const runtime = desktopRuntime();
    harness.replies.push(textReply('这是设计方向。'), deckFinal());
    await runtime.sendMessage(designBrief);
    expect(harness.requests).toHaveLength(2);
    expect(lastAssistant().status).toBe('error');
    expect(lastAssistant().content).toContain('pptx');
    expect(fileCards()).toEqual([]);
  });

  it('passes create_file for the exact screenshot wording 出ppt and produces a successful file receipt', async () => {
    const runtime = setupRuntime();
    harness.replies.push(fileReply(), deckFinal());
    expect(await runtime.sendMessage('出ppt')).toBe(true);
    expect(harness.requests).toHaveLength(2);
    expect(harness.requests[0].tools.some((tool: any) => tool.function.name === 'present')).toBe(true);
    expect(harness.requests[0].toolChoice).toBeUndefined();
    expect(JSON.stringify(toolOutput(1, 'synthetic-create'))).toContain('fixture.pptx');
    expect(nativeActions('present')[0][1].request.args).toEqual({ files: [{ path: 'fixture.pptx' }] }); expect(harness.execute).not.toHaveBeenCalled();
    expect(lastAssistant().status).toBe('completed');
    expect(lastAssistant().toolCalls[0].status).toBe('completed');
    expect(lastAssistant().toolCalls[0].resultJson).toContain('fixture.pptx');
  });

  it('finishes a named research brief even if the first response only asks for an optional audience', async () => {
    const runtime = useChatRuntime({ model: 'default', approvalMode: 'auto', productProfile: 'chat', executeTool: harness.execute });
    harness.replies.push(textReply('这份材料适合哪类读者？'), fileReply(), deckFinal());
    await runtime.sendMessage('空气净化器调研ppt');
    expect(executed()).toEqual([]); expect(nativeActions('present')).toHaveLength(1);
    expect(fileCards()).toHaveLength(1);
  });

  it.each(['模拟器', '实车', '医疗设备'])('retains %s only in this conversation across clarification and 开始做吧', async answer => {
    const runtime = setupRuntime();
    harness.replies.push(textReply('请确认具体研究对象？'), textReply('范围明确，可以开始制作。'), fileReply(), deckFinal());
    await runtime.sendMessage('做一份产品工业设计调研PPT，不用AI生图');
    expect(harness.execute).not.toHaveBeenCalled();
    expect(harness.requests[0].toolChoice).toBeUndefined();
    await runtime.sendMessage(answer);
    expect(executed()).toEqual([]);
    await runtime.sendMessage('开始做吧');
    const request = harness.requests[2];
    expect(request.tools.some((tool: any) => tool.function.name === 'present')).toBe(true);
    expect(executed()).toEqual([]); expect(nativeActions('present')).toHaveLength(1);
    expect(request.messages).toContainEqual({ role: 'user', content: answer });
    expect(lastAssistant().status).toBe('completed');
    expect(lastAssistant().toolCalls[0].toolName).toBe('write');
  });

  it('allows an explicit follow-up to recover a refused file without replaying other tools', async () => {
    const runtime = setupRuntime();
    harness.replies.push(textReply('当前会话没有提供文件创建工具，我无法生成真实的PPTX。'), textReply('本次仍未产生文件。'));
    await runtime.sendMessage('出ppt');
    expect(harness.requests).toHaveLength(2); expect(fileCards()).toEqual([]);
    harness.replies.push(fileReply(), deckFinal());
    await runtime.sendMessage('请再试一次，生成 PPT 文件。');
    expect(harness.requests).toHaveLength(4);
    const retry = harness.requests[2];
    expect(toolNames(2)).toContain('present');
    expect(retry.toolChoice).toBeUndefined();
    expect(nativeActions('present')).toHaveLength(1);
    expect(lastAssistant().content).not.toContain('没有提供文件创建工具');
    expect(lastAssistant().status).toBe('completed');
  });

  it('carries the search receipt across a refused file and an explicit retry without replaying search', async () => {
    const runtime = setupRuntime();
    harness.execute.mockImplementation(async (name: string) => name === 'web_search'
      ? { query: 'synthetic product specifications', results: [{ title: 'Synthetic official specifications', url: 'https://manufacturer.example/spec', content: 'Fixture only: official source evidence.', snippet: 'Synthetic excerpt.' }] }
      : fixtureFile);
    harness.replies.push({ content: '', toolCalls: [{ id: 'synthetic-search', name: 'web_search', arguments: '{"query":"synthetic product specifications"}' }] },
      textReply('当前会话没有提供文件创建工具，以下仅为文字稿。'), textReply('本次仍未产生文件。'));
    await runtime.sendMessage('联网做一份方向盘工业设计调研PPT，不要AI生图');
    expect(harness.requests).toHaveLength(3);
    expect(JSON.stringify(toolOutput(1, 'synthetic-search'))).toContain('https://manufacturer.example/spec');
    expect(fileCards()).toEqual([]);
    harness.replies.push(fileReply(), deckFinal());
    await runtime.sendMessage('请用刚才查到的资料再生成一次 PPT。');
    expect(harness.requests).toHaveLength(5);
    expect(toolNames(3)).toContain('present');
    expect(JSON.stringify(harness.requests[3].messages)).toContain('https://manufacturer.example/spec');
    expect(harness.execute.mock.calls.map(([name]) => name)).toEqual(['web_search']); expect(nativeActions('present')).toHaveLength(1);
    expect(fileCards().map(card => card.name)).toEqual(['fixture.pptx']);
    expect(lastAssistant().status).toBe('completed');
  });

  it('does not transfer a confirmed subject to a new conversation', async () => {
    const runtime = setupRuntime();
    harness.replies.push(textReply('请确认具体研究对象？'), textReply('范围已明确。'));
    await runtime.sendMessage('做一份产品设计调研PPT');
    await runtime.sendMessage('实车');
    await runtime.newConversation();
    harness.replies.push(textReply('请说明本次研究对象？'));
    await runtime.sendMessage('做一份产品设计调研PPT');
    expect(JSON.stringify(harness.requests[2].messages)).not.toContain('实车');
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('keeps a short style revision attached to the real deck, without topic-to-style routing', async () => {
    const runtime = setupRuntime(); harness.replies.push(fileReply(), deckFinal(), fileReply(), deckFinal());
    await runtime.sendMessage('做一份产品设计调研PPT');
    await runtime.sendMessage('换一种风格');
    expect(harness.requests).toHaveLength(4);
    expect(toolNames(2)).toContain('present');
    expect(JSON.stringify(harness.requests[2].messages)).toContain('fixture.pptx');
    expect(executed()).toEqual([]); expect(nativeActions('present')).toHaveLength(2);
    expect(lastAssistant().toolCalls.some(call => call.toolName === 'present' && call.status === 'completed')).toBe(true);
  });

  it('does not report a downloadable PPT when the final model text claims delivery without a file', async () => {
    const runtime = setupRuntime();
    const claim = 'PPT 已经生成，可以下载。';
    harness.replies.push(textReply(claim), textReply(claim));
    await runtime.sendMessage('出ppt');
    expect(harness.requests).toHaveLength(2); expect(fileCards()).toEqual([]);
    expect(harness.execute).not.toHaveBeenCalled();
    expect(lastAssistant().status).toBe('error');
    expect(lastAssistant().content).not.toContain(claim);
  });
});

describe('Rhino geometry success followed by failed view cleanup (synthetic IPC)',()=>{
 it.each([true,false])('preserves evidence instead of claiming a geometry failure; verified=%s',async verified=>{
  const tools=['rhino_native_run_python','rhino_native_zoom_to_layer','rhino_native_save_doc'].map(name=>({name,description:'synthetic fixture',inputSchema:{type:'object',properties:{}},readOnly:false,destructive:true,workflowPhase:'write'}));
  const runtime=useChatRuntime({model:'default',approvalMode:'auto',executeTool:harness.execute,additionalTools:(conversationId)=>{registerRhinoNativeTools(conversationId,tools);return tools.map(tool=>({type:'function' as const,function:{name:tool.name,description:tool.description,parameters:tool.inputSchema}}));}});
  harness.execute.mockImplementation(async(name:string)=>{
   if(name==='rhino_native_run_python'){
    const before: DocumentGeometrySnapshot = {version:1,documentId:7,units:'Millimeters',tolerance:.01,objectCount:0,objects:[],documentChanged:false,readOnly:true};
    const objects = Array.from({length:12},(_,i)=>({id:'fixture-'+i,type:'Brep',valid:true,isValid:true,isSolid:true,solidOrientation:'Outward'}));
    return {source:'rhino',documentId:7,content:'synthetic modeling receipt',...(verified?{geometryVerification:compareDocumentGeometrySnapshots(before,{...before,objectCount:objects.length,objects})}:{})};
   }
   if(name==='rhino_native_zoom_to_layer')throw new Error('No matching native MCP document');
   throw new Error('Must not dispatch tools after failed view call');
  });
  harness.replies.push({content:'',toolCalls:[{id:'fixture-build',name:'rhino_native_run_python',arguments:JSON.stringify({script:'print(1)'})},{id:'fixture-zoom',name:'rhino_native_zoom_to_layer',arguments:JSON.stringify({layer:'Synthetic'})},{id:'fixture-save',name:'rhino_native_save_doc',arguments:'{}'}]},
    textReply('缩放到目标图层未完成。'));
  await runtime.sendMessage('帮我建一个桌面摄像头',[],undefined,undefined,undefined,'rhino');
  const assistant=lastAssistant();
  expect(executed()).toEqual(['rhino_native_run_python','rhino_native_zoom_to_layer']);
  expect(assistant.toolCalls.map(c => [c.toolName, c.status])).toEqual([
    ['rhino_native_run_python','completed'], ['rhino_native_zoom_to_layer','error'], ['rhino_native_save_doc','error'],
  ]);
  expect(assistant.toolCalls[1].resultJson).toContain('No matching native MCP document');
  expect(JSON.parse(assistant.toolCalls[2].resultJson!)).toMatchObject({kind:'dsh_rhino_guard',dispatched:false});
  expect(assistant.status).toBe('error');
  if(verified){expect(JSON.parse(assistant.toolCalls[0].resultJson!)).toMatchObject({geometryVerification:{status:'passed',addedCount:12}});expect(assistant.content).toContain('模型几何已写入，并通过结构检查');expect(assistant.content).toContain('缩放到目标图层');}
  else{expect(assistant.status).toBe('error');expect(assistant.content).not.toContain('模型几何已写入，并通过结构检查');}
 });
});


describe('editable Figma alternative through the real runtime', () => {
  it('can deliver an editable alternative after the user follows up on a capability refusal', async () => {
    const runtime = setupRuntime();
    harness.replies.push(textReply("I cannot create Figma files and do not have create_ui_prototype."));
    await runtime.sendMessage('帮我制作一套 Figma 交互原型，导出可编辑设计文件');
    expect(harness.requests).toHaveLength(1); expect(fileCards()).toEqual([]);
    harness.replies.push(
      { content: '', toolCalls: [{ id: 'prototype-fixture', name: 'create_ui_prototype', arguments: JSON.stringify({ prototype: makePrototypeFixture() }) }] },
      textReply('已生成可导入 Figma 的 Sketch 文件。'));
    harness.execute.mockResolvedValue({ files: [{ id: 'prototype-file', format: 'sketch', name: 'fixture.sketch', path: 'C:/synthetic/fixture.sketch' }] });
    await runtime.sendMessage('可以，用可编辑的 Sketch 交付。');
    expect(toolNames(1)).toContain('create_ui_prototype');
    expect(harness.requests[1].toolChoice).toBeUndefined();
    expect(JSON.stringify(toolOutput(2, 'prototype-fixture'))).toContain('fixture.sketch');
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(lastAssistant().toolCalls.some(call => call.toolName === 'create_ui_prototype' && call.status === 'completed')).toBe(true);
    expect(lastAssistant().content).not.toContain('I cannot create Figma files');
  });
  it('does not certify a claimed editable design file without a prototype receipt', async () => {
    const runtime = setupRuntime();
    const claim = '可编辑设计文件已经生成，请下载。';
    harness.replies.push(textReply(claim));
    await runtime.sendMessage('帮我生成一个 .fig 文件');
    expect(harness.requests).toHaveLength(1); expect(fileCards()).toEqual([]);
    expect(harness.execute).not.toHaveBeenCalled();
    expect(lastAssistant().status).toBe('error');
    expect(lastAssistant().content).not.toContain(claim);
  });
  it('does not force delivery when the user is only asking about the format', async () => {
    const runtime = setupRuntime(); harness.replies.push(textReply('支持 Sketch 导出。'));
    await runtime.sendMessage('如何导出 Figma 文件？');
    expect(harness.requests).toHaveLength(1); expect(harness.execute).not.toHaveBeenCalled();
  });
});

describe('agent semantics and image delivery through the real runtime', () => {
  const agentArgs = { name: '品牌助手', description: '分析品牌设计需求', triggers: ['品牌设计'], instructions: '先分析需求，再给出建议。' };
  const agentReply = () => ({ content: '', toolCalls: [{ id: 'semantic-agent', name: 'create_agent', arguments: JSON.stringify(agentArgs) }] });
  const imageReply = () => ({ content: '', toolCalls: [{ id: 'semantic-cover', name: 'generate_image', arguments: JSON.stringify({ prompt: 'An editorial brand cover, no unnecessary words', count: 1 }) }] });
  const imageReceipt = { media: [{ id: 'fixture-cover', type: 'image', url: 'https://fixture.invalid/cover.png' }] };
  it.each([
    '我做了个玄学事务所的智能体，帮我做一个封面',
    '我做了个旅行规划智能体，帮我做个头像',
    'Make a cover for my research agent',
  ])('lets the model choose a real image tool without creating an agent or requiring 出图: %s', async text => {
    const runtime = setupRuntime();harness.execute.mockResolvedValue(imageReceipt);harness.replies.push(imageReply(), coverFinal());
    await runtime.sendMessage(text);
    const request = harness.requests[0];const names=request.tools.map((tool: any)=>tool.function.name);
    expect(request.toolChoice).toBeUndefined();expect(names).toContain('generate_image');
    expect(harness.execute).toHaveBeenCalledOnce();expect(harness.execute.mock.calls[0][0]).toBe('generate_image');
    expect(lastAssistant().status).toBe('completed');expect(lastAssistant().toolCalls.map(call=>call.toolName)).toEqual(['generate_image']);
  });
  it('blocks a hallucinated new-agent write and continues with the cover tool instead', async () => {
    const runtime=setupRuntime();harness.execute.mockResolvedValue(imageReceipt);harness.replies.push(agentReply(),imageReply(),coverFinal());
    await runtime.sendMessage('我做了个玄学事务所的智能体，帮我做一个封面');
    expect(harness.execute.mock.calls.map(([name])=>name)).toEqual(['generate_image']);
    expect(lastAssistant().toolCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({toolName:'create_agent',status:'error',resultJson:expect.stringContaining('没有要求新建智能体')}),
      expect.objectContaining({toolName:'generate_image',status:'completed'}),
    ]));
    expect(harness.requests[1].tools.some((tool: any)=>tool.function.name==='generate_image')).toBe(true);
    expect(harness.requests[1].toolChoice).toBeUndefined();expect(lastAssistant().status).toBe('completed');
  });
  it('does not withdraw image capabilities after a genuine agent-creation step in a compound task', async () => {
    const runtime=setupRuntime();harness.execute.mockImplementation(async name=>name==='create_agent'?{created:true,id:'fixture-agent',name:'品牌助手',activated:false}:imageReceipt);
    harness.replies.push(agentReply(),imageReply(),coverFinal());
    await runtime.sendMessage('帮我创建一个品牌设计智能体，然后帮它做一张封面');
    expect(harness.requests[0].toolChoice).toBeUndefined();
    const next=harness.requests[1];const names=next.tools.map((tool: any)=>tool.function.name);
    expect(names).toContain('generate_image');
    expect(toolOutput(1, 'semantic-agent')).toMatchObject({ created: true });
    expect(harness.execute.mock.calls.map(([name])=>name)).toEqual(['create_agent','generate_image']);expect(lastAssistant().status).toBe('completed');
  });
  it('keeps normal create_agent saving without forcing it or inventing an unrequested image task', async () => {
    const runtime=setupRuntime();harness.execute.mockResolvedValue({created:true,id:'fixture-agent',name:'品牌助手',activated:false});
    harness.replies.push(agentReply(),textReply('智能体已保存，未启用。'));
    await runtime.sendMessage('帮我创建一个品牌设计智能体');
    expect(harness.requests[0].toolChoice).toBeUndefined();expect(harness.execute.mock.calls.map(([name])=>name)).toEqual(['create_agent']);expect(lastAssistant().status).toBe('completed');
  });
  it('a completed create_agent in old conversation history cannot hide image tools in a later turn', async () => {
    const runtime=setupRuntime();harness.execute.mockImplementation(async name=>name==='create_agent'?{created:true,id:'fixture-agent',name:'品牌助手',activated:false}:imageReceipt);
    harness.replies.push(agentReply(),textReply('已保存。'));await runtime.sendMessage('帮我创建一个品牌设计智能体');
    harness.replies.push(imageReply(),coverFinal());await runtime.sendMessage('生成一张封面');
    const next=harness.requests[2];expect(next.toolChoice).toBeUndefined();expect(next.tools.some((tool: any)=>tool.function.name==='generate_image')).toBe(true);
    expect(harness.execute.mock.calls.map(([name])=>name)).toEqual(['create_agent','generate_image']);expect(lastAssistant().status).toBe('completed');
  });
});

describe('general Chat SVG creation through the real runtime',()=>{
 const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M10 80L20 10L50 35L80 10L90 80Z" fill="#e5bd96"/></svg>';
 const reply=()=>({content:'',toolCalls:[{id:'svg-vector',name:'create_svg',arguments:JSON.stringify({fileName:'vector-cat.svg',content:svg})}]});
 it('offers and executes true vector artwork without a prototype or a paid image request',async()=>{
   const runtime=setupRuntime();harness.execute.mockResolvedValue({files:[{id:'svg-file',name:'vector-cat.svg',format:'svg',path:'C:/fixture/vector-cat.svg',mimeType:'image/svg+xml'}],svgSource:svg});harness.replies.push(reply(),textReply('可编辑矢量图已生成。'));
   await runtime.sendMessage('帮我画一只可编辑的矢量小猫');
   expect(harness.requests[0].toolChoice).toBeUndefined();expect(harness.requests[0].tools.some((t:any)=>t.function.name==='create_svg')).toBe(true);
   expect(harness.execute.mock.calls.map(([name])=>name)).toEqual(['create_svg']);expect(lastAssistant().status).toBe('completed');
   expect(lastAssistant().toolCalls[0]).toMatchObject({toolName:'create_svg',status:'completed'});
 });
 it('allows semantic discussion without automatically creating SVG or images',async()=>{
   const runtime=setupRuntime();harness.replies.push(textReply('SVG 是矢量图格式，这里先只解释。'));await runtime.sendMessage('矢量图是什么？先别制作。');expect(harness.execute).not.toHaveBeenCalled();expect(lastAssistant().status).toBe('completed');
 });
});

describe('illustrated documents through real chat orchestration (offline provider and native receipts)', () => {
  const copy = '# 工位维护\n\nREQ-19：更换后进行联锁验证。\n\n## 拆装顺序\n\n先断电再拆盖。';
  const write = (id:string,args:Record<string,unknown>)=>({content:'',toolCalls:[
    {id:`${id}-source`,name:'write',arguments:JSON.stringify({file_path:`${id}.py`,content:args.content})},
    {id:`${id}-build`,name:'run_command',arguments:JSON.stringify({command:`python ${id}.py`,description:'Build requested Word document'})},
    {id,name:'present',arguments:JSON.stringify({files:[{path:args.fileName}]})},
  ]});
  const imageReply={content:'',toolCalls:[{id:'photo',name:'generate_image',arguments:JSON.stringify({prompt:'工位维护拆盖动作的概念示意'})}]};
  const photo={media:[{id:'fig-a',type:'image',name:'拆装示意',path:'C:/fixture/img.png'}]};
  it('turns a request to illustrate the preceding Word into a new document with original requirements, not a gallery',async()=>{
    const runtime=setupRuntime();
    harness.execute.mockResolvedValueOnce(photo);
    harness.replies.push(write('draft',{fileName:'v1.docx',content:copy}),textReply('原文已保存。'),imageReply,
      write('publish',{fileName:'v2.docx',content:copy+'\n# Embed trusted image C:/fixture/img.png'}),textReply('带插图的新版文件已保存。'));
    await runtime.sendMessage('制作一份工位维护需求文档'); await runtime.sendMessage('我想要图文并茂');
    expect(harness.execute.mock.calls.map(c=>c[0])).toEqual(['generate_image']);
    expect(nativeActions('write')[1][1].request.args.content).toContain(copy);
    expect(nativeActions('write')[1][1].request.args.content).toContain('C:/fixture/img.png');
    expect(JSON.stringify(toolOutput(3, 'photo'))).toContain('fig-a');
    expect(lastAssistant().status).toBe('completed'); expect(lastAssistant().toolCalls[3].resultJson).toContain('v2.docx');
  });
  it('keeps media but does not declare the requested document delivered after a prose-only file stage',async()=>{
    const runtime=setupRuntime();harness.execute.mockResolvedValueOnce(photo);harness.replies.push(imageReply,textReply('所有文档均已完成。'));
    await runtime.sendMessage('请制作图文并茂的维修报告，需要概念示意图。');
    expect(harness.requests).toHaveLength(2);expect(lastAssistant().status).toBe('error');expect(lastAssistant().content).not.toContain('均已完成');
    expect(lastAssistant().toolCalls[0].status).toBe('completed');expect(fileCards()).toEqual([]);
  });
});
