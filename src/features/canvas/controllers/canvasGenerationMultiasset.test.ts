import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { resolveChatReferenceArguments } from '../../chat/runtime/chatReferenceArguments';
import { runChatMediaGeneration } from '../../chat/tools/chatGenerationBridge';
import { generateCanvasAiProviderImages } from '../../canvasAiImage';
import { cloneCanvasAiGeneratorForRerunImpl, generateCanvasAiGeneratorNodeImpl, runCanvasAiGeneratorNodeImpl, runCanvasAiGeneratorTargetImpl } from './canvasGenerationActions';
import {
  generateCanvasWorkflowModuleNodeImpl,
  retryCanvasCollapsedWorkflowOutputImpl,
  retryCanvasExpandedWorkflowOutputImpl,
  runCanvasExpandedWorkflowFromNodeImpl,
  runCanvasWorkflowModuleNodeImpl,
} from './canvasWorkflowRuntimeActions';
import { getCanvasWorkflowGroup } from '../../../utils/canvasWorkflowRuntime';
import { sanitizeCanvasPersistedState } from '../../../utils/canvasSerialization';
import { canvasImageNeedsRecovery } from '../../canvasImageOutputPlan';
import { canResumeWorkflowDownload } from '../../canvasWorkflowOutputRetry';
import { CANVAS_BUILT_IN_WORKFLOWS } from '../../../utils/canvasWorkflowDefinitions';
import { createCanvasAiOutputDraftsImpl } from './canvasMediaActions';
import { getCanvasImageInputsForNodeImpl, uploadWalletReferenceInputsImpl } from './canvasInputActions';
import type { CanvasImageItem } from '../../canvasModel';
import type { CanvasUndoSnapshot } from '../../../types/canvasRuntime';
import { prepareCanvasUndo } from '../canvasGenerationUndo';
import { handleCanvasAiRunClickImpl, handleCanvasAiRunPointerDownImpl, runCanvasAiNodeFromControlImpl } from '../../snip/windowSnipActions';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (path: string) => `asset://${path}` }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('../../drawerPrefs', () => ({
  MIN_DRAWER_WIDTH: 880, MAX_DRAWER_WIDTH: 1920, MIN_DRAWER_HEIGHT: 560, MAX_DRAWER_HEIGHT: 1080,
}));
vi.mock('../../canvasAiImage', async original => ({ ...await original<object>(), generateCanvasAiProviderImages: vi.fn() }));
beforeEach(() => {
  vi.mocked(generateCanvasAiProviderImages).mockReset();
  vi.mocked(invoke).mockClear();
  vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => 0 } });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture(outputMode: 'single_asset' | 'multiple_assets' = 'multiple_assets', maxOutputImages = 4) {
  const capabilities = { outputMode, maxOutputImages, maxOutputs: 4, billingMode: 'per_request' as const,
    resolutions: ['2k'], aspectRatios: ['1:1'], outputFormats: ['png'] };
  const target: CanvasImageItem = { id: 'node', x: 0, y: 0, width: 600, height: 500,
    item: { id: 'asset', type: 'text', content: 'A landscape', createdAt: 0 },
    ai: { type: 'image-generator', count: 1, provider: 'new-api', model: 'arbitrary-image', resolution: '2k', aspectRatio: '1:1',
      providerCandidates: [{ source: 'wallet', provider: 'new-api', model: 'arbitrary-image', canonicalModelId: 'arbitrary-image', modelCapabilities: capabilities }] } };
  let sequence = 0;
  const ctx = {
    canvasItemsRef: { current: [target] }, activeCanvasIdRef: { current: 'canvas' }, canvasesRef: { current: [] },
    canvasAiCredentialSource: 'wallet', canvasAiProvider: 'new-api', canvasAiUnifiedImageModelOptions: [],
    canvasAiCloudImageModels: { catalog: [{ id: 'arbitrary-image', displayName: 'Configured image', modality: 'image', capabilities }] },
    getCanvasAiResolvedModel: (_provider: string, model: string) => model,
    getCanvasTextInputsForNode: () => [], getCanvasImageInputBufferItemsForNode: () => [],
    getCanvasImageInputsForNode: async () => ({ images: [], videos: [], audios: [], temporaryShareIds: [], usedRemoteFirst: false }),
    createCanvasAiOutputDrafts: (node: CanvasImageItem, prompt: string, id?: string) => createCanvasAiOutputDraftsImpl({ createAssetId: () => `${++sequence}-0-0-0-0` }, node, prompt, id),
    getCanvasAiErrorSummary: (message: string) => message,
    pushDrawerUndoSnapshot: vi.fn(), addGeneratedImagesToDrawer: vi.fn(), refreshCloudAccount: vi.fn(async () => undefined),
    showToast: vi.fn(), notifyCanvasAiGenerationResult: vi.fn(),
  } as unknown as Parameters<typeof runCanvasAiGeneratorTargetImpl>[0];
  const updateAi = vi.fn(patch => { Object.assign(target.ai!, patch); });
  return { target, ctx, updateAi };
}

