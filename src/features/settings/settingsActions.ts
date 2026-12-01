// MODEL_CATALOG_STABILITY_PATCH_V1
import { beginCatalogRefresh, isCurrentCatalogRefresh, cancelCatalogRefresh } from '../modelCatalogRefresh';
import { invoke } from '@tauri-apps/api/core';
import React from 'react';
import { Folder } from '../../types';
import type { FolderContextMenuState } from '../../types/drawer';
import type { CloudImageModelsResult } from '../../types/license';
import type { LocalVisionModelDownloadState,LocalVisionModelStatusPayload } from '../../types/webImageCollector';
import { getCanvasAiDefaultModel } from '../../utils/canvasAiConfig';
import { NEW_API_SEEDANCE_2_FAST_MODEL,NEW_API_SEEDANCE_2_MODEL,NEW_API_VIDEO_MODEL_DEFAULT,NEW_API_VIDEO_MODEL_OPTIONS,XAIS_CHAT_VIDEO_MODEL_DEFAULT,getCanvasAiVideoModelOptionValue,normalizeXaisImage2Model } from '../canvasAiImage';
import { type CanvasAiProvider,type CanvasImageItem } from '../canvasModel';
import { getCachedAiCatalog } from '../aiModelCapabilities';
import { refreshWalletMediaCatalog } from '../walletMediaCatalog';
import { clamp } from '../common';

type settingsActionContext = {
  showToast: (message: string) => void;
  canvasAiUsesCloudImageModels: boolean;
  effectiveCanvasAiProvider: CanvasAiProvider;
  canvasAiModelRefreshSignatureRef: React.RefObject<string>;
  setIsRefreshingCanvasAiOpenAiModels: React.Dispatch<React.SetStateAction<boolean>>;
  setCanvasAiOpenAiModelError: React.Dispatch<React.SetStateAction<string>>;
  setCanvasAiCloudImageModels: React.Dispatch<React.SetStateAction<CloudImageModelsResult | null>>;
  updateCanvasItemsImmediate: (updater: (prev: CanvasImageItem[]) => CanvasImageItem[]) => CanvasImageItem[];
  localVisionModelDownloadStartedRef: React.RefObject<boolean>;
  localVisionModelReadyNotifiedRef: React.RefObject<boolean>;
  setLocalVisionModelLastError: React.Dispatch<React.SetStateAction<string>>;
  setIsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  drawerWidthRef: React.RefObject<number>;
  drawerHeightRef: React.RefObject<number>;
  localVisionModelPreparingRef: React.RefObject<boolean>;
  setLocalVisionModelDownload: React.Dispatch<React.SetStateAction<LocalVisionModelDownloadState>>;
  localVisionModelReadyRef: React.RefObject<boolean>;
  announceLocalVisionModelReady: (options?: { force?: boolean; }) => void;
  getStoredLocalVisionModel: () => string;
  setIsLocalVisionModelChecking: React.Dispatch<React.SetStateAction<boolean>>;
  showLocalVisionModelError: (err: unknown, options?: { silent?: boolean; }) => void;
  localVisionModelEnsurePromiseRef: React.RefObject<Promise<void> | null>;
  isInstallingOllama: boolean;
  setIsInstallingOllama: React.Dispatch<React.SetStateAction<boolean>>;
  ensureLocalVisionModel: (options?: { silent?: boolean; toast?: boolean; notifyReady?: boolean; }) => Promise<void>;
  foldersRef: React.RefObject<Folder[]>;
  setShowTextInput: React.Dispatch<React.SetStateAction<boolean>>;
  setIsSearchActive: React.Dispatch<React.SetStateAction<boolean>>;
  setShowSettings: React.Dispatch<React.SetStateAction<boolean>>;
  setShowFolderModal: React.Dispatch<React.SetStateAction<boolean>>;
  setNewFolderParentId: React.Dispatch<React.SetStateAction<string | null>>;
  setNewFolderName: React.Dispatch<React.SetStateAction<string>>;
  setFolderContextMenu: React.Dispatch<React.SetStateAction<FolderContextMenuState | null>>;
  setShowMoveExistingFolderModal: React.Dispatch<React.SetStateAction<boolean>>;
  isSearchActive: boolean;
  activateSearch: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>;
  isDrawerWorkbenchMode: boolean;
  setIsDrawerWorkbenchMode: React.Dispatch<React.SetStateAction<boolean>>;
  closeTimerRef: React.RefObject<any>;
  idleAutoCloseTimerRef: React.RefObject<any>;
  isPointerInsideDrawerRef: React.RefObject<boolean>;
  isPinnedRef: React.RefObject<boolean>;
  setIsPinned: React.Dispatch<React.SetStateAction<boolean>>;
  setDrawerState: React.Dispatch<React.SetStateAction<"closed" | "pre_open" | "open" | "closing">>;
  isAutoStartChanging: boolean;
  isAutoStart: boolean;
  setIsAutoStartChanging: React.Dispatch<React.SetStateAction<boolean>>;
  setIsAutoStart: React.Dispatch<React.SetStateAction<boolean>>;
};

