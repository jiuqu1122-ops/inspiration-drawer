import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { runChatMediaGeneration } from '../../chat/tools/chatGenerationBridge';
import { ChatRuntimeHostVerification, nativeChatRuntimeVerification } from '../../chat/verification/chatRuntimeHostVerification';
import { runCanvasAiGeneratorTargetImpl } from './canvasGenerationActions';
import { cacheCanvasGeneratedImageSourceImpl } from './canvasMediaActions';
import type { CanvasImageItem } from '../../canvasModel';
import type { ChatToolCall } from '../../chat/model/chatTypes';

// Real Chat bridge -> generator action -> wallet video transport -> existing media
// cache. Only Native commands/disk/decoder are test doubles; there is no network.
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => `asset://${path}` }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('../../drawerPrefs', () => ({ MIN_DRAWER_WIDTH: 880, MAX_DRAWER_WIDTH: 1920, MIN_DRAWER_HEIGHT: 560, MAX_DRAWER_HEIGHT: 1080 }));

const remote = 'https://api.unmind.art/v1/ai/video-results/local-delivery.mp4';
const local = 'C:/registered-media-cache/local-delivery.mp4';
const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command);
async function verifyDelivery(result: unknown) {
  const call: ChatToolCall = { id: 'video-call', messageId: 'run', toolName: 'generate_video', status: 'completed',
    createdAt: 1, argumentsJson: '{}', resultJson: JSON.stringify(result) };
  const verifier = await ChatRuntimeHostVerification.create('conversation', 'run', nativeChatRuntimeVerification({
    conversationId: 'conversation', runId: 'run', executeTool: vi.fn(), recentMessages: () => [],
  }));
  return verifier.verifyForFinish([call], undefined, new AbortController().signal);
}
beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => 0 } });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture(download: () => Promise<string>) {
  const target: CanvasImageItem = { id: 'video-node', x: 0, y: 0, width: 640, height: 360,
    item: { id: 'video-asset', type: 'text', content: 'video', createdAt: 1 },
    ai: { type: 'video-generator', provider: 'minimax', model: 'MiniMax-H3', credentialSource: 'wallet', count: 1, videoCfrMode: 'off' } };
  const cache = vi.fn((source: string, name: string, options?: { throwOnFailure?: boolean }) => cacheCanvasGeneratedImageSourceImpl({
    GENERATED_IMAGE_CACHE_RETRY_DELAYS_MS: [], webImageCacheDirRef: { current: 'C:/registered-media-cache' },
  }, source, name, options));
  const ctx = {
    canvasItemsRef: { current: [target] }, activeCanvasIdRef: { current: 'canvas' }, canvasesRef: { current: [] },
    canvasAiCredentialSource: 'wallet', canvasAiProvider: 'minimax', canvasAiCloudImageModels: null, canvasAiUnifiedImageModelOptions: [],
    getCanvasAiResolvedModel: (_provider: string, model: string) => model,
    getCanvasTextInputsForNode: () => [], getCanvasImageInputBufferItemsForNode: () => [],
    getCanvasImageInputsForNode: async () => ({ images: [], videos: [], audios: [], temporaryShareIds: [], usedRemoteFirst: false }),
    createCanvasAiOutputDrafts: () => [{ id: 'video-output', mediaType: 'video', status: 'working' }],
    getCanvasAiErrorSummary: (message: string) => message, enqueueCanvasBackgroundNodePatch: vi.fn(async () => {}),
    setCanvasAiTimedOutRecoveryTick: vi.fn(), setCanvasAiOutputSourceRecoveryTick: vi.fn(),
    cacheCanvasGeneratedImageSource: cache, pushDrawerUndoSnapshot: vi.fn(), addGeneratedVideosToDrawer: vi.fn(),
    updateDrawerItemsDeferred: vi.fn(), refreshCloudAccount: vi.fn(async () => undefined), showToast: vi.fn(), notifyCanvasAiGenerationResult: vi.fn(),
  } as unknown as Parameters<typeof runCanvasAiGeneratorTargetImpl>[0];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'generate_cloud_videos' || command === 'get_cloud_video_by_request') {
      const request = command === 'generate_cloud_videos'
        ? (args as { request: { clientRequestId: string } }).request
        : args as { clientRequestId: string };
      return { requestId: 'native-video', clientRequestId: request.clientRequestId, status: 'succeeded',
        tasks: [{ taskId: 'paid-video-task', outputIndex: 0, status: 'succeeded', resultUrl: remote }] };
    }
    if (command === 'cache_web_image') return download();
    if (command === 'desktop_runtime_verification_scope') return { accountId: 'a'.repeat(64), conversationId: 'conversation' };
    if (command === 'desktop_runtime_verify_artifact') {
      const reference = (args as { reference: string }).reference;
      if (reference !== local) throw new Error('Native accepts only the registered local media file');
      return { reference, observedRevision: 'native-file-sha', exists: true, readable: true, playable: true };
    }
    throw new Error(`Unexpected Native call: ${command}`);
  });
  const chat = () => runChatMediaGeneration({ toolName: 'generate_video', args: { prompt: '真实视频目标' }, sourceItems: () => [],
    buildGeneratorNode: () => target, runGenerator: (node, options) => runCanvasAiGeneratorTargetImpl(ctx, node, options) });
  return { target, ctx, cache, chat };
}

