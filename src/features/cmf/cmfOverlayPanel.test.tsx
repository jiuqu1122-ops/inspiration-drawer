import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CmfOverlayPanel, moveCmfOverlay } from './CmfOverlayPanel';
import { maxCmfOverlays } from './cmfOverlays';
import type { CmfOverlay } from './cmfProject';

const bottom: CmfOverlay = {
  id: 'base', name: '外壳', image: 'data:image/png;base64,QQ==', width: 800, height: 600,
  x: .5, y: .5, percent: 100, opacity: 100, hidden: false,
};
const top = { ...bottom, id: 'detail', name: '细节', image: 'data:image/png;base64,Qg==', percent: 175, opacity: 38, hidden: true };
const layers = Object.freeze([bottom, top]);
function render(items: readonly CmfOverlay[], selectedId: string, disabled = false) {
  return renderToStaticMarkup(<CmfOverlayPanel layers={items} selectedId={selectedId} disabled={disabled}
    onSelect={vi.fn()} onChange={vi.fn()} onAlign={vi.fn()} onAdd={vi.fn()} onClose={vi.fn()}/>);
}

describe('CMF overlay inspector', () => {
  it('lists thumbnails top first with independent visibility and selected settings', () => {
    const html = render(layers, top.id);
    expect(Array.from(html.matchAll(/<img src="([^"]+)"/g), match => match[1])).toEqual([top.image, bottom.image]);
    expect(html).toContain('aria-label="显示图层 细节"');
    expect(html).toContain('aria-label="隐藏图层 外壳"');
    expect(html).toMatch(/<input type="range"[^>]*min="10"[^>]*max="200"[^>]*aria-label="缩放"[^>]*value="175"/);
    expect(html).toMatch(/<input type="range"[^>]*min="0"[^>]*max="100"[^>]*aria-label="不透明度"[^>]*value="38"/);
    expect(html).toContain('对齐底图');
    expect(html).toContain('已隐藏');
  });

  it('moves by one paint position, preserving the input and guarding both edges', () => {
    const middle = { ...bottom, id: 'middle' };
    const original = Object.freeze([bottom, middle, top]);
    expect(moveCmfOverlay(original, 1, 1)).toEqual([bottom, top, middle]);
    expect(moveCmfOverlay(original, 1, -1)).toEqual([middle, bottom, top]);
    expect(moveCmfOverlay(original, 0, -1)).toBeUndefined();
    expect(moveCmfOverlay(original, 2, 1)).toBeUndefined();
    expect(moveCmfOverlay(original, -1, 1)).toBeUndefined();
  });

  it('offers an empty state and disables addition at the page limit', () => {
    const empty = render([], '');
    expect(empty).toContain('添加叠图');
    expect(empty).toContain('拖动图片');
    expect(empty).not.toContain('type="range"');
    const full = render(Array.from({ length: maxCmfOverlays }, (_, i) => ({ ...bottom, id: String(i) })), '0');
    expect(full).toMatch(/class="cmf-overlay-add" disabled=""/);
    expect(full).toContain('已达 20 层上限');
  });

  it('does not edit an absent layer and keeps the exit available during a save', () => {
    expect(render(layers, 'missing')).not.toContain('对齐底图');
    const busy = render(layers, bottom.id, true);
    expect(busy.match(/<(?:button|input)\b[^>]*>/g)?.filter(tag => !tag.includes('disabled'))).toEqual([
      expect.stringContaining('class="cmf-primary"'),
    ]);
  });
});
