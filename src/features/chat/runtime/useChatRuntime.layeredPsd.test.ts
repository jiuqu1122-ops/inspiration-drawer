import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { createSafetyChannel } from './testSupport/dshSafetyChannel';
import { syntheticVerificationFixture } from './testSupport/syntheticVerificationFixture';
import { readPsd } from 'ag-psd';
import { getGeneratedFilesFromToolCall, type ChatMessage } from '../model/chatTypes';
import { createInspirationChatToolExecutor } from '../tools/inspirationChatToolExecutor';
import { proposeLayeredPsd } from '../tools/chatLayeredPsd';
import { useChatRuntime } from './useChatRuntime';

const h = vi.hoisted(() => ({ invoke: vi.fn(), model: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('react', () => ({
  useEffect: () => {}, useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    let state = typeof initial === 'function' ? initial() : initial;
    return [state, (next: unknown) => { state = typeof next === 'function' ? next(state) : next; }];
  },
  useCallback: (callback: unknown) => callback, useMemo: (factory: () => unknown) => factory(),
}));
vi.mock('../../designMemory/context', async original => ({
  ...await original<typeof import('../../designMemory/context')>(), recallDesignMemoryForTurn: async () => null,
  validateDesignMemoryMessages: async () => {}, designMemoryKindsInMessages: () => [], getDesignMemoryTurnReport: () => null,
}));
vi.mock('../../designMemory/sources', () => ({
  rememberExplicitChatDesign: async () => {}, designMemoryProjectId: (id: string) => id,
  beginChatDesignSummaryMemory: async () => null, completeChatDesignSummaryMemory: async () => {},
}));

const messages = new Map<string, ChatMessage>();
const attachment = { id: 'studio', type: 'image', path: 'C:/photos/录音室.png' };
const read = vi.fn(async () => 'data:image/png;base64,test');
const generateMedia = vi.fn();
const prompt = '将桌面音箱独立成层，保留其余背景。';
const proposal = { id: 'psd-call', name: 'create_layered_psd', arguments: JSON.stringify({
  prompt, fileName: '录音室.psd', approved: true, expectedCredits: '0',
}) };
const assistant = () => [...messages.values()].filter(m => m.role === 'assistant').pop()!;
const commands = () => h.invoke.mock.calls.map(([name]) => name);
const savedPsd = { id: 'file-1', name: '录音室.psd', path: 'fixture/录音室.psd', format: 'psd' };
const base = { width: 4, height: 3, alpha: false, transparent: false, asset: 0 };
const output = { operation: 'split', width: 4, height: 3, base, assets: ['https://fixture/base', 'https://fixture/speaker'],
  layers: [{ ...base, width: 1, height: 2, x: 2, y: 1, asset: 1, id: 'speaker', name: '音箱', order: 1, opacity: 1 }] };
const setup = () => useChatRuntime({
  model: 'fixture', approvalMode: 'auto', resolveAttachmentUrl: read,
  executeTool: createInspirationChatToolExecutor({ psdImages: { read, cacheImage: vi.fn() },
    createFile: vi.fn(), executeExistingTool: vi.fn(), listWorkflowDescriptors: () => [], searchWeb: vi.fn(), generateMedia }),
});

beforeEach(() => {
  vi.clearAllMocks(); h.model.mockReset();
  messages.clear();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { crypto: globalThis.crypto, setTimeout: () => 1, clearTimeout: vi.fn() }));
  mockIPC(h.invoke);
  vi.stubGlobal('Image', class { naturalWidth = 128; naturalHeight = 128; onload?: () => void; set src(_: string) { this.onload?.(); } });
  const context = { drawImage: vi.fn(), scale: vi.fn(), getImageData: (_x: number, _y: number, width: number, height: number) =>
    ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) }) };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  h.model.mockImplementation((_request, round) => round === 1
    ? { content: '', toolCalls: [proposal] } : { content: '模型后续回复', toolCalls: [] });
  h.invoke.mockImplementation(createSafetyChannel({ forward: h.model, fallback: async (name, args) => {
    const verification = syntheticVerificationFixture(name, args); if (verification) return verification;
    if (name === 'desktop_harness_permission') return 'workspace';
    if (name === 'chat_upsert_message') { messages.set(args.message.id, structuredClone(args.message)); return args.message; }
    if (name === 'chat_list_messages') return { messages: [...messages.values()].filter(m => m.conversationId === args.options.conversationId), hasMore: false };
    if (name === 'chat_upsert_conversation') return args.conversation;
    if (name === 'chat_upsert_attachment') return args.attachment;
    if (name === 'chat_upsert_tool_call') return args.call;
    if (name === 'github_skills_request') return [];
    if (name === 'cloud_canvas_layer_catalog') return { split: [{ creditsPerRequest: '340', creditsPerOutputImage: '20', maxOutputImages: 17 }] };
    if (name === 'submit_cloud_canvas_layer' || name === 'get_cloud_canvas_layer') return { status: 'success', result: output, chargedCredits: '40' };
    if (name === 'chat_save_layered_psd') return { files: [savedPsd] };
    return null;
  } }));
});
const count = (command: string) => commands().filter(c => c === command).length;
afterEach(() => {
  try {
    expect(count('desktop_harness_chat')).toBe(0);
    expect(count('agent_openai_chat')).toBe(0);
    expect(generateMedia).not.toHaveBeenCalled();
    const paidIds = h.model.mock.calls.map(([request]) => request.requestId);
    const ackIds = h.invoke.mock.calls.filter(([cmd]) => cmd === 'agent_ack_wallet_task').map(([, args]) => args.requestId);
    expect(new Set(paidIds).size).toBe(paidIds.length);
    expect(ackIds).toEqual([...new Set(ackIds)]);
    expect(ackIds.every(id => paidIds.includes(id))).toBe(true);
    const replies = h.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_dsh_tool_result')
      .map(([, args]) => JSON.stringify([args.conversationId, args.requestId, args.round, args.callId]));
    expect(new Set(replies).size).toBe(replies.length);
  } finally { clearMocks(); vi.unstubAllGlobals(); }
});

