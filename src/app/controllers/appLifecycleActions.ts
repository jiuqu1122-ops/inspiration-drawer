import type { useCanvasAgentRuntime } from '../../features/useCanvasAgentRuntime';
// MODEL_CATALOG_STABILITY_PATCH_V1
import { invalidateCatalogRefreshOwner } from '../../features/modelCatalogRefresh';
import { clearCachedAiCatalog } from '../../features/aiModelCapabilities';
import { invoke } from '@tauri-apps/api/core';
import { cursorPosition } from '@tauri-apps/api/window';
import { open } from '@tauri-apps/plugin-dialog';
import React,{ startTransition } from 'react';
import { type RoundedSelectOption } from '../../components/RoundedSelect';
import { getCanvasAiPublicImageModelVariantName } from '../../features/canvasAiImage';
import { type CanvasAiProvider } from '../../features/canvasModel';
import { clearCachedCloudAccount,createSingleFlight,writeCachedCloudAccount } from '../../features/cloudAccountSync';
import { formatCreditAmount } from '../../features/cloudCreditUsage';
import { clamp } from '../../features/common';
import { FLOATING_NOTE_LABELS,MAX_FLOATING_NOTE_COUNT,TEXT_FLOATING_NOTE_SIZES,deleteFloatingNoteSnapshot,fitImageFloatingNoteSize,floatingNoteStorageKey,makeFloatingNoteSnapshot,readFloatingNoteSnapshot,readFloatingNoteViewState,readImageAspect,readOpenFloatingNoteLabels,rememberOpenFloatingNoteLabel,writeOpenFloatingNoteLabels } from '../../features/floatingNotes';
import { NoteImageSaveError, prepareFloatingNoteImage } from '../../features/floatingNoteImages';
import { acquireTimedLocalLock,localLockKeyPart,releaseTimedLocalLock } from '../../features/localLock';
import { BufferItem,FloatingNoteSnapshot,Folder } from '../../types';
import type { ConfirmDialogState } from '../../types/dialogs';
import type { DrawerTabType,DrawerUndoSnapshot,FolderContextMenuState } from '../../types/drawer';
import type { CloudAccountSummary,CloudImageModelsResult,CreditRedemptionResult,EmailCodeChallenge,LicenseStatus } from '../../types/license';
import { canvasAiModelChoiceValue,parseCanvasAiModelChoiceValue } from '../../utils/canvasAiConfig';
import { cloneDrawerValue,compactFloatingNoteSnapshot,stripHeavyDataThumbnail } from '../../utils/canvasSerialization';

