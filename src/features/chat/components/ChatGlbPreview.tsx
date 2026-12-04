import { Box, RotateCcw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatGeneratedFile } from '../model/chatTypes';
import { chatModelAssetUrl } from './chatGlbAsset';
import './chatGlbPreview.css';

function InteractiveModel({ file, onClose }: { file: ChatGeneratedFile; onClose: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const resetView = useRef<() => void>(undefined);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const element = canvas.current!;
    const lostContext = () => {
      controller.abort();
      resetView.current = undefined;
      setReady(false);
      setError('3D 显示资源已释放，收起后可重新预览。');
    };
    element.addEventListener('webglcontextlost', lostContext, { once: true });
    void (async () => {
      const { openChatGlb } = await import('./chatGlbViewer');
      controller.signal.throwIfAborted();
      const reset = await openChatGlb(element, file.path, controller.signal);
      if (!controller.signal.aborted) {
        resetView.current = reset;
        setReady(true);
      }
    })().catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法加载模型预览。');
    });
    return () => {
      element.removeEventListener('webglcontextlost', lostContext);
      controller.abort();
      resetView.current = undefined;
    };
  }, [file.path]);
  return <div className="chat-glb-preview">
    <div className="chat-glb-preview__stage">
      <canvas ref={canvas} aria-label={file.name + ' 交互模型'} data-three-scene-interactive="true" />
      {!ready && <span role="status">{error || '正在加载 3D 模型…'}</span>}
    </div>
    <div className="chat-glb-preview__controls">
      {ready && <small>拖动旋转 · 滚轮或双指缩放</small>}
      <button type="button" disabled={!ready} onClick={() => resetView.current?.()}><RotateCcw size={13} />复位视角</button>
      <button type="button" onClick={onClose}><X size={14} />收起预览</button>
    </div>
  </div>;
}

export function ChatGlbPreview({ file }: { file: ChatGeneratedFile }) {
  const [open, setOpen] = useState(false);
  const [failedPoster, setFailedPoster] = useState<string>();
  const poster = chatModelAssetUrl(file.previewPath, 'png');
  if (open) return <InteractiveModel file={file} onClose={() => setOpen(false)} />;
  return <button type="button" className="chat-glb-preview chat-glb-preview__poster" onClick={() => setOpen(true)}
    aria-label={'交互预览 ' + file.name}>
    {poster && poster !== failedPoster && <img src={poster} alt="" loading="lazy" decoding="async" onError={() => setFailedPoster(poster)} />}
    <span><Box size={15} />交互预览</span>
  </button>;
}
