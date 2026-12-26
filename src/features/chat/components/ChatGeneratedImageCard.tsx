import { ArrowUpRight, FolderCheck, ImagePlus, Maximize2, RefreshCw } from 'lucide-react';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { useEffect, useState } from 'react';
import { getAssetById } from '../../../services/assetsApi';
import { getStableAiImageResultSource } from '../../aiImageResultRecovery';
import { directGeneratedImageUrl, subscribeToCachedChatImage } from '../../generatedImageCache';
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
  const [failure, setFailure] = useState<{ input: ChatGeneratedMedia; sources: string[] }>();
  const [attempt, setAttempt] = useState(0);
  const previous = failure?.input;
  const failed = previous && previous.id === input?.id && previous.assetId === input.assetId
    && previous.url === input.url && previous.path === input.path ? failure.sources : [];
  const asset = useImageAsset(input, failed.length > 0, attempt);
  const reload = () => {
    setFailure(undefined);
    setAttempt(value => value + 1);
    if (input?.type === 'image' && input.assetId && !input.originalFile) {
      const remote = getStableAiImageResultSource(input.url)
        || getStableAiImageResultSource(asset?.sourceUrl || asset?.originalUrl || asset?.url);
      if (remote) void downloadChatOriginal(input.assetId, remote, asset?.path || input.path).catch(() => {});
    }
  };
  if (input?.type !== 'image') return { media: input, source: input ? generatedMediaSource(input) : '', reload };

  const available = (value?: string) => !!value && (!failed.length || !failed.includes(displayUrl(value)));
  const path = [input.path, asset?.path].find(available);
  const thumbnail = [asset?.thumbnail, input.thumbnail].find(available);
  const remote = asset?.sourceUrl || asset?.originalUrl || asset?.url;
  let url = [input.url, remote].find(available);
  if (!path && !url && failed.length) {
    const stable = getStableAiImageResultSource(input.url) || getStableAiImageResultSource(remote);
    url = [stable || '', directGeneratedImageUrl(stable)].find(available);
  }
  const media = { ...input, path, url, thumbnail };
  const source = generatedMediaSource(media, original);
  return { media: source ? media : input, source, reload, onError: () => setFailure({ input, sources: [...failed, source] }) };
}

export function ChatImageLoadError({ reload }: { reload: () => void }) {
  return <div className="chat-message__network">
    <span role="status">图片暂时无法加载</span>
    <button type="button" onClick={reload} title="仅重读原图，不会重新生成"><RefreshCw size={13} />重新加载原图</button>
  </div>;
}

export function ChatGeneratedImageCard({
  media: originalMedia,
  onAddToCanvas,
  onRegenerate,
  onEdit,
  onPreview,
}: {
  media: ChatGeneratedMedia;
  onAddToCanvas?: (media: ChatGeneratedMedia) => void;
  onRegenerate?: (media: ChatGeneratedMedia) => void;
  onEdit?: (media: ChatGeneratedMedia) => void;
  onPreview?: (media: ChatGeneratedMedia) => void;
}) {
  const { media, source, onError, reload } = useGeneratedImageSource(originalMedia);
  const unavailable = media.type === 'image' && !source;
  const local = media.path && (!/^(?:https?:|blob:|data:)/i.test(media.path) || chatLocalAssetUrl(media.path));
  const image = <img src={source} onError={onError} alt={media.name || media.prompt || 'AI 生成图片'}
    className="chat-generated-media__asset" loading="lazy" decoding="async" draggable={false} />;
  return (
    <figure className="chat-generated-media">
      {media.type === 'video' ? (
        <video src={source} controls preload="metadata" className="chat-generated-media__asset" />
      ) : unavailable ? <ChatImageLoadError reload={reload} />
        : onPreview ? <button type="button" className="chat-generated-media__preview" aria-label="放大预览图片"
        onClick={() => onPreview(media)}>{image}<Maximize2 aria-hidden="true" /></button> : image}
      <figcaption className="chat-generated-media__actions">
        {media.assetId && !unavailable && <span className="chat-generated-media__saved"><FolderCheck size={12} />
          {media.type === 'video' || local ? '已保存到素材库' : '已加入素材库'}</span>}
        {onAddToCanvas && media.assetId && (
          <button type="button" onClick={() => onAddToCanvas(media)}><ArrowUpRight size={13} />发送到画布</button>
        )}
        {onRegenerate && <button type="button" onClick={() => onRegenerate(media)}><RefreshCw size={13} />重新生成</button>}
        {onEdit && media.type === 'image' && <button type="button" disabled={unavailable || (!media.path && !media.url)}
          onClick={() => onEdit(media)}><ImagePlus size={13} />继续编辑</button>}
      </figcaption>
    </figure>
  );
}
