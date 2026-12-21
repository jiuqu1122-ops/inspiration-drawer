import { Box, RotateCcw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatGeneratedFile } from '../model/chatTypes';
import { chatModelAssetUrl } from './chatGlbAsset';
import type { ChatModelViewer, ModelView } from './chatGlbViewer';
import './chatGlbPreview.css';

const views: [ModelView, string][] = [['perspective', '透视'], ['front', '正面'], ['right', '右侧'], ['top', '俯视']];
type PreviewProps = { file: ChatGeneratedFile; directPlan?: unknown };

function InteractiveModel({ file, directPlan, onClose }: PreviewProps & { onClose: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // A delivered file revision is immutable. Re-parsing chat history can give
  // it a new plan object without changing that revision or its camera.
  const [plan] = useState(() => directPlan);
  const [viewer, setViewer] = useState<ChatModelViewer>();
  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const element = canvas.current!;
    const lostContext = () => {
      controller.abort();
      setViewer(undefined);
      setError('3D 显示资源已释放，收起后可重新预览。');
    };
    element.addEventListener('webglcontextlost', lostContext, { once: true });
    const load = async () => {
      const { openChatGlb } = await import('./chatGlbViewer');
      controller.signal.throwIfAborted();
      const model = await openChatGlb(element, file.path, controller.signal, plan);
      if (!controller.signal.aborted) {
        setStep(model.names.length);
        setViewer(model);
      }
    };
    const show = () => void load().catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法加载模型预览。');
    });
    // Direct attachments open by default. Do not allocate a WebGL context for
    // every historic model above the visible conversation.
    let observer: IntersectionObserver | undefined;
    if (plan !== undefined && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer?.disconnect();
        show();
      }, { rootMargin: '150px' });
      observer.observe(element);
    } else show();
    return () => {
      observer?.disconnect();
      element.removeEventListener('webglcontextlost', lostContext);
      controller.abort();
    };
  }, [file.path, plan]);
  const count = viewer?.names.length ?? 0;
  const selectStep = (next: number) => {
    viewer?.showThrough(next);
    setStep(next);
  };
  return <div className="chat-glb-preview" data-direct-model={plan !== undefined || undefined}>
    <div className="chat-glb-preview__stage">
      <canvas ref={canvas} aria-label={file.name + ' 交互模型'} data-three-scene-interactive="true" />
      {!viewer && <span role="status">{error || '正在加载 3D 模型…'}</span>}
    </div>
    {viewer && count > 1 && <div className="chat-glb-preview__steps" role="group" aria-label="按部件分步查看">
      <label>分步查看
        <input type="range" min={1} max={count} step={1} value={step} aria-label="显示前几个部件"
          onChange={event => selectStep(event.currentTarget.valueAsNumber)} />
      </label>
      <output title={viewer.names[step - 1]}>{step}/{count} · {step === count ? '完整模型' : viewer.names[step - 1]}</output>
      <button type="button" disabled={step === count} onClick={() => selectStep(count)}>显示全部</button>
    </div>}
    <div className="chat-glb-preview__controls">
      {viewer && <small>拖动旋转 · 滚轮或双指缩放</small>}
      {viewer && count > 0 && <div role="group" aria-label="模型视角">
        {views.map(([view, label]) => <button key={view} type="button" onClick={() => viewer.reset(view)}>{label}</button>)}
      </div>}
      <button type="button" disabled={!viewer} onClick={() => viewer?.reset()}><RotateCcw size={13} />复位视角</button>
      <button type="button" onClick={onClose}><X size={14} />收起预览</button>
    </div>
  </div>;
}

export function ChatGlbPreview({ file, directPlan }: PreviewProps) {
  const [open, setOpen] = useState(directPlan !== undefined);
  const [failedPoster, setFailedPoster] = useState<string>();
  const poster = directPlan === undefined ? chatModelAssetUrl(file.previewPath, 'png') : undefined;
  if (open) return <InteractiveModel file={file} directPlan={directPlan} onClose={() => setOpen(false)} />;
  return <button type="button" className="chat-glb-preview chat-glb-preview__poster" onClick={() => setOpen(true)}
    aria-label={'交互预览 ' + file.name}>
    {poster && poster !== failedPoster && <img src={poster} alt="" loading="lazy" decoding="async" onError={() => setFailedPoster(poster)} />}
    <span><Box size={15} />交互预览</span>
  </button>;
}
