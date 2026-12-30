import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_CANVAS_ID } from '../services/canvasApi';
import type { BufferItem } from '../types';
import { createCanvasAiOutputBufferItem, getCanvasAiOutputSize } from '../utils/canvasItemSelectors';
import { buildCanvasAiOutputRemoteResultPatch } from './canvasAiOutputs';
import { getCloudWalletImageLookupImages, type CloudImageGenerationLookup } from './canvasAiImage';
import { claimCanvasImageLookup } from './canvasAiTimedOutRecovery';
import type { CanvasAiGeneratedOutput, CanvasAiItemData, CanvasImageItem } from './canvasModel';
import { canvasImageSlotSummary, hasIndependentCanvasImageRequests, imageRecoveryFailure, imageSlotRecoveryFailure, imageTaskFailureMessage, isFailedImageReceipt, isPendingCanvasImageSlot } from './canvasImageOutputPlan';
import { getChatAccountScope } from './chat/storage/chatAccountScope';
import { hasPendingWorkflowDownload, WORKFLOW_DOWNLOAD_ERROR } from './canvasWorkflowOutputRetry';
export { canvasImageNeedsRecovery } from './canvasImageOutputPlan';
type RecoveryResponse = CloudImageGenerationLookup & { error?: { message?: string } | null };

type RecoveryOptions = {
  signal?: AbortSignal;
  canvasId?: string;
  getLatestTarget?: () => CanvasImageItem | undefined;
  updateAi: (patch: Partial<CanvasAiItemData>) => void;
  showToast: (message: string) => void;
  refreshCloudAccount: (silent?: boolean) => Promise<unknown>;
  addGeneratedImagesToDrawer: (items: BufferItem[], options?: { canvasId?: string; canvasOutputClientRequestId?: string }) => void;
  cacheCanvasGeneratedImageSource: (source: string, name: string, options?: { throwOnFailure?: boolean }) => Promise<Partial<CanvasAiGeneratedOutput>>;
  requireLocalImageOutputs?: boolean;
};

async function downloadWorkflowImage(options: RecoveryOptions, source: string, name: string): Promise<Partial<CanvasAiGeneratedOutput>> {
  try {
    const cached = await options.cacheCanvasGeneratedImageSource(source, name, { throwOnFailure: true });
    if (cached.path) return { ...cached, cacheStatus: 'ready', workflowDownloadPending: undefined, error: undefined };
  } catch {
    // Keep the server receipt and durable source so the workflow can resume locally.
  }
  return { cacheStatus: 'failed', workflowDownloadPending: true, error: WORKFLOW_DOWNLOAD_ERROR };
}

// The cloud result has already arrived. No provider lookup or submission is needed.
// Merge each completed download into the latest slots, since sibling receipts can
// be updated independently while the cache is writing a large image.
async function resumeWorkflowDownloads(target: CanvasImageItem, options: RecoveryOptions) {
  let outputs = target.ai?.outputs || [];
  const restored: CanvasAiGeneratedOutput[] = [];
  const owner = getChatAccountScope();
  options.updateAi({ status: 'working', outputs, error: undefined });
  for (const [index, slot] of outputs.entries()) {
    if (!slot.workflowDownloadPending) continue;
    const source = slot.sourceUrl || slot.url || '';
    const name = slot.name || slot.clientRequestId || slot.id;
    const patch = await downloadWorkflowImage(options, source, name);
    const latest = options.getLatestTarget ? options.getLatestTarget() : target;
    const current = options.getLatestTarget ? latest?.ai?.outputs : outputs;
    const live = current?.[index];
    if (options.signal?.aborted || getChatAccountScope() !== owner || latest?.id !== target.id
      || !current || !live?.workflowDownloadPending || live.id !== slot.id
      || live.clientRequestId !== slot.clientRequestId || (live.sourceUrl || live.url) !== source) return restored;
    const updated: CanvasAiGeneratedOutput = { ...live, ...patch, sourceUrl: source, status: 'success' };
    outputs = current.map((item, position) => position === index ? updated : item);
    options.updateAi({ outputs });
    if (!updated.path) continue;
    restored.push(updated);
    const item = createCanvasAiOutputBufferItem(target, updated, index);
    if (item) options.addGeneratedImagesToDrawer([item], {
      canvasId: options.canvasId || DEFAULT_CANVAS_ID, canvasOutputClientRequestId: updated.clientRequestId,
    });
  }
  options.updateAi({ outputs, ...canvasImageSlotSummary(outputs) });
  return restored;
}