function realControlScenario(outputMode: 'single_asset' | 'multiple_assets' = 'multiple_assets') {
  const { target, ctx } = fixture(outputMode);
  const ref = ctx.canvasItemsRef;
  const tokens = { current: new Map<string, string>() };
  const sessions = { current: new Map<string, CanvasImageItem[]>() };
  const pending: Promise<void>[] = [];
  let cloneSequence = 0;
  const update = (_canvas: string, id: string, patch: Partial<NonNullable<CanvasImageItem['ai']>>) => {
    const node = ref.current.find(item => item.id === id);
    if (node?.ai) node.ai = { ...node.ai, ...patch };
    return node;
  };
  const runNode = (id: string) => runCanvasAiGeneratorNodeImpl({
    activeCanvasIdRef: ctx.activeCanvasIdRef, canvasItemsRef: ref, canvasAiRunTokensRef: tokens,
    canvasSessionItemsRef: sessions, getCanvasSessionItems: () => ref.current,
    isCanvasModeRef: { current: true }, commitCanvasAiPromptDraft: vi.fn(),
    markCanvasRunNodeActive: vi.fn(), markCanvasRunNodeSettled: vi.fn(),
    updateCanvasAiGeneratorDataForCanvas: update, updateCanvasSelection: vi.fn(),
    waitForCanvasBackgroundPatches: async () => {}, showToast: vi.fn(),
    runCanvasAiGeneratorTarget: (node, options) => runCanvasAiGeneratorTargetImpl(ctx, node, options),
  }, id);
  const generate = (id: string) => generateCanvasAiGeneratorNodeImpl({
    activeCanvasIdRef: ctx.activeCanvasIdRef, canvasItemsRef: ref, canvasAiRunTokensRef: tokens,
    appendCanvasItems: items => { ref.current = [...ref.current, ...items]; return items.length; },
    cloneCanvasAiGeneratorForRerun: source => cloneCanvasAiGeneratorForRerunImpl({
      createAssetId: () => `${++cloneSequence}-0-0-0-0`, makeCanvasNodeId: seed => `clone-${seed}`,
      getCanvasAiRerunNodePosition: source => ({ x: source.x + source.width + 64, y: source.y }),
    }, source),
    commitCanvasAiPromptDraft: vi.fn(), runCanvasAiGeneratorNode: runNode,
    runCanvasEnhancementNode: vi.fn(), runCanvasExpandedWorkflowFromNode: vi.fn(),
    runCanvasFrameInterpolationNode: vi.fn(), runCanvasTextAgentNode: vi.fn(), showToast: vi.fn(),
  }, id);
  const control = {
    canvasRunButtonPointerRef: { current: null as { targetId: string; at: number } | null },
    runCanvasAiNodeFromControl: (id: string) => runCanvasAiNodeFromControlImpl({
      canvasItemsRef: ref, generateCanvasWorkflowModuleNode: vi.fn(),
      generateCanvasAiGeneratorNode: id => { const promise = generate(id); pending.push(promise); return promise; },
    }, id),
  };
  const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: { disabled: false } };
  return { target, ref, tokens, pending, control, event, ctx };
}

it('recovers only the held independent slot through the real control after restart and never submits a third image', async () => {
  const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
  const scenario = realControlScenario('single_asset');
  scenario.target.ai!.count = 2;
  const click = () => handleCanvasAiRunClickImpl(scenario.control,
    scenario.event as unknown as Parameters<typeof handleCanvasAiRunClickImpl>[1], scenario.target.id);
  const posted: string[] = [];
  const checked: string[] = [];
  let ready = false;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const data = args as { request: { clientRequestId: string }; clientRequestId: string };
    if (command === 'generate_cloud_images') {
      posted.push(data.request.clientRequestId);
      if (posted.length === 1) return { images: ['https://cdn.example/first.png'] };
      throw new Error('IMAGE_TASK_RECOVERY_REQUIRED');
    }
    if (command !== 'get_cloud_image_generation_by_request' && command !== 'recover_cloud_image_generation') {
      throw new Error(`Unexpected IPC command: ${command}`);
    }
    checked.push(data.clientRequestId);
    return ready ? { status: 'succeeded', images: ['https://cdn.example/second.png'] }
      : { status: 'processing', confirmationRequired: true, recoveryStatus: 'manual_confirmation_required', images: [] };
  });
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout, performance: { now: () => Date.now() } });
  try {
    click();
    await vi.advanceTimersByTimeAsync(1_200);
    await Promise.all(scenario.pending);
    const parentId = scenario.target.ai!.imageClientRequestId;
    expect(posted).toEqual([`${parentId}:slot:1`, `${parentId}:slot:2`]);
    expect(scenario.target.ai).toMatchObject({ status: 'recovery', credentialSource: 'wallet',
      outputs: [{ status: 'success', clientRequestId: posted[0] }, { status: 'recovery', clientRequestId: posted[1] }] });
    const original = structuredClone(scenario.target.ai!.outputs![0]);
    expect(canvasImageNeedsRecovery(scenario.target.ai)).toBe(true);
    click();
    await Promise.all(scenario.pending);
    expect(scenario.target.ai?.status).toBe('recovery');
    const saved = JSON.stringify({ items: scenario.ref.current });
    await vi.advanceTimersByTimeAsync(3_600_000);
    scenario.ref.current = sanitizeCanvasPersistedState(JSON.parse(saved)).items;
    const restored = scenario.ref.current[0];
    expect(canvasImageNeedsRecovery(restored.ai)).toBe(true);
    ready = true;
    click();
    await Promise.all(scenario.pending);
    expect(scenario.ref.current).toEqual([restored]);
    expect(restored.ai).toMatchObject({ status: 'success', imageClientRequestId: parentId });
    expect(restored.ai!.outputs![0]).toEqual(original);
    expect(restored.ai!.outputs![1]).toMatchObject({ status: 'success', url: 'https://cdn.example/second.png', clientRequestId: posted[1] });
    expect(canvasImageNeedsRecovery(restored.ai)).toBe(false);
    expect(scenario.ctx.addGeneratedImagesToDrawer).toHaveBeenCalledTimes(2);
    expect(checked).toEqual(Array(4).fill(posted[1]));
    expect(posted).toHaveLength(2);
    expect(scenario.tokens.current.size).toBe(0);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it.each(['recovery', 'error'] as const)('keeps a partially completed image on the original %s request through its real control', async status => {
  const scenario = realControlScenario();
  const receipt = 'partial-image-receipt';
  const originalOutputs = [
    { id: 'completed-image', status: 'success' as const, clientRequestId: receipt, url: 'https://cdn.example/completed.png' },
    { id: 'pending-image', status: 'recovery' as const, clientRequestId: receipt },
  ];
  scenario.target.ai = { ...scenario.target.ai!, status, imageClientRequestId: receipt,
    error: status === 'error' ? 'IMAGE_TASK_RECOVERY_REQUIRED: original result is uncertain' : undefined,
    outputs: originalOutputs };
  vi.mocked(invoke).mockResolvedValueOnce({ status: 'processing' });
  handleCanvasAiRunClickImpl(scenario.control,
    scenario.event as unknown as Parameters<typeof handleCanvasAiRunClickImpl>[1], scenario.target.id);
  await Promise.all(scenario.pending);
  expect(scenario.ref.current).toEqual([scenario.target]);
  expect(scenario.target.ai).toMatchObject({ status: 'recovery', imageClientRequestId: receipt, outputs: originalOutputs });
  expect(generateCanvasAiProviderImages).not.toHaveBeenCalled();
  vi.mocked(invoke).mockResolvedValueOnce({ status: 'succeeded', images: ['https://cdn.example/completed.png', 'https://cdn.example/recovered.png'] });
  handleCanvasAiRunClickImpl(scenario.control,
    scenario.event as unknown as Parameters<typeof handleCanvasAiRunClickImpl>[1], scenario.target.id);
  await Promise.all(scenario.pending);
  expect(scenario.ref.current).toEqual([scenario.target]);
  expect(scenario.target.ai).toMatchObject({ status: 'success', imageClientRequestId: receipt });
  expect(scenario.target.ai?.outputs?.map(output => output.url)).toEqual(['https://cdn.example/completed.png', 'https://cdn.example/recovered.png']);
  expect(generateCanvasAiProviderImages).not.toHaveBeenCalled();
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['recover_cloud_image_generation', { clientRequestId: receipt }],
    ['recover_cloud_image_generation', { clientRequestId: receipt }],
  ]);
  expect(scenario.tokens.current.size).toBe(0);
});

