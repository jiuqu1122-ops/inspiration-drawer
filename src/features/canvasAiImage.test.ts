import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { resolveImageModelCapabilities } from './aiModelCapabilities';

describe('configured Banana3 8K capability', () => {
  it('preserves 8K and exposes it only for routes with explicit server support', () => {
    expect(normalizeCanvasAiImageResolution('8K')).toBe('8k');
    const candidates = [{ source: 'wallet' as const, provider: 'new-api' as const, model: 'gemini-nano-banana-3',
      modelCapabilities: { resolutions: ['2k', '8K'] } }];
    expect(getCanvasAiImageResolutionValuesForCandidates(candidates)).toEqual(['2k', '8k']);
    expect(selectCanvasAiImageCandidatesForResolution(candidates, '8k')).toHaveLength(1);
    expect(selectCanvasAiImageCandidatesForResolution([{ ...candidates[0]!, modelCapabilities: { resolutions: ['2k'] } }], '8k')).toEqual([]);
    expect(() => gptImage2SizeFromAspectRatio('16:9', '8k')).toThrow(/8K/);
  });
});
import {
  CANVAS_AI_IMAGE_TASK_TIMEOUT_MINUTES,
  CANVAS_AI_IMAGE_TASK_TIMEOUT_MS,
  CANVAS_AI_IMAGE_MODEL_MENU_NAMES,
  CANVAS_AI_VIDEO_TASK_TIMEOUT_MINUTES,
  CANVAS_AI_VIDEO_TASK_TIMEOUT_MS,
  CANVAS_AI_PUBLIC_IMAGE_MODEL_NAMES,
  CANVAS_AI_VIDEO_MODEL_OPTIONS,
  NEW_API_SEEDANCE_2_FAST_MODEL,
  NEW_API_SEEDANCE_2_MODEL,
  NEW_API_VIDEO_MODEL_DEFAULT,
  NEW_API_IMAGE_TASK_MAX_WAIT_MS,
  NEW_API_IMAGE_RESPONSE_FORMAT,
  NEW_API_IMAGE_REQUEST_TIMEOUT_SECS,
  buildNewApiVideoPrompt,
  buildCanvasAiIndexedReferencePrompt,
  collectVideoStrings,
  getCloudWalletVideoDeliveredResults,
  selectCloudWalletVideoTaskPayload,
  generateCanvasAiProviderImages,
  generateCanvasAiProviderVideos,
  formatNewApiImageProtocolError,
  getCanvasAiImageModelFamily,
  getCanvasAiImageOutputConcurrency,
  getCanvasAiPublicImageModelPriority,
  getCanvasAiPublicImageModelName,
  getCanvasAiPublicImageModelVariantName,
  getCanvasAiPublicImageModelId,
  getCanvasAiImageResolutionValues,
  getCanvasAiImageResolutionValuesForCandidates,
  getCanvasAiCandidateRequestModel,
  hydrateCanvasAiModelCandidateCapabilities,
  getCanvasAiSlotClientRequestId,
  getCanvasAiVideoReferenceSlotLabels,
  getCanvasAiVideoReferenceSlots,
  getCanvasAiVideoModelCandidates,
  getCanvasAiVideoModelOptionValue,
  getCanvasAiVideoProviderForModel,
  getMiniMaxH3VideoResolutionValues,
  normalizeMiniMaxH3VideoResolution,
  filterCanvasAiVideoModelCandidates,
  isSeedance20VideoModel,
  getCloudWalletImageLookupImages,
  getCloudVideoPollAfterMs,
  getDefaultNewApiImageProtocol,
  getNewApiImageModelDisplayName,
  getNewApiImageModelFamily,
  getNewApiVideoDimensions,
  getNewApiVideoDurationValues,
  getNewApiVideoReferenceLimit,
  getNewApiVideoResolutionValues,
  getMikotoVideoResolutionValues,
  getMikotoVideoDurationValues,
  normalizeMikotoVideoResolution,
  normalizeMikotoVideoDuration,
  getXaisImageModelDisplayName,
  formatNewApiVideoFailureMessage,
  getNewApiVideoTaskState,
  isNewApiVideoResultReady,
  isNewApiVideoSuccessState,
  isNewApiVideoFailureState,
  gptImage2SizeFromAspectRatio,
  isLikelyNewApiVideoModel,
  isNewApiImageProtocolUnsupportedError,
  isHiddenCanvasAiImageModel,
  isCanvasAiPublicImageModel,
  mergeCanvasAiReferenceSourceItems,
  newApiImageRequestParams,
  newApiVideoRequestParams,
  normalizeCanvasAiImageResolution,
  normalizeCanvasAiImageResolutionForModel,
  normalizeCanvasAiImageResolutionForCandidates,
  normalizeCloudWalletImageAspectRatio,
  resolveCloudWalletImageAspectRatio,
  normalizeCloudWalletImageProvider,
  normalizeCloudWalletVideoProvider,
  normalizeNewApiBaseEndpoint,
  normalizeSeedanceVideoAspectRatio,
  normalizeNewApiVideoDurationForModel,
  validateCanvasAiVideoReferences,
  orderCanvasAiReferenceSources,
  reconcileWalletImageCandidates,
  resolveCanvasAiReferenceProvider,
  resolveCanvasAiCandidateInputImages,
  selectCanvasAiImageCandidatesForResolution,
  sortCanvasAiImageCandidatesByChannelPriority,
  shouldRetrySameCanvasAiImageCandidate,
  shouldUseCanvasAiNativeImageBatchRequest,
  getCanvasAiReferencePublicationMaxUrlLength,
  shouldTryNextCanvasAiImageCandidate,
  shouldUsePortableWalletImageReferences,
  normalizeCanvasAiOutputFormat,
  supportsCanvasAiTransparentPng,
  supportsCanvasAiImageResolution,
} from './canvasAiImage';