describe('Chat 分层 PSD', () => {
  it('按用户请求直接拆分并保留报价约束和实际扣费，不弹出费用确认', async () => {
    const chat = setup();
    await chat.sendMessage('把这张图做成 PSD，音箱单独一层', [attachment]);
    expect(h.model.mock.calls[0][0].tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: proposal.name }) }));
    expect(chat.pendingToolApproval).toBeNull();
    expect(h.invoke.mock.calls.filter(([name]) => name === 'chat_upsert_tool_call').some(([, args]) => args.call.status === 'awaiting-approval')).toBe(false);
    expect(generateMedia).not.toHaveBeenCalled();
    expect(count('chat_save_layered_psd')).toBe(1);
    expect(count('agent_ack_wallet_task')).toBe(h.model.mock.calls.length);
    expect(commands().filter(key => key === 'submit_cloud_canvas_layer')).toHaveLength(1);
    expect(h.invoke).toHaveBeenCalledWith('submit_cloud_canvas_layer', { request: expect.objectContaining({
      prompt, clientRequestId: expect.stringMatching(/^canvas-layer-/), expectedCredits: '340', expectedCreditsPerOutputImage: '20',
    }) });
    const save = h.invoke.mock.calls.find(([key]) => key === 'chat_save_layered_psd');
    expect(save, assistant().toolCalls[0].resultJson || '').toBeDefined();
    const psd = readPsd(save![1], { skipCompositeImageData: true, skipLayerImageData: true });
    expect(psd.children?.map(layer => layer.name)).toEqual(['底图', '音箱']);
    expect(psd.children?.[1]).toMatchObject({ left: 2, top: 1, right: 3, bottom: 3 });
    expect(getGeneratedFilesFromToolCall(assistant().toolCalls[0])[0]).toMatchObject(savedPsd);
    const rounds = h.model.mock.calls.length;
    expect(await chat.retryLast(assistant().id)).toBe(false);
    expect(h.model).toHaveBeenCalledTimes(rounds);
    expect(count('submit_cloud_canvas_layer')).toBe(1);
  });

  it('同批重复的PSD操作仍只提交一次，不因新的工具ID重复扣费', async () => {
    h.model.mockResolvedValueOnce({ content: '', toolCalls: [proposal, { ...proposal, id: 'second-proposal' }] });
    await setup().sendMessage('导出分层 PSD', [attachment]);
    expect(assistant().toolCalls.map(call => call.status)).toEqual(['completed', 'error']);
    expect(count('submit_cloud_canvas_layer')).toBe(1);
    expect(count('chat_save_layered_psd')).toBe(1);
  });

  it('PSD和无副作用的查询可在同一批按顺序完成，不需要单独提出费用方案', async () => {
    h.model.mockResolvedValueOnce({ content: '', toolCalls: [proposal, { id: 'workflows', name: 'list_workflows', arguments: '{}' }] });
    const chat = setup(); await chat.sendMessage('导出分层 PSD，再列出工作流', [attachment]);
    expect(chat.pendingToolApproval).toBeNull();
    expect(assistant().toolCalls.map(call => call.status)).toEqual(['completed', 'completed']);
    expect(count('submit_cloud_canvas_layer')).toBe(1);
    expect(count('chat_save_layered_psd')).toBe(1);
  });

  it('在报价尚未返回时停止，不再提交拆分或启动新模型回合', async () => {
    let finishQuote!: () => void;
    const quote = new Promise<void>(resolve => { finishQuote = resolve; });
    const normal = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (name, ...args) => {
      if (name === 'cloud_canvas_layer_catalog') await quote;
      return normal(name, ...args);
    });
    const chat = setup();
    const original = await chat.newConversation();
    const sending = chat.sendMessage('导出分层 PSD', [attachment]);
    await vi.waitFor(() => expect(count('cloud_canvas_layer_catalog')).toBe(1), { interval: 5 });
    try {
      await chat.stop(original.id); finishQuote();
      expect.soft(count('submit_cloud_canvas_layer')).toBe(0);
      expect.soft(count('chat_save_layered_psd')).toBe(0);
    } finally {
      finishQuote(); await sending;
    }
    expect(h.model).toHaveBeenCalledTimes(1);
    expect(count('agent_ack_wallet_task')).toBe(1);
    expect(count('desktop_dsh_tool_result')).toBe(0);
  });

  it.each([[], [attachment, { ...attachment, id: 'second', path: 'second.png' }]])('源图缺失或不明确时不提交任务', async (...attachments) => {
    await setup().sendMessage('生成 PSD', attachments);
    expect(assistant().toolCalls[0].status).toBe('error');
    expect(commands()).not.toContain('submit_cloud_canvas_layer');
  });

  it('可以指定历史生成图片，确认时使用稳定的图片 ID', async () => {
    const message: ChatMessage = { id: 'old', conversationId: 'chat', role: 'assistant', content: '', createdAt: 1,
      status: 'completed', attachments: [], toolCalls: [{ id: 'call-1', toolName: 'generate_image', messageId: 'old',
        argumentsJson: '{}', createdAt: 1, status: 'completed', resultJson: JSON.stringify({ media: [
          { path: 'C:/images/desk.png', name: '桌子' }, { id: 'speaker', path: 'C:/images/speaker.png', name: '音箱' },
        ] }) }] };
    const context = { userText: '第一张做 PSD', conversationId: 'chat', messageId: 'now', recentMessages: [message] };
    const plan = await proposeLayeredPsd({ sourceId: 'call-1:media:0', prompt }, context);
    expect(plan.sourceName).toBe('桌子');
    await expect(proposeLayeredPsd({ sourceId: 'speaker', prompt }, { ...context, conversationId: 'other' })).rejects.toThrow('源图');
    expect(commands()).not.toContain('submit_cloud_canvas_layer');
  });

  it.each(['仅解释', '再次请求付费拆分'])('拆分成功但写入失败时显示实际扣费和原请求，不自动重做，同一轮%s', async mode => {
    const diagnosis = '请先核对保存位置的可用空间。';
    h.model.mockResolvedValueOnce({ content: '', toolCalls: [proposal] })
      .mockResolvedValueOnce({ content: diagnosis, toolCalls: mode === '仅解释' ? [] : [{ ...proposal, id: 'paid-replay' }] });
    const normal = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((name, ...args) => name === 'chat_save_layered_psd'
      ? Promise.reject(Error('磁盘空间不足')) : normal(name, ...args));
    const chat = setup();
    await chat.sendMessage('导出分层 PSD', [attachment]);
    const requestId = h.invoke.mock.calls.find(([name]) => name === 'submit_cloud_canvas_layer')![1].request.clientRequestId;
    expect(await chat.retryLast(assistant().id)).toBe(false);
    expect.soft(assistant().status).toBe('error');
    expect.soft(assistant().content).toContain('实扣 40 积分');
    expect.soft(assistant().content).toContain('磁盘空间不足');
    expect.soft(assistant().content).toContain(requestId);
    if (mode === '仅解释') expect(assistant().content).toContain(diagnosis);
    else expect(assistant().content).not.toContain(diagnosis);
    expect(getGeneratedFilesFromToolCall(assistant().toolCalls[0])).toEqual([]);
    expect(commands().filter(key => key === 'submit_cloud_canvas_layer')).toHaveLength(1);
    expect(count('chat_save_layered_psd')).toBe(1);
    expect(h.model.mock.calls.map(([, round]) => round)).toEqual(mode === '仅解释' ? [1, 2] : [1, 2, 3]);
    const [original, diagnostic] = h.model.mock.calls.map(([request]) => request);
    expect(count('desktop_dsh_turn')).toBe(1);
    expect(diagnostic.model).toBe(original.model);
    expect(diagnostic.tools.length).toBeGreaterThan(0);
    const receipts = h.invoke.mock.calls.filter(([cmd]) => cmd === 'desktop_dsh_tool_result').map(([, args]) => args);
    expect(receipts[0].output).toMatchObject({ paidActionDispatched: true });
    if (mode !== '仅解释') expect(receipts[1].output).toMatchObject({ dispatched: false, previousCallId: expect.any(String) });
    const evidence = JSON.stringify([diagnostic.messages, receipts[0].output]);
    expect(evidence).toContain('磁盘空间不足');
    expect(evidence).toContain('实扣 40 积分');
    expect(evidence).toContain('导出分层 PSD');
    expect(evidence).toContain('data:image/png;base64,test');
  });
});
