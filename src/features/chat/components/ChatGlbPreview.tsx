import { Box, RotateCcw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatGeneratedFile } from '../model/chatTypes';
import { chatModelAssetUrl } from './chatGlbAsset';
import type { ChatModelViewer, ModelView } from './chatGlbViewer';
import './chatGlbPreview.css';

const views: [ModelView, string][] = [['perspective', '透视'], ['front', '正面'], ['right', '右侧'], ['top', '俯视']];
type PreviewProps = { file: ChatGeneratedFile; directPlan?: unknown };

function InteractiveModel({ file, directPlan, onClose }: PreviewProps & { onClose: () => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  // A delivered file revision is immutable. Re-parsing chat history can give
  // it a new plan object without changing that revision or its camera.
  const [plan] = useState(() => directPlan);
  const viewer = useRef<ChatModelViewer | undefined>(undefined);
  const camera = useRef<ReturnType<ChatModelViewer['cameraState']> | undefined>(undefined);
  const selectedStep = useRef<number | undefined>(undefined);
  const [active, setActive] = useState(plan === undefined || typeof IntersectionObserver === 'undefined');
  const [names, setNames] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [step, setStep] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!stage.current || typeof IntersectionObserver === 'undefined') return;
    let release: number | undefined;
    let current = true;
    const observer = new IntersectionObserver(entries => {
      if (!current) return;
      window.clearTimeout(release);
      if (entries[entries.length - 1]?.isIntersecting) {
        setActive(true);
        setReady(!!viewer.current);
      } else release = window.setTimeout(() => setActive(false), 300);
    }, { rootMargin: '150px' });
    observer.observe(stage.current);
    return () => {
      current = false;
      window.clearTimeout(release);
      observer.disconnect();
    };
  }, []);
  useEffect(() => {
    if (!active || error) return;
    const controller = new AbortController();
    const element = canvas.current!;
    const lostContext = () => {
      controller.abort();
      viewer.current = undefined;
      setReady(false);
      setError('3D 显示资源已释放，收起后可重新预览。');
    };
    element.addEventListener('webglcontextlost', lostContext, { once: true });
    const load = async () => {
      const { openChatGlb } = await import('./chatGlbViewer');
      controller.signal.throwIfAborted();
      const model = await openChatGlb(element, file.path, controller.signal, plan, camera.current);
      if (!controller.signal.aborted) {
        viewer.current = model;
        const next = selectedStep.current ?? model.names.length;
        if (next < model.names.length) model.showThrough(next);
        setStep(next);
        setNames(model.names);
        setReady(true);
      }
    };
    void load().catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法加载模型预览。');
    });
    return () => {
      // Keep only numeric camera coordinates, never a closed Three.js scene.
      if (viewer.current) camera.current = viewer.current.cameraState();
      viewer.current = undefined;
      element.removeEventListener('webglcontextlost', lostContext);
      controller.abort();
    };
  }, [active, error, file.path, plan]);
  const count = names.length;
  const interactive = active && ready;
  const selectStep = (next: number) => {
    viewer.current?.showThrough(next);
    selectedStep.current = next;
    setStep(next);
  };
  return <div className="chat-glb-preview" data-direct-model={plan !== undefined || undefined}>
    <div ref={stage} className="chat-glb-preview__stage">
      {/* Disposing a renderer deliberately loses its context. Resume on a new canvas. */}
      {active && <canvas ref={canvas} aria-label={file.name + ' 交互模型'} data-three-scene-interactive="true" />}
      {!interactive && <span role="status">{error || '正在加载 3D 模型…'}</span>}
    </div>
    {count > 1 && <div className="chat-glb-preview__steps" role="group" aria-label="按部件分步查看">
      <label>分步查看
        <input type="range" min={1} max={count} step={1} value={step} disabled={!interactive} aria-label="显示前几个部件"
          onChange={event => selectStep(event.currentTarget.valueAsNumber)} />
      </label>
      <output title={names[step - 1]}>{step}/{count} · {step === count ? '完整模型' : names[step - 1]}</output>
      <button type="button" disabled={!interactive || step === count} onClick={() => selectStep(count)}>显示全部</button>
    </div>}
    <div className="chat-glb-preview__controls">
      {interactive && <small>拖动旋转 · 滚轮或双指缩放</small>}
      {count > 0 && <div role="group" aria-label="模型视角">
        {views.map(([view, label]) => <button key={view} type="button" disabled={!interactive} onClick={() => viewer.current?.reset(view)}>{label}</button>)}
      </div>}
      <button type="button" disabled={!interactive} onClick={() => viewer.current?.reset()}><RotateCcw size={13} />复位视角</button>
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