it.each(['click', 'pointer and click'] as const)('starts fresh jobs through the real %s control chain after a completed result', async action => {
  const scenario = realControlScenario();
  scenario.target.ai = { ...scenario.target.ai!, status: 'success', imageClientRequestId: 'old-receipt',
    outputs: Array.from({ length: 4 }, (_, index) => ({ id: `old-${index}`, status: 'success',
      clientRequestId: 'old-receipt', url: `https://cdn.example/old-${index}.png` })) };
  let calls = 0;
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(async () => {
    const call = ++calls;
    return Array.from({ length: 4 }, (_, index) => `https://cdn.example/request-${call}-${index}.png`);
  });
  for (let click = 0; click < 2; click++) {
    if (action === 'pointer and click') handleCanvasAiRunPointerDownImpl(scenario.control,
      scenario.event as unknown as Parameters<typeof handleCanvasAiRunPointerDownImpl>[1], scenario.target.id);
    handleCanvasAiRunClickImpl(scenario.control,
      scenario.event as unknown as Parameters<typeof handleCanvasAiRunClickImpl>[1], scenario.target.id);
    await Promise.all(scenario.pending);
  }
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(2);
  const receipts = vi.mocked(generateCanvasAiProviderImages).mock.calls.map(([input]) => input.clientRequestId);
  expect(new Set(receipts).size).toBe(2);
  expect(receipts).not.toContain('old-receipt');
  expect(scenario.ref.current).toHaveLength(3);
  expect(scenario.ref.current.slice(1).map(node => node.ai?.outputs?.[0].url)).toEqual([
    'https://cdn.example/request-1-0.png', 'https://cdn.example/request-2-0.png',
  ]);
  expect(scenario.tokens.current.size).toBe(0);
});

it('protects a live multi-image request and keeps all four results when undoing a move made while working', async () => {
  const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
  const { ref, target, pending, control, event } = realControlScenario();
  const beforeCreation: CanvasUndoSnapshot = {
    items: [], selectedIds: [], size: { width: 2000, height: 1600 },
    scroll: { left: 0, top: 0 }, label: '新增 AI 生图节点', createdAt: Date.now(),
  };
  const images = Array.from({ length: 4 }, (_, i) => `https://cdn.example/undo-${i}.png`);
  let deliver!: () => void;
  const response = new Promise<void>(resolve => { deliver = resolve; });
  vi.mocked(invoke).mockImplementation(async command => {
    if (command !== 'generate_cloud_images') throw new Error(`Unexpected native command: ${command}`);
    await response;
    return { images, provider: 'test', model: 'arbitrary-image', chargedCredits: '20' };
  });
  handleCanvasAiRunClickImpl(control, event as unknown as Parameters<typeof handleCanvasAiRunClickImpl>[1], target.id);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  const receipt = ref.current[0].ai?.imageClientRequestId;
  expect(receipt).toBeTruthy();
  expect(prepareCanvasUndo(beforeCreation, ref.current, new Set([target.id]))).toBeNull();
  const beforeMove = { ...beforeCreation, items: structuredClone(ref.current), label: '移动画布元素' };
  expect(beforeMove.items[0].ai?.status).toBe('working');
  expect(beforeMove.items[0].ai?.outputs).toHaveLength(4);
  ref.current = [{ ...ref.current[0], x: 120 }];
  deliver();
  await Promise.all(pending);

  const restored = prepareCanvasUndo(beforeMove, ref.current);
  expect(restored).not.toBeNull();
  ref.current = restored!.items;
  expect(ref.current).toMatchObject([{ id: target.id, x: 0, ai: {
    imageClientRequestId: receipt, status: 'success',
    outputs: images.map(url => ({ url, status: 'success', clientRequestId: receipt })),
  } }]);
  expect(prepareCanvasUndo(beforeCreation, ref.current)).toBeNull();
  expect(invoke).toHaveBeenCalledExactlyOnceWith('generate_cloud_images',
    expect.objectContaining({ request: expect.objectContaining({ clientRequestId: receipt }) }));
});

