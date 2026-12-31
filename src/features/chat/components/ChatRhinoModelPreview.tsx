import { invoke } from '@tauri-apps/api/core';
import { Box, Camera, Grid2x2, Layers } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatGeneratedMedia } from '../model/chatTypes';
import { chatModelAssetUrl } from './chatGlbAsset';

type Props = {
  path: string;
  conversationId?: string;
  previewPath?: string;
  studioView?: 'product' | 'exploded';
  onPreview?: (media: ChatGeneratedMedia, related: ChatGeneratedMedia[]) => void;
};

const views = {
  render: { label: '渲染预览', icon: Box, loading: '正在渲染模型…' },
  sheet: { label: '四视图', icon: Grid2x2, loading: '正在加载四视图…' },
  product: { label: '效果图', icon: Camera, loading: '正在用 Blender 渲染效果图…' },
  exploded: { label: '爆炸图', icon: Layers, loading: '正在用 Blender 渲染爆炸图…' },
};
type View = keyof typeof views;
const localViews = ['render', 'sheet'] as const;
const allViews = [...localViews, 'product', 'exploded'] as const;
type Result = { path: string; url: string; error?: never } | { path?: never; error: string } | null;

function previewFile(path: string | null): Result {
  if (!path) return null;
  const url = chatModelAssetUrl(path, 'png');
  return url ? { path, url } : { error: '无法读取预览图片' };
}

// The native renderer already serializes all views, but an IPC request cannot
// be withdrawn. Keep waiting jobs here so scrolling or switching chats can
// remove them before they start Rhino or Blender.
const pending = new Set<() => void>();
let rendering = false;
function queueRender(load: () => Promise<void>) {
  const run = () => {
    pending.delete(run);
    rendering = true;
    void load().finally(() => {
      rendering = false;
      pending.values().next().value?.();
    });
  };
  if (rendering) pending.add(run);
  else run();
  return () => pending.delete(run);
}

export function ChatRhinoModelPreview(props: Props) {
  return <ModelViews key={JSON.stringify([props.conversationId, props.path, props.previewPath, props.studioView])} {...props} />;
}

function ModelViews({ path, conversationId, previewPath, studioView, onPreview }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const triedPoster = useRef(false);
  const requests = useRef<Partial<Record<View, Promise<string | null>>>>({});
  const [selected, setSelected] = useState<View>(conversationId ? studioView ?? 'render' : 'sheet');
  const [results, setResults] = useState<Partial<Record<View, Result>>>(() => {
    const poster = previewPath && previewFile(previewPath);
    return poster && poster.path ? { sheet: poster } : {};
  });
  const unavailable = (key: View) => results[key] !== undefined && !results[key]?.path;
  // Never launch Blender as a fallback or switch from one studio job to another.
  const view = conversationId && unavailable(selected)
    ? localViews.find(key => !unavailable(key)) ?? selected : selected;
  const result = results[view];
  // Keep the saved poster usable until the requested view is ready. Never use
  // a live viewport, which could already show a different model revision.
  const displayed = result === undefined ? localViews.find(key => results[key]?.path) ?? view : view;
  const image = results[displayed];
  useEffect(() => {
    if (!conversationId || result !== undefined) return;
    let current = true;
    let observer: IntersectionObserver | undefined;
    let cancel: (() => void) | undefined;
    const load = async () => {
      observer?.disconnect();
      const args = view === 'sheet' ? { conversationId, path } : { conversationId, path, view };
      const save = (value: Result) => {
        if (!current) return;
        delete requests.current[view];
        setResults(old => ({ ...old, [view]: value }));
      };
      // Switching tabs does not cancel a native render. Reuse the same job
      // when switching back, without letting its completion change selection.
      try {
        const request = requests.current[view] ??= invoke<string | null>('chat_rhino_model_preview', args);
        save(previewFile(await request));
      } catch (reason) {
        save({ error: String(reason || '无法生成模型预览') });
      }
    };
    const element = container.current;
    if (requests.current[view]) void load();
    else if (element && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        if (!current || requests.current[view]) return;
        if (entries[entries.length - 1]?.isIntersecting) cancel ??= queueRender(load);
        else { cancel?.(); cancel = undefined; }
      }, { rootMargin: '240px' });
      observer.observe(element);
    } else cancel = queueRender(load);
    return () => { current = false; cancel?.(); observer?.disconnect(); };
  }, [conversationId, path, result, view]);

  const name = path.split(/[\\/]/).pop() || 'Rhino 模型';
  const choose = (next: View) => {
    if (unavailable(next)) setResults(old => ({ ...old, [next]: !conversationId && previewPath ? previewFile(previewPath) : undefined }));
    setSelected(next);
  };
  if (!conversationId && !result) return null;
  const error = result?.error || (result === null ? results.render?.error || results.sheet?.error || '预览暂不可用' : '');
  const studioFailed = (selected === 'product' || selected === 'exploded') && unavailable(selected);
  const reason = results[selected]?.error ?? '';
  const studioStatus = reason.includes('没有找到已安装的 Blender') ? '未找到 Blender，无法生成' + views[selected].label
    : 'Blender ' + views[selected].label + (reason.includes('超时') ? '渲染超时' : '生成失败');
  const progress = result === undefined ? views[view].loading : result?.path && view !== selected ? '已显示' + views[view].label : '';
  const status = studioFailed ? [studioStatus, progress].filter(Boolean).join('，')
    : view !== selected && result?.path ? (selected === 'render' ? '渲染' : '四视图') + '暂不可用，' + progress : progress;
  const thumbnail = image?.path && <img key={displayed + image.path} src={image.url} alt="Rhino 模型预览"
    title={name + ' · ' + views[displayed].label} loading="lazy" onError={() => {
      // An invalid poster on an old receipt can be regenerated from the archive.
      const regenerate = displayed === 'sheet' && image.path === previewPath && !!conversationId && !triedPoster.current;
      if (regenerate) triedPoster.current = true;
      setResults(old => old[displayed] === image
        ? { ...old, [displayed]: regenerate ? undefined : { error: '无法读取预览图片' } } : old);
    }} />;
  return <div ref={container} className="chat-rhino-preview" aria-label={name + ' 预览'} data-model-view={displayed}>
    {conversationId && <div className="chat-rhino-views" role="group" aria-label="模型视图">
      {allViews.map(key => {
        const { label, icon: Icon } = views[key];
        const retry = unavailable(key);
        return <button key={key} type="button" aria-pressed={key === view} onClick={() => choose(key)}
          title={retry ? '重新加载' + label : label}><Icon size={13} aria-hidden="true" />{label}</button>;
      })}
      {status && <span role="status">{status}</span>}
    </div>}
    {error.includes('没有已连接的 Rhino 9 后台插件') && <span role="status">连接 Rhino 9 后台插件后可重新加载预览。</span>}
    {error ? <button type="button" title={error} onClick={() => choose(view)}>重新加载模型预览</button>
      : image?.path && onPreview ? <button type="button" aria-label={'放大预览 ' + name} onClick={() => {
        const media: ChatGeneratedMedia = { id: 'rhino-preview:' + displayed + ':' + path, name, type: 'image', path: image.path };
        onPreview(media, [media]);
      }}>{thumbnail}</button>
      : thumbnail}
  </div>;
}
