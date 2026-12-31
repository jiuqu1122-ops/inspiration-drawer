import { ArrowUpRight, FolderCheck, ImagePlus, LoaderCircle, Maximize2, RefreshCw } from 'lucide-react';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { getAssetById } from '../../../services/assetsApi';
import { getStableAiImageResultSource } from '../../aiImageResultRecovery';
import { directGeneratedImageUrl, subscribeToCachedChatImage, subscribeToChatImageTransfer, type ChatImageTransfer } from '../../generatedImageCache';
import { downloadChatOriginal, matchingChatImageAsset } from '../runtime/chatGeneratedImageAsset';
import { chatLocalAssetUrl } from '../attachments/chatLocalAssetUrl';
import type { BufferItem } from '../../../types';

function useImageAsset(media: ChatGeneratedMedia, refresh: boolean, attempt: number) {
  const [saved, setSaved] = useState<{ url?: string; asset: BufferItem }>();
  const id = media?.type === 'image' ? media.assetId : undefined;
  const url = media?.url;
  useEffect(() => {
    if (!id) return;
    let active = true;
    const accept = (current: BufferItem | null) => {
      if (active && matchingChatImageAsset(id, url, current)) setSaved({ url, asset: current });
    };
    let updated = false;
    const unsubscribe = subscribeToCachedChatImage(id, asset => { updated = true; accept(asset); });
    void getAssetById(id).then(asset => { if (!updated) accept(asset); }).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, [id, url, refresh, attempt]);
  return saved && saved.asset.id === id && saved.url === url ? saved.asset : undefined;
}

function useImageTransfer(media: ChatGeneratedMedia, remote?: string) {
  const [transfer, setTransfer] = useState<{ id: string; source: string; state: ChatImageTransfer }>();
  const id = media?.type === 'image' && !media.originalFile ? media.assetId || media.id : undefined;
  const source = remote && /^https:\/\//i.test(remote) && !chatLocalAssetUrl(remote)
    ? getStableAiImageResultSource(remote) || remote : undefined;
  useLayoutEffect(() => {
    if (!id || !source) return;
    return subscribeToChatImageTransfer(id, source, state => setTransfer(state && { id, source, state }));
  }, [id, source]);
  return transfer && transfer.id === id && transfer.source === source ? transfer.state : undefined;
}

const isLocalPath = (path?: string) => !!path && (!/^(?:https?:|blob:|data:)/i.test(path) || !!chatLocalAssetUrl(path));

function displayUrl(source: string) {
  if (!source || /^(?:https?:|data:|blob:|asset:)/i.test(source)) return source;
  try { return convertFileSrc(source); } catch (_) { return source; }
}

export const generatedMediaSource = (media: ChatGeneratedMedia, original = false) => {
  const fullSource = media.path || media.url || '';
  const animatedGif = /^data:image\/gif[;,]|\.gif(?:[?#]|$)/i.test(fullSource);
  const remoteThumb = media.thumbnail && /^https?:/i.test(media.thumbnail) && !chatLocalAssetUrl(media.thumbnail);
  const useThumbnail = !original && !animatedGif && !(media.path && remoteThumb);
  return displayUrl((useThumbnail && media.thumbnail) || fullSource || (!original && media.thumbnail) || '');
};

// Track failures per attachment, not per slot in the gallery. Late drawer updates
// can still supply a new local source after the remote fallbacks are exhausted.
export function useGeneratedImageSource(input: ChatGeneratedMedia, original = false) {
  const [failure, setFailure] = useState<{ input: ChatGeneratedMedia; sources: string[]; duringTransfer: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const previous = failure?.input;
  const failed = previous && previous.id === input?.id && previous.assetId === input.assetId
    && previous.url === input.url && previous.path === input.path ? failure.sources : [];
  const asset = useImageAsset(input, failed.length > 0, attempt);
  const remote = asset?.sourceUrl || asset?.originalUrl || asset?.url;
  const stable = getStableAiImageResultSource(input?.url) || getStableAiImageResultSource(remote);
  const transfer = useImageTransfer(input, stable || input?.url || remote);
  const reload = () => {
    if (transfer === 'downloading') return;
    if (transfer === 'failed' && stable) {
      // Keep the working preview while retrying only the native original.
      setFailure(current => current && { ...current, duringTransfer: false });
    } else {
      setFailure(undefined);
      setAttempt(value => value + 1);
    }
    if (input?.type === 'image' && !input.originalFile && stable) {
      void downloadChatOriginal(input.assetId, stable, asset?.path || input.path, input).catch(() => {});
    }
  };
  if (input?.type !== 'image') return { media: input, source: input ? generatedMediaSource(input) : '', reload };

  const available = (value?: string) => !!value && (!failed.length || !failed.includes(displayUrl(value)));
  const downloaded = typeof transfer === 'object' ? transfer.path : undefined;
  const path = [downloaded, input.path, asset?.path].find(available);
  const downloading = !isLocalPath(path) && transfer === 'downloading';
  const downloadFailed = !isLocalPath(path) && transfer === 'failed' && !!stable;
  const thumbnail = [asset?.thumbnail, input.thumbnail].find(available);
  let url = [input.url, remote].find(available);
  // Do not issue another request for the full image through a direct URL
  // while its native transfer is already in progress.
  if (!path && !url && failed.length && !(downloading && failure?.duringTransfer)) {
    url = [stable || '', directGeneratedImageUrl(stable)].find(available);
  }
  const media = { ...input, path, url, thumbnail };
  const source = generatedMediaSource(media, original);
  return { media: source ? media : input, source, reload, downloading, downloadFailed,
    onError: () => setFailure({ input, sources: [...failed, source], duringTransfer: downloading }) };
}

export function ChatOriginalTransferStatus({ downloading, reload }: { downloading?: boolean; reload: () => void }) {
  return downloading
    ? <span role="status" className="chat-generated-media__saved"><LoaderCircle aria-hidden="true" className="chat-spin" size={13} />原图下载中</span>
    : <div className="chat-message__network">
      <span role="status">原图下载失败</span>
      <button type="button" onClick={reload} title="只下载已有原图"><RefreshCw size={13} />重新下载原图</button>
    </div>;
}

export function ChatImageLoadError({ reload }: { reload: () => void }) {
  return <div className="chat-message__network">
    <span role="status">图片暂时无法加载</span>
    <button type="button" onClick={reload} title="仅重读原图，不会重新生成"><RefreshCw size={13} />重新加载原图</button>
  </div>;
}

export function ChatGeneratedImageCard({
  media: originalMedia,
  thumbnails,
  onAddToCanvas,
  onRegenerate,
  onEdit,
  onPreview,
}: {
  media: ChatGeneratedMedia;
  thumbnails?: ReactNode;
  onAddToCanvas?: (media: ChatGeneratedMedia) => void;
  onRegenerate?: (media: ChatGeneratedMedia) => void;
  onEdit?: (media: ChatGeneratedMedia) => void;
  onPreview?: (media: ChatGeneratedMedia) => void;
}) {
  const { media, source, onError, reload, downloading, downloadFailed } = useGeneratedImageSource(originalMedia);
  const unavailable = media.type === 'image' && !source;
  const transfer = downloading || downloadFailed;
  const image = <img key={media.id} src={source} onError={onError} alt={media.name || media.prompt || 'AI 生成图片'}
    className="chat-generated-media__asset" loading="lazy" decoding="async" draggable={false} />;
  const preview = media.type === 'video' ? (
        <video src={source} controls preload="metadata" className="chat-generated-media__asset" />
      ) : unavailable ? !transfer && <ChatImageLoadError reload={reload} />
        : onPreview ? <button type="button" className="chat-generated-media__preview" aria-label="放大预览图片"
        onClick={() => onPreview(media)}>{image}<Maximize2 aria-hidden="true" /></button> : image;
  return (
    <figure className="chat-generated-media">
      {thumbnails ? <div className="chat-image-set">
        <div className="chat-image-set__stage">{preview || <LoaderCircle className="chat-spin" aria-label="正在获取原图" />}</div>
        {thumbnails}
      </div> : preview}
      <figcaption className="chat-generated-media__actions">
        {transfer && <ChatOriginalTransferStatus downloading={downloading} reload={reload} />}
        {!transfer && media.assetId && !unavailable && <span className="chat-generated-media__saved"><FolderCheck size={12} />
          {media.type === 'video' || isLocalPath(media.path) ? '已保存到素材库' : '已加入素材库'}</span>}
        {onAddToCanvas && media.assetId && (
          <button type="button" onClick={() => onAddToCanvas(media)}><ArrowUpRight size={13} />发送到画布</button>
        )}
        {onRegenerate && !transfer && <button type="button" onClick={() => onRegenerate(media)}><RefreshCw size={13} />重新生成</button>}
        {onEdit && media.type === 'image' && <button type="button" disabled={unavailable || (!media.path && !media.url)}
          onClick={() => onEdit(media)}><ImagePlus size={13} />继续编辑</button>}
      </figcaption>
    </figure>
  );
}
