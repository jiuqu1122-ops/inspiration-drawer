export const defaultLayout = {
  placement: 'outside', side: 'both', background: '#ffffff', size: 'auto', orientation: 'landscape',
  unit: 'px', dpi: 300, customWidth: 1920, customHeight: 1080,
};
export const defaultStyle = {
  text: 'medium', line: 'auto', weight: 'normal', point: 'ring', numbered: true, follow: true,
  numberColor: '#303744', framed: true, fill: '#ffffff', border: '#d8dade',
};
export type SheetLayout = typeof defaultLayout;
export type MarkStyle = typeof defaultStyle;
const choices: Record<string, string[]> = {
  placement: ['outside','inside'], side: ['both','left','right'], size: ['auto','A3','A4','A5','16:9','4:3','1:1','custom'],
  orientation: ['landscape','portrait'], unit: ['px','mm'], text: ['small','medium','large'], weight: ['thin','normal','bold'], point: ['dot','ring','none'],
};
export function validOptions(value: unknown, defaults: SheetLayout | MarkStyle) {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([k,v]) => {
    if (!Object.prototype.hasOwnProperty.call(defaults,k)) return false;
    if (choices[k]) return choices[k].includes(v);
    if (['dpi','customWidth','customHeight'].includes(k)) return typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= (k === 'dpi' ? 1200 : 20000);
    if (['numbered','follow','framed'].includes(k)) return typeof v === 'boolean';
    return typeof v === 'string' && (k === 'line' && v === 'auto' || /^#[0-9a-f]{6}$/i.test(v));
  });
}
export function contrastInk(color: string) {
  const rgb = [1,3,5].map(i => parseInt(color.slice(i, i + 2), 16) / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  return rgb[0]*.2126 + rgb[1]*.7152 + rgb[2]*.0722 > .39 ? '#20242a' : '#ffffff';
}
export function pagePixels(o: SheetLayout): [number, number] | undefined {
  if (o.size === 'auto') return;
  const paper: Record<string, number[]> = { A3: [420,297], A4: [297,210], A5: [210,148] };
  const sheet = paper[o.size];
  let dims = sheet ? sheet.map(mm => Math.round(mm * o.dpi / 25.4)) :
    o.size === 'custom' ? [o.customWidth, o.customHeight].map(v => Math.max(1, Math.round(v * (o.unit === 'mm' ? o.dpi / 25.4 : 1)))) :
    o.size === '1:1' ? [1440,1440] : o.size === '4:3' ? [1600,1200] : [1920,1080];
  if ((o.orientation === 'portrait') !== (dims[0] < dims[1])) dims = [dims[1], dims[0]];
  return [dims[0], dims[1]];
}
