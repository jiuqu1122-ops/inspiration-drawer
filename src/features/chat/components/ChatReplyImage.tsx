import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { ReplyFileLink } from './ModelFileLink';
import { queueImagePreview, useImagePreviewWindow } from './useImagePreviewWindow';

type Props = {
  path: string; src: string; alt: string; messageId: string; conversationId: string; requestId?: string;
  onPreview?: (media: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => void;
};

// Only the native reader may authorize and decode a snapshot. A path in Markdown
// alone grants neither asset URL access nor permission to open the original.
export function useReplyImage(conversationId: string, messageId: string, path: string, callId?: string) {
  const { container, active, placeholder } = useImagePreviewWindow<HTMLSpanElement>();
  const [snapshot, setSnapshot] = useState<string | null>();
  useEffect(() => {
    setSnapshot(undefined);
    if (!active) return;
    let alive = true;
    const cancel = queueImagePreview(async () => {
      try {
        const value = await invoke<string>('chat_preview_reply_image', { conversationId, messageId, path, ...(callId && { callId }) });
        if (alive) setSnapshot(/^data:image\/(?:png|jpeg|webp);base64,/.test(value) ? value : null);
      } catch { if (alive) setSnapshot(null); }
    });
    return () => { alive = false; cancel(); };
  }, [conversationId, messageId, path, callId, active]);
  return { container, snapshot, setSnapshot, placeholder: snapshot === undefined ? placeholder : undefined };
}

export function ChatReplyImage({ path, src, alt, messageId, conversationId, requestId, onPreview }: Props) {
  const { container, snapshot, setSnapshot, placeholder } = useReplyImage(conversationId, messageId, path);
  const title = alt || path.split(/[\\/]/).pop() || '图片';
  const image = snapshot && <img src={snapshot} alt={title} decoding="async" onError={() => setSnapshot(null)} />;
  return <span ref={container} className="chat-reply-image" style={placeholder}>
    {snapshot ? (onPreview ? <button type="button" aria-label={'放大查看 · ' + title} onClick={() => {
      const media: ChatGeneratedMedia = { id: messageId + '-' + path, type: 'image', url: snapshot, name: title };
      onPreview(media, [media]);
    }}>{image}</button> : image) : null}
    <span><ReplyFileLink path={path} href={src} conversationId={conversationId} requestId={requestId} model={false}>{title}</ReplyFileLink>
      {snapshot === null && <small>预览不可用，可定位原文件</small>}
    </span>
  </span>;
}