type appLifecycleActionContext = { canvasInteractionTimerRef: React.RefObject<number | null>; cancelCanvasImageSourceUpgradeQueue: () => void; isCanvasInteractingRef: React.RefObject<boolean>; canvasSizeCommitDeferredRef: React.RefObject<boolean>; setCanvasSize: React.Dispatch<React.SetStateAction<{ width: number; height: number; }>>; canvasSizeRef: React.RefObject<{ width: number; height: number; }>; canvasViewportDeferredDuringZoomRef: React.RefObject<boolean>; scheduleCanvasViewportUpdate: () => void; scheduleCanvasVisibleImageSourceUpgrades: () => void; runNextCanvasAiOutputThumbnailJob: () => void; flushCanvasChangedNodePatches: () => void; scheduleCanvasChangedNodesPatchSave: (ids: string[]) => void; scheduleCanvasStateSave: (options?: { syncNodes?: boolean; }) => void; canvasPersistSaveSyncNodesRef: React.RefObject<boolean>; clearExternalDragResetTimer: () => void; setIsDraggingOver: React.Dispatch<React.SetStateAction<boolean>>; externalDragResetTimerRef: React.RefObject<number | null>; appWindow: import('@tauri-apps/api/window').Window; isPointerInsideDrawerRef: React.RefObject<boolean>; licenseGateActiveRef: React.RefObject<boolean>; isPinnedRef: React.RefObject<boolean>; isCanvasModeRef: React.RefObject<boolean>; isMainWorkbenchActiveRef: React.RefObject<boolean>; showUpdateLogRef: React.RefObject<boolean>; setIsOpen: React.Dispatch<React.SetStateAction<boolean>>; closeTimerRef: React.RefObject<any>; idleAutoCloseTimerRef: React.RefObject<any>; startupAutoCloseSuppressedRef: React.RefObject<boolean>; setIsPinned: React.Dispatch<React.SetStateAction<boolean>>; setDrawerState: React.Dispatch<React.SetStateAction<"closed" | "pre_open" | "open" | "closing">>; setShowTextInput: React.Dispatch<React.SetStateAction<boolean>>; setIsSearchActive: React.Dispatch<React.SetStateAction<boolean>>; setShowSettings: React.Dispatch<React.SetStateAction<boolean>>; setShowFolderModal: React.Dispatch<React.SetStateAction<boolean>>; setShowMoveFolderModal: React.Dispatch<React.SetStateAction<boolean>>; setShowMoveExistingFolderModal: React.Dispatch<React.SetStateAction<boolean>>; setFolderContextMenu: React.Dispatch<React.SetStateAction<FolderContextMenuState | null>>; setSelectedImage: React.Dispatch<React.SetStateAction<string | null>>; setSelectedVideo: React.Dispatch<React.SetStateAction<{ url: string; path: string; fromCanvas?: boolean; } | null>>; showToast: (message: string) => void; setCardWidth: React.Dispatch<React.SetStateAction<number>>; setCardMediaHeight: React.Dispatch<React.SetStateAction<number>>; itemsRef: React.RefObject<BufferItem[]>; foldersRef: React.RefObject<Folder[]>; activeFolderIdStateRef: React.RefObject<string>; activeTabRef: React.RefObject<DrawerTabType>; drawerUndoRestoringRef: React.RefObject<boolean>; drawerUndoStackRef: React.RefObject<DrawerUndoSnapshot[]>; takeDrawerUndoSnapshot: (label: string, options?: { shareImmutableItems?: boolean; }) => DrawerUndoSnapshot; DRAWER_UNDO_LIMIT: 8; setItems: React.Dispatch<React.SetStateAction<BufferItem[]>>; drawerTextEditUndoIdsRef: React.RefObject<Set<string>>; pushDrawerUndoSnapshot: (label: string, options?: { shareImmutableItems?: boolean; }) => void; floatingTextUndoTimersRef: React.RefObject<Record<string, number>>; emitFloatingNoteUpdated: (label: string, snapshot: FloatingNoteSnapshot) => Promise<void>; setFolders: React.Dispatch<React.SetStateAction<Folder[]>>; persistFoldersSnapshot: (nextFolders: Folder[]) => void; setActiveFolderId: React.Dispatch<React.SetStateAction<string>>; setActiveTab: React.Dispatch<React.SetStateAction<DrawerTabType>>; setSelectedIds: React.Dispatch<React.SetStateAction<string[]>>; setIsSelectMode: React.Dispatch<React.SetStateAction<boolean>>; setConfirmDialog: React.Dispatch<React.SetStateAction<ConfirmDialogState>>; lastSelectedDrawerItemIdRef: React.RefObject<string | null>; refreshNoteManager: () => void; FLOATING_NOTE_CREATE_LOCK_STORAGE_PREFIX: "drawer_floating_note_create_lock_"; focusFloatingNote: (label: string, snapshot?: FloatingNoteSnapshot | null) => Promise<void>; blankFloatingNoteCreateLockRef: React.RefObject<boolean>; lastBlankFloatingNoteCreatedAtRef: React.RefObject<number>; BLANK_NOTE_CREATE_LOCK_STORAGE_KEY: "drawer_blank_note_create_lock"; setIsCreatingBlankNote: React.Dispatch<React.SetStateAction<boolean>>; createAssetId: () => `${string}-${string}-${string}-${string}-${string}`; activeFolderId: string; setQuickRailMode: React.Dispatch<React.SetStateAction<"notes" | "quick">>; createFloatingNote: (item: BufferItem, options?: { topmost?: boolean; x?: number; y?: number; width?: number; height?: number; silent?: boolean; }) => Promise<{ noteLabel: string; snapshot: FloatingNoteSnapshot; } | null | undefined>; setIsLicenseLoading: React.Dispatch<React.SetStateAction<boolean>>; setLicenseStatus: React.Dispatch<React.SetStateAction<LicenseStatus | null>>; formatLicenseCommandError: (err: unknown) => string; webImageCacheDirRef: React.RefObject<string>; setWebImageCacheDir: React.Dispatch<React.SetStateAction<string>>; registrationEmail: string; setEmailRegistrationError: React.Dispatch<React.SetStateAction<string>>; setIsEmailCodeSending: React.Dispatch<React.SetStateAction<boolean>>; setRegistrationEmail: React.Dispatch<React.SetStateAction<string>>; setEmailChallengeId: React.Dispatch<React.SetStateAction<string>>; setEmailVerificationCode: React.Dispatch<React.SetStateAction<string>>; cloudAccountRefreshFlightRef: React.RefObject<(() => Promise<CloudAccountSummary>) | null>; setIsCloudAccountLoading: React.Dispatch<React.SetStateAction<boolean>>; setCloudAccountSyncError: React.Dispatch<React.SetStateAction<string | null>>; setCloudAccount: React.Dispatch<React.SetStateAction<CloudAccountSummary | null>>; refreshLicenseStatus: (silent?: boolean) => Promise<void>; isCloudAccountLoggingOut: boolean; closeConfirmDialog: () => void; setIsCloudAccountLoggingOut: React.Dispatch<React.SetStateAction<boolean>>; setCanvasAiCloudImageModels: React.Dispatch<React.SetStateAction<CloudImageModelsResult | null>>; setRegistrationDisplayName: React.Dispatch<React.SetStateAction<string>>; setCreditRedemptionCode: React.Dispatch<React.SetStateAction<string>>; setCreditRedemptionError: React.Dispatch<React.SetStateAction<string>>; setShowCreditUsage: React.Dispatch<React.SetStateAction<boolean>>; canvasAgent: Pick<ReturnType<typeof useCanvasAgentRuntime>, 'refreshSettings'>; creditRedemptionCode: string; setIsRedeemingCredits: React.Dispatch<React.SetStateAction<boolean>>; registrationDisplayName: string; emailVerificationCode: string; emailChallengeId: string; setIsEmailVerifying: React.Dispatch<React.SetStateAction<boolean>>; refreshCloudAccount: (silent?: boolean) => Promise<CloudAccountSummary>; canvasAiCloudImageModels: CloudImageModelsResult | null; canvasAiUnifiedImageModelOptions: RoundedSelectOption[]; };

export const setCanvasInteractionActiveImpl = (ctx: Pick<appLifecycleActionContext, 'cancelCanvasImageSourceUpgradeQueue' | 'canvasInteractionTimerRef' | 'canvasPersistSaveSyncNodesRef' | 'canvasSizeCommitDeferredRef' | 'canvasSizeRef' | 'canvasViewportDeferredDuringZoomRef' | 'flushCanvasChangedNodePatches' | 'isCanvasInteractingRef' | 'runNextCanvasAiOutputThumbnailJob' | 'scheduleCanvasChangedNodesPatchSave' | 'scheduleCanvasStateSave' | 'scheduleCanvasViewportUpdate' | 'scheduleCanvasVisibleImageSourceUpgrades' | 'setCanvasSize'>, active: boolean, releaseDelay: number = 120, _options: { preserveImageSources?: boolean } = {}) => {
  const { cancelCanvasImageSourceUpgradeQueue, canvasInteractionTimerRef, canvasPersistSaveSyncNodesRef, canvasSizeCommitDeferredRef, canvasSizeRef, canvasViewportDeferredDuringZoomRef, flushCanvasChangedNodePatches, isCanvasInteractingRef, runNextCanvasAiOutputThumbnailJob, scheduleCanvasChangedNodesPatchSave, scheduleCanvasStateSave, scheduleCanvasViewportUpdate, scheduleCanvasVisibleImageSourceUpgrades, setCanvasSize } = ctx;
    if (canvasInteractionTimerRef.current !== null) {
      window.clearTimeout(canvasInteractionTimerRef.current);
      canvasInteractionTimerRef.current = null;
    }

    if (active) {
      cancelCanvasImageSourceUpgradeQueue();
      isCanvasInteractingRef.current = true;
      return;
    }

    canvasInteractionTimerRef.current = window.setTimeout(() => {
      canvasInteractionTimerRef.current = null;
      if (!isCanvasInteractingRef.current) return;
      isCanvasInteractingRef.current = false;
      if (canvasSizeCommitDeferredRef.current) {
        canvasSizeCommitDeferredRef.current = false;
        setCanvasSize(canvasSizeRef.current);
      }
      if (canvasViewportDeferredDuringZoomRef.current) {
        canvasViewportDeferredDuringZoomRef.current = false;
      }
      scheduleCanvasViewportUpdate();
      scheduleCanvasVisibleImageSourceUpgrades();
      runNextCanvasAiOutputThumbnailJob();
      flushCanvasChangedNodePatches();
      scheduleCanvasChangedNodesPatchSave([]);
      scheduleCanvasStateSave({ syncNodes: canvasPersistSaveSyncNodesRef.current });
    }, releaseDelay);

};

