import { describe, expect, it } from 'vitest';
import { cmfCalloutLayout } from './cmfCalloutLayout';
import { beginHistory, recordProject, stepHistory } from './cmfHistory';
import { cmfOverlayRect, maxCmfOverlays } from './cmfOverlays';
import { newCmfProject, readCmfProject, type CmfOverlay, type CmfProject, type CmfView } from './cmfProject';

const layer: CmfOverlay = {
  id: 'detail', name: '局部', image: 'data:image/png;base64,AQ==', width: 400, height: 200,
  x: .5, y: .72, percent: 25, opacity: 75, hidden: false,
};
const second: CmfOverlay = { ...layer, id: 'alt', image: 'data:image/webp;base64,AAEC', opacity: 0, hidden: true };
const view: CmfView = {
  id: 'front', name: '正面', image: 'data:image/png;base64,AA==', width: 1200, height: 600,
  marks: [{ partId: 'body', point: { x: .25, y: .32 } }],
};
const mark = { partId: 'lid', overlayId: layer.id, point: { x: .25, y: .2 } };
const project: CmfProject = {
  ...newCmfProject(),
  parts: [{ id: 'body', code: 'P1', name: '机身', materialId: null },
    { id: 'lid', code: 'P2', name: '位于叠图中的上盖局部细节', materialId: null }],
  views: [view],
};
const withLayers = (...overlays: CmfOverlay[]) => ({ ...project, views: [{ ...view, overlays }] });

describe('CMF overlays', () => {
  it('preserves stacking order and overlay anchors per view, including older views without layers', () => {
    const overlays = Array.from({ length: maxCmfOverlays }, (_, i) => ({ ...layer, id: String(i) }));
    const saved = { ...project, views: [view, { ...view, id: 'details', overlays: [layer, second], marks: [mark] },
      { ...view, id: 'full', overlays }] };
    expect(readCmfProject(JSON.stringify(saved))).toEqual(saved);
    expect(() => readCmfProject(JSON.stringify(withLayers(...overlays, layer)))).toThrow();
  });

  it('rejects duplicate IDs, invalid layer images, dimensions, geometry or visibility', () => {
    const invalid = [null, {}, [null], [layer, layer], ...[
      { id: ' ' }, { name: 1 }, { image: 'file:///image.png' }, { image: 'data:image/svg+xml;base64,AA==' },
      { image: 'data:image/png;base64,' }, { image: 'data:image/png;base64,not an image' },
      { width: 0 }, { height: 1.1 }, { width: 6000, height: 4001 }, { x: '0' }, { y: 1.01 }, { x: -.1 },
      { percent: undefined }, { percent: 9 }, { percent: 200.01 }, { percent: 20.1 }, { percent: '100' },
      { opacity: -1 }, { opacity: .5 }, { opacity: 101 }, { opacity: '75' }, { hidden: 1 },
    ].map(change => [{ ...layer, ...change }])];
    for (const overlays of invalid) {
      expect(() => readCmfProject(JSON.stringify({ ...project, views: [{ ...view, overlays }] }))).toThrow();
    }
  });

  it('only accepts layer references on the same sheet, without masks', () => {
    for (const bad of [mark, { ...mark, overlayId: '' }, { ...mark, overlayId: second.id, mask: view.image }]) {
      const source = { ...project, views: [{ ...view, overlays: [second], marks: [bad] }, { ...view, id: 'other', overlays: [layer] }] };
      expect(() => readCmfProject(JSON.stringify(source))).toThrow();
    }
  });

  it('fits the displayed photo at 100%, preserves aspect ratio and keeps the whole rectangle on the page', () => {
    const sheet = { width: 1000, height: 800, image: { width: 800, height: 600 } };
    const centered = { ...layer, x: .5, y: .5, percent: 100 };
    expect(cmfOverlayRect(sheet, centered)).toEqual({ x: 100, y: 200, width: 800, height: 400 });
    expect(cmfOverlayRect(sheet, { ...centered, x: 0, y: 1, percent: 10 })).toEqual({ x: 0, y: 760, width: 80, height: 40 });
    expect(cmfOverlayRect(sheet, { ...centered, percent: 200 })).toEqual({ x: 0, y: 150, width: 1000, height: 500 });
    expect(cmfOverlayRect(sheet, { ...centered, x: 1, y: 0, width: 100, percent: 200 }))
      .toEqual({ x: 600, y: 0, width: 400, height: 800 });
  });

  it('moves anchors with the layer and sorts cards by page position without changing sheet size on move or hide', () => {
    const layout = (overlay: CmfOverlay) => cmfCalloutLayout(project, { ...view, marks: [...view.marks, mark], overlays: [overlay] });
    const before = layout(layer);
    const moved = { ...layer, x: 1, y: .23, percent: 20 };
    const after = layout(moved);
    const hidden = layout({ ...moved, hidden: true });
    expect(before.cards.map(card => card.part.id)).toEqual(['body', 'lid']);
    expect(after.cards.map(card => card.part.id)).toEqual(['lid', 'body']);
    expect(hidden.cards.map(card => card.part.id)).toEqual(['body']);
    for (const sheet of [after, hidden]) {
      expect(sheet).toMatchObject({ width: before.width, height: before.height, image: before.image });
      expect(sheet.cards.find(card => card.part.id === 'body')!.anchor).toEqual(before.cards[0].anchor);
    }
    const frame = cmfOverlayRect(after, moved);
    const card = after.cards[0];
    expect(card.anchor).toEqual({ x: frame.x + frame.width * mark.point.x, y: frame.y + frame.height * mark.point.y });
    expect(card.card.y + card.h / 2).toBeCloseTo(card.anchor.y);
  });

  it('charges history only for discarded image data through edits, undo, redo and merged changes', () => {
    const start = withLayers(layer, second);
    const moved = recordProject(beginHistory(start), withLayers(second, { ...layer, x: 1, hidden: true }));
    expect(moved.past[0].imageBytes).toBe(0);
    const removed = recordProject(moved, withLayers(second));
    expect(removed.past[1].imageBytes).toBe(layer.image.length);
    const undo = stepHistory(removed, 'undo');
    expect(undo.project).toBe(moved.project);
    expect(undo.future[0].imageBytes).toBe(0);
    expect(stepHistory(undo, 'redo').project).toBe(removed.project);
    const changed = recordProject(beginHistory(start), withLayers({ ...layer, opacity: 100 }, second), 'layer', 1);
    const replaced = recordProject(changed, withLayers({ ...layer, image: second.image }, second), 'layer', 2);
    expect(replaced.past).toEqual([{ project: start, imageBytes: layer.image.length }]);
    const deleted = recordProject(replaced, { ...project, views: [] });
    expect(deleted.past[1].imageBytes).toBe(view.image.length + second.image.length);
  });

  it('evicts older snapshots when retaining a removed overlay takes history over its image budget', () => {
    const start = withLayers(layer);
    const history = beginHistory(start);
    // Model an already full history without allocating 192 MiB of actual photo data.
    history.past.push({ project, imageBytes: 192 * 1024 ** 2 });
    const moved = recordProject(history, withLayers({ ...layer, x: .3 }));
    expect(moved.past).toHaveLength(2);
    const removed = recordProject(moved, project);
    expect(removed.past).toHaveLength(2);
    expect(removed.past.map(step => step.imageBytes)).toEqual([0, layer.image.length]);
    expect(stepHistory(removed, 'undo').project).toBe(moved.project);
  });
});