it('passes a new receipt to the native cloud POST for each completed-node UI rerun', async () => {
  const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
  const scenario = realControlScenario();
  scenario.target.ai = { ...scenario.target.ai!, status: 'success', imageClientRequestId: 'old-receipt',
    outputs: [{ id: 'old-output', status: 'success', clientRequestId: 'old-receipt', url: 'https://cdn.example/old.png' }] };
  const requests: { clientRequestId: string }[] = [];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'generate_cloud_images') {
      const request = (args as { request: { clientRequestId: string } }).request;
      requests.push(request);
      return { images: Array.from({ length: 4 }, (_, index) => `https://cdn.example/native-${requests.length}-${index}.png`),
        provider: 'test', model: 'arbitrary-image', chargedCredits: '20' };
    }
    throw new Error(`Unexpected native command: ${command}`);
  });
  for (let click = 0; click < 2; click++) {
    handleCanvasAiRunClickImpl(scenario.control,
      scenario.event as unknown as Parameters<typeof handleCanvasAiRunClickImpl>[1], scenario.target.id);
    await Promise.all(scenario.pending);
  }
  expect(requests).toHaveLength(2);
  expect(new Set(requests.map(request => request.clientRequestId)).size).toBe(2);
  expect(requests.map(request => request.clientRequestId)).not.toContain('old-receipt');
  expect(vi.mocked(invoke).mock.calls.every(([command]) => command === 'generate_cloud_images')).toBe(true);
  expect(scenario.ref.current.slice(1).map(node => node.ai?.outputs?.[0].url)).toEqual([
    'https://cdn.example/native-1-0.png', 'https://cdn.example/native-2-0.png',
  ]);
});

it.each([
  ['gpt-image-2-5', 'max', true, 'new-api'], ['gpt-image-2-5', 'max', false, 'new-api'],
  ['gpt-image-2-5-sunburst', undefined, true, 'new-api'], ['gpt-image-2-5-sunburst', undefined, false, 'new-api'],
  ['gpt-image-2-5', 'max', true, 'openai-compatible'],
] as const)('preserves the canonical SKU, quality and staged references for %s (quality %s, reference %s, provider %s)', async (model, quality, withReference, provider) => {
  const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
  const { target, ctx, updateAi } = fixture('single_asset');
  const capabilities = { supportedQualities: quality ? ['high', 'xhigh', 'max'] : [], qualityParameter: 'quality',
    minReferenceImages: 0, maxReferenceImages: 9, supportsReferenceImages: true,
    resolutions: ['2k'], aspectRatios: ['16:9'], supportedOutputFormats: ['jpg'], maxOutputs: 4 };
  target.ai = { ...target.ai!, provider, model, quality, resolution: '2k', aspectRatio: '16:9', outputFormat: 'jpg',
    providerCandidates: [{ source: 'wallet', provider, model: 'image2', canonicalModelId: model, modelCapabilities: capabilities }] };
  const references = withReference ? [{ id: 'reference', type: 'image' as const, content: '', createdAt: 0, path: 'reference.png' }] : [];
  target.inputs = references.map(item => item.id);
  ctx.canvasAiCloudImageModels = { provider, models: [model], catalog: [{ id: model, displayName: model, modality: 'image', capabilities }] };
  ctx.getCanvasImageInputBufferItemsForNode = () => references;
  ctx.getCanvasImageInputsForNode = (node, mode = 'stable', delivery = 'auto', sources = [], format = 'any', preference = 'hosted-first', portable = false, provider) => (
    getCanvasImageInputsForNodeImpl({
      canvasAiProvider: 'new-api', getCanvasAiErrorSummary: String,
      getCanvasImageInputBufferItemsForNode: () => references,
      prepareCanvasAiInputSource: async () => ({ source: 'data:image/png;base64,fixture', remoteFallback: undefined, usedRemoteFirst: false }),
      uploadWalletReferenceInputs: sources => uploadWalletReferenceInputsImpl({}, sources),
      publishLocalAiInputs: vi.fn(), stopTemporaryReferenceShares: vi.fn(),
    }, node, mode, delivery, sources, format, preference, portable, provider)
  );
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'upload_wallet_reference_images') return ['reference-images/fixture.png'];
    if (command === 'generate_cloud_images') {
      expect(args).toMatchObject({ request: { model, quality, inputImages: withReference ? ['reference-images/fixture.png'] : [] } });
      return { images: ['https://cdn.example/result.png'], chargedCredits: '20', provider: 'test', model };
    }
    throw new Error(`Unexpected native command: ${command}`);
  });
  const output = await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, showResultToast: false });
  expect(output).toHaveLength(1);
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'generate_cloud_images')).toHaveLength(1);
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'upload_wallet_reference_images')).toHaveLength(withReference ? 1 : 0);
});

