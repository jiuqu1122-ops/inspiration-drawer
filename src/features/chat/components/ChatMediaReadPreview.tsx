import { X, ZoomIn } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatToolCall } from '../model/chatTypes';
import { loadMediaReadPreviews } from '../storage/mediaReadPreviews';
import { mediaTimestamp, type MediaReadReceipt } from './mediaReadReceipt';
import './chatMediaReadPreview.css';

export function ChatMediaReadPreview({ call, receipt }: { call: ChatToolCall; receipt: MediaReadReceipt }) {
  return <section className="chat-media-read" aria-label={`${receipt.kind === 'video' ? '视频' : '音频'}读取记录`}>
    <dl>
      <dt>总时长</dt><dd>{receipt.duration === undefined ? '未提供' : mediaTimestamp(receipt.duration)}</dd>
      <dt>本次区间</dt><dd>{receipt.interval}{receipt.next && ` · 后续从 ${receipt.next} 继续读取`}</dd>
      {receipt.kind === 'video' && <><dt>画面抽样</dt><dd>{[receipt.mode, receipt.sampled].filter(Boolean).join(' · ')}；不代表连续观看</dd></>}
      <dt>语音转写</dt><dd>{receipt.speech}</dd>
    </dl>
    {receipt.kind === 'video' && receipt.frames.length > 0 && <p className="chat-media-read__times">采样时间点：{receipt.frames.map(frame => mediaTimestamp(frame.at)).join('、')}</p>}
    {!!receipt.previewIndices.length && !!receipt.pictures.length
      ? <MediaReadImages key={JSON.stringify([call.messageId, call.id, call.resultJson])} messageId={call.messageId} callId={call.id} receipt={receipt} />
      : !!receipt.pictures.length && <p className="chat-media-read__unavailable">此记录未保存本机缩略图</p>}
    {receipt.transcript && <details className="chat-media-read__transcript"><summary>查看该区间转写</summary><p>{receipt.transcript.slice(0, 12000)}</p>
      {receipt.transcript.length > 12000 && <p>预览显示前 12000 字，完整转写可展开原始回执查看。</p>}</details>}
  </section>;
}

type Picture = { url: string; index: number };
function MediaReadImages({ messageId, callId, receipt }: { messageId: string; callId: string; receipt: MediaReadReceipt }) {
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<Picture | null>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const owned = useRef(new Set<string>());
  // Parent keys this child by the immutable receipt, so expanding diagnostics must not reload pixels.
  const description = useRef(receipt);
  useEffect(() => {
    let current = true;
    const resources = owned.current;
    void loadMediaReadPreviews(messageId, callId).then(previews => {
      if (!current) return;
      const receipt = description.current;
      const found = new Set<number>();
      const images = previews.slice(0, 4).flatMap(({ index, blob }) => {
        if (found.has(index) || !receipt.previewIndices.includes(index) || !receipt.pictures.some(p => p.index === index)
          || !(blob instanceof Blob) || !blob.size || blob.size > 512 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) return [];
        found.add(index);
        try { const url = URL.createObjectURL(blob); resources.add(url); return [{ index, url }]; } catch { return []; }
      });
      setPictures(images); setLoaded(true);
    }).catch(() => { if (current) setLoaded(true); });
    return () => { current = false; resources.forEach(url => URL.revokeObjectURL(url)); resources.clear(); };
  }, [messageId, callId]);

  const discard = (url: string) => {
    if (!owned.current.delete(url)) return;
    URL.revokeObjectURL(url); setPictures(previous => previous.filter(p => p.url !== url));
    if (selected?.url === url) { modal.current?.close(); setSelected(null); }
  };
  const label = (picture: Picture) => {
    const entry = receipt.pictures.find(p => p.index === picture.index)!;
    return `${entry.label} · ${entry.timestamps.length ? entry.timestamps.join('、') : '未提供时间戳'}`;
  };
  if (!pictures.length) return loaded ? <p className="chat-media-read__unavailable">本机缩略图暂不可用或已清理</p> : null;
  return <div className="chat-media-read__gallery" data-canvas-edit-control="true">
    {pictures.map(picture => <button key={picture.url} type="button" className="chat-media-read__thumb" aria-haspopup="dialog" aria-label={`放大${label(picture)}`}
      onClick={event => { event.currentTarget.focus({ preventScroll: true }); setSelected(picture); modal.current?.showModal(); }}>
      <img src={picture.url} alt={label(picture)} loading="lazy" onError={() => discard(picture.url)} />
      <span>{label(picture)}</span><ZoomIn size={13} aria-hidden="true" />
    </button>)}
    <dialog ref={modal} className="chat-media-read__dialog" aria-label={selected ? label(selected) : '视频采样画面'}
      onClose={event => { if (!event.currentTarget.open) setSelected(null); }} onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <header><span>{selected ? label(selected) : '视频采样画面'}</span><button type="button" aria-label="关闭采样画面预览" onClick={() => modal.current?.close()}><X size={17} /></button></header>
      {selected && <img src={selected.url} alt={label(selected)} onError={() => discard(selected.url)} />}
    </dialog>
  </div>;
}
