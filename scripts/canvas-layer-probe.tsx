// Isolated local fixture for the production node, selection, actions and exports.
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/index.css';
import type { CanvasImageItem } from '../src/features/canvasModel';
import { CanvasNode } from '../src/features/canvas/components/CanvasNode';
import { CanvasLayerSelection, type LayerPreviewSelection } from '../src/features/canvas/layers/CanvasLayerSelection';
import {
  appendCanvasLayerReference, canvasLayerInputSource, canvasLayerReplacement, layerSourceKey, makeLayerOperationNode, observeCanvasLayerRun,
  patchLayerOperation, startCanvasLayerRun, updateCanvasLayerGroup, type CanvasLayerContext,
} from '../src/features/canvas/layers/canvasLayerActions';
import { exportLayerGroup } from '../src/features/canvas/layers/canvasLayerExport';
import { normalizeLayerInput } from '../src/features/canvas/layers/canvasLayerAssets';
import { canvasLayerMockUrl } from '../src/features/canvas/layers/canvasLayerApi';
import type { LayerSelection } from '../src/features/canvas/layers/canvasLayerTypes';
import { sanitizeCanvasPersistedState } from '../src/utils/canvasSerialization';

const posterUrl = canvasLayerMockUrl + '/fixture/poster.png';
const poster: CanvasImageItem = { id: 'poster', x: 35, y: 40, width: 208, height: 260,
  item: { id: 'poster', type: 'image', url: posterUrl, content: '', name: '海报原图', createdAt: Date.now() } };