export const setExternalDragActiveImpl = (ctx: Pick<appLifecycleActionContext, 'appWindow' | 'clearExternalDragResetTimer' | 'externalDragResetTimerRef' | 'isCanvasModeRef' | 'isMainWorkbenchActiveRef' | 'isPinnedRef' | 'isPointerInsideDrawerRef' | 'licenseGateActiveRef' | 'setIsDraggingOver' | 'setIsOpen' | 'showUpdateLogRef'>, active: boolean) => {
  const { appWindow, clearExternalDragResetTimer, externalDragResetTimerRef, isCanvasModeRef, isMainWorkbenchActiveRef, isPinnedRef, isPointerInsideDrawerRef, licenseGateActiveRef, setIsDraggingOver, setIsOpen, showUpdateLogRef } = ctx;
    clearExternalDragResetTimer();
    setIsDraggingOver(active);
    externalDragResetTimerRef.current = window.setTimeout(() => {
      externalDragResetTimerRef.current = null;
      setIsDraggingOver(false);
      void Promise.all([
        cursorPosition(),
        appWindow.outerPosition(),
        appWindow.outerSize(),
      ]).then(([cursor, position, size]) => {
        const isCursorInside = cursor.x >= position.x
          && cursor.y >= position.y
          && cursor.x <= position.x + size.width
          && cursor.y <= position.y + size.height;
        isPointerInsideDrawerRef.current = isCursorInside;
        if (
          !isCursorInside
          && !licenseGateActiveRef.current
          && !isPinnedRef.current
          && !isCanvasModeRef.current
          && !isMainWorkbenchActiveRef.current
          && !showUpdateLogRef.current
        ) {
          setIsOpen(false);
        }
      }).catch(() => {});
    }, active ? 2800 : 1400);

};

export const enforceAntiTouchClosedImpl = (ctx: Pick<appLifecycleActionContext, 'closeTimerRef' | 'idleAutoCloseTimerRef' | 'isPinnedRef' | 'isPointerInsideDrawerRef' | 'setDrawerState' | 'setFolderContextMenu' | 'setIsOpen' | 'setIsPinned' | 'setIsSearchActive' | 'setSelectedImage' | 'setSelectedVideo' | 'setShowFolderModal' | 'setShowMoveExistingFolderModal' | 'setShowMoveFolderModal' | 'setShowSettings' | 'setShowTextInput' | 'showToast' | 'startupAutoCloseSuppressedRef'>, showFeedback: boolean = false) => {
  const { closeTimerRef, idleAutoCloseTimerRef, isPinnedRef, isPointerInsideDrawerRef, setDrawerState, setFolderContextMenu, setIsOpen, setIsPinned, setIsSearchActive, setSelectedImage, setSelectedVideo, setShowFolderModal, setShowMoveExistingFolderModal, setShowMoveFolderModal, setShowSettings, setShowTextInput, showToast, startupAutoCloseSuppressedRef } = ctx;
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (idleAutoCloseTimerRef.current) {
      clearTimeout(idleAutoCloseTimerRef.current);
      idleAutoCloseTimerRef.current = null;
    }

    startupAutoCloseSuppressedRef.current = false;
    isPointerInsideDrawerRef.current = false;
    isPinnedRef.current = false;
    setIsOpen(false);
    setIsPinned(false);
    setDrawerState('closed');
    setShowTextInput(false);
    setIsSearchActive(false);
    setShowSettings(false);
    setShowFolderModal(false);
    setShowMoveFolderModal(false);
    setShowMoveExistingFolderModal(false);
    setFolderContextMenu(null);
    setSelectedImage(null);
    setSelectedVideo(null);
    invoke('set_anti_touch_lock', { locked: true }).catch(() => {});
    invoke('toggle_pin', { pinned: false }).catch(() => {});
    invoke('close_drawer').catch(() => {});
    if (showFeedback) showToast('防误触已开启，抽屉保持锁定');

};

