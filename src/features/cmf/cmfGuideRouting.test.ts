import { describe, expect, it } from 'vitest';
import { routeCmfGuides } from './cmfGuideRouting';
import type { CmfPoint } from './cmfProject';

function guide(anchor: CmfPoint, bend: CmfPoint, end: CmfPoint, vertical = false) {
  return { anchor, bend, end, vertical, stroke: 1.5, card: { x: end.x - 40, y: end.y - 14 }, w: 40, h: 28 };
}

describe('CMF guide routing', () => {
  it('adjusts the elbow for staggered anchors facing the same rail', () => {
    const lines = [
      guide({ x: 585, y: 277 }, { x: 385, y: 77 }, { x: 145, y: 77 }),
      guide({ x: 685, y: 325 }, { x: 549, y: 189 }, { x: 140, y: 189 }),
    ];
    const routes = routeCmfGuides(lines);
    expect(routes.map(({ visible }) => visible.length)).toEqual([1, 1]);
    expect(routes.map(({ points }) => points[1])).not.toEqual(lines.map(({ bend }) => bend));
    routes.forEach(({ points }, i) => {
      expect(points[0]).toEqual(lines[i].anchor);
      expect(points[points.length - 1]).toEqual(lines[i].end);
    });
  });

  it('leaves a physical gap in the flatter guide when routes cannot avoid a crossing', () => {
    const lines = [
      guide({ x: 100, y: 150 }, { x: 350, y: 150 }, { x: 400, y: 150 }),
      guide({ x: 250, y: 40 }, { x: 250, y: 200 }, { x: 250, y: 300 }, true),
    ];
    const [horizontal, vertical] = routeCmfGuides(lines);
    expect(horizontal.visible).toEqual([
      [{ x: 100, y: 150 }, { x: 242.5, y: 150 }],
      [{ x: 257.5, y: 150 }, { x: 400, y: 150 }],
    ]);
    expect(vertical.visible).toEqual([[lines[1].anchor, lines[1].end]]);
    expect(routeCmfGuides(lines)).toEqual([horizontal, vertical]);
  });

  it('leaves a common anchor intact when guides fan out from the same point', () => {
    const anchor = { x: 230, y: 120 };
    const paths = routeCmfGuides([
      guide(anchor, { x: 80, y: 80 }, { x: 40, y: 80 }),
      guide(anchor, { x: 80, y: 180 }, { x: 40, y: 180 }),
    ]);
    expect(paths.every(({ visible }) => visible.length === 1 && visible[0][0] === anchor)).toBe(true);
  });
});
