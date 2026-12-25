import type { ChatGeneratedMedia } from '../model/chatTypes';

/** Only the generator's recovery state can mark a paid job as unresolved. */
export class ChatImagePendingError extends Error {
  constructor(readonly clientRequestId: string, detail?: string) {
    super(detail || `原任务结果待确认。请求 ID：${clientRequestId}`);
  }
}

export type PendingImageRequest = { index: number; clientRequestId: string; attachmentId?: string };

export const pendingImageRequests = (value: unknown): PendingImageRequest[] => {
  if (!value || typeof value !== 'object' || !('pendingRequests' in value) || !Array.isArray(value.pendingRequests)) return [];
  return value.pendingRequests.flatMap(row => {
    if (!Number.isInteger(row?.index) || row.index < 0 || typeof row.clientRequestId !== 'string' || !row.clientRequestId.trim()) return [];
    return [{ index: row.index, clientRequestId: row.clientRequestId,
      ...(typeof row.attachmentId === 'string' && { attachmentId: row.attachmentId }) }];
  });
};

export const imageOutputFailures = (value: unknown): Array<{ index: number; error: string }> => {
  if (!value || typeof value !== 'object' || !('failures' in value) || !Array.isArray(value.failures)) return [];
  return value.failures.flatMap(row => Number.isInteger(row?.index) && typeof row.error === 'string'
    ? [{ index: row.index, error: row.error.slice(0, 500) }] : []);
};

export const pendingImageNote = '待确认的请求仍可能返回图片，不计入失败。请优先核对原请求，重复提交可能再次扣费。';

export function pendingImageSummary(record: Record<string, unknown>) {
  const pending = pendingImageRequests(record).length;
  if (!pending) return '';
  // A batch can have several outputs per attachment. Use image counts throughout.
  const counts = (record.outputCounts ?? record) as Record<string, unknown>;
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
  const succeeded = count(counts.succeeded), failed = count(counts.failed);
  return [succeeded && `已生成 ${succeeded} 张`, `${pending} 张待确认`, failed && `${failed} 张失败`].filter(Boolean).join(' · ');
}

export const pendingImageReceipt = (requests: PendingImageRequest[], hasMedia: boolean) => {
  if (!requests.length) return {};
  return {
    confirmationRequired: true, partial: true, pendingCount: requests.length, pendingRequests: requests,
    pendingNote: pendingImageNote,
    ...(!hasMedia && { error: `原任务结果待确认。请求 ID：${requests.map(row => row.clientRequestId).join('、')}` }),
  };
};

export const CHAT_IMAGE_MAX_OUTPUTS = 10;
export const normalizeChatImageOutputCount = (value: unknown) => {
  const count = Math.round(Number(value) || 1);
  if (!Number.isFinite(count) || count > CHAT_IMAGE_MAX_OUTPUTS) throw new Error('Chat 每次最多生成 10 张图片。');
  return Math.max(1, count);
};

/** Creates a bounded FIFO semaphore; scripts/tests can use an isolated instance. */
export const createChatImageSlots = () => {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= CHAT_IMAGE_MAX_OUTPUTS) await new Promise<void>(resolve => queue.push(resolve));
    else active += 1;
    try { return await work(); }
    finally { const next = queue.shift(); if (next) next(); else active -= 1; }
  };
};

/** Independent n=1 jobs respect model per-request output limits and never silently truncate 6 to 3/4. */
export const executeChatImageOutputs = async (input: {
  args: Record<string, unknown>;
  generate: (args: Record<string, unknown>) => Promise<unknown>;
  signal?: AbortSignal;
}) => {
  const count = normalizeChatImageOutputCount(input.args.count);
  if (count === 1) {
    if (input.signal?.aborted) throw new Error('图片生成已取消。');
    try { return await input.generate({ ...input.args, count: 1 }); }
    catch (error) {
      if (!(error instanceof ChatImagePendingError)) throw error;
      return { ok: false, requestedCount: 1, succeeded: 0, failed: 0, media: [],
        ...pendingImageReceipt([{ index: 0, clientRequestId: error.clientRequestId }], false) };
    }
  }
  const results = await Promise.all(Array.from({ length: count }, async (_, index) => {
    try {
      if (input.signal?.aborted) return { index, cancelled: true, media: [] as ChatGeneratedMedia[] };
      const value = await input.generate({ ...input.args, count: 1 });
      const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      const media = (Array.isArray(record.media) ? record.media : []).filter(item => item && (item.path || item.url)).slice(0, 1) as ChatGeneratedMedia[];
      if (!media.length) throw new Error('独立图片任务没有返回有效结果。');
      return { index, media };
    } catch (error) {
      if (error instanceof ChatImagePendingError) return { index, media: [], pending: { index, clientRequestId: error.clientRequestId } };
      return { index, media: [] as ChatGeneratedMedia[], error: String(error instanceof Error ? error.message : error) };
    }
  }));
  const media = results.flatMap(result => result.media);
  const failures = results.filter(result => result.error || result.cancelled);
  const pending = results.flatMap(result => result.pending ? [result.pending] : []);
  return { ok: media.length === count, prompt: String(input.args.prompt || ''), requestedCount: count,
    succeeded: media.length, failed: failures.filter(result => result.error).length,
    ...pendingImageReceipt(pending, media.length > 0),
    cancelled: failures.some(result => result.cancelled), partial: media.length !== count, media,
    failures: failures.map(({ index, error, cancelled }) => ({ index, error, cancelled })),
  };
};

/** Shared across executor re-creations/renders and conversations in this desktop runtime. */
export const withChatImageSlot = createChatImageSlots();
