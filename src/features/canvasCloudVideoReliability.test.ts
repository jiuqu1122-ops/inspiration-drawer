import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { generateCanvasAiProviderVideos, isCloudWalletVideoRequestWatched } from './canvasAiImage';
import { getRecoveredVideoTask, waitForWalletVideoRequest, WalletVideoRecoveryPendingError } from './cloudVideoTasks';
import { runDerivedUiEffect01 } from './canvas/controllers/canvasDerivedEffects';
import { runCanvasAiGeneratorTargetImpl } from './canvas/controllers/canvasGenerationActions';
import { getCanvasImageInputsForNodeImpl } from './canvas/controllers/canvasInputActions';
import type { CanvasImageItem } from './canvasModel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => path }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
const walletInvoke = vi.mocked(invoke);
const url = (name: string) => `https://api.unmind.art/v1/ai/video-results/${name}.mp4`;
const options = {
  cloudWallet: true,
  provider: 'minimax' as const,
  model: 'MiniMax-H3',
  prompt: 'test',
  clientRequestId: 'video-client-recovery-1',
  count: 2,
};
const task = (outputIndex: number, status: 'processing' | 'succeeded') => ({
  taskId: `task-${outputIndex}`, outputIndex, status, resultUrl: status === 'succeeded' ? url(`out-${outputIndex}`) : null,
});
const request = (status: 'processing' | 'succeeded') => ({
  requestId: 'internal-request', clientRequestId: options.clientRequestId, status,
  tasks: [task(1, status), task(0, status)],
});

beforeEach(() => { vi.stubGlobal('window', globalThis); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  walletInvoke.mockReset();
});

describe('wallet video receipts', () => {
  it('recovers a timed-out submit by its original ID without submitting again', async () => {
    vi.useFakeTimers();
    walletInvoke.mockRejectedValueOnce('cloud_unavailable: POST timeout')
      .mockRejectedValueOnce('video_request_not_found: still committing')
      .mockResolvedValueOnce(request('processing'))
      .mockResolvedValueOnce(request('succeeded'));
    const output = generateCanvasAiProviderVideos(options);
    expect(isCloudWalletVideoRequestWatched(options.clientRequestId)).toBe(true);
    const result = expect(output).resolves.toEqual([url('out-0'), url('out-1')]);
    await vi.runAllTimersAsync();
    await result;
    expect(walletInvoke.mock.calls.map(([command]) => command)).toEqual([
      'generate_cloud_videos', 'get_cloud_video_by_request', 'get_cloud_video_by_request', 'get_cloud_video_by_request',
    ]);
    expect(walletInvoke).toHaveBeenLastCalledWith('get_cloud_video_by_request', { clientRequestId: options.clientRequestId });
    expect(isCloudWalletVideoRequestWatched(options.clientRequestId)).toBe(false);
  });

  it('uses the caller deadline and blocks a second in-flight submit for the same request', async () => {
    vi.useFakeTimers();
    walletInvoke.mockResolvedValueOnce({ requestId: 'internal-request', results: [] })
      .mockResolvedValue(request('processing'));
    const output = generateCanvasAiProviderVideos({ ...options, timeoutSecs: 4 });
    const result = expect(output).rejects.toBeInstanceOf(WalletVideoRecoveryPendingError);
    await expect(generateCanvasAiProviderVideos(options)).rejects.toBeInstanceOf(WalletVideoRecoveryPendingError);
    await vi.advanceTimersByTimeAsync(4_000);
    await result;
    expect(walletInvoke.mock.calls.map(([command]) => command)).toEqual([
      'generate_cloud_videos', 'get_cloud_video_by_request',
    ]);
    expect(isCloudWalletVideoRequestWatched(options.clientRequestId)).toBe(false);
  });

  it('lets multiple video tasks from an older backend poll independently', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (value: unknown) => void;
    const waiting = new Promise(resolve => { resolveFirst = resolve; });
    walletInvoke.mockImplementation(async (command, params) => {
      if (command === 'generate_cloud_videos') return {
        results: [{ task_id: 'first', status: 'processing' }, { task_id: 'second', status: 'processing' }],
      };
      const { taskId } = params as { taskId: string };
      if (taskId === 'first') return waiting;
      return { task_id: 'second', status: 'succeeded', result_url: url('second') };
    });
    const output = generateCanvasAiProviderVideos(options);
    const result = expect(output).resolves.toEqual([url('first'), url('second')]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(walletInvoke.mock.calls.filter(([command]) => command === 'get_cloud_video_status')).toHaveLength(2);
    resolveFirst({ task_id: 'first', status: 'succeeded', result_url: url('first') });
    await result;
  });

  it('maps a reopened canvas slot to its own task even when task order differs', () => {
    expect(getRecoveredVideoTask(request('succeeded'), '', 0)?.resultUrl).toBe(url('out-0'));
    expect(getRecoveredVideoTask(request('succeeded'), 'task-1', 0)?.resultUrl).toBe(url('out-1'));
    expect(getRecoveredVideoTask(request('succeeded'), '', 2)).toBeUndefined();
  });

  it('leaves ambiguous requests recoverable after the local wait deadline', async () => {
    let now = 0;
    const lookup = vi.fn(async () => request('processing'));
    await expect(waitForWalletVideoRequest({
      lookup, now: () => now, deadline: 4_000, wait: async ms => { now += ms; },
    })).rejects.toBeInstanceOf(WalletVideoRecoveryPendingError);
    expect(now).toBe(4_000);
    expect(lookup).toHaveBeenCalledOnce();
  });
});