export const handleDrawerCardWheelImpl = (ctx: Pick<appLifecycleActionContext, 'setCardMediaHeight' | 'setCardWidth'>, event: React.WheelEvent) => {
  const { setCardMediaHeight, setCardWidth } = ctx;
    if (!event.ctrlKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;

    event.preventDefault();
    event.stopPropagation();

    const factor = clamp(Math.exp(-event.deltaY * 0.0012), 0.88, 1.14);
    setCardWidth(previous => Math.round(clamp(previous * factor, 100, 800)));
    setCardMediaHeight(previous => Math.round(clamp(previous * factor, 40, 600)));

};

export const takeDrawerUndoSnapshotImpl = (ctx: Pick<appLifecycleActionContext, 'activeFolderIdStateRef' | 'activeTabRef' | 'foldersRef' | 'itemsRef'>, label: string, options: { shareImmutableItems?: boolean } = {}): DrawerUndoSnapshot => {
  const { activeFolderIdStateRef, activeTabRef, foldersRef, itemsRef } = ctx;
    const openFloatingNoteLabels = readOpenFloatingNoteLabels();
    return {
      // Generated media only adds immutable records. Sharing those existing records
      // keeps the completion path from cloning the entire drawer on the UI thread;
      // restoreDrawerUndoSnapshot still clones them before putting them back in state.
      items: options.shareImmutableItems
        ? itemsRef.current.slice()
        : cloneDrawerValue(itemsRef.current.map(stripHeavyDataThumbnail)),
      folders: options.shareImmutableItems
        ? foldersRef.current.map(folder => ({ ...folder }))
        : cloneDrawerValue(foldersRef.current),
      activeFolderId: activeFolderIdStateRef.current,
      activeTab: activeTabRef.current,
      openFloatingNoteLabels: cloneDrawerValue(openFloatingNoteLabels),
      floatingNotes: openFloatingNoteLabels
        .map(noteLabel => {
          const snapshot = readFloatingNoteSnapshot(noteLabel);
          return snapshot ? { label: noteLabel, snapshot: cloneDrawerValue(compactFloatingNoteSnapshot(snapshot)) } : null;
        })
        .filter((entry): entry is { label: string; snapshot: FloatingNoteSnapshot } => !!entry),
      label,
      createdAt: Date.now(),
    };

};

export const pushDrawerUndoSnapshotImpl = (ctx: Pick<appLifecycleActionContext, 'DRAWER_UNDO_LIMIT' | 'drawerUndoRestoringRef' | 'drawerUndoStackRef' | 'takeDrawerUndoSnapshot'>, label: string, options: { shareImmutableItems?: boolean } = {}) => {
  const { DRAWER_UNDO_LIMIT, drawerUndoRestoringRef, drawerUndoStackRef, takeDrawerUndoSnapshot } = ctx;
    if (drawerUndoRestoringRef.current) return;
    drawerUndoStackRef.current = [
      ...drawerUndoStackRef.current,
      takeDrawerUndoSnapshot(label, options),
    ].slice(-DRAWER_UNDO_LIMIT);

};

export const updateDrawerItemsDeferredImpl = (ctx: Pick<appLifecycleActionContext, 'itemsRef' | 'setItems'>, updater: (previous: BufferItem[]) => BufferItem[]) => {
  const { itemsRef, setItems } = ctx;
    const nextItems = updater(itemsRef.current);
    if (nextItems === itemsRef.current) return;
    itemsRef.current = nextItems;
    startTransition(() => {
      // Reapply the pure updater to React's latest snapshot so an urgent drawer
      // edit made while this transition is pending cannot be overwritten.
      setItems(current => updater(current));
    });

};

export const beginFloatingTextUndoImpl = (ctx: Pick<appLifecycleActionContext, 'drawerTextEditUndoIdsRef' | 'floatingTextUndoTimersRef' | 'pushDrawerUndoSnapshot'>, itemId: string, label: string) => {
  const { drawerTextEditUndoIdsRef, floatingTextUndoTimersRef, pushDrawerUndoSnapshot } = ctx;
    if (!itemId) return;
    if (!drawerTextEditUndoIdsRef.current.has(itemId)) {
      pushDrawerUndoSnapshot(label);
      drawerTextEditUndoIdsRef.current.add(itemId);
    }
    const timers = floatingTextUndoTimersRef.current;
    if (timers[itemId]) window.clearTimeout(timers[itemId]);
    timers[itemId] = window.setTimeout(() => {
      delete timers[itemId];
      drawerTextEditUndoIdsRef.current.delete(itemId);
    }, 900);

};

export const restoreDrawerUndoSnapshotImpl = (ctx: Pick<appLifecycleActionContext, 'drawerTextEditUndoIdsRef' | 'drawerUndoRestoringRef' | 'emitFloatingNoteUpdated' | 'floatingTextUndoTimersRef' | 'lastSelectedDrawerItemIdRef' | 'persistFoldersSnapshot' | 'refreshNoteManager' | 'setActiveFolderId' | 'setActiveTab' | 'setConfirmDialog' | 'setFolders' | 'setIsSelectMode' | 'setItems' | 'setSelectedIds' | 'setShowMoveFolderModal'>, snapshot: DrawerUndoSnapshot) => {
  const { drawerTextEditUndoIdsRef, drawerUndoRestoringRef, emitFloatingNoteUpdated, floatingTextUndoTimersRef, lastSelectedDrawerItemIdRef, persistFoldersSnapshot, refreshNoteManager, setActiveFolderId, setActiveTab, setConfirmDialog, setFolders, setIsSelectMode, setItems, setSelectedIds, setShowMoveFolderModal } = ctx;
    drawerUndoRestoringRef.current = true;
    const snapshotLabels = new Set(snapshot.openFloatingNoteLabels);
    readOpenFloatingNoteLabels().forEach(label => {
      if (!snapshotLabels.has(label)) {
        deleteFloatingNoteSnapshot(label);
        void invoke('hide_note_window', { label }).catch(() => {});
      }
    });
    snapshot.floatingNotes.forEach(entry => {
      localStorage.setItem(floatingNoteStorageKey(entry.label), JSON.stringify(entry.snapshot));
      void emitFloatingNoteUpdated(entry.label, entry.snapshot).catch(() => {});
    });
    writeOpenFloatingNoteLabels(snapshot.openFloatingNoteLabels);
    setItems(previous => {
      const restoredItems = cloneDrawerValue(snapshot.items);
      const restoredIds = new Set(restoredItems.map(item => item.id));
      const retainedPreviouslyStoredItems = previous.filter(item => (
        !restoredIds.has(item.id) && item.createdAt <= snapshot.createdAt
      ));
      return [...restoredItems, ...retainedPreviouslyStoredItems];
    });
    const nextFolders = cloneDrawerValue(snapshot.folders);
    setFolders(nextFolders);
    persistFoldersSnapshot(nextFolders);
    setActiveFolderId(snapshot.activeFolderId);
    setActiveTab(snapshot.activeTab);
    setSelectedIds([]);
    setIsSelectMode(false);
    setShowMoveFolderModal(false);
    drawerTextEditUndoIdsRef.current.clear();
    Object.values(floatingTextUndoTimersRef.current).forEach(timer => window.clearTimeout(timer));
    floatingTextUndoTimersRef.current = {};
    setConfirmDialog(prev => ({ ...prev, isOpen: false }));
    lastSelectedDrawerItemIdRef.current = null;
    refreshNoteManager();
    window.setTimeout(() => {
      drawerUndoRestoringRef.current = false;
    }, 0);

};

export const applyFloatingNoteDestroyImpl = (ctx: Pick<appLifecycleActionContext, 'pushDrawerUndoSnapshot' | 'refreshNoteManager' | 'setItems'>, rawPayload: any) => {
  const { pushDrawerUndoSnapshot, refreshNoteManager, setItems } = ctx;
    const payload = rawPayload || {};
    const itemId = typeof payload.itemId === 'string' ? payload.itemId : '';
    const label = typeof payload.label === 'string' ? payload.label : '';
    if (itemId) {
      pushDrawerUndoSnapshot('删除便签卡片');
      setItems(prev => prev.filter(item => item.id !== itemId));
    }
    if (label) {
      deleteFloatingNoteSnapshot(label);
      invoke('hide_note_window', { label }).catch(() => {});
    }
    refreshNoteManager();

};

const isStorageFull = (err: unknown) => err instanceof Error && err.name === 'QuotaExceededError';

const noteErrorMessage = (err: unknown, fallback: string) => {
  if (err instanceof NoteImageSaveError) return err.message;
  if (isStorageFull(err)) return '便签存储空间不足，请在抽屉侧栏删除不需要的便签后重试。';
  if (typeof err === 'string' && err.startsWith('桌面便签')) return err;
  return fallback;
};

// Older versions persisted the full image in each snapshot. Reclaim that space
// on demand without deleting saved notes or overwriting concurrent edits.
const compactSavedImageNotes = async () => {
  for (const label of readOpenFloatingNoteLabels()) {
    const key = floatingNoteStorageKey(label);
    const raw = localStorage.getItem(key);
    const note = readFloatingNoteSnapshot(label);
    if (!raw || note?.type !== 'image') continue;
    try {
      const next = await prepareFloatingNoteImage(note);
      if (next !== note && localStorage.getItem(key) === raw) {
        localStorage.setItem(key, JSON.stringify(next));
      }
    } catch { /* A failed migration must leave the original intact. */ }
  }
};

type NoteWindowContext = Pick<appLifecycleActionContext, 'emitFloatingNoteUpdated' | 'refreshNoteManager' | 'showToast'>;

const showSavedNote = async (ctx: NoteWindowContext, label: string, note: FloatingNoteSnapshot) => {
  const view = readFloatingNoteViewState(note.itemId);
  const key = floatingNoteStorageKey(label);
  const previous = localStorage.getItem(key);
  const prepared = await prepareFloatingNoteImage(note);
  if (localStorage.getItem(key) !== previous) return null;
  const serialized = JSON.stringify(prepared);
  if (previous !== serialized) localStorage.setItem(key, serialized);
  try {
    rememberOpenFloatingNoteLabel(label);
    await invoke('show_note_window', {
      label,
      width: Number(prepared.width ?? view.width ?? (note.type === 'text' ? TEXT_FLOATING_NOTE_SIZES.large.width : 360)),
      height: Number(prepared.height ?? view.height ?? (note.type === 'text' ? TEXT_FLOATING_NOTE_SIZES.large.height : 340)),
      topmost: !!prepared.topmost,
    });
  } catch (error) {
    if (previous && previous !== serialized && localStorage.getItem(key) === serialized) localStorage.setItem(key, previous);
    throw error;
  }
  await ctx.emitFloatingNoteUpdated(label, prepared).catch(() => {});
  ctx.refreshNoteManager();
  return { noteLabel: label, snapshot: prepared };
};

export const focusFloatingNoteImpl = async (ctx: NoteWindowContext, label: string, snapshot?: FloatingNoteSnapshot | null) => {
  try {
    const note = readFloatingNoteSnapshot(label) || snapshot;
    if (!note) {
      ctx.showToast('这个便签内容已丢失');
      ctx.refreshNoteManager();
      return;
    }
    await showSavedNote(ctx, label, note);
  } catch (err) {
    console.error('显示便签失败:', err);
    ctx.showToast(noteErrorMessage(err, '显示便签失败'));
  }
};

export const closeFloatingNoteByLabelImpl = async (ctx: Pick<appLifecycleActionContext, 'pushDrawerUndoSnapshot' | 'refreshNoteManager' | 'showToast'>, label: string) => {
  const { pushDrawerUndoSnapshot, refreshNoteManager, showToast } = ctx;
    try {
      pushDrawerUndoSnapshot('删除便签');
      deleteFloatingNoteSnapshot(label);
      await invoke('hide_note_window', { label }).catch(() => {});
      refreshNoteManager();
      showToast('已删除便签');
    } catch (err) {
      console.error('删除便签失败:', err);
      showToast('删除便签失败');
    }

};

export const createFloatingNoteImpl = async (ctx: Pick<appLifecycleActionContext, 'FLOATING_NOTE_CREATE_LOCK_STORAGE_PREFIX' | 'emitFloatingNoteUpdated' | 'focusFloatingNote' | 'refreshNoteManager' | 'showToast'>, item: BufferItem, options: { topmost?: boolean; x?: number; y?: number; width?: number; height?: number; silent?: boolean } = {}) => {
  const { FLOATING_NOTE_CREATE_LOCK_STORAGE_PREFIX, emitFloatingNoteUpdated, focusFloatingNote, refreshNoteManager, showToast } = ctx;
    let pending: { label: string; id: string } | undefined;
    const lockKey = `${FLOATING_NOTE_CREATE_LOCK_STORAGE_PREFIX}${localLockKeyPart(item.id || item.path || item.url || item.name || 'unknown')}`;
    const lockOwner = acquireTimedLocalLock(lockKey, 1600);
    if (!lockOwner) return null;
    try {
      const findSaved = () => readOpenFloatingNoteLabels()
        .map(label => ({ label, snapshot: readFloatingNoteSnapshot(label) }))
        .find(entry => entry.snapshot?.itemId === item.id);
      const existing = findSaved();
      if (existing?.snapshot) {
        if (item.type !== 'image') {
          await focusFloatingNote(existing.label, existing.snapshot);
          return { noteLabel: existing.label, snapshot: existing.snapshot };
        }
        const saved = existing.snapshot;
        const source = item.path || item.url ? { path: item.path, url: item.url } : {};
        return await showSavedNote(ctx, existing.label, {
          ...saved, ...source, thumbnail: item.thumbnail || saved.thumbnail,
          topmost: options.topmost ?? saved.topmost,
        });
      }

      const nextLabel = () => {
        const labels = readOpenFloatingNoteLabels();
        return FLOATING_NOTE_LABELS.find(label => !labels.includes(label));
      };
      const atLimit = () => showToast(`最多同时保存 ${MAX_FLOATING_NOTE_COUNT} 个桌面便签，请先在抽屉侧栏删除一个`);
      if (!nextLabel()) { atLimit(); return null; }

      const base = await prepareFloatingNoteImage(makeFloatingNoteSnapshot(item), 'new');
      const view = readFloatingNoteViewState(item.id);
      const size = item.type === 'image' && !(options.width && options.height)
        ? fitImageFloatingNoteSize(await readImageAspect({ ...base, width: item.width, height: item.height }))
        : item.type === 'text' ? TEXT_FLOATING_NOTE_SIZES.large : { width: 360, height: 340 };

      // Allocate after all async work so parallel pins cannot overwrite a slot.
      const reserve = () => {
        if (findSaved()) return null;
        const label = nextLabel();
        if (!label) { atLimit(); return null; }
        const snapshot = {
          ...base,
          id: [label, item.id, Date.now()].join('_'),
          zoom: item.type === 'image' ? 1 : Number(view.zoom ?? 1),
          width: Number(options.width ?? view.width ?? size.width),
          height: Number(options.height ?? view.height ?? size.height),
          topmost: !!options.topmost,
        };
        const key = floatingNoteStorageKey(label);
        localStorage.setItem(key, JSON.stringify(snapshot));
        try {
          rememberOpenFloatingNoteLabel(label);
        } catch (error) {
          localStorage.removeItem(key);
          throw error;
        }
        return { label, snapshot };
      };
      let reserved;
      try {
        reserved = reserve();
      } catch (error) {
        if (!isStorageFull(error)) throw error;
        await compactSavedImageNotes();
        reserved = reserve();
      }
      if (!reserved) return null;
      const { label: noteLabel, snapshot } = reserved;
      pending = { label: noteLabel, id: snapshot.id };
      await invoke('show_note_window', {
        label: noteLabel, width: snapshot.width, height: snapshot.height,
        x: options.x, y: options.y, topmost: snapshot.topmost,
      });
      if (readFloatingNoteSnapshot(noteLabel)?.id !== snapshot.id) return null;
      pending = undefined;
      await emitFloatingNoteUpdated(noteLabel, snapshot).catch(() => {});
      refreshNoteManager();
      if (!options.silent) showToast('已打开桌面便签');
      return { noteLabel, snapshot };
    } catch (err) {
      console.error('打开桌面便签失败:', err);
      if (pending && readFloatingNoteSnapshot(pending.label)?.id === pending.id) {
        deleteFloatingNoteSnapshot(pending.label);
        await invoke('hide_note_window', { label: pending.label }).catch(() => {});
      }
      refreshNoteManager();
      showToast(noteErrorMessage(err, '打开桌面便签失败'));
      return null;
    } finally {
      window.setTimeout(() => {
        releaseTimedLocalLock(lockKey, lockOwner);
      }, 350);
    }

};

export const createBlankFloatingNoteImpl = async (ctx: Pick<appLifecycleActionContext, 'BLANK_NOTE_CREATE_LOCK_STORAGE_KEY' | 'activeFolderId' | 'blankFloatingNoteCreateLockRef' | 'createAssetId' | 'createFloatingNote' | 'lastBlankFloatingNoteCreatedAtRef' | 'pushDrawerUndoSnapshot' | 'setIsCreatingBlankNote' | 'setItems' | 'setQuickRailMode'>) => {
  const { BLANK_NOTE_CREATE_LOCK_STORAGE_KEY, activeFolderId, blankFloatingNoteCreateLockRef, createAssetId, createFloatingNote, lastBlankFloatingNoteCreatedAtRef, pushDrawerUndoSnapshot, setIsCreatingBlankNote, setItems, setQuickRailMode } = ctx;
    const now = Date.now();
    if (blankFloatingNoteCreateLockRef.current || now - lastBlankFloatingNoteCreatedAtRef.current < 700) return;
    const lockOwner = acquireTimedLocalLock(BLANK_NOTE_CREATE_LOCK_STORAGE_KEY, 1200);
    if (!lockOwner) return;
    blankFloatingNoteCreateLockRef.current = true;
    lastBlankFloatingNoteCreatedAtRef.current = now;
    setIsCreatingBlankNote(true);

    try {
      const item: BufferItem = {
        id: `blank_note_${createAssetId()}`,
        type: 'text',
        content: '',
        name: '新便签',
        remark: '新便签',
        remarks: ['新便签'],
        createdAt: now,
        folderId: activeFolderId !== 'all' ? activeFolderId : undefined,
      };

      pushDrawerUndoSnapshot('新增便签');
      setItems(prev => [item, ...prev]);
      setQuickRailMode('notes');
      const created = await createFloatingNote(item);
      if (!created) {
        setItems(prev => prev.filter(existing => existing.id !== item.id));
      }
    } finally {
      window.setTimeout(() => {
        blankFloatingNoteCreateLockRef.current = false;
        setIsCreatingBlankNote(false);
        releaseTimedLocalLock(BLANK_NOTE_CREATE_LOCK_STORAGE_KEY, lockOwner);
      }, 250);
    }

};

export const refreshLicenseStatusImpl = async (ctx: Pick<appLifecycleActionContext, 'formatLicenseCommandError' | 'setIsLicenseLoading' | 'setLicenseStatus' | 'showToast'>, silent: boolean = false) => {
  const { formatLicenseCommandError, setIsLicenseLoading, setLicenseStatus, showToast } = ctx;
    setIsLicenseLoading(true);
    try {
      const nextStatus = await invoke<LicenseStatus>('get_license_status');
      setLicenseStatus(nextStatus);
      if (!silent) showToast('授权状态已刷新');
    } catch (err) {
      console.error('读取授权状态失败:', err);
      if (!silent) showToast(formatLicenseCommandError(err));
    } finally {
      setIsLicenseLoading(false);
    }

};

export const getLatestFileCacheDirImpl = async (ctx: Pick<appLifecycleActionContext, 'setWebImageCacheDir' | 'webImageCacheDirRef'>) => {
  const { setWebImageCacheDir, webImageCacheDirRef } = ctx;
    const localValue = (
      webImageCacheDirRef.current ||
      localStorage.getItem('drawer_web_image_cache_dir') ||
      ''
    ).trim();
    if (localValue) return localValue;

    try {
      const dir = await invoke<string>('get_web_image_cache_dir');
      if (dir) {
        setWebImageCacheDir(dir);
        webImageCacheDirRef.current = dir;
        localStorage.setItem('drawer_web_image_cache_dir', dir);
        return dir;
      }
    } catch (_) {}

    return '';

};

export const requestEmailCodeImpl = async (ctx: Pick<appLifecycleActionContext, 'formatLicenseCommandError' | 'registrationEmail' | 'setEmailChallengeId' | 'setEmailRegistrationError' | 'setEmailVerificationCode' | 'setIsEmailCodeSending' | 'setRegistrationEmail' | 'showToast'>) => {
  const { formatLicenseCommandError, registrationEmail, setEmailChallengeId, setEmailRegistrationError, setEmailVerificationCode, setIsEmailCodeSending, setRegistrationEmail, showToast } = ctx;
    const email = registrationEmail.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setEmailRegistrationError('请输入有效的邮箱地址');
      return;
    }

    try {
      setIsEmailCodeSending(true);
      setEmailRegistrationError('');
      const challenge = await invoke<EmailCodeChallenge>('request_email_verification', { email });
      setRegistrationEmail(email);
      setEmailChallengeId(challenge.challengeId);
      setEmailVerificationCode('');
      showToast('验证码已发送，请检查邮箱');
    } catch (err) {
      console.error('发送邮箱验证码失败:', err);
      setEmailRegistrationError(formatLicenseCommandError(err));
    } finally {
      setIsEmailCodeSending(false);
    }

};

