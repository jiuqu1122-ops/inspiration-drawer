import { ArrowDown, ArrowUp, ChevronDown, Download, Eye, EyeOff, GripHorizontal, ImagePlus, Layers2, LockKeyhole, Scan, Undo2, Upload } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { CanvasRunAction } from '../../../components/CanvasAiRunButton';
import { RoundedSelect, type RoundedSelectOption } from '../../../components/RoundedSelect';
import { CANVAS_AI_NODE_SELECT_MENU_CLASS, CANVAS_AI_NODE_SELECT_OPTION_CLASS } from '../../../components/canvasAiNodeControlStyles';
import type { CanvasImageItem } from '../../canvasModel';
import { formatCanvasWorkingElapsed } from '../../canvasLocalMediaTools';
import { getCanvasItemThumbnailSource, getCanvasOriginalImageSource } from '../../../utils/canvasItemSelectors';
import { CanvasStableImage } from '../components/CanvasStableImage';
import { CanvasItemResizeHandles } from '../components/CanvasItemResizeHandles';
import { getLayerCatalog } from './canvasLayerApi';
import { canvasLayerInputSource, canvasLayerOriginalSource, layerSourceKey } from './canvasLayerActions';
import { alignCanvasLayers, layerOriginal, maxLayerScale } from './canvasLayerAlignment';
import { layerAssetUrl, orderedLayers } from './canvasLayerAssets';
import type { CanvasLayer, CanvasLayerGroup, LayerCatalog } from './canvasLayerTypes';
import './CanvasLayerNode.css';

const button = 'rounded-md bg-stone-200/65 px-2 py-1 text-xs font-semibold hover:bg-cyan-100 disabled:opacity-40 dark:bg-stone-700/80 dark:hover:bg-stone-600';
const layerExportOptions: RoundedSelectOption[] = [
  { value: '', label: '导出', hiddenInMenu: true },
  { value: 'zip', label: 'PNG 组' },
  { value: 'psd', label: 'PSD' },
];

function Frame({ scope, item, children, onDoubleClick, expanded }: { scope: Record<string, any>; item: CanvasImageItem; children: ReactNode; onDoubleClick?: () => void; expanded?: boolean }) {
  const group = item.layerResult?.group;
  const selected = scope.canvasSelectedIdsSet?.has(item.id);
  return <div data-canvas-item-id={item.id} data-canvas-selected-state={selected ? 'true' : undefined}
    className={`group/canvas-item absolute isolate ${item.layerOperation ? 'canvas-layer-operation' : group ? 'canvas-layer-group' : 'rounded-xl bg-white/95 shadow-lg dark:bg-stone-900/95'}`}
    style={{ left: item.x, top: item.y, width: item.width, height: item.height, contain: item.layerResult ? 'layout style' : undefined,
      zIndex: selected ? 2 : expanded ? 1 : 0 }}
    onPointerDown={event => scope.startCanvasItemDrag(event, item.id)}
    onPointerEnter={() => { scope.canvasHoveredItemIdRef.current = item.id; }}
    onPointerLeave={() => { if (scope.canvasHoveredItemIdRef.current === item.id) scope.canvasHoveredItemIdRef.current = ''; }}
    onContextMenu={event => {
      scope.updateCanvasSelection([item.id]);
      scope.openCanvasContextMenu(event, 'item', { itemId: item.id });
    }}
    onDoubleClick={event => { if (onDoubleClick) { event.stopPropagation(); onDoubleClick(); } }}>
    {group ? <div className="canvas-layer-group__card" style={{
      '--layer-scale': scope.canvasRenderScale ?? 1,
      '--layer-node-y': `${item.y}px`,
    } as CSSProperties}>
      <header className="canvas-layer-group__title" title="拖动整个图层组">
        <Layers2 size={15} aria-hidden="true" />
        <span className="truncate">{item.item.name} · {group.layers.length + 1} 层（含底图）</span>
        <GripHorizontal size={16} aria-hidden="true" className="canvas-layer-group__grip" />
      </header>
      {children}
      {selected && scope.canvasSelectedIdsSet.size === 1 && !scope.canvasAiPromptEditorSessions?.[item.id] &&
        <div className="canvas-layer-group__handles"><CanvasItemResizeHandles itemId={item.id}
          scale={scope.canvasRenderScale} onResize={scope.startCanvasItemResize} /></div>}
    </div> : children}
  </div>;
}

