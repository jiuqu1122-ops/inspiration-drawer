import { ArrowLeft, ArrowRight, Copy, Download, ImagePlus, LoaderCircle, X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { imageDownloadName, manualSaveError, saveOriginalImageAs } from '../../manualImageDownload';
import { downloadChatOriginal } from '../runtime/chatGeneratedImageAsset';
import { saveResultAs as save } from '../../settings/saveResultAs';
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { ChatImageLoadError, ChatOriginalTransferStatus, useGeneratedImageSource } from './ChatGeneratedImageCard';

const zoomPresets = [50, 100, 150, 200];

export function GalleryThumbnail({ image }: { image: ChatGeneratedMedia }) {
  const { source, onError, downloading } = useGeneratedImageSource(image);
  return source ? <img src={source} alt="" loading="lazy" decoding="async" onError={onError} />
    : <span>{downloading ? '下载中' : '无法加载'}</span>;
}

export function ChatImageGallery({ images, selectedId, onSelect, onClose, onEdit }: {
  images: ChatGeneratedMedia[];
  selectedId: string;
  onSelect: (id: string) => void;
  onClose: () => void;
  onEdit: (media: ChatGeneratedMedia) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const pendingZoom = useRef<{ zoom: number; x: number; y: number; clientX: number; clientY: number }>(null);
  const pan = useRef<{ pointerId: number; x: number; y: number; left: number; top: number }>(null);
  const dismissalTarget = useRef<EventTarget>(null);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [imageSize, setImageSize] = useState<{ id: string; width: number; height: number }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const index = images.findIndex(image => image.id === selectedId);
  const { media: image, source, onError, reload, downloading, downloadFailed } = useGeneratedImageSource(images[index], true);
  const transfer = downloading || downloadFailed;
  const intrinsic = source && imageSize?.id === image?.id ? imageSize : undefined;
  const fitWindow = zoom === 'fit';
  let imageStyle: CSSProperties | undefined;
  if (intrinsic) {
    imageStyle = zoom === 'fit'
      ? { width: `min(100cqw, ${100 * intrinsic.width / intrinsic.height}cqh)` }
      : { width: Math.max(1, intrinsic.width * zoom / 100), height: Math.max(1, intrinsic.height * zoom / 100) };
  }
  const step = (direction: number) => {
    const next = images[index + direction];
    if (!next) return;
    setError('');
    onSelect(next.id);
  };
  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useLayoutEffect(() => {
    const stage = stageRef.current!;
    if (!intrinsic) return;

    const wheel = (event: WheelEvent) => {
      const bounds = imageRef.current!.getBoundingClientRect();
      if (!bounds.width || !bounds.height || !event.deltaY) return;
      event.preventDefault();
      const fitZoom = 100 * Math.min(stage.clientWidth / intrinsic.width, stage.clientHeight / intrinsic.height);
      const currentZoom = pendingZoom.current?.zoom ?? 100 * bounds.width / intrinsic.width;
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1);
      const minZoom = Math.min(10, fitZoom / 2);
      const maxZoom = Math.max(400, fitZoom);
      const nextZoom = Math.min(maxZoom, Math.max(minZoom, currentZoom * Math.exp(-pixels / 500)));
      if (Math.abs(nextZoom - currentZoom) < 0.001) return;

      pendingZoom.current = {
        zoom: nextZoom,
        x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
        y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
        clientX: event.clientX,
        clientY: event.clientY,
      };
      setZoom(nextZoom);
    };
    stage.addEventListener('wheel', wheel, { passive: false });
    return () => stage.removeEventListener('wheel', wheel);
  }, [intrinsic]);

  useLayoutEffect(() => {
    const anchor = pendingZoom.current;
    if (!anchor || anchor.zoom !== zoom) return;
    pendingZoom.current = null;
    const stage = stageRef.current!;
    const bounds = imageRef.current!.getBoundingClientRect();
    stage.scrollBy(
      bounds.left + anchor.x * bounds.width - anchor.clientX,
      bounds.top + anchor.y * bounds.height - anchor.clientY,
    );
  }, [zoom]);

  const isDismissalTarget = (target: EventTarget, x: number, y: number) => {
    if (target === stageRef.current) {
      const stage = stageRef.current!;
      const bounds = stage.getBoundingClientRect();
      return x >= bounds.left && x < bounds.left + stage.clientWidth &&
        y >= bounds.top && y < bounds.top + stage.clientHeight;
    }
    if (target !== dialogRef.current) return false;
    const bounds = dialogRef.current!.getBoundingClientRect();
    return x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom;
  };

  const [copiedId, setCopiedId] = useState('');
  const copy = async () => {
    let source = image?.path || image?.url;
    if (!source) return;
    setError('');
    try {
      if (source.startsWith('blob:')) {
        const blob = await (await fetch(source)).blob();
        source = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
      }
      await invoke('copy_image', { dataUrl: source });
      setCopiedId(image.id);
    } catch (reason) { setError(String(reason)); }
  };
  const download = async () => {
    if (!image || saving) return;
    setSaving(true);
    setError('');
    try {
      if (image.originalFile) {
        const { conversationId, path: sourcePath } = image.originalFile;
        const destinationPath = await save({ defaultPath: imageDownloadName({ ...image, path: sourcePath }, sourcePath) });
        if (destinationPath) await invoke('chat_copy_generated_file', { conversationId, sourcePath, destinationPath });
        return;
      }
      const input = images[index];
      await saveOriginalImageAs({ ...image, originalUrl: input?.url }, {
        restore: url => downloadChatOriginal(image.assetId, url, input?.path),
      });
    } catch (reason) {
      setError(manualSaveError(reason));
    } finally {
      setSaving(false);
    }
  };

  return <dialog ref={dialogRef} className="chat-image-gallery" aria-label={selectedId.startsWith('attachment:') ? '已发送图片预览' : '生成图片预览'} data-chat-gallery="true"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onPointerDown={event => {
      dismissalTarget.current = event.button === 0 && isDismissalTarget(event.target, event.clientX, event.clientY)
        ? event.target : null;
    }}
    onClick={event => {
      const startedOn = dismissalTarget.current;
      dismissalTarget.current = null;
      if (event.target === startedOn && isDismissalTarget(event.target, event.clientX, event.clientY)) onClose();
    }}
    onKeyDown={event => {
      if (event.target instanceof HTMLSelectElement) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        step(event.key === 'ArrowLeft' ? -1 : 1);
      }
    }}>
    <header className="chat-image-gallery__toolbar">
      <span>{image?.name || '生成图片'}{images.length > 1 && <small>{index + 1} / {images.length}</small>}</span>
      {images.length > 1 && <>
        <button type="button" className="workbench-control" disabled={index <= 0} aria-label="上一张" onClick={() => step(-1)}><ArrowLeft /></button>
        <button type="button" className="workbench-control" disabled={index >= images.length - 1} aria-label="下一张" onClick={() => step(1)}><ArrowRight /></button>
      </>}
      <select aria-label="缩放比例" value={zoom} onChange={event => {
        pendingZoom.current = null;
        const value = event.currentTarget.value;
        setZoom(value === 'fit' ? 'fit' : Number(value));
      }}>
        <option value="fit">适合窗口</option>
        {typeof zoom === 'number' && !zoomPresets.includes(zoom) && <option value={zoom}>{Number(zoom.toPrecision(3))}%</option>}
        {zoomPresets.map(value => <option key={value} value={value}>{value}%</option>)}
      </select>
      <button type="button" className="workbench-control" aria-label="复制图片" title="复制图片" disabled={!source} onClick={() => void copy()}>
        <Copy />{copiedId === selectedId && <small>已复制</small>}
      </button>
      <button type="button" className="workbench-control" aria-label="下载原图" title="下载原图" disabled={(!source && !image?.originalFile && !image?.path && !image?.url) || saving} onClick={() => void download()}>
        {saving ? <LoaderCircle className="chat-spin" /> : <Download />}
      </button>
      <button type="button" className="workbench-control" aria-label="关闭预览" onClick={onClose}><X /></button>
    </header>
    <div className="chat-image-gallery__body">
      {images.length > 1 && <nav aria-label="图片缩略图" className="chat-image-gallery__thumbs">
        {images.map((entry, position) => <button type="button" key={entry.id} aria-label={entry.name || '图片 ' + (position + 1)}
          aria-current={entry.id === selectedId ? 'true' : undefined} onClick={() => { setError(''); onSelect(entry.id); }}>
          <GalleryThumbnail image={entry} />
        </button>)}
      </nav>}
      <div ref={stageRef} className="chat-image-gallery__stage" data-fit={fitWindow}>
        {image && !source && (transfer
          ? <ChatOriginalTransferStatus downloading={downloading} reload={reload} />
          : <ChatImageLoadError reload={reload} />)}
        {image && source && <img ref={imageRef} key={image.id} src={source} alt={image.name || '生成图片'} draggable={false}
          style={imageStyle}
          onPointerDown={event => {
            const stage = stageRef.current!;
            if (event.pointerType !== 'mouse' || event.button !== 0 ||
              (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight)) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pan.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop };
          }}
          onPointerMove={event => {
            const start = pan.current;
            if (!start || start.pointerId !== event.pointerId) return;
            stageRef.current!.scrollTo(start.left + start.x - event.clientX, start.top + start.y - event.clientY);
          }}
          onLostPointerCapture={() => { pan.current = null; }}
          onLoad={event => { const element = event.currentTarget; setError(''); setImageSize({ id: image.id, width: element.naturalWidth, height: element.naturalHeight }); }}
          onError={onError} />}
      </div>
    </div>
    <footer className="chat-image-gallery__footer">
      {source && transfer && <ChatOriginalTransferStatus downloading={downloading} reload={reload} />}
      {error && <span role="status">{error}</span>}
      {image && <button type="button" disabled={!source && !image.originalFile} className="workbench-control workbench-control--outlined" onClick={() => {
        onClose();
        onEdit(image.originalFile ? { ...image, path: image.originalFile.path } : image);
      }}><ImagePlus />继续编辑</button>}
    </footer>
  </dialog>;
}