export const getCanvasAiResolvedModelImpl = (ctx: Record<never, never>, provider: CanvasAiProvider, model?: string | null, mediaType: 'image' | 'video' = 'image') => {
  const {  } = ctx;
    const trimmed = String(model || '').trim();
    if (provider === 'xais-chat' && mediaType === 'video') {
      // Keep the public model selected in the node. XAIS only advertises
      // Seedance, but forcing every video node to the XAIS default here made
      // a Kling/Veo selection silently turn back into Seedance.
      return getCanvasAiVideoModelOptionValue(trimmed || XAIS_CHAT_VIDEO_MODEL_DEFAULT);
    }
    if (provider === 'xais-chat' && mediaType === 'image') {
      return normalizeXaisImage2Model(trimmed || getCanvasAiDefaultModel(provider, mediaType));
    }
    if (provider === 'new-api' && mediaType === 'image') {
      return trimmed || getCanvasAiDefaultModel(provider, mediaType);
    }
    if (provider === 'new-api' && mediaType === 'video') {
      const publicModel = getCanvasAiVideoModelOptionValue(trimmed);
      const resolvedModel = publicModel === 'seedance2'
        ? NEW_API_SEEDANCE_2_MODEL
        : publicModel === 'seedance2fast'
          ? NEW_API_SEEDANCE_2_FAST_MODEL
          : publicModel;
      return NEW_API_VIDEO_MODEL_OPTIONS.some(option => (
        option.value === publicModel
        || option.value === resolvedModel
      ))
        ? resolvedModel
        : NEW_API_VIDEO_MODEL_DEFAULT;
    }
    return trimmed || getCanvasAiDefaultModel(provider, mediaType);

};

export const refreshCanvasAiOpenAiModelsImpl = async (ctx: Pick<settingsActionContext,
  'canvasAiUsesCloudImageModels' | 'effectiveCanvasAiProvider' | 'canvasAiModelRefreshSignatureRef' |
  'setCanvasAiCloudImageModels' | 'setCanvasAiOpenAiModelError' | 'setIsRefreshingCanvasAiOpenAiModels' |
  'showToast' | 'updateCanvasItemsImmediate'>, silent = false) => {
  if (!ctx.canvasAiUsesCloudImageModels) return;
  const ticket = beginCatalogRefresh(ctx.setCanvasAiCloudImageModels);
  const loading = beginCatalogRefresh(ctx.setIsRefreshingCanvasAiOpenAiModels);
  ctx.canvasAiModelRefreshSignatureRef.current = ctx.effectiveCanvasAiProvider + '/wallet';
  ctx.setIsRefreshingCanvasAiOpenAiModels(true);
  ctx.setCanvasAiOpenAiModelError('');
  try {
    await refreshWalletMediaCatalog({
      provider: ctx.effectiveCanvasAiProvider,
      setCatalog: ctx.setCanvasAiCloudImageModels,
      updateItems: ctx.updateCanvasItemsImmediate,
    }, ticket);
    if (!silent && isCurrentCatalogRefresh(ticket)) ctx.showToast('已刷新钱包模型列表');
  } catch (error) {
    if (!isCurrentCatalogRefresh(ticket)) return;
    ctx.setCanvasAiCloudImageModels(current => current || getCachedAiCatalog());
    ctx.setCanvasAiOpenAiModelError(String(error));
    if (!silent) ctx.showToast('刷新钱包模型列表失败');
  } finally {
    if (isCurrentCatalogRefresh(loading)) {
      ctx.setIsRefreshingCanvasAiOpenAiModels(false);
      cancelCatalogRefresh(loading);
    }
  }
};

