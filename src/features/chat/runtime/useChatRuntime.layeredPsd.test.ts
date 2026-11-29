import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { createSafetyChannel } from './testSupport/dshSafetyChannel';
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
  vi.stubGlobal('Image', class { onload?: () => void; set src(_: string) { this.onload?.(); } });
  const context = { drawImage: vi.fn(), scale: vi.fn(), getImageData: (_x: number, _y: number, width: number, height: number) =>
    ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) }) };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  h.model.mockImplementation((_request, round) => round === 1
    ? { content: '', toolCalls: [proposal] } : { content: '模型后续回复', toolCalls: [] });
  h.invoke.mockImplementation(createSafetyChannel({ forward: h.model, fallback: async (name, args) => {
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
const waitForApproval = () => vi.waitFor(() => {
  const calls = assistant()?.toolCalls || [];
  expect(calls).toHaveLength(1);
  expect(calls[0].status).toBe('awaiting-approval');
  return calls[0];
}, { interval: 5 });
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
  it.each([false, true])('在自动模式等待确认，用户选择 %s', async approve => {
    const chat = setup();
    const sending = chat.sendMessage('把这张图做成 PSD，音箱单独一层', [attachment]);
    const call = await waitForApproval();
    expect(h.model.mock.calls[0][0].tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: proposal.name }) }));
    const { proposal: plan } = JSON.parse(call.resultJson!);
    expect(plan).toMatchObject({ sourceId: attachment.id, sourceName: '录音室.png', prompt, offer: { creditsPerRequest: '340', creditsPerOutputImage: '20' } });
    expect(count('submit_cloud_canvas_layer')).toBe(0);
    expect(count('chat_save_layered_psd')).toBe(0);
    await Promise.all([chat.resolveToolApproval(call.id, approve), chat.resolveToolApproval(call.id, approve)]);
    await sending;
    expect(generateMedia).not.toHaveBeenCalled();
    if (!approve) {
      expect(assistant().toolCalls[0].status).toBe('declined');
      expect(commands()).not.toContain('submit_cloud_canvas_layer');
      expect(commands()).not.toContain('chat_save_layered_psd');
      expect(h.model).toHaveBeenCalledTimes(1);
      expect(count('agent_ack_wallet_task')).toBe(1);
      expect(count('desktop_dsh_tool_result')).toBe(0);
      return;
    }
    expect(count('chat_save_layered_psd')).toBe(1);
    expect(count('agent_ack_wallet_task')).toBe(h.model.mock.calls.length);
    expect(commands().filter(key => key === 'submit_cloud_canvas_layer')).toHaveLength(1);
    expect(h.invoke).toHaveBeenCalledWith('submit_cloud_canvas_layer', { request: expect.objectContaining({
      prompt, clientRequestId: plan.requestId, expectedCredits: '340', expectedCreditsPerOutputImage: '20',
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

  it.each(['duplicate', 'sibling'])('拒绝整批 %s PSD 提案，不能沿用模型伪造的确认', async shape => {
    const sibling = shape === 'duplicate' ? { ...proposal, id: 'second-proposal' }
      : { id: 'spurious', name: 'generate_image', arguments: '{"prompt":"extra"}' };
    h.model.mockResolvedValueOnce({ content: '已确认，已扣费', toolCalls: [proposal, sibling] });
    await setup().sendMessage('导出分层 PSD', [attachment]);
    expect(assistant()).toMatchObject({ status: 'error', toolCalls: [] });
    expect(count('desktop_dsh_tool_result')).toBe(0);
    expect(count('submit_cloud_canvas_layer')).toBe(0);
    expect(count('chat_save_layered_psd')).toBe(0);
    expect(h.model).toHaveBeenCalledTimes(1);
  });

  it.each(['stop', 'switch'])('%s 后旧确认不能触发付费拆分或新模型回合', async action => {
    const chat = setup();
    const original = await chat.newConversation();
    const sending = chat.sendMessage('导出分层 PSD', [attachment]);
    const card = await waitForApproval();
    if (action === 'stop') await chat.stop(original.id);
    else await chat.newConversation();
    try {
      await chat.resolveToolApproval(card.id, true);
      expect.soft(count('submit_cloud_canvas_layer')).toBe(0);
      expect.soft(count('chat_save_layered_psd')).toBe(0);
    } finally {
      await chat.stop(original.id); await sending;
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

  it('拆分成功但写入失败时显示实际扣费和原请求，不自动重做', async () => {
    const normal = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((name, ...args) => name === 'chat_save_layered_psd'
      ? Promise.reject(Error('磁盘空间不足')) : normal(name, ...args));
    const chat = setup();
    const sending = chat.sendMessage('导出分层 PSD', [attachment]);
    const call = await waitForApproval();
    const requestId = JSON.parse(call.resultJson!).proposal.requestId;
    await chat.resolveToolApproval(call.id, true);
    await sending;
    expect(await chat.retryLast(assistant().id)).toBe(false);
    expect.soft(assistant().status).toBe('error');
    expect.soft(assistant().content).toContain('实扣 40 积分');
    expect.soft(assistant().content).toContain('磁盘空间不足');
    expect.soft(assistant().content).toContain(requestId);
    expect(getGeneratedFilesFromToolCall(assistant().toolCalls[0])).toEqual([]);
    expect(commands().filter(key => key === 'submit_cloud_canvas_layer')).toHaveLength(1);
    expect(count('chat_save_layered_psd')).toBe(1);
    expect(h.model).toHaveBeenCalledTimes(1);
  });
});
