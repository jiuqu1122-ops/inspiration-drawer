import type React from 'react';
import { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Compass, LayoutGrid, Maximize2, Minimize2, X } from 'lucide-react';
import type { CanvasImageItem, CanvasItemBox } from '../features/canvasModel';
import { getCanvasAiMediaType, isCanvasAiGeneratorType } from '../features/canvasAiRuntime';

const CANVAS_NAV_WIDTH = 188;
const CANVAS_NAV_HEIGHT = 116;

export type CanvasNavigatorPreview = {
  source: string;
  mediaType: 'image' | 'video';
};

export type CanvasNavigatorItem = {
  item: CanvasImageItem;
  box: CanvasItemBox;
};

type CanvasNavigatorProps = {
  visible: boolean;
  panelRef: React.RefObject<HTMLDivElement | null>;
  items: CanvasNavigatorItem[];
  selectedIds: ReadonlySet<string>;
  zoomPercent: number;
  getPreview: (item: CanvasImageItem) => CanvasNavigatorPreview | null;
  getThumbnailSource: (
    item: CanvasImageItem,
    preview: CanvasNavigatorPreview | null
  ) => string;
  onToggle: () => void;
  onClose: () => void;
  onSelectItem: (item: CanvasImageItem) => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onFit: () => void;
  onZoomIn: () => void;
  onLocatePrimary: () => void;
};

const CanvasNavigatorNode = memo(function CanvasNavigatorNode({
  item,
  left,
  top,
  width,
  height,
  selected,
  source,
  label,
  onSelectItem,
}: {
  item: CanvasImageItem;
  left: number;
  top: number;
  width: number;
  height: number;
  selected: boolean;
  source: string;
  label: string;
  onSelectItem: (item: CanvasImageItem) => void;
}) {
  return (
    <button
      type="button"
      className={`absolute overflow-hidden rounded-[var(--ui-radius-control)] border bg-white shadow-sm transition-transform hover:scale-110 dark:bg-stone-800 ${
        selected
          ? 'border-stone-900 ring-2 ring-stone-400/35 dark:border-stone-100'
          : 'border-white/85 dark:border-stone-600/80'
      }`}
      style={{ left, top, width, height }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onSelectItem(item);
      }}
      title={item.item.name || item.item.content || label}
    >
      {source ? (
        <img
          src={source}
          alt={item.item.name || '导航缩略图'}
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          draggable={false}
        />
      ) : (
        <div className={`flex h-full w-full items-center justify-center px-1 text-[7px] font-black leading-none ${
          item.item.type === 'video' || getCanvasAiMediaType(item.ai) === 'video'
            ? 'bg-stone-200 text-stone-600 dark:bg-stone-800 dark:text-stone-300'
            : item.item.type === 'image'
              ? 'bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300'
              : 'bg-white/70 text-stone-500 dark:bg-stone-800 dark:text-stone-300'
        }`}>
          <span className="truncate">{item.item.type === 'video' ? '视频' : label}</span>
        </div>
      )}
    </button>
  );
});

