import { clampCmfImagePercent, cmfColor, type CmfMaterial, type CmfPart, type CmfPoint, type CmfProject, type CmfView } from './cmfProject';
import { contrastInk, defaultLayout, defaultStyle, pagePixels } from './cmfSheetOptions';
import { routeCmfGuides } from './cmfGuideRouting';
import { cmfOverlayRect } from './cmfOverlays';

export const cmfCalloutStyle = {
  height: 94,
  radius: 7,
  padding: 12,
  rowHeight: 18,
  paper: '#fcfcfb',
  card: '#ffffff',
  border: '#d9dce1',
  ink: '#202733',
  muted: '#536173',
  guide: '#526175',
  active: '#246f9e',
};

const inset = 24;
const calloutGap = 10;
const gutter = 44;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

// Measure in sheet units, before zoom, DPI or the per-card text size is applied.
let colorMetrics: OffscreenCanvasRenderingContext2D | null | undefined;
function colorWidth(text: string) {
  if (colorMetrics === undefined) {
    colorMetrics = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d');
    if (colorMetrics) colorMetrics.font = '12px "Microsoft YaHei", sans-serif';
  }
  if (colorMetrics) return colorMetrics.measureText(text).width;
  // Conservative estimates for non-browser SVG renderers.
  return Array.from(text).reduce((width, c) => width + (
    c === ' ' ? 4 : /[MWmw]/.test(c) || c.charCodeAt(0) > 255 ? 12 : /[A-Z]/.test(c) ? 8.5 : 7.5
  ), 0);
}

function wrapColor(value: string, width: number) {
  if (colorWidth(value) <= width) return [value];
  // Keep the identifier and its suffix together (for example "Cool Gray 10 C").
  const prefix = /^(PANTONE\S*) (.+)$/i.exec(value);
  if (prefix && colorWidth(prefix[1]) <= width && colorWidth(prefix[2]) <= width) return [prefix[1], prefix[2]];
  const lines: string[] = [];
  let line = '';
  for (const word of value.split(' ')) {
    const next = line ? line + ' ' + word : word;
    if (colorWidth(next) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const c of word) {
      if (line && colorWidth(line + c) > width) {
        lines.push(line);
        line = '';
      }
      line += c;
    }
  }
  return [...lines, line];
}

