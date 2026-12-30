import { describe, expect, it } from 'vitest';
import type { BufferItem } from '../types';
import type { CanvasImageItem } from '../features/canvasModel';
import { canvasImageNeedsRecovery } from '../features/canvasImageOutputPlan';
import { getCanvasAiTimedOutRecoveryCandidates } from '../features/canvasAiTimedOutRecovery';
import {
  cloneDrawerValue,
  normalizeInterruptedCanvasAiRun,
  sanitizeCanvasPersistedState,
  stripHeavyDataThumbnail,
} from './canvasSerialization';

const createCanvasNode = (ai: CanvasImageItem['ai']): CanvasImageItem => ({
  id: 'node-1',
  x: 0,
  y: 0,
  width: 320,
  height: 320,
  item: {
    id: 'item-1',
    type: 'image',
    content: 'generated media',
    createdAt: 1,
  },
  ai,
});

describe('canvas serialization', () => {
  it('removes legacy local analysis data without touching AI inspiration profiles', () => {
    const inspirationProfile = {
      itemId: 'item-1',
      summary: 'AI analyzed industrial design reference',
      objects: [],
      category: 'product',
      form: { silhouette: [], geometry: [], proportion: [] },
      cmf: { colors: ['charcoal'], materials: ['aluminum'], finishes: ['matte'] },
      style: [],
      interaction: [],
      scene: [],
      mood: [],
      userTags: [],
      userNotes: [],
      aiTags: [],
    } satisfies NonNullable<BufferItem['inspirationProfile']>;
    const item = {
      id: 'item-1',
      type: 'image',
      content: 'image',
      createdAt: 1,
      inspirationProfile,
      alchemy: { state: 'alchemy', result: { colors: ['#ffffff'] } },
    } as BufferItem & { alchemy: unknown };

    const stripped = stripHeavyDataThumbnail(item);

    expect('alchemy' in stripped).toBe(false);
    expect(stripped.inspirationProfile).toBe(inspirationProfile);
    expect('alchemy' in item).toBe(true);
  });

  it('removes oversized data thumbnails and data provenance without mutating the input', () => {
    const thumbnail = `data:image/png;base64,${'a'.repeat(96 * 1024)}`;
    const item = {
      id: 'item-1',
      type: 'image',
      content: 'image',
      createdAt: 1,
      thumbnail,
      sourceUrl: 'data:image/png;base64,source',
      originalUrl: 'data:image/png;base64,original',
    } as BufferItem;

    const stripped = stripHeavyDataThumbnail(item);

    expect(stripped).not.toBe(item);
    expect(stripped.thumbnail).toBeUndefined();
    expect(stripped.sourceUrl).toBeUndefined();
    expect(stripped.originalUrl).toBeUndefined();
    expect(item.thumbnail).toBe(thumbnail);
  });

  it('keeps the active canvas size cap and treats AVIF as an invalid video result', () => {
    const node = createCanvasNode({
      type: 'video-generator',
      status: 'success',
      generatedAt: 1,
      outputs: [{
        id: 'output-1',
        mediaType: 'video',
        status: 'success',
        url: 'https://example.com/generated.avif',
        generatedAt: 1,
      }],
    });

    const restored = sanitizeCanvasPersistedState({
      items: [node],
      size: { width: 999_999, height: 999_999 },
      scale: 1,
      scroll: { left: -20, top: -10 },
      updatedAt: 1,
    });

    expect(restored.size).toEqual({ width: 20_000, height: 20_000 });
    expect(restored.scroll).toEqual({ left: 0, top: 0 });
    expect(restored.items[0]?.ai?.status).toBe('error');
    expect(restored.items[0]?.ai?.outputs?.[0]?.status).toBe('error');
  });

  it('does not promote an interrupted working node from a usable output', () => {
    const node = createCanvasNode({
      type: 'image-generator',
      status: 'working',
      generatedAt: 1,
      outputs: [{
        id: 'output-1',
        mediaType: 'image',
        status: 'success',
        url: 'https://example.com/generated.png',
        generatedAt: 1,
      }],
    });

    const restored = sanitizeCanvasPersistedState({ items: [node] });

    expect(restored.items[0]?.ai?.status).toBe('error');
    expect(restored.items[0]?.ai?.outputs?.[0]?.status).toBe('success');
  });

  it('keeps independent receipts if the app closes before the final node status is saved', () => {
    const node = createCanvasNode({ type: 'image-generator', credentialSource: 'wallet', status: 'working',
      imageClientRequestId: 'run', outputs: [
        { id: 'a', clientRequestId: 'run:slot:1', status: 'success', path: 'first.png' },
        { id: 'b', clientRequestId: 'run:slot:2', status: 'recovery' },
        { id: 'c', clientRequestId: 'run:slot:3', status: 'working' },
      ] });
    const restored = sanitizeCanvasPersistedState(JSON.parse(JSON.stringify({ items: [node] }))).items[0];
    expect(restored.ai).toMatchObject({ status: 'recovery', imageClientRequestId: 'run',
      outputs: [{ status: 'success', path: 'first.png' }, { status: 'recovery', clientRequestId: 'run:slot:2' },
        { status: 'recovery', clientRequestId: 'run:slot:3' }] });
  });

  it('reopens a single image using only its original request, including older interrupted saves', () => {
    for (const status of ['working', 'error'] as const) {
      const error = status === 'error' ? '上次生成已中断，请重新生成' : undefined;
      const node = createCanvasNode({
        type: 'image-generator', credentialSource: 'wallet', status, error,
        imageClientRequestId: 'original', outputs: [{ id: 'one', status, error, generatedAt: 1 }],
      });
      const restored = sanitizeCanvasPersistedState(JSON.parse(JSON.stringify({ items: [node] }))).items[0];
      expect(restored.ai).toMatchObject({ status: 'recovery', imageClientRequestId: 'original',
        outputs: [{ id: 'one', status: 'recovery', clientRequestId: 'original' }] });
      expect(canvasImageNeedsRecovery(restored.ai)).toBe(true);
      expect(getCanvasAiTimedOutRecoveryCandidates([restored], 30)).toEqual([]);
      expect(normalizeInterruptedCanvasAiRun(restored)).toEqual(restored);
      expect(node.ai?.outputs?.[0]?.status).toBe(status);
    }
  });

  it('keeps a finished image and restores the shared receipt for the remaining images', () => {
    const finished = { id: 'a', status: 'success' as const, path: 'kept.png', clientRequestId: 'shared' };
    const node = createCanvasNode({
      type: 'image-generator', credentialSource: 'wallet', status: 'working',
      imageOutputMode: 'multiple_assets', imageExpectedOutputCount: 2,
      outputs: [finished, { id: 'b', status: 'working' }],
    });
    const restored = normalizeInterruptedCanvasAiRun(node);
    expect(restored.ai).toMatchObject({ status: 'recovery', imageClientRequestId: 'shared',
      outputs: [finished, { id: 'b', status: 'recovery', clientRequestId: 'shared' }] });
    expect(canvasImageNeedsRecovery(restored.ai)).toBe(true);
    expect(normalizeInterruptedCanvasAiRun(node, new Set([node.id]))).toBe(node);
  });

  it('uses a node-only receipt for a single job but never looks up a multi-job parent', () => {
    const node = createCanvasNode({ type: 'image-generator', credentialSource: 'wallet', status: 'working',
      imageClientRequestId: 'run', outputs: [] });
    expect(normalizeInterruptedCanvasAiRun(node).ai?.status).toBe('recovery');
    const multi = createCanvasNode({ ...node.ai!, count: 3 });
    expect(normalizeInterruptedCanvasAiRun(multi).ai?.status).toBe('error');
  });

  it('recognizes a completed wallet image before the final status was saved and preserves pending downloads', () => {
    const output = { id: 'one', status: 'success' as const, clientRequestId: 'original', url: 'https://example.org/one.png' };
    const node = createCanvasNode({ type: 'image-generator', credentialSource: 'wallet', status: 'working',
      imageClientRequestId: 'original', outputs: [output] });
    expect(normalizeInterruptedCanvasAiRun(node).ai).toMatchObject({ status: 'success', outputs: [output] });
    const pending = { ...output, workflowDownloadPending: true };
    const workflow = createCanvasNode({ ...node.ai!, outputs: [pending] });
    expect(normalizeInterruptedCanvasAiRun(workflow).ai).toMatchObject({ status: 'error', outputs: [pending] });
  });

  it('never reopens a stopped or rejected job and does not reinterpret unrelated errors', () => {
    for (const imageRecoveryClosed of ['stopped', 'failed'] as const) {
      const node = createCanvasNode({ type: 'image-generator', credentialSource: 'wallet', status: 'working',
        imageClientRequestId: 'run', outputs: [{ id: 'slot', status: 'working', clientRequestId: 'run', imageRecoveryClosed }] });
      const restored = normalizeInterruptedCanvasAiRun(node);
      expect(canvasImageNeedsRecovery(restored.ai)).toBe(false);
      expect(getCanvasAiTimedOutRecoveryCandidates([restored])).toEqual([]);
      const shared = createCanvasNode({ ...node.ai!, imageOutputMode: 'multiple_assets',
        outputs: [...node.ai!.outputs!, { id: 'next', status: 'working', clientRequestId: 'run' }] });
      const other = normalizeInterruptedCanvasAiRun(shared);
      expect(other.ai?.outputs?.[1]).toMatchObject({ status: 'error', imageRecoveryClosed });
      expect(getCanvasAiTimedOutRecoveryCandidates([other])).toEqual([]);
    }
    const failed = createCanvasNode({ type: 'image-generator', credentialSource: 'wallet', status: 'error',
      error: '生成失败', imageClientRequestId: 'run', outputs: [{ id: 'slot', status: 'error', clientRequestId: 'run' }] });
    expect(normalizeInterruptedCanvasAiRun(failed)).toBe(failed);
  });

  it('retains an already received source when a sibling slot has failed', () => {
    const node = createCanvasNode({ type: 'image-generator', credentialSource: 'wallet', status: 'working',
      imageClientRequestId: 'run', outputs: [
        { id: 'a', status: 'working', clientRequestId: 'run:slot:1', sourceUrl: 'https://example.org/one.png' },
        { id: 'b', status: 'error', clientRequestId: 'run:slot:2', imageRecoveryClosed: 'failed' },
      ] });
    expect(normalizeInterruptedCanvasAiRun(node).ai).toMatchObject({ status: 'error', outputs: [
      { status: 'success', url: 'https://example.org/one.png' },
      { status: 'error', imageRecoveryClosed: 'failed' },
    ] });
  });

  it('keeps registered background runs working across canvas switches', () => {
    const node = createCanvasNode({
      type: 'image-generator',
      status: 'working',
      generatedAt: 1,
      outputs: [],
    });

    const restored = sanitizeCanvasPersistedState(
      { items: [node] },
      { activeRunNodeIds: new Set(['node-1']) },
    );

    expect(restored.items[0]?.ai?.status).toBe('working');
  });

  it('preserves Chat-generated media provenance through JSON persistence and restore', () => {
    const node = {
      ...createCanvasNode(undefined),
      chatGeneratedMedia: {
        mediaId: 'chat-media-1',
        assetId: 'drawer-asset-1',
        mediaType: 'image' as const,
        prompt: '一张产品图',
        generatedAt: 123,
      },
    };
    const restored = sanitizeCanvasPersistedState(JSON.parse(JSON.stringify({ items: [node] })));
    expect(restored.items[0]?.chatGeneratedMedia).toEqual(node.chatGeneratedMedia);
  });

  it('deep-clones drawer values', () => {
    const source = { folders: [{ id: 'folder-1' }] };
    const cloned = cloneDrawerValue(source);

    expect(cloned).toEqual(source);
    expect(cloned).not.toBe(source);
    expect(cloned.folders).not.toBe(source.folders);
  });
});