it('renders four working slots before one provider call while keeping its requested count at one', async () => {
  const { target, ctx, updateAi } = fixture();
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(async options => {
    expect(options.count).toBe(1);
    expect(target.ai?.outputs).toHaveLength(4);
    expect(target.ai?.outputs?.every(output => output.clientRequestId === 'original-receipt')).toBe(true);
    return Array.from({ length: 4 }, (_, index) => `https://cdn.example/image-${index}.png`);
  });
  const outputs = await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'original-receipt', showResultToast: false });
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(1);
  expect(outputs).toHaveLength(4);
  expect(target.ai?.status).toBe('success');
  expect(target.ai?.outputs).toHaveLength(4);
});
it('does not turn a model maximum into a required output count when it returns fewer assets', async () => {
  const { target, ctx, updateAi } = fixture();
  vi.mocked(generateCanvasAiProviderImages).mockResolvedValue(['https://cdn.example/image.png']);
  await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, showResultToast: false });
  expect(target.ai?.status).toBe('success');
  expect(target.ai?.outputs).toHaveLength(1);
});
it.each([2, 8, 16])('uses the published maximum of %i image slots independently of request count and maxOutputs', async maxOutputImages => {
  const { target, ctx, updateAi } = fixture('multiple_assets', maxOutputImages);
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(async options => {
    expect(options.count).toBe(1);
    expect(target.ai?.outputs).toHaveLength(maxOutputImages);
    return Array.from({ length: maxOutputImages }, (_, index) => `https://cdn.example/image-${index}.png`);
  });
  const outputs = await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, showResultToast: false });
  expect(outputs).toHaveLength(maxOutputImages);
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(1);
});
it('leaves an ordinary single-output model with one working slot and one provider request', async () => {
  const { target, ctx, updateAi } = fixture('single_asset');
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(async () => {
    expect(target.ai?.outputs).toHaveLength(1);
    return ['https://cdn.example/image.png'];
  });
  const outputs = await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, showResultToast: false });
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(1);
  expect(outputs).toHaveLength(1); expect(target.ai?.status).toBe('success');
});
it('retains a held request as recovery, without a failure toast or another submission', async () => {
  const { target, ctx, updateAi } = fixture();
  vi.mocked(generateCanvasAiProviderImages).mockRejectedValue(new Error('IMAGE_TASK_RECOVERY_REQUIRED: pending'));
  await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'original-receipt' });
  expect(target.ai?.status).toBe('recovery');
  expect(target.ai?.imageClientRequestId).toBe('original-receipt');
  expect(target.ai?.outputs?.every(output => output.status === 'recovery')).toBe(true);
  expect(ctx.notifyCanvasAiGenerationResult).not.toHaveBeenCalled();
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(1);
});
it('keeps two ordinary image jobs as separate one-image requests and preserves both results', async () => {
  const { target, ctx, updateAi } = fixture('single_asset');
  target.ai!.count = 2;
  let calls = 0;
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(async options => {
    expect(options.count).toBe(1);
    return [`https://cdn.example/image-${++calls}.png`];
  });
  const outputs = await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'original-receipt', showResultToast: false });
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(2);
  expect(new Set(outputs.map(output => output.clientRequestId)).size).toBe(2);
  expect(outputs).toHaveLength(2); expect(target.ai?.status).toBe('success');
});

it.each(['success', 'failure'])('does not let a late initial generation %s replace a newer request', async outcome => {
  const { target, ctx, updateAi } = fixture();
  let completeOld!: (images: string[]) => void;
  let rejectOld!: (reason: Error) => void;
  let startedOld!: () => void;
  const oldStarted = new Promise<void>(resolve => { startedOld = resolve; });
  vi.mocked(generateCanvasAiProviderImages)
    .mockImplementationOnce(() => { startedOld(); return new Promise((resolve, reject) => { completeOld = resolve; rejectOld = reject; }); })
    .mockResolvedValueOnce(['https://cdn.example/new.png']);
  const old = runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'old-request', showResultToast: false });
  await oldStarted;
  await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, clientRequestId: 'new-request', showResultToast: false });
  if (outcome === 'success') completeOld(['https://cdn.example/old.png']);
  else rejectOld(new Error('old provider failed'));
  expect(await old).toEqual([]);
  expect(target.ai?.imageClientRequestId).toBe('new-request');
  expect(target.ai?.outputs?.map(output => output.sourceUrl)).toEqual(['https://cdn.example/new.png']);
  expect(ctx.addGeneratedImagesToDrawer).toHaveBeenCalledTimes(1);
});

it('reports one wallet settlement to Chat for a multi-asset image request', async () => {
  const { ctx, target } = fixture();
  const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
  vi.mocked(invoke).mockImplementation(async command => {
    if (command !== 'generate_cloud_images') throw new Error(String(command));
    return { images: ['https://cdn.example/one.png', 'https://cdn.example/two.png'], chargedCredits: '19.123456' };
  });
  ctx.cacheCanvasGeneratedImageSource = vi.fn(async source => ({ sourceUrl: source, url: source, path: '' }));
  ctx.createCanvasImagePreviewThumbnail = vi.fn(async () => '');
  const onImageCharge = vi.fn();
  const result = await runChatMediaGeneration({
    toolName: 'generate_image', args: { prompt: '台灯效果图' }, sourceItems: () => [],
    buildGeneratorNode: () => ({ ...target, item: { ...target.item, content: '' } }),
    runGenerator: (node, options) => runCanvasAiGeneratorTargetImpl(ctx, node, { ...options, onImageCharge }),
  });
  expect(result.media).toHaveLength(2);
  const [{ clientRequestId }] = vi.mocked(generateCanvasAiProviderImages).mock.calls[0];
  expect(clientRequestId).toMatch(/^chat-image-/);
  expect(onImageCharge).toHaveBeenCalledExactlyOnceWith(clientRequestId, '19.123456');
  expect(result).not.toHaveProperty('chargedCredits');
});