function calloutContent(part: CmfPart, material: CmfMaterial | undefined, textScale: number) {
  const { height, padding, rowHeight } = cmfCalloutStyle;
  const rows = [material?.color || material?.hex, material?.material, material?.finish].map(value => value?.trim() || '—');
  const swatch = material?.hex || (material?.color && /^#[\da-f]{6}$/i.test(material.color) ? cmfColor(material.color) : undefined);
  const characters = Math.max(...[part.name, ...rows].map(v => Array.from(v).reduce((n,c) => n + (c.charCodeAt(0) > 255 ? 1 : .56), 0)));
  const color = rows[0].replace(/\s+/gu, ' ');
  const colorX = swatch ? 43 : 28;
  // Include both card borders and a small allowance for font hinting at other text sizes.
  const reserved = colorX + padding + 6;
  const baseWidth = clamp(48 + 12 * characters, 110, 215);
  const w = Math.max(Math.round(baseWidth * textScale), Math.ceil(Math.min(224, colorWidth(color) + reserved) * textScale));
  const colorLines = wrapColor(color, w / textScale - reserved);
  const notes = (part.note ?? '').trim().split(/\r?\n/).filter(Boolean).slice(0, 2);
  const extra = (colorLines.length - 1) * rowHeight;
  const h = Math.round((height + extra + notes.length * 15) * textScale);
  // All export formats use the same baselines as the preview's expanded color row.
  const labels = [
    ...rows.flatMap((value, i) => {
      const y = 47 + i * rowHeight + (i ? extra : 0);
      return [
        { text: 'CMF'[i], x: padding, y, fontSize: 10 },
        ...(i === 0 ? colorLines : [value]).map((text, j) => ({
          text, x: i === 0 ? colorX : 28, y: y + j * rowHeight, fontSize: 12,
        })),
      ];
    }),
    ...notes.map((text, i) => ({ text, x: padding, y: 98 + extra + i * 15, fontSize: 10 })),
  ];
  return { rows, swatch, colorLines, notes, labels, w, h };
}

export function cmfCalloutLayout(project: CmfProject, view: CmfView, moving?: { partId: string; point?: CmfPoint; cardPosition?: CmfPoint }) {
  const options = { ...defaultLayout, ...project.layout, ...view.layout };
  const pixels = pagePixels(options);
  const parts = new Map(project.parts.map(p => [p.id, p]));
  const materials = new Map(project.materials.map(m => [m.id, m]));
  const marks = view.marks.filter(mark => parts.has(mark.partId));
  const entries = marks.map(mark => {
    const style = { ...defaultStyle, ...project.style, ...mark.style };
    const textScale = style.text === 'small' ? .85 : style.text === 'large' ? 1.2 : 1;
    const part = parts.get(mark.partId)!;
    const material = materials.get(part.materialId ?? '');
    const left = options.side === 'left' || options.side === 'both' && mark.point.x < .5;
    return { mark, part, style, textScale, left, ...calloutContent(part, material, textScale) };
  });
  // Reserve both rails before resolving overlays. Moving or hiding a layer must not resize its own reference sheet.
  const columns = [false,true].map(left => entries.filter(entry => entry.left === left));
  const outside = options.placement === 'outside';
  const rails = columns.map((column, side) => !outside || (side ? options.side === 'right' : options.side === 'left') ? 0 :
    Math.max(110, ...column.map(entry => entry.w)) + gutter);
  const requiredHeight = Math.max(120, ...columns.map(column => column.reduce((n,e) => n + e.h + calloutGap, -calloutGap)));
  const baseScale = 1200 / Math.max(view.width, view.height);
  const baseWidth = Math.max(view.width * baseScale, outside ? 1 : 480) + rails[0] + rails[1] + 2 * inset;
  const baseHeight = Math.max(view.height * baseScale, requiredHeight) + 2 * inset;
  let width = pixels ? Math.max(baseWidth, (requiredHeight + 2 * inset) * pixels[0] / pixels[1]) : baseWidth;
  let height = pixels ? width * pixels[1] / pixels[0] : baseHeight;
  // Automatic exports use 1 / imageScale. Keep that conversion tied to the 100% fit.
  const imageScale = Math.min((width - rails[0] - rails[1] - 2 * inset) / view.width, (height - 2 * inset) / view.height);
  const factor = clampCmfImagePercent(view.imagePercent ?? 100) / 100;
  const imageWidth = view.width * imageScale * factor;
  const imageHeight = view.height * imageScale * factor;
  if (factor > 1) {
    width = Math.max(width, imageWidth + rails[0] + rails[1] + 2 * inset);
    height = Math.max(height, imageHeight + 2 * inset);
    if (pixels) {
      width = Math.max(width, height * pixels[0] / pixels[1]);
      height = width * pixels[1] / pixels[0];
    }
  }
  const photoWidth = width - rails[0] - rails[1] - 2 * inset;
  const image = { width: imageWidth, height: imageHeight,
    x: inset + rails[1] + (photoWidth - imageWidth) / 2, y: (height - imageHeight) / 2 };
  const frames = new Map(view.overlays?.filter(layer => !layer.hidden)
    .map(layer => [layer.id, cmfOverlayRect({ width, height, image }, layer)]));
  const visible = entries.flatMap(entry => {
    const frame = entry.mark.overlayId === undefined ? image : frames.get(entry.mark.overlayId);
    if (!frame) return [];
    return [{ ...entry, frame, targetY: frame.y + entry.mark.point.y * frame.height }];
  }).sort((a, b) => a.targetY - b.targetY || a.mark.point.y - b.mark.point.y);
  const nextTop = [inset, inset];
  const remaining = [0, 0];
  for (const entry of visible) remaining[Number(entry.left)] += entry.h + calloutGap;
  const cards = visible.map(({ left, frame, targetY, ...entry }) => {
    const { mark, style, w, h } = entry;
    const sideIndex = Number(left);
    const point = moving?.partId === mark.partId && moving.point ? moving.point : mark.point;
    const anchor = { x: frame.x + point.x * frame.width, y: frame.y + point.y * frame.height };
    const top = clamp(targetY - h / 2, nextTop[sideIndex],
      height - inset - remaining[sideIndex] + calloutGap);
    nextTop[sideIndex] = top + h + calloutGap;
    remaining[sideIndex] -= h + calloutGap;
    const cardX = outside ? (left ? inset : width - inset - w) : clamp(left ? frame.x + 6 : frame.x + frame.width - w - 6, inset, width - w - inset);
    const position = moving?.partId === mark.partId ? moving.cardPosition ?? mark.cardPosition : mark.cardPosition;
    const card = position ? {
      x: position.x * (width - w),
      y: position.y * (height - h),
    } : { x: cardX, y: top };
    const right = card.x + w;
    const bottom = card.y + h;
    const end = { x: card.x, y: card.y + h / 2 };
    const vertical = anchor.x > card.x && anchor.x < right && (anchor.y < card.y || anchor.y > bottom);
    let bend: CmfPoint;
    if (vertical) {
      end.x = card.x + w / 2;
      end.y = anchor.y < card.y ? card.y : bottom;
      bend = { x: end.x, y: anchor.y + Math.sign(end.y - anchor.y) * Math.min(Math.abs(end.x - anchor.x), Math.abs(end.y - anchor.y) * .8) };
    } else {
      if (anchor.x > card.x + w / 2) end.x = right;
      const offset = Math.min(Math.abs(end.y - anchor.y), Math.abs(end.x - anchor.x) * .8);
      bend = { x: anchor.x + Math.sign(end.x - anchor.x) * offset, y: end.y };
    }
    return {
      ...entry, anchor, bend, end, card, vertical,
      line: style.line === 'auto' ? contrastInk(options.background) : style.line,
      stroke: style.weight === 'thin' ? .85 : style.weight === 'bold' ? 2.6 : 1.5,
      ink: contrastInk(style.framed ? style.fill : options.background),
    };
  });
  const routes = routeCmfGuides(cards);
  const routedCards = cards.map((card, i) => {
    const { part, end, style, vertical } = card;
    const guide = routes[i];
    const last = guide.visible[guide.visible.length - 1];
    const beforeEnd = last?.[last.length - 2];
    const text = part.code.length > 6 ? part.code.slice(0, 5) + '…' : part.code;
    const badgeWidth = Math.max(21, Array.from(text).length * 7 + 10);
    const side = end.x === card.card.x ? -1 : 1;
    const badge = style.numbered && !vertical && beforeEnd && beforeEnd.y === end.y && (beforeEnd.x - end.x) * side > badgeWidth + 6
      ? { x: end.x + side * (badgeWidth / 2 + 5), y: end.y, width: badgeWidth, text } : undefined;
    return { ...card, guide, badge };
  });
  return { image, cards: routedCards, width, height, imageScale, options, pixels };
}
