import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import type { ChatGeneratedMedia } from '../model/chatTypes';

type Props = {
  path: string;
  conversationId?: string;
  previewPath?: string;
  onPreview?: (media: ChatGeneratedMedia, related: ChatGeneratedMedia[]) => void;
};

export function ChatRhinoModelPreview({ path, conversationId, previewPath, onPreview }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const [generated, setGenerated] = useState<string | null>();
  const [broken, setBroken] = useState<string>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const supplied = previewPath && previewPath !== broken ? previewPath : undefined;
  useEffect(() => {
    if (supplied || !conversationId) return;
    let current = true;
    const load = () => {
      void invoke<string | null>('chat_rhino_model_preview', { conversationId, path }).then(result => {
        if (current) setGenerated(result);
      }).catch(reason => { if (current) setError(String(reason || '无法生成模型预览')); });
    };
    const element = container.current;
    let observer: IntersectionObserver | undefined;
    if (element && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); load(); }
      }, { rootMargin: '240px' });
      observer.observe(element);
    } else load();
    return () => { current = false; observer?.disconnect(); };
  }, [conversationId, path, supplied, attempt]);

  const imagePath = supplied || generated;
  if (generated === null && !supplied) return null;
  const name = path.split(/[\\/]/).pop() || 'Rhino 模型';
  const retry = () => { setError(''); setGenerated(undefined); setAttempt(value => value + 1); };
  const image = imagePath && <img src={convertFileSrc(imagePath)} alt="Rhino 模型预览" title={name}
    loading="lazy" onError={() => { if (supplied && conversationId) setBroken(supplied); else setError('无法读取预览图片'); }} />;
  return <div ref={container} className="chat-rhino-preview" aria-label={name + ' 预览'}>
    {error.includes('没有已连接的 Rhino 9 后台插件') && <span role="status">连接 Rhino 9 后台插件后可重新加载预览。</span>}
    {error ? <button type="button" title={error} onClick={retry}>重新加载模型预览</button>
      : imagePath && onPreview ? <button type="button" aria-label={'放大预览 ' + name} onClick={() => {
        const media: ChatGeneratedMedia = { id: 'rhino-preview:' + path, name, type: 'image', path: imagePath };
        onPreview(media, [media]);
      }}>{image}</button>
      : image || <span role="status">正在加载模型预览…</span>}
  </div>;
}