export const announceLocalVisionModelReadyImpl = (ctx: Pick<settingsActionContext, 'drawerHeightRef' | 'drawerWidthRef' | 'localVisionModelDownloadStartedRef' | 'localVisionModelReadyNotifiedRef' | 'setIsOpen' | 'setLocalVisionModelLastError' | 'showToast'>, options: { force?: boolean } = {}) => {
  const { drawerHeightRef, drawerWidthRef, localVisionModelDownloadStartedRef, localVisionModelReadyNotifiedRef, setIsOpen, setLocalVisionModelLastError, showToast } = ctx;
    if ((!options.force && !localVisionModelDownloadStartedRef.current) || localVisionModelReadyNotifiedRef.current) return;
    localVisionModelReadyNotifiedRef.current = true;
    const message = '本地视觉模型已就绪';
    setLocalVisionModelLastError('');
    showToast(message);
    void invoke('show_system_notification', {
      title: '本地大模型已下载完成',
      body: '本地视觉模型已就绪。',
    }).catch((err) => console.warn('本地大模型完成通知发送失败:', err));
    setIsOpen(true);
    void invoke('open_drawer', {
      width: drawerWidthRef.current,
      height: drawerHeightRef.current,
    }).catch((err) => console.warn('本地大模型完成后打开抽屉失败:', err));

};

export const handleLocalVisionModelProgressImpl = (ctx: Pick<settingsActionContext, 'announceLocalVisionModelReady' | 'localVisionModelDownloadStartedRef' | 'localVisionModelPreparingRef' | 'localVisionModelReadyRef' | 'setLocalVisionModelDownload' | 'setLocalVisionModelLastError'>, progress: { stage?: string; message: string; progress?: number }) => {
  const { announceLocalVisionModelReady, localVisionModelDownloadStartedRef, localVisionModelPreparingRef, localVisionModelReadyRef, setLocalVisionModelDownload, setLocalVisionModelLastError } = ctx;
    const message = progress.message || '正在准备本地大模型';
    if (progress.stage === 'downloading' || /下载|拉取/.test(message)) {
      localVisionModelPreparingRef.current = true;
      localVisionModelDownloadStartedRef.current = true;
      setLocalVisionModelLastError('');
    }
    if (progress.stage === 'checking' || progress.stage === 'starting' || progress.stage === 'installing') {
      localVisionModelPreparingRef.current = true;
      setLocalVisionModelLastError('');
    }
    if (/正在识别/.test(message)) {
      return;
    }
    const hasProgress = Number.isFinite(progress.progress);
    const isReady = /已就绪|已下载完成/.test(message);
    setLocalVisionModelDownload(prev => {
      const isDownloading = progress.stage === 'downloading' || /下载|拉取/.test(message);
      const value = hasProgress
        ? clamp(Number(progress.progress), 0, 100)
        : (prev.visible ? prev.progress : 3);
      return {
        visible: isDownloading && !isReady,
        message,
        progress: isReady ? 100 : value,
        phase: isReady ? 'ready' : isDownloading ? 'downloading' : progress.stage === 'installing' ? 'loading' : 'loading',
        startedAt: isReady ? prev.startedAt : (prev.visible && prev.startedAt ? prev.startedAt : Date.now()),
        updatedAt: Date.now(),
      };
    });
    if (isReady) {
      localVisionModelReadyRef.current = true;
      localVisionModelPreparingRef.current = false;
      setLocalVisionModelLastError('');
      announceLocalVisionModelReady();
      window.setTimeout(() => {
        setLocalVisionModelDownload(prev => prev.phase === 'ready' ? { ...prev, visible: false, startedAt: undefined, updatedAt: Date.now() } : prev);
      }, 900);
    }

};

export const showLocalVisionModelErrorImpl = (ctx: Pick<settingsActionContext, 'localVisionModelPreparingRef' | 'localVisionModelReadyRef' | 'setLocalVisionModelDownload' | 'setLocalVisionModelLastError'>, err: unknown, options: { silent?: boolean } = {}) => {
  const { localVisionModelPreparingRef, localVisionModelReadyRef, setLocalVisionModelDownload, setLocalVisionModelLastError } = ctx;
    const message = `本地大模型不可用：${err instanceof Error ? err.message : String(err || '请检查 Ollama 后重试')}`;
    localVisionModelReadyRef.current = false;
    localVisionModelPreparingRef.current = false;
    setLocalVisionModelLastError(message);
    if (options.silent) {
      setLocalVisionModelDownload(prev => ({ ...prev, visible: false, phase: 'idle', updatedAt: Date.now() }));
      console.warn(message);
      return;
    }
    setLocalVisionModelDownload({
      visible: true,
      message,
      progress: 0,
      phase: 'error',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });
    window.setTimeout(() => {
      setLocalVisionModelDownload(prev => prev.phase === 'error' ? { ...prev, visible: false, startedAt: undefined, updatedAt: Date.now() } : prev);
    }, 5200);

};

