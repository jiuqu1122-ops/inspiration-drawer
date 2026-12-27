import { getRecoveredVideoTask, isVideoLookupMissing, isVideoLookupUnsupported, type WalletVideoRequest } from '../../cloudVideoTasks';
import { createCanvasBackgroundQueue } from '../canvasBackgroundQueue';
import { canvasImageResultSource, canvasOutputCacheSlots, isRestoredPendingImage, mapCanvasOutputCache } from '../canvasOutputCache';
import { convertFileSrc,invoke } from '@tauri-apps/api/core';
import React from 'react';
import { DEFAULT_CANVAS_ID } from '../../../services/canvasApi';
import { createCanvasNavImageThumbnailInWebview,createCanvasNavVideoThumbnailInWebview } from '../../../services/mediaThumbnail';
import { BufferItem } from '../../../types';
import type { CanvasAiOutputThumbnailJob,CanvasNavPreview,CanvasNavThumbnailCacheEntry } from '../../../types/canvasMedia';
import type { CloudAccountSummary,LicenseStatus } from '../../../types/license';
import { CANVAS_AI_OUTPUT_SOURCE_RECOVERY_CONCURRENCY } from '../../../utils/canvasAiConfig';
import { createCanvasAiOutputBufferItem,getCanvasAiOutputDisplaySource } from '../../../utils/canvasItemSelectors';
import { getCanvasAiOutputForAction,getCanvasAiOutputPreviewSlots } from '../../../utils/canvasWorkflowRuntime';
import { getAutoRecoverableAiMediaResultSource } from '../../aiImageResultRecovery';
import { getCloudWalletImageGenerationByRequest,getCloudWalletImageLookupImages,getCloudWalletVideoByRequest,getCloudWalletVideoDeliveredResults,getCloudWalletVideoStatus,getHistoricalWalletVideoResult,getNewApiVideoTaskState,getWalletVideoTaskResult,isCloudWalletVideoRequestWatched,selectCloudWalletVideoTaskPayload } from '../../canvasAiImage';
import { buildCanvasAiOutputRemoteResultPatch } from '../../canvasAiOutputs';
import { canvasImageSlotSummary, hasIndependentCanvasImageRequests, imageRecoveryFailure, imageSlotRecoveryFailure, imageTaskFailureMessage, isFailedImageReceipt } from '../../canvasImageOutputPlan';
import { getCanvasAiMediaType } from '../../canvasAiRuntime';
import { claimCanvasImageLookup,getCanvasAiTimedOutRecoveryCandidates,isCanvasAiImageLookupPending,getCanvasAiLookupRetrySchedule,getCanvasAiLookupRetryDelay,isCanvasAiLookupTerminalError,isCanvasAiLookupGatewayLimitError } from '../../canvasAiTimedOutRecovery';
import { type CanvasAiGeneratedOutput,type CanvasImageItem,type CanvasItemBox } from '../../canvasModel';
import { shouldDeferLicenseGateForPostInstall,shouldInvokeLicenseGateDrawerOpen } from '../../startup';

type derivedUiEffectContext = { isCanvasMode: boolean; canvasAiTimedOutRecoveryInFlightRef: React.RefObject<Set<string>>; canvasItems: CanvasImageItem[]; canvasAiTimedOutRecoverySettledRef: React.RefObject<Set<string>>; canvasItemsRef: React.RefObject<CanvasImageItem[]>; updateCanvasItemsImmediate: (updater: (prev: CanvasImageItem[]) => CanvasImageItem[]) => CanvasImageItem[]; addGeneratedImagesToDrawer: (generatedItems: BufferItem[], options?: { canvasId?: string; onOutputCachePatch?: (outputId: string, matchSources: string[], patch: Partial<CanvasAiGeneratedOutput>) => void; canvasOutputClientRequestId?: string; }) => void; addGeneratedVideosToDrawer: (generatedItems: BufferItem[]) => void; activeCanvasIdRef: React.RefObject<string>; scheduleCanvasChangedNodesPatchSave: (ids: string[]) => void; scheduleCanvasStateSave: (options?: { syncNodes?: boolean; }) => void; enqueueCanvasAiOutputThumbnailJob: (job: CanvasAiOutputThumbnailJob) => void; refreshCloudAccount: (silent?: boolean) => Promise<CloudAccountSummary>; showToast: (message: string) => void; getCanvasAiErrorSummary: (error?: string | null) => string; setCanvasAiTimedOutRecoveryTick: React.Dispatch<React.SetStateAction<number>>; canvasAiOutputSourceRecoveryInFlightRef: React.RefObject<Set<string>>; itemsRef: React.RefObject<BufferItem[]>; canvasAiOutputSourceRecoveryRetryAtRef: React.RefObject<Map<string, number>>; canvasAiOutputSourceRecoveryAttemptedRef: React.RefObject<Set<string>>; cacheCanvasGeneratedImageSource: (source: string, name: string, options?: { throwOnFailure?: boolean; }) => Promise<{ url: string; path: string; sourceUrl: string; }>; setItems: React.Dispatch<React.SetStateAction<BufferItem[]>>; CANVAS_AI_OUTPUT_SOURCE_RECOVERY_RETRY_DELAY_MS: 8000; setCanvasAiOutputSourceRecoveryTick: React.Dispatch<React.SetStateAction<number>>; isCanvasInteractingRef: React.RefObject<boolean>; isCanvasZoomingRef: React.RefObject<boolean>; canvasPanRef: React.RefObject<{ pointerId: number; button: number; startClientX: number; startClientY: number; startScrollLeft: number; startScrollTop: number; } | null>; CANVAS_AI_OUTPUT_CACHE_STALE_MS: number; canvasRenderableItems: CanvasImageItem[]; ensureImageThumbnail: (item: BufferItem) => void; canvasAiOutputThumbnailRecoveryAttemptedRef: React.RefObject<Set<string>>; canvasNavItems: { item: CanvasImageItem; box: CanvasItemBox; }[]; canvasNavThumbnailCacheRef: React.RefObject<Map<string, CanvasNavThumbnailCacheEntry>>; isCanvasNavigatorVisible: boolean; getCanvasItemNavPreview: (canvasItem: CanvasImageItem) => CanvasNavPreview | null; getCanvasNavThumbnailSignature: (canvasItem: CanvasImageItem, preview?: CanvasNavPreview | null) => string; setCanvasNavThumbnailRevision: React.Dispatch<React.SetStateAction<number>>; setCanvasToolbarTop: React.Dispatch<React.SetStateAction<string>>; canvasToolbarRef: React.RefObject<HTMLDivElement | null>; canvasNavigatorPanelRef: React.RefObject<HTMLDivElement | null>; CANVAS_NAV_PANEL_TOP_MARGIN: 12; canvasHandleOcclusionInputsRef: React.RefObject<{ renderedItems: CanvasImageItem[]; connections: unknown; renderScale: number; selectedIds: string[]; } | null>; renderedItems: CanvasImageItem[]; connections: unknown; canvasConnections: { source: CanvasImageItem; target: CanvasImageItem; }[]; renderScale: number; canvasRenderScale: number; selectedIds: string[]; canvasSelectedIds: string[]; refreshCanvasConnectionHandleOcclusion: (options?: { renderedItems?: CanvasImageItem[]; affectedItemIds?: ReadonlySet<string>; }) => void; isLicenseGateActive: boolean; isPostInstallLaunchRef: React.RefObject<boolean>; licenseStatus: LicenseStatus | null; isPointerInsideDrawerRef: React.RefObject<boolean>; startupAutoCloseSuppressedRef: React.RefObject<boolean>; clearIdleAutoClose: () => void; closeTimerRef: React.RefObject<any>; startupAutoCloseTimerRef: React.RefObject<any>; isStartupOverlayActive: boolean; setIsOpen: React.Dispatch<React.SetStateAction<boolean>>; setDrawerState: React.Dispatch<React.SetStateAction<"closed" | "pre_open" | "open" | "closing">>; stateRef: React.RefObject<{ isOpen: boolean; isPinned: boolean; showTextInput: boolean; isSearchActive: boolean; isAntiTouchMode: boolean; }>; isOpen: boolean; drawerWidthRef: React.RefObject<number>; drawerHeightRef: React.RefObject<number>; };

