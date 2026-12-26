import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from 'react';
import { Maximize, Minus, Plus } from 'lucide-react';
import { contrastInk } from './cmfSheetOptions';
import { cmfCalloutLayout, cmfCalloutStyle } from './cmfCalloutLayout';
import type { CmfDimension, CmfPoint, CmfProject, CmfView } from './cmfProject';
import { useCmfDimensions } from './CmfDimensions';
import { CmfImageHandles, CmfImageSizeControls, type ImageResize } from './CmfImageResize';
import { CmfOverlaySurface, type OverlayActions } from './CmfOverlaySurface';
import { cmfOverlayRect } from './cmfOverlays';
import type { SegmentPoint } from './cmfMobileSam';

type Props = {
  project: CmfProject;
  view: CmfView;
  partId: string;
  selectPart: (id: string) => void;
  moveAnchor: (id: string, point: CmfPoint) => void;
  moveCard: (id: string, position: CmfPoint) => void;
  pointImage: (event: MouseEvent<HTMLButtonElement>) => void;
  mask?: string;
  points: SegmentPoint[];
  disabled: boolean;
  imageDisabled: boolean;
  originalOnly: boolean;
  mode: 'pin' | 'id' | 'sam' | 'dimension' | 'resize' | 'overlay';
  overlays: OverlayActions;
  onResizeImage: ImageResize;
  finishResize: () => void;
  onDimensionsChange: (dimensions: CmfDimension[]) => void;
};

const lensSize = 112;
const lensZoom = 3;
const paperColors = {
  '--cmf-paper': cmfCalloutStyle.paper, '--cmf-sheet-ink': cmfCalloutStyle.ink,
  '--cmf-guide': cmfCalloutStyle.guide, '--cmf-sheet-accent': cmfCalloutStyle.active,
  '--cmf-card': cmfCalloutStyle.card, '--cmf-card-border': cmfCalloutStyle.border,
  '--cmf-sheet-muted': cmfCalloutStyle.muted,
} as CSSProperties;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