export const checkLocalVisionModelStatusImpl = async (ctx: Pick<settingsActionContext, 'getStoredLocalVisionModel' | 'localVisionModelPreparingRef' | 'localVisionModelReadyRef' | 'setIsLocalVisionModelChecking' | 'setLocalVisionModelDownload' | 'setLocalVisionModelLastError' | 'showLocalVisionModelError'>, options: { silent?: boolean } = {}) => {
  const { getStoredLocalVisionModel, localVisionModelPreparingRef, localVisionModelReadyRef, setIsLocalVisionModelChecking, setLocalVisionModelDownload, setLocalVisionModelLastError, showLocalVisionModelError } = ctx;
    const model = getStoredLocalVisionModel();
    setIsLocalVisionModelChecking(true);
    try {
      const status = await invoke<LocalVisionModelStatusPayload>('get_local_vision_model_status', { model });
      const ready = !!status?.ready;
      localVisionModelReadyRef.current = ready;
      localVisionModelPreparingRef.current = false;
      if (ready) {
        setLocalVisionModelLastError('');
        setLocalVisionModelDownload(prev => ({
          ...prev,
          visible: false,
          message: '本地大模型已就绪',
          progress: 100,
          phase: 'ready',
          updatedAt: Date.now(),
        }));
      } else {
        setLocalVisionModelDownload(prev => ({
          ...prev,
          visible: false,
          message: '本地大模型增量包未下载',
          progress: 0,
          phase: 'idle',
          updatedAt: Date.now(),
        }));
      }
      return ready;
    } catch (err) {
      localVisionModelReadyRef.current = false;
      localVisionModelPreparingRef.current = false;
      if (!options.silent) showLocalVisionModelError(err, { silent: true });
      return false;
    } finally {
      setIsLocalVisionModelChecking(false);
    }

};

export const ensureLocalVisionModelImpl = (ctx: Pick<settingsActionContext, 'announceLocalVisionModelReady' | 'getStoredLocalVisionModel' | 'localVisionModelDownloadStartedRef' | 'localVisionModelEnsurePromiseRef' | 'localVisionModelPreparingRef' | 'localVisionModelReadyRef' | 'setLocalVisionModelDownload' | 'setLocalVisionModelLastError' | 'showLocalVisionModelError' | 'showToast'>, options: { silent?: boolean; toast?: boolean; notifyReady?: boolean } = {}) => {
  const { announceLocalVisionModelReady, getStoredLocalVisionModel, localVisionModelDownloadStartedRef, localVisionModelEnsurePromiseRef, localVisionModelPreparingRef, localVisionModelReadyRef, setLocalVisionModelDownload, setLocalVisionModelLastError, showLocalVisionModelError, showToast } = ctx;
    if (localVisionModelReadyRef.current) return Promise.resolve();
    if (localVisionModelEnsurePromiseRef.current) return localVisionModelEnsurePromiseRef.current;

    const model = getStoredLocalVisionModel();
    localVisionModelPreparingRef.current = true;
    setLocalVisionModelLastError('');
    localVisionModelDownloadStartedRef.current = true;
    if (options.toast) showToast('正在下载本地大模型增量包');

    const promise = invoke('ensure_ollama_vision_model', { model })
      .then(() => {
        localVisionModelReadyRef.current = true;
        localVisionModelPreparingRef.current = false;
        setLocalVisionModelLastError('');
        setLocalVisionModelDownload(prev => ({
          ...prev,
          visible: false,
          message: '本地大模型已就绪',
          progress: 100,
          phase: 'ready',
          updatedAt: Date.now(),
        }));
        if (options.notifyReady) announceLocalVisionModelReady({ force: true });
      })
      .catch((err) => {
        showLocalVisionModelError(err, { silent: options.silent ?? true });
        throw err;
      })
      .finally(() => {
        localVisionModelEnsurePromiseRef.current = null;
      });

    localVisionModelEnsurePromiseRef.current = promise;
    return promise;

};

export const installOllamaSilentlyImpl = async (ctx: Pick<settingsActionContext, 'ensureLocalVisionModel' | 'isInstallingOllama' | 'localVisionModelPreparingRef' | 'setIsInstallingOllama' | 'setLocalVisionModelDownload' | 'setLocalVisionModelLastError' | 'showLocalVisionModelError' | 'showToast'>) => {
  const { ensureLocalVisionModel, isInstallingOllama, localVisionModelPreparingRef, setIsInstallingOllama, setLocalVisionModelDownload, setLocalVisionModelLastError, showLocalVisionModelError, showToast } = ctx;
    if (isInstallingOllama) return;
    setIsInstallingOllama(true);
    localVisionModelPreparingRef.current = true;
    setLocalVisionModelLastError('');
    setLocalVisionModelDownload(prev => ({
      ...prev,
      visible: false,
      message: '正在静默安装 Ollama',
      progress: Math.max(prev.progress || 0, 2),
      phase: 'loading',
      updatedAt: Date.now(),
    }));
    showToast('正在静默安装 Ollama');
    try {
      await invoke('install_ollama_silent');
      showToast('Ollama 已安装，开始下载增量包');
      await ensureLocalVisionModel({ silent: false, toast: true, notifyReady: true });
    } catch (err) {
      console.warn('静默安装 Ollama 失败:', err);
      showLocalVisionModelError(err, { silent: false });
      showToast('静默安装失败，可打开下载页手动安装');
    } finally {
      setIsInstallingOllama(false);
    }

};