export const runDerivedUiEffect01 = (ctx: Pick<derivedUiEffectContext, 'activeCanvasIdRef' | 'addGeneratedImagesToDrawer' | 'addGeneratedVideosToDrawer' | 'canvasAiTimedOutRecoveryInFlightRef' | 'canvasAiTimedOutRecoverySettledRef' | 'canvasItems' | 'canvasItemsRef' | 'enqueueCanvasAiOutputThumbnailJob' | 'getCanvasAiErrorSummary' | 'isCanvasMode' | 'refreshCloudAccount' | 'scheduleCanvasChangedNodesPatchSave' | 'scheduleCanvasStateSave' | 'setCanvasAiTimedOutRecoveryTick' | 'showToast' | 'updateCanvasItemsImmediate'>) => {
  const { activeCanvasIdRef, addGeneratedImagesToDrawer, addGeneratedVideosToDrawer, canvasAiTimedOutRecoveryInFlightRef, canvasAiTimedOutRecoverySettledRef, canvasItems, canvasItemsRef, enqueueCanvasAiOutputThumbnailJob, getCanvasAiErrorSummary, isCanvasMode, refreshCloudAccount, scheduleCanvasChangedNodesPatchSave, scheduleCanvasStateSave, setCanvasAiTimedOutRecoveryTick, showToast, updateCanvasItemsImmediate } = ctx;
    if (!isCanvasMode) return;
    const availableSlots = Math.max(
      0,
      2 - canvasAiTimedOutRecoveryInFlightRef.current.size,
    );
    if (availableSlots === 0) return;

    const candidates = getCanvasAiTimedOutRecoveryCandidates(canvasItems)
      .filter(({ canvasItem, output, outputIndex, clientRequestId, mediaType }) => {
        const recoveryKey = `${canvasItem.id}:${output.id || outputIndex}:${clientRequestId}`;
        return !(mediaType === 'video' && isCloudWalletVideoRequestWatched(clientRequestId))
          && !canvasAiTimedOutRecoverySettledRef.current.has(recoveryKey)
          && !canvasAiTimedOutRecoveryInFlightRef.current.has(recoveryKey)
          && getCanvasAiLookupRetrySchedule(canvasAiTimedOutRecoveryInFlightRef.current).canRetry(recoveryKey);
      });

    candidates.slice(0, availableSlots).forEach((candidate) => {
      const {
        canvasItem,
        output,
        outputIndex,
        clientRequestId,
      } = candidate;
      const recoveryKey = `${canvasItem.id}:${output.id || outputIndex}:${clientRequestId}`;
      const independent = hasIndependentCanvasImageRequests(canvasItem.ai!);
      const releaseLookup = independent ? claimCanvasImageLookup(clientRequestId) : undefined;
      const scheduleNextLookup = (delay: number) => {
        getCanvasAiLookupRetrySchedule(canvasAiTimedOutRecoveryInFlightRef.current).defer(recoveryKey, delay);
        // Let the next waiting receipt use this slot before the first pair is due again.
        if (candidates.length > availableSlots) setCanvasAiTimedOutRecoveryTick(value => value + 1);
        window.setTimeout(() => setCanvasAiTimedOutRecoveryTick(value => value + 1), delay);
      };
      if (independent && !releaseLookup) {
        scheduleNextLookup(8_000);
        return;
      }
      canvasAiTimedOutRecoveryInFlightRef.current.add(recoveryKey);
      let shouldPollAgain = false;
      let retryDelay = 8_000;

      const isVideo = candidate.mediaType === 'video';
      const lookupCanvasId = activeCanvasIdRef.current;
      const legacyTaskId = output.taskId?.trim();
      let requestedTaskId = legacyTaskId || '';
      // A multi-output canvas run sends one request per slot. Each such request
      // has its own server-side output zero.
      const requestOutputIndex = clientRequestId.endsWith(':slot:' + (outputIndex + 1)) ? 0 : outputIndex;
      const updateSlotState = (status: 'error' | 'recovery', error: string) => {
        if (activeCanvasIdRef.current !== lookupCanvasId) return;
        let changed = false;
        updateCanvasItemsImmediate(previous => previous.map(item => {
          const outputs = item.ai?.outputs;
          const slot = outputs?.[outputIndex];
          if (item.id !== canvasItem.id || !outputs || !slot || (slot.clientRequestId || slot.taskId) !== clientRequestId
            || slot.id !== output.id || slot.status === 'success' || slot.imageRecoveryClosed
            || (independent && item.ai?.imageClientRequestId !== canvasItem.ai?.imageClientRequestId)) return item;
          changed = true;
          const next = outputs.map((current, index) => index === outputIndex
            ? { ...current, status, error, ...(!isVideo && status === 'error' && { imageRecoveryClosed: 'failed' as const }) }
            : current);
          if (independent) return { ...item, ai: { ...item.ai!, outputs: next, ...canvasImageSlotSummary(next) } };
          return { ...item, ai: { ...item.ai!, outputs: next,
            status: isVideo && next.some(current => ['working', 'recovery'].includes(current.status || '')) ? 'recovery' : 'error',
            error,
          } };
        }));
        if (changed) scheduleCanvasChangedNodesPatchSave([canvasItem.id]);
      };
      const failSlot = (error: string) => {
        updateSlotState('error', error);
        canvasAiTimedOutRecoverySettledRef.current.add(recoveryKey);
        void refreshCloudAccount(true).catch(() => {});
      };
      const getLegacyVideo = (taskId: string) => getCloudWalletVideoStatus(taskId, output.clientRequestId)
        .then(legacy => ({ legacy }));
      const lookupPromise = isVideo
        ? !output.clientRequestId && legacyTaskId
          ? getLegacyVideo(legacyTaskId)
          : getCloudWalletVideoByRequest(clientRequestId)
            .then(request => ({ request }))
            .catch((error: unknown) => {
              if (legacyTaskId && (isVideoLookupUnsupported(error) || isVideoLookupMissing(error))) return getLegacyVideo(legacyTaskId);
              throw error;
            })
        : getCloudWalletImageGenerationByRequest(clientRequestId);
      void lookupPromise
        .then(async (lookup) => {
          let recoveredSources: string[] = [];
          if (isVideo) {
            const { request, legacy } = lookup as { request?: WalletVideoRequest; legacy?: unknown };
            if (request) {
              const task = getRecoveredVideoTask(request, requestedTaskId, requestOutputIndex);
              if (task) {
                requestedTaskId = task.taskId;
                const source = getWalletVideoTaskResult(task);
                if (source) recoveredSources = [source];
              } else if (request.status === 'succeeded') {
                const source = getHistoricalWalletVideoResult(request, requestOutputIndex);
                if (source) recoveredSources = [source];
              }
              if (!recoveredSources.length && (task?.status === 'failed' || request.status === 'failed')) {
                const error = task?.error || request.error || '视频生成失败';
                failSlot(error);
                return;
              }
              if (!recoveredSources.length) {
                shouldPollAgain = true;
                retryDelay = Math.max(2_500, Math.min(30_000, task?.pollAfterMs ?? 8_000));
                return;
              }
            } else {
              recoveredSources = getCloudWalletVideoDeliveredResults(legacy, requestedTaskId);
              if (!recoveredSources.length) {
                const status = getNewApiVideoTaskState(selectCloudWalletVideoTaskPayload(legacy, requestedTaskId));
                if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'rejected'].includes(status)) {
                  failSlot('视频生成失败');
                } else {
                  shouldPollAgain = true;
                }
                return;
              }
            }
          } else {
            const imageLookup = lookup as Awaited<ReturnType<typeof getCloudWalletImageGenerationByRequest>>;
            if (isCanvasAiImageLookupPending(imageLookup.status)) {
              if (independent && output.status !== 'recovery') {
                updateSlotState('recovery', `原任务结果待确认。请求 ID：${clientRequestId}`);
              }
              shouldPollAgain = true;
              return;
            }
            recoveredSources = getCloudWalletImageLookupImages({
              status: String(imageLookup.status || ''),
              images: imageLookup.images || [],
            });
            if (recoveredSources.length === 0) {
              if (isFailedImageReceipt(imageLookup.status)) {
                failSlot(imageTaskFailureMessage(imageLookup.error?.message, imageLookup.error?.code));
                return;
              }
              if (independent || imageLookup.confirmationRequired) shouldPollAgain = true;
              else canvasAiTimedOutRecoverySettledRef.current.add(recoveryKey);
              return;
            }
          }

          const sharedImageReceipt = !isVideo && canvasItem.ai?.imageOutputMode === 'multiple_assets';
          const source = recoveredSources[sharedImageReceipt ? outputIndex : 0]?.trim();
          if (!source) {
            canvasAiTimedOutRecoverySettledRef.current.add(recoveryKey);
            return;
          }
          if (activeCanvasIdRef.current !== lookupCanvasId) return;
          const latestCanvasItem = canvasItemsRef.current.find(item => item.id === canvasItem.id);
          const latestOutput = latestCanvasItem?.ai?.outputs?.[outputIndex];
          if (
            !latestCanvasItem
            || !latestOutput
            || (latestOutput.clientRequestId || latestOutput.taskId) !== clientRequestId
            || latestOutput.id !== output.id
            || latestOutput.imageRecoveryClosed
            || (independent && (latestCanvasItem.ai?.imageClientRequestId !== canvasItem.ai?.imageClientRequestId
              || !!(latestOutput.url || latestOutput.sourceUrl || latestOutput.path)))
          ) {
            canvasAiTimedOutRecoverySettledRef.current.add(recoveryKey);
            return;
          }

          const recoveredAt = Date.now();
          const remoteResult = buildCanvasAiOutputRemoteResultPatch(source);
          const recoveredOutput: CanvasAiGeneratedOutput = {
            ...latestOutput,
            taskId: isVideo ? requestedTaskId || undefined : clientRequestId,
            clientRequestId: isVideo ? output.clientRequestId : clientRequestId,
            mediaType: candidate.mediaType,
            ...remoteResult,
            status: 'success',
            error: undefined,
            generatedAt: recoveredAt,
          };
          const recoveredOutputs = latestCanvasItem.ai!.outputs!.map((currentOutput, index) => (
            index === outputIndex ? recoveredOutput : currentOutput
          ));
          const allRecovered = recoveredOutputs.every(currentOutput => currentOutput.status === 'success');
          const recoveredCanvasItem: CanvasImageItem = {
            ...latestCanvasItem,
            ai: {
              ...latestCanvasItem.ai!,
              outputs: recoveredOutputs,
              status: allRecovered ? 'success' : isVideo && recoveredOutputs.some(current =>
                ['working', 'recovery'].includes(current.status || '')) ? 'recovery' : 'error',
              error: allRecovered ? undefined : latestCanvasItem.ai?.error,
              ...(independent && canvasImageSlotSummary(recoveredOutputs)),
              generatedAt: recoveredAt,
            },
          };
          updateCanvasItemsImmediate(prev => prev.map(item => (
            item.id === recoveredCanvasItem.id ? recoveredCanvasItem : item
          )));
          const drawerItem = createCanvasAiOutputBufferItem(
            recoveredCanvasItem,
            recoveredOutput,
            outputIndex,
          );
          if (drawerItem) {
            if (isVideo) addGeneratedVideosToDrawer([drawerItem]);
            else addGeneratedImagesToDrawer([drawerItem], {
              canvasId: activeCanvasIdRef.current || DEFAULT_CANVAS_ID,
              canvasOutputClientRequestId: clientRequestId,
            });
          }
          scheduleCanvasChangedNodesPatchSave([recoveredCanvasItem.id]);
          scheduleCanvasStateSave({ syncNodes: false });
          enqueueCanvasAiOutputThumbnailJob({
            key: `timed-out-recovered:${recoveredCanvasItem.id}:${recoveredOutput.id}:${source}:${clientRequestId}`,
            canvasItemId: recoveredCanvasItem.id,
            outputIndex,
            outputId: recoveredOutput.id,
            clientRequestId,
            source,
          });
          canvasAiTimedOutRecoverySettledRef.current.add(recoveryKey);
          void refreshCloudAccount(true).catch(() => {});
          showToast(isVideo ? '已自动找回一条此前超时的视频' : '已自动找回一张此前超时的生成图片');
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error || '');
          if (isVideo && isVideoLookupMissing(error)) {
            const submittedAt = Number(output.generatedAt || canvasItem.ai?.generatedAt);
            if (submittedAt > 0 && Date.now() - submittedAt >= 120_000) {
              failSlot('当前钱包未找到这笔视频请求。请确认登录账户后再试。');
            } else {
              shouldPollAgain = true;
            }
            return;
          }
          if (isVideo && (isVideoLookupUnsupported(error) || /video_task_not_found/i.test(message))) {
            shouldPollAgain = true;
            retryDelay = 30_000;
            return;
          }
          const failure = !isVideo && (independent ? imageSlotRecoveryFailure(message) : imageRecoveryFailure(message));
          if (failure) {
            failSlot(failure);
            return;
          }
          if (!isVideo && !independent && isCanvasAiLookupTerminalError(error) && !isCanvasAiLookupGatewayLimitError(error)) {
            canvasAiTimedOutRecoverySettledRef.current.add(recoveryKey);
            return;
          }
          shouldPollAgain = true;
          retryDelay = getCanvasAiLookupRetryDelay(error);
          console.warn('超时生图任务自动恢复查询失败:', getCanvasAiErrorSummary(message));
        })
        .finally(() => {
          releaseLookup?.();
          canvasAiTimedOutRecoveryInFlightRef.current.delete(recoveryKey);
          if (shouldPollAgain) {
            scheduleNextLookup(retryDelay);
          } else {
            window.setTimeout(() => {
              setCanvasAiTimedOutRecoveryTick(value => value + 1);
            }, 180);
          }
        });
    });

};

