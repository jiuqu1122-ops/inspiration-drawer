import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { version as bundledVersion } from '../../package.json';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { relaunch } from '@tauri-apps/plugin-process';

import type { AppUpdateResult, AppUpdateProgress } from '../types/appUpdate';
import { createAppUpdateStore } from './appUpdateState';
import { getLocalDateKey } from '../features/calendarModel';
import { releaseNotesFor } from '../app/releaseNotes';
import { uiPreferences } from '../utils/uiPreferences';

const APP_UPDATE_PROMPT_SHOWN_DATE_STORAGE_KEY = 'drawer_app_update_prompt_shown_date';
const APP_UPDATE_LAST_AUTOMATIC_CHECK_STORAGE_KEY = 'drawer_app_update_last_automatic_check';
const APP_UPDATE_AUTOMATIC_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;

// Opt-in, build-time only: internal performance installers must not silently
// replace themselves with a public release. Ordinary builds keep existing behavior.
export const isAppUpdateEnabled = () => import.meta.env.VITE_DISABLE_APP_UPDATES !== 'true';

type UseAppUpdateOptions = {
  isMainDrawerWindow: boolean;
  showToast: (message: string) => void;
};

type CheckOptions = { silent?: boolean; hidePromptWhenUpToDate?: boolean };

// The rendered workbench includes system and plugin overrides. Resolve it at
// handoff, since the theme can change while an update downloads.
function installerTheme() {
  const workbench = typeof document !== 'undefined' && document.querySelector('[data-drawer-theme="true"]');
  if (workbench) return workbench.classList.contains('dark') ? 'dark' : 'light';
  const saved = uiPreferences.getItem('theme');
  return saved === 'light' || saved === 'dark' ? saved : undefined;
}

export const formatAppUpdateErrorMessage = (error: unknown) => {
  if (/磁盘空间|保存更新包|更新缓存/.test(String(error))) return '无法保存更新包，请检查磁盘空间和写入权限。';
  if (/校验失败|文件大小不匹配|signature|SHA256/i.test(String(error))) return '更新包校验失败，请重新下载。';
  return '网络错误';
};