export const refreshCloudAccountImpl = async (ctx: Pick<appLifecycleActionContext, 'cloudAccountRefreshFlightRef' | 'formatLicenseCommandError' | 'refreshLicenseStatus' | 'setCloudAccount' | 'setCloudAccountSyncError' | 'setIsCloudAccountLoading' | 'showToast'>, silent: boolean = false) => {
  const { cloudAccountRefreshFlightRef, formatLicenseCommandError, refreshLicenseStatus, setCloudAccount, setCloudAccountSyncError, setIsCloudAccountLoading, showToast } = ctx;
    if (!cloudAccountRefreshFlightRef.current) {
      const flight = createSingleFlight<CloudAccountSummary>(async () => {
        setIsCloudAccountLoading(true);
        setCloudAccountSyncError(null);
        try {
          const account = await invoke<CloudAccountSummary>('get_cloud_account');
          if (cloudAccountRefreshFlightRef.current !== flight) throw new Error('账号已切换');
          setCloudAccount(account);
          writeCachedCloudAccount(account);
          await refreshLicenseStatus(true);
          return account;
        } catch (err) {
          if (cloudAccountRefreshFlightRef.current !== flight) throw err;
          const message = formatLicenseCommandError(err);
          setCloudAccountSyncError(message);
          console.error('读取云端账户失败，保留最近一次成功钱包数据:', err);
          throw err;
        } finally {
          if (cloudAccountRefreshFlightRef.current === flight) setIsCloudAccountLoading(false);
        }
      });
      cloudAccountRefreshFlightRef.current = flight;
    }
    try {
      const account = await cloudAccountRefreshFlightRef.current();
      if (!silent) showToast('账户余额已刷新');
      return account;
    } catch (err) {
      if (!silent) showToast(formatLicenseCommandError(err));
      throw err;
    }

};