it('keeps a cloud image available to the next chat edit when its local cache is unavailable', async () => {
  const { ctx, target } = fixture('single_asset');
  const firstUrl = 'https://cdn.example/chat-first.png';
  const nextUrl = 'https://cdn.example/chat-edit.png';
  const localPath = 'C:/cache/chat-edit.png';
  vi.mocked(generateCanvasAiProviderImages).mockResolvedValueOnce([firstUrl]).mockResolvedValueOnce([nextUrl]);
  ctx.cacheCanvasGeneratedImageSource = vi.fn(async source => ({
    sourceUrl: source, url: source, path: source === nextUrl ? localPath : '',
  }));
  ctx.createCanvasImagePreviewThumbnail = vi.fn(async () => '');
  ctx.getCanvasImageInputsForNode = vi.fn(async (node: CanvasImageItem, _mode, _delivery, sources?: CanvasImageItem[]) => ({
    images: (sources || []).filter(item => node.inputs?.includes(item.id)).map(item => item.item.url || item.item.path || ''),
    videos: [], audios: [], usedRemoteFirst: false, temporaryShareIds: [],
  }));
  const bridge = {
    buildGeneratorNode: (_position: { x: number; y: number }, inputs: string[]) =>
      ({ ...target, inputs, item: { ...target.item, content: '' } }),
    sourceItems: () => [],
    runGenerator: (node: CanvasImageItem, options: Parameters<typeof runCanvasAiGeneratorTargetImpl>[2]) =>
      runCanvasAiGeneratorTargetImpl(ctx, node, options),
  };
  const first = await runChatMediaGeneration({ ...bridge, toolName: 'generate_image', args: { prompt: '一盏台灯' } });
  expect(first.media[0]).toMatchObject({ url: firstUrl, path: undefined });
  const args = resolveChatReferenceArguments({ toolName: 'edit_image', args: { prompt: '改为蓝色' },
    currentImageAttachments: [], latestGenerated: first.media[0] });
  const second = await runChatMediaGeneration({ ...bridge, toolName: 'edit_image', args });
  expect(second.media[0]).toMatchObject({ path: localPath });
  const [firstRequest, editRequest] = vi.mocked(generateCanvasAiProviderImages).mock.calls.map(([request]) => request);
  expect(editRequest.inputImages).toEqual([firstUrl]);
  expect(editRequest.clientRequestId).not.toBe(firstRequest.clientRequestId);
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(2);
  expect(ctx.addGeneratedImagesToDrawer).toHaveBeenCalledTimes(2);
});

it('delivers an HTTPS chat batch on one deadline and hands each original download to the drawer', async () => {
  const { ctx, target } = fixture();
  const urls = ['https://cdn.example/large.png', 'https://cdn.example/second.png'];
  vi.mocked(generateCanvasAiProviderImages).mockResolvedValue(urls);
  const finish: Array<() => void> = [];
  ctx.cacheCanvasGeneratedImageSource = vi.fn((source: string) => new Promise<{ sourceUrl: string; path: string; url: string }>(resolve => {
    finish.push(() => resolve({ sourceUrl: source, url: 'asset://' + source, path: 'cached-' + urls.indexOf(source) }));
  }));
  ctx.createCanvasImagePreviewThumbnail = vi.fn();
  vi.useFakeTimers();
  try {
    const generation = runChatMediaGeneration({
      toolName: 'generate_image', args: { prompt: '一张图' }, sourceItems: () => [],
      buildGeneratorNode: () => ({ ...target, item: { ...target.item, content: '' } }),
      runGenerator: (node, options) => runCanvasAiGeneratorTargetImpl(ctx, node, options),
    });
    await vi.advanceTimersByTimeAsync(1510);
    const result = await generation;
    expect(result.media.map(image => image.url)).toEqual(urls);
    expect(generateCanvasAiProviderImages).toHaveBeenCalledOnce();
    expect(ctx.cacheCanvasGeneratedImageSource).toHaveBeenCalledTimes(2);
    expect(ctx.createCanvasImagePreviewThumbnail).not.toHaveBeenCalled();
    finish.forEach(done => done());
    for (const [index, [[image], options]] of vi.mocked(ctx.addGeneratedImagesToDrawer).mock.calls.entries()) {
      expect(image.id).toBe(result.media[index].assetId);
      expect(options?.origin).toBe('chat');
      await expect(options?.cachePath).resolves.toBe('cached-' + index);
    }
    expect(ctx.addGeneratedImagesToDrawer).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('creates a fresh receipt and output IDs for each completed generation', async () => {
  const { target, ctx, updateAi } = fixture();
  vi.mocked(generateCanvasAiProviderImages).mockResolvedValue(['https://cdn.example/image.png']);
  const first = await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, showResultToast: false });
  const firstRequest = target.ai?.imageClientRequestId;
  const second = await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi, showResultToast: false });
  expect(target.ai?.imageClientRequestId).not.toBe(firstRequest);
  expect(second[0].id).not.toBe(first[0].id);
  expect(vi.mocked(generateCanvasAiProviderImages).mock.calls.map(([input]) => input.clientRequestId)).toEqual([firstRequest, target.ai?.imageClientRequestId]);
});

it.each(['image-generator', 'video-generator', 'music-generator'] as const)(
  'requires wallet reselection before submitting a historical %s with mixed routes',
  async type => {
    const { target, ctx, updateAi } = fixture();
    const ai = target.ai!;
    ai.type = type;
    ai.credentialSource = 'wallet';
    ai.providerCandidates = [...ai.providerCandidates!, { source: 'local', provider: 'custom', model: 'archived-model' }];
    await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi });
    expect(updateAi).toHaveBeenCalledWith({ status: 'error', error: expect.stringContaining('重新选择钱包模型') });
    expect(ai.providerCandidates[1].model).toBe('archived-model');
    expect(invoke).not.toHaveBeenCalled();
    expect(generateCanvasAiProviderImages).not.toHaveBeenCalled();
  },
);

