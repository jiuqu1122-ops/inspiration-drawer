import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { ReplyFileLink } from './ModelFileLink';

type Props = {
  path: string; src: string; alt: string; messageId: string; conversationId: string; requestId?: string;
  onPreview?: (media: ChatGeneratedMedia, related?: ChatGeneratedMedia[]) => void;
};

// Only the native reader may authorize and decode a snapshot. A path in Markdown
// alone grants neither asset URL access nor permission to open the original.
export function useReplyImage(conversationId: string, messageId: string, path: string, callId?: string) {
  const container = useRef<HTMLSpanElement>(null);
  const [snapshot, setSnapshot] = useState<string | null>();
  useEffect(() => {
    let alive = true;
    let started = false;
    const load = () => {
      if (started || !alive) return;
      started = true;
      void invoke<string>('chat_preview_reply_image', { conversationId, messageId, path, ...(callId && { callId }) })
        .then(value => {
          if (alive) setSnapshot(/^data:image\/(?:png|jpeg|webp);base64,/.test(value) ? value : null);
        }).catch(() => { if (alive) setSnapshot(null); });
    };
    const observer = typeof IntersectionObserver === 'undefined' ? undefined :
      new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); load(); }
      }, { rootMargin: '320px' });
    if (observer && container.current) observer.observe(container.current);
    else load();
    return () => { alive = false; observer?.disconnect(); };
  }, [conversationId, messageId, path, callId]);
  return { container, snapshot, setSnapshot };
}

export function ChatReplyImage({ path, src, alt, messageId, conversationId, requestId, onPreview }: Props) {
  const { container, snapshot, setSnapshot } = useReplyImage(conversationId, messageId, path);
  const title = alt || path.split(/[\\/]/).pop() || '图片';
  const image = snapshot && <img src={snapshot} alt={title} onError={() => setSnapshot(null)} />;
  return <span ref={container} className="chat-reply-image">
    {snapshot ? (onPreview ? <button type="button" aria-label={'放大查看 · ' + title} onClick={() => {
      const media: ChatGeneratedMedia = { id: messageId + '-' + path, type: 'image', url: snapshot, name: title };
      onPreview(media, [media]);
    }}>{image}</button> : image) : null}
    <span><ReplyFileLink path={path} href={src} conversationId={conversationId} requestId={requestId} model={false}>{title}</ReplyFileLink>
      {snapshot === null && <small>预览不可用，可定位原文件</small>}
    </span>
  </span>;
}