export const useAppUpdate = ({ isMainDrawerWindow, showToast }: UseAppUpdateOptions) => {
  const updatesEnabled = isAppUpdateEnabled();
  const shouldShowDailyAppUpdatePrompt = () => {
    if (!isMainDrawerWindow || !updatesEnabled) return false;
    const todayKey = getLocalDateKey(Date.now());
    if (localStorage.getItem(APP_UPDATE_PROMPT_SHOWN_DATE_STORAGE_KEY) === todayKey) return false;
    localStorage.setItem(APP_UPDATE_PROMPT_SHOWN_DATE_STORAGE_KEY, todayKey);
    return true;
  };

  const [updateStore] = useState(createAppUpdateStore);
  const updateAction = useSyncExternalStore(updateStore.subscribe, updateStore.getAction, updateStore.getAction);
  const [appVersion, setAppVersion] = useState(bundledVersion);
  const [isCheckingAppUpdate, setIsCheckingAppUpdate] = useState(false);
  const isCheckingAppUpdateRef = useRef(false);
  const [showAppUpdatePromptArrow, setShowAppUpdatePromptArrow] = useState(shouldShowDailyAppUpdatePrompt);

  useEffect(() => {
    if (!isMainDrawerWindow) return;
    getVersion()
      .then(setAppVersion)
      .catch(err => {
        console.warn('获取应用版本失败:', err);
      });
  }, []);

  const prepareAppUpdate = async (options: CheckOptions, expectedVersion?: string) => {
    if (!isMainDrawerWindow) return;
    if (!updatesEnabled) {
      if (!options.silent) showToast('当前为内部测试包，已关闭在线更新');
      return;
    }
    const current = updateStore.getCurrent();
    // A scheduled check must not hide or replace the release being reviewed.
    if (options.silent && updateStore.getSnapshot()) return;
    if (current?.stage === 'ready' || isCheckingAppUpdateRef.current) {
      if (!options.silent && current) updateStore.show(current);
      return;
    }
    if (!options.silent && !expectedVersion && current?.stage === 'available') {
      updateStore.show(current);
      return;
    }

    isCheckingAppUpdateRef.current = true;
    setIsCheckingAppUpdate(true);
    const progressId = `app-update-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let unlisten: (() => void) | undefined;
    try {
      if (!options.silent) updateStore.show({ stage: 'checking', version: current?.version });
      if (expectedVersion) {
        unlisten = await listen<AppUpdateProgress>('app-update-progress', ({ payload }) => {
          if (payload?.progressId === progressId) updateStore.progress(payload);
        });
      }
      const result = await invoke<AppUpdateResult>('prepare_app_update', {
        progressId,
        checkOnly: !expectedVersion,
        expectedVersion,
        checkTimeoutMs: 8000,
        downloadTimeoutMs: 15 * 60_000,
      });
      if (!result.available) {
        const showNotes = !options.silent && !!updateStore.getSnapshot();
        const sameVersion = result.version.replace(/^v/i, '') === appVersion;
        updateStore.show(showNotes ? {
          stage: 'current', version: appVersion,
          notes: (sameVersion && result.notes?.trim()) || releaseNotesFor(appVersion),
        } : null);
        if (options.hidePromptWhenUpToDate) setShowAppUpdatePromptArrow(false);
        return;
      }
      const reveal = !options.silent && (result.prepared || !!updateStore.getSnapshot());
      if (result.prepared) {
        updateStore.show({ stage: 'ready', version: result.version }, reveal);
      } else {
        updateStore.show({
          stage: 'available', version: result.version, notes: result.notes,
          message: expectedVersion && expectedVersion !== result.version
            ? '可用版本已变更，请查看新的更新内容后再确认下载。' : undefined,
        }, reveal);
      }
      setShowAppUpdatePromptArrow(true);
    } catch (err) {
      if (!options.silent) updateStore.show({ stage: 'error', version: updateStore.getCurrent()?.version, message: formatAppUpdateErrorMessage(err) });
    } finally {
      unlisten?.();
      isCheckingAppUpdateRef.current = false;
      setIsCheckingAppUpdate(false);
    }
  };

  const checkAndInstallAppUpdate = (options: CheckOptions = {}) => prepareAppUpdate(options);

  const confirmUpdateDownload = async (version: string) => {
    const view = updateStore.getSnapshot();
    if (!version || view?.stage !== 'available' || view.version !== version) return;
    await prepareAppUpdate({}, version);
  };

  const restartToUpdate = async (saveWork: () => Promise<void>) => {
    const ready = updateStore.getCurrent();
    if (!updatesEnabled || !isMainDrawerWindow || isCheckingAppUpdateRef.current
      || ready?.stage !== 'ready' || !ready.version) return;
    isCheckingAppUpdateRef.current = true;
    setIsCheckingAppUpdate(true);
    updateStore.show({ stage: 'installing', version: ready.version });
    try {
      try {
        await saveWork();
      } catch {
        updateStore.show({ ...ready, message: '工作未能保存，已暂停重启。请保存后再试。' });
        return;
      }
      // Windows hands off to the signed installer, exits and restarts via /R.
      // Relaunch here only on platforms where installation returns to the app.
      const theme = installerTheme();
      await invoke('install_prepared_app_update', { version: ready.version, ...(theme && { theme }) });
      updateStore.show(null);
      await relaunch().catch(() => showToast('更新已安装，请手动重启应用'));
    } catch {
      updateStore.show({ stage: 'error', version: ready.version, message: '无法安装已下载的更新，请重新检查更新。' });
    } finally {
      isCheckingAppUpdateRef.current = false;
      setIsCheckingAppUpdate(false);
    }
  };

  const dismissUpdate = () => {
    if (updateStore.getCurrent()?.stage === 'current') updateStore.show(null);
    else updateStore.hide();
    // Keep the entry available to reopen a background download.
    setIsCheckingAppUpdate(false);
  };

  useEffect(() => {
    if (!isMainDrawerWindow || !updatesEnabled) return;
    let disposed = false;
    let timer: number | null = null;

    const scheduleNextAutomaticCheck = () => {
      if (disposed) return;
      const stored = Number(localStorage.getItem(APP_UPDATE_LAST_AUTOMATIC_CHECK_STORAGE_KEY));
      const lastCheckedAt = Number.isFinite(stored) && stored > 0 ? stored : 0;
      const elapsed = lastCheckedAt > 0 ? Math.max(0, Date.now() - lastCheckedAt) : 0;
      const delayMs = lastCheckedAt > 0
        ? Math.max(1000, APP_UPDATE_AUTOMATIC_CHECK_INTERVAL_MS - elapsed)
        : 15_000;

      timer = window.setTimeout(async () => {
        if (disposed) return;
        localStorage.setItem(APP_UPDATE_LAST_AUTOMATIC_CHECK_STORAGE_KEY, String(Date.now()));
        await checkAndInstallAppUpdate({ silent: true, hidePromptWhenUpToDate: true });
        scheduleNextAutomaticCheck();
      }, delayMs);
    };

    scheduleNextAutomaticCheck();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  const handleAppUpdatePromptClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void checkAndInstallAppUpdate({ hidePromptWhenUpToDate: true });
  };

  useEffect(() => {
    if (!isMainDrawerWindow) setShowAppUpdatePromptArrow(false);
  }, []);

  return {
    appVersion,
    updateStore,
    updateAction,
    dismissUpdate,
    restartToUpdate,
    confirmUpdateDownload,
    checkAndInstallAppUpdate,
    handleAppUpdatePromptClick,
    isCheckingAppUpdate,
    showAppUpdatePromptArrow,
  };
};
