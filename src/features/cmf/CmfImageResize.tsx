import { Check, RotateCcw } from 'lucide-react';
import { useRef, type PointerEvent } from 'react';
import { clampCmfImagePercent } from './cmfProject';

export type ImageResize = (percent: number, gesture?: string) => void;
type Props = { percent: number; resize: ImageResize; disabled: boolean };
type Rect = { x: number; y: number; width: number; height: number };

export function CmfImageHandles({ percent, resize, disabled, image, scale }: Props & { image: Rect; scale: number }) {
  const start = useRef<{ id: number; x: number; y: number; dx: number; dy: number; percent: number; gesture: string } | null>(null);
  function move(event: PointerEvent<HTMLButtonElement>) {
    const origin = start.current;
    if (!origin || origin.id !== event.pointerId || disabled) return;
    // Project the drag onto the original diagonal. The paper may itself expand
    // while dragging, so never measure a new baseline mid-gesture.
    const { dx, dy } = origin;
    const distance = ((event.clientX - origin.x) * dx + (event.clientY - origin.y) * dy) / (dx * dx + dy * dy);
    resize(clampCmfImagePercent(origin.percent * (1 + distance)), origin.gesture);
  }
  return <div className="cmf-image-handles" style={{ left: image.x, top: image.y, width: image.width,
    height: image.height, outlineWidth: 1 / scale }}>
    {([-1, 1] as const).map(x => ([-1, 1] as const).map(y =>
      <button type="button" key={x + '/' + y} disabled={disabled} title="拖动边角等比缩放图片，方向键微调"
        aria-label={(x < 0 ? '左' : '右') + (y < 0 ? '上' : '下') + '角调整图片大小'}
        style={{ left: x < 0 ? 0 : '100%', top: y < 0 ? 0 : '100%', cursor: x === y ? 'nwse-resize' : 'nesw-resize',
          transform: `translate(-50%, -50%) scale(${1 / scale})` }}
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          start.current = { id: event.pointerId, x: event.clientX, y: event.clientY,
            dx: x * image.width * scale / 2, dy: y * image.height * scale / 2, percent, gesture: String(event.timeStamp) };
        }}
        onPointerMove={move} onPointerUp={event => { move(event); start.current = null; }}
        onLostPointerCapture={() => { start.current = null; }}
        onKeyDown={event => {
          if (!['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const direction = ['ArrowUp', 'ArrowRight'].includes(event.key) ? 1 : -1;
          resize(clampCmfImagePercent(percent + direction * (event.shiftKey ? 10 : 1)), 'keyboard');
        }} />
    ))}
  </div>;
}

export function CmfImageSizeControls({ percent, resize, disabled, finish }: Props & { finish: () => void }) {
  const gesture = useRef('range');
  return <div role="group" aria-label="调整图片大小" className="cmf-image-controls">
    <span>拖动四角等比缩放</span>
    <input type="range" min={10} max={200} step={1} value={percent} disabled={disabled} aria-label="图片缩放"
      aria-valuetext={percent + '%'} onPointerDown={event => { gesture.current = String(event.timeStamp); }}
      onChange={event => resize(event.currentTarget.valueAsNumber, gesture.current)} />
    <label><input type="number" min={10} max={200} key={percent} defaultValue={percent} aria-label="图片大小百分比"
      disabled={disabled} onFocus={event => event.currentTarget.select()} onBlur={event => {
        const value = event.currentTarget.valueAsNumber;
        const next = Number.isFinite(value) ? clampCmfImagePercent(value) : percent;
        event.currentTarget.value = String(next);
        resize(next);
      }} onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          event.currentTarget.value = String(percent);
        }
        if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
      }}/> %</label>
    <button type="button" disabled={disabled || percent === 100} title="恢复图片默认大小" onClick={() => resize(100)}><RotateCcw/>重置</button>
    <button type="button" className="cmf-primary" onClick={finish}><Check/>完成</button>
  </div>;
}