export function CanvasLayerNode({ scope, item }: { scope: Record<string, any>; item: CanvasImageItem }) {
  if (item.layerOperation) return <OperationCard scope={scope} item={item} />;
  return <ResultCard scope={scope} item={item} />;
}

function OperationCard({ scope, item }: { scope: Record<string, any>; item: CanvasImageItem }) {
  const config = item.layerOperation!;
  const [catalog, setCatalog] = useState<LayerCatalog>();
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const refresh = useCallback(() => {
    setError('');
    void getLayerCatalog().then(setCatalog).catch(() => { setCatalog(undefined); setError('无法读取可用能力和积分，请检查服务连接'); });
  }, []);
  const { mode } = config;
  const offer = catalog?.[mode]?.[0];
  const price = offer?.creditsPerRequest;
  const unit = offer?.creditsPerOutputImage;
  const creditLabel = price === undefined ? undefined
    : `${Number(unit ?? price).toLocaleString('zh-CN', { maximumFractionDigits: 6 })}${unit === undefined ? '积分' : ' 积分/层'}`;
  const source = scope.canvasItemsById.get(item.inputs?.[0]) as CanvasImageItem | undefined;
  const src = canvasLayerInputSource(source);
  const sourceName = source?.item.name || '已连接图片';
  const thumbnail = source?.item.type === 'image' ? getCanvasItemThumbnailSource(source.item) || src : src;
  const latest = scope.canvasItemsById.get(config.outputs?.[mode]) as CanvasImageItem | undefined;
  const busy = latest?.layerResult?.status === 'processing';
  const failed = latest?.layerResult?.status === 'failed';
  useEffect(refresh, [refresh, mode, failed]);
  const prompt = config.prompts?.[mode] ?? '';
  const promptLabel = mode === 'split' ? '拆分要求' : '修改要求（必填）';
  const selection = config.selection?.sourceId === source?.id && config.selection?.source === layerSourceKey(src) ? config.selection?.value : undefined;
  return <Frame scope={scope} item={item}>
    <header className="canvas-layer-operation__header">
      <Layers2 size={16} aria-hidden="true" />
      <span>图层操作</span>
    </header>
    <div className="canvas-layer-operation__body" data-no-drag="true" data-canvas-wheel-scroll="true"
      onPointerDown={event => event.stopPropagation()}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation(); } }}
      onDrop={event => { if (event.dataTransfer.files[0]) { event.preventDefault(); event.stopPropagation(); void scope.importCanvasLayerImage(item.id, event.dataTransfer.files[0]); } }}>
      <div className="canvas-layer-operation__modes" role="group" aria-label="操作模式">
        {(['split', 'edit'] as const).map(value => (
          <button key={value} type="button" aria-pressed={value === mode}
            onClick={() => scope.patchCanvasLayerOperation(item.id, { mode: value })}>
            {value === 'split' ? '图层拆分' : '交互编辑'}
          </button>
        ))}
      </div>
      <button type="button" className="canvas-layer-operation__source" aria-label="导入图片"
        title={src ? `替换输入图片 · ${sourceName}` : '导入图片'} onClick={() => fileRef.current?.click()}>
        <span className="canvas-layer-operation__thumb">
          {src ? <img src={thumbnail} alt="" loading="lazy" decoding="async" draggable={false} /> : <ImagePlus size={15} aria-hidden="true" />}
        </span>
        <span className="canvas-layer-operation__source-copy">
          <span>{src ? '输入图片' : '导入图片'}</span>
          <span>{src ? sourceName : '也可拖入图片或连线'}</span>
        </span>
        <Upload size={14} aria-hidden="true" className="canvas-layer-operation__upload" />
      </button>
      <input type="file" hidden ref={fileRef} accept="image/*" onChange={event => {
        const file = event.currentTarget.files?.[0]; if (file) void scope.importCanvasLayerImage(item.id, file);
        event.currentTarget.value = '';
      }} />
      <div className="canvas-layer-operation__prompt">
        <div className="canvas-layer-operation__prompt-header">
          <label htmlFor={`layer-prompt-${item.id}`}>{promptLabel}</label>
          {mode === 'edit' && <button type="button" className="canvas-layer-operation__region" disabled={!src}
            data-active={Boolean(selection)} title="点选或框选用于引导修改" onClick={() => scope.openCanvasLayerSelection(item.id)}>
            <Scan size={13} aria-hidden="true" />{selection ? '已选区' : '选区'}
          </button>}
        </div>
        <textarea id={`layer-prompt-${item.id}`} data-canvas-edit-control="true" maxLength={4000} value={prompt}
          required={mode === 'edit'}
          placeholder={mode === 'split' ? '留空自动拆分，或指定人物、标题等元素' : '描述要怎么修改。选区用于引导。'}
          onChange={event => scope.patchCanvasLayerOperation(item.id, { prompts: { ...config.prompts, [mode]: event.target.value } })} />
      </div>
    </div>
    <footer className="canvas-layer-operation__footer" data-no-drag="true" onPointerDown={event => event.stopPropagation()}>
      {unit !== undefined && <span className="canvas-layer-operation__catalog-status">
        最多 {offer?.maxOutputImages} 层（含底图）<br />预留 {Number(price)} 积分，按层结算
      </span>}
      {price === undefined && <div className="canvas-layer-operation__availability">
        <span role="status" className="canvas-layer-operation__catalog-status" data-warning={Boolean(error || catalog)}>
          {error || (catalog ? '尚未配置可用渠道或价格' : '正在读取可用能力和积分…')}
        </span>
        {(error || catalog) && <button type="button" className="canvas-layer-operation__retry" onClick={refresh}>刷新目录</button>}
      </div>}
      <CanvasRunAction label={busy ? `运行中 ${formatCanvasWorkingElapsed(latest?.item.createdAt, scope.canvasWorkingTimerTick)}` : '运行'} isWorking={busy}
        disabled={price === undefined || !src || busy || (mode === 'edit' && !prompt.trim())}
        creditLabel={creditLabel}
        onClick={() => { if (price !== undefined) scope.startCanvasLayerOperation(item.id, mode, price, catalog?.referenceUpload, unit); }} />
    </footer>
  </Frame>;
}

