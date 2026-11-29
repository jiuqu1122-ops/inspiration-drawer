import { cmfColor, type CmfPoint, type CmfProject, type CmfView } from './cmfProject';
import { contrastInk, defaultLayout, defaultStyle, pagePixels } from './cmfSheetOptions';
import { routeCmfGuides } from './cmfGuideRouting';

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

export function cmfCalloutLayout(project: CmfProject, view: CmfView, moving?: { partId: string; point?: CmfPoint; cardPosition?: CmfPoint }) {
  const options = { ...defaultLayout, ...project.layout, ...view.layout };
  const pixels = pagePixels(options);
  const parts = new Map(project.parts.map(p => [p.id, p]));
  const materials = new Map(project.materials.map(m => [m.id, m]));
  const marks = view.marks.filter(mark => parts.has(mark.partId)).slice().sort((a,b) => a.point.y - b.point.y);
  const entries = marks.map(mark => {
    const style = { ...defaultStyle, ...project.style, ...mark.style };
    const textScale = style.text === 'small' ? .85 : style.text === 'large' ? 1.2 : 1;
    const part = parts.get(mark.partId)!;
    const material = materials.get(part.materialId ?? '');
    const rows = [material?.color, material?.material, material?.finish].map(value => value?.trim() || '—');
    const characters = Math.max(...[part.name, ...rows].map(v => Array.from(v).reduce((n,c) => n + (c.charCodeAt(0) > 255 ? 1 : .56), 0)));
    const w = Math.round(clamp(48 + 12 * characters, 110, 215) * textScale);
    const notes = (part.note ?? '').trim().split(/\r?\n/).filter(Boolean).slice(0,2);
    const h = Math.round((cmfCalloutStyle.height + notes.length * 15) * textScale);
    const left = options.side === 'left' || options.side === 'both' && mark.point.x < .5;
    return { mark, part, material, rows, notes, style, textScale, w, h, left };
  });
  const columns = [false,true].map(left => entries.filter(entry => entry.left === left));
  const outside = options.placement === 'outside';
  const rails = columns.map((column, side) => !outside || (side ? options.side === 'right' : options.side === 'left') ? 0 :
    Math.max(110, ...column.map(entry => entry.w)) + gutter);
  const requiredHeight = Math.max(120, ...columns.map(column => column.reduce((n,e) => n + e.h + calloutGap, -calloutGap)));
  const baseScale = 1200 / Math.max(view.width, view.height);
  const baseWidth = Math.max(view.width * baseScale, outside ? 1 : 480) + rails[0] + rails[1] + 2 * inset;
  const baseHeight = Math.max(view.height * baseScale, requiredHeight) + 2 * inset;
  const width = pixels ? Math.max(baseWidth, (requiredHeight + 2 * inset) * pixels[0] / pixels[1]) : baseWidth;
  const height = pixels ? width * pixels[1] / pixels[0] : baseHeight;
  const photoWidth = width - rails[0] - rails[1] - 2 * inset;
  const imageScale = Math.min(photoWidth / view.width, (height - 2 * inset) / view.height);
  const image = { width: view.width * imageScale, height: view.height * imageScale,
    x: inset + rails[1] + (photoWidth - view.width * imageScale) / 2, y: (height - view.height * imageScale) / 2 };
  const nextTop = [inset, inset];
  const remaining = columns.map(column => column.reduce((n,e) => n + e.h + calloutGap, 0));
  const cards = entries.map(({ mark, part, material, rows, notes, style, textScale, w, h, left }) => {
    const sideIndex = Number(left);
    const point = moving?.partId === mark.partId && moving.point ? moving.point : mark.point;
    const anchor = { x: image.x + point.x * image.width, y: image.y + point.y * image.height };
    const top = clamp(image.y + mark.point.y * image.height - h / 2, nextTop[sideIndex],
      height - inset - remaining[sideIndex] + calloutGap);
    nextTop[sideIndex] = top + h + calloutGap;
    remaining[sideIndex] -= h + calloutGap;
    const cardX = outside ? (left ? inset : width - inset - w) : clamp(left ? image.x + 6 : image.x + image.width - w - 6, inset, width - w - inset);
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
      mark, part, anchor, bend, end, card, vertical, w, h, style, textScale, rows, notes,
      line: style.line === 'auto' ? contrastInk(options.background) : style.line,
      stroke: style.weight === 'thin' ? .85 : style.weight === 'bold' ? 2.6 : 1.5,
      ink: contrastInk(style.framed ? style.fill : options.background),
      swatch: material?.hex || (material?.color && /^#[\da-f]{6}$/i.test(material.color) ? cmfColor(material.color) : undefined),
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
