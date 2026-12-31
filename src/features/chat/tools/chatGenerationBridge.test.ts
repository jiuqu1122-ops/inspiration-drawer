import { describe, expect, it, vi } from 'vitest';
import type { CanvasImageItem } from '../../canvasModel';
import { canvasAiGroupedModelChoiceValue } from '../../../utils/canvasAiConfig';
import { runChatMediaGeneration } from './chatGenerationBridge';

const generatorNode = (): CanvasImageItem => ({
  id: 'chat-generator',
  item: {
    id: 'chat-generator-item',
    type: 'text',
    content: '',
    name: 'Chat AI 图片',
    createdAt: 1,
    isQuickAccess: false,
  },
  x: 0,
  y: 0,
  width: 320,
  height: 240,
  inputs: [],
  ai: {
    type: 'image-generator',
    provider: 'new-api',
    model: 'old-model',
    prompt: '',
    aspectRatio: '16:9',
    count: 1,
  },
});

describe('Chat generation bridge', () => {
  it('keeps a stable original URL alongside a local path for later reloads', async () => {
    const result = await runChatMediaGeneration({
      toolName: 'generate_image', args: { prompt: '图' }, sourceItems: () => [], buildGeneratorNode: generatorNode,
      runGenerator: async () => [{ id: 'saved', status: 'success', path: 'D:/result.png',
        url: 'https://asset.localhost/result.png', sourceUrl: 'https://cdn.example/generated-images/result.png?expires=1' }],
    });
    expect(result.media[0]).toMatchObject({
      path: 'D:/result.png', url: 'https://api.unmind.art/v1/ai/image-results/result.png',
    });
  });

  it('uses the selected existing image-model route and local reference images', async () => {
    const preferred = {
      source: 'wallet' as const,
      provider: 'xais-chat' as const,
      model: 'Xais Nano Pro_2K',
      providerChannelId: 'fast-channel',
    };
    const fallback = {
      source: 'wallet' as const,
      provider: 'new-api' as const,
      model: 'gemini-3-pro-image-preview',
      providerChannelId: 'fallback-channel',
    };
    const model = canvasAiGroupedModelChoiceValue('wallet', preferred, [preferred, fallback]);
    const runGenerator = vi.fn(async (target: CanvasImageItem, options: { sourceItems: () => CanvasImageItem[]; preferLocalMediaOutputs: boolean }) => {
      expect(target.ai).toMatchObject({
        provider: 'xais-chat',
        model: 'Xais Nano Pro_2K',
        credentialSource: 'wallet',
        providerChannelId: 'fast-channel',
        providerCandidates: [preferred, fallback],
      });
      expect(options.sourceItems().some(item => item.item.path === 'C:\\images\\reference.png')).toBe(true);
      expect(options.preferLocalMediaOutputs).toBe(false);
      return [{ id: 'generated-asset', path: 'C:\\images\\generated.png', status: 'success' as const }];
    });

    const result = await runChatMediaGeneration({
      toolName: 'generate_image',
      args: {
        prompt: '生成一张冷色风景照',
        model,
        referenceImages: ['C:\\images\\reference.png'],
      },
      sourceItems: () => [],
      buildGeneratorNode: generatorNode,
      runGenerator,
    });

    expect(result.media).toEqual([expect.objectContaining({
      id: 'generated-asset',
      path: 'C:\\images\\generated.png',
      assetId: 'generated-asset',
    })]);
  });

  it('retains the original job detail when the generator cannot deliver an image', async () => {
    await expect(runChatMediaGeneration({
      toolName: 'edit_image', args: { prompt: '调整颜色' }, sourceItems: () => [], buildGeneratorNode: generatorNode,
      runGenerator: async (_target, options) => {
        options.updateAi({ status: 'recovery', imageClientRequestId: 'test-request', error: '原任务结果待确认。请求 ID：test-request' });
        return [];
      },
    })).rejects.toMatchObject({ clientRequestId: 'test-request', message: expect.stringContaining('test-request') });
  });

  it('passes resolution, ratio and quality selections into the actual image generator', async () => {
    const runGenerator = vi.fn(async (target: CanvasImageItem) => {
      expect(target.ai).toMatchObject({ resolution: '4k', aspectRatio: '16:9', quality: 'high' });
      return [{ id: 'settings-output', path: 'C:/generated/settings.png', status: 'success' as const }];
    });
    await runChatMediaGeneration({
      toolName: 'generate_image', args: { prompt: 'product render', resolution: '4k', aspectRatio: '16:9', quality: 'high' },
      sourceItems: () => [], buildGeneratorNode: generatorNode, runGenerator,
    });
    expect(runGenerator).toHaveBeenCalledOnce();
  });

  it('passes image, video and audio references plus FLF mode through the existing video generator', async () => {
    const runGenerator = vi.fn(async (target: CanvasImageItem, options: { sourceItems: () => CanvasImageItem[]; preferLocalMediaOutputs: boolean }) => {
      expect(target.ai?.videoInputMode).toBe('FLF');
      expect(options.preferLocalMediaOutputs).toBe(true);
      expect(options.sourceItems().map(item => item.item.type)).toEqual(['image', 'video', 'file']);
      return [{ id: 'generated-video', url: 'https://example.com/generated.mp4', mediaType: 'video' as const, status: 'success' as const }];
    });

    await runChatMediaGeneration({
      toolName: 'generate_video',
      args: {
        prompt: '生成参考视频',
        inputMode: 'FLF',
        referenceImages: ['https://example.com/start.png'],
        referenceVideos: ['https://example.com/reference.mp4'],
        referenceAudios: ['https://example.com/reference.mp3'],
      },
      sourceItems: () => [],
      buildGeneratorNode: generatorNode,
      runGenerator,
    });

    expect(runGenerator).toHaveBeenCalledOnce();
  });
});
