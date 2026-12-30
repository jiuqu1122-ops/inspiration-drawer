import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { generateCanvasAiProviderImages } from '../../canvasAiImage';
import { runCanvasAiGeneratorTargetImpl } from './canvasGenerationActions';
import { createCanvasAiOutputDraftsImpl } from './canvasMediaActions';
import { createInspirationChatToolExecutor } from '../../chat/tools/inspirationChatToolExecutor';
import { runChatMediaGeneration } from '../../chat/tools/chatGenerationBridge';
import type { CanvasImageItem } from '../../canvasModel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => `asset://${path}` }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('../../drawerPrefs', () => ({ MIN_DRAWER_WIDTH: 880, MAX_DRAWER_WIDTH: 1920, MIN_DRAWER_HEIGHT: 560, MAX_DRAWER_HEIGHT: 1080 }));
vi.mock('../../canvasAiImage', async original => ({ ...await original<object>(), generateCanvasAiProviderImages: vi.fn() }));
beforeEach(() => {
  vi.mocked(generateCanvasAiProviderImages).mockReset();
  vi.mocked(invoke).mockReset();
  vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => 0 } });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture(model = 'gpt-image-2.5', count = 6, remoteReferences = false) {
  // Six permitted jobs, not six assets in one POST. No provider/network is invoked.
  const capabilities = { outputMode: 'single_asset' as const, maxOutputImages: 1, maxOutputs: count,
    resolutions: ['2k'], aspectRatios: ['1:1'], supportedOutputFormats: ['jpg'] };
  const target: CanvasImageItem = { id: 'node', x: 0, y: 0, width: 600, height: 500,
    item: { id: 'asset', type: 'text', content: 'A landscape', createdAt: 0 },
    ai: { type: 'image-generator', count, provider: 'new-api', model, resolution: '2k', aspectRatio: '1:1',
      providerCandidates: [{ source: 'wallet', provider: 'new-api', model, canonicalModelId: model, modelCapabilities: capabilities }] } };
  let sequence = 0;
  const prepareInputs = vi.fn(async () => ({ images: remoteReferences ? ['https://cdn.example/reference.png'] : [],
    videos: [], audios: [], temporaryShareIds: [], usedRemoteFirst: remoteReferences }));
  const ctx = {
    canvasItemsRef: { current: [target] }, activeCanvasIdRef: { current: 'canvas' }, canvasesRef: { current: [] },
    canvasAiCredentialSource: 'wallet', canvasAiProvider: 'new-api', canvasAiUnifiedImageModelOptions: [],
    canvasAiCloudImageModels: { catalog: [{ id: model, displayName: model, modality: 'image', capabilities }] },
    canvasAiApiKey: '', canvasAiNewApiVideoKey: '', canvasAiEndpoint: '', canvasAiHeadersText: '{}',
    getCanvasAiResolvedModel: (_provider: string, value: string) => value,
    getCanvasTextInputsForNode: () => [], getCanvasImageInputBufferItemsForNode: () => [],
    getCanvasImageInputsForNode: prepareInputs,
    createCanvasAiOutputDrafts: (node: CanvasImageItem, prompt: string, id?: string) => createCanvasAiOutputDraftsImpl({ createAssetId: () => `${++sequence}-0-0-0-0` }, node, prompt, id),
    getCanvasAiErrorSummary: (message: string) => message,
    pushDrawerUndoSnapshot: vi.fn(), addGeneratedImagesToDrawer: vi.fn(), refreshCloudAccount: vi.fn(async () => undefined),
    showToast: vi.fn(), notifyCanvasAiGenerationResult: vi.fn(),
  } as unknown as Parameters<typeof runCanvasAiGeneratorTargetImpl>[0];
  const updateAi = vi.fn(patch => { Object.assign(target.ai!, patch); });
  return { target, ctx, updateAi, prepareInputs };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('GPT Image client job concurrency', () => {
  it('continues a Chat image lookup after repeated missing receipts and downloads the eventual result', async () => {
    const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
    vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
    const { ctx, target } = fixture('gpt-image-2.5', 1);
    const source = 'https://cdn.example/late.png';
    ctx.cacheCanvasGeneratedImageSource = vi.fn(async () => ({ sourceUrl: source, url: source, path: 'C:/cache/late.png' }));
    let polls = 0;
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'generate_cloud_images') throw new Error('cloud_unavailable: connection lost');
      if (command === 'get_cloud_image_generation_by_request') {
        if (++polls <= 4) throw new Error('image_request_not_found: HTTP 404');
        return { status: 'succeeded', images: [source] };
      }
    });
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => 0 } });
    try {
      const result = runChatMediaGeneration({
        toolName: 'generate_image', args: { prompt: 'fixture' }, sourceItems: () => [],
        buildGeneratorNode: () => target,
        runGenerator: (node, options) => runCanvasAiGeneratorTargetImpl(ctx, node, options),
      });
      await vi.advanceTimersByTimeAsync(45_000);
      await expect(result).resolves.toMatchObject({ media: [{ path: 'C:/cache/late.png' }] });
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'generate_cloud_images')).toHaveLength(1);
      expect(polls).toBe(5);
      expect(ctx.cacheCanvasGeneratedImageSource).toHaveBeenCalledOnce();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('keeps a paid URL after cache HTTP 503 and merges a sibling restored during the retry', async () => {
    const { target, ctx, updateAi } = fixture('gpt-image-2.5', 1);
    const source = 'https://cdn.example/paid.png';
    vi.mocked(generateCanvasAiProviderImages).mockResolvedValue([source]);
    const retry = deferred<{ path: string; url: string; sourceUrl: string }>();
    ctx.cacheCanvasGeneratedImageSource = vi.fn()
      .mockRejectedValueOnce(new Error('HTTP 503 渠道繁忙')).mockReturnValueOnce(retry.promise);
    const options = { updateAi, clientRequestId: 'paid', requireLocalImageOutputs: true };
    await runCanvasAiGeneratorTargetImpl(ctx, target, options);
    expect(target.ai?.outputs?.[0]).toMatchObject({
      status: 'success', cacheStatus: 'failed', sourceUrl: source, clientRequestId: 'paid',
    });
    const sibling = { id: 'sibling', clientRequestId: 'paid:slot:2', status: 'recovery' as const };
    target.ai!.outputs = [target.ai!.outputs![0], sibling];
    const resumed = runCanvasAiGeneratorTargetImpl(ctx, target, options);
    const found = { ...sibling, status: 'success' as const, path: 'C:/cache/found.png' };
    target.ai!.outputs = [target.ai!.outputs![0], found];
    retry.resolve({ path: 'C:/cache/paid.png', url: 'asset://paid', sourceUrl: source });
    await resumed;
    expect(target.ai?.outputs?.[0].path).toBe('C:/cache/paid.png');
    expect(target.ai?.outputs?.[1]).toEqual(found);
    expect(target.ai?.status).toBe('success');
    expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(1);
    expect(ctx.cacheCanvasGeneratedImageSource).toHaveBeenCalledTimes(2);
  });

  it.each(['success', 'error'])('keeps retries invisible until the final image %s', async outcome => {
    const { ctx, target, updateAi } = fixture('gpt-image-2.5', 2);
    const busy = new Error('HTTP 503 渠道繁忙');
    let calls = 0;
    vi.mocked(generateCanvasAiProviderImages).mockImplementation(async () => {
      if (++calls <= 4 || outcome === 'error') throw busy;
      return [`https://cdn.example/image-${calls}.png`];
    });
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => 0 } });
    try {
      const result = runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'silent-job' });
      await vi.advanceTimersByTimeAsync(4_499);
      expect(target.ai?.status).toBe('working');
      expect(ctx.showToast).not.toHaveBeenCalled();
      expect(ctx.notifyCanvasAiGenerationResult).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(target.ai?.status).toBe(outcome);
      expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(6);
      expect(JSON.stringify(updateAi.mock.calls)).not.toMatch(/重试|渠道|HTTP 503/);
      expect(ctx.showToast).toHaveBeenCalledOnce();
      expect(ctx.notifyCanvasAiGenerationResult).toHaveBeenCalledOnce();
      if (outcome === 'error') {
        expect(ctx.showToast).toHaveBeenCalledWith('生成失败');
        expect(target.ai?.error).toBe('生成失败');
      } else {
        expect(target.ai?.error).toBeUndefined();
        expect(target.ai?.outputs?.[0].url).toBe('https://cdn.example/image-5.png');
      }
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each([
    ['IMAGE_CHANNEL_FAILED', '生图渠道未能返回可用结果，请重新生成', '生成失败'],
    ['PROVIDER_CONTENT_REJECTED', '参考图片未通过审核', '参考图片未通过审核'],
    ['PROVIDER_INVALID_REQUEST', '图片参数无效', '图片参数无效'],
  ])('only returns the final public error to Chat for %s', async (code, message, expected) => {
    const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
    vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
    const { ctx, target } = fixture('gpt-image-2.5', 1);
    vi.mocked(invoke).mockImplementation(async name => {
      if (name === 'generate_cloud_images') throw new Error('HTTP 502');
      return { status: 'failed', images: [], error: { code, message } };
    });
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => 0 } });
    try {
      const result = expect(runChatMediaGeneration({
        toolName: 'generate_image', args: { prompt: '测试' }, sourceItems: () => [],
        buildGeneratorNode: () => target,
        runGenerator: (node, options) => runCanvasAiGeneratorTargetImpl(ctx, node, options),
      })).rejects.toMatchObject({ message: expected });
      await vi.advanceTimersByTimeAsync(1_200);
      await result;
      expect(ctx.showToast).not.toHaveBeenCalled();
      expect(ctx.notifyCanvasAiGenerationResult).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('submits three same-turn Chat images before the first receipt and keeps delayed results in slot order', async () => {
    const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
    vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
    const { ctx, target, prepareInputs } = fixture('gpt-image-2.5', 1, true);
    const references = ['https://cdn.example/reference.png', 'https://cdn.example/product.png'];
    prepareInputs.mockResolvedValue({ images: references, videos: [], audios: [], temporaryShareIds: [], usedRemoteFirst: true });
    ctx.cacheCanvasGeneratedImageSource = vi.fn(async source => ({ sourceUrl: source, url: source, path: '' }));
    const onImageCharge = vi.fn();
    const requests: Array<{ clientRequestId: string; count: number; inputImages: string[] }> = [];
    const posts = Array.from({ length: 3 }, () => deferred<{ images: string[]; chargedCredits: string }>());
    const urls = posts.map((_, index) => 'https://cdn.example/output-' + index + '.png');
    const receipt = (index: number) => ({ images: [urls[index]], chargedCredits: '5' });
    const recovered: string[] = [];
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const data = args as { request: typeof requests[number]; clientRequestId: string };
      if (command === 'generate_cloud_images') return posts[requests.push(data.request) - 1].promise;
      if (command === 'recover_cloud_image_generation') {
        recovered.push(data.clientRequestId);
        if (data.clientRequestId === requests[2].clientRequestId) return { status: 'succeeded', ...receipt(2) };
      }
      return { status: 'processing', images: [], confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' };
    });
    const executor = createInspirationChatToolExecutor({
      executeExistingTool: vi.fn(), listWorkflowDescriptors: () => [], searchWeb: vi.fn(), createFile: vi.fn(),
      generateMedia: (toolName, args) => runChatMediaGeneration({
        toolName, args, sourceItems: () => [],
        buildGeneratorNode: (_pos, inputs) => ({ ...target, inputs, item: { ...target.item, content: '' } }),
        runGenerator: (node, options) => runCanvasAiGeneratorTargetImpl(ctx, node, { ...options, onImageCharge }),
      }),
    });
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => 0 } });
    try {
      const batch = executor('generate_image', { count: 3, prompt: '三张竖版', referenceImages: references },
        { conversationId: 'chat', messageId: 'reply', userText: '三张竖版', recentMessages: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(3);
      expect(new Set(requests.map(request => request.clientRequestId)).size).toBe(3);
      for (const request of requests) expect(request).toMatchObject({ count: 1, inputImages: references });
      posts[0].resolve(receipt(0));
      await vi.advanceTimersByTimeAsync(1_500);
      posts[1].resolve(receipt(1));
      posts[2].resolve(receipt(2));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await batch).toMatchObject({ succeeded: 3, failed: 0, media: urls.map(url => ({ url })) });
      expect(requests).toHaveLength(3);
      expect(recovered.sort()).toEqual(requests.slice(1).map(request => request.clientRequestId).sort());
      expect(onImageCharge).toHaveBeenCalledTimes(3);
      expect(new Set(onImageCharge.mock.calls.map(([id]) => id))).toEqual(new Set(requests.map(r => r.clientRequestId)));
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['gpt-image-2', 'gpt-image-2.5', 'gpt-image-medium'])(
    'starts all six real %s slots before any finishes, with one request and receipt per job', async model => {
      const { target, ctx, updateAi } = fixture(model);
      const jobs = Array.from({ length: 6 }, () => deferred<string[]>());
      let started = 0;
      vi.mocked(generateCanvasAiProviderImages).mockImplementation(() => jobs[started++].promise);
      const pending = runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'six-slots', showResultToast: false });
      try {
        await vi.waitFor(() => expect(started).toBe(6));
        expect(target.ai?.outputs).toHaveLength(6);
        expect(target.ai?.outputs?.every(output => output.status === 'working')).toBe(true);
        expect(vi.mocked(generateCanvasAiProviderImages).mock.calls.map(([options]) => options.count)).toEqual([1, 1, 1, 1, 1, 1]);
        expect(vi.mocked(generateCanvasAiProviderImages).mock.calls.map(([options]) => options.clientRequestId))
          .toEqual(Array.from({ length: 6 }, (_, index) => `six-slots:slot:${index + 1}`));
      } finally {
        jobs.forEach((job, index) => job.resolve([`https://cdn.example/image-${index}.png`]));
        await pending;
      }
      expect(target.ai?.status).toBe('success');
      expect(target.ai?.outputs?.map(output => output.clientRequestId))
        .toEqual(Array.from({ length: 6 }, (_, index) => `six-slots:slot:${index + 1}`));
      expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(6);
    },
  );

  it('reaches six native cloud POST boundaries before any returns, independently of per-request count', async () => {
    const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
    vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
    const { target, ctx, updateAi } = fixture();
    const posts = Array.from({ length: 6 }, () => deferred<{ images: string[] }>());
    let submitted = 0;
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === 'generate_cloud_images') return posts[submitted++].promise;
      throw new Error(`Unexpected IPC command: ${command}`);
    });
    const pending = runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'native-six-slots', showResultToast: false });
    try {
      await vi.waitFor(() => expect(submitted).toBe(6));
      expect(vi.mocked(invoke).mock.calls.map(([, args]) => (args as { request: { count: number } }).request.count))
        .toEqual([1, 1, 1, 1, 1, 1]);
    } finally {
      posts.forEach((post, index) => post.resolve({ images: [`https://cdn.example/native-${index}.png`] }));
      await pending;
    }
    expect(target.ai?.status).toBe('success');
    expect(invoke).toHaveBeenCalledTimes(6);
  });

  it('keeps a restored sibling when the original image finishes caching late', async () => {
    const { ctx, target, updateAi } = fixture('gpt-image-2.5', 2);
    vi.mocked(generateCanvasAiProviderImages).mockResolvedValueOnce(['https://cdn.example/first.png'])
      .mockRejectedValueOnce(Object.assign(new Error('pending'), { code: 'IMAGE_TASK_RECOVERY_REQUIRED' }));
    await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'with-cache' });
    const [first, second] = target.ai!.outputs!;
    expect(second.status).toBe('recovery');
    const onCache = vi.mocked(ctx.addGeneratedImagesToDrawer).mock.calls[0][1]?.onOutputCachePatch;
    vi.mocked(invoke).mockResolvedValueOnce({ status: 'succeeded', images: ['https://cdn.example/second.png'] });
    await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi });
    onCache!(first.id, [first.url!], { path: 'first.png' });
    expect(target.ai!.outputs).toMatchObject([
      { id: first.id, status: 'success', path: 'first.png' },
      { id: second.id, status: 'success', clientRequestId: second.clientRequestId, url: 'https://cdn.example/second.png' },
    ]);
    expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(2);
  });

  it('discards active-slot completions after cancellation invalidates the request', async () => {
    const { target, ctx, updateAi } = fixture();
    const gate = deferred<string[]>();
    vi.mocked(generateCanvasAiProviderImages).mockImplementation(() => gate.promise);
    const pending = runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'cancelled-request', showResultToast: false });
    await vi.waitFor(() => expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(6));
    // Deleting the generator is an existing cancellation/invalidation path.
    ctx.canvasItemsRef.current = [];
    const updates = updateAi.mock.calls.length;
    gate.resolve(['https://cdn.example/late.png']);
    expect(await pending).toEqual([]);
    expect(updateAi.mock.calls).toHaveLength(updates);
    expect(ctx.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
    expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(6);
  });

  it.each(['HTTP 429: rate limit exceeded', 'provider_request_failed: upstream error (429): concurrency exceeded',
    'IMAGE_TASK_RECOVERY_REQUIRED: accepted task needs confirmation', 'AMBIGUOUS_SUBMIT: request already sent'])(
    'does not resubmit any of six independent jobs after %s', async message => {
      const { target, ctx, updateAi, prepareInputs } = fixture('gpt-image-2.5', 6, true);
      vi.mocked(generateCanvasAiProviderImages).mockRejectedValue(new Error(message));
      await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'failure-slots', showResultToast: false });
      expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(6);
      expect(new Set(vi.mocked(generateCanvasAiProviderImages).mock.calls.map(([options]) => options.clientRequestId)).size).toBe(6);
      expect(prepareInputs).toHaveBeenCalledTimes(1);
      expect(ctx.addGeneratedImagesToDrawer).not.toHaveBeenCalled();
      if (/IMAGE_TASK_RECOVERY_REQUIRED|AMBIGUOUS_SUBMIT/.test(message)) {
        expect(target.ai?.status).toBe('recovery');
        expect(target.ai?.error).toContain('6 张结果待确认');
        expect(target.ai?.outputs).toMatchObject(Array.from({ length: 6 }, (_, index) => ({
          status: 'recovery', clientRequestId: `failure-slots:slot:${index + 1}`,
        })));
      } else {
        expect(target.ai?.status).toBe('error');
        expect(target.ai?.error).toContain(message);
      }
    },
  );
});
