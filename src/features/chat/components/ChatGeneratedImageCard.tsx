import { ArrowUpRight, FolderCheck, ImagePlus, Maximize2, RefreshCw } from 'lucide-react';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { useEffect, useState } from 'react';
import { getAssetById } from '../../../services/assetsApi';
import { getDurableAiMediaSource } from '../../aiImageResultRecovery';
import { subscribeToCachedChatImage } from '../../generatedImageCache';
import type { BufferItem } from '../../../types';

export function useCachedChatImage(media: ChatGeneratedMedia) {
  const [asset, setAsset] = useState<BufferItem>();
  const id = media?.type === 'image' && !media.path && media.url?.startsWith('https://') ? media.assetId : undefined;
  const source = id ? getDurableAiMediaSource(media) : '';
  useEffect(() => {
    if (!id) return;
    let active = true;
    const accept = (current: BufferItem | null) => {
      if (active && current?.type === 'image' && current.path && getDurableAiMediaSource(current) === source) setAsset(current);
    };
    const unsubscribe = subscribeToCachedChatImage(id, accept);
    void getAssetById(id).then(accept).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, [id, source]);
  return id && asset?.id === id && getDurableAiMediaSource(asset) === source
    ? { ...media, path: asset.path, thumbnail: asset.thumbnail ?? media.thumbnail } : media;
}

export const generatedMediaSource = (media: ChatGeneratedMedia, original = false) => {
  const fullSource = media.path || media.url || '';
  const animatedGif = /^data:image\/gif[;,]|\.gif(?:[?#]|$)/i.test(fullSource);
  const source = (!original && !animatedGif && media.thumbnail) || fullSource || media.thumbnail || '';
  if (!source || /^(?:https?:|data:|blob:|asset:)/i.test(source)) return source;
  try { return convertFileSrc(source); } catch (_) { return source; }
};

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
  const media = useCachedChatImage(originalMedia);
  const source = generatedMediaSource(media);
  const image = <img src={source} alt={media.name || media.prompt || 'AI 生成图片'}
    className="chat-generated-media__asset" loading="lazy" decoding="async" draggable={false} />;
  return (
    <figure className="chat-generated-media">
      {media.type === 'video' ? (
        <video src={source} controls preload="metadata" className="chat-generated-media__asset" />
      ) : onPreview ? <button type="button" className="chat-generated-media__preview" aria-label="放大预览图片"
        onClick={() => onPreview(media)}>{image}<Maximize2 aria-hidden="true" /></button> : image}
      <figcaption className="chat-generated-media__actions">
        {media.assetId && <span className="chat-generated-media__saved"><FolderCheck size={12} />已保存到素材库</span>}
        {onAddToCanvas && media.assetId && (
          <button type="button" onClick={() => onAddToCanvas(media)}><ArrowUpRight size={13} />发送到画布</button>
        )}
        {onRegenerate && <button type="button" onClick={() => onRegenerate(media)}><RefreshCw size={13} />重新生成</button>}
        {onEdit && media.type === 'image' && <button type="button" onClick={() => onEdit(media)}><ImagePlus size={13} />继续编辑</button>}
      </figcaption>
    </figure>
  );
}
