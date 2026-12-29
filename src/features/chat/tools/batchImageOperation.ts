import type { ChatAttachment, ChatGeneratedMedia } from '../model/chatTypes';
import { imageOutputFailures, pendingImageReceipt, pendingImageRequests, type PendingImageRequest } from './chatImageOutputOperation';

export const BATCH_IMAGE_CONCURRENCY = 10;
export const BATCH_IMAGE_MAX_CONCURRENCY = 10;

export type BatchImageOperationArgs = {
  instruction: string;
  analysisSummary?: string;
  perImageInstructions?: Array<{ imageIndex: number; instruction: string }> | null;
  mode: 'one_per_image';
  attachmentIds?: string[] | null;
  outputCountPerImage?: number | null;
  model?: string | null;
  aspectRatio?: string | null;
  resolution?: string | null;
};

export type BatchImageOperationItemResult = {
  attachmentId: string;
  status: 'completed' | 'error' | 'cancelled' | 'pending' | 'partial';
  pendingRequests?: PendingImageRequest[];
  failures?: Array<{ index: number; error: string }>;
  media?: ChatGeneratedMedia[];
  error?: string;
};

export type BatchImageOperationPhase = 'preparing' | 'generating' | 'completed' | 'cancelled';

export type BatchImageOperationResult = ReturnType<typeof pendingImageReceipt> & {
  ok: boolean;
  operation: 'batch_image_operation';
  phase: BatchImageOperationPhase;
  instruction: string;
  total: number;
  started: number;
  active: number;
  completed: number;
  succeeded: number;
  failed: number;
  outputCounts?: { requested: number; succeeded: number; failed: number; pending: number };
  cancelled: boolean;
  results: BatchImageOperationItemResult[];
};

const cleanMedia = (
  value: unknown,
  fallbackPrompt: string,
  fallbackIdPrefix: string,
): ChatGeneratedMedia[] => {
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  const media = Array.isArray(record.media) ? record.media : Array.isArray(record.outputs) ? record.outputs : [];
  return media.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object') return [];
    const item = entry as Record<string, unknown>;
    const path = String(item.path || '').trim() || undefined;
    const url = String(item.url || item.sourceUrl || '').trim() || undefined;
    if (!path && !url) return [];
    return [{
      id: String(item.id || `${fallbackIdPrefix}-output-${index}`),
      type: String(item.type || item.mediaType || 'image') === 'video' ? 'video' : 'image',
      path,
      url,
      thumbnail: String(item.thumbnail || '').trim() || undefined,
      assetId: String(item.assetId || item.drawerItemId || '').trim() || undefined,
      prompt: String(item.prompt || record.prompt || fallbackPrompt).trim() || undefined,
      name: String(item.name || '').trim() || undefined,
    } satisfies ChatGeneratedMedia];
  });
};

const normalizePerImageInstructions = (value: unknown) => {
  if (!Array.isArray(value)) return new Map<number, string>();
  return new Map(value.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    const imageIndex = Math.round(Number(record.imageIndex));
    const instruction = String(record.instruction || '').trim();
    return imageIndex >= 1 && instruction ? [[imageIndex, instruction] as const] : [];
  }));
};

export const selectBatchImageAttachments = (
  attachments: ChatAttachment[],
  attachmentIds?: unknown,
) => {
  const images = attachments.filter(attachment => attachment.type === 'image' && attachment.path.trim());
  if (attachmentIds == null) return images;
  // Resolve the entire ordered plan before creating slots or issuing any paid
  // jobs. Dropping an ID would shift per-image instructions to different inputs.
  if (!Array.isArray(attachmentIds) || !attachmentIds.length) {
    throw new Error('attachmentIds 需为非空图片 ID 列表。请核对本轮图片，尚未提交批量任务。');
  }
  const byId = new Map<string, ChatAttachment | undefined>();
  for (const image of images) byId.set(image.id, byId.has(image.id) ? undefined : image);
  const seen = new Set<string>();
  return attachmentIds.map((value, index) => {
    const id = typeof value === 'string' ? value.trim() : '';
    const image = byId.get(id);
    if (!id || !image || seen.has(id)) {
      throw new Error(`attachmentIds 第 ${index + 1} 项不存在或重复。请按原顺序核对本轮图片 ID 和逐图指令，尚未提交批量任务。`);
    }
    seen.add(id);
    return image;
  });
};

const buildResult = (
  instruction: string,
  total: number,
  outputCount: number,
  values: Array<BatchImageOperationItemResult | undefined>,
  phase: BatchImageOperationPhase,
  started: number,
  active: number,
  cancelled: boolean,
): BatchImageOperationResult => {
  const results = values.filter((value): value is BatchImageOperationItemResult => Boolean(value));
  const succeeded = results.filter(result => result.status === 'completed').length;
  const failed = results.filter(result => result.status === 'error').length;
  const pending = results.flatMap(row => (row.pendingRequests ?? []).map(request => ({ ...request, attachmentId: row.attachmentId })));
  const delivered = results.reduce((count, row) => count + (row.media?.length ?? 0), 0);
  const failedOutputs = results.reduce((count, row) => count + (row.failures?.length ?? (row.status === 'error' ? outputCount : 0)), 0);
  return {
    ok: delivered > 0 && !cancelled,
    operation: 'batch_image_operation',
    phase,
    instruction,
    total,
    started,
    active,
    completed: results.filter(result => result.status !== 'cancelled' && !result.pendingRequests?.length).length,
    succeeded,
    failed,
    ...pendingImageReceipt(pending, delivered > 0),
    // The existing totals count input attachments. Keep independent output jobs in their own units.
    ...(outputCount > 1 && { outputCounts: { requested: total * outputCount, succeeded: delivered,
      failed: failedOutputs, pending: pending.length } }),
    ...(results.some(row => row.status === 'partial') && { partial: true }),
    cancelled,
    results,
  };
};

