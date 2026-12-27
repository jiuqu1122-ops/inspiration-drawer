import type { ResolvedImageModelCapabilities } from './aiModelCapabilities';
import type { CanvasAiGeneratedOutput, CanvasAiItemData } from './canvasModel';

/** A provider job count is independent of the number of assets returned by it. */
export function canvasImageOutputPlan(ai: Pick<CanvasAiItemData, 'count'>, capabilities: Pick<ResolvedImageModelCapabilities, 'maxOutputs' | 'maxOutputImages' | 'outputMode'>) {
  const requestCount = Math.max(1, Math.min(capabilities.maxOutputs, Math.round(Number(ai.count) || 1)));
  const outputCount = capabilities.outputMode === 'multiple_assets' ? capabilities.maxOutputImages : requestCount;
  return { requestCount, outputCount };
}

export const isMissingImageRequest = (message: string) =>
  /^(?:Error:\s*)?(?:HTTP\s*404[:\s]*)?image_request_not_found\b/i.test(message.trim());

export const isFailedImageReceipt = (status?: string) =>
  /^(?:failed|failure|error|refunded|cancelled|canceled)$/i.test(status?.trim() || '');

/** An old server could label a permanently missing receipt as recoverable. */
export function imageRecoveryFailure(message: string) {
  if (/^cloud_account_changed\b/i.test(message.trim())) return '账号已更改，请确认登录账号后重试。';
  if (isMissingImageRequest(message)
    || /^(?:HTTP\s*502[:\s]*)?image_channel_failed\b/i.test(message.trim())
    || /IMAGE_TASK_RECOVERY_REQUIRED.*(?:原任务回执(?:或原始价格)?不完整|原始价格不完整)/i.test(message)) {
    return '生成失败';
  }
}

/** Preserve actionable input errors, keep provider diagnostics out of both canvas and Chat. */
export function imageTaskFailureMessage(message?: string, code?: string) {
  const detail = message?.trim() || '';
  const failure = imageRecoveryFailure(detail);
  if (failure) return failure;
  if (detail && (code
    ? /^(?:PROVIDER_CONTENT_REJECTED|PROVIDER_PROMPT_TOO_LONG|PROVIDER_INVALID_REQUEST|PROVIDER_IMAGE_URL_BLOCKED|IMAGE_SIZE_LIMIT|REQUEST_CANCELLED|invalid_request|insufficient_credits|mask_unsupported)$/i.test(code)
    : /审核|安全策略|拒绝参考图片|提示词过长|参数|积分不足|已取消|mask_unsupported|invalid_request|content_policy|moderation/i.test(detail))) {
    return detail;
  }
  return '生成失败';
}

export function isCanvasImageRecoveryRequired(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || '');
  const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
  return !imageRecoveryFailure(message)
    && /IMAGE_TASK_RECOVERY_REQUIRED|AMBIGUOUS_SUBMIT|IMAGE_RESULT_PERSISTENCE_FAILED/.test(`${code} ${message}`);
}

export function imageSlotRecoveryFailure(message: string) {
  // An account switch says nothing about the state of the original job.
  if (/^cloud_account_changed\b/i.test(message.trim())) return;
  if (/^invalid_request\b/i.test(message.trim())) return '原任务编号无效';
  return imageRecoveryFailure(message);
}

export function hasIndependentCanvasImageRequests(ai: CanvasAiItemData) {
  if (ai.type !== 'image-generator' || !ai.outputs || ai.outputs.length < 2) return false;
  const first = ai.outputs.find(output => output.clientRequestId)?.clientRequestId;
  if (!first) return false;
  return (!!ai.imageClientRequestId && first.startsWith(`${ai.imageClientRequestId}:slot:`))
    || ai.outputs.some(output => !!output.clientRequestId && output.clientRequestId !== first);
}

export const isPendingCanvasImageSlot = (output: CanvasAiGeneratedOutput): output is CanvasAiGeneratedOutput & { clientRequestId: string } =>
  !!output.clientRequestId && !output.imageRecoveryClosed && !output.path && !output.url && !output.sourceUrl
  && (output.status === 'recovery' || (output.status === 'error' && isCanvasImageRecoveryRequired(output.error)));

export function canvasImageNeedsRecovery(ai?: CanvasAiItemData) {
  if (ai?.type !== 'image-generator' || ai.status === 'working') return false;
  if (hasIndependentCanvasImageRequests(ai)) return !!ai.outputs?.some(isPendingCanvasImageSlot);
  return ai.status === 'recovery' || (ai.status === 'error' && isCanvasImageRecoveryRequired(ai.error));
}

export function canvasImageSlotSummary(outputs: CanvasAiGeneratedOutput[]) {
  const completed = outputs.filter(output => output.status === 'success').length;
  const pending = outputs.filter(isPendingCanvasImageSlot).length;
  if (pending) return { status: 'recovery' as const, error: `已生成 ${completed}/${outputs.length} 张图片，${pending} 张结果待确认` };
  const downloading = outputs.find(output => output.workflowDownloadPending);
  if (downloading) return { status: downloading.cacheStatus === 'failed' ? 'error' as const : 'working' as const, error: downloading.error };
  if (completed === outputs.length) return { status: 'success' as const, error: undefined };
  return { status: 'error' as const, error: outputs.find(output => output.status === 'error')?.error || '生成失败' };
}

export function stopCanvasImageSlotRecovery(ai: CanvasAiItemData, slot: CanvasAiGeneratedOutput) {
  if (ai.status === 'working' || !ai.outputs || !hasIndependentCanvasImageRequests(ai)) return;
  const current = ai.outputs.find(output => output.id === slot.id && output.clientRequestId === slot.clientRequestId);
  if (!current || !isPendingCanvasImageSlot(current)) return;
  const outputs = ai.outputs.map(output => output === current
    ? { ...output, status: 'error' as const, imageRecoveryClosed: 'stopped' as const, error: '已停止跟踪原任务' }
    : output);
  return { outputs, ...canvasImageSlotSummary(outputs) };
}