describe('Chat video local delivery on the existing wallet/cache route', () => {
  it('waits for one existing cache download, then returns the registered path without another paid submission', async () => {
    let finishDownload!: (path: string) => void;
    const f = fixture(() => new Promise(resolve => { finishDownload = resolve; }));
    let settled = false;
    const pending = f.chat().then(value => { settled = true; return value; });
    await vi.waitFor(() => expect(calls('cache_web_image')).toHaveLength(1));
    expect(settled).toBe(false); expect(calls('generate_cloud_videos')).toHaveLength(1);
    finishDownload(local);
    const result = await pending;
    expect(result.media[0]).toMatchObject({ path: local, url: `asset://${local}`, type: 'video' });
    expect(calls('generate_cloud_videos')).toHaveLength(1); expect(calls('cache_web_image')).toHaveLength(1);
    expect(calls('get_cloud_video_by_request')).toHaveLength(1);
    expect(calls('cache_web_image')[0][1]).toMatchObject({ generatedResult: true, url: remote, dir: 'C:/registered-media-cache', name: expect.stringMatching(/\.mp4$/) });
    expect(f.ctx.enqueueCanvasBackgroundNodePatch).toHaveBeenCalled();
    const gate = await verifyDelivery(result);
    expect(gate.canClaimCompleted).toBe(true);
    expect(calls('desktop_runtime_verify_artifact')).toHaveLength(2);
    expect(calls('desktop_runtime_verify_artifact').every(([, args]) => (args as { reference: string }).reference === local)).toBe(true);
    expect(calls('generate_cloud_videos')).toHaveLength(1);
  });

  it('keeps a confirmed cloud result unverified when caching fails, without resubmitting or a second background download', async () => {
    const f = fixture(async () => { throw new Error('cache unavailable'); });
    const result = await f.chat();
    expect(result.media[0]).toMatchObject({ path: undefined, url: remote, type: 'video' });
    expect(calls('generate_cloud_videos')).toHaveLength(1); expect(calls('cache_web_image')).toHaveLength(1);
    const gate = await verifyDelivery(result);
    expect(gate.canClaimCompleted).toBe(false); expect(gate.blockers[0]).toMatchObject({ status: 'unverified', nextAction: 'reconcile' });
    expect(calls('generate_cloud_videos')).toHaveLength(1); expect(calls('cache_web_image')).toHaveLength(1);
  });

  it('preserves ordinary Canvas immediate remote publication while its original cache download is pending', async () => {
    let finishDownload!: (path: string) => void;
    const f = fixture(() => new Promise(resolve => { finishDownload = resolve; }));
    const outputs = await runCanvasAiGeneratorTargetImpl(f.ctx, f.target, {
      clientRequestId: 'ordinary-canvas-video', showResultToast: false, updateAi: patch => Object.assign(f.target.ai!, patch),
    });
    expect(outputs[0]).toMatchObject({ url: remote, path: undefined, status: 'success' });
    expect(calls('generate_cloud_videos')).toHaveLength(1); expect(calls('cache_web_image')).toHaveLength(1);
    finishDownload(local);
    await vi.waitFor(() => expect(f.target.ai?.outputs?.[0].path).toBe(local));
    expect(calls('generate_cloud_videos')).toHaveLength(1);
  });
});
