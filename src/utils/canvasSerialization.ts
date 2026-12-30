import type { BufferItem, FloatingNoteSnapshot } from '../types';
import type { CanvasPersistedState } from '../types/canvasRuntime';
import { clamp } from '../features/common';
import { restoreCanvasNodeLists } from '../features/canvas/canvasStoredData';
import { recoverCanvasAiNodeWithUsableResults } from '../features/canvasAiOutputs';
import { canvasImageSlotSummary, hasIndependentCanvasImageRequests, isPendingCanvasImageSlot } from '../features/canvasImageOutputPlan';
import { canResumeWorkflowDownload } from '../features/canvasWorkflowOutputRetry';
import {
  CANVAS_BASE_HEIGHT,
  CANVAS_BASE_WIDTH,
  CANVAS_MAX_SCALE,
  CANVAS_MIN_SCALE,
  type CanvasAiGeneratedOutput,
  type CanvasImageItem,
} from '../features/canvasModel';
import { normalizeThreeSceneSpec } from '../features/three/model/normalizeThreeSceneSpec';
import { createThreeScenePreview } from '../features/three/preview/threeScenePreview';
import { normalizeSceneAnalysis } from '../features/three/model/threeSceneAnalysisSchema';

const DATA_THUMBNAIL_KEEP_MAX_CHARS = 96 * 1024;

export const isDataImageSourceValue = (value?: string | null) => (
  /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(String(value || '').trim())
);

const isDataVideoSourceValue = (value?: string | null) => (
  /^data:video\/[a-zA-Z0-9.+-]+;base64,/i.test(String(value || '').trim())
);

const isDataAudioSourceValue = (value?: string | null) => (
  /^data:audio\/[a-zA-Z0-9.+-]+;base64,/i.test(String(value || '').trim())
);

export const isDataMediaSourceValue = (value?: string | null) => (
  isDataImageSourceValue(value) || isDataVideoSourceValue(value) || isDataAudioSourceValue(value)
);

