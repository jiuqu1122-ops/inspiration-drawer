import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newCmfProject, readCmfProject, type CmfDimension, type CmfView } from './cmfProject';
import { cmfDimensionLayout, dimensionPoint, drawCmfDimensions } from './cmfDimensionLayout';
import { cmfCalloutLayout } from './cmfCalloutLayout';
import { CmfSheetPreview } from './CmfSheetPreview';

const dimension: CmfDimension = {
  id: 'width', start: { x: .1, y: .2 }, end: { x: .9, y: .2 }, offset: -.05, value: '132.00', unit: 'mm',
};
const view: CmfView = {
  id: 'front', name: '正视图', image: 'data:image/png;base64,AA==', width: 800, height: 600, marks: [],
};
const project = { ...newCmfProject(), views: [view] };
const sheet = { width: 1000, height: 800, image: { x: 100, y: 100, width: 800, height: 600 } };
afterEach(() => vi.unstubAllGlobals());

describe('CMF dimensions', () => {
  it('round trips significant digits and units per view, including legacy views without dimensions', () => {
    const source = { ...project, views: [view, { ...view, id: 'side', dimensions: [dimension] }] };
    expect(readCmfProject(JSON.stringify(source))).toEqual(source);
  });

  it('rejects invalid points, offsets, labels, units, and duplicate identifiers', () => {
    const invalid = [
      null, {}, [null], [dimension, dimension], ...[
        { id: '' }, { start: undefined }, { end: dimension.start }, { start: { x: 0, y: -.01 } },
        { offset: 1.1 }, { offset: '0' }, { value: 123 }, { value: '-0.6' }, { value: '0.0' },
        { value: '3e4' }, { value: '12 mm' }, { unit: 'px' },
      ].map(change => [{ ...dimension, ...change }]),
    ];
    for (const dimensions of invalid) {
      const source = { ...project, views: [{ ...view, dimensions }] };
      expect(() => readCmfProject(JSON.stringify(source))).toThrow();
    }
  });

  it('snaps along the nearest physical axis and keeps dragged endpoints inside the product', () => {
    const origin = { x: .5, y: .5 };
    expect(dimensionPoint(sheet, { x: 1300, y: -400 })).toEqual({ x: 1, y: 0 });
    expect(dimensionPoint(sheet, { x: 740, y: 620 }, origin)).toEqual({ x: .8, y: .5 });
    expect(dimensionPoint(sheet, { x: 280, y: 640 }, origin)).toEqual({ x: .5, y: .9 });
  });

  it('keeps a signed offset perpendicular to the span and limits extension lines to the page', () => {
    const { line, label } = cmfDimensionLayout(sheet, dimension);
    expect(line).toBe('M180,180L820,180');
    expect(label).toMatchObject({ x: 500, y: 180, text: '132.00 mm', rotation: 0 });
    const reversed = cmfDimensionLayout(sheet, {
      ...dimension, start: dimension.end, end: dimension.start, offset: -dimension.offset,
    });
    expect(reversed.label).toEqual(label);
    const diagonal = cmfDimensionLayout(sheet, { ...dimension, end: { x: .4, y: .5 } });
    expect(diagonal.normal.x).toBeCloseTo(-.6);
    expect(diagonal.normal.y).toBeCloseTo(.8);
    const clipped = cmfDimensionLayout(sheet, { ...dimension, offset: -1 });
    expect(clipped.offset).toBe(-208 / 800);
    expect(clipped.line).toBe('M180,12L820,12');
    const vertical = cmfDimensionLayout(sheet, { ...dimension, end: { x: .1, y: .8 } });
    expect(vertical.label.rotation).toBe(-Math.PI / 2);
  });

  it('uses identical paths and text in the preview and canvas, with editing controls only in dimension mode', () => {
    const preview = (mode: 'dimension' | 'pin', originalOnly = false) => renderToStaticMarkup(<CmfSheetPreview originalOnly={originalOnly}
      overlays={{ selectedId: '', select: vi.fn(), change: vi.fn() }}
      project={project} view={{ ...view, dimensions: [dimension] }} partId="" selectPart={vi.fn()}
      moveAnchor={vi.fn()} moveCard={vi.fn()} pointImage={vi.fn()} points={[]} imageDisabled={false}
      disabled={false} mode={mode} onDimensionsChange={vi.fn()} onResizeImage={vi.fn()} finishResize={vi.fn()} />);
    const previewHtml = preview('dimension');
    const paths: string[] = [];
    vi.stubGlobal('Path2D', class { constructor(path: string) { paths.push(path); } });
    const context = {
      save: vi.fn(), restore: vi.fn(), scale: vi.fn(), translate: vi.fn(), rotate: vi.fn(),
      stroke: vi.fn(), fill: vi.fn(), fillRect: vi.fn(), fillText: vi.fn(),
    };
    drawCmfDimensions(context as unknown as CanvasRenderingContext2D, cmfCalloutLayout(project, view), [dimension], 2);
    expect(context.scale).toHaveBeenCalledWith(2, 2);
    expect(context.fillText).toHaveBeenCalledWith('132.00 mm', 0, 5.5);
    expect(paths).toHaveLength(1);
    expect(previewHtml).toContain(`d="${paths[0]}"`);
    expect(previewHtml).toContain('编辑已有尺寸');
    expect(previewHtml).toContain('132.00 mm');
    const pin = preview('pin');
    expect(pin).toContain('132.00 mm');
    expect(pin).not.toContain('编辑已有尺寸');
    expect(pin).not.toContain('cmf-dim-edit');
    const original = preview('dimension', true);
    expect(original).not.toContain('132.00 mm');
    expect(original).not.toContain('cmf-guides');
    expect(original).not.toContain('编辑已有尺寸');
    expect(original).toContain('cmf-photo-image');
  });
});
