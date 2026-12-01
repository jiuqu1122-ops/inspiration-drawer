import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { ChevronLeft, ChevronRight, FileText, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { ChatReviewChanges, type ChangeHunk } from './ChatTurnChanges';
import { ChatMarkdown } from './ChatMarkdown';
import './chatDocumentPreview.css';

export type ChatDocumentSource = { kind: 'generated' | 'project'; path: string; name: string } | { kind: 'changes'; path: string; name: string; index: number };
type Preview = { kind: 'changes'; hunks: ChangeHunk[] } | { kind: 'pdf'; path: string } | { kind: 'markdown' | 'text'; content: string };
type LoadState = { preview: Preview } | { error: string };

const documentExtensions = new Set(['pdf', 'docx', 'pptx', 'ppt', 'md', 'markdown', 'txt']);
export const canPreviewChatDocument = (name: string) => documentExtensions.has(name.match(/\.([^.\\/]+)$/)?.[1].toLowerCase() || '');
const fileError = (reason: unknown, fallback: string) =>
  (typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : '').trim() || fallback;
const pdfAssets = (folder: string) => new URL(`${import.meta.env.DEV ? '/node_modules/pdfjs-dist' : '/pdfjs-assets'}/${folder}/`, window.location.href).href;

function ChatPdfPages({ path }: { path: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [loadError, setLoadError] = useState('');
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(0);
  const [width, setWidth] = useState(0);
  const [rendered, setRendered] = useState(false);
  const [pageError, setPageError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let disposed = false;
    let task: PDFDocumentLoadingTask | undefined;
    void import('pdfjs-dist/legacy/build/pdf.mjs').then(async viewer => {
      if (disposed) return;
      viewer.GlobalWorkerOptions.workerSrc = workerUrl;
      task = viewer.getDocument({
        url: convertFileSrc(path),
        cMapUrl: pdfAssets('cmaps'),
        cMapPacked: true,
        standardFontDataUrl: pdfAssets('standard_fonts'),
        wasmUrl: pdfAssets('wasm'),
        iccUrl: pdfAssets('iccs'),
        enableXfa: false,
        maxImageSize: 32_000_000,
      });
      const document = await task.promise;
      if (!disposed) setPdf(document);
    }).catch(reason => {
      if (!disposed) setLoadError(reason?.name === 'PasswordException' ? '这个 PDF 需要密码，请使用系统应用打开。' : '无法读取这个 PDF，请尝试使用系统应用打开。');
    });
    return () => { disposed = true; void task?.destroy().catch(() => {}); };
  }, [path]);

  useEffect(() => {
    const area = scroller.current;
    if (!area) return;
    const measure = () => setWidth(area.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!pdf || width < 1) return;
    const surface = paper.current;
    if (!surface) return;
    let disposed = false;
    let rendering: RenderTask | undefined;
    surface.replaceChildren();
    setRendered(false);
    setPageError('');
    void pdf.getPage(page).then(async current => {
      if (disposed) return;
      const unit = current.getViewport({ scale: 1 });
      if (![unit.width, unit.height].every(value => Number.isFinite(value) && value > 0)) throw new Error('Invalid PDF page size');
      const fit = Math.min(Math.max(1, width - 32) / unit.width, 1.5);
      const scale = Math.min(zoom || fit, 16_384 / Math.max(unit.width, unit.height));
      const viewport = current.getViewport({ scale });
      const outputScale = Math.min(window.devicePixelRatio || 1, 2, 4096 / viewport.width, 4096 / viewport.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
      canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
      canvas.style.width = `${Math.ceil(viewport.width)}px`;
      canvas.style.height = `${Math.ceil(viewport.height)}px`;
      canvas.setAttribute('aria-label', `第 ${page} 页`);
      rendering = current.render({ canvas, viewport, transform: [outputScale, 0, 0, outputScale, 0, 0] });
      await rendering.promise;
      if (!disposed) {
        surface.replaceChildren(canvas);
        setRendered(true);
      }
    }).catch(() => { if (!disposed) setPageError('这一页无法渲染，可以尝试翻页或打开原文件。'); });
    return () => { disposed = true; rendering?.cancel(); };
  }, [pdf, page, zoom, width]);

  const goTo = (target: number) => {
    setPage(target);
    if (scroller.current) scroller.current.scrollTop = 0;
  };

  return <>
    {pdf && <div className="chat-document-preview__toolbar" aria-label="文档预览控制">
      <div className="chat-document-preview__paging">
        <button type="button" aria-label="上一页" disabled={page === 1} onClick={() => goTo(page - 1)}><ChevronLeft size={15} /></button>
        <span aria-live="polite">{page} / {pdf.numPages}</span>
        <button type="button" aria-label="下一页" disabled={page >= pdf.numPages} onClick={() => goTo(page + 1)}><ChevronRight size={15} /></button>
      </div>
      <select aria-label="预览缩放" value={zoom} onChange={event => setZoom(Number(event.currentTarget.value))}>
        <option value={0}>适合宽度</option>
        <option value={0.75}>75%</option>
        <option value={1}>100%</option>
        <option value={1.25}>125%</option>
        <option value={1.5}>150%</option>
        <option value={2}>200%</option>
      </select>
    </div>}
    <div className="chat-document-preview__paper-scroll" ref={scroller}>
      {(loadError || pageError) && <p className="chat-document-preview__status" role="alert">{loadError || pageError}</p>}
      {!rendered && !loadError && !pageError && <p className="chat-document-preview__status" role="status">正在加载页面…</p>}
      <div ref={paper} className="chat-document-preview__paper" />
    </div>
  </>;
}

export function ChatDocumentPreview({ conversationId, source, onClose, docked = false }: {
  conversationId: string;
  source: ChatDocumentSource;
  onClose: () => void;
  docked?: boolean;
}) {
  const [state, setState] = useState<{ key: string; result: LoadState }>();
  const { kind, name, path } = source;
  const index = source.kind === 'changes' ? source.index : undefined;
  const key = JSON.stringify([conversationId, kind, path, index]);
  useEffect(() => {
    let disposed = false;
    const load = kind === 'changes'
      ? invoke<ChangeHunk[] | null>('desktop_turn_changes', { conversationId, requestId: path, index }).then(hunks => {
        if (!hunks) throw new Error('没有找到此文件的本轮变更');
        return { kind: 'changes' as const, hunks };
      }) : invoke<Preview>('chat_preview_document', { conversationId, source: kind, path });
    void load.then(preview => {
      if (!disposed) setState({ key, result: { preview } });
    }, reason => {
      if (!disposed) setState({ key, result: { error: fileError(reason, '无法读取预览文件。') } });
    });
    return () => { disposed = true; };
  }, [conversationId, key, kind, path, index]);

  useEffect(() => {
    if (docked) return;
    const close = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [docked, onClose]);

  const result = state?.key === key ? state.result : undefined;
  const panel = <section className={`chat-document-preview${docked ? ' is-docked' : ''}`} aria-label={`预览 ${name}`}>
    <header className="chat-document-preview__header">
      <FileText size={16} aria-hidden="true" />
      <strong title={name}>{name}</strong>
      <button type="button" onClick={onClose} aria-label="关闭文件预览" title="关闭文件预览"><X size={15} /></button>
    </header>
    {!result ? <p className="chat-document-preview__status" role="status">正在准备预览…</p> :
      'error' in result ? <p className="chat-document-preview__status" role="alert">{result.error}</p> :
      result.preview.kind === 'changes' ? <ChatReviewChanges key={key}
        conversationId={conversationId} requestId={path} index={index!} hunks={result.preview.hunks} /> :
      result.preview.kind === 'pdf' ? <ChatPdfPages key={key} path={result.preview.path} /> :
      <div className="chat-document-preview__text">
        {result.preview.kind === 'markdown'
          ? <ChatMarkdown content={result.preview.content} localDocument />
          : <pre>{result.preview.content}</pre>}
      </div>}
  </section>;
  return docked ? panel : createPortal(panel, document.body);
}
