import { ArrowDown, ArrowUp, Check, Eye, EyeOff, ImagePlus, Layers, Scan, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { maxCmfOverlays } from './cmfOverlays';
import { clampCmfImagePercent, type CmfOverlay } from './cmfProject';
import './cmfOverlayPanel.css';

type Props = {
  layers: readonly CmfOverlay[];
  selectedId: string;
  disabled: boolean;
  onSelect: (id: string) => void;
  onChange: (layers: CmfOverlay[], gesture?: string) => void;
  onAdd: () => void;
  onClose: () => void;
  onAlign: () => void;
};

// The sheet paints from the bottom up. Only the list reverses that order.
export function moveCmfOverlay(layers: readonly CmfOverlay[], index: number, direction: 1 | -1) {
  const target = index + direction;
  if (!layers[index] || !layers[target]) return;
  const next = [...layers];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

function LayerSetting({ layer, field, disabled, onValue }: {
  layer: CmfOverlay; field: 'percent' | 'opacity'; disabled: boolean;
  onValue: (value: number, gesture?: string) => void;
}) {
  const gesture = useRef('keys');
  const scale = field === 'percent';
  const label = scale ? '缩放' : '不透明度';
  const value = layer[field];
  const limits = scale ? { min: 10, max: 200 } : { min: 0, max: 100 };
  const progress = (value - limits.min) * 100 / (limits.max - limits.min);
  return <div className="cmf-overlay-setting">
    <span>{label}</span>
    <label>
      <input type="number" {...limits} aria-label={label + '百分比'} key={value} defaultValue={value}
        disabled={disabled} onFocus={event => event.currentTarget.select()}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.value = String(value); }
          if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
        }}
        onBlur={event => {
          const raw = event.currentTarget.valueAsNumber;
          const next = !Number.isFinite(raw) ? value : scale ? clampCmfImagePercent(raw) : Math.max(0, Math.min(100, Math.round(raw)));
          event.currentTarget.value = String(next);
          if (!disabled && next !== value) onValue(next);
        }}/>
      %
    </label>
    <input type="range" {...limits} step={1} disabled={disabled} value={value} aria-label={label}
      aria-valuetext={value + '%'}
      style={{ backgroundSize: progress + '% 3px, 100% 3px' }}
      onPointerDown={event => { gesture.current = String(event.timeStamp); }}
      onKeyDown={() => { gesture.current = 'keys'; }}
      onChange={event => onValue(event.currentTarget.valueAsNumber, `overlay-${layer.id}-${field}-${gesture.current}`)} />
  </div>;
}

export function CmfOverlayPanel({ layers, selectedId, disabled, onSelect, onChange, onAdd, onClose, onAlign }: Props) {
  const index = layers.findIndex(layer => layer.id === selectedId);
  const selected = layers[index];
  const full = layers.length >= maxCmfOverlays;
  const row = useRef<HTMLLIElement>(null);
  const [renaming, setRenaming] = useState('');

  useEffect(() => {
    row.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, index]);

  function update(id: string, patch: Partial<CmfOverlay>, gesture?: string) {
    if (!disabled) onChange(layers.map(layer => layer.id === id ? { ...layer, ...patch } : layer), gesture);
  }
  function move(direction: 1 | -1) {
    const next = moveCmfOverlay(layers, index, direction);
    if (!disabled && next) onChange(next);
  }
  function remove() {
    if (disabled || !selected) return;
    const next = layers.filter(layer => layer.id !== selectedId);
    onChange(next);
    onSelect(next[index]?.id ?? next[index - 1]?.id ?? '');
  }

  return <section className="cmf-overlay-panel" aria-label="叠图">
    <div className="cmf-inspector-heading">
      <h3>叠图 <small>{layers.length} / {maxCmfOverlays}</small></h3>
      <button type="button" className="cmf-primary" onClick={onClose}><Check/>完成</button>
    </div>
    <div className="cmf-overlay-tools" role="group" aria-label="管理图层">
      <button type="button" className="cmf-overlay-add" disabled={disabled || full} onClick={onAdd}
        title={full ? `已达 ${maxCmfOverlays} 层上限` : '添加叠图'}>
        <ImagePlus/><span>{full ? `已达 ${maxCmfOverlays} 层上限` : '添加叠图'}</span>
      </button>
      {selected && <>
        <button type="button" aria-label="上移" title="图层上移" disabled={disabled || index === layers.length - 1} onClick={() => move(1)}><ArrowUp/></button>
        <button type="button" aria-label="下移" title="图层下移" disabled={disabled || index === 0} onClick={() => move(-1)}><ArrowDown/></button>
        <button type="button" aria-label="删除" title="删除图层" disabled={disabled} onClick={remove}><Trash2/></button>
      </>}
    </div>
    {!layers.length ? <div className="cmf-overlay-empty">
      <Layers aria-hidden="true"/>
      <h3>还没有叠图</h3>
      <p>添加后可在图纸上拖动图片，调整缩放和不透明度。</p>
    </div> : <ul aria-label="图层列表">
      {[...layers].reverse().map(layer => {
        const active = selectedId === layer.id;
        const name = layer.name || '未命名图层';
        const visibility = layer.hidden ? '显示' : '隐藏';
        return <li key={layer.id} ref={active ? row : undefined} data-selected={active} data-hidden={layer.hidden}>
          {renaming === layer.id && active ? <input type="text" aria-label="重命名图层" maxLength={240} disabled={disabled}
            autoFocus defaultValue={layer.name} onFocus={event => event.currentTarget.select()}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.value = layer.name; }
              if (event.key === 'Escape' || event.key === 'Enter') event.currentTarget.blur();
            }}
            onBlur={event => {
              const value = event.currentTarget.value.trim();
              if (value && value !== layer.name) update(layer.id, { name: value });
              setRenaming('');
            }}/> : <button type="button" className="cmf-overlay-select" disabled={disabled} aria-pressed={active}
              title={name + ' · 双击或按 F2 重命名'} onClick={() => onSelect(layer.id)}
              onDoubleClick={() => setRenaming(layer.id)} onKeyDown={event => {
                if (event.key === 'F2') { event.preventDefault(); onSelect(layer.id); setRenaming(layer.id); }
              }}>
            <img src={layer.image} alt="" draggable={false} />
            <span><b>{name}</b><small>{layer.hidden ? '已隐藏' : layer.opacity + '%'} · {layer.width} × {layer.height}</small></span>
          </button>}
          <button type="button" disabled={disabled} title={visibility + '图层'} aria-label={visibility + '图层 ' + name}
            onClick={() => update(layer.id, { hidden: !layer.hidden })}>{layer.hidden ? <EyeOff/> : <Eye/>}</button>
        </li>;
      })}
    </ul>}
    {selected ? <section className="cmf-overlay-settings" key={selected.id} aria-label={'图层属性 ' + selected.name}>
        <div className="cmf-overlay-title">
          <h3>图层属性</h3>
          <button type="button" disabled={disabled} onClick={onAlign}><Scan/>对齐底图</button>
        </div>
        {(['percent', 'opacity'] as const).map(field => <LayerSetting key={field} layer={selected} field={field}
          disabled={disabled} onValue={(value, gesture) => update(selected.id, { [field]: value }, gesture)}/>)}
        <p>{selected.hidden ? '当前图层已隐藏，点击眼睛图标可显示。' : '在图纸上拖动图片可调整位置。'}</p>
      </section> : layers.length > 0 && <p>选择图层以调整图片。</p>}
  </section>;
}
