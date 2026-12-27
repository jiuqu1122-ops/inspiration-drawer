import type { AppUpdateProgress } from '../types/appUpdate';

export type UpdateView = {
  stage: 'checking' | 'current' | 'available' | 'downloading' | 'verifying' | 'saving' | 'ready' | 'installing' | 'error';
  version?: string;
  notes?: string | null;
  percent?: number;
  message?: string;
};

// Keep frequent progress events local to the update indicator, outside the
// workbench render loop. Hiding it never cancels the download or the restart choice.
export function createAppUpdateStore() {
  const listeners = new Set<() => void>();
  let current: UpdateView | null = null;
  let visible = false;
  const notify = () => listeners.forEach(listener => listener());
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => visible ? current : null,
    getCurrent: () => current,
    // The rail stays highlighted when the progress panel or dialog is hidden.
    // Expose a primitive so percentage changes never re-render the workbench.
    getAction: () => {
      if (!current?.version || current.stage === 'current') return null;
      if (current.stage === 'ready' || current.stage === 'installing') return '更新已就绪，点击查看';
      if (current.stage === 'downloading' || current.stage === 'verifying' || current.stage === 'saving') return '查看更新进度';
      if (current.stage === 'checking') return '正在检查更新';
      if (current.stage === 'error') return '重新检查更新';
      return '查看更新内容';
    },
    hide() { visible = false; notify(); },
    show(view: UpdateView | null, reveal = true) { current = view; visible = !!view && reveal; notify(); },
    progress(event: AppUpdateProgress) {
      const version = event.version || current?.version;
      switch (event.stage) {
        case 'found':
        case 'source-started':
          current = { stage: 'downloading', version, percent: 0 };
          break;
        case 'downloading': {
          const total = event.total || 0;
          const loaded = event.loaded || 0;
          current = { stage: 'downloading', version, percent: total > 0
            ? Math.max(0, Math.min(100, Math.floor(loaded / total * 100))) : undefined };
          break;
        }
        case 'download-finished':
          current = { stage: 'verifying', version };
          break;
        case 'sha256-verified':
          current = { stage: 'saving', version };
          break;
        default: return;
      }
      notify();
    },
  };
}