export const confirmCloudAccountLogoutImpl = (ctx: Pick<appLifecycleActionContext, 'canvasAgent' | 'closeConfirmDialog' | 'cloudAccountRefreshFlightRef' | 'formatLicenseCommandError' | 'isCloudAccountLoggingOut' | 'setCanvasAiCloudImageModels' | 'setCloudAccount' | 'setConfirmDialog' | 'setCreditRedemptionCode' | 'setCreditRedemptionError' | 'setEmailChallengeId' | 'setEmailRegistrationError' | 'setEmailVerificationCode' | 'setIsCloudAccountLoading' | 'setIsCloudAccountLoggingOut' | 'setLicenseStatus' | 'setRegistrationDisplayName' | 'setRegistrationEmail' | 'setShowCreditUsage' | 'showToast'>) => {
  const { canvasAgent, closeConfirmDialog, formatLicenseCommandError, isCloudAccountLoggingOut, setCanvasAiCloudImageModels, setCloudAccount, setConfirmDialog, setCreditRedemptionCode, setCreditRedemptionError, setEmailChallengeId, setEmailRegistrationError, setEmailVerificationCode, setIsCloudAccountLoggingOut, setLicenseStatus, setRegistrationDisplayName, setRegistrationEmail, setShowCreditUsage, showToast } = ctx;
    if (isCloudAccountLoggingOut) return;
    setConfirmDialog({
      isOpen: true,
      title: '退出登录？',
      message: '退出后会移除本机保存的账户授权，并返回登录界面。抽屉中的素材和本地设置不会被删除。',
      onConfirm: () => {},
      actions: [
        {
          label: '退出登录',
          tone: 'danger',
          onClick: async () => {
            closeConfirmDialog();
            setIsCloudAccountLoggingOut(true);
            try {
              const nextStatus = await invoke<LicenseStatus>('remove_license');
              ctx.cloudAccountRefreshFlightRef.current = null;
              ctx.setIsCloudAccountLoading(false);
              setLicenseStatus(nextStatus);
              setCloudAccount(null);
              clearCachedCloudAccount();
              invalidateCatalogRefreshOwner(setCanvasAiCloudImageModels);
              clearCachedAiCatalog();
              setCanvasAiCloudImageModels(null);
              setRegistrationEmail('');
              setRegistrationDisplayName('');
              setEmailVerificationCode('');
              setEmailChallengeId('');
              setEmailRegistrationError('');
              setCreditRedemptionCode('');
              setCreditRedemptionError('');
              setShowCreditUsage(false);
              await canvasAgent.refreshSettings().catch(() => {});
              showToast('已退出登录');
            } catch (err) {
              console.error('退出账户失败:', err);
              showToast(`退出登录失败：${formatLicenseCommandError(err)}`);
            } finally {
              setIsCloudAccountLoggingOut(false);
            }
          },
        },
      ],
    });

};