const key = 'layer-canvas-probe-v1';
const ignored = () => {};
const fileData = async (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = reject;
  reader.readAsDataURL(blob);
});
function Probe() {
  const [boards, setBoards] = useState<Record<string, CanvasImageItem[]>>(() => {
    try { const saved = localStorage.getItem(key); if (saved) return JSON.parse(saved); } catch { /* Start fresh. */ }
    return { original: [poster], other: [] };
  });
  const live = useRef(boards);
  const active = useRef('original');
  const [board, setBoard] = useState('original');
  const [zoom, setZoom] = useState(1);
  const [hidden, setHidden] = useState(false);
  const [preview, setPreview] = useState<LayerPreviewSelection & { src: string }>();
  const [imageZoom, setImageZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [notice, setNotice] = useState('');
  const history = useRef<Record<string, CanvasImageItem[][]>>({});
  const hovered = useRef('');
  const save = () => {
    const clean = Object.fromEntries(Object.entries(live.current).map(([id, items]) =>
      [id, sanitizeCanvasPersistedState({ items, size: { width: 2400, height: 1500 }, scale: 1 }).items]));
    localStorage.setItem(key, JSON.stringify(clean));
  };
  const replace = (id: string, items: CanvasImageItem[]) => {
    live.current = { ...live.current, [id]: items };
    setBoards(live.current);
    save();
  };
  const ctx: CanvasLayerContext = {
    canvasId: () => active.current,
    getItems: () => live.current[active.current],
    append: (items, label) => { ctx.undo(label); replace(active.current, [...ctx.getItems(), ...items]); return items.length; },
    update: (id, nodeId, update) => replace(id, live.current[id].map(item => item.id === nodeId ? update(item) : item)),
    read: async url => url.startsWith('data:') ? url : fileData(await (await fetch(url)).blob()),
    undo: () => (history.current[active.current] ??= []).push(ctx.getItems()),
    toast: setNotice,
  };
  useEffect(() => {
    for (const item of ctx.getItems()) if (item.layerResult?.status === 'processing') observeCanvasLayerRun(ctx, active.current, item);
  }, [board]);
  const items = boards[board] ?? [];
  const onPan = (event: PointerEvent<HTMLDivElement>) => {
    const start = { x: event.clientX, y: event.clientY };
    const apply = (e: globalThis.PointerEvent) => setPan({ x: pan.x + e.clientX - start.x, y: pan.y + e.clientY - start.y });
    window.addEventListener('pointermove', apply);
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', apply), { once: true });
  };
  const scope = {
    canvasItemsById: new Map(items.map(item => [item.id, item])), canvasHoveredItemIdRef: hovered,
    startCanvasItemDrag: ignored, openCanvasContextMenu: ignored, updateCanvasSelection: ignored,
    patchCanvasLayerOperation: (id: string, patch: Parameters<typeof patchLayerOperation>[2]) => patchLayerOperation(ctx, id, patch),
    startCanvasLayerOperation: (id: string, mode: Parameters<typeof startCanvasLayerRun>[2], expectedCredits: string) => startCanvasLayerRun(ctx, id, mode, expectedCredits),
    resumeCanvasLayerOperation: (item: CanvasImageItem) => observeCanvasLayerRun(ctx, board, item),
    updateCanvasLayerStack: (id: string, edit: Parameters<typeof updateCanvasLayerGroup>[2], label: string) => updateCanvasLayerGroup(ctx, id, edit, label),
    referenceCanvasLayer: (id: string, layerId: string, edit: boolean) => appendCanvasLayerReference(ctx, id, layerId, edit),
    applyCanvasLayerReplacement: (item: CanvasImageItem) => canvasLayerReplacement(ctx, item),
    canReplaceCanvasLayerResult: (item: CanvasImageItem) => item.layerResult?.asset?.alpha,
    exportCanvasLayerStack: exportLayerGroup, openSelectedImagePreview: ignored,
    showToast: setNotice, undoLastCanvasChange: () => { const prev = history.current[board]?.pop(); if (prev) replace(board, prev); },
    importCanvasLayerImage: async (id: string, file: File) => {
      const url = await normalizeLayerInput(await fileData(file));
      const response = await fetch(canvasLayerMockUrl + '/fixture/cache', { method: 'POST',
        body: JSON.stringify({ image: url }), headers: { 'content-type': 'application/json' } });
      const cached = await response.json() as { url: string };
      const item = ctx.getItems().find(node => node.id === id);
      if (!item || !cached.url) return;
      const sourceId = crypto.randomUUID();
      ctx.append([{ ...poster, id: sourceId, item: { ...poster.item, name: file.name, url: cached.url } }], '导入');
      ctx.update(board, item.id, node => ({ ...node, inputs: [sourceId] }));
    },
    openCanvasLayerSelection: (id: string) => {
      const item = ctx.getItems().find(node => node.id === id);
      const source = ctx.getItems().find(node => node.id === item?.inputs?.[0]);
      const src = canvasLayerInputSource(source);
      if (!src || !source) return;
      const change = (value?: LayerSelection) => {
        patchLayerOperation(ctx, id, { selection: value ? { sourceId: source.id, source: layerSourceKey(src), value } : undefined });
        setPreview(current => current && { ...current, value });
      };
      setImageZoom(1); setPan({ x: 0, y: 0 });
      setPreview({ src, value: item?.layerOperation?.selection?.value, onChange: change });
    },
  };
  return <div className="min-h-screen bg-stone-100 text-stone-900">
    <header className="flex items-center gap-3 border-b border-stone-400 bg-white p-3 text-sm">
      <button onClick={() => ctx.append([makeLayerOperationNode({ x: 310, y: 40 }, ['poster'])], '添加')}>从海报创建节点</button>
      <button onClick={() => ctx.append([makeLayerOperationNode({ x: 310, y: 40 })], '添加')}>新建空节点</button>
      <button onClick={() => { active.current = board === 'original' ? 'other' : 'original'; setBoard(active.current); }}>切换画布</button>
      <button onClick={() => setHidden(value => !value)}>{hidden ? '显示节点' : '关闭节点视图'}</button>
      <button onClick={() => setZoom(value => value < 0.9 ? 1 : 0.72)}>切换缩放</button>
      <button onClick={() => { save(); location.reload(); }}>保存重开</button>
      <span role="status">{notice}</span>
    </header>
    <section aria-label="测试画布" style={{ height: 'calc(100vh - 48px)', overflow: 'auto' }}>
      {!hidden && <div className="work-area" style={{ position: 'relative', width: 2300, height: 1100, transform: `scale(${zoom})`, transformOrigin: 'top left',
        backgroundImage: 'radial-gradient(#bdb6ad 1px, transparent 1px)', backgroundSize: '14px 14px' }}>
        <svg aria-hidden className="pointer-events-none absolute inset-0 h-full w-full">
          {items.flatMap(target => (target.inputs ?? []).map(id => {
            const source = items.find(item => item.id === id);
            return source && <line key={id + ':' + target.id} x1={source.x + source.width} y1={source.y + source.height / 2}
              x2={target.x} y2={target.y + target.height / 2} stroke="#50a4b9" strokeWidth="2" />;
          }))}
        </svg>
        {items.map(item => item.layerOperation || item.layerResult ? <CanvasNode key={item.id} canvasItem={item}
          scope={{ ...scope, canvasLayersUi: scope }} canvasItemsRef={{ current: items }} />
          : <img key={item.id} className="absolute rounded-lg shadow" alt={item.item.name} src={item.item.url}
            style={{ left: item.x, top: item.y, width: item.width, height: item.height, objectFit: 'contain' }} />)}
      </div>}
    </section>
    {preview && <div className="fixed inset-0 flex items-center justify-center bg-stone-950/85" onWheel={event => setImageZoom(value => Math.max(0.2, value + (event.deltaY < 0 ? 0.14 : -0.14)))}>
      <button className="absolute right-5 top-4 z-[10004] rounded bg-white px-2 py-1" onClick={() => setPreview(undefined)}>完成选区</button>
      <CanvasLayerSelection src={preview.src} selection={preview} style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${imageZoom})` }} onPan={onPan} />
    </div>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<Probe />);
