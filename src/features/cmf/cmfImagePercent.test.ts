import { createCanvas, Image, loadImage } from '@napi-rs/canvas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmfCalloutLayout } from './cmfCalloutLayout';
import { cmfDimensionLayout, dimensionPoint } from './cmfDimensionLayout';
import { buildCmfSheet } from './cmfExport';
import { clampCmfImagePercent, newCmfProject, readCmfProject, type CmfView } from './cmfProject';
import { buildCmfSvg } from './cmfSvg';

const view: CmfView = {
  id: 'front', name: '正面', image: 'data:image/png;base64,AA==', width: 600, height: 400,
  marks: [{ partId: 'lid', point: { x: .25, y: .4 } }],
  dimensions: [{ id: 'size', start: { x: .25, y: .4 }, end: { x: .75, y: .4 }, offset: .05, value: '40.00', unit: 'mm' }],
};
const project = { ...newCmfProject(), views: [view], parts: [{ id: 'lid', code: 'P-1', name: '上盖', materialId: null }] };
afterEach(() => vi.unstubAllGlobals());

describe('CMF per-view image size', () => {
  it('rounds and clamps input while rejecting invalid values in saved files', () => {
    expect([-25, 10, 18.4, 18.5, 200, 201, NaN].map(clampCmfImagePercent)).toEqual([10, 10, 18, 19, 200, 200, 100]);
    const saved = { ...project, views: [view, { ...view, id: 'small', imagePercent: 10 }, { ...view, id: 'large', imagePercent: 200 }] };
    expect(readCmfProject(JSON.stringify(saved))).toEqual(saved);
    for (const imagePercent of [null, 9, 90.5, 201, '100', false, {}, []]) {
      expect(() => readCmfProject(JSON.stringify({ ...project, views: [{ ...view, imagePercent }] }))).toThrow();
    }
  });

  it('keeps the legacy fit at 100% and centers smaller images between asymmetric callout rails', () => {
    const left = { ...view, layout: { side: 'left' } };
    const fit = cmfCalloutLayout(project, left);
    expect(fit).toMatchObject({ width: 1402, height: 848, imageScale: 2, image: { x: 178, y: 24, width: 1200, height: 800 } });
    expect(cmfCalloutLayout(project, { ...left, imagePercent: 100 })).toEqual(fit);
    const small = cmfCalloutLayout(project, { ...left, imagePercent: 50 });
    expect(small).toMatchObject({ width: 1402, height: 848, imageScale: 2, image: { x: 478, y: 224, width: 600, height: 400 } });
    expect(small.cards[0].anchor).toEqual({ x: 628, y: 384 });
    const size = cmfDimensionLayout(small, view.dimensions![0]);
    expect(size.start).toEqual(small.cards[0].anchor);
    expect(size.line).toBe('M628,414L928,414');
    expect(size.label.text).toBe('40.00 mm');
    expect(dimensionPoint(small, size.end)).toEqual(view.dimensions![0].end);
  });

  it.each(['landscape', 'portrait'])('preserves fixed %s output dimensions without clipping the enlarged image', orientation => {
    const fixed = { ...view, layout: { size: '16:9', orientation } };
    const fit = cmfCalloutLayout(project, fixed);
    const large = cmfCalloutLayout(project, { ...fixed, imagePercent: 200 });
    expect(large.pixels).toEqual(orientation === 'landscape' ? [1920, 1080] : [1080, 1920]);
    expect(large.width / large.height).toBeCloseTo(fit.width / fit.height);
    expect(large.imageScale).toBe(fit.imageScale);
    expect(large.image.width).toBe(fit.image.width * 2);
    expect(large.image.height).toBe(fit.image.height * 2);
    expect(large.image.x).toBeGreaterThan(large.cards[0].card.x + large.cards[0].w);
    expect(large.image.y).toBeGreaterThanOrEqual(23.999);
    expect(large.image.x + large.image.width).toBeLessThan(large.width);
    expect(large.image.y + large.image.height).toBeLessThan(large.height);
    expect(cmfDimensionLayout(large, view.dimensions![0]).start).toEqual(large.cards[0].anchor);
  });

  it.each([[50, 778, 424], [200, 1378, 824]])('renders a %i%% photo at the requested actual pixel width in automatic PNG and SVG', async (imagePercent, width, height) => {
    vi.stubGlobal('Image', Image);
    vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
    const photo = createCanvas(view.width, view.height);
    photo.getContext('2d').fillRect(0, 0, view.width, view.height);
    const scaled = { ...view, image: photo.toDataURL('image/png'), marks: [], dimensions: [], imagePercent };
    for (const bytes of [await buildCmfSheet(project, scaled, 'png'), buildCmfSvg(project, scaled)]) {
      const rendered = await loadImage(bytes);
      expect([rendered.width, rendered.height]).toEqual([width, height]);
      const context = createCanvas(width, height).getContext('2d');
      context.drawImage(rendered, 0, 0);
      const row = context.getImageData(0, height / 2, width, 1).data;
      const photoPixels = row.filter((value, index) => index % 4 === 0 && value < 128);
      expect(photoPixels.length).toBe(view.width * imagePercent / 100);
    }
  });
});