export const runDerivedUiEffect02 = (ctx: Pick<derivedUiEffectContext, 'CANVAS_AI_OUTPUT_SOURCE_RECOVERY_RETRY_DELAY_MS' | 'cacheCanvasGeneratedImageSource' | 'canvasAiOutputSourceRecoveryAttemptedRef' | 'canvasAiOutputSourceRecoveryInFlightRef' | 'canvasAiOutputSourceRecoveryRetryAtRef' | 'canvasItems' | 'enqueueCanvasAiOutputThumbnailJob' | 'isCanvasMode' | 'itemsRef' | 'scheduleCanvasChangedNodesPatchSave' | 'scheduleCanvasStateSave' | 'setCanvasAiOutputSourceRecoveryTick' | 'setItems' | 'updateCanvasItemsImmediate'>) => {
  const { CANVAS_AI_OUTPUT_SOURCE_RECOVERY_RETRY_DELAY_MS, cacheCanvasGeneratedImageSource, canvasAiOutputSourceRecoveryAttemptedRef, canvasAiOutputSourceRecoveryInFlightRef, canvasAiOutputSourceRecoveryRetryAtRef, canvasItems, enqueueCanvasAiOutputThumbnailJob, isCanvasMode, itemsRef, scheduleCanvasChangedNodesPatchSave, scheduleCanvasStateSave, setCanvasAiOutputSourceRecoveryTick, setItems, updateCanvasItemsImmediate } = ctx;
    if (!isCanvasMode) return;
    const availableSlots = Math.max(
      0,
      CANVAS_AI_OUTPUT_SOURCE_RECOVERY_CONCURRENCY
        - canvasAiOutputSourceRecoveryInFlightRef.current.size,
    );
    if (availableSlots === 0) return;

    const drawerItemsById = new Map(itemsRef.current.map(item => [item.id, item]));
    const candidates = canvasItems.flatMap((canvasItem) => (
      canvasOutputCacheSlots(canvasItem).map((output, outputIndex) => {
        if (!output || output.workflowDownloadPending || output.assetType === 'audio' || output.status !== 'success'
          || (output.path && output.cacheStatus !== 'failed')) return null;
        const mediaType = output.mediaType || getCanvasAiMediaType(canvasItem.ai);
        const imageSource = mediaType === 'image' ? canvasImageResultSource(output) : null;
        const source = imageSource || output.sourceUrl || output.url || '';
        const drawerItem = output.id ? drawerItemsById.get(output.id) : undefined;
        const drawerPath = drawerItem?.type === mediaType ? String(drawerItem.path || '').trim() : '';
        const matchesDrawer = (item: BufferItem) => {
          const raw = item.sourceUrl || item.originalUrl || item.url || '';
          return imageSource ? canvasImageResultSource({ sourceUrl: raw, url: item.url }) === imageSource : source === raw;
        };
        const drawerCanRepair = !output.path && !!drawerPath && !!drawerItem
          && (!source || matchesDrawer(drawerItem));
        const stableSource = getAutoRecoverableAiMediaResultSource({
          mediaType,
          status: output.status,
          cacheStatus: imageSource && isRestoredPendingImage(output) ? 'failed' : output.cacheStatus,
          path: output.path,
          source,
        });
        const outputKey = `${canvasItem.id}:${output.id || outputIndex}:${output.clientRequestId || output.taskId || ''}`;
        const recoveryKey = drawerCanRepair
          ? `${outputKey}:drawer:${drawerPath}`
          : stableSource
            ? `${outputKey}:${stableSource}`
          : '';
        const retryAt = recoveryKey
          ? (canvasAiOutputSourceRecoveryRetryAtRef.current.get(recoveryKey) || 0)
          : 0;
        const shouldRecover = (drawerCanRepair || !!stableSource)
          && !!recoveryKey
          && retryAt <= Date.now()
          && !canvasAiOutputSourceRecoveryAttemptedRef.current.has(recoveryKey)
          && !canvasAiOutputSourceRecoveryInFlightRef.current.has(recoveryKey);
        return shouldRecover
          ? { canvasItem, output, outputIndex, stableSource, recoveryKey, drawerItem, drawerPath, drawerCanRepair, mediaType, matchesDrawer, retryAt }
          : null;
      })
    )).filter((candidate): candidate is NonNullable<typeof candidate> => !!candidate);

    // Give every new result a slot before retrying previously failed URLs.
    candidates.sort((a, b) => a.retryAt - b.retryAt).slice(0, availableSlots).forEach((candidate) => {
      const {
        canvasItem,
        output,
        outputIndex,
        stableSource,
        recoveryKey,
        drawerItem,
        drawerPath,
        drawerCanRepair,
        mediaType,
        matchesDrawer,
      } = candidate;
      // Output IDs can survive a restored canvas or a replacement request.
      // A download belongs to the exact request and source that scheduled it.
      const patchRecoveryOutputs = (patch: (current: CanvasAiGeneratedOutput) => CanvasAiGeneratedOutput) => {
        let changed = false;
        updateCanvasItemsImmediate(prev => {
          const next = prev.map(item => {
            if (item.id !== canvasItem.id) return item;
            const updated = mapCanvasOutputCache(item, (current, index, templateId) => {
              const sameSlot = output.id ? current.id === output.id : index === outputIndex;
              const sameWorkflowNode = item.ai?.type === 'workflow' && !!output.nodeId
                && (templateId || current.nodeId) === output.nodeId;
              if ((!sameSlot && !sameWorkflowNode) || current.workflowDownloadPending || current.status !== 'success'
                || current.clientRequestId !== output.clientRequestId || current.taskId !== output.taskId
                || current.sourceUrl !== output.sourceUrl || current.url !== output.url
                || (current.path || '') !== (output.path || '')) return current;
              return patch(current);
            });
            if (updated !== item) changed = true;
            return updated;
          });
          return changed ? next : prev;
        });
        if (changed) {
          scheduleCanvasChangedNodesPatchSave([canvasItem.id]);
          scheduleCanvasStateSave({ syncNodes: false });
        }
        return changed;
      };
      canvasAiOutputSourceRecoveryAttemptedRef.current.add(recoveryKey);
      canvasAiOutputSourceRecoveryRetryAtRef.current.delete(recoveryKey);
      if (drawerCanRepair && drawerItem && drawerPath) {
        const localUrl = convertFileSrc(drawerPath);
        patchRecoveryOutputs(current => ({
          ...current,
          mediaType,
          url: localUrl,
          path: drawerPath,
          sourceUrl: stableSource || current.sourceUrl || drawerItem.sourceUrl || drawerItem.originalUrl,
          thumbnail: drawerItem.thumbnail || current.thumbnail,
          cacheStatus: 'ready',
        }));
        canvasAiOutputSourceRecoveryAttemptedRef.current.delete(recoveryKey);
        return;
      }
      if (!stableSource) return;
      canvasAiOutputSourceRecoveryInFlightRef.current.add(recoveryKey);
      let shouldRetrySourceRecovery = false;
      void cacheCanvasGeneratedImageSource(
        stableSource,
        output.name || output.taskId || output.id || `recovered-${outputIndex + 1}`,
      ).then((cached) => {
        if (!cached.path) throw new Error('旧节点恢复没有返回本地缓存文件');
        const applied = patchRecoveryOutputs(current => ({
          ...current,
          url: cached.url,
          path: cached.path,
          sourceUrl: stableSource,
          cacheStatus: 'ready',
        }));
        if (!applied) return;
        if (output.id) {
          setItems(prev => prev.map(item => item.id === output.id && !item.path && matchesDrawer(item)
            ? {
              ...item,
              url: cached.url,
              path: cached.path,
              sourceUrl: stableSource,
              originalUrl: stableSource,
            }
            : item));
        }
        if (mediaType === 'image') {
          enqueueCanvasAiOutputThumbnailJob({
            key: `recovered:${canvasItem.id}:${output.id || outputIndex}:${cached.path}:${output.clientRequestId || ''}`,
            canvasItemId: canvasItem.id,
            outputIndex,
            outputId: output.id,
            drawerItemId: drawerItem?.id,
            clientRequestId: output.clientRequestId,
            source: cached.url,
            path: cached.path,
          });
        }
      }).catch((error) => {
        // A paid, successful result remains recoverable for the lifetime of
        // its stable API URL. Do not permanently abandon it after a short
        // age window; reopening the canvas must be able to try again.
        shouldRetrySourceRecovery = true;
        canvasAiOutputSourceRecoveryRetryAtRef.current.set(
          recoveryKey,
          Date.now() + CANVAS_AI_OUTPUT_SOURCE_RECOVERY_RETRY_DELAY_MS,
        );
        patchRecoveryOutputs(current =>
          (current.cacheStatus === 'ready' && !!current.path)
            || (current.cacheStatus === 'failed' && current.sourceUrl === stableSource)
            ? current
            : { ...current, sourceUrl: stableSource, cacheStatus: 'failed' });
        console.warn('AI output source recovery failed; will retry from the stable API URL:', error);
      }).finally(() => {
        canvasAiOutputSourceRecoveryInFlightRef.current.delete(recoveryKey);
        if (shouldRetrySourceRecovery || !output.path) {
          canvasAiOutputSourceRecoveryAttemptedRef.current.delete(recoveryKey);
        }
        if (shouldRetrySourceRecovery && candidates.length > availableSlots) {
          setCanvasAiOutputSourceRecoveryTick(value => value + 1);
        }
        window.setTimeout(() => {
          setCanvasAiOutputSourceRecoveryTick(value => value + 1);
        }, shouldRetrySourceRecovery ? CANVAS_AI_OUTPUT_SOURCE_RECOVERY_RETRY_DELAY_MS : 180);
      });
    });

};