describe('durable desktop video recovery', () => {
  const canvasNode = (): CanvasImageItem => ({
    id: 'node', x: 0, y: 0, width: 640, height: 360,
    item: { id: 'asset', type: 'text', content: 'test video', createdAt: 1 },
    ai: { type: 'video-generator', provider: 'minimax', model: 'MiniMax-H3', credentialSource: 'wallet', count: 2 },
  });

  it('does not dispatch any paid slot if the durable write fails', async () => {
    const node = canvasNode();
    const prepare = vi.fn(async () => ({ images: [], videos: [], audios: [], temporaryShareIds: [], usedRemoteFirst: false }));
    let completeWrite!: (error: Error) => void;
    const persist = vi.fn(() => new Promise<void>((_, reject) => { completeWrite = reject; }));
    const ctx = {
      canvasItemsRef: { current: [node] }, activeCanvasIdRef: { current: 'canvas' }, canvasesRef: { current: [] },
      canvasAiCredentialSource: 'wallet', canvasAiProvider: 'minimax', canvasAiCloudImageModels: null,
      canvasAiUnifiedImageModelOptions: [], getCanvasAiResolvedModel: (_provider: string, model: string) => model,
      getCanvasTextInputsForNode: () => [], getCanvasImageInputBufferItemsForNode: () => [],
      getCanvasImageInputsForNode: prepare, getCanvasAiErrorSummary: (error: string) => error,
      createCanvasAiOutputDrafts: () => [0, 1].map(i => ({ id: 'output-' + i, mediaType: 'video', status: 'working' })),
    } as unknown as Parameters<typeof runCanvasAiGeneratorTargetImpl>[0];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pending = runCanvasAiGeneratorTargetImpl(ctx, node, {
      updateAi: patch => Object.assign(node.ai!, patch), showResultToast: false,
      clientRequestId: 'durable-test-video', persistWalletVideoOutputs: persist,
    });
    try {
      await vi.waitFor(() => expect(persist).toHaveBeenCalledWith([
        expect.objectContaining({ clientRequestId: 'durable-test-video:slot:1' }),
        expect.objectContaining({ clientRequestId: 'durable-test-video:slot:2' }),
      ]));
      expect(walletInvoke.mock.calls.filter(([name]) => name === 'generate_cloud_videos')).toHaveLength(0);
      completeWrite(new Error('disk full'));
      await expect(pending).resolves.toEqual([]);
      expect(node.ai?.status).toBe('error');
      expect(walletInvoke.mock.calls.filter(([name]) => name === 'generate_cloud_videos')).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('reopens a persisted second slot by its request and keeps its first sibling intact', async () => {
    vi.useFakeTimers();
    const node = canvasNode();
    const clientRequestId = 'durable-test-video:slot:2';
    const previous = { id: 'first', status: 'success' as const, url: url('first') };
    node.ai!.outputs = [
      previous, { id: 'second', clientRequestId, status: 'recovery', generatedAt: Date.now() },
    ];
    walletInvoke.mockResolvedValueOnce({
      ...request('succeeded'), clientRequestId,
      tasks: [{ ...task(0, 'succeeded'), resultUrl: url('second') }],
    });
    const canvasItemsRef = { current: [node] };
    const write = vi.fn();
    runDerivedUiEffect01({
      activeCanvasIdRef: { current: 'canvas' }, canvasItems: [node], canvasItemsRef, isCanvasMode: true,
      canvasAiTimedOutRecoveryInFlightRef: { current: new Set() }, canvasAiTimedOutRecoverySettledRef: { current: new Set() },
      updateCanvasItemsImmediate: update => (canvasItemsRef.current = update(canvasItemsRef.current)),
      addGeneratedImagesToDrawer: vi.fn(), addGeneratedVideosToDrawer: vi.fn(), scheduleCanvasChangedNodesPatchSave: write,
      enqueueCanvasAiOutputThumbnailJob: vi.fn(), scheduleCanvasStateSave: vi.fn(), setCanvasAiTimedOutRecoveryTick: vi.fn(),
      showToast: vi.fn(), getCanvasAiErrorSummary: error => error || '',
      refreshCloudAccount: vi.fn(async () => ({})) as never,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(walletInvoke.mock.calls).toEqual([['get_cloud_video_by_request', { clientRequestId }]]);
    expect(canvasItemsRef.current[0].ai?.outputs?.[0]).toBe(previous);
    expect(canvasItemsRef.current[0].ai?.outputs?.[1]).toMatchObject({ status: 'success', sourceUrl: url('second') });
    expect(write).toHaveBeenCalledOnce();
  });

  it('uploads local video and audio separately from images and leaves public media as a URL', async () => {
    const node = canvasNode();
    const remote = 'https://example.test/source.mp4';
    const sources = [
      { id: 'img', type: 'image', path: 'local.png' }, { id: 'vid', type: 'video', path: 'local.mp4' },
      { id: 'audio', type: 'file', path: 'local.mp3' }, { id: 'remote', type: 'video', path: remote },
    ];
    const upload = vi.fn(async (paths: string[], media?: boolean) => paths.map(path =>
      (media ? 'reference-video-inputs/' : 'reference-images/') + path));
    const publish = vi.fn();
    const result = await getCanvasImageInputsForNodeImpl({
      canvasAiProvider: 'minimax', getCanvasAiErrorSummary: error => error || '',
      getCanvasImageInputBufferItemsForNode: () => sources as never,
      prepareCanvasAiInputSource: async item => ({ source: item.path || '', remoteFallback: undefined, usedRemoteFirst: false }),
      uploadWalletReferenceInputs: upload, publishLocalAiInputs: publish, stopTemporaryReferenceShares: vi.fn(),
    }, node, 'stable', 'remote-only', [node], 'any', 'cloudflared-first', true, 'minimax');
    expect(publish).not.toHaveBeenCalled();
    expect(upload.mock.calls).toEqual([[['local.mp4', 'local.mp3'], true], [['local.png']]]);
    expect(result).toMatchObject({
      images: ['reference-images/local.png'], videos: ['reference-video-inputs/local.mp4', remote],
      audios: ['reference-video-inputs/local.mp3'],
    });
  });
});