export const handleOpenFolderModalImpl = (ctx: Pick<settingsActionContext, 'foldersRef' | 'setFolderContextMenu' | 'setIsSearchActive' | 'setNewFolderName' | 'setNewFolderParentId' | 'setShowFolderModal' | 'setShowMoveExistingFolderModal' | 'setShowSettings' | 'setShowTextInput'>, parentId?: string) => {
  const { foldersRef, setFolderContextMenu, setIsSearchActive, setNewFolderName, setNewFolderParentId, setShowFolderModal, setShowMoveExistingFolderModal, setShowSettings, setShowTextInput } = ctx;
    const parent = parentId ? foldersRef.current.find(folder => folder.id === parentId) : null;
    setNewFolderParentId(parent?.id || null);
    setNewFolderName('');
    setShowFolderModal(true);
    setFolderContextMenu(null);
    setShowMoveExistingFolderModal(false);

    setIsSearchActive(false);
    setShowSettings(false);
    setShowTextInput(false);

};

export const toggleSearchImpl = (ctx: Pick<settingsActionContext, 'activateSearch' | 'isSearchActive' | 'searchInputRef' | 'setIsSearchActive' | 'setSearchQuery'>) => {
  const { activateSearch, isSearchActive, searchInputRef, setIsSearchActive, setSearchQuery } = ctx;
    if (!isSearchActive) {
      activateSearch();
      setTimeout(() => searchInputRef.current?.focus(), 100);
    } else {
      setIsSearchActive(false);
      setSearchQuery('');
      searchInputRef.current?.blur();
    }

};

export const toggleDrawerWorkbenchModeImpl = (ctx: Pick<settingsActionContext, 'closeTimerRef' | 'idleAutoCloseTimerRef' | 'isDrawerWorkbenchMode' | 'isPinnedRef' | 'isPointerInsideDrawerRef' | 'setDrawerState' | 'setIsDrawerWorkbenchMode' | 'setIsOpen' | 'setIsPinned' | 'showToast'>) => {
  const { closeTimerRef, idleAutoCloseTimerRef, isDrawerWorkbenchMode, isPinnedRef, isPointerInsideDrawerRef, setDrawerState, setIsDrawerWorkbenchMode, setIsOpen, setIsPinned, showToast } = ctx;
    const next = !isDrawerWorkbenchMode;
    setIsDrawerWorkbenchMode(next);
    if (next) {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (idleAutoCloseTimerRef.current) {
        clearTimeout(idleAutoCloseTimerRef.current);
        idleAutoCloseTimerRef.current = null;
      }
      isPointerInsideDrawerRef.current = true;
      isPinnedRef.current = false;
      setIsPinned(false);
      setIsOpen(true);
      setDrawerState('open');
      invoke('toggle_pin', { pinned: false }).catch(() => {});
    }
    showToast(next ? '已开启抽屉工作台模式' : '已关闭抽屉工作台模式');

};

export const toggleAutoStartSettingImpl = async (ctx: Pick<settingsActionContext, 'isAutoStart' | 'isAutoStartChanging' | 'setIsAutoStart' | 'setIsAutoStartChanging' | 'showToast'>) => {
  const { isAutoStart, isAutoStartChanging, setIsAutoStart, setIsAutoStartChanging, showToast } = ctx;
    if (isAutoStartChanging) return;
    const previous = isAutoStart;
    const next = !isAutoStart;
    setIsAutoStartChanging(true);
    setIsAutoStart(next);
    try {
      await invoke('set_auto_start', { autoStart: next });
      const persisted = await invoke('get_auto_start');
      if (!!persisted !== next) throw new Error('autostart state verification failed');
      setIsAutoStart(!!persisted);
      showToast(next ? '已开启开机自动启动' : '已关闭开机自动启动');
    } catch (err) {
      console.error('设置开机启动失败:', err);
      setIsAutoStart(previous);
      showToast('开机启动设置失败');
    } finally {
      setIsAutoStartChanging(false);
    }

};