export const runDerivedUiEffect03 = (ctx: Pick<derivedUiEffectContext, 'CANVAS_AI_OUTPUT_CACHE_STALE_MS' | 'canvasAiOutputThumbnailRecoveryAttemptedRef' | 'canvasPanRef' | 'canvasRenderableItems' | 'enqueueCanvasAiOutputThumbnailJob' | 'ensureImageThumbnail' | 'isCanvasInteractingRef' | 'isCanvasMode' | 'isCanvasZoomingRef' | 'scheduleCanvasChangedNodesPatchSave' | 'scheduleCanvasStateSave' | 'updateCanvasItemsImmediate'>) => {
  const { CANVAS_AI_OUTPUT_CACHE_STALE_MS, canvasAiOutputThumbnailRecoveryAttemptedRef, canvasPanRef, canvasRenderableItems, enqueueCanvasAiOutputThumbnailJob, ensureImageThumbnail, isCanvasInteractingRef, isCanvasMode, isCanvasZoomingRef, scheduleCanvasChangedNodesPatchSave, scheduleCanvasStateSave, updateCanvasItemsImmediate } = ctx;
    if (!isCanvasMode) return;
    if (isCanvasInteractingRef.current || isCanvasZoomingRef.current || canvasPanRef.current) return;
    const reconcilePendingOutputs = () => {
      const cutoff = Date.now() - CANVAS_AI_OUTPUT_CACHE_STALE_MS;
      const changedIds = new Set<string>();
      updateCanvasItemsImmediate(prev => {
        const next = prev.map(canvasItem => {
          const updated = mapCanvasOutputCache(canvasItem, (output, _index, templateId) => {
            if (output.cacheStatus !== 'pending') return output;
            // A remote thumbnail does not mean there is a local original.
            if (output.status === 'success' && !output.path && canvasImageResultSource(output)) {
              if (isRestoredPendingImage(output) || (output.generatedAt && output.generatedAt <= cutoff)) {
                return { ...output, cacheStatus: 'failed' };
              }
              return output;
            }
            if (templateId) return output;
            if (output.thumbnail) {
              return { ...output, cacheStatus: 'ready' as const };
            }
            if (output.path || !output.generatedAt || output.generatedAt > cutoff) return output;
            return { ...output, cacheStatus: 'failed' as const };
          });
          if (updated !== canvasItem) changedIds.add(canvasItem.id);
          return updated;
        });
        return changedIds.size > 0 ? next : prev;
      });
      if (changedIds.size > 0) {
        scheduleCanvasChangedNodesPatchSave(Array.from(changedIds));
        scheduleCanvasStateSave({ syncNodes: false });
      }
    };
    const pendingWithoutPath = canvasRenderableItems
      .flatMap(canvasItem => getCanvasAiOutputPreviewSlots(canvasItem))
      .filter(output => output.status === 'success' && output.cacheStatus === 'pending' && !output.path && !!output.generatedAt);
    const hasCompletedPendingOutput = canvasRenderableItems
      .flatMap(canvasItem => getCanvasAiOutputPreviewSlots(canvasItem))
      .some(output => output.status === 'success' && output.cacheStatus === 'pending' && !!output.thumbnail);
    const staleDelay = pendingWithoutPath.length > 0
      ? Math.max(0, Math.min(...pendingWithoutPath.map(output => (
        (output.generatedAt || Date.now()) + CANVAS_AI_OUTPUT_CACHE_STALE_MS - Date.now()
      ))))
      : null;
    canvasRenderableItems.forEach((canvasItem) => {
      const hasImageSourceAsset = !!(canvasItem.item.url || canvasItem.item.path || canvasItem.item.sourceUrl || canvasItem.item.originalUrl || canvasItem.item.thumbnail);
      if (canvasItem.item.type === 'image' && !canvasItem.item.thumbnail && hasImageSourceAsset) ensureImageThumbnail(canvasItem.item);
      getCanvasAiOutputPreviewSlots(canvasItem).forEach((previewOutput, outputIndex) => {
        const output = getCanvasAiOutputForAction(canvasItem, previewOutput, outputIndex);
        const mediaType = output.mediaType || getCanvasAiMediaType(canvasItem.ai);
        if (output.assetType === 'audio' || mediaType !== 'image' || output.thumbnail || output.status !== 'success') return;
        const recoveryKey = `${canvasItem.id}:${output.id || outputIndex}:${output.path || output.url || ''}`;
        if (output.cacheStatus === 'failed') {
          if (!output.path || canvasAiOutputThumbnailRecoveryAttemptedRef.current.has(recoveryKey)) return;
          canvasAiOutputThumbnailRecoveryAttemptedRef.current.add(recoveryKey);
        }
        if (output.cacheStatus === 'pending' && !output.path) return;
        const source = getCanvasAiOutputDisplaySource(output);
        if (!source) return;
        enqueueCanvasAiOutputThumbnailJob({
          key: output.id && output.path
            ? `output:${output.id}:${output.path}:${output.clientRequestId || ''}`
            : `${canvasItem.id}:${output.id || outputIndex}:${source}:${output.clientRequestId || ''}`,
          canvasItemId: canvasItem.id,
          outputIndex,
          outputId: output.id,
          clientRequestId: output.clientRequestId,
          source,
          path: output.path,
        });
      });
    });
    if (hasCompletedPendingOutput || staleDelay === 0) reconcilePendingOutputs();
    if (staleDelay === null || staleDelay === 0) return;
    const staleTimer = window.setTimeout(reconcilePendingOutputs, staleDelay);
    return () => window.clearTimeout(staleTimer);

};