/** A slot receipt returns its own image zero. Never query the unsubmitted parent ID. */
async function recoverIndependentImages(target: CanvasImageItem, options: RecoveryOptions) {
  const parentId = target.ai!.imageClientRequestId;
  const expectedAccountKey = getChatAccountScope();
  let outputs = target.ai!.outputs!;
  const liveOutputs = () => {
    if (!options.getLatestTarget) return outputs;
    const latest = options.getLatestTarget();
    if (latest?.id !== target.id || latest.ai?.type !== 'image-generator'
      || latest.ai.imageClientRequestId !== parentId) return;
    return latest.ai.outputs;
  };
  let attempted = 0;
  let failures = 0;
  const results = await Promise.all(outputs.map(async (slot, index) => {
    if (!isPendingCanvasImageSlot(slot)) return;
    const clientRequestId = slot.clientRequestId;
    const release = claimCanvasImageLookup(clientRequestId);
    if (!release) return;
    attempted++;
    const publish = (patch: Partial<CanvasAiGeneratedOutput>, downloadedSource?: string) => {
      const current = liveOutputs();
      const active = current?.[index];
      if (!current || !active || active.id !== slot.id || active.clientRequestId !== clientRequestId
        || (downloadedSource ? !active.workflowDownloadPending || active.sourceUrl !== downloadedSource
          : !isPendingCanvasImageSlot(active))) return;
      const updated = { ...active, ...patch };
      outputs = current.map((output, position) => position === index ? updated : output);
      options.updateAi({ outputs, ...canvasImageSlotSummary(outputs), generatedAt: Date.now() });
      return updated;
    };
    try {
      let result: RecoveryResponse;
      try {
        result = await invoke<RecoveryResponse>('recover_cloud_image_generation', {
          clientRequestId, ...(expectedAccountKey && { expectedAccountKey }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failure = imageSlotRecoveryFailure(message);
        if (failure && publish({ status: 'error', error: failure, imageRecoveryClosed: 'failed' })) failures++;
        return;
      }
      const source = getCloudWalletImageLookupImages(result)[0];
      if (!source) {
        if (isFailedImageReceipt(result.status) && publish({ status: 'error', imageRecoveryClosed: 'failed',
          error: imageTaskFailureMessage(result.error?.message, result.error?.code) })) failures++;
        return;
      }
      let updated = publish({
        ...buildCanvasAiOutputRemoteResultPatch(source), assetType: 'image', mediaType: 'image',
        taskId: clientRequestId, status: 'success', error: undefined, generatedAt: Date.now(),
        ...(options.requireLocalImageOutputs && { workflowDownloadPending: true }),
      });
      if (!updated) return;
      if (options.requireLocalImageOutputs) {
        const cached = await downloadWorkflowImage(options, source, clientRequestId);
        updated = publish(cached, source);
        if (!updated || updated.workflowDownloadPending) return;
      }
      const item = createCanvasAiOutputBufferItem(target, updated, index);
      if (item) options.addGeneratedImagesToDrawer([item], {
        canvasId: options.canvasId || DEFAULT_CANVAS_ID, canvasOutputClientRequestId: clientRequestId,
      });
      return updated;
    } finally {
      release();
    }
  }));
  const recovered = results.filter((output): output is CanvasAiGeneratedOutput => !!output);
  const current = liveOutputs();
  if (!current) return [];
  const downloadFailed = current.some(output => output.workflowDownloadPending && output.cacheStatus === 'failed');
  if (!recovered.length && !failures && !downloadFailed && !current.some(isPendingCanvasImageSlot)) return [];
  if (recovered.length || failures) void options.refreshCloudAccount(true);
  options.showToast(downloadFailed ? WORKFLOW_DOWNLOAD_ERROR
    : recovered.length ? `已找回 ${recovered.length} 张图片`
    : failures ? '原任务生成失败' : attempted ? '原任务结果仍待确认' : '正在查询原任务');
  return recovered;
}

/** Recovery accepts only the persisted request ID; no generation parameters. */
export async function recoverCanvasImageOutputs(target: CanvasImageItem, options: RecoveryOptions) {
  const ai = target.ai!;
  if (hasPendingWorkflowDownload(ai)) return resumeWorkflowDownloads(target, options);
  if (hasIndependentCanvasImageRequests(ai)) return recoverIndependentImages(target, options);
  const clientRequestId = ai.imageClientRequestId || ai.outputs?.find(output => output.clientRequestId)?.clientRequestId;
  const currentOutputs = () => options.getLatestTarget?.()?.ai?.outputs ?? ai.outputs ?? [];
  const fail = (error: string) => {
    options.updateAi({
      status: 'error', error, generatedAt: Date.now(),
      outputs: currentOutputs().map(output => output.status === 'success' ? output : { ...output, status: 'error', error }),
    });
    options.showToast(error);
    void options.refreshCloudAccount(true);
    return [];
  };
  if (!clientRequestId) return fail('生成失败');
  const isCurrentRequest = () => {
    if (!options.getLatestTarget) return true;
    const current = options.getLatestTarget();
    const currentRequestId = current?.ai?.imageClientRequestId
      || current?.ai?.outputs?.find(output => output.clientRequestId)?.clientRequestId;
    return current?.id === target.id && current.ai?.type === 'image-generator'
      && currentRequestId === clientRequestId;
  };
  options.updateAi({ status: 'working', error: undefined, imageClientRequestId: clientRequestId });
  try {
    const expectedAccountKey = getChatAccountScope();
    const result = await invoke<RecoveryResponse>('recover_cloud_image_generation', {
      clientRequestId, ...(expectedAccountKey && { expectedAccountKey }),
    });
    if (!isCurrentRequest()) return [];
    const sources = [...new Set((result.images || []).filter(Boolean).map(source => source.trim()).filter(Boolean))];
    const failed = isFailedImageReceipt(result.status);
    if (failed && !sources.length) return fail(imageTaskFailureMessage(result.error?.message, result.error?.code));
    if ((!failed && result.status !== 'succeeded') || !sources.length) throw new Error('原任务结果仍待确认');
    const size = getCanvasAiOutputSize(ai.aspectRatio || '1:1');
    // A shared receipt can replay a subset or in a different order. Keep delivered
    // slots in place and match by source before assigning anything to empty drafts.
    const slots = currentOutputs();
    const remaining = new Set(sources);
    const kept = new Set<CanvasAiGeneratedOutput>();
    for (const [index, slot] of slots.entries()) {
      if (slot.status !== 'success' || (slot.clientRequestId && slot.clientRequestId !== clientRequestId)) continue;
      const source = slot.sourceUrl || slot.url;
      if (!slot.path && !source) continue;
      if (source) remaining.delete(source.trim());
      // A legacy local-only file has no URL to compare. Only a complete replay
      // of that same request has the original slot numbering. Never rewrite its path.
      else if (slot.clientRequestId === clientRequestId && sources.length === slots.length) remaining.delete(sources[index]);
      kept.add(slot);
    }
    const missing = [...remaining];
    const outputsToFill = Math.max(slots.length, kept.size + missing.length);
    let outputs: CanvasAiGeneratedOutput[] = [];
    for (let index = 0; index < outputsToFill; index++) {
      const slot = slots[index];
      if (kept.has(slot)) {
        outputs.push(slot);
        continue;
      }
      const source = missing.shift();
      if (!source) continue;
      outputs.push({
        ...slot, ...buildCanvasAiOutputRemoteResultPatch(source), thumbnail: undefined,
        ...(options.requireLocalImageOutputs && { workflowDownloadPending: true }),
        id: slot?.id || `${target.id}_recovered_${index}`,
        assetType: 'image', mediaType: 'image', clientRequestId,
        name: slot?.name || `图片 ${index + 1}`,
        status: 'success', error: undefined, generatedAt: Date.now(), width: size.width, height: size.height,
      });
    }
    if (options.requireLocalImageOutputs) {
      options.updateAi({ outputs, imageExpectedOutputCount: outputs.length });
      outputs = await Promise.all(outputs.map(async (output, index) => {
        const source = output.sourceUrl || output.url;
        if (output.path || !source) return output;
        return { ...output, ...await downloadWorkflowImage(options, source, `${clientRequestId}_${index + 1}`) };
      }));
    }
    if (!isCurrentRequest()) return [];
    const paused = outputs.some(output => output.workflowDownloadPending);
    options.updateAi({ status: paused ? 'error' : 'success', error: paused ? WORKFLOW_DOWNLOAD_ERROR : undefined,
      outputs, imageExpectedOutputCount: outputs.length, generatedAt: Date.now() });
    const items = outputs.flatMap((output, index) => {
      if (kept.has(output)) return [];
      const item = !output.workflowDownloadPending && createCanvasAiOutputBufferItem(target, output, index);
      return item ? [item] : [];
    });
    if (items.length) options.addGeneratedImagesToDrawer(items, { canvasId: options.canvasId || DEFAULT_CANVAS_ID, canvasOutputClientRequestId: clientRequestId });
    options.showToast(paused ? WORKFLOW_DOWNLOAD_ERROR : `原任务已恢复 ${outputs.length} 张图片`);
    void options.refreshCloudAccount(true);
    return outputs.filter(output => !output.workflowDownloadPending);
  } catch (error) {
    if (!isCurrentRequest()) return [];
    const message = error instanceof Error ? error.message : String(error);
    const failure = imageRecoveryFailure(message);
    if (failure) return fail(failure);
    options.updateAi({ status: 'recovery', error: `${message}。原请求 ID：${clientRequestId}`, outputs: currentOutputs() });
    options.showToast('原任务尚未恢复，已保留请求 ID；可稍后再次查询');
    return [];
  }
}
