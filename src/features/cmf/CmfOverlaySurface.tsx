import { useRef, type PointerEvent, type MouseEvent } from 'react';
import { CmfImageHandles } from './CmfImageResize';
import { cmfOverlayRect } from './cmfOverlays';
import type { CmfOverlay } from './cmfProject';

export type OverlayActions = {
  selectedId: string;
  select: (id: string) => void;
  change: (next: CmfOverlay[], gesture?: string) => void;
};

type Props = {
  layers: CmfOverlay[];
  sheet: Parameters<typeof cmfOverlayRect>[0];
  scale: number;
  editing: boolean;
  disabled: boolean;
  pin: boolean;
  actions: OverlayActions;
  pointImage: (event: MouseEvent<HTMLButtonElement>) => void;
};

export function CmfOverlaySurface({ layers, sheet, scale, editing, disabled, pin, actions, pointImage }: Props) {
  const drag = useRef<{ id: string; pointer: number; x: number; y: number; gesture: string } | null>(null);
  const current = layers.find(layer => layer.id === actions.selectedId && !layer.hidden);

  function update(layer: CmfOverlay, patch: Partial<CmfOverlay>, gesture?: string) {
    if (disabled || !editing) return;
    const next = { ...layer, ...patch };
    const rect = cmfOverlayRect(sheet, next);
    next.x = (rect.x + rect.width / 2) / sheet.width;
    next.y = (rect.y + rect.height / 2) / sheet.height;
    if (next.percent === layer.percent && Math.abs(next.x - layer.x) < 1e-8 && Math.abs(next.y - layer.y) < 1e-8) return;
    actions.change(layers.map(item => item.id === next.id ? next : item), gesture);
  }

  function move(event: PointerEvent<HTMLButtonElement>, layer: CmfOverlay) {
    const origin = drag.current;
    if (!origin || origin.pointer !== event.pointerId || origin.id !== layer.id) return;
    update(layer, {
      x: (event.clientX - origin.x) / (scale * sheet.width),
      y: (event.clientY - origin.y) / (scale * sheet.height),
    }, origin.gesture);
  }

  return <>
    {layers.filter(layer => !layer.hidden).map(layer => {
      const rect = cmfOverlayRect(sheet, layer);
      return <button key={layer.id} className="cmf-photo-image cmf-overlay-image" type="button"
        data-overlay-id={layer.id} data-editing={editing} aria-pressed={editing ? layer.id === current?.id : undefined}
        aria-label={(editing ? '移动叠图 ' : '在叠图上标注 ') + layer.name} disabled={disabled || (!editing && !pin)}
        style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
        onClick={editing ? () => actions.select(layer.id) : pointImage}
        onKeyDown={event => {
          if (!editing || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
          const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
          const step = (event.shiftKey ? 10 : 1) / scale;
          actions.select(layer.id);
          update(layer, {
            x: (rect.x + rect.width / 2 + dx * step) / sheet.width,
            y: (rect.y + rect.height / 2 + dy * step) / sheet.height,
          }, 'nudge-' + layer.id);
        }}
        onPointerDown={event => {
          if (!editing || event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: layer.id, pointer: event.pointerId, gesture: 'move-' + event.timeStamp,
            x: event.clientX - (rect.x + rect.width / 2) * scale,
            y: event.clientY - (rect.y + rect.height / 2) * scale };
          actions.select(layer.id);
        }}
        onPointerMove={event => move(event, layer)}
        onPointerUp={event => { move(event, layer); drag.current = null; }}
        onLostPointerCapture={() => { drag.current = null; }}>
        <img src={layer.image} alt="" draggable={false} style={{ opacity: layer.opacity / 100 }}/>
      </button>;
    })}
    {editing && current && <CmfImageHandles image={cmfOverlayRect(sheet, current)} scale={scale} disabled={disabled}
      percent={current.percent} resize={(percent, gesture) => update(current, { percent }, gesture)}/>}
  </>;
}