const queueNavigatorThumbnail = createCanvasBackgroundQueue(2);

export const runDerivedUiEffect04 = (ctx: Pick<derivedUiEffectContext, 'canvasNavItems' | 'canvasNavThumbnailCacheRef' | 'canvasPanRef' | 'getCanvasItemNavPreview' | 'getCanvasNavThumbnailSignature' | 'isCanvasInteractingRef' | 'isCanvasMode' | 'isCanvasNavigatorVisible' | 'isCanvasZoomingRef' | 'setCanvasNavThumbnailRevision'>) => {
  const { canvasNavItems, canvasNavThumbnailCacheRef, canvasPanRef, getCanvasItemNavPreview, getCanvasNavThumbnailSignature, isCanvasInteractingRef, isCanvasMode, isCanvasNavigatorVisible, isCanvasZoomingRef, setCanvasNavThumbnailRevision } = ctx;
    if (!isCanvasMode) return;
    const activeIds = new Set(canvasNavItems.map(({ item }) => item.id));
    for (const cacheId of canvasNavThumbnailCacheRef.current.keys()) {
      if (!activeIds.has(cacheId)) {
        canvasNavThumbnailCacheRef.current.delete(cacheId);
      }
    }
    if (!isCanvasNavigatorVisible) return;

    let cancelled = false;
    let changed = false;
    const owned = new Map<string, CanvasNavThumbnailCacheEntry>();
    const idle = () => new Promise<void>(resolve => window.setTimeout(resolve, 120));
    for (const { item } of canvasNavItems) {
      const preview = getCanvasItemNavPreview(item);
      const signature = getCanvasNavThumbnailSignature(item, preview);
      const current = canvasNavThumbnailCacheRef.current.get(item.id);
      if (current?.signature === signature) continue;
      const entry: CanvasNavThumbnailCacheEntry = { signature, thumbnail: '', status: preview?.source ? 'loading' : 'empty' };
      canvasNavThumbnailCacheRef.current.set(item.id, entry);
      changed = true;
      if (!preview?.source) continue;
      owned.set(item.id, entry);
      const loader = preview.mediaType === 'video' ? createCanvasNavVideoThumbnailInWebview : createCanvasNavImageThumbnailInWebview;
      const isCurrent = () => !cancelled && canvasNavThumbnailCacheRef.current.get(item.id) === entry;
      void queueNavigatorThumbnail(async () => {
        while (isCurrent() && (isCanvasInteractingRef.current || isCanvasZoomingRef.current || canvasPanRef.current)) await idle();
        if (!isCurrent()) return;
        let thumbnail = '';
        try { thumbnail = await loader(preview.source); }
        catch { /* A failed preview never interrupts canvas interaction. */ }
        while (isCurrent() && (isCanvasInteractingRef.current || isCanvasZoomingRef.current || canvasPanRef.current)) await idle();
        if (!isCurrent()) return;
        canvasNavThumbnailCacheRef.current.set(item.id, { signature, thumbnail, status: thumbnail ? 'ready' : 'error' });
        setCanvasNavThumbnailRevision(value => value + 1);
      });
    }
    if (changed) setCanvasNavThumbnailRevision(value => value + 1);
    return () => {
      cancelled = true;
      for (const [id, entry] of owned) {
        if (canvasNavThumbnailCacheRef.current.get(id) === entry) canvasNavThumbnailCacheRef.current.delete(id);
      }
    };

};

