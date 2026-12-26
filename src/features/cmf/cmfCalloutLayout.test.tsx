import { Canvas, createCanvas, Image } from '@napi-rs/canvas';
import { initializeCanvas, readPsd } from 'ag-psd';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmfCalloutLayout, cmfCalloutStyle } from './cmfCalloutLayout';
import { buildCmfSheet } from './cmfExport';
import { frontMatterCanvas } from './cmfFrontMatter';
import { newCmfProject, type CmfView } from './cmfProject';
import { CmfSheetPreview } from './CmfSheetPreview';
import { buildCmfSvg } from './cmfSvg';

const gray = 'PANTONE Cool Gray 10 C';
const textile = 'PANTONE 19-4006 TCX';
const long = gray + '（哑光参考）';

function fixture(color: string, text = 'medium', count = 1) {
  const project = newCmfProject();
  project.style = { text, numbered: false };
  project.parts = Array.from({ length: count }, (_, i) => ({
    id: String(i), code: 'P-' + i, name: '上盖', materialId: 'case', note: 'AI 视觉推测\n待打样确认',
  }));
  project.materials.push({ id: 'case', name: '外壳', color, hex: '#536173', material: 'ABS', finish: '喷涂' });
  const view: CmfView = {
    id: 'front', name: '正视图', image: createCanvas(80, 60).toDataURL('image/png'), width: 80, height: 60,
    layout: { size: 'custom', customWidth: 1600, customHeight: 1200 },
    marks: project.parts.map(part => ({ partId: part.id, point: { x: .1, y: .9 } })),
  };
  project.views.push(view);
  return { project, view };
}

describe('CMF color reference layout', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', Canvas);
    vi.stubGlobal('Image', Image);
    vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(['small', 'medium', 'large'])('fits one-line color codes beside the original sample at %s size', text => {
    const metrics = createCanvas(1, 1).getContext('2d');
    for (const color of [gray, textile]) {
      const { project, view } = fixture(color, text);
      const [card] = cmfCalloutLayout(project, view).cards;
      expect(card.colorLines).toEqual([color]);
      expect(card.swatch).toBe('#536173');
      expect(card.h).toBe(Math.round((cmfCalloutStyle.height + 30) * card.textScale));
      metrics.font = 12 * card.textScale + 'px "Microsoft YaHei", sans-serif';
      expect(metrics.measureText(color).width).toBeLessThan(card.w - 55 * card.textScale - 2);
      const svg = new TextDecoder().decode(buildCmfSvg(project, view));
      expect(svg).toContain('>' + color + '</text>');
      expect(svg).toContain('fill="#536173"');
    }
  });

  it('keeps the color suffix and both notes together across the preview, SVG and editable PSD layers', async () => {
    const { project, view } = fixture(long);
    const [card] = cmfCalloutLayout(project, view).cards;
    expect(card.colorLines).toEqual(['PANTONE', long.slice(8)]);
    const markup = renderToStaticMarkup(<CmfSheetPreview project={project} view={view} partId="0" mode="pin"
      disabled={false} imageDisabled={false} originalOnly={false} points={[]} selectPart={vi.fn()} moveAnchor={vi.fn()}
      moveCard={vi.fn()} pointImage={vi.fn()} onDimensionsChange={vi.fn()} onResizeImage={vi.fn()} finishResize={vi.fn()}
      overlays={{ selectedId: '', select: vi.fn(), change: vi.fn() }} />);
    expect(markup).toContain('class="cmf-spec-color">' + card.colorLines.join('\n') + '</span>');
    expect(card.h).toBe(cmfCalloutStyle.height + 30 + cmfCalloutStyle.rowHeight);
    const svg = new TextDecoder().decode(buildCmfSvg(project, view));
    initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);
    const psd = readPsd(await buildCmfSheet(project, view, 'psd'), { useImageData: true });
    const layers = psd.children!.find(layer => layer.name?.endsWith('上盖'))!.children!;
    for (const [i, text] of [...card.colorLines, 'ABS', '喷涂', 'AI 视觉推测', '待打样确认'].entries()) {
      const y = [47, 65, 83, 101, 116, 131][i];
      expect(card.labels.find(label => label.text === text)?.y).toBe(y);
      expect(svg).toContain('y="' + y + '" font-size="' + (i < 4 ? 12 : 10) + '">' + text + '</text>');
      expect(layers.some(layer => layer.text?.text === text)).toBe(true);
    }
  });

  it('grows the rail to fit closely spaced multiline cards and long unbroken references', () => {
    const color = 'W'.repeat(40);
    const { project, view } = fixture(color, 'large', 12);
    const { cards, height } = cmfCalloutLayout(project, view);
    expect(cards[0].colorLines.join('')).toEqual(color);
    expect(cards[0].colorLines.length).toBeGreaterThan(1);
    for (const [index, card] of cards.entries()) {
      if (index) expect(card.card.y).toBeGreaterThan(cards[index - 1].card.y + cards[index - 1].h);
      expect(card.card.y + card.h).toBeLessThan(height);
    }
  });

  it('draws the full reference in the summary color column', () => {
    const { project } = fixture(long);
    const canvas = createCanvas(1, 1);
    const draw = vi.spyOn(canvas.getContext('2d'), 'fillText');
    vi.stubGlobal('document', { createElement: () => canvas });
    frontMatterCanvas(project, 0);
    const strings = draw.mock.calls.map(args => args[0]);
    expect(strings.join(' ')).toContain(long);
  });
});