describe('wallet-only canvas generation entry points', () => {
  const invoke = vi.fn<(command: string, args: unknown) => unknown>();
  const fetch = vi.fn();
  const refs = [
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC',
    'https://reference.example/scene.png',
  ];
  const obsolete = {
    apiKey: 'fixture-only',
    endpoint: 'https://custom.invalid',
    headers: { 'X-Old-Token': 'fixture' },
    providerRuntime: { custom: { apiKey: 'candidate-key', endpoint: 'https://candidate.invalid' } },
  };
  beforeEach(() => {
    invoke.mockReset().mockImplementation(command => { throw new Error(`Unexpected native command: ${command}`); });
    fetch.mockReset().mockRejectedValue(new Error('Unexpected network request'));
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout, crypto: globalThis.crypto });
    vi.stubGlobal('fetch', fetch);
    mockIPC(invoke);
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    clearMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['custom', 'openai-compatible', 'new-api', 'xais-chat', 'mikoto', 'bigmodel', 'minimax'] as const)(
    'rejects a stale %s image/video request before issuing any IPC or preparing candidate references', async provider => {
      const prepare = vi.fn();
      const stale = { ...obsolete, provider, prompt: 'legacy submission', prepareInputImagesForCandidate: prepare,
        providerCandidates: [{ provider, source: 'local' as const, model: 'old' }] };
      for (const cloudWallet of [undefined, false]) {
        await expect(generateCanvasAiProviderImages({ ...stale, cloudWallet })).rejects.toThrow('云钱包');
        await expect(generateCanvasAiProviderVideos({ ...stale, cloudWallet })).rejects.toThrow('云钱包');
      }
      expect(prepare).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

  it('sends image references and a stable request ID to the wallet once, with no personal transport settings', async () => {
    invoke.mockResolvedValueOnce({ images: ['https://result.example/image.png'] });
    const result = await generateCanvasAiProviderImages({ ...obsolete, provider: 'new-api', cloudWallet: true, model: 'public-sku',
      prompt: '  组合参考图  ', clientRequestId: 'stable-image', inputImages: refs, count: 2, aspectRatio: '16:9' });
    expect(result).toEqual(['https://result.example/image.png']);
    expect(invoke).toHaveBeenCalledOnce();
    const [[cmd, data]] = invoke.mock.calls;
    expect(cmd).toBe('generate_cloud_images');
    expect(JSON.parse(JSON.stringify(data)).request).toEqual({
      clientRequestId: 'stable-image', model: 'public-sku', prompt: '组合参考图', inputImages: refs,
      aspectRatio: '16:9', outputFormat: 'jpg', count: 2,
    });
  });

  it('checks the mask capability and base image, then sends the supported edit through the wallet', async () => {
    const base = { provider: 'new-api' as const, cloudWallet: true, prompt: '编辑', maskImage: refs[0] };
    await expect(generateCanvasAiProviderImages({ ...base, inputImages: refs })).rejects.toThrow('未声明支持 Mask');
    const edit = { ...base, imageCapabilities: resolveImageModelCapabilities({ canonical: { supportsMask: true, maxReferenceImages: 1 } }) };
    await expect(generateCanvasAiProviderImages(edit)).rejects.toThrow('基础参考图');
    await expect(generateCanvasAiProviderImages({ ...edit, inputImages: refs, imageCapabilities: { ...edit.imageCapabilities, referenceImageLimit: 0 } }))
      .rejects.toThrow('基础参考图');
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce({ images: ['https://result.example/edit.png'], maskApplied: true });
    await expect(generateCanvasAiProviderImages({ ...edit, inputImages: [refs[1]] })).resolves.toEqual(['https://result.example/edit.png']);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('generate_cloud_images', { request: expect.objectContaining({ inputImages: [refs[1]], maskImage: refs[0] }) });
  });

  it('preserves reference images, video and audio, then polls only the original wallet video task', async () => {
    const video = 'https://reference.example/clip.mp4', audio = 'https://reference.example/sound.wav';
    const delivered = 'https://api.unmind.art/v1/ai/video-results/current.mp4';
    invoke.mockResolvedValueOnce({ results: [{ taskId: 'current', status: 'processing' }] })
      .mockResolvedValueOnce({ task_id: 'current', status: 'succeeded', walletVideoResults: [delivered] });
    const result = generateCanvasAiProviderVideos({ ...obsolete, cloudWallet: true, provider: 'xais-chat', model: 'seedance2',
      clientRequestId: 'stable-video', prompt: '镜头运动', inputMode: 'REF', inputImages: refs, inputVideos: [video], inputAudios: [audio], duration: 5 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toEqual([delivered]);
    const calls = JSON.parse(JSON.stringify(invoke.mock.calls));
    expect(calls).toEqual([
      ['generate_cloud_videos', { request: { clientRequestId: 'stable-video', model: 'seedance2', prompt: '镜头运动', inputImages: refs,
        inputVideos: [video], inputAudios: [audio], aspectRatio: '16:9', inputMode: 'REF', duration: 5, count: 1 } }],
      ['get_cloud_video_status', { taskId: 'current', clientRequestId: 'stable-video' }],
    ]);
  });

  it('never switches a rejected wallet task to a configured local candidate', async () => {
    invoke.mockRejectedValue(new Error('insufficient_credits'));
    const request = { ...obsolete, cloudWallet: true, provider: 'custom' as const, prompt: 'create',
      providerCandidates: [{ source: 'local' as const, provider: 'custom' as const, model: 'local' }] };
    await expect(generateCanvasAiProviderImages(request)).rejects.toThrow('insufficient_credits');
    await expect(generateCanvasAiProviderVideos(request)).rejects.toThrow('insufficient_credits');
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['generate_cloud_images', 'generate_cloud_videos']);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('wallet provider protocol compatibility', () => {
  it('omits newer channel labels from the legacy image request provider field', () => {
    expect(normalizeCloudWalletImageProvider('mikoto')).toBeUndefined();
    expect(normalizeCloudWalletImageProvider('bigmodel')).toBeUndefined();
    expect(normalizeCloudWalletImageProvider('new-api')).toBe('new-api');
  });

  it('preserves the selected video channel provider', () => {
    expect(normalizeCloudWalletVideoProvider('mikoto')).toBe('mikoto');
    expect(normalizeCloudWalletVideoProvider('bigmodel')).toBeUndefined();
    expect(normalizeCloudWalletVideoProvider('xais-chat')).toBe('xais-chat');
  });

  it('submits a wallet catalog SKU instead of its upstream route id', () => {
    expect(getCanvasAiCandidateRequestModel({
      source: 'wallet',
      provider: 'new-api',
      model: 'image2',
      canonicalModelId: 'gpt-image-medium',
    })).toBe('gpt-image-medium');
    expect(getCanvasAiCandidateRequestModel({
      source: 'wallet',
      provider: 'new-api',
      model: 'gpt-image-2',
      canonicalModelId: 'image2',
    })).toBe('image2');
  });

  it('keeps direct/local provider model ids unchanged', () => {
    expect(getCanvasAiCandidateRequestModel({
      source: 'local',
      provider: 'new-api',
      model: 'vendor/gpt-image-2.5-high',
      canonicalModelId: 'gpt-image-medium',
    })).toBe('vendor/gpt-image-2.5-high');
  });

  it.each(['1:1', '4:3', '9:16', '16:9'])('preserves the selected standard ratio when wallet capabilities are stale (%s)', aspectRatio => {
    expect(resolveCloudWalletImageAspectRatio(aspectRatio, {
      source: 'server',
      aspectRatios: ['1:1'],
      aspectRatiosByResolution: { '1k': ['1:1'] },
    }, '1k')).toBe(aspectRatio);
  });

  it('keeps a semantic wallet ratio at 1K even when the catalog advertises exact dimensions', () => {
    expect(resolveCloudWalletImageAspectRatio('16:9', {
      source: 'server',
      aspectRatios: [],
      aspectRatiosByResolution: { '1k': ['1280x720'] },
    }, '1k')).toBe('16:9');
  });
});

describe('cloud wallet video result parsing', () => {
  it('prefers mirrored OSS results without duplicating upstream video URLs', () => {
    expect(collectVideoStrings({
      walletVideoResults: [
        'https://api.unmind.art/v1/ai/video-results/stable-1.mp4',
        'https://api.unmind.art/v1/ai/video-results/stable-2.mp4',
      ],
      upstream: {
        results: [
          'https://upstream.example/video-1.mp4',
          'https://upstream.example/video-2.mp4',
        ],
      },
    })).toEqual([
      'https://api.unmind.art/v1/ai/video-results/stable-1.mp4',
      'https://api.unmind.art/v1/ai/video-results/stable-2.mp4',
    ]);
  });

  it('isolates the current H3 task from failed history and old result URLs', () => {
    const response = {
      status: 'processing',
      walletVideoResults: [
        'https://api.unmind.art/v1/ai/video-results/old.mp4',
      ],
      tasks: [
        {
          task_id: 'old-task',
          status: 'failed',
          errorMessage: 'HTTP 402: H3 积分余额不足 (1008)',
          video_url: 'https://upstream.example/old.mp4',
        },
        {
          task_id: 'current-task',
          status: 'processing',
        },
      ],
    };

    const current = selectCloudWalletVideoTaskPayload(response, 'current-task');
    expect(getNewApiVideoTaskState(current)).toBe('processing');
    expect(collectVideoStrings(current)).toEqual([]);

    const completed = selectCloudWalletVideoTaskPayload({
      tasks: [
        ...response.tasks,
        {
          task_id: 'completed-task',
          status: 'succeeded',
          video_url: 'https://upstream.example/current.mp4',
        },
      ],
    }, 'completed-task');
    expect(getNewApiVideoTaskState(completed)).toBe('succeeded');
    expect(collectVideoStrings(completed)).toEqual(['https://upstream.example/current.mp4']);
  });

  it('keeps a root wallet envelope when the upstream task id is nested', () => {
    expect(getCloudWalletVideoDeliveredResults({
      task_id: 'client-request-1',
      status: 'succeeded',
      upstreamTaskIds: ['upstream-1'],
      walletVideoResults: ['https://api.unmind.art/v1/ai/video-results/stable.mp4'],
    }, 'upstream-1')).toEqual([
      'https://api.unmind.art/v1/ai/video-results/stable.mp4',
    ]);
  });

  it('keeps the server root envelope compatible with the old selector', () => {
    const response = {
      task_id: 'task-1',
      taskId: 'task-1',
      status: 'succeeded',
      walletVideoResults: ['https://api.unmind.art/v1/ai/video-results/current.mp4'],
      upstreamTaskIds: ['task-1'],
      upstream: { task_id: 'task-1', status: 'succeeded', video_url: 'https://provider/current.mp4' },
    };
    const selected = selectCloudWalletVideoTaskPayload(response, 'task-1') as Record<string, unknown>;
    expect(selected.task_id).toBe('task-1');
    expect(selected.status).toBe('succeeded');
    expect(selected.walletVideoResults).toEqual(['https://api.unmind.art/v1/ai/video-results/current.mp4']);
  });

  it('does not treat a task receipt or status endpoint as delivered video', () => {
    expect(getCloudWalletVideoDeliveredResults({
      task_id: 'upstream-1',
      status: 'processing',
      video_url: 'https://api.unmind.art/v1/ai/videos/upstream-1',
    }, 'upstream-1')).toEqual([]);
    expect(getCloudWalletVideoDeliveredResults({
      task_id: 'upstream-1',
      status: 'processing',
      walletVideoResults: ['https://api.unmind.art/v1/ai/video-results/not-ready.mp4'],
    }, 'upstream-1')).toEqual([]);
  });

  it('recovers only the current task from a mixed historical result list', () => {
    expect(getCloudWalletVideoDeliveredResults({
      results: [
        { task_id: 'old', status: 'failed', video_url: 'https://upstream.example/old.mp4' },
        { task_id: 'current', status: 'succeeded', walletVideoResults: ['https://api.unmind.art/v1/ai/video-results/current.mp4'] },
      ],
    }, 'current')).toEqual([
      'https://api.unmind.art/v1/ai/video-results/current.mp4',
    ]);
  });
});

describe('NewAPI image model mapping', () => {
  it('keeps the canvas model menu fixed to the three public image models', () => {
    expect(CANVAS_AI_PUBLIC_IMAGE_MODEL_NAMES).toEqual([
      'Nano Banana Pro',
      'Nano Banana 2',
      'GPT Image 2',
    ]);
    expect(getCanvasAiPublicImageModelId('new-api', 'Nano Banana 2')).toBe('gemini-3.1-flash-image');
    expect(getCanvasAiPublicImageModelId('new-api', 'Nano Banana Pro（稳定高速）'))
      .toBe('gemini-3-pro-image');
    expect(getCanvasAiPublicImageModelId('new-api', 'Nano Banana 2（稳定高速）'))
      .toBe('gemini-3.1-flash-image');
    expect(getCanvasAiPublicImageModelId('xais-chat', 'GPT Image 2')).toBe('Xais Img2_2K');
    expect(getCanvasAiPublicImageModelId('bigmodel', 'Nano Banana Pro')).toBe('gemini-3-pro-image-preview');
    expect(getCanvasAiPublicImageModelId('bigmodel', 'GPT Image 2')).toBe('gpt-image-2');
    expect(CANVAS_AI_IMAGE_MODEL_MENU_NAMES).toEqual([
      'Nano Banana Pro',
      'Nano Banana Pro（稳定高速）',
      'Nano Banana 2',
      'Nano Banana 2（稳定高速）',
      'GPT Image 2',
    ]);
    expect(CANVAS_AI_IMAGE_MODEL_MENU_NAMES).not.toContain('Nano Banana Lite 1K');
    expect(CANVAS_AI_IMAGE_MODEL_MENU_NAMES).not.toContain('GPT Image 2 H');
  });

  it('exposes stable high-speed Banana variants from wallet channel metadata', () => {
    expect(getCanvasAiPublicImageModelVariantName(
      'new-api',
      'gemini-3-pro-image',
      ['IMAGE_NANO_BANANA_PRO_FAST'],
      'Nano Banana Pro 高速',
    )).toBe('Nano Banana Pro（稳定高速）');
    expect(getCanvasAiPublicImageModelVariantName(
      'new-api',
      'gemini-3.1-flash-image',
      [],
      'stable-fast banana 2',
    )).toBe('Nano Banana 2（稳定高速）');
  });

  it.each([
    'gemini-3-pro-image',
    'Gemini3Pro',
    'google/gemini_3_pro_image_preview',
    'models/gemini-3.1-pro-image-preview',
  ])('maps %s to Nano Banana Pro', model => {
    expect(getNewApiImageModelFamily(model)).toBe('nano-banana-pro');
    expect(getNewApiImageModelDisplayName(model)).toBe('Nano Banana Pro');
  });

  it.each([
    'gemini-3.1-flash-image',
    'Gemini31FlashImage',
    'google/gemini_3_1_flash_image_preview',
    'models/gemini-3-flash-image-preview',
  ])('maps %s to Nano Banana 2', model => {
    expect(getNewApiImageModelFamily(model)).toBe('nano-banana-2');
    expect(getNewApiImageModelDisplayName(model)).toBe('Nano Banana 2');
  });

  it.each([
    'gemini-lite-image',
    'GeminiImageLite',
    'google/lite-gemini-3-image-preview',
    'models/gemini_3_flash_image_lite',
  ])('maps %s to Nano Banana Lite 1K', model => {
    expect(getNewApiImageModelFamily(model)).toBe('nano-banana-lite');
    expect(getNewApiImageModelDisplayName(model)).toBe('Nano Banana Lite 1K');
  });

  it('does not relabel unrelated Gemini models', () => {
    expect(getNewApiImageModelFamily('gemini-2.5-flash-image')).toBeNull();
    expect(getNewApiImageModelFamily('gemini-3-image-preview')).toBeNull();
    expect(getNewApiImageModelFamily('gemini-lite-text')).toBeNull();
    expect(getNewApiImageModelFamily('imagen-lite-image')).toBeNull();
    expect(getNewApiImageModelDisplayName('imagen-4')).toBe('imagen-4');
  });

  it('uses a readable GPT Image 2 label without changing its model ID', () => {
    expect(getNewApiImageModelDisplayName('gpt_image_2')).toBe('GPT Image 2');
  });
});

describe('unified wallet image model families', () => {
  it('does not inject generic image-numbering instructions into multi-reference prompts', () => {
    const prompt = '使用图1的脸和图2的服装';

    expect(buildCanvasAiIndexedReferencePrompt(prompt, 2)).toBe(prompt);
  });

  it('does not add numbering instructions to a single-reference request', () => {
    expect(buildCanvasAiIndexedReferencePrompt('保留参考图主体', 1)).toBe('保留参考图主体');
  });

  it('restores attachment order after local and remote references finish in different groups', () => {
    expect(orderCanvasAiReferenceSources(2, [
      [1, 'https://example.com/image-2.webp'],
      [0, 'https://oss.example.com/image-1.png'],
    ])).toEqual([
      'https://oss.example.com/image-1.png',
      'https://example.com/image-2.webp',
    ]);
  });

  it('keeps duplicate sources in separate numbered attachment slots', () => {
    expect(orderCanvasAiReferenceSources(2, [
      [0, 'https://example.com/shared.png'],
      [1, 'https://example.com/shared.png'],
    ])).toEqual([
      'https://example.com/shared.png',
      'https://example.com/shared.png',
    ]);
  });

  it('puts Nano Banana Pro before GPT Image 2 in the unified picker', () => {
    expect(getCanvasAiPublicImageModelPriority('xais-chat', 'Xais Nano Pro_2K'))
      .toBeLessThan(getCanvasAiPublicImageModelPriority('new-api', 'gpt-image-2'));
  });

  it('uses separate concurrent requests when more than one output is requested', () => {
    expect(shouldUseCanvasAiNativeImageBatchRequest('new-api', false, 1)).toBe(true);
    expect(shouldUseCanvasAiNativeImageBatchRequest('new-api', false, 2)).toBe(false);
    expect(shouldUseCanvasAiNativeImageBatchRequest('xais-chat', true, 2)).toBe(false);
    expect(getCanvasAiSlotClientRequestId('request-1', 0, 2)).toBe('request-1:slot:1');
    expect(getCanvasAiSlotClientRequestId('request-1', 1, 2)).toBe('request-1:slot:2');
    expect(getCanvasAiSlotClientRequestId('request-1', 0, 1)).toBe('request-1');
  });

  it('does not impose a GPT Image-specific concurrency cap on independent jobs', () => {
    expect(getCanvasAiImageOutputConcurrency('new-api', 'gpt-image-2', 4)).toBe(4);
    expect(getCanvasAiImageOutputConcurrency('new-api', 'gpt-image-2.5', 4)).toBe(4);
    expect(getCanvasAiImageOutputConcurrency('new-api', 'gpt-image-medium', 4)).toBe(4);
    expect(getCanvasAiImageOutputConcurrency('xais-chat', 'Image2_4K', 4)).toBe(4);
    expect(getCanvasAiImageOutputConcurrency('new-api', 'gpt-image-2.5', 6)).toBe(6);
    expect(getCanvasAiImageOutputConcurrency('xais-chat', 'Image2_4K_H', 12)).toBe(12);
    expect(getCanvasAiImageOutputConcurrency('new-api', 'gpt-image-2.5', 2)).toBe(2);
    expect(getCanvasAiImageOutputConcurrency('new-api', 'gemini-3.1-flash-image', 4)).toBe(4);
  });

  it('uses the runtime provider when an old node retains a different provider', () => {
    expect(resolveCanvasAiReferenceProvider('xais-chat', 'new-api', 'openai-compatible'))
      .toBe('xais-chat');
    expect(resolveCanvasAiReferenceProvider(undefined, 'new-api', 'openai-compatible'))
      .toBe('new-api');
  });

  it('rebuilds stale wallet model and channel pairs from the latest channel snapshot', () => {
    const refreshed = reconcileWalletImageCandidates([
      {
        source: 'wallet',
        provider: 'xais-chat',
        model: 'Xais Nano Pro_2K',
        providerChannelId: 'old-priority',
      },
      {
        source: 'wallet',
        provider: 'new-api',
        model: 'gemini-3-pro-image',
        providerChannelId: 'new-priority',
      },
    ], [
      {
        id: 'new-priority',
        provider: 'XAIS',
        models: ['Xais Nano Pro_4K'],
      },
      {
        id: 'old-priority',
        provider: 'NEW_API',
        models: ['gemini-3-pro-image'],
      },
    ]);

    expect(refreshed).toEqual([
      {
        source: 'wallet',
        provider: 'xais-chat',
        model: 'Xais Nano Pro_4K',
        providerChannelId: 'new-priority',
      },
      {
        source: 'wallet',
        provider: 'new-api',
        model: 'gemini-3-pro-image',
        providerChannelId: 'old-priority',
      },
    ]);
  });

  it('keeps current canvas references missing from a runtime snapshot', () => {
    const currentItems = [
      { id: 'reference', value: 'current reference' },
      { id: 'target', value: 'old target' },
    ];
    const runtimeItems = [
      { id: 'target', value: 'runtime target' },
    ];

    expect(mergeCanvasAiReferenceSourceItems(currentItems, runtimeItems)).toEqual([
      { id: 'reference', value: 'current reference' },
      { id: 'target', value: 'runtime target' },
    ]);
  });

  it('re-prepares reference images for each provider candidate', async () => {
    const candidate = {
      source: 'local' as const,
      provider: 'xais-chat' as const,
      model: 'Xais Nano Pro_2K',
    };
    let preparedFor = '';

    const images = await resolveCanvasAiCandidateInputImages(
      ['data:image/png;base64,old-provider-format'],
      candidate,
      async current => {
        preparedFor = current.provider;
        return ['xais-uploaded-reference.jpg'];
      },
    );

    expect(preparedFor).toBe('xais-chat');
    expect(images).toEqual(['xais-uploaded-reference.jpg']);
  });

  it('uses portable storage references for every wallet image and video request', () => {
    expect(shouldUsePortableWalletImageReferences(true, 'image', 'xais-chat')).toBe(true);
    expect(shouldUsePortableWalletImageReferences(true, 'image', 'new-api')).toBe(true);
    expect(shouldUsePortableWalletImageReferences(true, 'image', 'openai-compatible')).toBe(true);
    expect(shouldUsePortableWalletImageReferences(false, 'image', 'xais-chat')).toBe(false);
    expect(shouldUsePortableWalletImageReferences(true, 'video', 'xais-chat')).toBe(true);
    expect(shouldUsePortableWalletImageReferences(false, 'video', 'xais-chat')).toBe(false);
  });

  it('relaxes the legacy XAIS URL length limit only for wallet-side attachment uploads', () => {
    expect(getCanvasAiReferencePublicationMaxUrlLength(true, 'xais-chat')).toBe(512);
    expect(getCanvasAiReferencePublicationMaxUrlLength(true, 'new-api')).toBe(64);
    expect(getCanvasAiReferencePublicationMaxUrlLength(false, 'xais-chat')).toBe(64);
  });

  it('merges XAIS resolution variants into the public model families', () => {
    expect(getXaisImageModelDisplayName('Xais Nano Pro_2K')).toBe('Nano Banana Pro');
    expect(getXaisImageModelDisplayName('Nano_Banana_Pro_4K_0')).toBe('Nano Banana Pro');
    expect(getXaisImageModelDisplayName('Xais Nano2_4K')).toBe('Nano Banana 2');
    expect(getXaisImageModelDisplayName('Xais img2_1k')).not.toBe('GPT Image 2');
    expect(getXaisImageModelDisplayName('Xais Img2_4K')).toBe('GPT Image 2');
    expect(getXaisImageModelDisplayName('Xais_Img2_2K_H')).toBe('GPT Image 2 H');
  });

  it('removes the dedicated XAIS png model aliases from the model picker', () => {
    expect(isHiddenCanvasAiImageModel('xais-chat', 'Xais Nano Pro_4K_png')).toBe(true);
    expect(isHiddenCanvasAiImageModel('xais-chat', 'Nano_Banana_2_4K_5')).toBe(true);
    expect(isHiddenCanvasAiImageModel('xais-chat', 'Xais Nano Pro_4K')).toBe(false);
  });

  it('only exposes unified public image names in the image model picker', () => {
    expect(getCanvasAiPublicImageModelName('new-api', 'gemini-3-pro-image')).toBe('Nano Banana Pro');
    expect(getCanvasAiPublicImageModelName('xais-chat', 'Xais Img2_4K')).toBe('GPT Image 2');
    expect(isCanvasAiPublicImageModel('new-api', 'seedance-2.0')).toBe(false);
    expect(isCanvasAiPublicImageModel('new-api', 'raw-upstream-model-id')).toBe(false);
    expect(isCanvasAiPublicImageModel('xais-chat', 'Xais Nano Pro_4K_png')).toBe(false);
    expect(isCanvasAiPublicImageModel('xais-chat', 'Xais Nano2_2K')).toBe(true);
  });

  it('allows transparent PNG only for Image2 models', () => {
    expect(supportsCanvasAiTransparentPng('new-api', 'gpt-image-2')).toBe(true);
    expect(supportsCanvasAiTransparentPng('xais-chat', 'Xais Img2_2K')).toBe(true);
    expect(supportsCanvasAiTransparentPng('new-api', 'gemini-3-pro-image')).toBe(false);
    expect(normalizeCanvasAiOutputFormat('new-api', 'gemini-3-pro-image', 'png')).toBe('jpg');
    expect(normalizeCanvasAiOutputFormat('new-api', 'gpt-image-2', 'png')).toBe('png');
  });

  it('exposes the expected clarity choices for each unified family', () => {
    expect(getCanvasAiImageResolutionValues('xais-chat', 'Xais Nano Pro_2K')).toEqual(['2k', '4k']);
    expect(getCanvasAiImageResolutionValues('xais-chat', 'Xais Nano2_4K')).toEqual(['2k', '4k']);
    expect(getCanvasAiImageResolutionValues('xais-chat', 'Xais img2_1k')).toEqual([]);
    expect(getCanvasAiImageResolutionValues('xais-chat', 'Xais_Img2_2K_H')).toEqual(['2k', '4k']);
    expect(normalizeCanvasAiImageResolutionForModel('xais-chat', 'Xais Nano Pro_2K', '1k')).toBe('2k');
  });

  it('keeps channel priority while selecting the XAIS model matching clarity', () => {
    const candidates = [
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'primary', model: 'Xais Nano Pro_2K' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'primary', model: 'Xais Nano Pro_4K' },
      { source: 'wallet' as const, provider: 'new-api' as const, providerChannelId: 'fallback', model: 'gemini-3-pro-image' },
    ];
    expect(selectCanvasAiImageCandidatesForResolution(candidates, '4k')).toEqual([
      expect.objectContaining({ providerChannelId: 'primary', model: 'Xais Nano Pro_4K' }),
      expect.objectContaining({ providerChannelId: 'fallback', model: 'gemini-3-pro-image' }),
    ]);
  });

  it('keeps NewAPI first when its channel priority is higher than XAIS', () => {
    const candidates = [
      { source: 'wallet' as const, provider: 'new-api' as const, providerChannelId: 'primary', model: 'gemini-3-pro-image' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'fallback', model: 'Xais Nano Pro_2K' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'fallback', model: 'Xais Nano Pro_4K' },
    ];
    expect(selectCanvasAiImageCandidatesForResolution(candidates, '4k')).toEqual([
      expect.objectContaining({ providerChannelId: 'primary', model: 'gemini-3-pro-image' }),
      expect.objectContaining({ providerChannelId: 'fallback', model: 'Xais Nano Pro_4K' }),
    ]);
  });

  it('applies the latest server channel priority to cached node candidates', () => {
    const candidates = [
      { source: 'wallet' as const, provider: 'new-api' as const, providerChannelId: 'old-first', model: 'gemini-3-pro-image' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'new-first', model: 'Xais Nano Pro_2K' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'new-first', model: 'Xais Nano Pro_4K' },
    ];
    expect(sortCanvasAiImageCandidatesByChannelPriority(candidates, ['new-first', 'old-first']))
      .toEqual([
        expect.objectContaining({ providerChannelId: 'new-first', model: 'Xais Nano Pro_2K' }),
        expect.objectContaining({ providerChannelId: 'new-first', model: 'Xais Nano Pro_4K' }),
        expect.objectContaining({ providerChannelId: 'old-first', model: 'gemini-3-pro-image' }),
      ]);
  });

  it('preserves Mikoto wallet channels when refreshing candidate routes', () => {
    const candidates = [{
      source: 'wallet' as const,
      provider: 'mikoto' as const,
      providerChannelId: 'mikoto-image2',
      model: 'gpt-image-2',
    }];
    expect(reconcileWalletImageCandidates(candidates, [{
      id: 'mikoto-image2',
      provider: 'MIKOTO',
      models: ['gpt-image-2'],
    }])).toEqual(candidates);
  });

  it('keeps Mikoto native Gemini Banana models visible to the canvas', () => {
    const candidates = [{
      source: 'wallet' as const,
      provider: 'mikoto' as const,
      providerChannelId: 'mikoto-banana',
      model: 'gemini-3-pro-image-preview',
    }];
    expect(reconcileWalletImageCandidates(candidates, [{
      id: 'mikoto-banana',
      provider: 'MIKOTO',
      models: ['gemini-3-pro-image-preview'],
    }])).toEqual(candidates);
  });

  it('preserves Bigmodel Gemini wallet channels when refreshing candidate routes', () => {
    const candidates = [{
      source: 'wallet' as const,
      provider: 'bigmodel' as const,
      providerChannelId: 'bigmodel-banana-pro',
      model: 'gemini-3-pro-image-preview',
    }];
    expect(reconcileWalletImageCandidates(candidates, [{
      id: 'bigmodel-banana-pro',
      provider: 'BIGMODEL',
      models: ['gemini-3-pro-image-preview'],
    }])).toEqual(candidates);
  });

  it('keeps a selected stable high-speed Banana route scoped to high-speed channels', () => {
    const candidates = [{
      source: 'wallet' as const,
      provider: 'new-api' as const,
      providerChannelId: 'banana-pro-fast',
      providerChannelName: 'Nano Banana Pro 高速',
      model: 'gemini-3-pro-image',
      capabilities: ['IMAGE_NANO_BANANA_PRO_FAST'],
    }];
    expect(reconcileWalletImageCandidates(candidates, [
      {
        id: 'banana-pro-normal',
        name: 'Nano Banana Pro 稳定',
        provider: 'NEW_API',
        models: ['gemini-3-pro-image'],
        capabilities: ['IMAGE_NANO_BANANA_PRO'],
      },
      {
        id: 'banana-pro-fast',
        name: 'Nano Banana Pro 高速',
        provider: 'NEW_API',
        models: ['gemini-3-pro-image'],
        capabilities: ['IMAGE_NANO_BANANA_PRO_FAST'],
      },
    ])).toEqual([expect.objectContaining({ providerChannelId: 'banana-pro-fast' })]);
  });

  it('keeps Bigmodel Banana Pro and Image2 models on the same wallet channel', () => {
    const candidates = [
      {
        source: 'wallet' as const,
        provider: 'bigmodel' as const,
        providerChannelId: 'bigmodel-main',
        model: 'gemini-3-pro-image-preview',
      },
      {
        source: 'wallet' as const,
        provider: 'bigmodel' as const,
        providerChannelId: 'bigmodel-main',
        model: 'gpt-image-2',
      },
    ];
    expect(reconcileWalletImageCandidates(candidates, [{
      id: 'bigmodel-main',
      provider: 'BIGMODEL',
      models: ['gemini-3-pro-image-preview', 'gpt-image-2'],
      capabilities: ['IMAGE', 'IMAGE_NANO_BANANA_PRO'],
    }])).toEqual(candidates.map(candidate => ({
      ...candidate,
      capabilities: ['IMAGE', 'IMAGE_NANO_BANANA_PRO'],
    })));
  });

  it('skips Image2 channels that only advertise the 1K capability for higher resolutions', () => {
    const candidates = [
      {
        source: 'wallet' as const,
        provider: 'mikoto' as const,
        providerChannelId: 'mikoto-1k',
        model: 'gpt-image-2',
        capabilities: ['IMAGE_GPT_1K'],
      },
      {
        source: 'wallet' as const,
        provider: 'new-api' as const,
        providerChannelId: 'new-api-full',
        model: 'gpt-image-2',
        capabilities: ['IMAGE_GPT'],
      },
    ];
    expect(selectCanvasAiImageCandidatesForResolution(candidates, '1k'))
      .toEqual([expect.objectContaining({ providerChannelId: 'mikoto-1k' })]);
    expect(selectCanvasAiImageCandidatesForResolution(candidates, '4k'))
      .toEqual([expect.objectContaining({ providerChannelId: 'new-api-full' })]);
  });

  it('routes the dual Banana 2K channel to both public models at 2K only', () => {
    const proCandidates = [
      {
        source: 'wallet' as const,
        provider: 'bigmodel' as const,
        providerChannelId: 'bigmodel-dual-2k',
        model: 'gemini-3-pro-image-preview',
        capabilities: ['IMAGE_NANO_BANANA_DUAL_2K'],
      },
      {
        source: 'wallet' as const,
        provider: 'new-api' as const,
        providerChannelId: 'new-api-full',
        model: 'gemini-3-pro-image',
        capabilities: ['IMAGE_NANO_BANANA_PRO'],
      },
    ];
    const banana2Candidates = [{
      source: 'wallet' as const,
      provider: 'bigmodel' as const,
      providerChannelId: 'bigmodel-dual-2k',
      model: 'gemini-3.1-flash-image-preview',
      capabilities: ['IMAGE_NANO_BANANA_DUAL_2K'],
    }];
    expect(selectCanvasAiImageCandidatesForResolution(proCandidates, '2k'))
      .toEqual(expect.arrayContaining([expect.objectContaining({ providerChannelId: 'bigmodel-dual-2k' })]));
    expect(selectCanvasAiImageCandidatesForResolution(banana2Candidates, '2k'))
      .toEqual([expect.objectContaining({ providerChannelId: 'bigmodel-dual-2k' })]);
    expect(selectCanvasAiImageCandidatesForResolution(proCandidates, '1k')).toEqual([]);
    expect(selectCanvasAiImageCandidatesForResolution(proCandidates, '4k'))
      .toEqual([expect.objectContaining({ providerChannelId: 'new-api-full' })]);
    expect(getCanvasAiImageResolutionValuesForCandidates(proCandidates)).toEqual(['2k', '4k']);
    expect(normalizeCanvasAiImageResolutionForCandidates(banana2Candidates, '4k')).toBe('2k');
  });

  it('rehydrates dedicated dual 2K capabilities for legacy node candidates', () => {
    const candidates = [{
      source: 'wallet' as const,
      provider: 'bigmodel' as const,
      providerChannelId: 'banana-dual-2k',
      model: 'gemini-3-pro-image-preview',
    }];
    const hydrated = hydrateCanvasAiModelCandidateCapabilities(candidates, [{
      id: 'banana-dual-2k',
      capabilities: ['IMAGE_NANO_BANANA_DUAL_2K'],
    }]);
    expect(getCanvasAiImageResolutionValuesForCandidates(hydrated)).toEqual(['2k']);
    expect(normalizeCanvasAiImageResolutionForCandidates(hydrated, '4k')).toBe('2k');
  });

  it('only fails over after an explicit rejection', () => {
    expect(shouldTryNextCanvasAiImageCandidate(new Error('HTTP 429: rate limit exceeded'))).toBe(false);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('cloud_rate_limited: too many requests'))).toBe(false);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('status_code=400, invalid reference image'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('HTTP 402: insufficient_credits'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('provider_unavailable'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('provider_model_family_mismatch: selected model does not match channel family'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('上游算力紧张，请稍后再试'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('service overloaded: no available worker'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('status_code=500, operation copy failed: source path does not exist'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('status_code=500, Provided image is not valid'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('status_code=500, internal server error'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('HTTP 502: upstream provider failed'))).toBe(true);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('channel returned no image data'))).toBe(false);
    expect(shouldTryNextCanvasAiImageCandidate(new Error('request timed out after upstream accepted it'))).toBe(false);
  });

  it('retries a temporarily busy preferred channel before falling back', () => {
    expect(shouldRetrySameCanvasAiImageCandidate(new Error('HTTP 429: rate limit exceeded'))).toBe(false);
    expect(shouldRetrySameCanvasAiImageCandidate(new Error('provider_request_failed: Upstream request failed (429): concurrency exceeded'))).toBe(false);
    expect(shouldRetrySameCanvasAiImageCandidate(new Error('status_code=503, service unavailable'))).toBe(true);
    expect(shouldRetrySameCanvasAiImageCandidate(new Error('上游算力紧张，请稍后再试'))).toBe(true);
    expect(shouldRetrySameCanvasAiImageCandidate(new Error('上游并发数超过限制，请稍后再试'))).toBe(true);
    expect(shouldRetrySameCanvasAiImageCandidate(new Error('HTTP 402: insufficient credits'))).toBe(false);
    expect(shouldRetrySameCanvasAiImageCandidate(new Error('request timed out after upstream accepted it'))).toBe(false);
  });

  it('routes GPT Image 2 and GPT Image 2 H to their matching XAIS clarity variants', () => {
    const standard = [
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'xais', model: 'Xais Img2_2K' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'xais', model: 'Xais Img2_4K' },
      { source: 'wallet' as const, provider: 'new-api' as const, providerChannelId: 'newapi', model: 'gpt-image-2' },
    ];
    expect(selectCanvasAiImageCandidatesForResolution(standard, '1k'))
      .toContainEqual(expect.objectContaining({ provider: 'new-api', model: 'gpt-image-2' }));
    expect(selectCanvasAiImageCandidatesForResolution(standard, '4k')[0]?.model).toBe('Xais Img2_4K');

    const highQuality = [
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'xais-h', model: 'Xais Img2_2K(高画质)' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, providerChannelId: 'xais-h', model: 'Xais Img2_4K(高画质)' },
    ];
    expect(selectCanvasAiImageCandidatesForResolution(highQuality, '4k')[0]?.model)
      .toBe('Xais Img2_4K(高画质)');
  });

  it('recognizes the shared family without changing provider-specific model IDs', () => {
    expect(getCanvasAiImageModelFamily('new-api', 'gemini-3-pro-image')).toBe('nano-banana-pro');
    expect(getCanvasAiImageModelFamily('xais-chat', 'Image2_2K')).toBe('gpt-image-2');
  });
});

describe('cloud wallet image recovery', () => {
  it('only treats a terminal lookup with usable image URLs as success', () => {
    expect(getCloudWalletImageLookupImages({
      status: 'processing',
      images: ['https://example.com/pending.png'],
    })).toEqual([]);
    expect(getCloudWalletImageLookupImages({
      status: 'succeeded',
      images: [' https://example.com/result.png ', 'https://example.com/result.png', ''],
    })).toEqual(['https://example.com/result.png']);
    expect(getCloudWalletImageLookupImages({
      status: 'failed',
      images: ['https://example.com/failed.png'],
    })).toEqual(['https://example.com/failed.png']);
    expect(getCloudWalletImageLookupImages({
      status: 'processing',
      images: ['https://example.com/partial.png'],
    })).toEqual([]);
  });
});

describe('image resolution routing', () => {
  it('enables 2K/4K for NewAPI Gemini image families and GPT Image 2', () => {
    expect(supportsCanvasAiImageResolution('new-api', 'gemini-3-pro-image')).toBe(true);
    expect(supportsCanvasAiImageResolution('new-api', 'gemini-3.1-flash-image')).toBe(true);
    expect(supportsCanvasAiImageResolution('new-api', 'gpt-image-2')).toBe(true);
    expect(supportsCanvasAiImageResolution('custom', 'gpt_image_2_guan')).toBe(true);
    expect(supportsCanvasAiImageResolution('openai-compatible', 'gptimage2')).toBe(true);
    expect(supportsCanvasAiImageResolution('new-api', 'image2')).toBe(true);
    expect(getCanvasAiImageResolutionValues('new-api', 'image2')).toEqual(['1k', '2k', '4k']);
    expect(getCanvasAiImageResolutionValues('new-api', 'gpt-image-medium')).toEqual(['1k', '2k', '4k']);
    expect(getCanvasAiImageModelFamily('bigmodel', 'gemini-3-pro-image-preview')).toBe('nano-banana-pro');
    expect(getCanvasAiImageModelFamily('mikoto', 'gemini-3-pro-image-preview')).toBe('nano-banana-pro');
    expect(getCanvasAiImageModelFamily('mikoto', 'gemini-3.1-flash-image-preview')).toBe('nano-banana-2');
    expect(getCanvasAiImageModelFamily('bigmodel', 'gpt-image-2')).toBe('gpt-image-2');
    expect(getCanvasAiImageModelFamily('bigmodel', 'gpt_image_2')).toBe('gpt-image-2');
  });

  it('enables clarity routing for XAIS families and leaves unrelated models unchanged', () => {
    expect(supportsCanvasAiImageResolution('xais-chat', 'Xais Nano Pro_2K')).toBe(true);
    expect(supportsCanvasAiImageResolution('xais-chat', 'Xais img2_1k')).toBe(false);
    expect(supportsCanvasAiImageResolution('xais-chat', 'gpt-image-2')).toBe(true);
    expect(supportsCanvasAiImageResolution('new-api', 'gpt-image-1')).toBe(false);
    expect(supportsCanvasAiImageResolution('new-api', 'gemini-lite-image')).toBe(false);
    expect(supportsCanvasAiImageResolution('mikoto', 'gpt-image-2', ['IMAGE_GPT_1K'])).toBe(true);
    expect(getCanvasAiImageResolutionValues('mikoto', 'gpt-image-2', ['IMAGE_GPT_1K'])).toEqual(['1k']);
    expect(getCanvasAiImageResolutionValues('new-api', 'gpt-image-2.5', ['IMAGE_GPT']))
      .toEqual(['2k', '4k']);
    expect(normalizeCanvasAiImageResolutionForModel('mikoto', 'gpt-image-2', '4k', ['IMAGE_GPT_1K'])).toBe('1k');
    expect(getCanvasAiImageResolutionValuesForCandidates([
      {
        source: 'wallet',
        provider: 'new-api',
        model: 'gpt-image-2.5',
        capabilities: ['IMAGE_GPT_1K'],
      },
      {
        source: 'wallet',
        provider: 'new-api',
        model: 'gpt-image-2.5',
        capabilities: ['IMAGE_GPT'],
      },
    ])).toEqual(['1k', '2k', '4k']);
    expect(getCanvasAiImageResolutionValuesForCandidates([
      {
        source: 'wallet',
        provider: 'new-api',
        model: 'unknown-upstream-name',
        canonicalModelId: 'gpt-image-medium',
      },
    ])).toEqual(['1k', '2k', '4k']);
  });

  it('uses Mikoto-specific Kling duration choices', () => {
    expect(getMikotoVideoDurationValues('kling-video')).toEqual([5, 10, 15]);
    expect(normalizeMikotoVideoDuration('kling-video', 4)).toBe(5);
    expect(normalizeMikotoVideoDuration('seedance2', 4)).toBe(4);
  });

  it('exposes the dual Banana channel at 2K for Pro and Banana 2', () => {
    const pro = 'gemini-3-pro-image-preview';
    const banana2 = 'gemini-3.1-flash-image-preview';
    expect(getCanvasAiImageResolutionValues('bigmodel', pro, ['IMAGE_NANO_BANANA_DUAL_2K']))
      .toEqual(['2k']);
    expect(getCanvasAiImageResolutionValues('bigmodel', banana2, ['IMAGE_NANO_BANANA_DUAL_2K']))
      .toEqual(['2k']);
    expect(normalizeCanvasAiImageResolutionForModel(
      'bigmodel', pro, '4k', ['IMAGE_NANO_BANANA_DUAL_2K'],
    )).toBe('2k');
    expect(getCanvasAiImageResolutionValues(
      'bigmodel', pro, ['IMAGE_NANO_BANANA_DUAL_2K', 'IMAGE_NANO_BANANA_PRO'],
    )).toEqual(['2k', '4k']);
    expect(getCanvasAiImageResolutionValues('bigmodel', pro, ['IMAGE_NANO_BANANA_PRO_1K']))
      .toEqual(['2k']);
    expect(getCanvasAiImageResolutionValues('bigmodel', pro, ['IMAGE_NANO_BANANA_PRO']))
      .toEqual(['2k', '4k']);
  });

  it('exposes 2K and 4K for both stable fast Banana channels', () => {
    expect(getCanvasAiImageResolutionValues(
      'new-api',
      'gemini-3-pro-image',
      ['IMAGE_NANO_BANANA_PRO_FAST'],
    )).toEqual(['2k', '4k']);
    expect(getCanvasAiImageResolutionValues(
      'new-api',
      'gemini-3.1-flash-image',
      ['IMAGE_NANO_BANANA_2_FAST'],
    )).toEqual(['2k', '4k']);
  });

  it('normalizes resolution casing and calculates GPT Image 2 sizes', () => {
    expect(normalizeCanvasAiImageResolution('1K')).toBe('1k');
    expect(normalizeCanvasAiImageResolution('4K')).toBe('4k');
    expect(normalizeCanvasAiImageResolution(undefined)).toBe('2k');
    expect(gptImage2SizeFromAspectRatio('16:9', '1K')).toBe('1280x720');
    expect(gptImage2SizeFromAspectRatio('16:9', '2K')).toBe('2048x1152');
    expect(gptImage2SizeFromAspectRatio('3:4', '4K')).toBe('2400x3200');
    expect(gptImage2SizeFromAspectRatio('2064x1376', '2K')).toBe('2064x1376');
    expect(gptImage2SizeFromAspectRatio('3520x2352', '4K')).toBe('3520x2352');
    expect(newApiImageRequestParams('gpt-image-2.5', 1, '3520x2352', '4K')).toMatchObject({
      size: '3520x2352',
      quality: 'medium',
    });
    expect(newApiImageRequestParams('gpt-image-medium', 1, '2048x1152', '2K')).toMatchObject({
      size: '2048x1152',
      quality: 'medium',
    });
  });

  it('converts GPT Image 2 dimension options into wallet aspect ratios', () => {
    expect(normalizeCloudWalletImageAspectRatio('2048x1152')).toBe('16:9');
    expect(normalizeCloudWalletImageAspectRatio('1152×2048')).toBe('9:16');
    expect(normalizeCloudWalletImageAspectRatio('2048x2048')).toBe('1:1');
    expect(normalizeCloudWalletImageAspectRatio('1536x2048')).toBe('3:4');
    expect(normalizeCloudWalletImageAspectRatio('2048x1536')).toBe('4:3');
  });

  it('adds size and quality for mapped NewAPI models', () => {
    expect(newApiImageRequestParams('gemini-3-pro-image', 2, '16:9', '2K')).toEqual({
      n: 2,
      aspect_ratio: '16:9',
      output_resolution: '2K',
      image_size: '2K',
    });
    expect(newApiImageRequestParams('gemini-3.1-flash-image-preview', 1, '3:4', '4K')).toEqual({
      n: 1,
      aspect_ratio: '3:4',
      output_resolution: '4K',
      image_size: '4K',
    });
    expect(newApiImageRequestParams('gpt_image_2', 1, '9:16', '4k')).toEqual({
      n: 1,
      size: '2160x3840',
      aspect_ratio: '9:16',
      quality: 'medium',
    });
    expect(newApiImageRequestParams('gpt-image-2', 1, '1:1', '2K', 'png')).toEqual({
      n: 1,
      size: '2048x2048',
      aspect_ratio: '1:1',
      quality: 'medium',
      output_format: 'png',
      background: 'transparent',
    });
    expect(newApiImageRequestParams('gpt-image-2', 1, '3520x2352', '4K')).toEqual({
      n: 1,
      size: '3520x2352',
      quality: 'medium',
    });
  });

  it('keeps legacy NewAPI image request parameters unchanged', () => {
    expect(newApiImageRequestParams('gpt-image-1', 1, '16:9', '4K')).toEqual({
      n: 1,
      size: '1792x1024',
      aspect_ratio: '16:9',
    });
  });

  it('keeps Nano Banana Lite at the normal 1K path without quality controls', () => {
    expect(newApiImageRequestParams('models/gemini_3_flash_image_lite', 1, '16:9', '4K')).toEqual({
      n: 1,
      size: '1792x1024',
      aspect_ratio: '16:9',
    });
  });
});

describe('NewAPI image protocol errors', () => {
  it('prefers URL responses so large 2K/4K payloads can cache in the background', () => {
    expect(NEW_API_IMAGE_RESPONSE_FORMAT).toBe('url');
  });

  it('keeps every image task timeout aligned at fifteen minutes', () => {
    expect(CANVAS_AI_IMAGE_TASK_TIMEOUT_MINUTES).toBe(15);
    expect(CANVAS_AI_IMAGE_TASK_TIMEOUT_MS).toBe(15 * 60 * 1000);
    expect(NEW_API_IMAGE_REQUEST_TIMEOUT_SECS).toBe(15 * 60);
    expect(NEW_API_IMAGE_TASK_MAX_WAIT_MS).toBe(15 * 60 * 1000);
  });

  it('routes NewAPI text-to-image and image edits through the current image endpoints', () => {
    expect(getDefaultNewApiImageProtocol('gemini-3.1-flash-image', true)).toBe('images_edits');
    expect(getDefaultNewApiImageProtocol('gpt-image-2', true)).toBe('images_edits');
    expect(getDefaultNewApiImageProtocol('gpt-image-2', false)).toBe('images_generations');
    expect(getDefaultNewApiImageProtocol('custom-image-model', false)).toBe('images_generations');
  });

  it.each([
    'AI request failed: HTTP 404: route not found',
    'HTTP 405 method not allowed',
    'status code: 501 endpoint not implemented',
    '当前服务不支持该接口',
  ])('recognizes an unsupported configured endpoint: %s', message => {
    expect(isNewApiImageProtocolUnsupportedError(new Error(message))).toBe(true);
  });

  it('shows a concise upstream message for transient server failures', () => {
    expect(formatNewApiImageProtocolError('chat_completions', new Error('HTTP 502 bad gateway')))
      .toBe('上游渠道暂时不可用（chat/completions，HTTP 502），请稍后手动重试。');
  });


});

describe('NewAPI video routing', () => {
  it('uses a bounded total timeout for image and video generator nodes', () => {
    expect(CANVAS_AI_VIDEO_TASK_TIMEOUT_MINUTES).toBe(30);
    expect(CANVAS_AI_VIDEO_TASK_TIMEOUT_MS).toBe(30 * 60 * 1000);
  });

  it('recognizes nested terminal failure states from provider status payloads', () => {
    expect(getNewApiVideoTaskState({
      status: 'processing',
      payload: { job: { taskStatus: 'FAILED', errorMessage: 'upstream rejected' } },
    })).toBe('failed');
    expect(isNewApiVideoFailureState('task_failed')).toBe(true);
    expect(isNewApiVideoFailureState('timed-out')).toBe(true);
    expect(formatNewApiVideoFailureMessage('upstream model overloaded')).toBe('upstream model overloaded');
  });

  it('limits Mikoto Seedance resolutions by the public model family', () => {
    expect(getMikotoVideoResolutionValues('seedance2')).toEqual(['720p', '1080p']);
    expect(getMikotoVideoResolutionValues('seedance2fast')).toEqual(['480p', '720p']);
    expect(normalizeMikotoVideoResolution('seedance2fast', '1080p')).toBe('480p');
    expect(normalizeMikotoVideoResolution('seedance2', '480p')).toBe('720p');
  });

  it('exposes one fixed video model list and resolves its underlying provider', () => {
    expect(NEW_API_VIDEO_MODEL_DEFAULT).toBe('veo-3.1');
    expect(CANVAS_AI_VIDEO_MODEL_OPTIONS.map(option => option.value)).toEqual([
      'seedance2',
      'seedance2fast',
      'sora-2',
      'veo-3.1',
      'veo-3.1-fast',
      'kling-video',
      'kling-omni-video',
      'MiniMax-H3',
    ]);
    expect(getCanvasAiVideoProviderForModel('seedance2')).toBe('xais-chat');
    expect(getCanvasAiVideoProviderForModel('seedance2.0')).toBe('xais-chat');
    expect(getCanvasAiVideoModelOptionValue('seedance2.0')).toBe('seedance2');
    expect(isSeedance20VideoModel('seedance2.0')).toBe(true);
    expect(isSeedance20VideoModel('SourceMix2.0-fast')).toBe(true);
    expect(getCanvasAiVideoProviderForModel(NEW_API_SEEDANCE_2_MODEL)).toBe('new-api');
    expect(getCanvasAiVideoProviderForModel(NEW_API_SEEDANCE_2_FAST_MODEL)).toBe('new-api');
    expect(getCanvasAiVideoProviderForModel('veo-3.1-fast')).toBe('new-api');
    expect(getCanvasAiVideoProviderForModel('MiniMax-H3')).toBe('minimax');
    expect(getCanvasAiVideoModelOptionValue('MiniMax H3')).toBe('MiniMax-H3');
    expect(getCanvasAiVideoModelCandidates('MiniMax-H3', 'wallet')).toEqual([
      { source: 'wallet', provider: 'minimax', model: 'MiniMax-H3' },
    ]);
    expect(getCanvasAiVideoModelCandidates('MiniMax-H3', 'wallet', undefined, [
      { id: 'minimax-h3', provider: 'MINIMAX', capabilities: ['VIDEO_MINIMAX'] },
    ])).toEqual([
      expect.objectContaining({ provider: 'minimax', model: 'MiniMax-H3', providerChannelId: 'minimax-h3' }),
    ]);
    expect(getCanvasAiVideoModelCandidates('MiniMax-H3', 'wallet', undefined, [
      { id: 'wrong-channel', provider: 'NEW_API', models: ['MiniMax-H3'], capabilities: ['VIDEO'] },
      { id: 'minimax-h3', provider: 'MINIMAX', models: ['MiniMax-H3'], capabilities: ['VIDEO_MINIMAX'] },
    ])).toEqual([
      expect.objectContaining({ provider: 'minimax', providerChannelId: 'minimax-h3' }),
    ]);
    expect(getCanvasAiVideoModelOptionValue('seedance2')).toBe('seedance2');
    expect(getCanvasAiVideoModelCandidates('seedance2', 'wallet')).toEqual([
      { source: 'wallet', provider: 'new-api', model: 'SourceMix2.0' },
      { source: 'wallet', provider: 'xais-chat', model: 'seedance2' },
    ]);
    expect(getCanvasAiVideoModelCandidates('seedance2', 'wallet', 'mikoto')).toEqual([
      { source: 'wallet', provider: 'mikoto', model: 'seedance2' },
    ]);
    expect(getCanvasAiVideoModelCandidates('seedance2', 'wallet', 'mikoto', [
      { id: 'mikoto-sd2', provider: 'MIKOTO', capabilities: ['VIDEO'] },
      { id: 'source-mix', provider: 'NEW_API', capabilities: ['VIDEO'] },
    ])).toEqual([
      {
        source: 'wallet', provider: 'mikoto', model: 'seedance2',
        providerChannelId: 'mikoto-sd2', capabilities: ['VIDEO'],
      },
      {
        source: 'wallet', provider: 'new-api', model: 'SourceMix2.0',
        providerChannelId: 'source-mix', capabilities: ['VIDEO'],
      },
    ]);
    expect(getCanvasAiVideoModelCandidates('kling-video', 'wallet', 'mikoto', [
      { id: 'mikoto-kling', provider: 'MIKOTO', models: ['kling-video'], capabilities: ['VIDEO'] },
      { id: 'source-mix', provider: 'NEW_API', models: ['SourceMix2.0'], capabilities: ['VIDEO'] },
    ])).toEqual([
      expect.objectContaining({ provider: 'mikoto', model: 'kling-video', providerChannelId: 'mikoto-kling' }),
    ]);
    expect(getCanvasAiVideoModelCandidates('veo-3.1', 'wallet', 'new-api', [
      { id: 'mikoto-kling', provider: 'MIKOTO', models: ['kling-video'], capabilities: ['VIDEO'] },
      { id: 'veo-channel', provider: 'NEW_API', models: ['veo-3.1'], capabilities: ['VIDEO'] },
    ])).toEqual([
      expect.objectContaining({ provider: 'new-api', model: 'veo-3.1', providerChannelId: 'veo-channel' }),
    ]);
  });

  it('filters persisted video candidates by the selected public model and provider', () => {
    const staleCandidates = [
      { source: 'wallet' as const, provider: 'new-api' as const, model: 'veo-3.1', providerChannelId: 'veo' },
      { source: 'wallet' as const, provider: 'xais-chat' as const, model: 'seedance2', providerChannelId: 'seedance' },
      { source: 'wallet' as const, provider: 'minimax' as const, model: 'MiniMax-H3', providerChannelId: 'minimax' },
    ];
    expect(filterCanvasAiVideoModelCandidates('MiniMax H3', staleCandidates)).toEqual([
      staleCandidates[2],
    ]);
    expect(filterCanvasAiVideoModelCandidates('seedance2', staleCandidates)).toEqual([
      staleCandidates[1],
    ]);
    expect(filterCanvasAiVideoModelCandidates('veo-3.1', staleCandidates)).toEqual([
      staleCandidates[0],
    ]);
  });

  it('uses MiniMax H3 native resolution labels in the video control', () => {
    expect(getMiniMaxH3VideoResolutionValues()).toEqual(['768P', '2K']);
    expect(normalizeMiniMaxH3VideoResolution('720p')).toBe('768P');
    expect(normalizeMiniMaxH3VideoResolution('1080p')).toBe('2K');
    expect(normalizeMiniMaxH3VideoResolution('2K')).toBe('2K');
  });

  it('does not accept media from a still-processing task response', () => {
    const oldResult = { status: 'processing', video_url: 'https://example.com/old.mp4' };
    expect(isNewApiVideoSuccessState('processing')).toBe(false);
    expect(isNewApiVideoResultReady(oldResult)).toBe(false);
    expect(isNewApiVideoResultReady({ status: 'succeeded', video_url: 'https://example.com/new.mp4' })).toBe(true);
    expect(isNewApiVideoResultReady({ video_url: 'https://example.com/legacy.mp4' })).toBe(true);
    expect(isNewApiVideoResultReady({ status: 'failed', video_url: 'https://example.com/old.mp4' })).toBe(false);
    expect(isNewApiVideoResultReady({ status: 'completed', video_available: false })).toBe(false);
    expect(isNewApiVideoResultReady({ status: 'completed', video_available: true, asset_state: 'saving' })).toBe(false);
    expect(isNewApiVideoResultReady({ status: 'processing', asset_state: 'failed' })).toBe(false);
    expect(isNewApiVideoResultReady({ status: 'failed', asset_state: 'expired' })).toBe(false);
  });

  it('uses bounded server poll_after_ms hints', () => {
    expect(getCloudVideoPollAfterMs({ poll_after_ms: 8_000 })).toBe(8_000);
    expect(getCloudVideoPollAfterMs({ pollAfterMs: 200 })).toBe(1_000);
    expect(getCloudVideoPollAfterMs({ data: { poll_after_ms: 90_000 } })).toBe(90_000);
    expect(getCloudVideoPollAfterMs({ status: 'pending_confirmation' })).toBe(2_500);
  });

  it('enforces server reference minima and maxima before generation', () => {
    const capabilities = {
      source: 'server' as const,
      resolutions: ['768p'], durations: [5], aspectRatios: [],
      referenceImages: 9, referenceVideos: 0, referenceAudios: 3,
      minReferenceImages: 1, minReferenceVideos: 0, minReferenceAudios: 0,
      supportsFirstFrame: false, supportsLastFrame: false, supportsFirstLastFrame: false,
      supportsTextPrompt: true,
      firstLastFrame: false, inputModes: ['REF'], outputFormats: [], maxOutputs: 4,
      supportsReferenceImages: true, supportsReferenceVideo: false, supportsAudioReference: true,
    };
    expect(validateCanvasAiVideoReferences('brand-new-model', 'REF', 0, capabilities)).toContain('至少需要 1 张');
    expect(validateCanvasAiVideoReferences('brand-new-model', 'REF', 1, capabilities)).toBe('');
    expect(validateCanvasAiVideoReferences('brand-new-model', 'REF', 1, capabilities, 1)).toContain('最多支持 0 个参考视频');
  });

  it('rejects a stale FLF selection instead of silently converting it to reference mode', () => {
    const capabilities = {
      source: 'server' as const,
      resolutions: ['720p'], durations: [5], aspectRatios: [],
      referenceImages: 9, referenceVideos: 0, referenceAudios: 0,
      minReferenceImages: 0, minReferenceVideos: 0, minReferenceAudios: 0,
      supportsFirstFrame: false, supportsLastFrame: false, supportsFirstLastFrame: false,
      supportsTextPrompt: true,
      firstLastFrame: false, inputModes: ['REF'], outputFormats: [], maxOutputs: 1,
      supportsReferenceImages: true, supportsReferenceVideo: false, supportsAudioReference: false,
    };
    expect(validateCanvasAiVideoReferences('future-video', 'FLF', 2, capabilities))
      .toContain('不支持首尾帧');
  });

  it('adapts the reference UI slots to each video model', () => {
    expect(getCanvasAiVideoReferenceSlots('sora-2', 'FLF')).toEqual({
      mode: 'REF', imageSlots: 1, videoSlots: 0, audioSlots: 0,
    });
    expect(getCanvasAiVideoReferenceSlots('veo-3.1', 'REF')).toEqual({
      mode: 'REF', imageSlots: 3, videoSlots: 0, audioSlots: 0,
    });
    expect(getCanvasAiVideoReferenceSlots('veo-3.1-fast', 'FLF')).toEqual({
      mode: 'FLF', imageSlots: 2, videoSlots: 0, audioSlots: 0,
    });
    expect(getCanvasAiVideoReferenceSlots('seedance2', 'REF')).toEqual({
      mode: 'REF', imageSlots: 9, videoSlots: 3, audioSlots: 3,
    });
    expect(getCanvasAiVideoReferenceSlots('seedance2fast', 'FLF')).toEqual({
      mode: 'FLF', imageSlots: 2, videoSlots: 0, audioSlots: 0,
    });
    expect(getCanvasAiVideoReferenceSlots(NEW_API_SEEDANCE_2_MODEL, 'REF')).toEqual({
      mode: 'REF', imageSlots: 9, videoSlots: 3, audioSlots: 3,
    });
    expect(getCanvasAiVideoReferenceSlots('MiniMax-H3', 'REF', 'minimax')).toEqual({
      mode: 'REF', imageSlots: 9, videoSlots: 3, audioSlots: 3,
    });
    expect(getCanvasAiVideoReferenceSlots('kling-video', 'REF', 'mikoto')).toEqual({
      mode: 'REF', imageSlots: 2, videoSlots: 0, audioSlots: 0,
    });
    expect(getCanvasAiVideoReferenceSlots('kling-omni-video', 'REF', 'mikoto')).toEqual({
      mode: 'REF', imageSlots: 3, videoSlots: 0, audioSlots: 0,
    });
    expect(getCanvasAiVideoReferenceSlotLabels(NEW_API_SEEDANCE_2_MODEL, 'REF')).toHaveLength(9);
    expect(getCanvasAiVideoReferenceSlotLabels('veo-3.1', 'REF')).toEqual([
      '主体', '场景/背景', '风格/纹理',
    ]);
    const oneReferencePrompt = buildNewApiVideoPrompt('veo-3.1', '产品环绕镜头', 'REF', 1);
    expect(oneReferencePrompt).toContain('参考图1为主体参考');
    expect(oneReferencePrompt).not.toContain('参考图2为场景/背景参考');
    expect(buildNewApiVideoPrompt('veo-3.1', '产品环绕镜头', 'FLF', 2)).toBe('产品环绕镜头');
  });

  it('explains upstream Cloudflare channel failures without blaming local networking', () => {
    expect(formatNewApiVideoFailureMessage('list recipes failed: cloudflare 403 challenge (status=429)'))
      .toContain('NewAPI 上游视频渠道');
    expect(formatNewApiVideoFailureMessage('upstream model overloaded')).toBe('upstream model overloaded');
  });

  it.each([
    'sora-2',
    'veo3.1-fast',
    'Veo 3.1 Fast',
    'seedance-1.5-pro',
    'kling-v2.1',
    'wan2.1-i2v',
  ])('recognizes likely video model %s', model => {
    expect(isLikelyNewApiVideoModel(model)).toBe(true);
  });

  it('keeps image and text models out of the likely video group', () => {
    expect(isLikelyNewApiVideoModel('gemini-3-pro-image')).toBe(false);
    expect(isLikelyNewApiVideoModel('gpt-5.4')).toBe(false);
  });

  it('normalizes video endpoints without duplicating v1', () => {
    expect(normalizeNewApiBaseEndpoint('https://api.example.com/v1/video/generations/task-123'))
      .toBe('https://api.example.com/v1');
    expect(normalizeNewApiBaseEndpoint('https://api.example.com/v1/videos/task-123'))
      .toBe('https://api.example.com/v1');
  });

  it('applies the Sora 2 and Veo 3.1 model constraints', () => {
    expect(getNewApiVideoResolutionValues('sora-2')).toEqual(['720p']);
    expect(getNewApiVideoResolutionValues('veo-3.1')).toEqual(['720p', '1080p']);
    expect(getNewApiVideoResolutionValues('SourceMix2.0-fast')).toEqual(['480p', '720p']);
    expect(getNewApiVideoDurationValues('sora-2')).toEqual([8, 12]);
    expect(getNewApiVideoDurationValues('veo-3.1-fast')).toEqual([4, 5, 6, 7, 8]);
    expect(getNewApiVideoDurationValues('SourceMix2.0')).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(normalizeSeedanceVideoAspectRatio('3:4')).toBe('3:4');
    expect(normalizeSeedanceVideoAspectRatio('2:1')).toBe('16:9');
    expect(normalizeNewApiVideoDurationForModel('sora-2', 10)).toBe(8);
    expect(getNewApiVideoReferenceLimit('sora-2')).toBe(1);
    expect(getNewApiVideoReferenceLimit('veo-3.1')).toBe(3);
    expect(validateCanvasAiVideoReferences('veo-3.1-fast', 'FLF', 1)).toContain('首帧和尾帧');
    expect(validateCanvasAiVideoReferences('veo-3.1-fast', 'FLF', 2)).toBe('');
    expect(validateCanvasAiVideoReferences('veo-3.1-fast', 'REF', 1)).toBe('');
  });

  it('builds the /v1/videos payload for Veo with up to three ingredient references', () => {
    expect(getNewApiVideoDimensions('16:9', '1080p')).toEqual({ width: 1920, height: 1080 });
    expect(newApiVideoRequestParams({
      model: 'veo-3.1-fast',
      prompt: 'Camera moves around the product',
      inputImages: [
        'https://example.com/person.png',
        'https://example.com/scene.png',
        'https://example.com/style.png',
        'https://example.com/ignored.png',
      ],
      aspectRatio: '16:9',
      resolution: '1080p',
      duration: 8,
      inputMode: 'REF',
      count: 1,
    })).toEqual({
      model: 'veo-3.1-fast',
      prompt: [
        'Camera moves around the product',
        '',
        '参考图用途（请按编号分别使用，不要混淆）：',
        '参考图1为主体参考：保持主体（人物、角色或产品等）的外观、结构、颜色和关键识别特征一致。',
        '参考图2为场景/背景参考：保持环境、空间关系、构图和光线氛围。',
        '参考图3为风格/纹理参考：保持材质、色彩、质感和整体视觉风格。',
      ].join('\n'),
      duration: 8,
      size: '1920x1080',
      images: [
        'https://example.com/person.png',
        'https://example.com/scene.png',
        'https://example.com/style.png',
      ],
    });
  });

  it('uses the Veo request shape for NewAPI Seedance 2 models', () => {
    expect(newApiVideoRequestParams({
      model: NEW_API_SEEDANCE_2_MODEL,
      prompt: 'Orbit around the product',
      inputImages: [
        'https://example.com/product.png',
        'https://example.com/scene.png',
        'https://example.com/style.png',
        'https://example.com/ignored.png',
      ],
      aspectRatio: '9:16',
      resolution: '1080p',
      duration: 6,
      inputMode: 'REF',
    })).toEqual({
      model: 'SourceMix2.0',
      prompt: 'Orbit around the product',
      duration: 6,
      size: '1080x1920',
      images: [
        'https://example.com/product.png',
        'https://example.com/scene.png',
        'https://example.com/style.png',
        'https://example.com/ignored.png',
      ],
      ref: [
        'https://example.com/product.png',
        'https://example.com/scene.png',
        'https://example.com/style.png',
        'https://example.com/ignored.png',
      ],
    });
  });

  it('keeps Seedance omni references in their dedicated categories', () => {
    const request = newApiVideoRequestParams({
      model: NEW_API_SEEDANCE_2_FAST_MODEL,
      prompt: 'Use every reference',
      inputImages: Array.from({ length: 10 }, (_, index) => `https://example.com/image-${index}.png`),
      inputVideos: Array.from({ length: 4 }, (_, index) => `https://example.com/video-${index}.mp4`),
      inputAudios: Array.from({ length: 4 }, (_, index) => `https://example.com/audio-${index}.mp3`),
      inputMode: 'REF',
    });
    expect(request.images).toHaveLength(9);
    expect(request.videos).toHaveLength(3);
    expect(request.audios).toHaveLength(3);
    expect(request.ref).toHaveLength(15);
  });

  it('limits Sora 2 to one reference image and 720p', () => {
    expect(newApiVideoRequestParams({
      model: 'sora-2',
      prompt: 'Slow push in',
      inputImages: ['https://example.com/start.png', 'https://example.com/ignored.png'],
      aspectRatio: '9:16',
      resolution: '1080p',
      duration: 12,
    })).toEqual({
      model: 'sora-2',
      prompt: 'Slow push in',
      duration: 12,
      size: '720x1280',
      images: ['https://example.com/start.png'],
    });
  });
});
