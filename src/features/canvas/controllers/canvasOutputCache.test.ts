import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCanvasAiOutputPreviewSlots } from '../../../utils/canvasWorkflowRuntime';
import type { CanvasAiGeneratedOutput, CanvasImageItem } from '../../canvasModel';
import { canvasImagePreviewSources, canvasOutputCacheSlots } from '../canvasOutputCache';
import { runDerivedUiEffect02 } from './canvasDerivedEffects';
import { cacheCanvasGeneratedImageSourceImpl, settleCanvasAiOutputThumbnailJobImpl } from './canvasMediaActions';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (path: string) => `asset://${path}` }));

const stable = 'https://api.unmind.art/v1/ai/image-results/result.png';
const expired = 'https://cdn.example/generated-images/result.png?signature=expired';
const local = 'C:/cache/result.png';
const output: CanvasAiGeneratedOutput = {
  id: 'drawer-id', clientRequestId: 'paid-123', status: 'success', mediaType: 'image',
  url: expired, sourceUrl: stable, cacheStatus: 'failed',
};

function fixture(overrides: Partial<CanvasAiGeneratedOutput> = {}) {
  const node: CanvasImageItem = {
    id: 'node', x: 0, y: 0, width: 320, height: 300,
    item: { id: 'generator', type: 'text', content: '', createdAt: 1 },
    ai: { type: 'image-generator', outputs: [{ ...output, ...overrides }] },
  };
  const ctx: Parameters<typeof runDerivedUiEffect02>[0] = {
    isCanvasMode: true, canvasItems: [node], itemsRef: { current: [{
      id: 'drawer-id', type: 'image', content: '', createdAt: 1, url: expired, sourceUrl: expired,
    }] },
    CANVAS_AI_OUTPUT_SOURCE_RECOVERY_RETRY_DELAY_MS: 8000,
    canvasAiOutputSourceRecoveryAttemptedRef: { current: new Set() },
    canvasAiOutputSourceRecoveryInFlightRef: { current: new Set() },
    canvasAiOutputSourceRecoveryRetryAtRef: { current: new Map() },
    cacheCanvasGeneratedImageSource: (source, name) => cacheCanvasGeneratedImageSourceImpl({
      GENERATED_IMAGE_CACHE_RETRY_DELAYS_MS: [], webImageCacheDirRef: { current: 'C:/cache' },
    }, source, name),
    updateCanvasItemsImmediate: updater => ctx.canvasItems = updater(ctx.canvasItems),
    setItems: updater => { ctx.itemsRef.current = typeof updater === 'function' ? updater(ctx.itemsRef.current) : updater; },
    enqueueCanvasAiOutputThumbnailJob: vi.fn(), scheduleCanvasChangedNodesPatchSave: vi.fn(),
    scheduleCanvasStateSave: vi.fn(), setCanvasAiOutputSourceRecoveryTick: vi.fn(),
  };
  return ctx;
}

