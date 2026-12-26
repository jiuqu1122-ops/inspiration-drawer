import type { CmfDimension, CmfPoint } from './cmfProject';

export type DimensionSheet = { width: number; height: number; image: CmfPoint & { width: number; height: number } };
export const dimensionInk = '#24364a';
export const dimensionFont = '600 16px Arial, sans-serif';
export const dimensionLabelHeight = 22;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const move = (p: CmfPoint, axis: CmfPoint, distance: number) =>
  ({ x: p.x + axis.x * distance, y: p.y + axis.y * distance });
const xy = (p: CmfPoint) => `${p.x},${p.y}`;
export const onSheet = ({ image }: DimensionSheet, p: CmfPoint) =>
  ({ x: image.x + image.width * p.x, y: image.y + image.height * p.y });

export function dimensionPoint({ image }: DimensionSheet, point: CmfPoint, snapTo?: CmfPoint) {
  const x = clamp((point.x - image.x) / image.width, 0, 1);
  const y = clamp((point.y - image.y) / image.height, 0, 1);
  if (!snapTo) return { x, y };
  return Math.abs(x - snapTo.x) * image.width >= Math.abs(y - snapTo.y) * image.height
    ? { x, y: snapTo.y } : { x: snapTo.x, y };
}

/** One set of sheet-space paths for SVG preview and every canvas export. */
export function cmfDimensionLayout(sheet: DimensionSheet, dimension: CmfDimension) {
  const start = onSheet(sheet, dimension.start), end = onSheet(sheet, dimension.end);
  const dx = end.x - start.x, dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  const tangent = length ? { x: dx / length, y: dy / length } : { x: 1, y: 0 };
  const normal = { x: -tangent.y, y: tangent.x };
  const size = Math.max(sheet.image.width, sheet.image.height);

  // Keep both extension lines inside the paper, even after changing the sheet size.
  let min = -1, max = 1;
  for (const p of [start, end]) {
    for (const axis of ['x', 'y'] as const) {
      const travel = normal[axis] * size;
      if (!travel) continue;
      const a = (12 - p[axis]) / travel;
      const b = ((axis === 'x' ? sheet.width : sheet.height) - 12 - p[axis]) / travel;
      min = Math.max(min, Math.min(a, b));
      max = Math.min(max, Math.max(a, b));
    }
  }
  const offset = clamp(dimension.offset, min, max);
  const distance = size * offset;
  const first = move(start, normal, distance), last = move(end, normal, distance);
  const extension = (p: CmfPoint) => `M${xy(p)}L${xy(move(p, normal, distance + Math.sign(distance) * 6))}`;
  const arrow = (tip: CmfPoint, direction: number) => {
    const base = move(tip, tangent, direction * Math.min(10, length * .4));
    const half = Math.min(3.5, length * .15);
    return `M${xy(tip)}L${xy(move(base, normal, half))}L${xy(move(base, normal, -half))}Z`;
  };
  const line = `M${xy(first)}L${xy(last)}`;
  const path = line + extension(start) + extension(end) + arrow(first, 1) + arrow(last, -1);

  // Read from the left or bottom, regardless of the order the endpoints were picked.
  const angle = Math.atan2(dy, dx);
  const rotation = angle >= Math.PI / 2 ? angle - Math.PI : angle < -Math.PI / 2 ? angle + Math.PI : angle;
  const text = `${dimension.value || '…'} ${dimension.unit}`;
  const width = text.length * 9 + 16;
  const halfX = (Math.abs(tangent.x) * width + Math.abs(tangent.y) * dimensionLabelHeight) / 2 + 2;
  const halfY = (Math.abs(tangent.y) * width + Math.abs(tangent.x) * dimensionLabelHeight) / 2 + 2;
  const middle = { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
  // A short span leaves no space for a label between the arrowheads.
  let center = middle;
  if (length < width + 26) {
    center = move(middle, normal, 18 * (Math.sign(distance) || -1));
    if (center.x < halfX || center.x > sheet.width - halfX || center.y < halfY || center.y > sheet.height - halfY) {
      center = move(middle, normal, -18 * (Math.sign(distance) || -1));
    }
  }
  const label = {
    text, width, rotation,
    x: clamp(center.x, halfX, sheet.width - halfX),
    y: clamp(center.y, halfY, sheet.height - halfY),
  };
  return { start, end, line, path, normal, size, min, max, offset, label };
}

export function drawCmfDimensions(context: CanvasRenderingContext2D, sheet: DimensionSheet, dimensions: CmfDimension[], scale: number) {
  context.save();
  context.scale(scale, scale);
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.font = dimensionFont;
  context.textAlign = 'center';
  context.textBaseline = 'alphabetic';
  for (const dimension of dimensions) {
    const { path, label } = cmfDimensionLayout(sheet, dimension);
    const outline = new Path2D(path);
    context.strokeStyle = '#fff';
    context.lineWidth = 4;
    context.stroke(outline);
    context.strokeStyle = context.fillStyle = dimensionInk;
    context.lineWidth = 1.5;
    context.stroke(outline);
    context.fill(outline);
    context.save();
    context.translate(label.x, label.y);
    context.rotate(label.rotation);
    context.fillStyle = '#fff';
    context.fillRect(-label.width / 2, -dimensionLabelHeight / 2, label.width, dimensionLabelHeight);
    context.fillStyle = dimensionInk;
    context.fillText(label.text, 0, 5.5);
    context.restore();
  }
  context.restore();
}