const cleanCanvasMediaUrl = (value?: string | null) => (
  String(value || '')
    .trim()
    .replace(/^["'`]+/g, '')
    .replace(/["'`\\]+$/g, '')
    .replace(/[.,;，。；]+$/g, '')
);

const hasCanvasVideoFileExtension = (value?: string | null) => (
  /\.(?:mp4|webm|mov|m4v|avi|mkv)(?:[?#].*)?$/i.test(cleanCanvasMediaUrl(value))
);

const hasCanvasImageFileExtension = (value?: string | null) => (
  /\.(?:jpe?g|png|webp|gif|bmp|avif|svg)(?:[?#].*)?$/i.test(cleanCanvasMediaUrl(value))
);

const isInvalidCanvasVideoSuccessOutput = (output: CanvasAiGeneratedOutput) => {
  if (output.status !== 'success') return false;
  const url = cleanCanvasMediaUrl(output.url);
  if (!url) return true;
  if (/^data:video\//i.test(url)) return false;
  if (hasCanvasVideoFileExtension(output.path || url)) return false;
  return hasCanvasImageFileExtension(url);
};

const stripLegacyAlchemy = (item: BufferItem): BufferItem => {
  if (!Object.prototype.hasOwnProperty.call(item, 'alchemy')) return item;
  const next = { ...item } as BufferItem & { alchemy?: unknown };
  delete next.alchemy;
  return next;
};

const stripDataImageProvenance = (item: BufferItem): BufferItem => {
  const hasDataSource = isDataImageSourceValue(item.sourceUrl);
  const hasDataOriginal = isDataImageSourceValue(item.originalUrl);
  if (!hasDataSource && !hasDataOriginal) return item;
  const next = { ...item };
  if (hasDataSource) next.sourceUrl = undefined;
  if (hasDataOriginal) next.originalUrl = undefined;
  return next;
};

export const stripHeavyDataThumbnail = (item: BufferItem): BufferItem => {
  const nextItem = stripDataImageProvenance(stripLegacyAlchemy(item));
  const thumbnail = nextItem.thumbnail || '';
  if (!isDataImageSourceValue(thumbnail) || thumbnail.length <= DATA_THUMBNAIL_KEEP_MAX_CHARS) {
    return nextItem;
  }
  const next = nextItem === item ? { ...item } : { ...nextItem };
  next.thumbnail = undefined;
  return next;
};

const getWorkflowEmbeddedImageDataSource = (item: BufferItem) => (
  [item.url, item.path, item.thumbnail, item.sourceUrl, item.originalUrl]
    .map(value => String(value || '').trim())
    .find(isDataImageSourceValue) || ''
);

export const prepareCanvasWorkflowTemplateItem = (item: BufferItem): BufferItem => {
  let next = stripHeavyDataThumbnail(item);
  if (item.type !== 'image') return next;

  const embeddedSource = getWorkflowEmbeddedImageDataSource(item);
  if (!embeddedSource) return next;

  next = {
    ...next,
    url: embeddedSource,
    path: undefined,
    sourceUrl: undefined,
    originalUrl: undefined,
  };
  if (next.thumbnail && isDataImageSourceValue(next.thumbnail) && next.thumbnail.length > DATA_THUMBNAIL_KEEP_MAX_CHARS) {
    next.thumbnail = undefined;
  }
  return next;
};

export const compactFloatingNoteSnapshot = (snapshot: FloatingNoteSnapshot): FloatingNoteSnapshot => {
  const thumbnail = snapshot.thumbnail || '';
  if (!isDataImageSourceValue(thumbnail) || thumbnail.length <= DATA_THUMBNAIL_KEEP_MAX_CHARS) {
    return snapshot;
  }
  return { ...snapshot, thumbnail: undefined };
};

export const stripCanvasItemDataImageProvenance = (item: CanvasImageItem): CanvasImageItem => {
  const nextItem = stripHeavyDataThumbnail(item.item);
  let nextAi = item.ai;
  if (item.ai?.outputs?.length) {
    let outputsChanged = false;
    const outputs = item.ai.outputs.map(output => {
      const thumbnail = output.thumbnail || '';
      if (!isDataImageSourceValue(thumbnail) || thumbnail.length <= DATA_THUMBNAIL_KEEP_MAX_CHARS) return output;
      outputsChanged = true;
      return { ...output, thumbnail: undefined };
    });
    if (outputsChanged) nextAi = { ...item.ai, outputs };
  }
  if (nextItem === item.item && nextAi === item.ai) return item;
  return { ...item, item: nextItem, ai: nextAi };
};

const INTERRUPTED_GENERATION_ERROR = '上次生成已中断，请重新生成';

export const normalizeInterruptedCanvasAiRun = (
  item: CanvasImageItem,
  activeRunNodeIds?: ReadonlySet<string>,
): CanvasImageItem => {
  let cleanItem = stripCanvasItemDataImageProvenance(restoreCanvasNodeLists(item));
  if (cleanItem.item.type === 'three-scene' && cleanItem.threeScene) {
    const sceneSpec = normalizeThreeSceneSpec(cleanItem.threeScene.sceneSpec);
    const persistedStatus = cleanItem.threeScene.status;
    const status = persistedStatus === 'working' ? 'error' : persistedStatus || 'success';
    const analysisCamera = cleanItem.threeScene.analysisCamera
      ? normalizeThreeSceneSpec({ ...sceneSpec, camera: cleanItem.threeScene.analysisCamera }).camera
      : status === 'success' ? sceneSpec.camera : undefined;
    const preview = cleanItem.threeScene.preview || createThreeScenePreview(sceneSpec);
    const sourceImageIds = Array.from(new Set([
      ...(Array.isArray(cleanItem.threeScene.sourceImageIds) ? cleanItem.threeScene.sourceImageIds : []),
      cleanItem.threeScene.sourceImageId,
    ].map(value => String(value || '').trim()).filter(Boolean))).slice(0, 8);
    const sourceImagePaths = Array.from(new Set([
      ...(Array.isArray(cleanItem.threeScene.sourceImagePaths) ? cleanItem.threeScene.sourceImagePaths : []),
      cleanItem.threeScene.sourceImagePath,
    ].map(value => String(value || '').trim()).filter(Boolean))).slice(0, 8);
    const sceneAnalysis = cleanItem.threeScene.sceneAnalysis
      ? normalizeSceneAnalysis(cleanItem.threeScene.sceneAnalysis)
      : undefined;
    const rawOverlay = cleanItem.threeScene.referenceOverlay;
    const referenceOverlay = {
      visible: typeof rawOverlay?.visible === 'boolean' ? rawOverlay.visible : true,
      opacity: clamp(Number(rawOverlay?.opacity), 0, 1),
      guides: typeof rawOverlay?.guides === 'boolean' ? rawOverlay.guides : false,
    };
    if (!Number.isFinite(Number(rawOverlay?.opacity))) referenceOverlay.opacity = 0.4;
    cleanItem = {
      ...cleanItem,
      item: { ...cleanItem.item, thumbnail: preview },
      threeScene: {
        ...cleanItem.threeScene,
        type: 'three-scene',
        sceneSpec,
        analysisCamera,
        sourceImageId: sourceImageIds[0] || '',
        sourceImageIds,
        ...(sourceImagePaths[0] ? { sourceImagePath: sourceImagePaths[0] } : {}),
        sourceImagePaths,
        preview,
        sceneAnalysis,
        referenceOverlay,
        status,
        error: persistedStatus === 'working'
          ? cleanItem.threeScene.error || '上次生成已中断，请重新生成'
          : cleanItem.threeScene.error,
      },
    };
  }
  if (cleanItem.ai?.type === 'video-generator') {
    const invalidVideoError = '接口返回了无效的视频结果，请重新生成';
    let hasInvalidVideoOutput = false;
    const outputs = (cleanItem.ai.outputs || []).map(output => {
      if (!isInvalidCanvasVideoSuccessOutput(output)) return output;
      hasInvalidVideoOutput = true;
      return {
        ...output,
        status: 'error' as const,
        error: output.error || invalidVideoError,
        generatedAt: output.generatedAt || cleanItem.ai?.generatedAt || Date.now(),
      };
    });
    if (hasInvalidVideoOutput) {
      return {
        ...cleanItem,
        ai: {
          ...cleanItem.ai,
          status: 'error',
          error: cleanItem.ai.error || invalidVideoError,
          outputs,
          generatedAt: cleanItem.ai.generatedAt || Date.now(),
        },
      };
    }
  }
  const ai = cleanItem.ai;
  if (!ai || activeRunNodeIds?.has(cleanItem.id)) return cleanItem;
  // Older restores permanently marked interrupted jobs as failed, even with a receipt.
  const interrupted = ai.status === 'working' || (ai.status === 'error' && ai.error === INTERRUPTED_GENERATION_ERROR);
  if (interrupted && ai.type === 'image-generator' && ai.credentialSource === 'wallet') {
    const slots = ai.outputs || [];
    const independent = hasIndependentCanvasImageRequests(ai);
    // Only a single provider job can use the parent ID. A multi-job parent was never submitted.
    const sharedJob = ai.imageOutputMode === 'multiple_assets'
      || (slots.length <= 1 && Number(ai.imageExpectedOutputCount ?? ai.count ?? 1) === 1);
    const receipt = independent ? undefined : slots.find(slot => slot.clientRequestId)?.clientRequestId
      || (sharedJob ? ai.imageClientRequestId : undefined);
    // A terminal response closes the entire shared job, not just the first draft.
    const closed = independent ? undefined : slots.find(slot => slot.imageRecoveryClosed)?.imageRecoveryClosed;
    const outputs = slots.map(output => {
      if (output.status === 'success' || output.workflowDownloadPending) return output;
      const imageRecoveryClosed = output.imageRecoveryClosed || closed;
      if (imageRecoveryClosed) return { ...output, status: 'error' as const, imageRecoveryClosed };
      if (output.status !== 'working' && !(output.status === 'error' && output.error === INTERRUPTED_GENERATION_ERROR)
        && output.status !== 'recovery') return output;
      if (output.path || output.url) return { ...output, status: 'success' as const, error: undefined };
      if (output.sourceUrl) return { ...output, url: output.sourceUrl, status: 'success' as const, error: undefined };
      const clientRequestId = output.clientRequestId || receipt;
      if (!clientRequestId) return output;
      return { ...output, clientRequestId, status: 'recovery' as const, error: `原任务结果待确认。请求 ID：${clientRequestId}` };
    });
    if (!closed && outputs.some(isPendingCanvasImageSlot)) {
      return { ...cleanItem, ai: { ...ai, outputs, ...canvasImageSlotSummary(outputs),
        ...(receipt ? { imageClientRequestId: receipt } : {}) } };
    }
    if (!outputs.length && receipt) {
      return { ...cleanItem, ai: { ...ai, status: 'recovery', error: `原任务结果待确认。请求 ID：${receipt}` } };
    }
    // A crash can occur between saving the last image and publishing the node summary.
    if (outputs.length) {
      cleanItem = { ...cleanItem, ai: { ...ai, outputs } };
      if (outputs.every(output => output.status === 'success' && !output.imageRecoveryClosed)) {
        cleanItem = recoverCanvasAiNodeWithUsableResults(cleanItem);
      }
    }
  }
  if (cleanItem.ai?.status !== 'working') return cleanItem;
  const failedAt = cleanItem.ai.generatedAt || Date.now();
  const interruptedError = canResumeWorkflowDownload(cleanItem.ai)
    ? '工作流已暂停，请继续工作流以恢复原任务' : INTERRUPTED_GENERATION_ERROR;
  return {
    ...cleanItem,
    ai: {
      ...cleanItem.ai,
      status: 'error',
      error: cleanItem.ai.error || interruptedError,
      generatedAt: failedAt,
      outputs: (cleanItem.ai.outputs || []).map(output => output.status === 'success'
        ? output
        : {
          ...output,
          status: 'error' as const,
          error: output.error || interruptedError,
          generatedAt: output.generatedAt || failedAt,
        }),
    },
  };
};

export const sanitizeCanvasPersistedState = (
  value: unknown,
  options: { activeRunNodeIds?: ReadonlySet<string> } = {},
): CanvasPersistedState => {
  const record = value && typeof value === 'object' ? value as Partial<CanvasPersistedState> : {};
  const rawSize = record.size && typeof record.size === 'object' ? record.size : {};
  const rawScroll = record.scroll && typeof record.scroll === 'object' ? record.scroll : {};
  const size = {
    width: clamp(Number((rawSize as { width?: unknown }).width) || CANVAS_BASE_WIDTH, CANVAS_BASE_WIDTH, 20000),
    height: clamp(Number((rawSize as { height?: unknown }).height) || CANVAS_BASE_HEIGHT, CANVAS_BASE_HEIGHT, 20000),
  };
  const scroll = {
    left: Math.max(0, Number((rawScroll as { left?: unknown }).left) || 0),
    top: Math.max(0, Number((rawScroll as { top?: unknown }).top) || 0),
  };
  return {
    items: Array.isArray(record.items)
      ? record.items.map(item => normalizeInterruptedCanvasAiRun(item, options.activeRunNodeIds))
      : [],
    size,
    scale: clamp(Number(record.scale) || 1, CANVAS_MIN_SCALE, CANVAS_MAX_SCALE),
    scroll,
    updatedAt: Number(record.updatedAt) || 0,
  };
};

export const cloneDrawerValue = <T,>(value: T): T => {
  try {
    if (typeof structuredClone === 'function') return structuredClone(value);
  } catch (_) {}
  return JSON.parse(JSON.stringify(value));
};