export const redeemCloudCreditsImpl = async (ctx: Pick<appLifecycleActionContext, 'creditRedemptionCode' | 'formatLicenseCommandError' | 'setCloudAccount' | 'setCreditRedemptionCode' | 'setCreditRedemptionError' | 'setIsRedeemingCredits' | 'showToast'>) => {
  const { creditRedemptionCode, formatLicenseCommandError, setCloudAccount, setCreditRedemptionCode, setCreditRedemptionError, setIsRedeemingCredits, showToast } = ctx;
    const code = creditRedemptionCode.trim();
    if (code.length < 10) {
      setCreditRedemptionError('请输入有效的额度兑换码');
      return;
    }
    try {
      setIsRedeemingCredits(true);
      setCreditRedemptionError('');
      const result = await invoke<CreditRedemptionResult>('redeem_credit_code', { code });
      setCloudAccount(result.account);
      setCreditRedemptionCode('');
      showToast(`兑换成功，已增加 ${formatCreditAmount(result.redeemedCredits)} 额度`);
    } catch (err) {
      console.error('兑换额度失败:', err);
      setCreditRedemptionError(formatLicenseCommandError(err));
    } finally {
      setIsRedeemingCredits(false);
    }

};

export const verifyEmailAccountImpl = async (ctx: Pick<appLifecycleActionContext, 'cloudAccountRefreshFlightRef' | 'setCloudAccount' | 'emailChallengeId' | 'emailVerificationCode' | 'formatLicenseCommandError' | 'refreshCloudAccount' | 'registrationDisplayName' | 'registrationEmail' | 'setEmailChallengeId' | 'setEmailRegistrationError' | 'setEmailVerificationCode' | 'setIsEmailVerifying' | 'setLicenseStatus' | 'showToast'> & { registrationInviteCode: string }) => {
  const { emailChallengeId, emailVerificationCode, formatLicenseCommandError, refreshCloudAccount, registrationDisplayName, registrationEmail, registrationInviteCode, setEmailChallengeId, setEmailRegistrationError, setEmailVerificationCode, setIsEmailVerifying, setLicenseStatus, showToast } = ctx;
    const email = registrationEmail.trim().toLowerCase();
    const displayName = registrationDisplayName.trim();
    const code = emailVerificationCode.trim();
    if (!emailChallengeId) {
      setEmailRegistrationError('请先获取邮箱验证码');
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setEmailRegistrationError('请输入 6 位数字验证码');
      return;
    }
    if (displayName && (Array.from(displayName).length < 2 || Array.from(displayName).length > 32)) {
      setEmailRegistrationError('用户名需要填写 2 到 32 个字符');
      return;
    }

    try {
      setIsEmailVerifying(true);
      setEmailRegistrationError('');
      const nextStatus = await invoke<LicenseStatus>('verify_email_registration', {
        email,
        challengeId: emailChallengeId,
        code,
        displayName: displayName || null,
        inviteCode: registrationInviteCode.trim() || null,
      });
      ctx.cloudAccountRefreshFlightRef.current = null;
      clearCachedCloudAccount();
      ctx.setCloudAccount(null);
      setLicenseStatus(nextStatus);
      setEmailVerificationCode('');
      setEmailChallengeId('');
      await refreshCloudAccount(true);
      showToast('邮箱验证成功，高级版授权已同步');
    } catch (err) {
      console.error('邮箱注册或登录失败:', err);
      setEmailRegistrationError(formatLicenseCommandError(err));
    } finally {
      setIsEmailVerifying(false);
    }

};