export const runDerivedUiEffect05 = (ctx: Pick<derivedUiEffectContext, 'CANVAS_NAV_PANEL_TOP_MARGIN' | 'canvasNavigatorPanelRef' | 'canvasToolbarRef' | 'isCanvasMode' | 'isCanvasNavigatorVisible' | 'setCanvasToolbarTop'>) => {
  const { CANVAS_NAV_PANEL_TOP_MARGIN, canvasNavigatorPanelRef, canvasToolbarRef, isCanvasMode, isCanvasNavigatorVisible, setCanvasToolbarTop } = ctx;
    if (!isCanvasMode) {
      setCanvasToolbarTop('50%');
      return;
    }
    if (!isCanvasNavigatorVisible) {
      setCanvasToolbarTop('50%');
      return;
    }

    const updateCanvasToolbarTop = () => {
      const toolbarHeight = canvasToolbarRef.current?.getBoundingClientRect().height || 40;
      const panelHeight = canvasNavigatorPanelRef.current?.getBoundingClientRect().height || 0;
      const minTop = CANVAS_NAV_PANEL_TOP_MARGIN + panelHeight + (toolbarHeight / 2) + 8;
      const nextTop = Math.max(window.innerHeight * 0.5, minTop);
      setCanvasToolbarTop(`${Math.round(nextTop)}px`);
    };

    updateCanvasToolbarTop();

    const handleResize = () => updateCanvasToolbarTop();
    window.addEventListener('resize', handleResize);
    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(handleResize)
      : null;
    if (observer) {
      if (canvasToolbarRef.current) observer.observe(canvasToolbarRef.current);
      if (canvasNavigatorPanelRef.current) observer.observe(canvasNavigatorPanelRef.current);
    }
    return () => {
      window.removeEventListener('resize', handleResize);
      observer?.disconnect();
    };

};