export function CmfSheetPreview({ project, view, partId, selectPart, moveAnchor, moveCard, pointImage, mask, points, disabled, imageDisabled, mode, onDimensionsChange, originalOnly, onResizeImage, finishResize, overlays }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const target = useRef<{ x: number; y: number; clientX: number; clientY: number }>(null);
  const anchorStart = useRef<{ x: number; y: number }>(null);
  const cardStart = useRef<{ pointer: number; x: number; y: number; w: number; h: number; origin: CmfPoint }>(null);
  const [cardDrag, setCardDrag] = useState<{ partId: string; cardPosition: CmfPoint }>();
  const pan = useRef<{ x: number; y: number; left: number; top: number }>(null);
  const [size, setSize] = useState({ width: 768, height: 500 });
  const [zoom, setZoom] = useState(1);
  const [drag, setDrag] = useState<{ partId: string; point: CmfPoint }>();
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(element.parentElement ?? element);
    return () => observer.disconnect();
  }, []);

  const sheet = useMemo(() => cmfCalloutLayout(project, view, drag ?? cardDrag), [project, view, drag, cardDrag]);
  const measuring = mode === 'dimension';
  const resizing = mode === 'resize' && !originalOnly;
  const dimension = useCmfDimensions({
    sheet, dimensions: view.dimensions, active: measuring, disabled: disabled || imageDisabled, onChange: onDimensionsChange,
  });
  const { image } = sheet;
  const fit = Math.max(.01, Math.min(2.5, (size.width - 48) / sheet.width, (size.height - 48) / sheet.height));
  const scale = fit * zoom;
  function zoomAt(next: number, clientX: number, clientY: number) {
    const rect = frame.current?.getBoundingClientRect();
    const value = clamp(next, .5, 5);
    if (!rect || value === zoom) return;
    target.current = { clientX, clientY, x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale };
    setZoom(value);
  }
  function zoomFromCenter(step: number) {
    const rect = stage.current?.getBoundingClientRect();
    if (rect) zoomAt(zoom * step, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (event.shiftKey || event.deltaY === 0 || drag || cardStart.current) return;
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
      zoomAt(zoom * Math.exp(-clamp(pixels, -180, 180) * .0018), event.clientX, event.clientY);
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [zoom, scale, drag]);
  useLayoutEffect(() => {
    const next = target.current;
    const element = stage.current;
    const rect = frame.current?.getBoundingClientRect();
    if (!next || !element || !rect) return;
    element.scrollLeft += rect.left + next.x * scale - next.clientX;
    element.scrollTop += rect.top + next.y * scale - next.clientY;
    target.current = null;
  }, [scale]);
  const draggedLayerId = drag && view.marks.find(mark => mark.partId === drag.partId)?.overlayId;
  const draggedLayer = draggedLayerId ? view.overlays?.find(layer => layer.id === draggedLayerId) : undefined;
  const source = draggedLayer ? cmfOverlayRect(sheet, draggedLayer) : image;
  const pointAt = (event: PointerEvent<HTMLButtonElement>) => {
    const area = frame.current!.getBoundingClientRect();
    return {
      x: clamp(((event.clientX - area.left) / scale - source.x) / source.width, 0, 1),
      y: clamp(((event.clientY - area.top) / scale - source.y) / source.height, 0, 1),
    };
  };
  function cardPosition(event: PointerEvent<HTMLButtonElement>) {
    const start = cardStart.current;
    if (!start || start.pointer !== event.pointerId || !frame.current) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (Math.hypot(dx, dy) < 2 && !cardDrag) return;
    const rect = frame.current.getBoundingClientRect();
    return {
      x: clamp((start.origin.x + dx * sheet.width / rect.width) / (sheet.width - start.w), 0, 1),
      y: clamp((start.origin.y + dy * sheet.height / rect.height) / (sheet.height - start.h), 0, 1),
    };
  }
  const magnifier = drag && {
    left: clamp(source.x + drag.point.x * source.width - lensSize / 2, 4, sheet.width - lensSize - 4),
    top: source.y + drag.point.y * source.height > lensSize + 18
      ? source.y + drag.point.y * source.height - lensSize - 17 : source.y + drag.point.y * source.height + 20,
  };

  return <>
  <div className="cmf-stage-area" onKeyDown={dimension.escape}>
    <div ref={stage} className="cmf-stage" onPointerDown={event => {
      if (event.button !== 1) return;
      event.preventDefault();
      const element = event.currentTarget;
      element.setPointerCapture(event.pointerId);
      pan.current = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
    }} onPointerMove={event => {
      if (!pan.current) return;
      event.currentTarget.scrollLeft = pan.current.left + pan.current.x - event.clientX;
      event.currentTarget.scrollTop = pan.current.top + pan.current.y - event.clientY;
    }} onLostPointerCapture={event => {
      if (event.target === event.currentTarget) pan.current = null;
    }}>
    <div className="cmf-sheet-pan" style={{ minWidth: sheet.width * scale + 48, minHeight: sheet.height * scale + 48 }}>
    <div ref={frame} className="cmf-sheet-frame" style={{ width: sheet.width * scale, height: sheet.height * scale }}>
      <div className="cmf-sheet" data-measuring={measuring} style={{ ...paperColors, background: sheet.options.background, width: sheet.width, height: sheet.height, transform: `scale(${scale})` }}>
        <button type="button" className="cmf-photo-image" aria-label={measuring ? '在产品图上点选尺寸端点' : mode === 'sam' ? '在产品图上点选分割区域' : '在产品图上放置标注'}
          disabled={resizing || mode === 'overlay' || originalOnly || imageDisabled || dimension.editing} onClick={measuring ? dimension.pick : pointImage}
          onPointerMove={measuring ? dimension.hover : undefined} style={{ left: image.x, top: image.y, width: image.width, height: image.height }}>
          <img src={view.image} alt={view.name} draggable={false} />
          {!originalOnly && mask && <span className="cmf-mask" style={{ maskImage: `url("${mask}")` }} />}
          {!originalOnly && points.map((point, index) => <span aria-hidden="true" key={index} className="cmf-point" data-include={point.include}
            style={{ left: `${point.x * 100}%`, top: `${point.y * 100}%` }}>{point.include ? '+' : '−'}</span>)}
        </button>
        {!originalOnly && <>
        {!!view.overlays?.length && <CmfOverlaySurface layers={view.overlays} actions={overlays} sheet={sheet} scale={scale}
          disabled={disabled} editing={mode === 'overlay'} pin={mode === 'pin'} pointImage={pointImage}/>}
        <svg className="cmf-guides" aria-hidden="true" width={sheet.width} height={sheet.height}>
          {sheet.cards.map(({ mark, guide, badge, line, stroke, style }) => {
            const path = guide.visible.map(points => points.map(({ x, y }, i) => `${i ? 'L' : 'M'}${x},${y}`).join(' ')).join(' ');
            return <g key={mark.partId} data-selected={mark.partId === partId}>
            <path d={path} style={{strokeWidth:stroke + 1}} className="cmf-guide-outline" />
            <path d={path} style={{stroke:line,strokeWidth:stroke}} className="cmf-guide-line" />
            {badge && <g className="cmf-line-id" transform={`translate(${badge.x} ${badge.y})`}>
              <rect style={{fill:style.follow ? line : style.numberColor}} x={-badge.width / 2} y={-9} width={badge.width} height={18} rx={9} />
              <text style={{fill:contrastInk(style.follow ? line : style.numberColor)}} textAnchor="middle" y={3.5}>{badge.text}</text>
            </g>}
          </g>; })}
        </svg>
        {sheet.cards.map(({ mark, part, anchor, card, badge, rows, colorLines, swatch, line, w, h, ink, style, textScale, notes }) => <div key={mark.partId} className="cmf-callout" data-part-id={mark.partId} data-selected={mark.partId === partId}>
          <button type="button" className="cmf-anchor" data-shape={style.point} aria-label={`移动 ${part.code} ${part.name} 的锚点`}
            title="按住并拖动锚点" style={{ left: anchor.x, top: anchor.y, color: line }} disabled={disabled || mode !== 'pin'}
            onClick={() => selectPart(mark.partId)}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary) return;
              anchorStart.current = { x: event.clientX, y: event.clientY };
              event.currentTarget.setPointerCapture(event.pointerId);
              selectPart(mark.partId);
              setDrag({ partId: mark.partId, point: mark.point });
            }}
            onPointerMove={event => {
              const start = anchorStart.current;
              if (start && event.currentTarget.hasPointerCapture(event.pointerId)
                && Math.hypot(start.x - event.clientX, start.y - event.clientY) >= 2) {
                setDrag({ partId: mark.partId, point: pointAt(event) });
              }
            }}
            onPointerUp={event => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              setDrag(undefined);
              const start = anchorStart.current;
              if (start && Math.hypot(start.x - event.clientX, start.y - event.clientY) >= 2) moveAnchor(mark.partId, pointAt(event));
            }}
            onLostPointerCapture={() => { anchorStart.current = null; setDrag(undefined); }} />
          <button type="button" className="cmf-spec-card" style={{ left: card.x, top: card.y, height: h, width: w, fontSize: 12 * textScale, color: ink, background: style.framed ? style.fill : "transparent", borderColor: style.framed ? style.border : "transparent" }}
            aria-label={`${part.code} ${part.name} CMF 卡片`} aria-pressed={mark.partId === partId} disabled={disabled || measuring || resizing || mode === 'overlay'} title="拖动卡片调整位置" onClick={() => selectPart(mark.partId)}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary) return;
              selectPart(mark.partId);
              cardStart.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, origin: card, w, h };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              const position = cardPosition(event);
              if (position && event.currentTarget.hasPointerCapture(event.pointerId)) setCardDrag({ partId: mark.partId, cardPosition: position });
            }}
            onPointerUp={event => {
              const position = cardPosition(event);
              if (position && event.currentTarget.hasPointerCapture(event.pointerId)) moveCard(mark.partId, position);
            }}
            onLostPointerCapture={() => { cardStart.current = null; setCardDrag(undefined); }}>
            <span className="cmf-spec-title">{style.numbered && !badge && <span className="cmf-spec-code" title={part.code}>{part.code}</span>}
              <strong title={part.name}>{part.name || '未命名部件'}</strong></span>
            {rows.map((value, index) => <span className="cmf-spec-row" key={index} title={value}>
              <span className="cmf-spec-key">{'CMF'[index]}</span><span className="cmf-spec-value">
                {index === 0 && swatch && <i aria-hidden="true" style={{ background: swatch }} />}
                {index === 0 ? <span className="cmf-spec-color">{colorLines.join('\n')}</span> : <span>{value}</span>}
              </span>
            </span>)}
            {notes.map((note,i)=><span className="cmf-card-note" key={i} title={part.note}>{note}</span>)}
          </button>
        </div>)}
        {dimension.layer}
        {resizing && <CmfImageHandles image={image} scale={scale} percent={view.imagePercent ?? 100} resize={onResizeImage} disabled={disabled}/>}
        </>}
        {drag && magnifier && <div className="cmf-loupe" style={{ ...magnifier, width: lensSize, height: lensSize }} aria-hidden="true">
          <img src={draggedLayer?.image ?? view.image} alt="" draggable={false} style={{
            width: source.width * lensZoom, height: source.height * lensZoom,
            left: lensSize / 2 - drag.point.x * source.width * lensZoom,
            top: lensSize / 2 - drag.point.y * source.height * lensZoom,
          }} />
          <span />
        </div>}
      </div>
    </div>
    </div>
    </div>
    <div className="cmf-zoom" aria-label="缩放产品图">
      <button type="button" title="缩小" aria-label="缩小" onClick={() => zoomFromCenter(1 / 1.2)} disabled={zoom <= .5}><Minus /></button>
      <output title="相对于适合窗口的缩放比例">{Math.round(zoom * 100)}%</output>
      <button type="button" title="放大" aria-label="放大" onClick={() => zoomFromCenter(1.2)} disabled={zoom >= 5}><Plus /></button>
      <button type="button" title="适合窗口" aria-label="适合窗口" onClick={() => {
        target.current = null;
        setZoom(1);
        stage.current?.scrollTo(0, 0);
      }}><Maximize /></button>
    </div>
  </div>
  {!originalOnly && dimension.controls}
  {resizing && <CmfImageSizeControls percent={view.imagePercent ?? 100} resize={onResizeImage} disabled={disabled} finish={finishResize}/>}
  </>;
}
