import { describe, expect, it, vi } from 'vitest';
import type { ChatToolExecutionContext } from '../model/chatTypes';
import { routeChatToolCall } from './chatToolRouter';
import { isCanvasChatImageCall } from './canvasImageApproval';

const reference = { id: 'ref', messageId: 'user', type: 'image' as const, path: 'ref.png', createdAt: 1 };
const context: ChatToolExecutionContext = {
  userText: '', productProfile: 'canvas', executionSource: 'desktop', canvasId: 'board',
  conversationId: 'canvas-chat-conversation-demo', messageId: 'reply', recentMessages: [],
};
const variants = [{ name: 'A', prompt: 'morning' }, { name: 'B', prompt: 'evening' }];
const route = (name: string, userText: string, overrides: Partial<ChatToolExecutionContext> = {},
  workspacePermission: 'workspace' | 'read_only' | 'full' = 'workspace') => {
  const executor = vi.fn(async () => ({ ok: true }));
  const result = routeChatToolCall({
    name, args: { prompt: 'draw a picture', variants, instruction: 'change the background' },
    context: { ...context, userText, ...overrides }, approvalMode: 'ask', workspacePermission, executor,
  });
  return { result, executor };
};

describe('desktop canvas Chat image authorization', () => {
  it.each([
    ['generate_image', '可以帮我画一只猫吗？', false],
    ['generate_image', 'Could you draw my cat?', false],
    ['generate_image', '参考这两张图，生成一张新的产品图', true],
    ['generate_image_variants', '每个方向都来一版吧', true],
    ['edit_image', '把背景换成蓝色', true],
    ['batch_image_operation', '这些都换成蓝底吧', true],
  ] as const)('executes %s once for “%s”', async (name, text, withReference) => {
    const { result, executor } = route(name, text, { currentUserAttachments: withReference ? [reference] : [] });
    await expect(result).resolves.toMatchObject({ requiresApproval: false, permission: { riskLevel: 'costly' } });
    expect(executor).toHaveBeenCalledOnce();
  });

  it.each([
    ['generate_video', '生成视频'],
    ['enhance_image', '增强图片'], ['fuse_images', '融合图片'], ['run_workflow', '执行画布工作流'],
  ])('runs requested %s on “%s” without cost approval', async (name, text) => {
    const { result, executor } = route(name, text, { currentUserAttachments: [reference] });
    await expect(result).resolves.toMatchObject({ requiresApproval: false });
    expect(executor).toHaveBeenCalledOnce();
  });

  it('retains workspace approval for creating a canvas node', async () => {
    const { result, executor } = route('create_canvas_generator', '创建一个生图节点');
    await expect(result).resolves.toMatchObject({ requiresApproval: true });
    expect(executor).not.toHaveBeenCalled();
  });

  it.each(['generate_image', 'edit_image', 'generate_image_variants', 'batch_image_operation'])('runs requested %s from main chat while retaining read-only denial', async name => {
    expect(isCanvasChatImageCall(name, { ...context, executionSource: 'rhino' })).toBe(false);
    const main = route(name, '可以帮我画一只猫吗？', { productProfile: 'chat' });
    await expect(main.result).resolves.toMatchObject({ requiresApproval: false });
    const readonly = route(name, '可以帮我画一只猫吗？', {}, 'read_only');
    await expect(readonly.result).rejects.toThrow('仅允许查看');
    expect(main.executor).toHaveBeenCalledOnce();
    expect(readonly.executor).not.toHaveBeenCalled();
  });

  it('does not infer a bound canvas from a profile when executing a requested image', async () => {
    expect(isCanvasChatImageCall('generate_image', { ...context, canvasId: undefined })).toBe(false);
    const { result, executor } = route('generate_image', '生成一张图', { canvasId: undefined });
    await expect(result).resolves.toMatchObject({ requiresApproval: false });
    expect(executor).toHaveBeenCalledOnce();
  });

  it.each(['先别出图', '先只给我建议', '写一段生图提示词'])('respects text-only or deferred requests even if a tool is proposed: %s', async text => {
    const { result, executor } = route('batch_image_operation', text);
    await expect(result).rejects.toThrow();
    expect(executor).not.toHaveBeenCalled();
  });
});
