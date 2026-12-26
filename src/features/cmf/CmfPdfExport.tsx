import { Download, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { saveCmfFile } from './cmfExport';
import { buildCmfPdf, cmfPdfPages } from './cmfPdf';
import type { CmfProject } from './cmfProject';
import './cmfPdf.css';

type Props = {
  project: CmfProject;
  onClose: () => void;
  onSaved: (message: string) => void;
};

export function CmfPdfExport({ project, onClose, onSaved }: Props) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const job = useRef<AbortController | null>(null);
  const pages = useMemo(() => cmfPdfPages(project), [project]);
  const [selected, setSelected] = useState(() => new Set(pages.filter(page => page.selected).map(page => page.id)));
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState('');
  const included = pages.filter(page => selected.has(page.id));
  const running = progress !== undefined;
  const saving = progress === included.length;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      job.current?.abort();
      element.close();
    };
  }, []);

  function cancel() {
    if (saving) return;
    if (job.current) job.current.abort();
    else onClose();
  }

  async function exportPdf() {
    if (job.current || !included.length) return;
    const controller = new AbortController();
    job.current = controller;
    setProgress(0);
    setError('');
    try {
      const bytes = await buildCmfPdf(project, included, setProgress, controller.signal);
      if (controller.signal.aborted) return;
      setProgress(included.length);
      const saved = await saveCmfFile(project.name.trim() || '未命名 CMF', 'pdf', bytes);
      if (saved && !controller.signal.aborted) {
        onSaved(`PDF 已导出，共 ${included.length} 页。`);
        onClose();
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      job.current = null;
      setProgress(undefined);
    }
  }

  return <dialog ref={dialog} className="cmf-pdf" aria-labelledby={title}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); cancel(); }}>
    <header>
      <h2 id={title}>导出 PDF</h2>
      <button type="button" aria-label="关闭" disabled={running} onClick={onClose}><X /></button>
    </header>
    <div className="cmf-pdf__selection">
      <span>已选 {included.length} / {pages.length} 页</span>
      <button type="button" disabled={running}
        onClick={() => setSelected(new Set(included.length === pages.length ? [] : pages.map(page => page.id)))}>
        {included.length === pages.length ? '取消全选' : '全选'}
      </button>
      {!!project.views.length && <button type="button" disabled={running}
        onClick={() => setSelected(new Set(pages.filter(page => page.view).map(page => page.id)))}>仅产品图</button>}
    </div>
    <div className="cmf-pdf__pages" role="group" aria-label="导出页面">
      {pages.map((page, index) => <label key={page.id}>
        <input type="checkbox" checked={selected.has(page.id)} disabled={running} onChange={event => {
          const next = new Set(selected);
          if (event.target.checked) next.add(page.id);
          else next.delete(page.id);
          setSelected(next);
        }} />
        <small>{String(index + 1).padStart(2, '0')}</small>
        <span title={page.name}>{page.name}</span>
        <small>{page.detail}</small>
      </label>)}
    </div>
    {error && <p role="alert">{error}</p>}
    <footer>
      {running && <div className="cmf-pdf__progress" role="status">
        <span>{saving ? '正在保存…' : `正在生成第 ${progress + 1} / ${included.length} 页`}</span>
        <progress aria-label="PDF 导出进度" value={progress} max={included.length} />
      </div>}
      <button type="button" disabled={saving} onClick={cancel}>{running ? '停止导出' : '取消'}</button>
      {!running && <button type="button" className="cmf-primary" disabled={!included.length} onClick={exportPdf}>
        <Download />导出 PDF
      </button>}
    </footer>
  </dialog>;
}