it('submits once through the wallet after an old image node explicitly selects its wallet route', async () => {
  const { target, ctx, updateAi } = fixture('single_asset', 1);
  const ai = target.ai!;
  const walletRoutes = ai.providerCandidates!;
  const actual = await vi.importActual<typeof import('../../canvasAiImage')>('../../canvasAiImage');
  vi.mocked(generateCanvasAiProviderImages).mockImplementation(actual.generateCanvasAiProviderImages);
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'append_ai_debug_log') return;
    if (command !== 'generate_cloud_images') throw new Error(String(command));
    return { images: ['https://cdn.example/restored.png'], model: 'arbitrary-image', chargedCredits: '2' };
  });
  ai.credentialSource = 'local';
  ai.providerCandidates = [{ ...walletRoutes[0], source: 'local' }];
  await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi });
  expect(invoke).not.toHaveBeenCalled();
  Object.assign(ai, { credentialSource: 'wallet', providerCandidates: walletRoutes });
  await runCanvasAiGeneratorTargetImpl(ctx, target, { updateAi });
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(['generate_cloud_images', 'append_ai_debug_log']);
  expect(invoke).toHaveBeenCalledWith('generate_cloud_images', expect.objectContaining({
    request: expect.objectContaining({ model: 'arbitrary-image', clientRequestId: expect.any(String) }),
  }));
  expect(ai.outputs?.[0]?.url).toBe('https://cdn.example/restored.png');
});

it('preserves a completed historical node when its run control is used again', async () => {
  const scenario = realControlScenario();
  const outputs = [{ id: 'saved-image', status: 'success' as const, url: 'https://cdn.example/saved.png' }];
  Object.assign(scenario.target.ai!, { credentialSource: 'local', status: 'success', outputs });
  handleCanvasAiRunClickImpl(scenario.control,
    scenario.event as unknown as Parameters<typeof handleCanvasAiRunClickImpl>[1], scenario.target.id);
  await Promise.all(scenario.pending);
  expect(scenario.ref.current).toEqual([scenario.target]);
  expect(scenario.target.ai?.outputs).toBe(outputs);
  expect(scenario.tokens.current.size).toBe(0);
  expect(invoke).not.toHaveBeenCalled();
  expect(generateCanvasAiProviderImages).not.toHaveBeenCalled();
});

it.each(['full', 'single', 'downstream', 'failed sibling'])('restores paid workflow downloads without repeating the request (%s)', async mode => {
  const { target, ctx } = fixture('multiple_assets', 2);
  const agent = { ...target, id: 'analysis', ai: undefined };
  const render = { ...target, id: 'render', inputs: [agent.id], ai: { ...target.ai!, count: 2 } };
  const next = { ...target, id: 'finish', inputs: [render.id] };
  const nodes = mode === 'downstream' ? [agent, render, next] : [agent, render];
  const failedSibling = vi.fn();
  if (mode === 'failed sibling') nodes.push({ ...next, id: 'failed', inputs: [agent.id] });
  const moduleNode: CanvasImageItem = {
    ...target, id: 'module', ai: {
      type: 'workflow', status: 'idle', workflow: { id: 'paid', label: '产品效果图', hint: '', nodes },
    },
  };
  const ref = { current: [moduleNode] };
  const first = 'https://cdn.example/first.png';
  const second = 'https://cdn.example/second.png';
  const last = 'https://cdn.example/last.png';
  let offline = true;
  let beforeFirstDownload = '';
  ctx.createCanvasImagePreviewThumbnail = vi.fn(async () => 'thumbnail');
  ctx.cacheCanvasGeneratedImageSource = vi.fn(async source => {
    beforeFirstDownload ||= JSON.stringify(ref.current[0].ai?.workflowRuntime);
    if (offline && source === first) throw new Error('HTTP 503');
    return { path: 'C:/cache/' + source.split('/').pop(), url: 'asset://cached', sourceUrl: source };
  });
  vi.mocked(generateCanvasAiProviderImages).mockResolvedValueOnce([first, second]).mockResolvedValueOnce([last]);
  type Run = Parameters<typeof runCanvasWorkflowModuleNodeImpl>[0];
  const common: Run = {
    activeCanvasIdRef: ctx.activeCanvasIdRef, canvasItemsRef: ref, commitCanvasAiPromptDraft: vi.fn(),
    canvasSessionItemsRef: { current: new Map() }, canvasAiRunTokensRef: { current: new Map() },
    workflowResultPublisherRef: { current: vi.fn() }, getCanvasSessionItems: () => ref.current,
    itemsRef: { current: [] }, foldersRef: { current: [] }, isCanvasModeRef: { current: true },
    getCanvasAiErrorSummary: message => message ?? '', markCanvasRunNodeActive: vi.fn(), markCanvasRunNodeSettled: vi.fn(),
    notifyCanvasAiGenerationResult: vi.fn(), showToast: vi.fn(), updateCanvasSelection: vi.fn(),
    waitForCanvasBackgroundPatches: async () => {}, hydrateCanvasWorkflowSlotAssetsFromDrawer: items => items,
    instantiateCanvasWorkflowTemplateItems: workflow => ({
      workflow, items: structuredClone(nodes), idMap: new Map(nodes.map(node => [node.id, node.id])),
    }),
    updateCanvasAiGeneratorDataForCanvas: (_canvas, _id, patch) => {
      const current = ref.current[0];
      return ref.current[0] = { ...current, ai: { ...current.ai!, ...patch } };
    },
    runCanvasTextAgentTarget: vi.fn(async (_node, options) => {
      options.updateTextOutput('product brief');
      return 'product brief';
    }),
    runCanvasAiGeneratorTarget: async (node, options) => {
      if (node.id !== 'failed') return runCanvasAiGeneratorTargetImpl(ctx, node, options);
      failedSibling();
      options.updateAi({ status: 'error', error: '模型不支持该分辨率', outputs: [] });
      return [];
    },
  };
  const run = () => generateCanvasWorkflowModuleNodeImpl({
    ...common, runCanvasWorkflowModuleNode: id => runCanvasWorkflowModuleNodeImpl(common, id),
    appendCanvasItems: vi.fn(), cloneCanvasWorkflowModuleForRerun: () => { throw new Error('unexpected clone'); },
  }, moduleNode.id);
  await run();
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(1);
  expect(beforeFirstDownload).toContain(first);
  expect(beforeFirstDownload).toContain(second);
  const saved = JSON.stringify({ items: ref.current });
  ref.current = sanitizeCanvasPersistedState(JSON.parse(saved)).items;
  const receipt = () => {
    const runtime = ref.current[0].ai?.workflowRuntime;
    return !Array.isArray(runtime) && runtime?.nodeSnapshots?.render.ai?.outputs?.[0];
  };
  const requestId = vi.mocked(generateCanvasAiProviderImages).mock.calls[0][0].clientRequestId;
  expect(receipt()).toMatchObject({ clientRequestId: requestId, sourceUrl: first, status: 'success', cacheStatus: 'failed', workflowDownloadPending: true });
  expect(ref.current[0].ai?.status).toBe('error');
  const resume = mode === 'single' ? () => retryCanvasCollapsedWorkflowOutputImpl({
    ...common, pushCanvasUndoSnapshot: vi.fn(), createCanvasAiOutputDrafts: ctx.createCanvasAiOutputDrafts,
  }, moduleNode.id, 0) : run;
  await resume();
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(1);
  expect(receipt()).toMatchObject({ clientRequestId: requestId, sourceUrl: first, workflowDownloadPending: true });
  offline = false;
  await resume();
  expect(receipt()).toMatchObject({ sourceUrl: first, clientRequestId: requestId, path: 'C:/cache/first.png', cacheStatus: 'ready' });
  expect(ref.current[0].ai?.status).toBe(mode === 'failed sibling' ? 'error' : 'success');
  expect(failedSibling).toHaveBeenCalledTimes(mode === 'failed sibling' ? 1 : 0);
  expect(canResumeWorkflowDownload(ref.current[0].ai)).toBe(false);
  expect(common.runCanvasTextAgentTarget).toHaveBeenCalledTimes(1);
  expect(generateCanvasAiProviderImages).toHaveBeenCalledTimes(mode === 'downstream' ? 2 : 1);
  expect(vi.mocked(ctx.cacheCanvasGeneratedImageSource).mock.calls.filter(([url]) => url === second)).toHaveLength(1);
});

