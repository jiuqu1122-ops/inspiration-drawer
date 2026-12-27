import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { ArrowDownToLine, RefreshCw, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { APP_DISPLAY_NAME } from '../app/appBrand';
import type { createAppUpdateStore, UpdateView } from '../hooks/appUpdateState';
import './appUpdatePanel.css';

const titles = {
  checking: '正在检查更新',
  downloading: '正在下载更新',
  verifying: '正在校验更新包',
  saving: '正在准备更新',
  error: '更新未完成',
};

type UpdateActions = {
  onDownload: (version: string) => void;
  onRestart: () => void;
  onDismiss: () => void;
};

const noteElements = ['p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'code', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
const versionLabel = (version = '') => `v${version.replace(/^v/i, '')}`;

function ReleaseNotes({ version, notes }: Pick<UpdateView, 'version' | 'notes'>) {
  // The release workflow includes its own version heading in the Markdown.
  const lines = (notes || '').trim().split(/\r?\n/);
  const heading = lines[0].replace(/^#{1,6}\s+/, '').trim();
  if (heading === `${APP_DISPLAY_NAME} ${version}` || heading === `Inspiration Drawer ${version}`) lines.shift();
  const body = lines.join('\n').trim();
  return (
    <div className="app-update-dialog__notes" role="region" aria-label="更新内容" tabIndex={0}>
      <ReactMarkdown skipHtml allowedElements={noteElements} unwrapDisallowed>
        {body || '此版本暂未提供更新说明。'}
      </ReactMarkdown>
    </div>
  );
}

function UpdateDialog({ view, onDownload, onRestart, onDismiss }: UpdateActions & { view: UpdateView }) {
  const ref = useRef<HTMLDialogElement>(null);
  const current = view.stage === 'current';
  const reviewing = view.stage === 'available' || current;
  const installing = view.stage === 'installing';
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className="workbench-dialog workbench-confirm-dialog app-update-dialog" data-stage={view.stage}
      aria-labelledby="app-update-title" aria-describedby="app-update-message" data-no-drag
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!installing) onDismiss(); }}>
      <div className="workbench-dialog__header">
        <h3 id="app-update-title">{reviewing ? `${versionLabel(view.version)} 更新内容` : installing ? '正在重启并更新' : '更新已就绪'}</h3>
      </div>
      {reviewing && <ReleaseNotes version={view.version} notes={view.notes} />}
      <p id="app-update-message" className="workbench-dialog__description" role="status">
        {view.message || (current ? '当前已是最新版本'
          : reviewing ? '下载完成后，可选择立即重启或稍后重启。'
          : installing ? '更新完成后将自动打开新版。'
          : <>新版 {versionLabel(view.version)} 已下载并校验。请先保存工作，重启后将自动打开新版。</>)}
      </p>
      <div className="workbench-dialog__actions">
        {current ? (
          <button type="button" className="workbench-control workbench-control--primary" onClick={onDismiss}>知道了</button>
        ) : <>
          <button type="button" disabled={installing} className="workbench-control workbench-control--outlined"
            onClick={onDismiss}>{reviewing ? '稍后再说' : '稍后重启'}</button>
          <button type="button" disabled={installing || !view.version} className="workbench-control workbench-control--primary"
            onClick={reviewing ? () => view.version && onDownload(view.version) : onRestart}>
            {reviewing ? '确认下载' : installing ? '正在更新…' : '重启并更新'}
          </button>
        </>}
      </div>
    </dialog>
  );
}

export function AppUpdatePanel({ store, onUpdate, onDownload, onRestart, onDismiss }: UpdateActions & {
  store: ReturnType<typeof createAppUpdateStore>;
  onUpdate: () => void;
}) {
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  if (!view) return null;
  const { stage, version, percent, message } = view;
  if (stage === 'available' || stage === 'current' || stage === 'ready' || stage === 'installing') {
    return <UpdateDialog view={view} onDownload={onDownload} onRestart={onRestart} onDismiss={onDismiss} />;
  }
  const busy = stage !== 'error';
  const Icon = busy ? RefreshCw : ArrowDownToLine;
  return (
    <section className="app-update-panel" aria-label="应用更新" data-no-drag
      onPointerDown={event => event.stopPropagation()}>
      <div className="app-update-panel__row">
        <Icon size={15} aria-hidden className={busy ? 'animate-spin' : ''} />
        <span role="status">{titles[stage]}{version && <span className="app-update-panel__version">{versionLabel(version)}</span>}</span>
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
