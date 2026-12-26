import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { dimensionUnits, validDimensionValue, type CmfDimension, type CmfPoint } from './cmfProject';
import { cmfDimensionLayout, dimensionPoint, onSheet, dimensionFont, dimensionInk, dimensionLabelHeight, type DimensionSheet } from './cmfDimensionLayout';
import './cmfDimensions.css';

type Props = {
  sheet: DimensionSheet;
  dimensions?: CmfDimension[];
  active: boolean;
  disabled: boolean;
  onChange: (next: CmfDimension[]) => void;
};
type Handle = 'start' | 'end' | 'offset';
const emptyDimensions: CmfDimension[] = [];

export function useCmfDimensions({ sheet, dimensions = emptyDimensions, active, disabled, onChange }: Props) {
  const [picking, setPicking] = useState<{ start: CmfPoint; cursor?: CmfPoint }>();
  const [draft, setDraft] = useState<CmfDimension>();
  const [unit, setUnit] = useState<CmfDimension['unit']>('mm');
  const drag = useRef<{ id: number; handle: Handle; origin: CmfPoint; offset: number }>(null);

  function cancel() {
    setPicking(undefined);
    setDraft(undefined);
    drag.current = null;
  }
  // Switching tools or undoing a committed dimension must also clear its transient handles.
  useEffect(cancel, [active, dimensions]);
  function escape(event: KeyboardEvent) {
    if (!active || (!picking && !draft) || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  function photoPoint(event: MouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return dimensionPoint(sheet, {
      x: sheet.image.x + (event.clientX - rect.left) * sheet.image.width / rect.width,
      y: sheet.image.y + (event.clientY - rect.top) * sheet.image.height / rect.height,
    }, event.shiftKey ? picking?.start : undefined);
  }
  function pick(event: MouseEvent<HTMLButtonElement>) {
    if (!active || disabled || draft || !event.detail) return;
    const point = photoPoint(event);
    if (!picking) {
      setPicking({ start: point });
      return;
    }
    const { start } = picking;
    if (start.x === point.x && start.y === point.y) return;
    const next = { id: crypto.randomUUID(), start, end: point, offset: -.04, value: '', unit };
    const { min, max } = cmfDimensionLayout(sheet, next);
    if (min > -.04 && max > -min) next.offset = .04;
    setPicking(undefined);
    setDraft(next);
  }
  function hover(event: PointerEvent<HTMLButtonElement>) {
    if (picking && !disabled) setPicking({ ...picking, cursor: photoPoint(event) });
  }

  const selected = active ? draft : undefined;
  const layout = selected && cmfDimensionLayout(sheet, selected);
  const editing = dimensions.some(d => d.id === selected?.id);
  function beginDrag(event: PointerEvent<SVGElement>, handle: Handle) {
    if (!layout || disabled || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, handle, origin: { x: event.clientX, y: event.clientY }, offset: layout.offset };
  }
  function move(event: PointerEvent<SVGSVGElement>) {
    const start = drag.current;
    if (!selected || !layout || !start || event.pointerId !== start.id || disabled) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const sx = sheet.width / rect.width, sy = sheet.height / rect.height;
    if (start.handle === 'offset') {
      const dx = (event.clientX - start.origin.x) * sx, dy = (event.clientY - start.origin.y) * sy;
      const offset = start.offset + (dx * layout.normal.x + dy * layout.normal.y) / layout.size;
      setDraft({ ...selected, offset: Math.max(layout.min, Math.min(layout.max, offset)) });
    } else {
      const other = start.handle === 'start' ? selected.end : selected.start;
      const point = dimensionPoint(sheet, { x: (event.clientX - rect.left) * sx, y: (event.clientY - rect.top) * sy }, event.shiftKey ? other : undefined);
      if (point.x !== other.x || point.y !== other.y) setDraft({ ...selected, [start.handle]: point });
    }
  }

  const visible = selected ? [...dimensions.filter(d => d.id !== selected.id), selected] : dimensions;
  const anchor = active && picking && onSheet(sheet, picking.start);
  const cursor = active && picking?.cursor && onSheet(sheet, picking.cursor);
  const layer = (visible.length > 0 || anchor) && <svg className="cmf-dim-layer" width={sheet.width} height={sheet.height}
    aria-hidden="true" onPointerMove={move} onLostPointerCapture={() => { drag.current = null; }}>
    {visible.map(item => {
      const current = item === selected;
      const { path, line, label } = current && layout ? layout : cmfDimensionLayout(sheet, item);
      const ink = current ? '#11699e' : dimensionInk;
      const hit = active && !disabled && !picking && (!selected || current) ? {
        className: current ? 'cmf-dim-drag' : 'cmf-dim-edit',
        onPointerDown: current ? (event: PointerEvent<SVGElement>) => beginDrag(event, 'offset') : undefined,
        onClick: current ? undefined : () => setDraft(item),
      } : undefined;
      return <g key={item.id}>
        <path d={path} stroke="#fff" strokeWidth={4} fill="none" />
        <path d={path} stroke={ink} strokeWidth={1.5} fill={ink} />
        {hit && <path {...hit} d={line} fill="none" stroke="transparent" strokeWidth={16} vectorEffect="non-scaling-stroke" />}
        <g transform={`translate(${label.x} ${label.y}) rotate(${label.rotation * 180 / Math.PI})`}>
          <rect {...hit} fill="#fff" width={label.width} height={dimensionLabelHeight} x={-label.width / 2} y={-dimensionLabelHeight / 2} />
          <text textAnchor="middle" y={5.5} fill={ink} style={{ font: dimensionFont }}>{label.text}</text>
        </g>
      </g>;
    })}
    {layout && !disabled && (['start', 'end'] as const).map(key =>
      <circle key={key} className="cmf-dim-grip" cx={layout[key].x} cy={layout[key].y} r={9}
        onPointerDown={event => beginDrag(event, key)} />)}
    {anchor && <>
      {cursor && <line x1={anchor.x} y1={anchor.y} x2={cursor.x} y2={cursor.y} stroke="#11699e" strokeWidth={2} strokeDasharray="7 5" />}
      <circle className="cmf-dim-origin" cx={anchor.x} cy={anchor.y} r={8} />
    </>}
  </svg>;

  const valid = validDimensionValue(selected?.value);
  const controls = active && (selected && layout ? <form className="cmf-dim-controls" onKeyDown={escape}
    onSubmit={event => {
      event.preventDefault();
      if (!valid || disabled) return;
      const item = { ...selected, offset: layout.offset };
      onChange(editing ? dimensions.map(d => d.id === item.id ? item : d) : [...dimensions, item]);
      setUnit(item.unit);
      cancel();
    }}>
    <label>实际尺寸<input autoFocus aria-label="实际尺寸" inputMode="decimal" placeholder="输入数值" maxLength={16} disabled={disabled}
      value={selected.value} aria-invalid={Boolean(selected.value) && !valid} className="cmf-dim-value"
      onChange={event => setDraft({ ...selected, value: event.target.value })} /></label>
    <select aria-label="尺寸单位" value={selected.unit} disabled={disabled}
      onChange={event => setDraft({ ...selected, unit: event.target.value as CmfDimension['unit'] })}>
      {dimensionUnits.map(value => <option key={value}>{value}</option>)}
    </select>
    <label className="cmf-dim-offset">偏移<input type="range" min={layout.min} max={layout.max} step="any" value={layout.offset}
      title="也可以直接拖动尺寸线或端点" disabled={disabled} onChange={event => setDraft({ ...selected, offset: event.target.valueAsNumber })} /></label>
    {editing && <button type="button" disabled={disabled} title="删除尺寸" aria-label="删除尺寸"
      onClick={() => { onChange(dimensions.filter(d => d.id !== selected.id)); cancel(); }}><Trash2 /></button>}
    <button type="button" onClick={cancel}>取消</button>
    <button type="submit" className="cmf-primary" disabled={!valid || disabled}>{editing ? '保存尺寸' : '添加尺寸'}</button>
    {selected.value && !valid && <p role="alert">请输入大于 0 的数字。</p>}
  </form> : <div className="cmf-dim-controls" onKeyDown={escape}>
    <p className="cmf-mode-hint" role="status">{picking ? '点选终点，按住 Shift 可水平或垂直对齐。'
      : dimensions.length ? '点选两点添加尺寸，点击尺寸线可编辑。' : '在产品图上依次点选起点和终点。'}</p>
    {picking ? <button type="button" onClick={cancel}>取消</button> : dimensions.length > 0 &&
      <select aria-label="编辑已有尺寸" value="" disabled={disabled} onChange={event => setDraft(dimensions.find(d => d.id === event.target.value))}>
        <option value="" disabled>已有尺寸（{dimensions.length}）</option>
        {dimensions.map((d, index) => <option key={d.id} value={d.id}>{index + 1} · {d.value} {d.unit}</option>)}
      </select>}
  </div>);
  return { layer, controls, pick, hover, escape, editing: Boolean(selected) };
}