export const runDerivedUiEffect06 = (ctx: Pick<derivedUiEffectContext, 'canvasConnections' | 'canvasHandleOcclusionInputsRef' | 'canvasRenderScale' | 'canvasRenderableItems' | 'canvasSelectedIds' | 'isCanvasMode' | 'refreshCanvasConnectionHandleOcclusion'>) => {
  const { canvasConnections, canvasHandleOcclusionInputsRef, canvasRenderScale, canvasRenderableItems, canvasSelectedIds, isCanvasMode, refreshCanvasConnectionHandleOcclusion } = ctx;
    if (!isCanvasMode) {
      canvasHandleOcclusionInputsRef.current = null;
      return;
    }
    const previous = canvasHandleOcclusionInputsRef.current;
    const selectionOnlyUpdate = !!previous
      && previous.renderedItems === canvasRenderableItems
      && previous.connections === canvasConnections
      && previous.renderScale === canvasRenderScale;
    const affectedItemIds = selectionOnlyUpdate
      ? new Set([
        ...previous.selectedIds.filter(id => !canvasSelectedIds.includes(id)),
        ...canvasSelectedIds.filter(id => !previous.selectedIds.includes(id)),
      ])
      : undefined;
    canvasHandleOcclusionInputsRef.current = {
      renderedItems: canvasRenderableItems,
      connections: canvasConnections,
      renderScale: canvasRenderScale,
      selectedIds: canvasSelectedIds,
    };
    const frame = window.requestAnimationFrame(() => refreshCanvasConnectionHandleOcclusion({
      renderedItems: canvasRenderableItems,
      affectedItemIds,
    }));
    return () => window.cancelAnimationFrame(frame);

};