// Only mounted while visible. Zoom/chrome callbacks are deliberately not map inputs.
const CanvasNavigatorMap = memo(function CanvasNavigatorMap({
  items,
  selectedIds,
  getPreview,
  getThumbnailSource,
  onSelectItem,
}: Pick<CanvasNavigatorProps,
  'items' | 'selectedIds' | 'getPreview' | 'getThumbnailSource' | 'onSelectItem'
>) {
  const { bounds, scale } = useMemo(() => {
    if (items.length === 0) return { bounds: null, scale: 1 };

    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const { box } of items) {
      left = Math.min(left, box.x);
      top = Math.min(top, box.y);
      right = Math.max(right, box.x + box.width);
      bottom = Math.max(bottom, box.y + box.height);
    }
    return {
      bounds: { left, top, right, bottom },
      scale: Math.min(
        (CANVAS_NAV_WIDTH - 18) / Math.max(1, right - left),
        (CANVAS_NAV_HEIGHT - 18) / Math.max(1, bottom - top),
      ),
    };
  }, [items]);
  const renderItems = useMemo(() => items.map(({ item, box }) => {
    const preview = getPreview(item);
    const label = item.ai?.type === 'workflow'
      ? item.ai?.presetLabel || '工作流'
      : isCanvasAiGeneratorType(item.ai?.type)
        ? item.ai?.presetLabel || (getCanvasAiMediaType(item.ai) === 'video' ? '视频' : '生图')
        : item.item.type === 'text'
          ? '文字'
          : item.item.name || item.item.type || '节点';
    return {
      item,
      box,
      source: getThumbnailSource(item, preview),
      label,
    };
  }), [getPreview, getThumbnailSource, items]);

  return (
    <div
      className="canvas-navigator-map relative mt-2 h-[116px] w-full overflow-hidden"
      title="点击缩略图定位"
    >
      {items.length === 0 ? (
        <div className="canvas-navigator-empty flex h-full items-center justify-center">
          暂无节点
        </div>
      ) : bounds && renderItems.map(({ item, box, source, label }) => {
        const left = 9 + (box.x - bounds.left) * scale;
        const top = 9 + (box.y - bounds.top) * scale;
        const width = Math.max(10, box.width * scale);
        const height = Math.max(10, box.height * scale);
        const selected = selectedIds.has(item.id);
        return (
          <CanvasNavigatorNode
            key={item.id}
            item={item}
            left={left}
            top={top}
            width={width}
            height={height}
            selected={selected}
            source={source}
            label={label}
            onSelectItem={onSelectItem}
          />
        );
      })}
    </div>
  );
});

export function CanvasNavigator({
  visible,
  panelRef,
  items,
  selectedIds,
  zoomPercent,
  getPreview,
  getThumbnailSource,
  onToggle,
  onClose,
  onSelectItem,
  onZoomOut,
  onResetZoom,
  onFit,
  onZoomIn,
  onLocatePrimary,
}: CanvasNavigatorProps) {
  const onSelectItemRef = useRef(onSelectItem);
  // Publish actions only after commit; an abandoned render must not leak its callback.
  useLayoutEffect(() => {
    onSelectItemRef.current = onSelectItem;
  }, [onSelectItem]);
  const selectItem = useCallback((item: CanvasImageItem) => {
    onSelectItemRef.current(item);
  }, []);

  return (
    <>
      <button
        type="button"
        data-no-drag="true"
        data-canvas-navigator-toggle="true"
        onClick={onToggle}
        className="canvas-side-tool"
        aria-pressed={visible}
        title={visible ? '隐藏导航' : '显示导航'}
      >
        <Compass aria-hidden="true" />
        <span>导航</span>
      </button>
      {visible && (
        <div
          data-no-drag="true"
          data-canvas-navigator-panel="true"
          ref={panelRef}
          className="canvas-navigator-panel absolute bottom-full right-0 z-[100070] mb-2 w-[220px]"
          onPointerDown={event => event.stopPropagation()}
          onMouseDown={event => event.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2">
            <h3>导航</h3>
            <div className="flex items-center gap-1">
              {items.length > 0 && <span className="canvas-navigator-count">{items.length}</span>}
              <button
                type="button"
                onClick={onClose}
                className="canvas-navigator-action h-[22px] w-[22px]"
                title="隐藏导航"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </div>
          </div>
          <CanvasNavigatorMap
            items={items}
            selectedIds={selectedIds}
            getPreview={getPreview}
            getThumbnailSource={getThumbnailSource}
            onSelectItem={selectItem}
          />
          <div className="mt-2 flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={onZoomOut}
              className="canvas-navigator-action h-7 w-7"
              title="缩小"
            >
              <Minimize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onResetZoom}
              className="canvas-navigator-action h-7 min-w-[58px] px-2"
              title="重置缩放"
            >
              {zoomPercent}%
            </button>
            <button
              type="button"
              onClick={onFit}
              className="canvas-navigator-action h-7 w-7"
              title="适配全部 / 选中"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onZoomIn}
              className="canvas-navigator-action h-7 w-7"
              title="放大"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onLocatePrimary}
              className="canvas-navigator-action h-7 w-7"
              title="定位最近图片"
            >
              <Compass className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
