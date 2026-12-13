import { useEffect, useRef, useState } from 'react';
import { version as bundledVersion } from '../../package.json';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { relaunch } from '@tauri-apps/plugin-process';

import type { AppUpdateInstallResult, AppUpdateProgress } from '../types/appUpdate';
import { getLocalDateKey } from '../features/calendarModel';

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

export const formatAppUpdateErrorMessage = (_error: unknown) => '网络错误';

export const useAppUpdate = ({ isMainDrawerWindow, showToast }: UseAppUpdateOptions) => {
  const updatesEnabled = isAppUpdateEnabled();
  const shouldShowDailyAppUpdatePrompt = () => {
    if (!isMainDrawerWindow || !updatesEnabled) return false;
    const todayKey = getLocalDateKey(Date.now());
    if (localStorage.getItem(APP_UPDATE_PROMPT_SHOWN_DATE_STORAGE_KEY) === todayKey) return false;
    localStorage.setItem(APP_UPDATE_PROMPT_SHOWN_DATE_STORAGE_KEY, todayKey);
    return true;
  };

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

  const checkAndInstallAppUpdate = async (options: { silent?: boolean; hidePromptWhenUpToDate?: boolean } = {}) => {
    if (!isMainDrawerWindow) return;
    if (!updatesEnabled) {
      if (!options.silent) showToast('当前为内部测试包，已关闭在线更新');
      return;
    }
    if (isCheckingAppUpdateRef.current) {
      if (!options.silent) showToast('正在检查更新...');
      return;
    }

    isCheckingAppUpdateRef.current = true;
    setIsCheckingAppUpdate(true);
    const progressId = `app-update-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let unlistenAppUpdateProgress: (() => void) | undefined;
    try {
      if (!options.silent) showToast('正在检查更新...');
      let lastToastAt = 0;
      let lastSource = '';
      unlistenAppUpdateProgress = await listen<AppUpdateProgress>('app-update-progress', (event) => {
        const progress = event.payload;
        if (progress?.progressId !== progressId) return;
        console.info('[app-update]', {
          updaterKind: progress.updaterKind,
          stage: progress.stage,
          message: progress.message,
          manifestEndpoint: progress.manifestEndpoint,
          statusCode: progress.statusCode,
          version: progress.version,
          currentVersion: progress.currentVersion,
          available: progress.available,
          sourceName: progress.sourceName,
          sourceUrl: progress.sourceUrl,
          selectedUrl: progress.selectedUrl,
          errorMessage: progress.errorMessage,
          loaded: progress.loaded,
          total: progress.total,
          progress: progress.progress,
        });
        const source = progress.sourceName || '';
        const version = progress.version || '';

        if (progress.stage === 'found') {
          showToast(version ? `发现新版本 ${version}，准备下载更新` : '发现新版本，准备下载更新');
          return;
        }

        if (progress.stage === 'source-started') {
          lastSource = source;
          showToast('正在准备下载更新');
          return;
        }

        if (progress.stage === 'downloading') {
          const total = Number(progress.total || 0);
          const loaded = Number(progress.loaded || 0);
          const now = Date.now();
          if (source !== lastSource || now - lastToastAt > 1200 || (total > 0 && loaded >= total)) {
            lastToastAt = now;
            lastSource = source;
            showToast(total > 0
              ? `正在下载 ${Math.min(99, Math.round((loaded / total) * 100))}%`
              : `正在下载更新包`);
          }
          return;
        }

        if (progress.stage === 'download-finished') {
          showToast('下载完成，正在校验');
          return;
        }

        if (progress.stage === 'sha256-verified') {
          showToast('更新包校验通过');
          return;
        }

        if (progress.stage === 'installing') {
          showToast('更新包校验通过，正在安装');
          return;
        }

        if (progress.stage === 'source-failed') {
          console.warn('[app-update] source failed:', {
            sourceName: progress.sourceName,
            sourceUrl: progress.sourceUrl,
            message: progress.message,
            errorMessage: progress.errorMessage,
          });
        }
      });

      const result = await invoke<AppUpdateInstallResult>('check_and_install_app_update_mirrors', {
        progressId,
        checkTimeoutMs: 8000,
        // The native updater applies this to the whole installer, including the bundled runtimes.
        downloadTimeoutMs: 15 * 60_000,
      });

      if (!result.available) {
        if (options.hidePromptWhenUpToDate) setShowAppUpdatePromptArrow(false);
        if (!options.silent) showToast('当前已是最新版本');
        return;
      }

      if (!result.installed) return;
      setShowAppUpdatePromptArrow(false);
      showToast('更新已安装，准备重启');

      window.setTimeout(() => {
        void relaunch().catch(err => {
          console.warn('relaunch after update failed:', err);
          showToast('更新已安装，请手动重启应用');
        });
      }, 900);
    } catch (err) {
      console.warn('检查更新失败:', err);
      if (!options.silent) showToast(formatAppUpdateErrorMessage(err));
    } finally {
      unlistenAppUpdateProgress?.();
      isCheckingAppUpdateRef.current = false;
      setIsCheckingAppUpdate(false);
    }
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
    if (isCheckingAppUpdate) {
      showToast('正在检查更新...');
      return;
    }
    void checkAndInstallAppUpdate({ hidePromptWhenUpToDate: true });
  };

  useEffect(() => {
    if (!isMainDrawerWindow) setShowAppUpdatePromptArrow(false);
  }, []);

  return {
    appVersion,
    checkAndInstallAppUpdate,
    handleAppUpdatePromptClick,
    isCheckingAppUpdate,
    showAppUpdatePromptArrow,
  };
};
