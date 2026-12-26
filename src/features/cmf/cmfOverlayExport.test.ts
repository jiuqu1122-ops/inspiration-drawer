import { createCanvas, Image, loadImage, Path2D } from '@napi-rs/canvas';
import { initializeCanvas, readPsd } from 'ag-psd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmfCalloutLayout } from './cmfCalloutLayout';
import { buildCmfSheet } from './cmfExport';
import { cmfOverlayRect } from './cmfOverlays';
import { buildCmfPdf, cmfPdfPages } from './cmfPdf';
import { newCmfProject, type CmfOverlay, type CmfView } from './cmfProject';
import { buildCmfSvg } from './cmfSvg';

beforeEach(() => {
  vi.stubGlobal('Image', Image);
  vi.stubGlobal('Path2D', Path2D);
  vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
  initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);
});
afterEach(() => vi.unstubAllGlobals());

function photo(color: string, width = 80, height = 60) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return { width, height, image: canvas.toDataURL('image/png') };
}

function fixture() {
  const project = newCmfProject();
  const bottom: CmfOverlay = { id: 'red', name: '红色', ...photo('red'), x: .47, y: .5, percent: 70, opacity: 100, hidden: false };
  const top: CmfOverlay = { ...bottom, id: 'blue', name: '蓝色', ...photo('blue', 64, 64), x: .54, percent: 34, opacity: 50 };
  const hidden = { ...bottom, id: 'green', name: '隐藏', ...photo('green'), hidden: true };
  const zero = { ...bottom, id: 'yellow', name: '透明', ...photo('yellow'), opacity: 0 };
  const view: CmfView = { id: 'front', name: '正面', ...photo('black'), imagePercent: 90, marks: [],
    layout: { size: 'custom', customWidth: 800, customHeight: 600 }, overlays: [bottom, top, hidden, zero] };
  project.views.push(view);
  return { project, view, bottom, top, hidden, zero };
}

async function raster(data: Uint8Array) {
  const image = await loadImage(data);
  const context = createCanvas(image.width, image.height).getContext('2d');
  context.drawImage(image, 0, 0);
  return (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
}

describe('CMF overlay exports', () => {
  it('composites visible layers above the base in PNG, SVG and the JPEG embedded in PDF', async () => {
    const { project, view, bottom, top, hidden, zero } = fixture();
    const svg = buildCmfSvg(project, view);
    const source = new TextDecoder().decode(svg);
    expect(source.match(/<image /g)).toHaveLength(3);
    expect(source.indexOf(bottom.image)).toBeLessThan(source.indexOf(top.image));
    expect(source).toContain('opacity="0.5"');
    expect(source).not.toContain(hidden.image);
    expect(source).not.toContain(zero.image);
    const jpeg = await buildCmfSheet(project, view, 'jpeg');
    const pdf = await buildCmfPdf(project, cmfPdfPages(project).filter(page => page.selected));
    const start = pdf.findIndex((byte, i) => byte === 0xff && pdf[i + 1] === 0xd8);
    expect(start).toBeGreaterThan(0);
    expect(pdf.subarray(start, start + jpeg.length)).toEqual(jpeg);
    for (const data of [await buildCmfSheet(project, view, 'png'), svg, jpeg]) {
      const pixel = await raster(data);
      expect(pixel(160, 300)[0]).toBeLessThan(4);
      expect(pixel(290, 300)[0]).toBeGreaterThan(251);
      const [r, g, b] = pixel(400, 300);
      expect(Math.abs(r - 127)).toBeLessThan(4);
      expect(g).toBeLessThan(4);
      expect(Math.abs(b - 128)).toBeLessThan(4);
    }
  });

  it('keeps fully editable PSD pixels, offsets, visibility and opacity below annotations', async () => {
    const { project, view, top } = fixture();
    view.dimensions = [{ id: 'size', start: { x: .1, y: .1 }, end: { x: .9, y: .1 }, offset: .02, value: '40', unit: 'mm' }];
    const layout = cmfCalloutLayout(project, view);
    const rect = cmfOverlayRect(layout, top);
    const px = (value: number) => Math.round(value * 800 / layout.width);
    const psd = readPsd(await buildCmfSheet(project, view, 'psd'), { useImageData: true });
    expect(psd.children!.map(item => item.name)).toEqual(['图纸底色', '产品原图', '红色', '蓝色', '隐藏', '透明', '尺寸标注']);
    const blue = psd.children![3];
    expect(blue).toMatchObject({ left: px(rect.x), top: px(rect.y), hidden: false });
    expect(blue.opacity).toBeCloseTo(.5);
    expect(blue.imageData).toMatchObject({ width: px(rect.width), height: px(rect.height) });
    expect(Array.from(blue.imageData!.data.slice(0, 4))).toEqual([0, 0, 255, 255]);
    expect(psd.children![4]).toMatchObject({ hidden: true, opacity: 1 });
    expect(psd.children![5]).toMatchObject({ hidden: false, opacity: 0 });
    const i = (300 * psd.width + 400) * 4;
    const [r, g, b] = psd.imageData!.data.slice(i, i + 3);
    expect(Math.abs(r - 127)).toBeLessThan(2);
    expect(g).toBe(0);
    expect(Math.abs(b - 128)).toBeLessThan(2);
  });

  it('paints pins last and exports them on transparency without decoding any photo', async () => {
    const { project, view, top } = fixture();
    project.parts.push({ id: 'case', name: '外壳', code: '01', materialId: null });
    view.marks = [{ partId: 'case', overlayId: top.id, point: { x: .5, y: .5 },
      style: { point: 'dot', line: '#00ffff', numbered: false } }];
    const png = await buildCmfSheet(project, view, 'png');
    const svg = buildCmfSvg(project, view);
    vi.stubGlobal('Image', class { constructor() { throw Error('unexpected image load'); } });
    const annotations = await buildCmfSheet(project, view, 'overlay');
    for (const bytes of [png, svg, annotations]) {
      const pixel = await raster(bytes);
      expect(pixel(432, 300)).toEqual([0, 255, 255, 255]);
      if (bytes === annotations) expect(pixel(400, 350)).toEqual([0, 0, 0, 0]);
    }
  });

  it('escapes overlay labels and rejects external or non-raster SVG references', () => {
    const { project, view, top } = fixture();
    top.id = '" onload="bad';
    top.name = '蓝 & </title><script>';
    const svg = new TextDecoder().decode(buildCmfSvg(project, view));
    expect(svg).toContain('蓝 &amp; &lt;/title&gt;&lt;script&gt;');
    expect(svg).not.toMatch(/onload|<script/);
    for (const image of ['https://example.org/p.png', 'data:image/svg+xml;base64,AA==', 'data:image/png;base64,AA==" onload="bad']) {
      top.image = image;
      expect(() => buildCmfSvg(project, view)).toThrow('PNG');
    }
  });

  it('counts scaled hidden overlays against the PSD budget before allocating canvases', async () => {
    const { project, view, hidden } = fixture();
    view.layout = { size: 'custom', customWidth: 5000, customHeight: 5000 };
    view.overlays = Array.from({ length: 8 }, (_, index) => ({ ...hidden, id: String(index), percent: 200 }));
    const allocate = vi.fn();
    vi.stubGlobal('document', { createElement: allocate });
    await expect(buildCmfSheet(project, view, 'psd')).rejects.toThrow('导出过大');
    expect(allocate).not.toHaveBeenCalled();
  });
});
