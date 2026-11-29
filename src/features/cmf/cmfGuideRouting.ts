import type { CmfPoint } from './cmfProject';

type Guide = {
  anchor: CmfPoint;
  bend: CmfPoint;
  end: CmfPoint;
  vertical: boolean;
  stroke: number;
  card: CmfPoint;
  w: number;
  h: number;
};
type Segment = { from: CmfPoint; delta: CmfPoint; start: number; length: number };
type Route = { points: CmfPoint[]; segments: Segment[]; length: number; box: Box };
type Box = { left: number; top: number; right: number; bottom: number };
type Crossing = { a: number; b: number; slopeA: number; slopeB: number; sine: number };
type Gap = [start: number, end: number];

const epsilon = 1e-6;
const sharedEndClearance = .1;
const endClearance = 6;
const cross = (a: CmfPoint, b: CmfPoint) => a.x * b.y - a.y * b.x;
const difference = (a: CmfPoint, b: CmfPoint) => ({ x: a.x - b.x, y: a.y - b.y });
const at = ({ from, delta }: Segment, fraction: number) => ({ x: from.x + delta.x * fraction, y: from.y + delta.y * fraction });
const touches = (a: Box, b: Box) => a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;
const within = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function route(guide: Guide, bend: CmfPoint): Route {
  const points = [guide.anchor, bend, guide.end].filter((p, i, list) => !i || Math.hypot(p.x - list[i - 1].x, p.y - list[i - 1].y) > epsilon);
  if (points.length === 3) {
    const first = difference(points[1], points[0]), second = difference(points[2], points[1]);
    if (Math.abs(cross(first, second)) < epsilon && first.x * second.x + first.y * second.y >= 0) points.splice(1, 1);
  }
  const segments: Segment[] = [];
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const delta = difference(points[i], from);
    const size = Math.hypot(delta.x, delta.y);
    segments.push({ from, delta, start: length, length: size });
    length += size;
  }
  const box = { left: Math.min(...points.map(p => p.x)), right: Math.max(...points.map(p => p.x)),
    top: Math.min(...points.map(p => p.y)), bottom: Math.max(...points.map(p => p.y)) };
  return { points, segments, length, box };
}

function intersect(a: Segment, b: Segment): Crossing | undefined {
  const denominator = cross(a.delta, b.delta);
  const distance = difference(b.from, a.from);
  const sine = Math.abs(denominator) / (a.length * b.length);
  if (sine < epsilon) return;
  const t = cross(distance, b.delta) / denominator;
  const u = cross(distance, a.delta) / denominator;
  if (t < -epsilon || t > 1 + epsilon || u < -epsilon || u > 1 + epsilon) return;
  return { a: a.start + t * a.length, b: b.start + u * b.length, sine,
    slopeA: Math.abs(a.delta.y) / a.length, slopeB: Math.abs(b.delta.y) / b.length };
}

function meet(a: Route, b: Route, crossing: (item: Crossing) => void): number {
  if (!touches(a.box, b.box)) return 0;
  let collisions = 0;
  for (const ax of a.segments) for (const bx of b.segments) {
    const hit = intersect(ax, bx);
    if (hit) {
      const terminal = (length: number, position: number) => Math.min(position, length - position) < sharedEndClearance;
      if (terminal(a.length, hit.a) && terminal(b.length, hit.b)) continue;
      collisions++;
      crossing(hit);
      continue;
    }
    // Shared runs also make an annotation ambiguous. Prefer a different bend.
    const separation = difference(bx.from, ax.from);
    if (Math.abs(cross(ax.delta, bx.delta)) > epsilon * ax.length * bx.length
      || Math.abs(cross(ax.delta, separation)) > .15 * ax.length) continue;
    const project = (p: CmfPoint) => (p.x * ax.delta.x + p.y * ax.delta.y) / ax.length;
    const start = project(separation), end = start + project(bx.delta);
    if (Math.min(ax.length, Math.max(start, end)) - Math.max(0, Math.min(start, end)) > 4) collisions++;
  }
  return collisions;
}

function crossesCard(path: Route, card: Box) {
  if (!touches(path.box, card)) return false;
  return path.segments.some(({ from, delta }) => {
    let start = 0, end = 1;
    for (const [origin, direction, min, max] of [
      [from.x, delta.x, card.left, card.right], [from.y, delta.y, card.top, card.bottom],
    ]) {
      if (Math.abs(direction) < epsilon) {
        if (origin <= min || origin >= max) return false;
        continue;
      }
      const a = (min - origin) / direction, b = (max - origin) / direction;
      start = Math.max(start, Math.min(a, b));
      end = Math.min(end, Math.max(a, b));
    }
    return end - start > epsilon;
  });
}

