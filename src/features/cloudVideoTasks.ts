import type { CanvasAiGeneratedOutput, CanvasImageItem } from './canvasModel';

export type WalletVideoTask = {
  taskId: string;
  outputIndex: number;
  status: 'processing' | 'succeeded' | 'failed';
  resultUrl?: string | null;
  pollAfterMs?: number | null;
  isRecovering?: boolean;
  error?: string;
};

export type WalletVideoRequest = {
  requestId: string;
  clientRequestId: string;
  status: 'processing' | 'succeeded' | 'failed';
  tasks: WalletVideoTask[];
  results?: unknown[];
  error?: string;
};

export class WalletVideoRecoveryPendingError extends Error {
  readonly code = 'VIDEO_TASK_RECOVERY_PENDING';
  constructor() {
    super('视频任务仍在后台处理或等待核验，联网后会继续查找原任务。');
  }
}

export const hasPendingWalletVideoOutputs = (ai?: CanvasImageItem['ai']) =>
  ai?.type === 'video-generator' && ai.credentialSource === 'wallet'
  && !!ai.outputs?.some(output => (output.clientRequestId || output.taskId)
    && (output.status === 'working' || output.status === 'recovery'));

export const walletVideoRecoveryReceipt = (outputs: CanvasAiGeneratedOutput[]) => ({
  requests: outputs.flatMap((output, outputIndex) => output.clientRequestId ? [{
    clientRequestId: output.clientRequestId,
    outputIndex,
    ...(output.taskId ? { taskId: output.taskId } : {}),
  }] : []),
});

export const isVideoLookupMissing = (error: unknown) => /\bvideo_request_not_found\b/.test(String(error));

export const isVideoLookupUnsupported = (error: unknown) => !isVideoLookupMissing(error)
  && /(?:\bnot_found\b|Route\s+GET:.+\s+not found|HTTP\s+404\b|command\s+get_cloud_video_by_request\s+not found)/i.test(String(error));

export const isUncertainVideoSubmit = (error: unknown) => (
  !/\bvideo_admission_expired\b/.test(String(error))
  && /cloud_unavailable|cloud_invalid_response|cloud_request_failed|rate_limit_exceeded|internal_server_error|duplicate_request|video_task_pending_confirmation|video_generation_failed|fetch failed|network|failed to fetch|timed?\s*out|超时|断开|HTTP\s*[:：]?\s*(?:408|425|429|5\d\d)\b/i.test(String(error))
);

export function getRecoveredVideoTask(request: WalletVideoRequest, taskId: string, outputIndex: number) {
  return (taskId ? request.tasks.find(task => task.taskId === taskId) : undefined)
    ?? request.tasks.find(task => task.outputIndex === outputIndex);
}

export async function waitForWalletVideoRequest(options: {
  lookup: () => Promise<WalletVideoRequest>;
  wait: (ms: number) => Promise<unknown>;
  deadline: number;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let retryDelay = 2_500;
  while (now() < options.deadline) {
    let request: WalletVideoRequest | undefined;
    try { request = await options.lookup(); }
    catch (error) {
      if (!isVideoLookupMissing(error) && !isUncertainVideoSubmit(error)) {
        throw new WalletVideoRecoveryPendingError();
      }
      retryDelay = Math.min(30_000, retryDelay * 2);
    }
    if (request) {
      if (request.status !== 'processing') return request;
      const delays = request.tasks
        .filter(task => task.status === 'processing')
        .map(task => task.pollAfterMs)
        .filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms));
      retryDelay = delays.length ? Math.max(2_500, Math.min(30_000, ...delays)) : 8_000;
    }
    await options.wait(Math.max(0, Math.min(retryDelay, options.deadline - now())));
  }
  throw new WalletVideoRecoveryPendingError();
}
