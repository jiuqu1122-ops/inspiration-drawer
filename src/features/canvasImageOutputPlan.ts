import type { ResolvedImageModelCapabilities } from './aiModelCapabilities';
import type { CanvasAiItemData } from './canvasModel';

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
  return !imageRecoveryFailure(message) && /IMAGE_TASK_RECOVERY_REQUIRED|AMBIGUOUS_SUBMIT|IMAGE_RESULT_PERSISTENCE_FAILED/.test(message);
}

export const canvasImageNeedsRecovery = (ai?: CanvasAiItemData) => ai?.type === 'image-generator'
  && (ai.status === 'recovery' || (ai.status === 'error' && isCanvasImageRecoveryRequired(ai.error)
    && new Set(ai.outputs?.map(output => output.clientRequestId).filter(Boolean)).size <= 1));
