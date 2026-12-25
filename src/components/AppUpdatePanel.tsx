import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { ArrowDownToLine, RefreshCw, X } from 'lucide-react';
import type { createAppUpdateStore, UpdateView } from '../hooks/appUpdateState';
import './appUpdatePanel.css';

const titles = {
  checking: '正在检查更新',
  downloading: '正在下载更新',
  verifying: '正在校验更新包',
  saving: '正在准备更新',
  error: '更新未完成',
};

type RestartActions = {
  onRestart: () => void;
  onDismiss: () => void;
};

function RestartDialog({ view, onRestart, onDismiss }: RestartActions & { view: UpdateView }) {
  const ref = useRef<HTMLDialogElement>(null);
  const installing = view.stage === 'installing';
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className="workbench-dialog workbench-confirm-dialog app-update-dialog"
      aria-labelledby="app-update-title" aria-describedby="app-update-message" data-no-drag
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!installing) onDismiss(); }}>
      <div className="workbench-dialog__header">
        <h3 id="app-update-title">{installing ? '正在重启并更新' : '更新已就绪'}</h3>
      </div>
      <p id="app-update-message" className="workbench-dialog__description" role="status">
        {view.message || (installing ? '更新完成后将自动打开新版。'
          : <>新版 v{view.version} 已下载并校验。请先保存工作，重启后将自动打开新版。</>)}
      </p>
      <div className="workbench-dialog__actions">
        <button type="button" disabled={installing} className="workbench-control workbench-control--outlined"
          onClick={onDismiss}>稍后重启</button>
        <button type="button" disabled={installing} className="workbench-control workbench-control--primary"
          onClick={onRestart}>{installing ? '正在更新…' : '重启并更新'}</button>
      </div>
    </dialog>
  );
}

export function AppUpdatePanel({ store, onUpdate, onRestart, onDismiss }: RestartActions & {
  store: ReturnType<typeof createAppUpdateStore>;
  onUpdate: () => void;
}) {
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  if (!view || view.stage === 'available') return null;
  const { stage, version, percent, message } = view;
  if (stage === 'ready' || stage === 'installing') {
    return <RestartDialog view={view} onRestart={onRestart} onDismiss={onDismiss} />;
  }
  const busy = stage !== 'error';
  const Icon = busy ? RefreshCw : ArrowDownToLine;
  return (
    <section className="app-update-panel" aria-label="应用更新" data-no-drag
      onPointerDown={event => event.stopPropagation()}>
      <div className="app-update-panel__row">
        <Icon size={15} aria-hidden className={busy ? 'animate-spin' : ''} />
        <span role="status">{titles[stage]}{version && <span className="app-update-panel__version">v{version}</span>}</span>
        {percent !== undefined && <span className="app-update-panel__percent">{percent}%</span>}
        {!busy && <button type="button" className="app-update-panel__action" onClick={onUpdate}>重试</button>}
        <button className="app-update-panel__dismiss" type="button" onClick={onDismiss}
          aria-label="收起更新提示" title="收起"><X size={14} /></button>
      </div>
      {busy && <div className="app-update-panel__bar" role="progressbar" aria-label={titles[stage]}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <div style={percent === undefined ? undefined : { width: percent + '%' }} />
      </div>}
      {message && <p>{message}</p>}
    </section>
  );
}