export const executeBatchImageOperation = async (input: {
  args: Record<string, unknown>;
  attachments: ChatAttachment[];
  generate: (args: Record<string, unknown>, attachment: ChatAttachment) => Promise<unknown>;
  signal?: AbortSignal;
  concurrency?: number;
  onProgress?: (progress: BatchImageOperationResult) => void | Promise<void>;
}) => {
  const instruction = String(input.args.instruction || '').trim();
  if (!instruction) throw new Error('批量图片任务 instruction 不能为空');
  const mode = String(input.args.mode || 'one_per_image');
  if (mode !== 'one_per_image') throw new Error('batch_image_operation 仅支持 one_per_image 模式');
  const attachments = selectBatchImageAttachments(input.attachments, input.args.attachmentIds);
  if (attachments.length === 0) throw new Error('当前消息中没有可批量处理的图片附件');

  const outputCount = Math.min(4, Math.max(1, Math.round(Number(input.args.outputCountPerImage) || 1)));
  const perImageInstructions = normalizePerImageInstructions(input.args.perImageInstructions);
  const concurrency = Math.min(
    attachments.length,
    Math.max(1, Math.min(
      BATCH_IMAGE_MAX_CONCURRENCY,
      Math.round(input.concurrency || BATCH_IMAGE_CONCURRENCY),
    )),
  );
  const results: Array<BatchImageOperationItemResult | undefined> = new Array(attachments.length);
  let cursor = 0;
  let started = 0;
  let active = 0;

  await input.onProgress?.(buildResult(
    instruction,
    attachments.length,
    outputCount,
    results,
    'preparing',
    started,
    active,
    false,
  ));
  const worker = async () => {
    while (!input.signal?.aborted) {
      const index = cursor;
      cursor += 1;
      if (index >= attachments.length) return;
      const attachment = attachments[index];
      started += 1;
      active += 1;
      await input.onProgress?.(buildResult(
        instruction,
        attachments.length,
        outputCount,
        results,
        'generating',
        started,
        active,
        false,
      ));
      try {
        // Progress persistence can yield while the user cancels; do not submit after it.
        input.signal?.throwIfAborted();
        const perImageInstruction = perImageInstructions.get(index + 1);
        const itemInstruction = perImageInstruction
          ? [
            instruction,
            `当前只处理图片 ${index + 1}。这张图片的专属要求：${perImageInstruction}`,
            '只执行当前图片的专属要求，不要套用其他编号图片的标题、文案、构图或局部处理。',
          ].join('\n\n')
          : instruction;
        const generated = await input.generate({
          prompt: itemInstruction,
          referenceImages: [attachment.path],
          count: outputCount,
          ...(input.args.outputFormat === 'gif' ? { outputFormat: 'gif' } : {}),
          ...(String(input.args.model || '').trim() ? { model: String(input.args.model).trim() } : {}),
          ...(String(input.args.aspectRatio || '').trim() ? { aspectRatio: String(input.args.aspectRatio).trim() } : {}),
          ...(String(input.args.resolution || '').trim() ? { resolution: String(input.args.resolution).trim() } : {}),
        }, attachment);
        const media = cleanMedia(generated, itemInstruction, attachment.id);
        const pending = pendingImageRequests(generated);
        const failures = imageOutputFailures(generated);
        if (!media.length && !pending.length && !failures.length) throw new Error('图片生成没有返回可用结果');
        results[index] = {
          attachmentId: attachment.id,
          status: media.length ? (pending.length || failures.length ? 'partial' : 'completed') : pending.length ? 'pending' : 'error',
          ...(media.length && { media }),
          ...(pending.length && { pendingRequests: pending }),
          ...(failures.length && { failures, error: failures[0].error }),
        };
      } catch (error) {
        results[index] = input.signal?.aborted
          ? { attachmentId: attachment.id, status: 'cancelled' }
          : { attachmentId: attachment.id, status: 'error', error: String(error instanceof Error ? error.message : error) };
      }
      active = Math.max(0, active - 1);
      const cancelled = Boolean(input.signal?.aborted);
      const finished = results.filter(Boolean).length >= attachments.length;
      await input.onProgress?.(buildResult(
        instruction,
        attachments.length,
        outputCount,
        results,
        cancelled ? 'cancelled' : finished ? 'completed' : 'generating',
        started,
        active,
        cancelled,
      ));
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const cancelled = Boolean(input.signal?.aborted);
  if (cancelled) {
    for (let index = 0; index < attachments.length; index += 1) {
      if (!results[index]) results[index] = { attachmentId: attachments[index].id, status: 'cancelled' };
    }
  }
  const result = buildResult(
    instruction,
    attachments.length,
    outputCount,
    results,
    cancelled ? 'cancelled' : 'completed',
    started,
    0,
    cancelled,
  );
  await input.onProgress?.(result);
  return result;
};