type LayerBox = Pick<CanvasLayer, 'x' | 'y' | 'width' | 'height'>;
const sameBox = (a: LayerBox, b: LayerBox) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const boundedBox = (group: CanvasLayerGroup, { width, height }: LayerBox, x: number, y: number): LayerBox => ({
  width, height,
  x: Math.min(group.width - 1, Math.max(1 - width, Math.round(x))),
  y: Math.min(group.height - 1, Math.max(1 - height, Math.round(y))),
});

function scaledBox(group: CanvasLayerGroup, layer: CanvasLayer, percent: number) {
  const original = layerOriginal(group, layer);
  const limit = maxLayerScale(original.width, original.height);
  const size = (value: number) => Math.max(1, Math.min(Math.round(value * percent / 100), Math.floor(value * limit)));
  const width = size(original.width), height = size(original.height);
  // Anchor the same integer center pixel even when switching between odd and even sizes.
  return boundedBox(group, { ...layer, width, height },
    layer.x + Math.floor(layer.width / 2) - Math.floor(width / 2),
    layer.y + Math.floor(layer.height / 2) - Math.floor(height / 2));
}

function ResultCard({ scope, item }: { scope: Record<string, any>; item: CanvasImageItem }) {
  const result = item.layerResult!;
  const group = result.group;
  const originalSource = getCanvasOriginalImageSource(item.item);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState('');
  const [comparing, setComparing] = useState(false);
  const [task, setTask] = useState<'saving' | 'aligning'>();
  const saving = Boolean(task);
  const source = open && group ? canvasLayerOriginalSource(item, scope.canvasItemsById ?? scope.canvasItems ?? []) : '';
  const [draft, setDraft] = useState<{ group: CanvasLayerGroup; layer: CanvasLayer; box: LayerBox; percent?: string }>();
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ group: CanvasLayerGroup; pointer: number; layer: CanvasLayer; start: { x: number; y: number } } | null>(null);
  const ordered = group ? orderedLayers(group) : [];
  const frontToBack = [...ordered].reverse();
  const active = frontToBack.find(layer => layer.id === chosen) ?? frontToBack.find(layer => !layer.hidden) ?? frontToBack[0];
  const original = group && active ? layerOriginal(group, active) : undefined;
  const preview = draft && draft.group === group && draft.layer === active ? draft : undefined;
  const percent = original ? Math.max(1, Math.round(1000 * Math.max(active.width, active.height) / Math.max(original.width, original.height)) / 10) : 100;
  const maxPercent = original ? Math.floor(1000 * maxLayerScale(original.width, original.height)) / 10 : 100;
  const perform = async (work: () => Promise<unknown>, action: 'saving' | 'aligning' = 'saving') => {
    if (saving) return;
    setTask(action);
    try { await work(); } catch (error) { scope.showToast(String(error)); }
    finally { setTask(undefined); }
  };
  // An alignment can finish after an undo, a replacement, or a change of canvas.
  const saveGroup = (next: CanvasLayerGroup, title: string) => scope.updateCanvasLayerStack(item.id,
    (current: CanvasLayerGroup) => current === group ? next : current, title);
  const align = () => {
    if (!group || !source) return;
    void perform(async () => {
      const next = await alignCanvasLayers(group, source);
      if (next === group) { scope.showToast('未匹配到需要调整的图层，可手动拖动或缩放'); return; }
      await saveGroup(next, '自动对齐图层');
    }, 'aligning');
  };
  const change = (patch: (layer: CanvasLayer) => Partial<CanvasLayer> | undefined, title: string) => {
    if (!group) return;
    const layers = group.layers.map(layer => {
      const edit = patch(layer);
      return edit ? { ...layer, original: layerOriginal(group, layer), ...edit } : layer;
    });
    void perform(() => saveGroup({ ...group, layers }, title));
  };
  const amend = (layer: CanvasLayer, patch: Partial<CanvasLayer>, title: string) =>
    change(current => current === layer ? patch : undefined, title);
  const resize = (raw: string, commit: boolean) => {
    if (!group || !active || saving) return;
    const value = Math.min(maxPercent, Math.max(1, Math.round(Number(raw) * 10) / 10));
    const box = raw && value !== percent ? scaledBox(group, active, value) : active;
    setDraft(commit ? undefined : { group, layer: active, box, percent: raw });
    if (commit && !sameBox(active, box)) amend(active, box, '缩放图层');
  };
  const commitScale = () => {
    if (preview?.percent !== undefined) resize(preview.percent, true);
  };
  const reorder = (delta: number) => {
    if (!active) return;
    const destination = ordered[ordered.indexOf(active) + delta];
    if (!destination) return;
    setChosen(active.id);
    change(layer => layer === active ? { order: destination.order } : layer === destination ? { order: active.order } : undefined, '调整图层顺序');
  };
  const nudge = (event: KeyboardEvent) => {
    if (!active || active.hidden || !group || saving || event.metaKey || event.ctrlKey || event.altKey) return;
    const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
    const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
    if (!dx && !dy) return;
    event.preventDefault(); event.stopPropagation();
    const step = event.shiftKey ? 10 : 1;
    const box = boundedBox(group, active, active.x + dx * step, active.y + dy * step);
    if (!sameBox(active, box)) amend(active, box, '移动图层');
  };
  const dragPosition = (event: PointerEvent) => {
    if (!group || !drag.current || !viewport.current || saving || drag.current.group !== group
      || drag.current.pointer !== event.pointerId || drag.current.layer !== active) return;
    const { layer, start } = drag.current;
    const box = viewport.current.getBoundingClientRect();
    if (!box.width || !box.height) return;
    return { group, layer, box: boundedBox(group, layer, layer.x + (event.clientX - start.x) * group.width / box.width,
      layer.y + (event.clientY - start.y) * group.height / box.height) };
  };
  const cancelDrag = () => { drag.current = null; setDraft(undefined); };
  const toggleOpen = () => { cancelDrag(); setComparing(false); setOpen(value => !value); };
  return <Frame scope={scope} item={item} expanded={open} onDoubleClick={group ? toggleOpen : result.asset && originalSource
    ? () => scope.openSelectedImagePreview(originalSource, { fromCanvas: true }) : undefined}>
    {!group && <div className={`absolute truncate text-[11px] font-bold ${result.mode === 'split' ? 'inset-x-3 top-2' : 'left-0 -top-6 max-w-full'}`}>
      {item.item.name}
    </div>}
    {result.status !== 'success' ? <div className={`flex h-full flex-col items-center justify-center gap-2 p-3 text-center text-xs ${group ? 'canvas-layer-group__preview' : ''}`}>
      <span>{result.message || (result.status === 'processing' ? '正在处理' : '任务失败')}
        {result.status === 'processing' && ` · ${formatCanvasWorkingElapsed(item.item.createdAt, scope.canvasWorkingTimerTick)}`}</span>
      {result.requestId && (result.status === 'failed' || result.message) && <button type="button" className={button} onPointerDown={event => event.stopPropagation()}
        onClick={() => scope.resumeCanvasLayerOperation(item)}>查询原请求</button>}
    </div> : group && open ? <div ref={viewport} className="canvas-layer-group__preview relative w-full overflow-hidden" style={{ touchAction: 'none' }}
      tabIndex={0} aria-label="拖动所选图层，方向键微调，按住 Shift 每次移动 10 像素"
      onKeyDown={nudge} onPointerDown={event => event.stopPropagation()}
      onPointerMove={event => {
        if (drag.current?.pointer === event.pointerId) setDraft(dragPosition(event));
      }}
      onPointerUp={event => {
        if (drag.current?.pointer !== event.pointerId) return;
        const position = dragPosition(event);
        if (position && !sameBox(position.box, position.layer)) {
          amend(position.layer, position.box, '移动图层');
        }
        cancelDrag();
      }} onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag}>
      <img src={layerAssetUrl(group.base.path)} alt="底图" draggable={false} className="pointer-events-none absolute inset-0 h-full w-full" />
      {ordered.filter(layer => !layer.hidden).map(layer => {
        const selected = layer === active;
        const position = selected && preview ? preview.box : layer;
        return <img key={layer.id} src={layerAssetUrl(layer.path)} alt={layer.name} draggable={false} data-layer-id={layer.id}
          className={`absolute select-none ${selected ? 'cursor-move outline outline-1 outline-cyan-400' : ''}`}
          style={{ left: `${position.x / group.width * 100}%`, top: `${position.y / group.height * 100}%`,
            width: `${position.width / group.width * 100}%`, height: `${position.height / group.height * 100}%`,
            opacity: layer.opacity, pointerEvents: selected && !saving ? 'auto' : 'none', maxWidth: 'none', maxHeight: 'none' }}
          onPointerDown={event => {
            if (!selected || event.button !== 0 || saving || drag.current) return;
            event.stopPropagation(); setChosen(layer.id); viewport.current?.focus({ preventScroll: true });
            drag.current = { group, pointer: event.pointerId, layer, start: { x: event.clientX, y: event.clientY } };
            event.currentTarget.setPointerCapture(event.pointerId);
          }} />;
      })}
      {comparing && source && <img src={source} alt="原图对照" draggable={false} className="absolute inset-0 h-full w-full"
        style={{ opacity: .5, pointerEvents: 'none' }} onError={() => { setComparing(false); scope.showToast('无法读取原图，仍可手动调整'); }} />}
    </div> : <CanvasStableImage data-canvas-main-media="true"
      className={`w-full select-none object-contain ${group ? 'canvas-layer-group__preview' : 'h-full rounded-xl'}`}
      src={scope.getStableCanvasImageSource?.(item) || item.item.thumbnail || originalSource}
      alt={item.item.name} loading="lazy" decoding="async" draggable={false} />}
    {group && <section className="canvas-layer-panel" aria-label="图层组工具" data-no-drag="true"
      onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
      <div className="canvas-layer-panel__bar canvas-layer-panel__tools">
        <button type="button" className="canvas-layer-panel__toggle" aria-expanded={open} title={open ? '收起图层' : '编辑图层'} onClick={toggleOpen}>
          {open ? '收起图层' : '编辑图层'}<ChevronDown size={12} />
        </button>
        {open && <>
          <button type="button" disabled={!source} aria-pressed={Boolean(comparing && source)}
            title={source ? '半透明叠加原图，仅用于预览' : '缺少原图，可手动调整'} onClick={() => setComparing(value => !value)}>原图对照</button>
          <button type="button" disabled={!source || saving || !active} title={source ? '根据原图对齐各图层' : '缺少原图，可手动调整'}
            onClick={align}>{task === 'aligning' ? '对齐中…' : '自动对齐'}</button>
        </>}
        <RoundedSelect
          className="canvas-layer-panel__export"
          title="导出图层组"
          value=""
          options={layerExportOptions}
          disabled={saving}
          icon={<Download size={12} aria-hidden="true" />}
          chevronClassName="hidden"
          menuClassName={CANVAS_AI_NODE_SELECT_MENU_CLASS}
          optionClassName={CANVAS_AI_NODE_SELECT_OPTION_CLASS}
          menuMinWidth={116}
          menuScale={scope.canvasRenderScale}
          onChange={format => {
            if (format === 'zip' || format === 'psd') void perform(() => scope.exportCanvasLayerStack(group, format));
          }}
        />
      </div>
      {open && <>
        {active && original && <div className="canvas-layer-panel__scale" data-canvas-edit-control="true" data-canvas-wheel-scroll="true">
          <span title="以当前图层中心为基准等比缩放">缩放</span>
          <input type="range" min={1} max={maxPercent} step={0.1} disabled={saving || active.hidden} aria-label="缩放所选图层"
            value={preview?.percent || percent}
            onChange={event => resize(event.currentTarget.value, false)}
            onPointerUp={commitScale} onPointerCancel={() => setDraft(undefined)}
            onKeyUp={commitScale} onBlur={commitScale} />
          <label><input type="number" min={1} max={maxPercent} step={0.1} disabled={saving || active.hidden} aria-label="图层缩放百分比"
            value={preview?.percent ?? percent} onChange={event => resize(event.currentTarget.value, false)}
            onBlur={commitScale}
            onKeyDown={event => {
              if (event.key === 'Enter') event.currentTarget.blur();
              if (event.key === 'Escape') { event.stopPropagation(); setDraft(undefined); }
            }} />%</label>
          <button type="button" title="重置所选图层的位置和大小" disabled={saving || sameBox(active, original)}
            onClick={() => amend(active, { x: original.x, y: original.y, width: original.width, height: original.height }, '重置图层位置和大小')}>重置此层</button>
        </div>}
        <ul className="canvas-layer-panel__list" aria-label="图层列表" data-canvas-wheel-scroll="true">
          {frontToBack.map(layer => <li key={layer.id} data-selected={active?.id === layer.id} data-hidden={Boolean(layer.hidden)}>
            <button type="button" className="canvas-layer-panel__pick" aria-pressed={active?.id === layer.id} onClick={() => setChosen(layer.id)}
              onKeyDown={active === layer ? nudge : undefined} title={layer.name}>
              <img src={layerAssetUrl(layer.path)} alt="" draggable={false} loading="lazy" /><span>{layer.name}</span>
            </button>
            <button type="button" className="canvas-layer-panel__icon" title={layer.hidden ? '显示图层' : '隐藏图层'}
              aria-label={`${layer.hidden ? '显示' : '隐藏'}${layer.name}`} disabled={saving}
              onClick={() => {
                if (active?.id === layer.id) setChosen(layer.id);
                amend(layer, { hidden: !layer.hidden }, '切换图层可见性');
              }}>
              {layer.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          </li>)}
          <li className="canvas-layer-panel__base"><img src={layerAssetUrl(group.base.path)} alt="" draggable={false} loading="lazy" />底图
            <span title="底图固定" aria-label="底图固定"><LockKeyhole size={12} /></span>
          </li>
        </ul>
        <div className="canvas-layer-panel__bar canvas-layer-panel__actions">
          <div role="group" aria-label="图层顺序和撤销">
            <button type="button" className="canvas-layer-panel__icon" title="上移图层" aria-label="上移图层" disabled={saving || active === frontToBack[0]} onClick={() => reorder(1)}><ArrowUp size={14} /></button>
            <button type="button" className="canvas-layer-panel__icon" title="下移图层" aria-label="下移图层" disabled={saving || active === ordered[0]} onClick={() => reorder(-1)}><ArrowDown size={14} /></button>
            <button type="button" className="canvas-layer-panel__icon" title="撤销" aria-label="撤销" disabled={saving} onClick={() => scope.undoLastCanvasChange()}><Undo2 size={14} /></button>
          </div>
          <div role="group" aria-label="使用所选图层">
            <button type="button" disabled={!active || saving} onClick={() => active && scope.referenceCanvasLayer(item.id, active.id, false)}>引用此层</button>
            <button type="button" className="canvas-layer-panel__edit" disabled={!active || saving} onClick={() => active && scope.referenceCanvasLayer(item.id, active.id, true)}>编辑此层</button>
          </div>
        </div>
      </>}
      {result.imageBilling && result.chargedCredits !== undefined && <div className="canvas-layer-panel__receipt">
        <span>{result.imageBilling.imageCount} 层 × {Number(result.imageBilling.creditsPerOutputImage)} 积分</span>
        <strong>实扣 {Number(result.chargedCredits)} 积分</strong>
      </div>}
    </section>}
    {result.asset && result.sourceLayer && <button type="button" className={button + ' absolute top-full'} disabled={saving || !scope.canReplaceCanvasLayerResult(item)}
      title="仅允许相同像素尺寸、保留透明通道的结果替换仍匹配的原图层"
      onPointerDown={event => event.stopPropagation()} onClick={() => void perform(() => scope.applyCanvasLayerReplacement(item))}>替换原图层</button>}
  </Frame>;
}
