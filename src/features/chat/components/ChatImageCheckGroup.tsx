import { invoke } from '@tauri-apps/api/core';
import { Check, X, ZoomIn } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { parseChatToolResult, type ChatToolCall } from '../model/chatTypes';
import { isNativeImageReview, loadMediaReadPreviews } from '../storage/mediaReadPreviews';
import { nativeFileImageLimit } from '../tools/dshObservationLimits';
import { ChatToolCallCard } from './ChatToolCallCard';
import './chatRhinoStepPreview.css';
import './chatImageCheckGroup.css';

type Page = { index: number; path?: string; label: string; size?: string };
export type CheckedImages = { call: ChatToolCall; pages: Page[] };

export function checkedImages(call: ChatToolCall): CheckedImages | undefined {
  if (call.status !== 'completed' || !isNativeImageReview(call.toolName)) return;
  const data = parseChatToolResult(call.resultJson ?? '') as Record<string, unknown> | null;
  if (!data || data.source !== 'dsh-native' || data.nativeTool !== call.toolName || data.error || data.outcomeUnknown) return;
  if (!Number.isInteger(data.imageCount) || Number(data.imageCount) < 1 || Number(data.imageCount) > nativeFileImageLimit(call.toolName)) return;
  const direct = call.toolName === 'read_image' || call.toolName === 'view_image';
  if (direct && (data.operation !== 'image_view' || data.imageCount !== 1)) return;
  const files = Array.isArray(data.files) ? data.files : [];
  const pages = Array.from({ length: Number(data.imageCount) }, (_, index) => {
    const file = direct ? data : files[index];
    const path = direct ? data.sourcePath : call.toolName === 'document_render' ? file?.path : undefined;
    const name = direct ? data.sourceInput : file?.name ?? path ?? data.sourceInput;
    const label = (typeof name === 'string' && name.split(/[\\/]/).pop()) || '图片 ' + (index + 1);
    const size = Number.isSafeInteger(file?.width) && Number.isSafeInteger(file?.height) ? file.width + ' × ' + file.height : undefined;
    return { index, label, size, path: typeof path === 'string' ? path : undefined };
  });
  return { call, pages };
}

// Only use pixels saved from the native observation channel or decoded by the
// receipt-checking native reader. A resultJson path or URL is never an img src.
function CheckedPage({ conversationId, call, page }: { conversationId: string; call: ChatToolCall; page: Page }) {
  const { messageId, id: callId } = call;
  const { index, path, label, size } = page;
  const dialog = useRef<HTMLDialogElement>(null);
  const tile = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState<string | null>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true, owned: string | undefined;
    const load = async () => {
      try {
        const rows = await loadMediaReadPreviews(messageId, callId);
        if (!active) return;
        const blob = rows.find(row => row.index === index)?.blob;
        if (blob instanceof Blob && blob.size && blob.size <= 512 * 1024 && ['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) {
          owned = URL.createObjectURL(blob);
          setSrc(owned);
          return;
        }
        if (conversationId && path) {
          const data = await invoke<string>('chat_preview_reply_image', { conversationId, messageId, callId, path });
          if (active && typeof data === 'string' && data.startsWith('data:image/png;base64,')) { setSrc(data); return; }
        }
      } catch { /* Old renders may have been overwritten or cleaned up. */ }
      if (active) setSrc(null);
    };
    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void load(); }
    }, { rootMargin: '300px' });
    if (observer && tile.current) observer.observe(tile.current);
    else void load();
    return () => { active = false; observer?.disconnect(); if (owned) URL.revokeObjectURL(owned); };
  }, [conversationId, messageId, callId, index, path]);

  return <div ref={tile} className="chat-image-check__tile">
    {src ? <button type="button" className="chat-image-check__thumb" aria-haspopup="dialog" aria-label={'放大 ' + label}
      onClick={event => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); dialog.current?.showModal(); }}>
      <img src={src} alt={label} onError={() => setSrc(null)} /><ZoomIn size={14} aria-hidden="true" />
    </button> : <span className="chat-image-check__empty">{src === null ? '原图已更改或不可用' : '正在加载'}</span>}
    <span className="chat-image-check__label" title={label}>{label}</span>
    <dialog ref={dialog} className="chat-rhino-preview__dialog" aria-label={label}
      onClose={() => setOpen(false)} onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
      <header><span>{label}{size && ' · ' + size}</span>
        <button type="button" aria-label="关闭图片预览" onClick={() => dialog.current?.close()}><X size={17} /></button>
      </header>
      {open && src && <img src={src} alt={label} />}
    </dialog>
  </div>;
}

export function ChatImageCheckGroup({ items, conversationId, stage = false }: { items: CheckedImages[]; conversationId: string; stage?: boolean }) {
  const [details, setDetails] = useState(false);
  const pages = items.flatMap(({ call, pages }) => pages.map(page => ({ call, page })));
  // Parallel reads can settle out of order. Sort one numbered series for display
  // only, preserving the chronological calls and the position of unrelated images.
  const series = pages.map(({ page }) => /^(.*?)(\d+)(\.[a-z0-9]+)$/i.exec(page.label));
  const first = series[0];
  if (!stage && first && series.every(match => match && match[1] === first[1] && match[3] === first[3])
    && new Set(pages.map(({ page }) => page.label)).size === pages.length) {
    pages.sort((a, b) => a.page.label.localeCompare(b.page.label, 'en', { numeric: true }));
  }
  const size = pages[0]?.page.size;
  return <section className={stage ? 'chat-image-check chat-image-check--stage' : 'chat-image-check'} data-canvas-edit-control="true" aria-label={stage ? '阶段预览' : '图片检查'}>
    <header><Check size={14} aria-hidden="true" />{stage ? '阶段预览' : `已查看 ${pages.length} 张图片`}
      {size && pages.every(item => item.page.size === size) && <small>{size}</small>}
      {!stage && <button type="button" aria-expanded={details} onClick={() => setDetails(v => !v)}>{details ? '收起详情' : '调用详情'}</button>}
    </header>
    <div className="chat-image-check__grid">{pages.map(({ call, page }) =>
      <CheckedPage key={JSON.stringify([conversationId, call.messageId, call.id, page.index, page.path])}
        conversationId={conversationId} call={call} page={page} />)}</div>
    {details && items.map(({ call }) => <ChatToolCallCard key={call.id} call={call} />)}
  </section>;
}