function split(path: Route, gaps: Gap[]) {
  if (!gaps.length) return [path.points];
  const visible: CmfPoint[][] = [];
  function append(start: number, end: number) {
    if (end - start < epsilon) return;
    const points: CmfPoint[] = [];
    for (const seg of path.segments) {
      const first = Math.max(start, seg.start), last = Math.min(end, seg.start + seg.length);
      if (last - first < epsilon) continue;
      if (!points.length) points.push(at(seg, (first - seg.start) / seg.length));
      points.push(at(seg, (last - seg.start) / seg.length));
    }
    if (points.length > 1) visible.push(points);
  }
  let from = 0;
  for (const [start, end] of gaps.sort((a, b) => a[0] - b[0])) {
    append(from, start);
    from = Math.max(from, end);
  }
  append(from, path.length);
  return visible;
}

const countOnly = () => {};

export function routeCmfGuides(guides: Guide[]) {
  const paths = guides.map(guide => route(guide, guide.bend));
  const cardBoxes = guides.map(({ card, w, h }) => ({
    left: card.x + 1, top: card.y + 1, right: card.x + w - 1, bottom: card.y + h - 1,
  }));
  // Keep the change local to each bend so manually placed cards and anchors
  // never move. Revisit the paths in reverse order to reduce order bias.
  const passes = paths.length <= 80 ? 2 : paths.length <= 160 ? 1 : 0;
  for (let pass = 0; pass < passes; pass++) {
    for (let step = 0; step < guides.length; step++) {
      const index = pass % 2 ? guides.length - 1 - step : step;
      const current = paths[index];
      const guide = guides[index];
      const nearby = paths.filter((path, i) => i !== index && touches(current.box, path.box));
      const conflicts = (path: Route) => nearby.reduce((n, other) => n + meet(path, other, countOnly), 0);
      let bestCrossings = conflicts(current);
      if (!bestCrossings) continue;
      const obstacles = (path: Route) => cardBoxes.reduce((n, box, i) => n + Number(i !== index && crossesCard(path, box)), 0);
      let bestObstacles = obstacles(current);
      let bestLength = current.length;
      for (const f of [.18, .35, .5, .65, .82]) {
        const { anchor, end, vertical } = guide;
        const bend = vertical
          ? { x: end.x, y: anchor.y + (end.y - anchor.y) * f }
          : { x: anchor.x + (end.x - anchor.x) * f, y: end.y };
        const candidate = route(guide, bend);
        const crossedCards = obstacles(candidate);
        if (crossedCards > bestObstacles) continue;
        const crossings = conflicts(candidate);
        if (crossings < bestCrossings || (crossings === bestCrossings && (crossedCards < bestObstacles
          || (crossedCards === bestObstacles && candidate.length < bestLength - 1)))) {
          paths[index] = candidate;
          bestCrossings = crossings; bestObstacles = crossedCards; bestLength = candidate.length;
        }
      }
    }
  }

  const gaps: Gap[][] = paths.map(() => []);
  // Y-sweep reduces the number of pair checks on sheets with many stacked rows.
  const ordered = paths.map((path, i) => ({ path, i })).sort((a, b) => a.path.box.top - b.path.box.top || a.i - b.i);
  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i];
    for (let j = i + 1; j < ordered.length && ordered[j].path.box.top <= a.path.box.bottom; j++) {
      const b = ordered[j];
      meet(a.path, b.path, hit => {
        const halfWidth = within((6 + Math.max(guides[a.i].stroke, guides[b.i].stroke)) / Math.max(.55, hit.sine), 7, 16);
        const roomA = Math.min(hit.a, a.path.length - hit.a) - endClearance;
        const roomB = Math.min(hit.b, b.path.length - hit.b) - endClearance;
        // Like a drafting line break, prefer interrupting the flatter stroke.
        // The comparison is independent of which card is currently selected.
        const preferA = roomA >= 4 && (roomB < 4 || hit.slopeA < hit.slopeB - epsilon
          || (Math.abs(hit.slopeA - hit.slopeB) <= epsilon && a.i > b.i));
        const target = preferA ? a : b;
        const center = preferA ? hit.a : hit.b;
        const size = Math.min(halfWidth, preferA ? roomA : roomB);
        if (size >= 4) gaps[target.i].push([center - size, center + size]);
      });
    }
  }
  return paths.map((path, i) => ({ points: path.points, visible: split(path, gaps[i]) }));
}