export const runDerivedUiEffect07 = (ctx: Pick<derivedUiEffectContext, 'clearIdleAutoClose' | 'closeTimerRef' | 'drawerHeightRef' | 'drawerWidthRef' | 'isLicenseGateActive' | 'isPointerInsideDrawerRef' | 'isPostInstallLaunchRef' | 'isStartupOverlayActive' | 'licenseStatus' | 'setDrawerState' | 'setIsOpen' | 'startupAutoCloseSuppressedRef' | 'startupAutoCloseTimerRef' | 'stateRef'>) => {
  const { clearIdleAutoClose, closeTimerRef, drawerHeightRef, drawerWidthRef, isLicenseGateActive, isPointerInsideDrawerRef, isPostInstallLaunchRef, isStartupOverlayActive, licenseStatus, setDrawerState, setIsOpen, startupAutoCloseSuppressedRef, startupAutoCloseTimerRef, stateRef } = ctx;
    if (!isLicenseGateActive) return;
    if (shouldDeferLicenseGateForPostInstall({
      isPostInstallLaunch: isPostInstallLaunchRef.current,
      isLicenseLoaded: licenseStatus !== null,
    })) return;

    isPointerInsideDrawerRef.current = true;
    startupAutoCloseSuppressedRef.current = true;
    clearIdleAutoClose();
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (startupAutoCloseTimerRef.current) {
      clearTimeout(startupAutoCloseTimerRef.current);
      startupAutoCloseTimerRef.current = null;
    }
    if (!isStartupOverlayActive) {
      setIsOpen(true);
      setDrawerState('open');
    }
    if (shouldInvokeLicenseGateDrawerOpen({
      isLicenseGateActive,
      isStartupOverlayActive,
      isDrawerAlreadyOpen: stateRef.current.isOpen,
    })) {
      void invoke('open_drawer', {
        width: drawerWidthRef.current,
        height: drawerHeightRef.current,
      }).catch(() => {});
    }

    const blockWhenOutsideLicenseGate = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-license-gate="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const events = [
      'keydown',
      'keyup',
      'keypress',
      'paste',
      'drop',
      'dragover',
      'dragenter',
      'pointerdown',
      'mousedown',
      'mouseup',
      'click',
      'dblclick',
      'contextmenu',
      'wheel',
    ];

    events.forEach(eventName => {
      window.addEventListener(eventName, blockWhenOutsideLicenseGate, true);
      document.addEventListener(eventName, blockWhenOutsideLicenseGate, true);
    });

    return () => {
      events.forEach(eventName => {
        window.removeEventListener(eventName, blockWhenOutsideLicenseGate, true);
        document.removeEventListener(eventName, blockWhenOutsideLicenseGate, true);
      });
    };

};
