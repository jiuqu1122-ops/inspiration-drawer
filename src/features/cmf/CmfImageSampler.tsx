import { Pipette } from 'lucide-react';
import { useRef, useState, type MouseEvent } from 'react';
import type { CmfView } from './cmfProject';
import { previewCmfPixel } from './cmfColorQuery';

const arrows: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

export function CmfImageSampler({ view, onPick }: { view: CmfView; onPick: (hex: string) => void }) {
  const image = useRef<HTMLImageElement>(null);
  const lens = useRef<HTMLCanvasElement>(null);
  const [pixel, setPixel] = useState<ReturnType<typeof previewCmfPixel>>();
  const [error, setError] = useState('');

  function preview(x: number, y: number) {
    const source = image.current, canvas = lens.current;
    if (!source?.complete || !canvas) return;
    try {
      const next = previewCmfPixel(source, canvas, x, y);
      setPixel(next);
      setError('');
      return next;
    } catch {
      setPixel(undefined);
      setError('无法读取产品图，请重新打开视图。');
    }
  }

  function point(event: MouseEvent<HTMLButtonElement>) {
    const source = image.current;
    if (!source) return;
    const rect = source.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    return preview((event.clientX - rect.left) / rect.width * source.naturalWidth,
      (event.clientY - rect.top) / rect.height * source.naturalHeight);
  }

  return <div className="cmf-sampler">
    <div className="cmf-sampler__bar">
      <h3>产品图取色</h3><small>点击匹配，仅发送色值和筛选条件</small>
    </div>
    <div className="cmf-sampler__body">
      <div className="cmf-sampler__stage">
        <button type="button" className="cmf-sampler__image"
          style={{ maxWidth: `calc(var(--sampler-height) * ${view.width / view.height})` }}
          aria-label="在产品图上取色并匹配。用方向键移动，按回车取色。"
          onPointerMove={point}
          onKeyDown={event => {
            const offset = arrows[event.key];
            if (!offset) return;
            event.preventDefault();
            event.stopPropagation();
            const step = event.shiftKey ? 10 : 1;
            preview((pixel?.x ?? view.width / 2) + offset[0] * step, (pixel?.y ?? view.height / 2) + offset[1] * step);
          }}
          onClick={event => {
            const sample = event.detail ? point(event) : pixel ?? preview(view.width / 2, view.height / 2);
            if (!sample) return;
            if (!sample.hex) setError('这里是透明背景，请点选产品。');
            onPick(sample.hex);
          }}>
          <img ref={image} src={view.image} alt={view.name} draggable={false}
            onLoad={() => { setPixel(undefined); setError(''); }}
            onError={() => { setPixel(undefined); setError('产品图加载失败。'); }} />
          {pixel && <i aria-hidden="true" style={{
            left: `${(pixel.x + .5) / view.width * 100}%`, top: `${(pixel.y + .5) / view.height * 100}%`,
          }} />}
        </button>
      </div>
      <div className="cmf-sampler__loupe">
        <div hidden={!pixel}><canvas ref={lens} width={11} height={11} aria-hidden="true" /></div>
        {pixel ? <code>{pixel.hex || '透明'}</code> : <><Pipette /><small>移入放大</small></>}
      </div>
    </div>
    {error && <p className="cmf-reference__error" role="alert">{error}</p>}
  </div>;
}