export async function loginEnterpriseAccountImpl(ctx: Pick<appLifecycleActionContext,
  'cloudAccountRefreshFlightRef' | 'formatLicenseCommandError' | 'refreshCloudAccount' | 'setCloudAccount'
  | 'setEmailChallengeId' | 'setEmailRegistrationError' | 'setEmailVerificationCode' | 'setIsEmailVerifying'
  | 'setLicenseStatus' | 'showToast'>, username: string, password: string) {
  const name = username.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/.test(name)) {
    ctx.setEmailRegistrationError('请输入 3–32 位账号，以英文字母或数字开头，可含点、下划线或短横线。');
    return;
  }
  if (password.length < 8 || password.length > 128 || !password.trim()) {
    ctx.setEmailRegistrationError('密码需要 8–128 位，不能全为空白。');
    return;
  }
  ctx.setIsEmailVerifying(true);
  ctx.setEmailRegistrationError('');
  try {
    const status = await invoke<LicenseStatus>('login_enterprise_account', { username: name.toLowerCase(), password });
    // A startup refresh for a previous identity must not populate the new session's balance.
    ctx.cloudAccountRefreshFlightRef.current = null;
    clearCachedCloudAccount();
    ctx.setCloudAccount(null);
    ctx.setLicenseStatus(status);
    ctx.setEmailChallengeId('');
    ctx.setEmailVerificationCode('');
    try {
      await ctx.refreshCloudAccount(true);
      ctx.showToast('子账号登录成功');
    } catch {
      ctx.showToast('已登录，暂时无法同步额度，请稍后刷新');
    }
  } catch (error) {
    // Let the native login command supply a sanitized message. Never log the credentials.
    const message = ctx.formatLicenseCommandError(error);
    ctx.setEmailRegistrationError(message.includes(password) ? '子账号登录失败，请稍后重试' : message);
  } finally {
    ctx.setIsEmailVerifying(false);
  }
}

export const chooseWebImageCacheDirImpl = async (ctx: Pick<appLifecycleActionContext, 'setWebImageCacheDir' | 'showToast' | 'webImageCacheDirRef'>) => {
  const { setWebImageCacheDir, showToast, webImageCacheDirRef } = ctx;
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: '选择文件缓存文件夹',
      });
      if (typeof selected !== 'string') return;

      const savedDir = await invoke<string>('set_web_image_cache_dir', { dir: selected });
      setWebImageCacheDir(savedDir);
      webImageCacheDirRef.current = savedDir;
      localStorage.setItem('drawer_web_image_cache_dir', savedDir);
      showToast('文件缓存路径已更新');
    } catch (err) {
      console.error('设置文件缓存路径失败:', err);
      showToast('缓存路径设置失败');
    }

};

export const resetWebImageCacheDirImpl = async (ctx: Pick<appLifecycleActionContext, 'setWebImageCacheDir' | 'showToast' | 'webImageCacheDirRef'>) => {
  const { setWebImageCacheDir, showToast, webImageCacheDirRef } = ctx;
    try {
      const savedDir = await invoke<string>('set_web_image_cache_dir', { dir: '' });
      setWebImageCacheDir(savedDir);
      webImageCacheDirRef.current = savedDir;
      localStorage.setItem('drawer_web_image_cache_dir', savedDir);
      showToast('已恢复默认缓存路径');
    } catch (err) {
      console.error('恢复默认缓存路径失败:', err);
      showToast('恢复默认路径失败');
    }

};

export const getCanvasAiUnifiedImageModelValueImpl = (ctx: Pick<appLifecycleActionContext, 'canvasAiCloudImageModels' | 'canvasAiUnifiedImageModelOptions'>, provider: CanvasAiProvider, model: string, providerChannelId?: string) => {
  const { canvasAiCloudImageModels, canvasAiUnifiedImageModelOptions } = ctx;
    const parsedOptions = canvasAiUnifiedImageModelOptions.map(option => ({
      option,
      choice: parseCanvasAiModelChoiceValue(option.value),
    }));
    // A provider can expose the same upstream model id from multiple channels
    // that are intentionally mapped to different public SKUs. In that case the
    // channel-specific route is more precise than treating the id as canonical.
    const matchingRouteOption = parsedOptions.find(({ choice }) => (
      choice?.providerCandidates?.some(candidate => (
        candidate.provider === provider
        && candidate.model === model
        && (!providerChannelId || candidate.providerChannelId === providerChannelId)
      ))
    ));
    if (matchingRouteOption) return matchingRouteOption.option.value;
    const matchingCanonicalOption = parsedOptions.find(({ choice }) => {
      if (!choice) return false;
      return choice.model === model
        || choice.providerCandidates?.some(candidate => candidate.canonicalModelId === model);
    });
    if (matchingCanonicalOption) return matchingCanonicalOption.option.value;
    const channel = providerChannelId
      ? canvasAiCloudImageModels?.channels?.find(item => item.id === providerChannelId)
      : undefined;
    const rawPublicName = getCanvasAiPublicImageModelVariantName(
      provider,
      model,
      channel?.capabilities,
      channel?.name,
    );
    const publicName = rawPublicName === 'GPT Image 2 H' ? 'GPT Image 2' : rawPublicName;
    const matchingOption = canvasAiUnifiedImageModelOptions.find(option => option.label === publicName);
    return matchingOption?.value
      || canvasAiModelChoiceValue('wallet', provider, model, providerChannelId);

};