function thumbnailContext(ctx: ReturnType<typeof fixture>): Parameters<typeof settleCanvasAiOutputThumbnailJobImpl>[0] {
  return {
    ...ctx, generatedImageCachePendingIdsRef: { current: new Set() },
    canvasPanRef: { current: null }, isCanvasInteractingRef: { current: false },
    isCanvasZoomingRef: { current: false }, updateDrawerItemsDeferred: vi.fn(),
    settleCanvasAiOutputThumbnailJob: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(invoke).mockReset().mockResolvedValue(local);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('canvas generated image recovery', () => {
  it('falls back once per distinct preview source without forwarding expired signatures', () => {
    expect(canvasImagePreviewSources('asset://thumbnail', expired, stable)).toEqual([
      'asset://thumbnail', expired, stable, stable + '?delivery=direct',
    ]);
    expect(canvasImagePreviewSources(stable, stable, stable)).toEqual([stable, stable + '?delivery=direct']);
    expect(canvasImagePreviewSources('asset://thumbnail', 'https://example.com/other.png')).toEqual([
      'asset://thumbnail', 'https://example.com/other.png',
    ]);
  });

  it('retries only the download of the paid result and persists its original and drawer path', async () => {
    const ctx = fixture({ sourceUrl: 'https://example.com/expired.png', url: stable });
    vi.mocked(invoke).mockRejectedValueOnce(new Error('temporary network error'));
    runDerivedUiEffect02(ctx);
    runDerivedUiEffect02(ctx);
    await vi.advanceTimersByTimeAsync(7999);
    runDerivedUiEffect02(ctx);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(ctx.canvasItems[0].ai?.outputs?.[0]).toMatchObject({
      status: 'success', cacheStatus: 'failed', sourceUrl: stable, clientRequestId: output.clientRequestId,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.setCanvasAiOutputSourceRecoveryTick).toHaveBeenCalledOnce();
    runDerivedUiEffect02(ctx);
    await vi.advanceTimersByTimeAsync(0);
    runDerivedUiEffect02(ctx);
    expect(vi.mocked(invoke).mock.calls).toEqual(Array.from({ length: 2 }, () =>
      ['cache_web_image', expect.objectContaining({ generatedResult: true, url: stable })]));
    expect(ctx.canvasItems[0].ai?.outputs?.[0]).toMatchObject({ status: 'success', cacheStatus: 'ready', path: local });
    expect(ctx.itemsRef.current[0]).toMatchObject({ sourceUrl: stable, path: local });
    expect(ctx.scheduleCanvasChangedNodesPatchSave).toHaveBeenCalledWith(['node']);
    expect(ctx.enqueueCanvasAiOutputThumbnailJob).toHaveBeenCalledOnce();
  });

  it('reuses a local drawer file for the same key despite an expired signed URL', () => {
    const ctx = fixture();
    ctx.itemsRef.current[0].path = local;
    runDerivedUiEffect02(ctx);
    expect(invoke).not.toHaveBeenCalled();
    expect(ctx.canvasItems[0].ai?.outputs?.[0]).toMatchObject({ cacheStatus: 'ready', path: local });
  });

  it('resumes interrupted pending originals without duplicating an active drawer download', async () => {
    const ctx = fixture({ cacheStatus: 'pending', generatedAt: Date.now() });
    runDerivedUiEffect02(ctx);
    expect(invoke).not.toHaveBeenCalled();
    ctx.canvasItems[0].ai!.outputs![0].generatedAt = 1;
    runDerivedUiEffect02(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledOnce();
    expect(ctx.canvasItems[0].ai?.outputs?.[0]).toMatchObject({ cacheStatus: 'ready', path: local });
  });

  it('keeps a pending original independent of the remote preview outcome', () => {
    const ctx = fixture({ cacheStatus: 'pending', generatedAt: Date.now() });
    const job = { key: 'remote', source: stable, outputId: output.id, clientRequestId: output.clientRequestId };
    settleCanvasAiOutputThumbnailJobImpl(thumbnailContext(ctx), job, { thumbnail: 'asset://preview', cacheStatus: 'ready' });
    settleCanvasAiOutputThumbnailJobImpl(thumbnailContext(ctx), job, { cacheStatus: 'failed' });
    runDerivedUiEffect02(ctx);
    expect(ctx.canvasItems[0].ai?.outputs?.[0]).toMatchObject({ thumbnail: 'asset://preview', cacheStatus: 'pending' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'all', 'final'])('recovers both the %s workflow preview and the stored generator', async mode => {
    const ctx = fixture();
    const snapshot = { templateId: 'generator', ai: { outputs: [output] } };
    ctx.canvasItems[0].ai = {
      type: 'workflow', workflowOutputMode: mode === 'final' ? 'final' : 'all',
      outputs: [{ ...output, id: 'public-id', nodeId: 'generator' }],
      workflow: { id: 'workflow', label: 'Workflow', hint: '', nodes: [{
        id: 'generator', x: 0, y: 0, width: 320, height: 300,
        item: { type: 'text', name: 'Generator', content: '' }, ai: { type: 'image-generator', count: 1 },
      }] },
      workflowRuntime: mode === 'legacy' ? [snapshot] : { nodeSnapshots: { generator: snapshot } },
    };
    runDerivedUiEffect02(ctx);
    await vi.advanceTimersByTimeAsync(0);
    runDerivedUiEffect02(ctx);
    expect(invoke).toHaveBeenCalledOnce();
    expect(ctx.itemsRef.current[0].path).toBe(local);
    expect(ctx.canvasItems[0].ai?.outputs?.[0]).toMatchObject({ id: 'public-id', path: local });
    expect(getCanvasAiOutputPreviewSlots(ctx.canvasItems[0])[0]).toMatchObject({ path: local, cacheStatus: 'ready' });
    const job = vi.mocked(ctx.enqueueCanvasAiOutputThumbnailJob).mock.calls[0][0];
    settleCanvasAiOutputThumbnailJobImpl(thumbnailContext(ctx), job, { thumbnail: 'asset://thumbnail', cacheStatus: 'ready' });
    const ai = ctx.canvasItems[0].ai!;
    const stored = Array.isArray(ai.workflowRuntime) ? ai.workflowRuntime[0] : ai.workflowRuntime?.nodeSnapshots?.generator;
    expect(stored?.ai?.outputs?.[0]).toMatchObject({ id: output.id, path: local, thumbnail: 'asset://thumbnail' });
    expect(canvasOutputCacheSlots(ctx.canvasItems[0])[0]).toMatchObject({ path: local, thumbnail: 'asset://thumbnail' });
    expect(snapshot.ai.outputs[0].path).toBeUndefined();
  });
});