it('blocks full and single-output workflow runs before cloning, clearing outputs or submitting', async () => {
  const { target: walletNode, ctx } = fixture();
  const builtin = CANVAS_BUILT_IN_WORKFLOWS[0]!;
  const outputs = [{ id: 'saved', status: 'success' as const, url: 'https://cdn.example/saved.png' }];
  const legacyNode: CanvasImageItem = {
    ...walletNode, id: 'legacy', inputs: [walletNode.id],
    ai: { ...walletNode.ai!, credentialSource: 'local', status: 'success', outputs },
  };
  const moduleNode: CanvasImageItem = {
    ...walletNode, id: 'module',
    ai: {
      type: 'workflow', presetId: builtin.id, status: 'success', outputs,
      workflow: {
        id: builtin.id, label: builtin.label, hint: builtin.hint, builtin: true,
        nodes: [legacyNode],
      },
    },
  };
  const showToast = vi.fn();
  const runGenerator = vi.fn((...args: [CanvasImageItem, Parameters<typeof runCanvasAiGeneratorTargetImpl>[2]]) =>
    runCanvasAiGeneratorTargetImpl(ctx, ...args));
  const canvasItemsRef = { current: [moduleNode] };
  const common = {
    activeCanvasIdRef: ctx.activeCanvasIdRef, canvasItemsRef, commitCanvasAiPromptDraft: vi.fn(),
    canvasSessionItemsRef: { current: new Map<string, CanvasImageItem[]>() },
    getCanvasSessionItems: () => canvasItemsRef.current,
    getCanvasWorkflowExpandedGroupItems: (groupId: string, items: CanvasImageItem[] = canvasItemsRef.current) =>
      items.filter(item => getCanvasWorkflowGroup(item)?.groupId === groupId),
    runCanvasAiGeneratorTarget: runGenerator, showToast,
    appendCanvasItems: vi.fn(), cloneCanvasWorkflowModuleForRerun: vi.fn(), runCanvasWorkflowModuleNode: vi.fn(),
    updateCanvasItemsImmediate: vi.fn(), updateCanvasAiGeneratorDataForCanvas: vi.fn(),
  };

  await runCanvasWorkflowModuleNodeImpl(common as unknown as Parameters<typeof runCanvasWorkflowModuleNodeImpl>[0], moduleNode.id);
  await generateCanvasWorkflowModuleNodeImpl(common, moduleNode.id);
  await retryCanvasCollapsedWorkflowOutputImpl(common as unknown as Parameters<typeof retryCanvasCollapsedWorkflowOutputImpl>[0], moduleNode.id, 0);
  expect(common.cloneCanvasWorkflowModuleForRerun).not.toHaveBeenCalled();
  expect(common.appendCanvasItems).not.toHaveBeenCalled();
  expect(moduleNode.ai?.outputs).toBe(outputs);

  for (const node of [walletNode, legacyNode]) {
    node.workflowGroup = { groupId: 'group', templateId: node.id, workflowId: builtin.id, module: moduleNode };
  }
  canvasItemsRef.current = [walletNode, legacyNode];
  await runCanvasExpandedWorkflowFromNodeImpl(common as unknown as Parameters<typeof runCanvasExpandedWorkflowFromNodeImpl>[0], walletNode.id);
  await retryCanvasExpandedWorkflowOutputImpl(common as unknown as Parameters<typeof retryCanvasExpandedWorkflowOutputImpl>[0], legacyNode.id, 0);
  expect(common.updateCanvasItemsImmediate).not.toHaveBeenCalled();
  expect(common.updateCanvasAiGeneratorDataForCanvas).not.toHaveBeenCalled();
  expect(legacyNode.ai?.outputs).toBe(outputs);
  expect(showToast).toHaveBeenCalledTimes(5);
  expect(showToast.mock.calls.every(([message]) => String(message).includes('重新选择钱包模型'))).toBe(true);
  expect(runGenerator).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});
