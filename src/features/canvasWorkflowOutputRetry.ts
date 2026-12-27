import type { CanvasAiGeneratedOutput, CanvasAiItemData } from './canvasModel';
import { isPendingCanvasImageSlot } from './canvasImageOutputPlan';

export const WORKFLOW_DOWNLOAD_ERROR = '图片已生成，原图尚未保存到本地。请检查网络或磁盘空间后重试下载';

export const hasPendingWorkflowDownload = (ai?: Partial<CanvasAiItemData>) =>
  !!ai?.outputs?.some(output => output.workflowDownloadPending);

export const hasPendingWorkflowImage = (ai?: Partial<CanvasAiItemData>) =>
  !!ai?.outputs?.some(output => output.workflowDownloadPending ||
    (output.mediaType !== 'video' && isPendingCanvasImageSlot(output)));

export const canResumeWorkflowDownload = (ai?: CanvasAiItemData) => {
  if (hasPendingWorkflowDownload(ai)) return true;
  const runtime = ai?.workflowRuntime;
  if (!runtime) return false;
  if (!Array.isArray(runtime) && runtime.settledBeforePause) return true;
  const snapshots = Array.isArray(runtime) ? runtime : Object.values(runtime.nodeSnapshots || {});
  return snapshots.some(snapshot => hasPendingWorkflowImage(snapshot.ai));
};

export const mergeCanvasAiRetryOutputSlot = (
  currentOutputs: CanvasAiGeneratedOutput[],
  outputIndex: number,
  retryOutputs: CanvasAiGeneratedOutput[] | undefined,
  fallback: CanvasAiGeneratedOutput,
  status?: CanvasAiGeneratedOutput['status'],
  error?: string,
) => {
  const nextOutputs = [...currentOutputs];
  const previous = nextOutputs[outputIndex] || fallback;
  const retryOutput = retryOutputs?.[0];
  nextOutputs[outputIndex] = retryOutput
    ? {
      ...previous,
      ...retryOutput,
      id: previous.id || retryOutput.id,
      name: previous.name || retryOutput.name,
      nodeId: previous.nodeId || retryOutput.nodeId,
      nodeLabel: previous.nodeLabel || retryOutput.nodeLabel,
    }
    : {
      ...previous,
      status: status || previous.status,
      error,
    };
  return nextOutputs;
};

export const getCanvasAiRetryNodeStatus = (
  outputs: CanvasAiGeneratedOutput[],
  requestedStatus?: 'idle' | 'working' | 'success' | 'error' | 'recovery',
) => {
  if (requestedStatus === 'working') return 'working' as const;
  if (requestedStatus === 'recovery') return 'recovery' as const;
  if (requestedStatus === 'error') return 'error' as const;
  if (outputs.some(output => output.workflowDownloadPending)) return 'error' as const;
  if (requestedStatus === 'success') {
    return outputs.length > 0 && outputs.every(output => output.status === 'success')
      ? 'success' as const
      : 'error' as const;
  }
  return requestedStatus;
};
